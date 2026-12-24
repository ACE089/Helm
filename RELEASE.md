# 发布检查

本文件说明公开发布前必须满足的条件、自动化发布流程和验证方法。尚未满足的自动检查项会让 `scripts/check-release.sh` 失败。

## 当前待确认项

- 私下报告渠道需要在 `SECURITY.md` 中确认（启用 GitHub 私有漏洞报告，或补充维护者的私下联系方式）。
- macOS 应用当前使用临时签名（ad-hoc），未经 Apple 公证；如需消除首次打开时的 Gatekeeper 提示，需后续由所有者配置 Developer ID Application 证书与公证凭据。
- npm 与 Cargo 依赖的许可证清单尚未审阅。

## 发布内容

- **源码发布**：GitHub Release 自动附带的源码归档。
- **macOS 通用应用与更新包**（由 `.github/workflows/release.yml` 在推送 `vX.Y.Z` 标签后自动构建并直接发布为正式 Release）：
  - `Helm.dmg`：Apple Silicon / Intel 通用安装包，用于首次安装。
  - `Helm.app.tar.gz` 与 `Helm.app.tar.gz.sig`：应用内更新归档及 Tauri minisign 签名（启用 `requireSignedVersion` 版本绑定校验）。
  - `latest.json`：Tauri 更新清单，供 Helm 客户端检查与验证更新。
  - `SHA256SUMS`：上述全部发布文件的 SHA-256 校验清单。
- 本地开发的 `pnpm tauri build` 不注入更新公钥与私钥，仅用于本地测试，不要直接作为公开版本上传。

## GitHub Release 一次性配置（维护者人工完成）

1. 在本机生成一对专用于 Helm 应用内更新验签的 Tauri 密钥（请妥善离线备份私钥与口令，**切勿提交到仓库**）：

   ```sh
   pnpm tauri signer generate -w /path/to/helm-updater.key
   ```

2. 在 GitHub 仓库的 **Settings → Secrets and variables → Actions** 中配置：
   - **Variables（Repository variables）**：
     - `TAURI_SIGNING_PUBLIC_KEY`：`.key.pub` 公钥文件的完整内容（公开，打包时会写入应用配置）。
   - **Secrets（Repository secrets）**：
     - `TAURI_SIGNING_PRIVATE_KEY`：`.key` 私钥文件的完整内容。
     - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`：生成密钥时设置的口令。

3. 确认仓库的 **Settings → Actions → General → Workflow permissions** 允许工作流使用 `contents: write`（`.github/workflows/release.yml` 仅在发布作业 `publish` 中申请该权限）。

## 每次发布流程

1. 完成下方“发布前检查”，确保主分支干净且所有测试通过。
2. 创建并推送稳定语义化版本标签 `vX.Y.Z`（例如 `v0.2.0`；若使用附注标签，请保持仓库匿名身份）：

   ```sh
   git tag v0.2.0
   git push origin v0.2.0
   ```

3. 等待 GitHub Actions 工作流 **Publish macOS release** 完成：`preflight` 作业会先在 `ubuntu-latest` 上确认该标签尚未发布 Release 并执行配置校验与 `scripts/check-release.sh`；随后 `frontend`（`ubuntu-latest`）与 macOS 构建作业并行启动，macOS 作业优先在单台 Apple Silicon (`macos-15`) 上运行（复用 `main` 分支预热的 `helm-macos-15` Rust 缓存并固定 `TMPDIR` 避免路径重映射破坏缓存，且避免多 runner 排队拥堵；若获取超时则自动回退到 `macos-26` 与 `macos-15-intel`），执行 `cargo test`、构建 Universal `Helm.app`、通过 `scripts/create-dmg.sh`（`hdiutil create -srcfolder` 重试封装）直接生成 `Helm.dmg`、签名并用 `scripts/release.mjs verify` 校验 `Helm.app.tar.gz` 与 `latest.json`、生成 `SHA256SUMS`，最后直接发布为正式 **Release**（并标记为 Latest）。已安装的正式版 Helm 会在启动后与定期后台检查中自动发现新版本。

## 发布前检查

1. 工作区干净（包括未跟踪且未忽略的文件）：

   ```sh
   git status --porcelain --untracked-files=all
   ```

2. 作者与提交者匿名，覆盖所有引用和对象：

   ```sh
   git log --all --format='%an <%ae>|%cn <%ce>' | sort -u
   git for-each-ref --format='%(refname) %(taggername) %(taggeremail)' refs/tags
   git fsck --full
   ```

   提交者必须只有 `ACE089 <149578538+ACE089@users.noreply.github.com>`。不要把旧历史合并进来。

3. 已跟踪文件中没有运行时数据（配置、令牌、快照、日志、密钥）：

   ```sh
   git ls-files
   ```

4. 在源码仓库的独立克隆（`git clone --no-local`，不是已打包的归档）中重复以上检查并构建：

   ```sh
   git clone --no-local . "$(mktemp -d)/helm-check"
   ```

5. 打包产物检查本机路径（脚本不会输出匹配到的具体内容）：

   ```sh
   bash scripts/check-release.sh src-tauri/target/release/bundle/macos/Helm.app/Contents/MacOS/Helm
   ```

6. 在没有开发环境的干净 Mac 上人工验证：下载 `Helm.dmg` 首次安装与打开、选择工作区、只安装一种命令行工具的流程、保护模式的失败提示、应用内检测到新版本后安装并重启生效、卸载与数据保留。

以上全部通过后，才可以发布。`bash scripts/check-release.sh` 会汇总它能自动检查的阻塞项并以非零状态退出。
