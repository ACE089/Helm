#!/usr/bin/env bash
# Local fast release pipeline for Helm (macOS Universal).
# Builds in an isolated clean clone with a persistent Cargo target cache, verifies
# architecture/signature/path hygiene, signs updater artifacts, and publishes a GitHub Release.
set -Eeuo pipefail

# Ensure toolchain directories are discoverable when spawned from a macOS GUI app.
for extra_bin in "$HOME/.cargo/bin" "$HOME/Library/pnpm" "/opt/homebrew/bin" "/usr/local/bin"; do
  if [[ -d "$extra_bin" ]]; then
    case ":$PATH:" in
      *":$extra_bin:"*) ;;
      *) PATH="${PATH:+$PATH:}$extra_bin" ;;
    esac
  fi
done
export PATH

CALLER_PWD="$(pwd)"
CURRENT_STAGE="preflight"
FAILED_REPORTED=0
TMP_DIR=""
CURL_AUTH_CFG=""
CREATED_DRAFT_RELEASE_ID=""
REPO=""

usage() {
  cat <<'EOF'
Usage: scripts/release-local.sh --version <vX.Y.Z> [options]

Options:
  --version <vX.Y.Z>   Required stable semantic version tag (e.g. v0.2.8).
  --bump-commit        Update package.json, src-tauri/tauri.conf.json,
                       src-tauri/Cargo.toml, and src-tauri/Cargo.lock (helm package)
                       when needed, commit with the repository's configured identity,
                       and create lightweight tag vX.Y.Z.
  --skip-tests         Skip pnpm typecheck/test and cargo test in the clean clone
                       (still runs check-release.sh, lipo, codesign, release_signature).
  --dry-run            Build, verify, sign (unless private key is omitted), and
                       generate checksums without pushing or creating a GitHub Release.
  --repo <owner/name>  Override GitHub repository (default: auto-detected from origin).
  --out-dir <dir>      Copy final release assets into this directory as well.
  --no-push            Do not push branch/tag to origin (requires tag to exist on remote
                       when publishing).
  -h, --help           Show this help message and exit.

Environment variables (never written to the repository or echoed):
  TAURI_SIGNING_PUBLIC_KEY / TAURI_SIGNING_PUBLIC_KEY_FILE
  TAURI_SIGNING_PRIVATE_KEY / TAURI_SIGNING_PRIVATE_KEY_FILE
  TAURI_SIGNING_PRIVATE_KEY_PASSWORD
  GITHUB_TOKEN (fallback: GH_TOKEN)
  HELM_RELEASE_CACHE_DIR (default: ${XDG_CACHE_HOME:-$HOME/Library/Caches}/helm-release-target)
EOF
}

stage() {
  local name="$1" status="$2"
  shift 2
  CURRENT_STAGE="$name"
  printf '@@STAGE %s %s %s\n' "$name" "$status" "$*"
}

fail() {
  local msg="$1"
  if [[ "$FAILED_REPORTED" -eq 0 ]]; then
    FAILED_REPORTED=1
    printf '@@STAGE %s error %s\n' "$CURRENT_STAGE" "$msg"
    printf '@@ERROR %s\n' "$msg"
  fi
  exit 1
}

on_err() {
  local exit_code=$?
  local line_no="${1:-?}"
  if [[ "$FAILED_REPORTED" -eq 0 ]]; then
    FAILED_REPORTED=1
    local msg="阶段 ${CURRENT_STAGE} 执行失败（退出码 ${exit_code}，第 ${line_no} 行）"
    printf '@@STAGE %s error %s\n' "$CURRENT_STAGE" "$msg"
    printf '@@ERROR %s\n' "$msg"
  fi
  exit "$exit_code"
}

cleanup() {
  if [[ -n "$CREATED_DRAFT_RELEASE_ID" && -n "$REPO" && -n "$CURL_AUTH_CFG" && -f "$CURL_AUTH_CFG" ]]; then
    curl -sS -X DELETE --connect-timeout 15 -K "$CURL_AUTH_CFG" \
      "https://api.github.com/repos/${REPO}/releases/${CREATED_DRAFT_RELEASE_ID}" \
      >/dev/null 2>&1 || true
  fi
  if [[ -n "$TMP_DIR" && -d "$TMP_DIR" ]]; then
    rm -rf "$TMP_DIR"
  fi
}

trap 'on_err $LINENO' ERR
trap cleanup EXIT

trim_whitespace() {
  local s="$1"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf '%s' "$s"
}

load_value_or_file() {
  local out_var="$1" raw_val="$2" file_path="$3" label="$4"
  if [[ -n "$raw_val" ]]; then
    printf -v "$out_var" '%s' "$raw_val"
    return 0
  fi
  if [[ -n "$file_path" ]]; then
    if [[ ! -f "$file_path" || ! -r "$file_path" ]]; then
      fail "无法读取 ${label} 指定的文件"
    fi
    local content
    content="$(cat "$file_path")"
    printf -v "$out_var" '%s' "$content"
    return 0
  fi
  printf -v "$out_var" '%s' ""
}

parse_github_repo() {
  local url="$1"
  url="${url%.git}"
  local re_ssh='^git@github\.com:([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)$'
  local re_https='^https?://([^/@]+@)?github\.com/([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)$'
  local re_ssh_proto='^ssh://([^/@]+@)?github\.com/([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)$'
  if [[ "$url" =~ $re_ssh ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
    return 0
  elif [[ "$url" =~ $re_https ]]; then
    printf '%s' "${BASH_REMATCH[2]}"
    return 0
  elif [[ "$url" =~ $re_ssh_proto ]]; then
    printf '%s' "${BASH_REMATCH[2]}"
    return 0
  fi
  return 1
}

init_curl_auth() {
  if [[ -n "$CURL_AUTH_CFG" && -f "$CURL_AUTH_CFG" ]]; then
    return 0
  fi
  if [[ -z "$TMP_DIR" ]]; then
    fail "内部错误：临时目录未初始化"
  fi
  CURL_AUTH_CFG="$TMP_DIR/.curl-auth"
  (
    umask 077
    {
      printf 'header = "Authorization: Bearer %s"\n' "$GH_API_TOKEN"
      printf 'header = "Accept: application/vnd.github+json"\n'
      printf 'header = "X-GitHub-Api-Version: 2022-11-28"\n'
    } > "$CURL_AUTH_CFG"
  )
}

extract_api_message() {
  local file="$1"
  node -e '
    const fs = require("node:fs");
    try {
      const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      if (typeof data?.message === "string" && data.message.trim()) {
        process.stdout.write(data.message.trim());
      }
    } catch {}
  ' "$file" 2>/dev/null || true
}

VERSION_ARG=""
BUMP_COMMIT=0
SKIP_TESTS=0
DRY_RUN=0
REPO_ARG=""
OUT_DIR=""
NO_PUSH=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)
      [[ $# -ge 2 ]] || fail "参数 --version 缺少版本号"
      VERSION_ARG="$2"
      shift 2
      ;;
    --version=*)
      VERSION_ARG="${1#--version=}"
      shift
      ;;
    --bump-commit)
      BUMP_COMMIT=1
      shift
      ;;
    --skip-tests)
      SKIP_TESTS=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --repo)
      [[ $# -ge 2 ]] || fail "参数 --repo 缺少仓库名"
      REPO_ARG="$2"
      shift 2
      ;;
    --repo=*)
      REPO_ARG="${1#--repo=}"
      shift
      ;;
    --out-dir)
      [[ $# -ge 2 ]] || fail "参数 --out-dir 缺少目录路径"
      OUT_DIR="$2"
      shift 2
      ;;
    --out-dir=*)
      OUT_DIR="${1#--out-dir=}"
      shift
      ;;
    --no-push)
      NO_PUSH=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      fail "未知参数：$1（使用 --help 查看用法）"
      ;;
  esac
done

if [[ -n "$OUT_DIR" && "$OUT_DIR" != /* ]]; then
  OUT_DIR="$CALLER_PWD/$OUT_DIR"
fi

# Capture credentials into unexported shell variables and clear them from child environments.
RAW_PUBKEY="${TAURI_SIGNING_PUBLIC_KEY:-}"
RAW_PUBKEY_FILE="${TAURI_SIGNING_PUBLIC_KEY_FILE:-}"
RAW_PRIVKEY="${TAURI_SIGNING_PRIVATE_KEY:-}"
RAW_PRIVKEY_FILE="${TAURI_SIGNING_PRIVATE_KEY_FILE:-}"
SIGNING_PRIVATE_KEY_PASSWORD="${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}"
RAW_GH_TOKEN="${GITHUB_TOKEN:-${GH_TOKEN:-}}"

unset TAURI_SIGNING_PUBLIC_KEY TAURI_SIGNING_PUBLIC_KEY_FILE \
      TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_FILE \
      TAURI_SIGNING_PRIVATE_KEY_PASSWORD \
      GITHUB_TOKEN GH_TOKEN

CACHE_DIR="${HELM_RELEASE_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/Library/Caches}/helm-release-target}"

# ---------------------------------------------------------------------------
# Stage 1: preflight
# ---------------------------------------------------------------------------
stage preflight running "检查版本格式、环境与发布状态"

if [[ -z "$VERSION_ARG" ]]; then
  fail "缺少必填参数 --version <vX.Y.Z>"
fi

VERSION_RE='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
if [[ ! "$VERSION_ARG" =~ $VERSION_RE ]]; then
  fail "版本号格式无效：${VERSION_ARG}（必须为稳定语义化版本 vX.Y.Z，例如 v0.2.8）"
fi

TAG="$VERSION_ARG"
VERSION="${TAG#v}"

if [[ "$(uname -s)" != "Darwin" ]]; then
  fail "本地发布脚本仅支持在 macOS 上构建 Universal 应用"
fi

for cmd in git node pnpm cargo rustup curl lipo codesign plutil shasum tar; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    fail "缺少必需命令行工具：${cmd}"
  fi
done

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
REPO_ROOT="$(git -C "$SCRIPT_DIR/.." rev-parse --show-toplevel 2>/dev/null || true)"
if [[ -z "$REPO_ROOT" ]]; then
  fail "未找到 Git 仓库根目录"
fi

REPO_RE='^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$'
if [[ -n "$REPO_ARG" ]]; then
  if [[ ! "$REPO_ARG" =~ $REPO_RE ]]; then
    fail "仓库名格式无效：${REPO_ARG}（应为 owner/name）"
  fi
  REPO="$REPO_ARG"
else
  ORIGIN_URL="$(git -C "$REPO_ROOT" remote get-url origin 2>/dev/null || true)"
  if [[ -z "$ORIGIN_URL" ]]; then
    fail "无法从 origin 自动识别 GitHub 仓库，请使用 --repo <owner/name>"
  fi
  if ! REPO="$(parse_github_repo "$ORIGIN_URL")"; then
    fail "无法解析 origin 远端地址为 GitHub 仓库，请使用 --repo <owner/name>"
  fi
fi

PUBKEY=""
SIGNING_PRIVATE_KEY=""
load_value_or_file PUBKEY "$RAW_PUBKEY" "$RAW_PUBKEY_FILE" "TAURI_SIGNING_PUBLIC_KEY_FILE"
load_value_or_file SIGNING_PRIVATE_KEY "$RAW_PRIVKEY" "$RAW_PRIVKEY_FILE" "TAURI_SIGNING_PRIVATE_KEY_FILE"
PUBKEY="$(trim_whitespace "$PUBKEY")"
GH_API_TOKEN="$(trim_whitespace "$RAW_GH_TOKEN")"
unset RAW_PUBKEY RAW_PUBKEY_FILE RAW_PRIVKEY RAW_PRIVKEY_FILE RAW_GH_TOKEN

if [[ -z "$PUBKEY" ]]; then
  fail "缺少 TAURI_SIGNING_PUBLIC_KEY（或 TAURI_SIGNING_PUBLIC_KEY_FILE）"
fi

if ! GITHUB_REPOSITORY="$REPO" GITHUB_REF_NAME="$TAG" TAURI_SIGNING_PUBLIC_KEY="$PUBKEY" \
     node "$REPO_ROOT/scripts/release.mjs" config >/dev/null 2>&1; then
  fail "TAURI_SIGNING_PUBLIC_KEY 内容无效，请提供更新验签 .pub 公钥文件内容"
fi

if [[ "$DRY_RUN" -eq 0 ]]; then
  if [[ -z "$SIGNING_PRIVATE_KEY" ]]; then
    fail "缺少 TAURI_SIGNING_PRIVATE_KEY（或 TAURI_SIGNING_PRIVATE_KEY_FILE）"
  fi
  if [[ -z "$SIGNING_PRIVATE_KEY_PASSWORD" ]]; then
    fail "缺少 TAURI_SIGNING_PRIVATE_KEY_PASSWORD"
  fi
  if [[ -z "$GH_API_TOKEN" ]]; then
    fail "缺少 GITHUB_TOKEN（或 GH_TOKEN）"
  fi
elif [[ -n "$SIGNING_PRIVATE_KEY" && -z "$SIGNING_PRIVATE_KEY_PASSWORD" ]]; then
  fail "已提供签名私钥，但缺少 TAURI_SIGNING_PRIVATE_KEY_PASSWORD"
fi

if [[ -n "$(git -C "$REPO_ROOT" status --porcelain --untracked-files=all)" ]]; then
  fail "工作区不干净（存在未提交修改或未跟踪文件），请先提交或清理"
fi

# Allocate temp workspace early (also used for curl auth file in preflight/publish).
# Prefer a stable path with a PID lock so CARGO_ENCODED_RUSTFLAGS stays identical across runs
# and CARGO_TARGET_DIR gets full incremental cache hits.
TMP_BASE="${TMPDIR:-/tmp}"
TMP_BASE="${TMP_BASE%/}"
FIXED_TMP_DIR="$TMP_BASE/helm-release-work"
if mkdir "$FIXED_TMP_DIR" 2>/dev/null; then
  TMP_DIR="$FIXED_TMP_DIR"
else
  stale_pid=""
  if [[ -f "$FIXED_TMP_DIR/.pid" ]]; then
    stale_pid="$(cat "$FIXED_TMP_DIR/.pid" 2>/dev/null || true)"
  fi
  if [[ -n "$stale_pid" ]] && kill -0 "$stale_pid" 2>/dev/null; then
    TMP_DIR="$(mktemp -d "$TMP_BASE/helm-release.XXXXXX")"
  else
    rm -rf "$FIXED_TMP_DIR"
    if mkdir "$FIXED_TMP_DIR" 2>/dev/null; then
      TMP_DIR="$FIXED_TMP_DIR"
    else
      TMP_DIR="$(mktemp -d "$TMP_BASE/helm-release.XXXXXX")"
    fi
  fi
fi
TMP_DIR="$(cd "$TMP_DIR" && pwd -P)"
printf '%s\n' "$$" > "$TMP_DIR/.pid"

# Ensure both macOS Rust compilation targets are installed.
INSTALLED_TARGETS="$(rustup target list --installed)"
MISSING_TARGETS=()
for target in aarch64-apple-darwin x86_64-apple-darwin; do
  if ! printf '%s\n' "$INSTALLED_TARGETS" | grep -qx "$target"; then
    MISSING_TARGETS+=("$target")
  fi
done
if [[ "${#MISSING_TARGETS[@]}" -gt 0 ]]; then
  rustup target add "${MISSING_TARGETS[@]}"
fi

if [[ "$DRY_RUN" -eq 0 ]]; then
  init_curl_auth
  check_resp="$TMP_DIR/preflight-release.json"
  http_code="$(curl -sS --connect-timeout 20 -K "$CURL_AUTH_CFG" \
    -o "$check_resp" -w '%{http_code}' \
    "https://api.github.com/repos/${REPO}/releases/tags/${TAG}")"
  if [[ "$http_code" == "200" ]]; then
    fail "GitHub Release ${TAG} 已存在，请勿重复发布"
  elif [[ "$http_code" == "401" || "$http_code" == "403" ]]; then
    api_msg="$(extract_api_message "$check_resp")"
    fail "GitHub Token 无效或缺少仓库权限（HTTP ${http_code}${api_msg:+: $api_msg}）"
  elif [[ "$http_code" != "404" ]]; then
    api_msg="$(extract_api_message "$check_resp")"
    fail "检查 GitHub Release 状态失败（HTTP ${http_code}${api_msg:+: $api_msg}）"
  fi
fi

stage preflight done "预检通过（${REPO} ${TAG}）"

# ---------------------------------------------------------------------------
# Stage 2: bump
# ---------------------------------------------------------------------------
HEAD_SHA="$(git -C "$REPO_ROOT" rev-parse HEAD)"
TAG_EXISTS=0
TAG_SHA=""
if git -C "$REPO_ROOT" rev-parse -q --verify "refs/tags/${TAG}" >/dev/null 2>&1; then
  TAG_EXISTS=1
  TAG_SHA="$(git -C "$REPO_ROOT" rev-parse "${TAG}^{commit}")"
fi

if [[ "$BUMP_COMMIT" -eq 1 ]]; then
  stage bump running "检查并同步版本文件到 ${VERSION}"

  if [[ "$TAG_EXISTS" -eq 1 && "$TAG_SHA" != "$HEAD_SHA" ]]; then
    fail "本地标签 ${TAG} 已存在且指向其他提交，无法在当前 HEAD 上执行 --bump-commit"
  fi

  BUMP_RESULT="$(node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const root = process.argv[1];
    const target = process.argv[2];

    const changed = [];

    function updateJsonVersion(relPath) {
      const full = path.join(root, relPath);
      const raw = fs.readFileSync(full, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed.version === target) return;
      let count = 0;
      const next = raw.replace(/^([ \t]*"version"[ \t]*:[ \t]*")([^"]+)(")/m, (_, p1, _old, p3) => {
        count += 1;
        return `${p1}${target}${p3}`;
      });
      if (count !== 1) throw new Error(`Failed to update version in ${relPath}`);
      if (JSON.parse(next).version !== target) throw new Error(`Version mismatch after updating ${relPath}`);
      fs.writeFileSync(full, next, "utf8");
      changed.push(relPath);
    }

    function updateCargoToml(relPath) {
      const full = path.join(root, relPath);
      const raw = fs.readFileSync(full, "utf8");
      const lines = raw.split(/\r?\n/);
      const eol = raw.includes("\r\n") ? "\r\n" : "\n";
      let inPackage = false;
      let found = false;
      let updated = false;
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (/^\s*\[/.test(line)) {
          inPackage = /^\s*\[package\]\s*$/.test(line);
          continue;
        }
        if (inPackage && /^\s*version\s*=\s*"[^"]+"/.test(line)) {
          if (found) throw new Error(`Multiple version fields in [package] of ${relPath}`);
          found = true;
          const nextLine = line.replace(/^(\s*version\s*=\s*")([^"]+)(")/, (_, p1, oldVal, p3) => {
            if (oldVal !== target) updated = true;
            return `${p1}${target}${p3}`;
          });
          lines[i] = nextLine;
        }
      }
      if (!found) throw new Error(`Missing [package] version in ${relPath}`);
      if (updated) {
        fs.writeFileSync(full, lines.join(eol), "utf8");
        changed.push(relPath);
      }
    }

    function updateCargoLock(relPath) {
      const full = path.join(root, relPath);
      const raw = fs.readFileSync(full, "utf8");
      let matches = 0;
      let updated = false;
      const re = /(^\[\[package\]\]\r?\nname = "helm"\r?\nversion = ")([^"]+)(")/gm;
      const next = raw.replace(re, (_, p1, oldVal, p3) => {
        matches += 1;
        if (oldVal !== target) updated = true;
        return `${p1}${target}${p3}`;
      });
      if (matches !== 1) throw new Error(`Expected exactly 1 helm package entry in ${relPath}, found ${matches}`);
      if (updated) {
        fs.writeFileSync(full, next, "utf8");
        changed.push(relPath);
      }
    }

    updateJsonVersion("package.json");
    updateJsonVersion("src-tauri/tauri.conf.json");
    updateCargoToml("src-tauri/Cargo.toml");
    updateCargoLock("src-tauri/Cargo.lock");

    process.stdout.write(changed.join(","));
  ' "$REPO_ROOT" "$VERSION")"

  if [[ -n "$BUMP_RESULT" ]]; then
    if [[ "$TAG_EXISTS" -eq 1 ]]; then
      git -C "$REPO_ROOT" checkout -- package.json src-tauri/tauri.conf.json src-tauri/Cargo.toml src-tauri/Cargo.lock
      fail "标签 ${TAG} 已存在，但源码版本号与 ${VERSION} 不一致"
    fi
    git -C "$REPO_ROOT" add package.json src-tauri/tauri.conf.json src-tauri/Cargo.toml src-tauri/Cargo.lock
    git -C "$REPO_ROOT" commit -m "chore: bump Helm to ${VERSION}"
    (cd "$REPO_ROOT" && bash scripts/check-release.sh)
    git -C "$REPO_ROOT" tag "$TAG" HEAD
    stage bump done "已更新版本号并提交，已创建标签 ${TAG}"
  else
    (cd "$REPO_ROOT" && bash scripts/check-release.sh)
    if [[ "$TAG_EXISTS" -eq 0 ]]; then
      git -C "$REPO_ROOT" tag "$TAG" HEAD
      stage bump done "版本文件已为 ${VERSION}，已创建标签 ${TAG}"
    else
      stage bump skipped "版本 ${VERSION} 与标签 ${TAG} 已就绪"
    fi
  fi
else
  stage bump running "检查本地标签 ${TAG}"
  if [[ "$TAG_EXISTS" -eq 1 ]]; then
    stage bump skipped "使用已有标签 ${TAG}"
  else
    PKG_VERSION="$(node -e '
      const fs = require("node:fs");
      const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      process.stdout.write(String(pkg.version || ""));
    ' "$REPO_ROOT/package.json")"
    if [[ "$PKG_VERSION" == "$VERSION" ]]; then
      (cd "$REPO_ROOT" && bash scripts/check-release.sh)
      git -C "$REPO_ROOT" tag "$TAG" HEAD
      stage bump done "package.json 版本已为 ${VERSION}，已在 HEAD 创建标签 ${TAG}"
    else
      fail "标签 ${TAG} 不存在且 package.json 版本（${PKG_VERSION}）与 ${VERSION} 不一致；请先提交版本或添加 --bump-commit"
    fi
  fi
fi

TAG_COMMIT="$(git -C "$REPO_ROOT" rev-parse "${TAG}^{commit}")"

# ---------------------------------------------------------------------------
# Stage 3: clone
# ---------------------------------------------------------------------------
stage clone running "创建独立干净克隆并执行发布检查"

mkdir -p "$CACHE_DIR"
SRC_DIR="$TMP_DIR/src"
git clone --no-local "$REPO_ROOT" "$SRC_DIR"
git -C "$SRC_DIR" checkout --detach "$TAG"

GITHUB_REPOSITORY="$REPO" \
GITHUB_REF_NAME="$TAG" \
TAURI_SIGNING_PUBLIC_KEY="$PUBKEY" \
node "$SRC_DIR/scripts/release.mjs" config > "$TMP_DIR/release.json"

(cd "$SRC_DIR" && bash scripts/check-release.sh)

stage clone done "独立克隆与仓库检查通过"

# ---------------------------------------------------------------------------
# Stage 4: deps
# ---------------------------------------------------------------------------
stage deps running "安装前端依赖并拉取 Cargo 依赖"

(
  cd "$SRC_DIR"
  pnpm install --frozen-lockfile
  cargo fetch --locked --manifest-path src-tauri/Cargo.toml
)

stage deps done "依赖准备完成"

# ---------------------------------------------------------------------------
# Stage 5: test
# ---------------------------------------------------------------------------
if [[ "$SKIP_TESTS" -eq 1 ]]; then
  stage test skipped "已通过 --skip-tests 跳过前后端测试"
else
  stage test running "运行类型检查、前端测试与 Rust 测试"
  (
    cd "$SRC_DIR"
    pnpm typecheck
    pnpm test
    CARGO_TARGET_DIR="$CACHE_DIR" cargo test --locked --offline --manifest-path src-tauri/Cargo.toml
  )
  stage test done "类型检查与前后端测试全部通过"
fi

# ---------------------------------------------------------------------------
# Stage 6: build
# ---------------------------------------------------------------------------
stage build running "构建 Universal macOS 应用与 DMG 安装包"

BUNDLE_DIR="$CACHE_DIR/universal-apple-darwin/release/bundle"
# Clean only the bundle output dir to avoid stale DMG/app files from previous versions
# while preserving all compiled Cargo artifacts in $CACHE_DIR.
rm -rf "$BUNDLE_DIR"

(
  cd "$SRC_DIR"
  CARGO_TARGET_DIR="$CACHE_DIR" pnpm tauri build \
    --ci \
    --target universal-apple-darwin \
    --bundles app,dmg \
    --config "$TMP_DIR/release.json"
)

stage build done "Universal 应用构建完成"

# ---------------------------------------------------------------------------
# Stage 7: verify
# ---------------------------------------------------------------------------
stage verify running "校验版本、通用架构、代码签名与路径脱敏"

APP_PATH="$BUNDLE_DIR/macos/Helm.app"
if [[ ! -d "$APP_PATH" ]]; then
  fail "未找到构建产物 Helm.app"
fi

EXEC_NAME="$(plutil -extract CFBundleExecutable raw "$APP_PATH/Contents/Info.plist")"
BINARY_PATH="$APP_PATH/Contents/MacOS/$EXEC_NAME"
ACTUAL_VERSION="$(plutil -extract CFBundleShortVersionString raw "$APP_PATH/Contents/Info.plist")"
if [[ "$ACTUAL_VERSION" != "$VERSION" ]]; then
  fail "应用版本号（${ACTUAL_VERSION}）与目标版本（${VERSION}）不一致"
fi

lipo "$BINARY_PATH" -verify_arch arm64 x86_64
codesign --verify --deep --strict "$APP_PATH"
(cd "$SRC_DIR" && bash scripts/check-release.sh "$BINARY_PATH")

RELEASE_DIR="$TMP_DIR/release-assets"
mkdir -p "$RELEASE_DIR"

DMG_FILES=()
for f in "$BUNDLE_DIR"/dmg/*.dmg; do
  if [[ -f "$f" ]]; then
    DMG_FILES+=("$f")
  fi
done
if [[ "${#DMG_FILES[@]}" -ne 1 ]]; then
  fail "未找到唯一的 DMG 安装包（找到 ${#DMG_FILES[@]} 个）"
fi

cp "${DMG_FILES[0]}" "$RELEASE_DIR/Helm.dmg"
COPYFILE_DISABLE=1 tar -czf "$RELEASE_DIR/Helm.app.tar.gz" -C "$BUNDLE_DIR/macos" Helm.app

stage verify done "版本号、Universal 架构、签名与路径脱敏校验通过"

# ---------------------------------------------------------------------------
# Stage 8: sign
# ---------------------------------------------------------------------------
if [[ "$DRY_RUN" -eq 1 && -z "$SIGNING_PRIVATE_KEY" ]]; then
  (
    cd "$RELEASE_DIR"
    shasum -a 256 Helm.dmg Helm.app.tar.gz > SHA256SUMS
    shasum -a 256 -c SHA256SUMS
  )
  stage sign skipped "未提供签名私钥，--dry-run 跳过更新包签名与验签（已生成基础 SHA256SUMS）"
else
  stage sign running "签名更新归档、生成 latest.json 并验证签名"

  (
    cd "$SRC_DIR"
    export TAURI_SIGNING_PRIVATE_KEY="$SIGNING_PRIVATE_KEY"
    export TAURI_SIGNING_PRIVATE_KEY_PASSWORD="$SIGNING_PRIVATE_KEY_PASSWORD"
    pnpm tauri signer sign --app-version "$VERSION" "$RELEASE_DIR/Helm.app.tar.gz"
  )

  GITHUB_REPOSITORY="$REPO" \
  GITHUB_REF_NAME="$TAG" \
  node "$SRC_DIR/scripts/release.mjs" manifest "$RELEASE_DIR"

  (
    cd "$SRC_DIR"
    CARGO_TARGET_DIR="$CACHE_DIR" \
    RELEASE_DIR="$RELEASE_DIR" \
    GITHUB_REF_NAME="$TAG" \
    TAURI_SIGNING_PUBLIC_KEY="$PUBKEY" \
    cargo test --manifest-path src-tauri/Cargo.toml --locked --offline --test release_signature -- --ignored
  )

  (
    cd "$RELEASE_DIR"
    shasum -a 256 Helm.dmg Helm.app.tar.gz Helm.app.tar.gz.sig latest.json > SHA256SUMS
    shasum -a 256 -c SHA256SUMS
  )

  stage sign done "更新包签名、验签与 SHA256SUMS 校验通过"
fi

if [[ -n "$OUT_DIR" ]]; then
  mkdir -p "$OUT_DIR"
  cp -f "$RELEASE_DIR"/* "$OUT_DIR/"
fi

# ---------------------------------------------------------------------------
# Stage 9: publish
# ---------------------------------------------------------------------------
if [[ "$DRY_RUN" -eq 1 ]]; then
  stage publish skipped "--dry-run 模式，跳过推送与发布 GitHub Release"
  exit 0
fi

stage publish running "推送提交并发布 GitHub Release ${TAG}"

init_curl_auth

# Check whether tag already exists on remote and verify commit match.
remote_tag_resp="$TMP_DIR/remote-tag.json"
remote_tag_code="$(curl -sS --connect-timeout 20 -K "$CURL_AUTH_CFG" \
  -o "$remote_tag_resp" -w '%{http_code}' \
  "https://api.github.com/repos/${REPO}/git/ref/tags/${TAG}")"

REMOTE_TAG_EXISTS=0
if [[ "$remote_tag_code" == "200" ]]; then
  REMOTE_TAG_EXISTS=1
  remote_obj_type="$(node -e '
    const fs = require("node:fs");
    const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    process.stdout.write(String(d?.object?.type || ""));
  ' "$remote_tag_resp")"
  remote_obj_sha="$(node -e '
    const fs = require("node:fs");
    const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    process.stdout.write(String(d?.object?.sha || ""));
  ' "$remote_tag_resp")"

  remote_commit_sha="$remote_obj_sha"
  if [[ "$remote_obj_type" == "tag" ]]; then
    annot_resp="$TMP_DIR/remote-tag-obj.json"
    annot_code="$(curl -sS --connect-timeout 20 -K "$CURL_AUTH_CFG" \
      -o "$annot_resp" -w '%{http_code}' \
      "https://api.github.com/repos/${REPO}/git/tags/${remote_obj_sha}")"
    if [[ "$annot_code" != "200" ]]; then
      fail "查询远端附注标签对象失败（HTTP ${annot_code}）"
    fi
    remote_commit_sha="$(node -e '
      const fs = require("node:fs");
      const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      process.stdout.write(String(d?.object?.sha || ""));
    ' "$annot_resp")"
  fi

  if [[ "$remote_commit_sha" != "$TAG_COMMIT" ]]; then
    fail "远端标签 ${TAG} 已存在且指向不同的提交（${remote_commit_sha:0:8} != ${TAG_COMMIT:0:8}）"
  fi
elif [[ "$remote_tag_code" != "404" ]]; then
  api_msg="$(extract_api_message "$remote_tag_resp")"
  fail "查询远端标签状态失败（HTTP ${remote_tag_code}${api_msg:+: $api_msg}）"
fi

if [[ "$NO_PUSH" -eq 1 ]]; then
  if [[ "$REMOTE_TAG_EXISTS" -eq 0 ]]; then
    fail "--no-push 模式下远端不存在标签 ${TAG}，请先推送标签后再发布"
  fi
else
  # Push the branch containing $TAG_COMMIT first (do NOT push the tag yet so GitHub Actions
  # will only see the tag once the Release is atomically published with all assets attached).
  CURRENT_BRANCH="$(git -C "$REPO_ROOT" symbolic-ref -q --short HEAD || true)"
  if [[ -n "$CURRENT_BRANCH" ]] && git -C "$REPO_ROOT" merge-base --is-ancestor "$TAG_COMMIT" HEAD; then
    git -C "$REPO_ROOT" push origin "HEAD:refs/heads/${CURRENT_BRANCH}"
  else
    # Detached HEAD or older tag commit: verify commit exists on remote, otherwise push tag.
    commit_code="$(curl -sS --connect-timeout 20 -K "$CURL_AUTH_CFG" \
      -o /dev/null -w '%{http_code}' \
      "https://api.github.com/repos/${REPO}/commits/${TAG_COMMIT}")"
    if [[ "$commit_code" != "200" ]]; then
      git -C "$REPO_ROOT" push origin "refs/tags/${TAG}"
    fi
  fi
fi

# Create draft release first so all 5 assets are uploaded before making it public.
# Publishing the draft release atomically creates the remote lightweight tag (if absent)
# and prevents race conditions with both auto-updaters and cloud CI tag workflows.
cat <<'EOF' > "$TMP_DIR/release-notes.md"
macOS 13+ · Apple Silicon / Intel。首次安装请下载 `Helm.dmg`，将 Helm 拖入「应用程序」。

### 首次打开提示「Apple 无法验证“Helm”」

此版本使用临时签名（ad-hoc），未经 Apple 公证。确认安装包来自本仓库 Release 且已核对 `SHA256SUMS` 后，可任选以下方式打开：

1. **系统设置（推荐）**：点击弹窗中的 **「完成」**（不要点「移到废纸篓」），打开 **系统设置 → 隐私与安全性**，向下滚动到「安全性」区域，点击 `"Helm"` 旁的 **「仍要打开」** 并按提示确认。详见 [Apple 官方说明](https://support.apple.com/zh-cn/102445)。
2. **终端移除隔离属性**：将 `Helm.app` 拖入「应用程序」目录后，运行：

   ```sh
   xattr -dr com.apple.quarantine /Applications/Helm.app
   ```

   如果放在其他位置，请将命令中的路径替换为实际路径。
EOF

node -e '
  const fs = require("node:fs");
  const [tag, commit, notesPath, outPath] = process.argv.slice(1);
  const body = fs.readFileSync(notesPath, "utf8");
  const payload = {
    tag_name: tag,
    target_commitish: commit,
    name: `Helm ${tag}`,
    body,
    draft: true,
    prerelease: false,
    generate_release_notes: true,
  };
  fs.writeFileSync(outPath, JSON.stringify(payload), "utf8");
' "$TAG" "$TAG_COMMIT" "$TMP_DIR/release-notes.md" "$TMP_DIR/create-release.json"

create_resp="$TMP_DIR/create-release-resp.json"
create_code="$(curl -sS --connect-timeout 20 -X POST -K "$CURL_AUTH_CFG" \
  -H "Content-Type: application/json" \
  --data-binary "@$TMP_DIR/create-release.json" \
  -o "$create_resp" -w '%{http_code}' \
  "https://api.github.com/repos/${REPO}/releases")"

if [[ "$create_code" != "201" ]]; then
  api_msg="$(extract_api_message "$create_resp")"
  fail "创建 GitHub Release 草稿失败（HTTP ${create_code}${api_msg:+: $api_msg}）"
fi

RELEASE_ID="$(node -e '
  const fs = require("node:fs");
  const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  if (!d?.id) process.exit(1);
  process.stdout.write(String(d.id));
' "$create_resp")"
CREATED_DRAFT_RELEASE_ID="$RELEASE_ID"

upload_asset() {
  local filename="$1" content_type="$2"
  local file_path="$RELEASE_DIR/$filename"
  local upload_resp="$TMP_DIR/upload-${filename}.json"
  local upload_code
  upload_code="$(curl -sS --connect-timeout 30 --max-time 600 -X POST -K "$CURL_AUTH_CFG" \
    -H "Content-Type: ${content_type}" \
    --data-binary "@${file_path}" \
    -o "$upload_resp" -w '%{http_code}' \
    "https://uploads.github.com/repos/${REPO}/releases/${RELEASE_ID}/assets?name=${filename}")"
  if [[ "$upload_code" != "201" ]]; then
    local api_msg
    api_msg="$(extract_api_message "$upload_resp")"
    fail "上传资产 ${filename} 失败（HTTP ${upload_code}${api_msg:+: $api_msg}）"
  fi
}

upload_asset "Helm.dmg" "application/octet-stream"
upload_asset "Helm.app.tar.gz" "application/gzip"
upload_asset "Helm.app.tar.gz.sig" "text/plain; charset=utf-8"
upload_asset "latest.json" "application/json"
upload_asset "SHA256SUMS" "text/plain; charset=utf-8"

publish_resp="$TMP_DIR/publish-release-resp.json"
publish_code="$(curl -sS --connect-timeout 20 -X PATCH -K "$CURL_AUTH_CFG" \
  -H "Content-Type: application/json" \
  --data '{"draft":false,"make_latest":"true"}' \
  -o "$publish_resp" -w '%{http_code}' \
  "https://api.github.com/repos/${REPO}/releases/${RELEASE_ID}")"

if [[ "$publish_code" != "200" ]]; then
  api_msg="$(extract_api_message "$publish_resp")"
  fail "正式发布 GitHub Release 失败（HTTP ${publish_code}${api_msg:+: $api_msg}）"
fi

CREATED_DRAFT_RELEASE_ID=""

HTML_URL="$(node -e '
  const fs = require("node:fs");
  const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  process.stdout.write(String(d?.html_url || ""));
' "$publish_resp")"

if [[ -n "$HTML_URL" ]]; then
  printf '@@RELEASE_URL %s\n' "$HTML_URL"
fi
stage publish done "GitHub Release 发布完成（${TAG}）"
