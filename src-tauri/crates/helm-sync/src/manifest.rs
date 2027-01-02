//! Deterministic directory manifest scanner, repo discovery, and exclusion /
//! anomaly detection (submodules, Git LFS pointers, escaping symlinks, special
//! files, cross-OS case collisions, secrets, build caches, large files).
//!
//! Uses content SHA-256 + executable bit + size; NEVER uses mtime to settle conflicts.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::os::unix::fs::{FileTypeExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use helm_core::headless_ops::{discover_repositories, sha256_hex};
use helm_core::protocol::{CoreError, ManifestEntry, ManifestEntryKind, RepoId};
use helm_core::publish::{has_private_key_marker, is_sensitive_repo_path};
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const DEFAULT_MAX_FILE_BYTES: u64 = 20 * 1024 * 1024; // 20 MiB

const BUILD_CACHE_DIRS: &[&str] = &[
    "target",
    "dist",
    "build",
    ".next",
    ".nuxt",
    ".turbo",
    ".cache",
    ".parcel-cache",
    ".vite",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    "coverage",
    ".gradle",
    "out",
];

const DEPENDENCY_DIRS: &[&str] = &[
    "node_modules",
    ".venv",
    "venv",
    ".pnpm-store",
    "Pods",
    "bower_components",
];

const FORBIDDEN_WINDOWS_NAMES: &[&str] = &[
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
    "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ExclusionKind {
    Ignored,
    Secret,
    BuildCache,
    DependencyDir,
    LargeFile,
    Submodule,
    LfsPointer,
    EscapingSymlink,
    DanglingSymlink,
    SpecialFile,
    CaseCollision,
    InvalidFilename,
}

impl ExclusionKind {
    pub fn category_label(self) -> &'static str {
        match self {
            Self::Ignored => "ignored",
            Self::Secret => "secret",
            Self::BuildCache => "buildCache",
            Self::DependencyDir => "dependencyDir",
            Self::LargeFile => "largeFile",
            Self::Submodule => "submodule",
            Self::LfsPointer => "lfs",
            Self::EscapingSymlink => "escapingSymlink",
            Self::DanglingSymlink => "danglingSymlink",
            Self::SpecialFile => "specialFile",
            Self::CaseCollision => "caseCollision",
            Self::InvalidFilename => "invalidFilename",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestWarning {
    pub rel_path: String,
    pub kind: ExclusionKind,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanOptions {
    pub max_file_bytes: u64,
    pub respect_gitignore: bool,
    /// When scanning a non-Git parent directory, skip nested subdirectories
    /// containing `.git` because they are managed as separate repositories (§1).
    pub skip_nested_git_repos: bool,
    /// Explicit opt-in relative paths that bypass default build/ignore/large-file exclusions
    /// (still never bypasses escaping symlinks, special files, or `.git` internals).
    #[serde(default)]
    pub include_paths: Vec<String>,
    /// Detect case-insensitive path collisions upfront (§2.2).
    pub check_case_collisions: bool,
}

impl Default for ScanOptions {
    fn default() -> Self {
        Self {
            max_file_bytes: DEFAULT_MAX_FILE_BYTES,
            respect_gitignore: true,
            skip_nested_git_repos: true,
            include_paths: Vec::new(),
            check_case_collisions: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStateMeta {
    pub branch: Option<String>,
    pub head_oid: Option<String>,
    pub index_stamp: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScannedManifest {
    pub root: PathBuf,
    pub entries: BTreeMap<String, ManifestEntry>,
    pub excluded_count: u32,
    pub excluded_categories: Vec<String>,
    pub warnings: Vec<ManifestWarning>,
    pub revision: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredWorkspaceRepo {
    pub rel_path: String,
    pub name: String,
    pub abs_path: PathBuf,
    pub is_git: bool,
}

/// Discovers repositories inside `root`:
/// - If `root/.git` exists: returns single Git repo (`rel_path: "."`).
/// - Else discovers nested Git repos up to `max_depth` (default 2, clamped 1..=4).
/// - If no Git repos exist anywhere under `root`: returns `root` itself with `is_git: false`
///   so plain-folder workspaces work seamlessly (M4).
pub fn discover_workspace_repos(
    root: &Path,
    max_depth: Option<u32>,
) -> Result<Vec<DiscoveredWorkspaceRepo>, CoreError> {
    if !root.is_dir() {
        return Err(CoreError::bad_request(format!(
            "工作区目录不存在：{}",
            root.display()
        )));
    }
    let git_repos = discover_repositories(root, max_depth)?;
    if !git_repos.is_empty() {
        return Ok(git_repos
            .into_iter()
            .map(|r| DiscoveredWorkspaceRepo {
                rel_path: r.rel_path,
                name: r.name,
                abs_path: r.abs_path,
                is_git: true,
            })
            .collect());
    }
    let name = root
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "folder".to_owned());
    Ok(vec![DiscoveredWorkspaceRepo {
        rel_path: ".".to_owned(),
        name,
        abs_path: root.to_path_buf(),
        is_git: false,
    }])
}

/// Validates repo mappings, forbidding two distinct mappings from pointing to the
/// same canonical real directory (V4 §1).
pub fn validate_repo_mappings(mappings: &[(RepoId, PathBuf)]) -> Result<(), CoreError> {
    let mut seen: HashMap<PathBuf, RepoId> = HashMap::new();
    for (repo_id, path) in mappings {
        if path.as_os_str().is_empty() {
            return Err(CoreError::bad_request(format!(
                "仓库 {repo_id} 的映射路径不能为空"
            )));
        }
        let normalized = canonicalize_or_normalize(path)?;
        if let Some(prev) = seen.insert(normalized.clone(), repo_id.clone()) {
            return Err(CoreError::bad_request(format!(
                "仓库映射冲突：{prev} 与 {repo_id} 指向同一真实目录 {}",
                normalized.display()
            )));
        }
    }
    Ok(())
}

fn canonicalize_or_normalize(path: &Path) -> Result<PathBuf, CoreError> {
    if let Ok(canon) = fs::canonicalize(path) {
        return Ok(canon);
    }
    // Canonicalize the deepest existing ancestor so symlinks in parent dirs still collide accurately.
    let mut existing = path.to_path_buf();
    let mut tail = Vec::new();
    while !existing.exists() {
        let Some(name) = existing.file_name() else {
            break;
        };
        tail.push(name.to_os_string());
        let Some(parent) = existing.parent() else {
            break;
        };
        existing = parent.to_path_buf();
    }
    let mut base = fs::canonicalize(&existing).unwrap_or(existing);
    for seg in tail.into_iter().rev() {
        base.push(seg);
    }
    let mut clean = PathBuf::new();
    for comp in base.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                clean.pop();
            }
            other => clean.push(other.as_os_str()),
        }
    }
    Ok(clean)
}

pub fn normalize_rel_path(raw: &str) -> Result<String, CoreError> {
    let posix = raw.replace('\\', "/");
    let trimmed = posix.trim_start_matches("./");
    if trimmed.is_empty() || trimmed.starts_with('/') || trimmed.contains('\0') {
        return Err(CoreError::bad_request(format!("非法相对路径：{raw}")));
    }
    let mut segs = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(CoreError::bad_request(format!("非法相对路径：{raw}")));
        }
        segs.push(seg);
    }
    Ok(segs.join("/"))
}

pub fn is_binary_bytes(bytes: &[u8]) -> bool {
    let sample = &bytes[..bytes.len().min(8192)];
    if sample.contains(&0) {
        return true;
    }
    std::str::from_utf8(sample).is_err() && std::str::from_utf8(bytes).is_err()
}

pub fn is_git_lfs_pointer(bytes: &[u8]) -> bool {
    if bytes.len() > 1024 {
        return false;
    }
    let Ok(text) = std::str::from_utf8(bytes) else {
        return false;
    };
    let mut has_version = false;
    let mut has_oid = false;
    let mut has_size = false;
    for line in text.lines() {
        if line.starts_with("version https://git-lfs.github.com/spec/v1") {
            has_version = true;
        } else if line.starts_with("oid sha256:") {
            has_oid = true;
        } else if line.starts_with("size ") {
            has_size = true;
        }
    }
    has_version && has_oid && has_size
}

fn check_unrepresentable_filename(rel_path: &str) -> Option<String> {
    for seg in rel_path.split('/') {
        if seg.contains('\0') || seg.contains('\n') || seg.contains('\r') {
            return Some("文件名包含控制字符".to_owned());
        }
        if seg.ends_with(' ') || seg.ends_with('.') {
            return Some("文件名以空格或点结尾，在部分文件系统上不可表示".to_owned());
        }
        if seg
            .chars()
            .any(|c| matches!(c, '<' | '>' | ':' | '"' | '\\' | '|' | '?' | '*'))
        {
            return Some("文件名包含跨文件系统保留字符".to_owned());
        }
        let stem = seg.split('.').next().unwrap_or(seg).to_ascii_lowercase();
        if FORBIDDEN_WINDOWS_NAMES.contains(&stem.as_str()) {
            return Some(format!("文件名 {seg} 为保留设备名"));
        }
    }
    None
}

fn parse_gitmodules_paths(root: &Path) -> HashSet<String> {
    let mut out = HashSet::new();
    let Ok(text) = fs::read_to_string(root.join(".gitmodules")) else {
        return out;
    };
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("path") {
            if let Some((_, val)) = rest.split_once('=') {
                let p = val.trim().trim_matches('"').replace('\\', "/");
                if !p.is_empty() {
                    out.insert(p);
                }
            }
        }
    }
    out
}

fn build_gitignore(root: &Path) -> Option<Gitignore> {
    let gi_path = root.join(".gitignore");
    if !gi_path.is_file() {
        return None;
    }
    let mut builder = GitignoreBuilder::new(root);
    let _ = builder.add(&gi_path);
    builder.build().ok()
}

/// Computes a deterministic revision digest over a manifest and optional Git metadata.
/// Intentionally ignores mtime so touch/checkout jitter never triggers false staleness.
pub fn compute_revision(
    entries: &BTreeMap<String, ManifestEntry>,
    git_meta: Option<&GitStateMeta>,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"helm-sync-rev-v1\n");
    if let Some(gm) = git_meta {
        hasher.update(b"branch=");
        hasher.update(gm.branch.as_deref().unwrap_or("").as_bytes());
        hasher.update(b"\nhead=");
        hasher.update(gm.head_oid.as_deref().unwrap_or("").as_bytes());
        hasher.update(b"\nindex=");
        hasher.update(gm.index_stamp.as_deref().unwrap_or("").as_bytes());
        hasher.update(b"\n");
    }
    for (rel, entry) in entries {
        hasher.update(rel.as_bytes());
        hasher.update(b"\0");
        hasher.update(match entry.kind {
            ManifestEntryKind::File => b"F",
            ManifestEntryKind::Symlink => b"L",
            ManifestEntryKind::Submodule => b"M",
            ManifestEntryKind::Special => b"S",
        });
        hasher.update(if entry.executable { b"1" } else { b"0" });
        hasher.update(entry.size.to_le_bytes());
        hasher.update(entry.sha256.as_deref().unwrap_or("").as_bytes());
        hasher.update(entry.symlink_target.as_deref().unwrap_or("").as_bytes());
        hasher.update(b"\n");
    }
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

/// Scans `root` into a deterministic `ScannedManifest`, reporting all exclusions,
/// security skips, and filesystem/Git anomalies upfront.
pub fn scan_directory(root: &Path, opts: &ScanOptions) -> Result<ScannedManifest, CoreError> {
    if !root.is_dir() {
        return Err(CoreError::bad_request(format!(
            "待扫描目录不存在：{}",
            root.display()
        )));
    }
    let canon_root = fs::canonicalize(root).map_err(|e| CoreError::io(e.to_string()))?;
    let submodules = parse_gitmodules_paths(&canon_root);
    let gitignore = if opts.respect_gitignore {
        build_gitignore(&canon_root)
    } else {
        None
    };
    let explicit_includes: HashSet<String> = opts
        .include_paths
        .iter()
        .filter_map(|p| normalize_rel_path(p).ok())
        .collect();

    let mut entries: BTreeMap<String, ManifestEntry> = BTreeMap::new();
    let mut warnings: Vec<ManifestWarning> = Vec::new();
    let mut excluded_count: u32 = 0;
    let mut categories: BTreeSet<String> = BTreeSet::new();

    #[allow(clippy::too_many_arguments)]
    fn walk(
        canon_root: &Path,
        current_dir: &Path,
        rel_prefix: &str,
        opts: &ScanOptions,
        submodules: &HashSet<String>,
        gitignore: Option<&Gitignore>,
        explicit_includes: &HashSet<String>,
        entries: &mut BTreeMap<String, ManifestEntry>,
        warnings: &mut Vec<ManifestWarning>,
        excluded_count: &mut u32,
        categories: &mut BTreeSet<String>,
    ) -> Result<(), CoreError> {
        let mut dir_entries: Vec<(String, PathBuf)> = fs::read_dir(current_dir)
            .map_err(|e| CoreError::io(format!("读取目录失败：{} ({e})", current_dir.display())))?
            .flatten()
            .map(|e| (e.file_name().to_string_lossy().into_owned(), e.path()))
            .collect();
        dir_entries.sort_by(|a, b| a.0.cmp(&b.0));

        for (name, path) in dir_entries {
            // Never scan `.git` or Helm internal sync metadata directories. Keep
            // exact exclusions for user-managed paths so a previous baseline entry
            // is not later misclassified as a deletion.
            if name == ".git" {
                continue;
            }
            let rel_path = if rel_prefix.is_empty() {
                name.clone()
            } else {
                format!("{rel_prefix}/{name}")
            };

            if name == ".worktree" || name == ".helm-sync-stage" {
                warnings.push(ManifestWarning {
                    rel_path,
                    kind: ExclusionKind::Ignored,
                    detail: "Helm 内部同步目录，已跳过".to_owned(),
                });
                *excluded_count += 1;
                categories.insert(ExclusionKind::Ignored.category_label().to_owned());
                continue;
            }

            let meta = match fs::symlink_metadata(&path) {
                Ok(m) => m,
                Err(e) => {
                    warnings.push(ManifestWarning {
                        rel_path,
                        kind: ExclusionKind::SpecialFile,
                        detail: format!("无法读取文件元数据：{e}"),
                    });
                    *excluded_count += 1;
                    categories.insert(ExclusionKind::SpecialFile.category_label().to_owned());
                    continue;
                }
            };

            let ft = meta.file_type();
            let opted_in = explicit_includes.contains(&rel_path);

            // Check unrepresentable filenames upfront.
            if let Some(reason) = check_unrepresentable_filename(&rel_path) {
                warnings.push(ManifestWarning {
                    rel_path,
                    kind: ExclusionKind::InvalidFilename,
                    detail: reason,
                });
                *excluded_count += 1;
                categories.insert(ExclusionKind::InvalidFilename.category_label().to_owned());
                continue;
            }

            // Special Unix files (FIFO, socket, block/char device).
            if ft.is_fifo() || ft.is_socket() || ft.is_block_device() || ft.is_char_device() {
                warnings.push(ManifestWarning {
                    rel_path,
                    kind: ExclusionKind::SpecialFile,
                    detail: "特殊设备/管道/套接字文件不支持同步，已跳过".to_owned(),
                });
                *excluded_count += 1;
                categories.insert(ExclusionKind::SpecialFile.category_label().to_owned());
                continue;
            }

            // Symlinks: reject escaping/dangling symlinks upfront (§2.2).
            if ft.is_symlink() {
                let target = fs::read_link(&path).ok();
                let target_str = target
                    .as_ref()
                    .map(|t| t.to_string_lossy().into_owned())
                    .unwrap_or_default();
                let resolved = fs::canonicalize(&path);
                match resolved {
                    Ok(canon_target) if canon_target.starts_with(canon_root) => {
                        let mtime_ms = meta
                            .modified()
                            .ok()
                            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                            .map(|d| d.as_millis() as u64)
                            .unwrap_or(0);
                        entries.insert(
                            rel_path.clone(),
                            ManifestEntry {
                                rel_path,
                                kind: ManifestEntryKind::Symlink,
                                size: target_str.len() as u64,
                                sha256: Some(sha256_hex(target_str.as_bytes())),
                                executable: false,
                                symlink_target: Some(target_str),
                                mtime_ms,
                            },
                        );
                    }
                    Ok(_) => {
                        warnings.push(ManifestWarning {
                            rel_path,
                            kind: ExclusionKind::EscapingSymlink,
                            detail: format!("越界软链接（指向工作区外：{target_str}），已拒绝同步"),
                        });
                        *excluded_count += 1;
                        categories.insert(ExclusionKind::EscapingSymlink.category_label().to_owned());
                    }
                    Err(_) => {
                        warnings.push(ManifestWarning {
                            rel_path,
                            kind: ExclusionKind::DanglingSymlink,
                            detail: format!("悬空软链接（目标不存在：{target_str}），已跳过"),
                        });
                        *excluded_count += 1;
                        categories.insert(ExclusionKind::DanglingSymlink.category_label().to_owned());
                    }
                }
                continue;
            }

            if ft.is_dir() {
                // Submodule check (`.gitmodules` entry or nested `.git` inside a Git repo).
                if submodules.contains(&rel_path) {
                    warnings.push(ManifestWarning {
                        rel_path,
                        kind: ExclusionKind::Submodule,
                        detail: "检测到 Git 子模块，首版需单独管理，未纳入文件同步".to_owned(),
                    });
                    *excluded_count += 1;
                    categories.insert(ExclusionKind::Submodule.category_label().to_owned());
                    continue;
                }
                if opts.skip_nested_git_repos && path.join(".git").exists() {
                    // Nested repositories are managed as separate mappings; retain
                    // their paths as explicit exclusions so old parent baselines do
                    // not turn them into false recursive deletions.
                    warnings.push(ManifestWarning {
                        rel_path,
                        kind: ExclusionKind::Submodule,
                        detail: "检测到嵌套 Git 仓库，已跳过".to_owned(),
                    });
                    *excluded_count += 1;
                    categories.insert(ExclusionKind::Submodule.category_label().to_owned());
                    continue;
                }
                if !opted_in {
                    if DEPENDENCY_DIRS.contains(&name.as_str()) {
                        warnings.push(ManifestWarning {
                            rel_path,
                            kind: ExclusionKind::DependencyDir,
                            detail: "依赖目录默认排除".to_owned(),
                        });
                        *excluded_count += 1;
                        categories.insert(ExclusionKind::DependencyDir.category_label().to_owned());
                        continue;
                    }
                    if BUILD_CACHE_DIRS.contains(&name.as_str()) {
                        warnings.push(ManifestWarning {
                            rel_path,
                            kind: ExclusionKind::BuildCache,
                            detail: "构建缓存目录默认排除".to_owned(),
                        });
                        *excluded_count += 1;
                        categories.insert(ExclusionKind::BuildCache.category_label().to_owned());
                        continue;
                    }
                    if let Some(gi) = gitignore {
                        if gi.matched_path_or_any_parents(&path, true).is_ignore() {
                            warnings.push(ManifestWarning {
                                rel_path,
                                kind: ExclusionKind::Ignored,
                                detail: "被 .gitignore 排除".to_owned(),
                            });
                            *excluded_count += 1;
                            categories.insert(ExclusionKind::Ignored.category_label().to_owned());
                            continue;
                        }
                    }
                }
                walk(
                    canon_root,
                    &path,
                    &rel_path,
                    opts,
                    submodules,
                    gitignore,
                    explicit_includes,
                    entries,
                    warnings,
                    excluded_count,
                    categories,
                )?;
                continue;
            }

            if !ft.is_file() {
                continue;
            }

            // Gitignore check (unless explicitly opted in).
            if !opted_in {
                if let Some(gi) = gitignore {
                    if gi.matched_path_or_any_parents(&path, false).is_ignore() {
                        warnings.push(ManifestWarning {
                            rel_path,
                            kind: ExclusionKind::Ignored,
                            detail: "被 .gitignore 排除".to_owned(),
                        });
                        *excluded_count += 1;
                        categories.insert(ExclusionKind::Ignored.category_label().to_owned());
                        continue;
                    }
                }
            }

            // Default secret filename exclusion (unless explicitly opted in, still warn).
            if is_sensitive_repo_path(&rel_path) {
                warnings.push(ManifestWarning {
                    rel_path,
                    kind: ExclusionKind::Secret,
                    detail: "疑似凭据或密钥文件，默认已排除".to_owned(),
                });
                *excluded_count += 1;
                categories.insert(ExclusionKind::Secret.category_label().to_owned());
                continue;
            }

            let size = meta.len();
            if !opted_in && size > opts.max_file_bytes {
                warnings.push(ManifestWarning {
                    rel_path,
                    kind: ExclusionKind::LargeFile,
                    detail: format!(
                        "文件大小 {} 字节超过默认上限 {} 字节，已默认排除",
                        size, opts.max_file_bytes
                    ),
                });
                *excluded_count += 1;
                categories.insert(ExclusionKind::LargeFile.category_label().to_owned());
                continue;
            }

            // Stream SHA-256 while sniffing head bytes for Git LFS pointer & private keys.
            let mut file = File::open(&path)
                .map_err(|e| CoreError::io(format!("读取文件失败：{} ({e})", path.display())))?;
            let mut hasher = Sha256::new();
            let mut head = Vec::new();
            let mut buf = [0u8; 32 * 1024];
            loop {
                let n = file
                    .read(&mut buf)
                    .map_err(|e| CoreError::io(format!("读取文件失败：{} ({e})", path.display())))?;
                if n == 0 {
                    break;
                }
                if head.len() < 4096 {
                    let take = (4096 - head.len()).min(n);
                    head.extend_from_slice(&buf[..take]);
                }
                hasher.update(&buf[..n]);
            }

            if size <= 1024 && is_git_lfs_pointer(&head) {
                warnings.push(ManifestWarning {
                    rel_path,
                    kind: ExclusionKind::LfsPointer,
                    detail: "检测到 Git LFS 指针文件，请确认 LFS 对象同步策略".to_owned(),
                });
                *excluded_count += 1;
                categories.insert(ExclusionKind::LfsPointer.category_label().to_owned());
                continue;
            }

            if has_private_key_marker(&head) {
                warnings.push(ManifestWarning {
                    rel_path,
                    kind: ExclusionKind::Secret,
                    detail: "文件内容包含私钥块，已默认排除".to_owned(),
                });
                *excluded_count += 1;
                categories.insert(ExclusionKind::Secret.category_label().to_owned());
                continue;
            }

            let digest = hasher.finalize();
            let mut sha_hex = String::with_capacity(64);
            for b in digest {
                use std::fmt::Write as _;
                let _ = write!(&mut sha_hex, "{b:02x}");
            }
            let executable = (meta.permissions().mode() & 0o111) != 0;
            let mtime_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);

            entries.insert(
                rel_path.clone(),
                ManifestEntry {
                    rel_path,
                    kind: ManifestEntryKind::File,
                    size,
                    sha256: Some(sha_hex),
                    executable,
                    symlink_target: None,
                    mtime_ms,
                },
            );
        }
        Ok(())
    }

    walk(
        &canon_root,
        &canon_root,
        "",
        opts,
        &submodules,
        gitignore.as_ref(),
        &explicit_includes,
        &mut entries,
        &mut warnings,
        &mut excluded_count,
        &mut categories,
    )?;

    // Upfront case-collision check within the scanned directory (catches Linux->macOS collisions).
    if opts.check_case_collisions {
        let mut lower_map: HashMap<String, Vec<String>> = HashMap::new();
        for rel in entries.keys() {
            lower_map
                .entry(rel.to_ascii_lowercase())
                .or_default()
                .push(rel.clone());
        }
        for (_, paths) in lower_map {
            if paths.len() > 1 {
                categories.insert(ExclusionKind::CaseCollision.category_label().to_owned());
                for p in &paths {
                    warnings.push(ManifestWarning {
                        rel_path: p.clone(),
                        kind: ExclusionKind::CaseCollision,
                        detail: format!("路径存在大小写碰撞：{}", paths.join(" / ")),
                    });
                }
            }
        }
    }

    let revision = compute_revision(&entries, None);
    Ok(ScannedManifest {
        root: canon_root,
        entries,
        excluded_count,
        excluded_categories: categories.into_iter().collect(),
        warnings,
        revision,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(1);

    struct Tmp(PathBuf);
    impl Tmp {
        fn new(tag: &str) -> Self {
            let n = SEQ.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!("helm-sync-man-{tag}-{}-{n}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn scanner_excludes_defaults_and_reports_anomalies_and_skips_nested_git() {
        let tmp = Tmp::new("scan");
        let root = tmp.0.join("ws");
        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::create_dir_all(root.join("nested_repo/.git")).unwrap();

        fs::write(root.join("src/main.rs"), "fn main() {}\n").unwrap();
        fs::write(root.join("node_modules/pkg/index.js"), "ignored").unwrap();
        fs::write(root.join("nested_repo/a.txt"), "nested").unwrap();
        fs::write(root.join(".gitignore"), "ignored.txt\nignored-dir/\n").unwrap();
        fs::write(root.join("ignored.txt"), "ignored file").unwrap();
        fs::create_dir_all(root.join("ignored-dir")).unwrap();
        fs::write(root.join("ignored-dir/child.txt"), "ignored child").unwrap();
        fs::write(root.join(".env"), "TOKEN=secret").unwrap();
        fs::write(
            root.join("lfs.bin"),
            "version https://git-lfs.github.com/spec/v1\noid sha256:0123456789abcdef\nsize 1234\n",
        )
        .unwrap();

        // Escaping symlink pointing outside root
        let outside = tmp.0.join("outside.txt");
        fs::write(&outside, "outside").unwrap();
        std::os::unix::fs::symlink(&outside, root.join("escape_link")).unwrap();

        let scanned = scan_directory(&root, &ScanOptions::default()).unwrap();
        assert!(scanned.entries.contains_key("src/main.rs"));
        assert!(!scanned.entries.contains_key("node_modules/pkg/index.js"));
        assert!(!scanned.entries.contains_key("nested_repo/a.txt"));
        assert!(!scanned.entries.contains_key("ignored.txt"));
        assert!(!scanned.entries.contains_key("ignored-dir/child.txt"));
        assert!(!scanned.entries.contains_key(".env"));
        assert!(!scanned.entries.contains_key("lfs.bin"));
        assert!(!scanned.entries.contains_key("escape_link"));

        let kinds: HashSet<ExclusionKind> = scanned.warnings.iter().map(|w| w.kind).collect();
        assert!(kinds.contains(&ExclusionKind::Secret));
        assert!(kinds.contains(&ExclusionKind::LfsPointer));
        assert!(kinds.contains(&ExclusionKind::EscapingSymlink));
        assert!(kinds.contains(&ExclusionKind::Ignored));
        assert!(scanned.warnings.iter().any(|w| w.rel_path == "node_modules"));
        assert!(scanned.warnings.iter().any(|w| w.rel_path == "nested_repo"));
        assert!(scanned.warnings.iter().any(|w| w.rel_path == "ignored-dir"));
        assert!(scanned.warnings.iter().any(|w| w.rel_path == "ignored.txt"));
    }

    #[test]
    fn validate_repo_mappings_rejects_duplicate_canonical_targets() {
        let tmp = Tmp::new("map");
        let real = tmp.0.join("orders");
        fs::create_dir_all(&real).unwrap();
        let alias = tmp.0.join("orders-link");
        std::os::unix::fs::symlink(&real, &alias).unwrap();

        let err = validate_repo_mappings(&[
            (RepoId::from("r1"), real.clone()),
            (RepoId::from("r2"), alias),
        ])
        .unwrap_err();
        assert!(err.message.contains("映射冲突"));
    }
}
