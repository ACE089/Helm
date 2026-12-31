use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::task::JoinSet;

pub(crate) const MAX_DIFF_BYTES: usize = 250 * 1024;
const MAX_SNIPPET_CHARS: usize = 4_000;
const BINARY_CHECK_BYTES: usize = 8_192;
pub(crate) const MAX_WORKTREE_HASH_BYTES: u64 = 2 * 1024 * 1024;
const MAX_CONTEXT_BLOB_BYTES: u64 = 2 * 1024 * 1024;
const MAX_CONTEXT_LINES_PER_REQUEST: u32 = 500;
const HASH_OBJECT_BATCH_SIZE: usize = 200;
const MAX_FILE_STATUS_ENTRIES: usize = 20_000;
pub(crate) const GIT_OP_TIMEOUT: Duration = Duration::from_secs(15);
const GIT_SYNC_TIMEOUT: Duration = Duration::from_secs(30);

const IGNORED_DIRS: &[&str] = &[
    ".git",
    ".idea",
    ".vscode",
    ".gradle",
    ".mvn",
    ".settings",
    "node_modules",
    "target",
    "build",
    "dist",
    "out",
    "bin",
    "logs",
    "tmp",
    "temp",
    "__pycache__",
    ".venv",
    "venv",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitError {
    pub code: &'static str,
    pub message: String,
}

impl GitError {
    pub fn bad_request(message: impl Into<String>) -> Self {
        Self {
            code: "bad_request",
            message: message.into(),
        }
    }

    pub fn io(message: impl Into<String>) -> Self {
        Self {
            code: "io",
            message: message.into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RepoFileChange {
    pub path: String,
    pub old_path: Option<String>,
    pub workspace_rel_path: String,
    pub status: String,
    pub staged: bool,
    pub additions: Option<u64>,
    pub deletions: Option<u64>,
    pub worktree_hash: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RepoSummary {
    pub merge_head: Option<String>,
    pub index_stamp: String,
    pub stash_count: usize,
    pub rel_path: String,
    pub name: String,
    pub abs_path: String,
    pub branch: String,
    pub detached: bool,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub unpushed_commits: u32,
    pub has_head: bool,
    pub staged: Vec<RepoFileChange>,
    pub unstaged: Vec<RepoFileChange>,
    pub total_changed: usize,
    pub additions: u64,
    pub deletions: u64,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceGitSnapshot {
    pub cwd: String,
    pub repos: Vec<RepoSummary>,
    pub total_changed_files: usize,
    pub total_additions: u64,
    pub total_deletions: u64,
    pub scanned_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceGitFileStatuses {
    pub files: HashMap<String, String>,
    pub repo_stamps: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffLine {
    #[serde(rename = "type")]
    pub kind: String,
    pub old_line: Option<u32>,
    pub new_line: Option<u32>,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffHunk {
    pub header: String,
    pub section_heading: String,
    pub old_start: u32,
    pub old_count: u32,
    pub new_start: u32,
    pub new_count: u32,
    pub lines: Vec<GitDiffLine>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitFileDiff {
    pub repo_rel_path: String,
    pub file_path: String,
    pub workspace_rel_path: String,
    pub staged: bool,
    pub hunks: Vec<GitDiffHunk>,
    pub additions: u64,
    pub deletions: u64,
    pub first_changed_line: u32,
    pub is_binary: bool,
    pub is_truncated: bool,
    pub raw_snippet: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_blob_oid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum GitDiffContextSource {
    Workspace {
        staged: bool,
        #[serde(default, rename = "oldPath")]
        old_path: Option<String>,
    },
    Tree {
        #[serde(rename = "baseTree")]
        base_tree: String,
        #[serde(default, rename = "oldPath")]
        old_path: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffContextLines {
    pub lines: Vec<String>,
    pub start_line: u32,
    pub end_line: u32,
    pub total_lines: u32,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitActionResult {
    pub ok: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitResult {
    pub ok: bool,
    pub commit_hash: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitSyncResult {
    pub ok: bool,
    pub output: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredRepo {
    pub rel_path: String,
    pub name: String,
    pub abs_path: PathBuf,
}

pub(crate) struct GitOutput {
    pub(crate) stdout: Vec<u8>,
    pub(crate) stderr: String,
    pub(crate) exit_code: i32,
}

impl GitOutput {
    pub(crate) fn stdout_lossy(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }
}

/// Resolves the `git` binary from an optional login PATH, the process `PATH`, or common macOS
/// locations, falling back to `"git"`.
pub fn resolve_git_bin(login_path: Option<&str>) -> PathBuf {
    let mut search_dirs: Vec<PathBuf> = Vec::new();
    if let Some(lp) = login_path {
        search_dirs.extend(std::env::split_paths(lp));
    }
    if let Some(env_path) = std::env::var_os("PATH") {
        search_dirs.extend(std::env::split_paths(&env_path));
    }
    for fallback in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"] {
        search_dirs.push(PathBuf::from(fallback));
    }

    for dir in search_dirs {
        let candidate = dir.join("git");
        if is_executable_file(&candidate) {
            return candidate;
        }
    }

    PathBuf::from("git")
}

#[cfg(unix)]
fn is_executable_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path)
        .map(|meta| meta.is_file() && (meta.permissions().mode() & 0o111 != 0))
        .unwrap_or(false)
}

#[cfg(not(unix))]
fn is_executable_file(path: &Path) -> bool {
    path.is_file()
}

static GIT_LOGIN_PATH: OnceLock<String> = OnceLock::new();

#[cfg(test)]
tokio::task_local! {
    static TEST_GIT_PATH_OVERRIDE: String;
}

/// Caches the user's login-shell `PATH` so all `git` child processes inherit it
/// (e.g. for hooks calling `node` or external credential helpers).
pub fn cache_login_path(login_path: &str) {
    if !login_path.trim().is_empty() {
        let _ = GIT_LOGIN_PATH.set(login_path.to_string());
    }
}

pub(crate) fn cached_login_path() -> Option<&'static str> {
    GIT_LOGIN_PATH.get().map(String::as_str)
}

/// Builds the `PATH` for `git` child processes by combining `~/.local/bin`,
/// the user's login-shell `PATH`, macOS fallback directories (including
/// `/opt/homebrew/bin` and `/usr/local/bin`), and any additional entries from
/// the current process `PATH`.
pub fn build_git_path(
    home: Option<&str>,
    login_path: Option<&str>,
    process_path: Option<&str>,
) -> String {
    let mut entries: Vec<String> = crate::cli_env::build_path(home, login_path)
        .split(':')
        .filter(|entry| !entry.is_empty())
        .map(String::from)
        .collect();
    if let Some(process_path) = process_path {
        entries.extend(
            process_path
                .split(':')
                .filter(|entry| !entry.is_empty())
                .map(String::from),
        );
    }
    let mut seen = HashSet::new();
    entries.retain(|entry| seen.insert(entry.clone()));
    entries.join(":")
}

pub(crate) fn effective_git_path() -> String {
    #[cfg(test)]
    if let Ok(overridden) = TEST_GIT_PATH_OVERRIDE.try_with(Clone::clone) {
        return overridden;
    }
    let home = std::env::var("HOME").ok();
    let process_path = std::env::var("PATH").ok();
    build_git_path(home.as_deref(), cached_login_path(), process_path.as_deref())
}

pub(crate) async fn run_git(
    git_bin: &Path,
    cwd: &Path,
    args: &[&str],
    timeout: Duration,
) -> GitOutput {
    run_git_impl(git_bin, cwd, &[], args, timeout).await
}

pub(crate) async fn run_git_impl(
    git_bin: &Path,
    cwd: &Path,
    extra_env: &[(&str, &std::ffi::OsStr)],
    args: &[&str],
    timeout: Duration,
) -> GitOutput {
    let mut cmd = Command::new(git_bin);
    cmd.args(args)
        .current_dir(cwd)
        .env("PATH", effective_git_path())
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (key, value) in extra_env {
        cmd.env(key, value);
    }

    match tokio::time::timeout(timeout, cmd.output()).await {
        Ok(Ok(output)) => GitOutput {
            stdout: output.stdout,
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
            exit_code: output.status.code().unwrap_or(if output.status.success() { 0 } else { 1 }),
        },
        Ok(Err(err)) => GitOutput {
            stdout: Vec::new(),
            stderr: err.to_string(),
            exit_code: 1,
        },
        Err(_) => GitOutput {
            stdout: Vec::new(),
            stderr: format!("git 命令超时（{}s）", timeout.as_secs()),
            exit_code: 124,
        },
    }
}

async fn read_stream_bounded<R>(mut reader: R, max_keep: usize) -> std::io::Result<Vec<u8>>
where
    R: tokio::io::AsyncRead + Unpin,
{
    let mut kept = Vec::with_capacity(max_keep.min(64 * 1024));
    let mut buf = [0u8; 16 * 1024];
    loop {
        let n = reader.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        if kept.len() < max_keep {
            let take = (max_keep - kept.len()).min(n);
            kept.extend_from_slice(&buf[..take]);
        }
    }
    Ok(kept)
}

/// Runs `git` with bounded retained stdout/stderr while still draining both pipes to EOF so the
/// child never blocks on a full pipe buffer. Timeout and spawn failures return non-zero exit codes.
pub(crate) async fn run_git_bounded(
    git_bin: &Path,
    cwd: &Path,
    args: &[&str],
    timeout: Duration,
    max_keep_stdout: usize,
) -> GitOutput {
    const MAX_STDERR_BYTES: usize = 64 * 1024;
    let mut cmd = Command::new(git_bin);
    cmd.args(args)
        .current_dir(cwd)
        .env("PATH", effective_git_path())
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(err) => {
            return GitOutput {
                stdout: Vec::new(),
                stderr: err.to_string(),
                exit_code: 1,
            }
        }
    };
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let run = async {
        let out_fut = async {
            match stdout_pipe {
                Some(pipe) => read_stream_bounded(pipe, max_keep_stdout).await,
                None => Ok(Vec::new()),
            }
        };
        let err_fut = async {
            match stderr_pipe {
                Some(pipe) => read_stream_bounded(pipe, MAX_STDERR_BYTES).await,
                None => Ok(Vec::new()),
            }
        };
        let (out_res, err_res) = tokio::join!(out_fut, err_fut);
        let status_res = child.wait().await;
        (out_res, err_res, status_res)
    };

    match tokio::time::timeout(timeout, run).await {
        Ok((out_res, err_res, status_res)) => match (out_res, err_res, status_res) {
            (Ok(stdout), Ok(stderr), Ok(status)) => GitOutput {
                exit_code: status.code().unwrap_or(if status.success() { 0 } else { 1 }),
                stdout,
                stderr: String::from_utf8_lossy(&stderr).into_owned(),
            },
            _ => GitOutput {
                stdout: Vec::new(),
                stderr: "读取 git 输出失败".to_string(),
                exit_code: 1,
            },
        },
        Err(_) => {
            let _ = child.kill().await;
            GitOutput {
                stdout: Vec::new(),
                stderr: format!("git 命令超时（{}s）", timeout.as_secs()),
                exit_code: 124,
            }
        }
    }
}

fn fnv1a_mix(state: &mut u64, bytes: &[u8]) {
    for byte in bytes {
        *state ^= u64::from(*byte);
        *state = state.wrapping_mul(0x100000001b3);
    }
}

fn extract_porcelain_v2_path_bytes(record: &[u8]) -> Option<&[u8]> {
    if record.starts_with(b"? ") {
        return Some(&record[2..]);
    }
    let spaces_needed = if record.starts_with(b"1 ") {
        8
    } else if record.starts_with(b"2 ") {
        9
    } else if record.starts_with(b"u ") {
        10
    } else {
        return None;
    };
    let mut seen = 0usize;
    for (idx, byte) in record.iter().enumerate() {
        if *byte == b' ' {
            seen += 1;
            if seen == spaces_needed {
                return Some(&record[idx + 1..]);
            }
        }
    }
    None
}

fn compute_repo_state_stamp_blocking(repo: &Path, porcelain_v2_z: &[u8]) -> String {
    let base = crate::git_merge::stamp(repo);
    let mut hash: u64 = 0xcbf29ce484222325;
    let tokens: Vec<&[u8]> = porcelain_v2_z.split(|b| *b == 0).collect();
    let mut index = 0usize;

    while index < tokens.len() {
        let record = tokens[index];
        index += 1;
        // A stash can be dropped or created from another linked worktree without
        // touching this index. Also pin confirmations to the current branch tip.
        if record.starts_with(b"# stash ") || record.starts_with(b"# branch.oid ")
            || record.starts_with(b"# branch.head ")
        {
            fnv1a_mix(&mut hash, record);
            fnv1a_mix(&mut hash, &[0]);
        }
        if record.is_empty() || record.starts_with(b"# ") || record.starts_with(b"! ") {
            continue;
        }
        let Some(rel_bytes) = extract_porcelain_v2_path_bytes(record) else {
            continue;
        };
        fnv1a_mix(&mut hash, record);
        fnv1a_mix(&mut hash, &[0]);
        if record.starts_with(b"2 ") {
            if let Some(orig) = tokens.get(index) {
                fnv1a_mix(&mut hash, orig);
                fnv1a_mix(&mut hash, &[0]);
            }
            index += 1;
        }
        #[cfg(unix)]
        let file_path = {
            use std::os::unix::ffi::OsStrExt;
            repo.join(std::ffi::OsStr::from_bytes(rel_bytes))
        };
        #[cfg(not(unix))]
        let file_path = repo.join(String::from_utf8_lossy(rel_bytes).as_ref());
        if let Ok(meta) = std::fs::symlink_metadata(&file_path) {
            let mtime_ns = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos() as u64)
                .unwrap_or(0);
            fnv1a_mix(&mut hash, &meta.len().to_le_bytes());
            fnv1a_mix(&mut hash, &mtime_ns.to_le_bytes());
            let kind = if meta.file_type().is_symlink() {
                2u8
            } else if meta.is_dir() {
                1u8
            } else {
                0u8
            };
            fnv1a_mix(&mut hash, &[kind]);
        } else {
            fnv1a_mix(&mut hash, u64::MAX.to_le_bytes().as_slice());
        }
    }
    format!("{base}:{hash:016x}")
}

pub(crate) async fn compute_repo_state_stamp_from_porcelain_v2(repo: &Path, porcelain_v2_z: Vec<u8>) -> String {
    let repo_owned = repo.to_path_buf();
    tokio::task::spawn_blocking(move || compute_repo_state_stamp_blocking(&repo_owned, &porcelain_v2_z))
        .await
        .unwrap_or_else(|_| crate::git_merge::stamp(repo))
}

pub(crate) async fn snapshot_status(git_bin: &Path, repo: &Path) -> GitOutput {
    run_git(
        git_bin,
        repo,
        &[
            "--no-optional-locks",
            "status",
            "--porcelain=v2",
            "--branch",
            "--show-stash",
            "-uall",
            "-z",
        ],
        GIT_OP_TIMEOUT,
    )
    .await
}

/// Recheck the complete status used by RepoSummary. The periodic probe below can truncate it.
pub(crate) async fn read_snapshot_stamp(git_bin: &Path, repo: &Path) -> Result<String, GitError> {
    let status = snapshot_status(git_bin, repo).await;
    if status.exit_code != 0 {
        return Err(GitError::io(non_empty_error(
            &status,
            "无法读取 git status",
        )));
    }
    Ok(compute_repo_state_stamp_from_porcelain_v2(repo, status.stdout).await)
}

/// Metadata stamp for `.git` entries plus a worktree status/stat digest so Review probes also
/// notice external worktree edits (including files inside newly created untracked directories)
/// that leave `.git/index` untouched.
pub(crate) async fn compute_repo_state_stamp(git_bin: &Path, repo: &Path) -> String {
    const MAX_STATUS_BYTES: usize = 8 * 1024 * 1024;
    let res = run_git_bounded(
        git_bin,
        repo,
        &[
            "--no-optional-locks",
            "status",
            "--porcelain=v2",
            "--branch",
            "--no-ahead-behind",
            "--show-stash",
            "-uall",
            "-z",
        ],
        GIT_OP_TIMEOUT,
        MAX_STATUS_BYTES + 1,
    )
    .await;
    if res.exit_code != 0 {
        let repo_owned = repo.to_path_buf();
        return tokio::task::spawn_blocking(move || crate::git_merge::stamp(&repo_owned))
            .await
            .unwrap_or_else(|_| crate::git_merge::stamp(repo));
    }
    compute_repo_state_stamp_from_porcelain_v2(repo, res.stdout).await
}

// Picks the remote git itself would use for this branch. Never guesses: an unconfigured,
// ambiguous or unlisted remote yields None.
pub(crate) async fn preferred_remote(git_bin: &Path, repo: &Path, branch: &str, push: bool) -> Option<String> {
    let listed = run_git(git_bin, repo, &["remote"], GIT_OP_TIMEOUT).await;
    if listed.exit_code != 0 {
        return None;
    }
    let remotes: Vec<String> = listed
        .stdout_lossy()
        .lines()
        .map(str::trim)
        .filter(|name| !name.is_empty() && !name.starts_with('-'))
        .map(String::from)
        .collect();
    let mut keys = Vec::new();
    let named_branch = !branch.is_empty() && branch != "HEAD";
    if push && named_branch {
        keys.push(format!("branch.{branch}.pushRemote"));
    }
    if push {
        keys.push("remote.pushDefault".to_string());
    }
    if named_branch {
        keys.push(format!("branch.{branch}.remote"));
    }
    for key in keys {
        let value = run_git(git_bin, repo, &["config", "--get", &key], GIT_OP_TIMEOUT).await;
        match value.exit_code {
            0 => {
                let name = value.stdout_lossy().trim().to_string();
                return remotes.contains(&name).then_some(name);
            }
            1 => continue,
            _ => return None,
        }
    }
    if remotes.len() == 1 { remotes.into_iter().next() } else { None }
}

pub fn to_posix_path(value: &str) -> String {
    value.replace('\\', "/")
}

pub fn join_workspace_rel_path(repo_rel_path: &str, file_path: &str) -> String {
    let clean_file = to_posix_path(file_path);
    let clean_file = clean_file.trim_start_matches("./");
    if repo_rel_path == "." || repo_rel_path.is_empty() {
        return clean_file.to_string();
    }
    let clean_repo = to_posix_path(repo_rel_path);
    let clean_repo = clean_repo.trim_end_matches('/');
    format!("{clean_repo}/{clean_file}")
}

pub(crate) fn validate_clean_rel_path(raw: &str, allow_empty_or_dot: bool) -> Result<PathBuf, GitError> {
    if raw.contains('\0') {
        return Err(GitError::bad_request(format!("非法路径: {raw}")));
    }
    if allow_empty_or_dot && (raw.is_empty() || raw == ".") {
        return Ok(PathBuf::new());
    }
    if raw.starts_with('/') || raw.starts_with('\\') {
        return Err(GitError::bad_request(format!("不允许绝对路径: {raw}")));
    }
    let normalized = to_posix_path(raw);
    let mut clean = PathBuf::new();
    for component in Path::new(&normalized).components() {
        match component {
            Component::Normal(seg) => clean.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(GitError::bad_request(format!("路径越界: {raw}")));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err(GitError::bad_request(format!("无效相对路径: {raw}")));
    }
    Ok(clean)
}

/// Resolves `repo_rel_path` strictly inside `workspace_cwd` and verifies canonical containment.
pub fn resolve_repo_path(workspace_cwd: &Path, repo_rel_path: &str) -> Result<PathBuf, GitError> {
    if !workspace_cwd.is_dir() {
        return Err(GitError::bad_request("工作区目录不存在"));
    }
    let canon_root = std::fs::canonicalize(workspace_cwd)
        .map_err(|e| GitError::io(format!("无法访问工作区目录: {e}")))?;

    let clean_rel = validate_clean_rel_path(repo_rel_path, true)?;
    if clean_rel.as_os_str().is_empty() {
        return Ok(canon_root);
    }

    let candidate = canon_root.join(&clean_rel);
    let canon_repo = std::fs::canonicalize(&candidate)
        .map_err(|_| GitError::bad_request(format!("仓库路径不存在: {repo_rel_path}")))?;

    if !canon_repo.starts_with(&canon_root) || !canon_repo.is_dir() {
        return Err(GitError::bad_request(format!(
            "仓库路径超出工作区范围: {repo_rel_path}"
        )));
    }
    Ok(canon_repo)
}

/// Resolves `file_path` strictly inside `repo_abs_path`, handling untracked or deleted files
/// by canonicalizing the deepest existing ancestor and verifying repository prefix containment.
pub fn resolve_file_inside_repo(repo_abs_path: &Path, file_path: &str) -> Result<PathBuf, GitError> {
    let canon_repo = std::fs::canonicalize(repo_abs_path)
        .map_err(|e| GitError::io(format!("无法访问仓库目录: {e}")))?;
    let clean_rel = validate_clean_rel_path(file_path, false)?;
    let candidate = canon_repo.join(&clean_rel);

    // Walk up until an existing ancestor is found, then canonicalize it and verify containment.
    let mut probe = candidate.as_path();
    loop {
        if std::fs::symlink_metadata(probe).is_ok() {
            // If probe is a symlink itself (not a deleted file), canonicalize the parent first
            // when probe == candidate so tracked symlinks inside the repo remain addressable,
            // while symlinks escaping the repo are caught if resolved for content reads.
            let is_target_symlink = probe == candidate
                && std::fs::symlink_metadata(probe)
                    .map(|m| m.file_type().is_symlink())
                    .unwrap_or(false);
            if is_target_symlink {
                let parent = probe.parent().unwrap_or(&canon_repo);
                let canon_parent = std::fs::canonicalize(parent)
                    .map_err(|e| GitError::io(format!("无法验证文件路径: {e}")))?;
                if !canon_parent.starts_with(&canon_repo) {
                    return Err(GitError::bad_request(format!(
                        "文件路径超出仓库范围: {file_path}"
                    )));
                }
            } else {
                let canon_probe = std::fs::canonicalize(probe)
                    .map_err(|e| GitError::io(format!("无法验证文件路径: {e}")))?;
                if !canon_probe.starts_with(&canon_repo) {
                    return Err(GitError::bad_request(format!(
                        "文件路径超出仓库范围: {file_path}"
                    )));
                }
            }
            break;
        }
        match probe.parent() {
            Some(parent) => probe = parent,
            None => {
                return Err(GitError::bad_request(format!(
                    "文件路径超出仓库范围: {file_path}"
                )));
            }
        }
    }

    Ok(candidate)
}

fn is_ignored_dir_name(name: &str) -> bool {
    name.starts_with('.') || IGNORED_DIRS.contains(&name)
}

/// Discovers Git repositories inside `workspace_cwd`.
/// - If `workspace_cwd/.git` exists, returns it directly (`rel_path: "."`).
/// - Otherwise scans subdirectories up to `max_depth` (clamped 1..=4), stopping descent inside
///   discovered repositories and tracking canonicalized visited paths to prevent symlink loops.
pub fn discover_repositories(
    workspace_cwd: &Path,
    max_depth: Option<u32>,
) -> Result<Vec<DiscoveredRepo>, GitError> {
    if !workspace_cwd.is_dir() {
        return Err(GitError::bad_request("工作区目录不存在"));
    }

    let root_abs = std::fs::canonicalize(workspace_cwd)
        .unwrap_or_else(|_| workspace_cwd.to_path_buf());
    let root_name = workspace_cwd
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| workspace_cwd.to_string_lossy().into_owned());

    if workspace_cwd.join(".git").exists() {
        return Ok(vec![DiscoveredRepo {
            rel_path: ".".to_string(),
            name: root_name,
            abs_path: workspace_cwd.to_path_buf(),
        }]);
    }

    let clamped_depth = max_depth.unwrap_or(2).clamp(1, 4);
    let mut results = Vec::new();
    let mut visited_real_paths = HashSet::new();
    let mut discovered_repo_real_paths = HashSet::new();

    #[allow(clippy::too_many_arguments)]
    fn walk(
        root_abs: &Path,
        current_dir: &Path,
        current_rel: &str,
        depth: u32,
        max_depth: u32,
        visited_real_paths: &mut HashSet<PathBuf>,
        discovered_repo_real_paths: &mut HashSet<PathBuf>,
        results: &mut Vec<DiscoveredRepo>,
    ) {
        if depth > max_depth {
            return;
        }
        let Ok(real_dir) = std::fs::canonicalize(current_dir) else {
            return;
        };
        if !visited_real_paths.insert(real_dir) {
            return;
        }

        let Ok(entries) = std::fs::read_dir(current_dir) else {
            return;
        };

        let mut child_dirs: Vec<(String, PathBuf)> = entries
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().to_string_lossy().into_owned();
                if is_ignored_dir_name(&name) {
                    return None;
                }
                let path = entry.path();
                if path.is_dir() {
                    Some((name, path))
                } else {
                    None
                }
            })
            .collect();

        child_dirs.sort_by(|a, b| a.0.cmp(&b.0));

        for (name, child_abs) in child_dirs {
            let rel_path = if current_rel.is_empty() {
                name.clone()
            } else {
                format!("{current_rel}/{name}")
            };

            if child_abs.join(".git").exists() {
                if let Ok(real_repo) = std::fs::canonicalize(&child_abs) {
                    if !discovered_repo_real_paths.insert(real_repo) {
                        continue;
                    }
                }
                results.push(DiscoveredRepo {
                    rel_path: to_posix_path(&rel_path),
                    name,
                    abs_path: child_abs,
                });
                continue;
            }

            if depth < max_depth {
                walk(
                    root_abs,
                    &child_abs,
                    &rel_path,
                    depth + 1,
                    max_depth,
                    visited_real_paths,
                    discovered_repo_real_paths,
                    results,
                );
            }
        }
    }

    walk(
        &root_abs,
        workspace_cwd,
        "",
        1,
        clamped_depth,
        &mut visited_real_paths,
        &mut discovered_repo_real_paths,
        &mut results,
    );

    results.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok(results)
}

fn map_porcelain_char(code: char) -> &'static str {
    match code {
        'A' => "added",
        'D' => "deleted",
        'R' => "renamed",
        'C' => "copied",
        'U' => "conflicted",
        _ => "modified",
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct NumstatEntry {
    additions: Option<u64>,
    deletions: Option<u64>,
}

fn parse_numstat(output: &[u8]) -> HashMap<String, NumstatEntry> {
    let mut stats = HashMap::new();
    let tokens: Vec<&[u8]> = output.split(|&b| b == 0).collect();
    let mut index = 0;

    while index < tokens.len() {
        let entry_bytes = tokens[index];
        index += 1;
        if entry_bytes.is_empty() {
            continue;
        }
        let entry = String::from_utf8_lossy(entry_bytes);
        let parts: Vec<&str> = entry.splitn(3, '\t').collect();
        if parts.len() < 3 {
            continue;
        }

        let additions = if parts[0] == "-" {
            None
        } else {
            parts[0].parse::<u64>().ok()
        };
        let deletions = if parts[1] == "-" {
            None
        } else {
            parts[1].parse::<u64>().ok()
        };

        let mut file_path = parts[2].to_string();
        // In `git diff --numstat -z`, renames have an empty third field followed by two NUL-terminated paths.
        if file_path.is_empty() {
            let old_path = tokens
                .get(index)
                .map(|b| String::from_utf8_lossy(b).into_owned());
            let new_path = tokens
                .get(index + 1)
                .map(|b| String::from_utf8_lossy(b).into_owned());
            index += 2;
            file_path = new_path.or(old_path).unwrap_or_default();
        }

        if !file_path.is_empty() {
            stats.insert(
                to_posix_path(&file_path),
                NumstatEntry {
                    additions,
                    deletions,
                },
            );
        }
    }

    stats
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ParsedPorcelainStatus {
    pub(crate) branch: String,
    stash_count: usize,
    pub(crate) detached: bool,
    pub(crate) upstream: Option<String>,
    pub(crate) has_head: bool,
    ahead: u32,
    behind: u32,
    pub(crate) staged: Vec<RepoFileChange>,
    pub(crate) unstaged: Vec<RepoFileChange>,
}

fn parse_branch_ab(record: &str) -> Option<(u32, u32)> {
    let rest = record.strip_prefix("# branch.ab ")?;
    let mut ahead = None;
    let mut behind = None;
    for part in rest.split_whitespace() {
        if let Some(num) = part.strip_prefix('+') {
            ahead = num.parse::<u32>().ok();
        } else if let Some(num) = part.strip_prefix('-') {
            behind = num.parse::<u32>().ok();
        }
    }
    Some((ahead?, behind?))
}

pub(crate) fn parse_porcelain_v2_status(output: &[u8], repo_rel_path: &str) -> ParsedPorcelainStatus {
    let mut branch = "HEAD".to_string();
    let mut stash_count = 0;
    let mut detached = false;
    let mut upstream: Option<String> = None;
    let mut has_head = true;
    let mut ahead: u32 = 0;
    let mut behind: u32 = 0;
    let mut staged = Vec::new();
    let mut unstaged = Vec::new();

    let tokens: Vec<&[u8]> = output.split(|&b| b == 0).collect();
    let mut index = 0;

    while index < tokens.len() {
        let record_bytes = tokens[index];
        index += 1;
        if record_bytes.is_empty() {
            continue;
        }
        let record = String::from_utf8_lossy(record_bytes);

        if let Some(val) = record.strip_prefix("# stash ") {
            stash_count = val.trim().parse().unwrap_or_default();
            continue;
        }

        if let Some(val) = record.strip_prefix("# branch.oid ") {
            let trimmed = val.trim();
            if trimmed == "(initial)" {
                has_head = false;
            } else if !trimmed.is_empty() {
                has_head = true;
            }
            continue;
        }

        if let Some(val) = record.strip_prefix("# branch.head ") {
            let trimmed = val.trim();
            if trimmed == "(detached)" {
                detached = true;
                branch = "HEAD (detached)".to_string();
            } else if !trimmed.is_empty() {
                branch = trimmed.to_string();
            }
            continue;
        }

        if let Some(val) = record.strip_prefix("# branch.upstream ") {
            let trimmed = val.trim();
            upstream = if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            };
            continue;
        }

        if let Some((a, b)) = parse_branch_ab(&record) {
            ahead = a;
            behind = b;
            continue;
        }

        if record.starts_with("1 ") {
            // Ordinary changed entry: 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
            let fields: Vec<&str> = record.splitn(9, ' ').collect();
            let xy = fields.get(1).copied().unwrap_or("..");
            let file_path = to_posix_path(fields.get(8).copied().unwrap_or(""));
            let mut chars = xy.chars();
            let x = chars.next().unwrap_or('.');
            let y = chars.next().unwrap_or('.');
            let workspace_rel_path = join_workspace_rel_path(repo_rel_path, &file_path);

            if x != '.' {
                staged.push(RepoFileChange {
                    path: file_path.clone(),
                    old_path: None,
                    workspace_rel_path: workspace_rel_path.clone(),
                    status: map_porcelain_char(x).to_string(),
                    staged: true,
                    additions: None,
                    deletions: None,
                    worktree_hash: None,
                });
            }
            if y != '.' {
                unstaged.push(RepoFileChange {
                    path: file_path,
                    old_path: None,
                    workspace_rel_path,
                    status: map_porcelain_char(y).to_string(),
                    staged: false,
                    additions: None,
                    deletions: None,
                    worktree_hash: None,
                });
            }
            continue;
        }

        if record.starts_with("2 ") {
            // Renamed/copied entry: 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>
            let fields: Vec<&str> = record.splitn(10, ' ').collect();
            let xy = fields.get(1).copied().unwrap_or("..");
            let file_path = to_posix_path(fields.get(9).copied().unwrap_or(""));
            let old_path_raw = tokens
                .get(index)
                .map(|b| to_posix_path(&String::from_utf8_lossy(b)))
                .unwrap_or_default();
            index += 1;
            let old_path = if old_path_raw.is_empty() {
                None
            } else {
                Some(old_path_raw)
            };
            let mut chars = xy.chars();
            let x = chars.next().unwrap_or('.');
            let y = chars.next().unwrap_or('.');
            let workspace_rel_path = join_workspace_rel_path(repo_rel_path, &file_path);

            if x != '.' {
                staged.push(RepoFileChange {
                    path: file_path.clone(),
                    old_path: old_path.clone(),
                    workspace_rel_path: workspace_rel_path.clone(),
                    status: map_porcelain_char(x).to_string(),
                    staged: true,
                    additions: None,
                    deletions: None,
                    worktree_hash: None,
                });
            }
            if y != '.' {
                unstaged.push(RepoFileChange {
                    path: file_path,
                    old_path,
                    workspace_rel_path,
                    status: map_porcelain_char(y).to_string(),
                    staged: false,
                    additions: None,
                    deletions: None,
                    worktree_hash: None,
                });
            }
            continue;
        }

        if record.starts_with("u ") {
            // Unmerged entry: u <xy> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
            let fields: Vec<&str> = record.splitn(11, ' ').collect();
            let file_path = to_posix_path(fields.get(10).copied().unwrap_or(""));
            unstaged.push(RepoFileChange {
                path: file_path.clone(),
                old_path: None,
                workspace_rel_path: join_workspace_rel_path(repo_rel_path, &file_path),
                status: "conflicted".to_string(),
                staged: false,
                additions: None,
                deletions: None,
                worktree_hash: None,
            });
            continue;
        }

        if let Some(rest) = record.strip_prefix("? ") {
            let file_path = to_posix_path(rest);
            unstaged.push(RepoFileChange {
                path: file_path.clone(),
                old_path: None,
                workspace_rel_path: join_workspace_rel_path(repo_rel_path, &file_path),
                status: "untracked".to_string(),
                staged: false,
                additions: None,
                deletions: None,
                worktree_hash: None,
            });
        }
    }

    ParsedPorcelainStatus {
        branch,
        stash_count,
        detached,
        upstream,
        has_head,
        ahead,
        behind,
        staged,
        unstaged,
    }
}

async fn compute_worktree_hashes(
    git_bin: &Path,
    repo_abs_path: &Path,
    paths: &[String],
) -> HashMap<String, String> {
    let mut hashes = HashMap::new();
    if paths.is_empty() {
        return hashes;
    }
    let Ok(canon_repo) = std::fs::canonicalize(repo_abs_path) else {
        return hashes;
    };

    let mut eligible: Vec<String> = Vec::new();
    for rel_path in paths {
        let Ok(abs_path) = resolve_file_inside_repo(&canon_repo, rel_path) else {
            continue;
        };
        let Ok(meta) = std::fs::symlink_metadata(&abs_path) else {
            continue;
        };
        if !meta.file_type().is_file() || meta.len() > MAX_WORKTREE_HASH_BYTES {
            continue;
        }
        eligible.push(rel_path.clone());
    }

    for chunk in eligible.chunks(HASH_OBJECT_BATCH_SIZE) {
        let mut args: Vec<&str> = Vec::with_capacity(chunk.len() + 3);
        args.push("hash-object");
        args.push("--no-filters");
        args.push("--");
        args.extend(chunk.iter().map(String::as_str));

        let res = run_git(git_bin, &canon_repo, &args, GIT_OP_TIMEOUT).await;
        if res.exit_code == 0 {
            let stdout = res.stdout_lossy();
            let lines: Vec<&str> = stdout
                .lines()
                .map(str::trim)
                .filter(|line| !line.is_empty())
                .collect();
            if lines.len() == chunk.len() {
                for (path, oid) in chunk.iter().zip(lines) {
                    hashes.insert(path.clone(), oid.to_string());
                }
                continue;
            }
        }

        // Fall back to per-file hashing if one path vanished or became unreadable mid-batch.
        for path in chunk {
            let single = run_git(
                git_bin,
                &canon_repo,
                &["hash-object", "--no-filters", "--", path.as_str()],
                GIT_OP_TIMEOUT,
            )
            .await;
            if single.exit_code == 0 {
                let stdout = single.stdout_lossy();
                let oid = stdout.trim();
                if !oid.is_empty() {
                    hashes.insert(path.clone(), oid.to_string());
                }
            }
        }
    }

    hashes
}

async fn read_repo_summary(git_bin: &Path, repo: DiscoveredRepo) -> RepoSummary {
    let merge_head = crate::git_merge::head(&repo.abs_path);
    let (status_res, unstaged_stat_res, staged_stat_res, unpushed_res) = tokio::join!(
        snapshot_status(git_bin, &repo.abs_path),
        run_git(
            git_bin,
            &repo.abs_path,
            &["diff", "--numstat", "-z"],
            GIT_OP_TIMEOUT,
        ),
        run_git(
            git_bin,
            &repo.abs_path,
            &["diff", "--cached", "--numstat", "-z"],
            GIT_OP_TIMEOUT,
        ),
        run_git(
            git_bin,
            &repo.abs_path,
            &["--no-optional-locks", "rev-list", "--count", "HEAD", "--not", "--remotes"],
            GIT_OP_TIMEOUT,
        ),
    );
    let index_stamp = if status_res.exit_code == 0 {
        compute_repo_state_stamp_from_porcelain_v2(&repo.abs_path, status_res.stdout.clone()).await
    } else {
        let repo_owned = repo.abs_path.clone();
        tokio::task::spawn_blocking(move || crate::git_merge::stamp(&repo_owned))
            .await
            .unwrap_or_else(|_| crate::git_merge::stamp(&repo.abs_path))
    };

    let abs_path_str = repo.abs_path.to_string_lossy().into_owned();
    if status_res.exit_code != 0 {
        let err = status_res.stderr.trim();
        return RepoSummary {
            merge_head,
            index_stamp,
            stash_count: 0,
            rel_path: repo.rel_path,
            name: repo.name,
            abs_path: abs_path_str,
            branch: "unknown".to_string(),
            detached: false,
            upstream: None,
            ahead: 0,
            behind: 0,
            unpushed_commits: 0,
            has_head: false,
            staged: Vec::new(),
            unstaged: Vec::new(),
            total_changed: 0,
            additions: 0,
            deletions: 0,
            error: Some(if err.is_empty() {
                "无法读取 git status".to_string()
            } else {
                err.to_string()
            }),
        };
    }

    let parsed = parse_porcelain_v2_status(&status_res.stdout, &repo.rel_path);
    let unpushed_commits = if parsed.has_head && unpushed_res.exit_code == 0 {
        unpushed_res.stdout_lossy().trim().parse::<u32>().unwrap_or(0)
    } else {
        0
    };
    let unstaged_stats = parse_numstat(&unstaged_stat_res.stdout);
    let staged_stats = parse_numstat(&staged_stat_res.stdout);

    let mut additions: u64 = 0;
    let mut deletions: u64 = 0;

    let mut staged: Vec<RepoFileChange> = parsed
        .staged
        .into_iter()
        .map(|mut item| {
            if let Some(stat) = staged_stats.get(&item.path) {
                if let Some(a) = stat.additions {
                    additions += a;
                }
                if let Some(d) = stat.deletions {
                    deletions += d;
                }
                item.additions = stat.additions;
                item.deletions = stat.deletions;
            }
            item
        })
        .collect();
    staged.sort_by(|a, b| a.path.cmp(&b.path));

    let mut unstaged: Vec<RepoFileChange> = parsed
        .unstaged
        .into_iter()
        .map(|mut item| {
            if let Some(stat) = unstaged_stats.get(&item.path) {
                if let Some(a) = stat.additions {
                    additions += a;
                }
                if let Some(d) = stat.deletions {
                    deletions += d;
                }
                item.additions = stat.additions;
                item.deletions = stat.deletions;
            }
            item
        })
        .collect();
    unstaged.sort_by(|a, b| a.path.cmp(&b.path));

    let mut unique_paths = HashSet::new();
    let mut hash_candidates: Vec<String> = Vec::new();
    for item in &staged {
        if unique_paths.insert(item.path.clone()) {
            hash_candidates.push(item.path.clone());
        }
    }
    for item in &unstaged {
        if unique_paths.insert(item.path.clone()) {
            hash_candidates.push(item.path.clone());
        }
    }

    let worktree_hashes = compute_worktree_hashes(git_bin, &repo.abs_path, &hash_candidates).await;
    for item in &mut staged {
        item.worktree_hash = worktree_hashes.get(&item.path).cloned();
    }
    for item in &mut unstaged {
        item.worktree_hash = worktree_hashes.get(&item.path).cloned();
    }

    RepoSummary {
        merge_head,
        index_stamp,
        stash_count: parsed.stash_count,
        rel_path: repo.rel_path,
        name: repo.name,
        abs_path: abs_path_str,
        branch: parsed.branch,
        detached: parsed.detached,
        upstream: parsed.upstream,
        ahead: parsed.ahead,
        behind: parsed.behind,
        unpushed_commits,
        has_head: parsed.has_head,
        total_changed: unique_paths.len(),
        staged,
        unstaged,
        additions,
        deletions,
        error: None,
    }
}

pub async fn read_workspace_git_snapshot(
    git_bin: &Path,
    cwd: &Path,
    max_depth: Option<u32>,
) -> Result<WorkspaceGitSnapshot, GitError> {
    let discovered = discover_repositories(cwd, max_depth)?;
    let mut set = JoinSet::new();
    for repo in discovered {
        let bin = git_bin.to_path_buf();
        set.spawn(async move { read_repo_summary(&bin, repo).await });
    }

    let mut repos = Vec::new();
    while let Some(res) = set.join_next().await {
        if let Ok(summary) = res {
            repos.push(summary);
        }
    }

    repos.sort_by(|a, b| {
        let a_active = a.total_changed > 0;
        let b_active = b.total_changed > 0;
        b_active
            .cmp(&a_active)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.rel_path.cmp(&b.rel_path))
    });

    let mut total_changed_files = 0;
    let mut total_additions = 0;
    let mut total_deletions = 0;
    for repo in &repos {
        total_changed_files += repo.total_changed;
        total_additions += repo.additions;
        total_deletions += repo.deletions;
    }

    let scanned_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;

    Ok(WorkspaceGitSnapshot {
        cwd: cwd.to_string_lossy().into_owned(),
        repos,
        total_changed_files,
        total_additions,
        total_deletions,
        scanned_at_ms,
    })
}

fn git_file_status_priority(status: &str) -> u8 {
    match status {
        "conflicted" => 7,
        "added" => 6,
        "renamed" => 5,
        "copied" => 4,
        "modified" => 3,
        "untracked" => 2,
        "deleted" => 1,
        _ => 0,
    }
}

fn merge_file_status(
    map: &mut HashMap<String, String>,
    workspace_rel_path: String,
    status: String,
    limit: usize,
) {
    if workspace_rel_path.is_empty() {
        return;
    }
    if let Some(existing) = map.get_mut(&workspace_rel_path) {
        if git_file_status_priority(&status) > git_file_status_priority(existing) {
            *existing = status;
        }
    } else if map.len() < limit {
        map.insert(workspace_rel_path, status);
    }
}

pub async fn read_workspace_git_file_statuses(
    git_bin: &Path,
    cwd: &Path,
    max_depth: Option<u32>,
) -> Result<WorkspaceGitFileStatuses, GitError> {
    let discovered = discover_repositories(cwd, max_depth)?;
    if discovered.is_empty() {
        return Ok(WorkspaceGitFileStatuses {
            files: HashMap::new(),
            repo_stamps: HashMap::new(),
        });
    }

    let mut set = JoinSet::new();
    for repo in discovered {
        let bin = git_bin.to_path_buf();
        set.spawn(async move {
            let stamp = crate::git_merge::stamp(&repo.abs_path);
            let res = run_git(
                &bin,
                &repo.abs_path,
                &[
                    "--no-optional-locks",
                    "status",
                    "--porcelain=v2",
                    "-z",
                    "--untracked-files=all",
                ],
                GIT_OP_TIMEOUT,
            )
            .await;

            let mut repo_files = HashMap::new();
            if res.exit_code == 0 {
                let parsed = parse_porcelain_v2_status(&res.stdout, &repo.rel_path);
                for item in parsed.staged.into_iter().chain(parsed.unstaged.into_iter()) {
                    merge_file_status(
                        &mut repo_files,
                        item.workspace_rel_path,
                        item.status,
                        MAX_FILE_STATUS_ENTRIES,
                    );
                }
            }
            (repo.rel_path, stamp, repo_files)
        });
    }

    let mut repo_results: Vec<(String, String, HashMap<String, String>)> = Vec::new();
    while let Some(res) = set.join_next().await {
        if let Ok(entry) = res {
            repo_results.push(entry);
        }
    }
    repo_results.sort_by(|a, b| a.0.cmp(&b.0));

    let mut files = HashMap::new();
    let mut repo_stamps = HashMap::new();
    for (rel_path, stamp, repo_files) in repo_results {
        repo_stamps.insert(rel_path, stamp);
        for (path, status) in repo_files {
            merge_file_status(&mut files, path, status, MAX_FILE_STATUS_ENTRIES);
        }
    }

    Ok(WorkspaceGitFileStatuses { files, repo_stamps })
}

fn parse_range_pair(part: &str) -> Option<(u32, u32)> {
    if let Some((start, count)) = part.split_once(',') {
        Some((start.parse().ok()?, count.parse().ok()?))
    } else {
        Some((part.parse().ok()?, 1))
    }
}

fn parse_hunk_header(line: &str) -> Option<(u32, u32, u32, u32, String)> {
    let after_prefix = line.strip_prefix("@@ -")?;
    let close_idx = after_prefix.find(" @@")?;
    let ranges = &after_prefix[..close_idx];
    let trailing = &after_prefix[close_idx + 3..];
    let (old_part, new_part) = ranges.split_once(" +")?;
    let (old_start, old_count) = parse_range_pair(old_part)?;
    let (new_start, new_count) = parse_range_pair(new_part)?;
    let section_heading = trailing.strip_prefix(' ').unwrap_or(trailing).trim().to_string();
    Some((old_start, old_count, new_start, new_count, section_heading))
}

pub(crate) struct ParsedDiff {
    pub(crate) hunks: Vec<GitDiffHunk>,
    pub(crate) additions: u64,
    pub(crate) deletions: u64,
    pub(crate) first_changed_line: u32,
    pub(crate) is_binary: bool,
}

pub(crate) fn parse_unified_diff(raw_diff: &str) -> ParsedDiff {
    if raw_diff.trim().is_empty() {
        return ParsedDiff {
            hunks: Vec::new(),
            additions: 0,
            deletions: 0,
            first_changed_line: 1,
            is_binary: false,
        };
    }

    let normalized = raw_diff.replace("\r\n", "\n");
    let mut is_binary = false;
    let mut hunks: Vec<GitDiffHunk> = Vec::new();
    let mut old_cursor: u32 = 0;
    let mut new_cursor: u32 = 0;
    let mut additions: u64 = 0;
    let mut deletions: u64 = 0;
    let mut first_changed_line: Option<u32> = None;

    for raw in normalized.split('\n') {
        if raw.starts_with("Binary files ") || raw == "GIT binary patch" {
            is_binary = true;
            continue;
        }

        if let Some((old_start, old_count, new_start, new_count, section_heading)) =
            parse_hunk_header(raw)
        {
            hunks.push(GitDiffHunk {
                header: raw.to_string(),
                section_heading,
                old_start,
                old_count,
                new_start,
                new_count,
                lines: Vec::new(),
            });
            old_cursor = old_start;
            new_cursor = new_start;
            continue;
        }

        let Some(current) = hunks.last_mut() else {
            continue;
        };
        if raw == "\\ No newline at end of file" {
            continue;
        }

        if let Some(rest) = raw.strip_prefix('+') {
            additions += 1;
            if first_changed_line.is_none() {
                first_changed_line = Some(new_cursor);
            }
            current.lines.push(GitDiffLine {
                kind: "add".to_string(),
                old_line: None,
                new_line: Some(new_cursor),
                text: rest.to_string(),
            });
            new_cursor += 1;
        } else if let Some(rest) = raw.strip_prefix('-') {
            deletions += 1;
            if first_changed_line.is_none() {
                first_changed_line = Some(new_cursor.max(1));
            }
            current.lines.push(GitDiffLine {
                kind: "del".to_string(),
                old_line: Some(old_cursor),
                new_line: None,
                text: rest.to_string(),
            });
            old_cursor += 1;
        } else if let Some(rest) = raw.strip_prefix(' ') {
            current.lines.push(GitDiffLine {
                kind: "context".to_string(),
                old_line: Some(old_cursor),
                new_line: Some(new_cursor),
                text: rest.to_string(),
            });
            old_cursor += 1;
            new_cursor += 1;
        }
    }

    let first_line = first_changed_line
        .or_else(|| hunks.first().map(|h| h.new_start))
        .unwrap_or(1);

    ParsedDiff {
        hunks,
        additions,
        deletions,
        first_changed_line: first_line,
        is_binary,
    }
}

pub(crate) fn contains_nul_prefix(bytes: &[u8]) -> bool {
    bytes.iter().take(BINARY_CHECK_BYTES).any(|&b| b == 0)
}

pub(crate) fn take_snippet(text: &str) -> String {
    text.chars().take(MAX_SNIPPET_CHARS).collect()
}

pub(crate) fn is_valid_full_oid(raw: &str) -> bool {
    (raw.len() == 40 || raw.len() == 64) && raw.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(crate) fn validate_tree_oid_ref(raw: &str) -> Result<&str, GitError> {
    let trimmed = raw.trim();
    if trimmed.len() < 7
        || trimmed.len() > 64
        || !trimmed.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(GitError::bad_request(format!("无效的树对象 ID: {raw}")));
    }
    Ok(trimmed)
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct DiffOldBlobMeta {
    pub(crate) old_blob_oid: Option<String>,
    pub(crate) old_path: Option<String>,
}

/// Parses the full pre-image blob OID and old path from the header of a single-file
/// `git diff --full-index` output. Stops at the first hunk header so patch body lines
/// can never spoof metadata.
pub(crate) fn parse_diff_old_blob_meta(raw_diff: &str) -> DiffOldBlobMeta {
    let mut meta = DiffOldBlobMeta::default();
    let normalized = raw_diff.replace("\r\n", "\n");

    for line in normalized.split('\n') {
        if line.starts_with("@@ -") {
            break;
        }
        if meta.old_blob_oid.is_none() {
            if let Some(rest) = line.strip_prefix("index ") {
                let range_part = rest.split_whitespace().next().unwrap_or("");
                if let Some((old_oid, _new_oid)) = range_part.split_once("..") {
                    if is_valid_full_oid(old_oid) && !old_oid.bytes().all(|b| b == b'0') {
                        meta.old_blob_oid = Some(old_oid.to_ascii_lowercase());
                    }
                }
            }
        }
        if let Some(rest) = line.strip_prefix("rename from ") {
            let trimmed = rest.trim();
            if !trimmed.starts_with('"') && validate_clean_rel_path(trimmed, false).is_ok() {
                meta.old_path = Some(to_posix_path(trimmed));
            }
        } else if meta.old_path.is_none() {
            if let Some(rest) = line.strip_prefix("--- a/") {
                let trimmed = rest.trim_end_matches('\t');
                if !trimmed.is_empty() && validate_clean_rel_path(trimmed, false).is_ok() {
                    meta.old_path = Some(to_posix_path(trimmed));
                }
            }
        }
    }

    meta
}

/// Slices 1-based `[start_line, end_line]` from raw blob bytes by LF/CRLF without allocating
/// non-requested lines and without treating standalone CR as a line break (matching Git diff).
/// Rejects out-of-range or incomplete slices rather than returning a short read.
fn slice_lf_lines(
    bytes: &[u8],
    start_line: u32,
    end_line: u32,
) -> Result<(Vec<String>, u32), GitError> {
    if start_line == 0 || end_line < start_line {
        return Err(GitError::bad_request("无效的行号范围"));
    }
    if bytes.is_empty() {
        return Err(GitError::bad_request("请求行号超出原文件范围"));
    }
    let body = bytes.strip_suffix(b"\n").unwrap_or(bytes);
    let expected_len = (end_line - start_line + 1) as usize;
    let mut selected = Vec::with_capacity(expected_len);
    let mut total_lines: u32 = 0;

    for raw_line in body.split(|&b| b == b'\n') {
        total_lines = total_lines
            .checked_add(1)
            .ok_or_else(|| GitError::bad_request("原文件行数超出上限"))?;
        if total_lines >= start_line && total_lines <= end_line {
            let trimmed = raw_line.strip_suffix(b"\r").unwrap_or(raw_line);
            selected.push(String::from_utf8_lossy(trimmed).into_owned());
        }
    }

    if end_line > total_lines || selected.len() != expected_len {
        return Err(GitError::bad_request("请求行号超出原文件范围"));
    }

    Ok((selected, total_lines))
}

/// Reads a bounded range of lines from the pre-image (old side) of a diff using a restricted
/// source descriptor (`workspace` index/HEAD or immutable `tree` object + validated repo path).
/// Rejects arbitrary object IDs, out-of-repo paths, binary files, oversized blobs, and stale OIDs.
pub async fn read_diff_context_lines(
    git_bin: &Path,
    cwd: &Path,
    repo_rel_path: &str,
    file_path: &str,
    source: GitDiffContextSource,
    start_line: u32,
    end_line: u32,
    expected_old_blob_oid: Option<&str>,
) -> Result<GitDiffContextLines, GitError> {
    if start_line == 0 || end_line < start_line {
        return Err(GitError::bad_request("无效的行号范围"));
    }
    if end_line - start_line + 1 > MAX_CONTEXT_LINES_PER_REQUEST {
        return Err(GitError::bad_request("单次展开行数超过上限"));
    }

    let content = read_diff_old_content(git_bin, cwd, repo_rel_path, file_path, source, expected_old_blob_oid).await?;

    let (lines, total_lines) = slice_lf_lines(&content, start_line, end_line)?;

    Ok(GitDiffContextLines {
        lines,
        start_line,
        end_line,
        total_lines,
    })
}

/// Reads a validated pre-image shared by context expansion and snapshot attribution.
pub(crate) async fn read_diff_old_content(
    git_bin: &Path,
    cwd: &Path,
    repo_rel_path: &str,
    file_path: &str,
    source: GitDiffContextSource,
    expected_old_blob_oid: Option<&str>,
) -> Result<Vec<u8>, GitError> {
    let expected_oid = match expected_old_blob_oid.map(str::trim).filter(|s| !s.is_empty()) {
        Some(oid) => {
            if !is_valid_full_oid(oid) {
                return Err(GitError::bad_request("无效的旧版本对象校验值"));
            }
            Some(oid.to_ascii_lowercase())
        }
        None => None,
    };

    let repo_abs_path = resolve_repo_path(cwd, repo_rel_path)?;
    let clean_file_path = to_posix_path(&validate_clean_rel_path(file_path, false)?.to_string_lossy());

    let object_spec = match source {
        GitDiffContextSource::Workspace { staged, old_path } => {
            if staged {
                let target_path = match old_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    Some(raw) => to_posix_path(&validate_clean_rel_path(raw, false)?.to_string_lossy()),
                    None => clean_file_path,
                };
                format!("HEAD:{target_path}")
            } else {
                format!(":0:{clean_file_path}")
            }
        }
        GitDiffContextSource::Tree { base_tree, old_path } => {
            let base_oid = validate_tree_oid_ref(&base_tree)?.to_string();
            let base_type = run_git(
                git_bin,
                &repo_abs_path,
                &["cat-file", "-t", &base_oid],
                GIT_OP_TIMEOUT,
            )
            .await;
            if base_type.exit_code != 0
                || !matches!(base_type.stdout_lossy().trim(), "tree" | "commit")
            {
                return Err(GitError::bad_request("快照树对象不可用"));
            }
            let target_path = match old_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(raw) => to_posix_path(&validate_clean_rel_path(raw, false)?.to_string_lossy()),
                None => clean_file_path,
            };
            format!("{base_oid}:{target_path}")
        }
    };

    let resolved_res = run_git(
        git_bin,
        &repo_abs_path,
        &["rev-parse", "--verify", "--quiet", &object_spec],
        GIT_OP_TIMEOUT,
    )
    .await;
    if resolved_res.exit_code != 0 {
        return Err(GitError::bad_request("未找到对应版本的原文件内容"));
    }
    let resolved_oid = resolved_res.stdout_lossy().trim().to_ascii_lowercase();
    if !is_valid_full_oid(&resolved_oid) {
        return Err(GitError::bad_request("无法解析旧版本对象"));
    }

    if let Some(expected) = expected_oid {
        if expected != resolved_oid {
            return Err(GitError::bad_request("旧版本内容已变化，请刷新 Diff"));
        }
    }

    let type_res = run_git(
        git_bin,
        &repo_abs_path,
        &["cat-file", "-t", &resolved_oid],
        GIT_OP_TIMEOUT,
    )
    .await;
    if type_res.exit_code != 0 || type_res.stdout_lossy().trim() != "blob" {
        return Err(GitError::bad_request("目标对象不是普通文件"));
    }

    let size_res = run_git(
        git_bin,
        &repo_abs_path,
        &["cat-file", "-s", &resolved_oid],
        GIT_OP_TIMEOUT,
    )
    .await;
    if size_res.exit_code != 0 {
        return Err(GitError::io("无法读取原文件大小"));
    }
    let blob_size = size_res
        .stdout_lossy()
        .trim()
        .parse::<u64>()
        .map_err(|_| GitError::io("无效的原文件大小"))?;
    if blob_size > MAX_CONTEXT_BLOB_BYTES {
        return Err(GitError::bad_request("原文件过大，暂不支持展开未改动代码"));
    }

    let blob_res = run_git(
        git_bin,
        &repo_abs_path,
        &["cat-file", "blob", &resolved_oid],
        GIT_OP_TIMEOUT,
    )
    .await;
    if blob_res.exit_code != 0 {
        return Err(GitError::io(non_empty_error(&blob_res, "读取原文件内容失败")));
    }
    if contains_nul_prefix(&blob_res.stdout) {
        return Err(GitError::bad_request("二进制文件不支持展开上下文"));
    }

    Ok(blob_res.stdout)
}

pub async fn read_file_diff(
    git_bin: &Path,
    cwd: &Path,
    repo_rel_path: &str,
    file_path: &str,
    staged: bool,
    untracked: bool,
) -> Result<GitFileDiff, GitError> {
    read_file_diff_with_context(git_bin, cwd, repo_rel_path, file_path, staged, untracked, false).await
}

pub async fn read_file_diff_with_context(
    git_bin: &Path,
    cwd: &Path,
    repo_rel_path: &str,
    file_path: &str,
    staged: bool,
    untracked: bool,
    commit_context: bool,
) -> Result<GitFileDiff, GitError> {
    let repo_abs_path = resolve_repo_path(cwd, repo_rel_path)?;
    let file_abs_path = resolve_file_inside_repo(&repo_abs_path, file_path)?;
    let workspace_rel_path = join_workspace_rel_path(repo_rel_path, file_path);

    if untracked && !staged {
        // Guard against symlinks pointing outside the repository when reading directly from disk.
        if let Ok(meta) = std::fs::symlink_metadata(&file_abs_path) {
            if meta.file_type().is_symlink() {
                let canon_target = std::fs::canonicalize(&file_abs_path)
                    .map_err(|e| GitError::io(format!("无法读取符号链接目标: {e}")))?;
                if !canon_target.starts_with(&repo_abs_path) {
                    return Err(GitError::bad_request(format!(
                        "符号链接指向仓库外部: {file_path}"
                    )));
                }
            }
        }

        let read_result = async {
            let file = tokio::fs::File::open(&file_abs_path).await?;
            let mut limited = file.take((MAX_DIFF_BYTES + 1) as u64);
            let mut buf = Vec::new();
            limited.read_to_end(&mut buf).await?;
            Ok::<Vec<u8>, std::io::Error>(buf)
        }
        .await;
        let buffer = match read_result {
            Ok(buffer) => buffer,
            Err(err) => {
                return Err(GitError::io(format!("读取文件内容失败: {err}")));
            }
        };

        if contains_nul_prefix(&buffer) {
            return Ok(GitFileDiff {
                repo_rel_path: repo_rel_path.to_string(),
                file_path: file_path.to_string(),
                workspace_rel_path,
                staged: false,
                hunks: Vec::new(),
                additions: 0,
                deletions: 0,
                first_changed_line: 1,
                is_binary: true,
                is_truncated: false,
                raw_snippet: String::new(),
                old_blob_oid: None,
                old_path: None,
            });
        }

        let is_truncated = buffer.len() > MAX_DIFF_BYTES;
        let bounded = &buffer[..buffer.len().min(MAX_DIFF_BYTES)];
        let text = String::from_utf8_lossy(bounded).into_owned();
        let normalized = text.replace("\r\n", "\n");
        let content_lines: Vec<&str> = if normalized.is_empty() { Vec::new() } else {
            normalized.strip_suffix('\n').unwrap_or(&normalized).split('\n').collect()
        };
        let line_count = content_lines.len() as u64;
        let hunk = GitDiffHunk {
            header: format!("@@ -0,0 +1,{line_count} @@ (新文件)"),
            section_heading: "新文件（未跟踪）".to_string(),
            old_start: 0,
            old_count: 0,
            new_start: 1,
            new_count: line_count as u32,
            lines: content_lines
                .into_iter()
                .enumerate()
                .map(|(idx, line)| GitDiffLine {
                    kind: "add".to_string(),
                    old_line: None,
                    new_line: Some((idx + 1) as u32),
                    text: line.to_string(),
                })
                .collect(),
        };

        return Ok(GitFileDiff {
            repo_rel_path: repo_rel_path.to_string(),
            file_path: file_path.to_string(),
            workspace_rel_path,
            staged: false,
            hunks: if line_count == 0 { Vec::new() } else { vec![hunk] },
            additions: line_count,
            deletions: 0,
            first_changed_line: 1,
            is_binary: false,
            is_truncated,
            raw_snippet: take_snippet(&text),
            old_blob_oid: None,
            old_path: None,
        });
    }

    let unified = if commit_context { "--unified=12" } else { "--unified=3" };
    let args: Vec<&str> = match (staged, commit_context) {
        (true, true) => vec!["--literal-pathspecs", "diff", "--cached", "--no-color", unified, "--", file_path],
        (false, true) => vec!["--literal-pathspecs", "diff", "--no-color", unified, "--", file_path],
        (true, false) => vec![
            "--literal-pathspecs",
            "diff",
            "--cached",
            "--full-index",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            unified,
            "--",
            file_path,
        ],
        (false, false) => vec![
            "--literal-pathspecs",
            "diff",
            "--full-index",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            unified,
            "--",
            file_path,
        ],
    };

    let diff_res = run_git_bounded(
        git_bin,
        &repo_abs_path,
        &args,
        GIT_OP_TIMEOUT,
        MAX_DIFF_BYTES + 1,
    )
    .await;
    if diff_res.exit_code != 0 {
        return Err(GitError::io(non_empty_error(&diff_res, "读取文件差异失败")));
    }
    let raw_bytes = &diff_res.stdout;
    let has_nul = contains_nul_prefix(raw_bytes);
    let is_truncated = raw_bytes.len() > MAX_DIFF_BYTES;
    let bounded_bytes = &raw_bytes[..raw_bytes.len().min(MAX_DIFF_BYTES)];
    let bounded_raw = String::from_utf8_lossy(bounded_bytes).into_owned();
    let parsed = parse_unified_diff(&bounded_raw);
    let is_binary = has_nul || parsed.is_binary;
    let meta = if is_binary || commit_context {
        DiffOldBlobMeta::default()
    } else {
        parse_diff_old_blob_meta(&bounded_raw)
    };

    Ok(GitFileDiff {
        repo_rel_path: repo_rel_path.to_string(),
        file_path: file_path.to_string(),
        workspace_rel_path,
        staged,
        hunks: if is_binary { Vec::new() } else { parsed.hunks },
        additions: if is_binary { 0 } else { parsed.additions },
        deletions: if is_binary { 0 } else { parsed.deletions },
        first_changed_line: parsed.first_changed_line,
        is_binary,
        is_truncated,
        raw_snippet: if is_binary {
            String::new()
        } else {
            take_snippet(&bounded_raw)
        },
        old_blob_oid: meta.old_blob_oid,
        old_path: meta.old_path,
    })
}

async fn has_head_commit(git_bin: &Path, repo_abs_path: &Path) -> bool {
    let res = run_git(
        git_bin,
        repo_abs_path,
        &["rev-parse", "--verify", "--quiet", "HEAD"],
        GIT_OP_TIMEOUT,
    )
    .await;
    res.exit_code == 0
}

pub(crate) fn non_empty_error(res: &GitOutput, fallback: &str) -> String {
    let stderr = res.stderr.trim();
    if !stderr.is_empty() {
        return stderr.to_string();
    }
    let stdout = res.stdout_lossy();
    let stdout_trimmed = stdout.trim();
    if !stdout_trimmed.is_empty() {
        return stdout_trimmed.to_string();
    }
    fallback.to_string()
}

pub(crate) async fn ensure_not_merging(git_bin: &Path, repo: &Path) -> Result<(), GitError> {
    if crate::git_merge::head(repo).is_some() || crate::git_merge::unmerged(git_bin, repo).await? {
        return Err(GitError::bad_request("请先解决冲突或完成当前合并"));
    }
    Ok(())
}

async fn current_worktree_blob_oid(
    git_bin: &Path,
    repo_abs_path: &Path,
    file_path: &str,
    target_abs_path: &Path,
) -> Result<Option<String>, GitError> {
    match std::fs::symlink_metadata(target_abs_path) {
        Ok(meta) if meta.file_type().is_file() => {}
        Ok(_) => return Ok(None),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(GitError::io(format!("无法访问文件 {file_path}: {err}"))),
    }
    let res = run_git(
        git_bin,
        repo_abs_path,
        &["--literal-pathspecs", "hash-object", "--no-filters", "--", file_path],
        GIT_OP_TIMEOUT,
    )
    .await;
    if res.exit_code != 0 {
        return Err(GitError::io(non_empty_error(&res, "校验文件版本失败")));
    }
    let oid = res.stdout_lossy().trim().to_string();
    if oid.is_empty() {
        Ok(None)
    } else {
        Ok(Some(oid))
    }
}

pub async fn perform_git_file_action(
    git_bin: &Path,
    cwd: &Path,
    repo_rel_path: &str,
    action: &str,
    file_path: Option<&str>,
    untracked: Option<bool>,
) -> Result<GitActionResult, GitError> {
    perform_git_file_action_with_options(
        git_bin,
        cwd,
        repo_rel_path,
        action,
        file_path,
        untracked,
        None,
    )
    .await
}

pub async fn perform_git_file_action_with_options(
    git_bin: &Path,
    cwd: &Path,
    repo_rel_path: &str,
    action: &str,
    file_path: Option<&str>,
    untracked: Option<bool>,
    expected_worktree_hash: Option<&str>,
) -> Result<GitActionResult, GitError> {
    let repo_abs_path = resolve_repo_path(cwd, repo_rel_path)?;
    ensure_not_merging(git_bin, &repo_abs_path).await?;

    match action {
        "stageAll" => {
            let res = run_git(git_bin, &repo_abs_path, &["add", "-A"], GIT_OP_TIMEOUT).await;
            return Ok(GitActionResult {
                ok: res.exit_code == 0,
                message: if res.exit_code == 0 {
                    "已暂存全部改动".to_string()
                } else {
                    non_empty_error(&res, "暂存失败")
                },
            });
        }
        "unstageAll" => {
            let res = run_git(git_bin, &repo_abs_path, &["reset", "HEAD"], GIT_OP_TIMEOUT).await;
            if res.exit_code == 0 {
                return Ok(GitActionResult {
                    ok: true,
                    message: "已取消全部暂存".to_string(),
                });
            }
            if !has_head_commit(git_bin, &repo_abs_path).await {
                let rm_res = run_git(
                    git_bin,
                    &repo_abs_path,
                    &["rm", "--cached", "-r", "."],
                    GIT_OP_TIMEOUT,
                )
                .await;
                return Ok(GitActionResult {
                    ok: rm_res.exit_code == 0,
                    message: if rm_res.exit_code == 0 {
                        "已取消全部暂存".to_string()
                    } else {
                        non_empty_error(&rm_res, "取消暂存失败")
                    },
                });
            }
            return Ok(GitActionResult {
                ok: false,
                message: non_empty_error(&res, "取消暂存失败"),
            });
        }
        "stage" | "unstage" | "discard" | "delete" => {}
        other => {
            return Err(GitError::bad_request(format!("不支持的文件操作: {other}")));
        }
    }

    let Some(file_path) = file_path.filter(|p| !p.is_empty()) else {
        return Ok(GitActionResult {
            ok: false,
            message: "缺少文件路径".to_string(),
        });
    };
    let target_abs_path = resolve_file_inside_repo(&repo_abs_path, file_path)?;

    match action {
        "stage" => {
            let res = run_git(
                git_bin,
                &repo_abs_path,
                &["--literal-pathspecs", "add", "--", file_path],
                GIT_OP_TIMEOUT,
            )
            .await;
            Ok(GitActionResult {
                ok: res.exit_code == 0,
                message: if res.exit_code == 0 {
                    format!("已暂存 {file_path}")
                } else {
                    non_empty_error(&res, "暂存失败")
                },
            })
        }
        "unstage" => {
            let res = run_git(
                git_bin,
                &repo_abs_path,
                &["--literal-pathspecs", "reset", "HEAD", "--", file_path],
                GIT_OP_TIMEOUT,
            )
            .await;
            if res.exit_code == 0 {
                return Ok(GitActionResult {
                    ok: true,
                    message: format!("已取消暂存 {file_path}"),
                });
            }
            if !has_head_commit(git_bin, &repo_abs_path).await {
                let rm_res = run_git(
                    git_bin,
                    &repo_abs_path,
                    &["--literal-pathspecs", "rm", "--cached", "--", file_path],
                    GIT_OP_TIMEOUT,
                )
                .await;
                return Ok(GitActionResult {
                    ok: rm_res.exit_code == 0,
                    message: if rm_res.exit_code == 0 {
                        format!("已取消暂存 {file_path}")
                    } else {
                        non_empty_error(&rm_res, "取消暂存失败")
                    },
                });
            }
            Ok(GitActionResult {
                ok: false,
                message: non_empty_error(&res, "取消暂存失败"),
            })
        }
        "discard" => {
            if let Some(expected) = expected_worktree_hash.map(str::trim).filter(|s| !s.is_empty()) {
                let current = current_worktree_blob_oid(
                    git_bin,
                    &repo_abs_path,
                    file_path,
                    &target_abs_path,
                )
                .await?;
                if current.as_deref() != Some(expected) {
                    return Ok(GitActionResult {
                        ok: false,
                        message: "文件在查看期间已被修改，已取消还原以保护新改动".to_string(),
                    });
                }
            }
            if untracked.unwrap_or(false) {
                let res = run_git(
                    git_bin,
                    &repo_abs_path,
                    &["--literal-pathspecs", "clean", "-f", "--", file_path],
                    GIT_OP_TIMEOUT,
                )
                .await;
                Ok(GitActionResult {
                    ok: res.exit_code == 0,
                    message: if res.exit_code == 0 {
                        format!("已删除未跟踪文件 {file_path}")
                    } else {
                        non_empty_error(&res, "删除失败")
                    },
                })
            } else {
                let res = run_git(
                    git_bin,
                    &repo_abs_path,
                    &["--literal-pathspecs", "checkout", "--", file_path],
                    GIT_OP_TIMEOUT,
                )
                .await;
                Ok(GitActionResult {
                    ok: res.exit_code == 0,
                    message: if res.exit_code == 0 {
                        format!("已还原 {file_path}")
                    } else {
                        non_empty_error(&res, "还原失败")
                    },
                })
            }
        }
        "delete" => {
            let clean_rel = validate_clean_rel_path(file_path, false)?;
            if clean_rel.components().any(|component| {
                matches!(
                    component,
                    Component::Normal(seg) if seg.to_string_lossy().eq_ignore_ascii_case(".git")
                )
            }) {
                return Err(GitError::bad_request(format!(
                    "不允许删除 .git 路径: {file_path}"
                )));
            }
            let meta = match std::fs::symlink_metadata(&target_abs_path) {
                Ok(meta) => meta,
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    return Ok(GitActionResult {
                        ok: false,
                        message: format!("文件不存在: {file_path}"),
                    });
                }
                Err(err) => {
                    return Ok(GitActionResult {
                        ok: false,
                        message: format!("无法访问文件 {file_path}: {err}"),
                    });
                }
            };
            if meta.is_dir() {
                return Err(GitError::bad_request(format!(
                    "不支持删除目录: {file_path}"
                )));
            }
            if let Some(expected) = expected_worktree_hash.map(str::trim).filter(|s| !s.is_empty()) {
                let current = current_worktree_blob_oid(
                    git_bin,
                    &repo_abs_path,
                    file_path,
                    &target_abs_path,
                )
                .await?;
                if current.as_deref() != Some(expected) {
                    return Ok(GitActionResult {
                        ok: false,
                        message: "文件在查看期间已被修改，已取消删除以保护新改动".to_string(),
                    });
                }
            }
            match std::fs::remove_file(&target_abs_path) {
                Ok(()) => Ok(GitActionResult {
                    ok: true,
                    message: format!("已删除 {file_path}"),
                }),
                Err(err) => Ok(GitActionResult {
                    ok: false,
                    message: format!("删除失败: {err}"),
                }),
            }
        }
        _ => unreachable!(),
    }
}

/// Parses `(orig_path, dest_path)` pairs for staged renames (`X == 'R'`) from
/// `git status --porcelain=v2 -z`. Copies (`C`) are excluded so originals are never deleted.
fn parse_staged_renames_from_porcelain_v2(output: &[u8]) -> Vec<(String, String)> {
    let mut renames = Vec::new();
    let tokens: Vec<&[u8]> = output.split(|&b| b == 0).collect();
    let mut index = 0;

    while index < tokens.len() {
        let record_bytes = tokens[index];
        index += 1;
        if record_bytes.is_empty() {
            continue;
        }
        let record = String::from_utf8_lossy(record_bytes);
        if !record.starts_with("2 ") {
            continue;
        }
        let fields: Vec<&str> = record.splitn(10, ' ').collect();
        let xy = fields.get(1).copied().unwrap_or("..");
        let dest_path = to_posix_path(fields.get(9).copied().unwrap_or(""))
            .trim_start_matches("./")
            .to_string();
        let orig_path = tokens
            .get(index)
            .map(|b| to_posix_path(&String::from_utf8_lossy(b)))
            .unwrap_or_default()
            .trim_start_matches("./")
            .to_string();
        index += 1;

        if xy.starts_with('R')
            && !orig_path.is_empty()
            && !dest_path.is_empty()
            && orig_path != dest_path
        {
            renames.push((orig_path, dest_path));
        }
    }

    renames
}

async fn read_staged_renames(
    git_bin: &Path,
    repo_abs_path: &Path,
) -> Result<Vec<(String, String)>, GitError> {
    let status_res = run_git(
        git_bin,
        repo_abs_path,
        &["--no-optional-locks", "status", "--porcelain=v2", "-uno", "-z"],
        GIT_OP_TIMEOUT,
    )
    .await;
    if status_res.exit_code != 0 {
        return Err(GitError::io(non_empty_error(
            &status_res,
            "读取暂存区重命名状态失败",
        )));
    }
    Ok(parse_staged_renames_from_porcelain_v2(&status_res.stdout))
}

pub(crate) struct TempIndexGuard(pub(crate) PathBuf);

impl Drop for TempIndexGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
        let _ = std::fs::remove_file(format!("{}.lock", self.0.display()));
    }
}

pub(crate) fn new_temp_index_path() -> TempIndexGuard {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let path = std::env::temp_dir().join(format!(
        "helm-git-index-{}-{nanos}-{seq}",
        std::process::id()
    ));
    TempIndexGuard(path)
}

/// Refuses temporary-index partial commits during active merge, cherry-pick, revert,
/// or when unmerged entries exist in the real index, matching `git commit --only`.
async fn ensure_no_in_progress_operation(
    git_bin: &Path,
    repo_abs_path: &Path,
) -> Result<(), String> {
    for (git_ref, label) in [
        ("MERGE_HEAD", "合并"),
        ("CHERRY_PICK_HEAD", "拣选 (cherry-pick)"),
        ("REVERT_HEAD", "回滚 (revert)"),
    ] {
        let res = run_git(
            git_bin,
            repo_abs_path,
            &["rev-parse", "--verify", "--quiet", git_ref],
            GIT_OP_TIMEOUT,
        )
        .await;
        if res.exit_code == 0 {
            return Err(format!(
                "当前正在进行{label}，无法通过临时索引部分提交，请先完成或中止该操作"
            ));
        }
    }

    let unmerged_res = run_git(
        git_bin,
        repo_abs_path,
        &["ls-files", "-u", "-z"],
        GIT_OP_TIMEOUT,
    )
    .await;
    if unmerged_res.exit_code != 0 {
        return Err(non_empty_error(&unmerged_res, "检查未合并文件失败"));
    }
    if !unmerged_res.stdout.is_empty() {
        return Err("存在未解决的合并冲突，请先解决冲突或完成当前合并".to_string());
    }
    Ok(())
}

/// Commits `selected` working-tree entries while removing `rename_orig_paths` from `HEAD`
/// via a temporary `GIT_INDEX_FILE`. Used when a rename source path currently exists on disk
/// (e.g. an unrelated untracked replacement, a staged replacement, or a case-only rename on
/// case-insensitive filesystems) so the replacement is neither committed nor overwritten.
async fn commit_with_temp_index(
    git_bin: &Path,
    repo_abs_path: &Path,
    trimmed_message: &str,
    selected: &[String],
    rename_orig_paths: &[String],
) -> Result<(GitOutput, Option<String>), String> {
    ensure_no_in_progress_operation(git_bin, repo_abs_path).await?;
    let tmp_index = new_temp_index_path();
    let index_env = [("GIT_INDEX_FILE", tmp_index.0.as_os_str())];

    let read_res = run_git_impl(
        git_bin,
        repo_abs_path,
        &index_env,
        &["read-tree", "HEAD"],
        GIT_OP_TIMEOUT,
    )
    .await;
    if read_res.exit_code != 0 {
        return Err(non_empty_error(&read_res, "准备临时索引失败"));
    }

    let mut existing_selected = Vec::new();
    let mut missing_selected = Vec::new();
    for path in selected {
        if std::fs::symlink_metadata(repo_abs_path.join(path)).is_ok() {
            existing_selected.push(path.as_str());
        } else {
            missing_selected.push(path.as_str());
        }
    }

    if !existing_selected.is_empty() {
        // Respect .gitignore for genuinely untracked selections, while allowing
        // paths already present in the real index (e.g. force-added rename destinations).
        let mut ls_args = vec![
            "-c",
            "core.ignorecase=false",
            "--literal-pathspecs",
            "ls-files",
            "--cached",
            "-z",
            "--",
        ];
        ls_args.extend(existing_selected.iter().copied());
        let ls_res = run_git(git_bin, repo_abs_path, &ls_args, GIT_OP_TIMEOUT).await;
        let tracked_in_real_index: HashSet<String> = if ls_res.exit_code == 0 {
            ls_res
                .stdout
                .split(|&b| b == 0)
                .filter(|b| !b.is_empty())
                .map(|b| {
                    to_posix_path(&String::from_utf8_lossy(b))
                        .trim_start_matches("./")
                        .to_string()
                })
                .collect()
        } else {
            HashSet::new()
        };

        let mut tracked_existing = Vec::new();
        let mut untracked_existing = Vec::new();
        for path in existing_selected {
            if tracked_in_real_index.contains(path) {
                tracked_existing.push(path);
            } else {
                untracked_existing.push(path);
            }
        }

        if !tracked_existing.is_empty() {
            let mut add_args = vec![
                "-c",
                "core.ignorecase=false",
                "--literal-pathspecs",
                "add",
                "-f",
                "-A",
                "--",
            ];
            add_args.extend(tracked_existing);
            let add_res =
                run_git_impl(git_bin, repo_abs_path, &index_env, &add_args, GIT_OP_TIMEOUT).await;
            if add_res.exit_code != 0 {
                return Err(non_empty_error(&add_res, "暂存勾选文件失败"));
            }
        }

        if !untracked_existing.is_empty() {
            let mut add_args = vec![
                "-c",
                "core.ignorecase=false",
                "--literal-pathspecs",
                "add",
                "-A",
                "--",
            ];
            add_args.extend(untracked_existing);
            let add_res =
                run_git_impl(git_bin, repo_abs_path, &index_env, &add_args, GIT_OP_TIMEOUT).await;
            if add_res.exit_code != 0 {
                return Err(non_empty_error(&add_res, "暂存勾选文件失败"));
            }
        }
    }

    if !missing_selected.is_empty() {
        let mut rm_args = vec![
            "-c",
            "core.ignorecase=false",
            "--literal-pathspecs",
            "rm",
            "--cached",
            "--ignore-unmatch",
            "--",
        ];
        rm_args.extend(missing_selected);
        let rm_res =
            run_git_impl(git_bin, repo_abs_path, &index_env, &rm_args, GIT_OP_TIMEOUT).await;
        if rm_res.exit_code != 0 {
            return Err(non_empty_error(&rm_res, "更新勾选删除失败"));
        }
    }

    if !rename_orig_paths.is_empty() {
        let mut rm_args = vec![
            "-c",
            "core.ignorecase=false",
            "--literal-pathspecs",
            "rm",
            "--cached",
            "--ignore-unmatch",
            "--",
        ];
        rm_args.extend(rename_orig_paths.iter().map(String::as_str));
        let rm_res =
            run_git_impl(git_bin, repo_abs_path, &index_env, &rm_args, GIT_OP_TIMEOUT).await;
        if rm_res.exit_code != 0 {
            return Err(non_empty_error(&rm_res, "移除重命名旧路径失败"));
        }
    }

    let commit_res = run_git_impl(
        git_bin,
        repo_abs_path,
        &index_env,
        &["commit", "-m", trimmed_message],
        GIT_OP_TIMEOUT,
    )
    .await;
    if commit_res.exit_code != 0 {
        return Ok((commit_res, None));
    }

    // Reconcile only the explicitly selected paths in the real index so unrelated staged
    // files and any replacement file at a rename source path remain intact.
    let mut reset_args = vec![
        "-c",
        "core.ignorecase=false",
        "--literal-pathspecs",
        "reset",
        "-q",
        "HEAD",
        "--",
    ];
    reset_args.extend(selected.iter().map(String::as_str));
    let reset_res = run_git(git_bin, repo_abs_path, &reset_args, GIT_OP_TIMEOUT).await;
    let index_warning = if reset_res.exit_code != 0 {
        Some(non_empty_error(&reset_res, "刷新暂存区失败"))
    } else {
        None
    };
    Ok((commit_res, index_warning))
}

pub async fn perform_git_commit(
    git_bin: &Path,
    cwd: &Path,
    repo_rel_path: &str,
    message: &str,
    stage_all_if_empty: Option<bool>,
    files: Option<Vec<String>>,
    expected_branch: Option<&str>,
) -> Result<GitCommitResult, GitError> {
    let repo_abs_path = resolve_repo_path(cwd, repo_rel_path)?;
    ensure_not_merging(git_bin, &repo_abs_path).await?;
    if let Some(expected) = expected_branch {
        let current_res = run_git(
            git_bin,
            &repo_abs_path,
            &["symbolic-ref", "--quiet", "--short", "HEAD"],
            GIT_OP_TIMEOUT,
        )
        .await;
        let current = if current_res.exit_code == 0 {
            current_res.stdout_lossy().trim().to_string()
        } else {
            String::new()
        };
        if current.is_empty() || current != expected.trim() {
            return Err(GitError::bad_request("分支已变化，请刷新后重试"));
        }
    }
    let trimmed_message = message.trim();
    if trimmed_message.is_empty() {
        return Ok(GitCommitResult {
            ok: false,
            commit_hash: None,
            message: "提交信息不能为空".to_string(),
        });
    }

    let mut index_warning: Option<String> = None;
    let commit_res = if let Some(raw_files) = files {
        let mut seen = HashSet::new();
        let mut selected = Vec::new();
        for item in raw_files {
            if item.trim().is_empty() {
                continue;
            }
            resolve_file_inside_repo(&repo_abs_path, &item)?;
            let normalized = to_posix_path(&item).trim_start_matches("./").to_string();
            if seen.insert(normalized.clone()) {
                selected.push(normalized);
            }
        }
        if selected.is_empty() {
            return Ok(GitCommitResult {
                ok: false,
                commit_hash: None,
                message: "请先勾选至少一个要提交的文件".to_string(),
            });
        }

        // Pair selected rename destinations with their staged source paths so committing
        // only the destination row never leaves the old path behind in HEAD.
        let staged_renames = read_staged_renames(git_bin, &repo_abs_path).await?;
        let mut rename_orig_paths = Vec::new();
        let mut rename_orig_seen = HashSet::new();
        let mut has_present_orig = false;
        for (orig_path, dest_path) in staged_renames {
            if seen.contains(&dest_path)
                && !seen.contains(&orig_path)
                && rename_orig_seen.insert(orig_path.clone())
            {
                if std::fs::symlink_metadata(repo_abs_path.join(&orig_path)).is_ok() {
                    has_present_orig = true;
                }
                rename_orig_paths.push(orig_path);
            }
        }

        if has_present_orig {
            match commit_with_temp_index(
                git_bin,
                &repo_abs_path,
                trimmed_message,
                &selected,
                &rename_orig_paths,
            )
            .await
            {
                Ok((res, warning)) => {
                    index_warning = warning;
                    res
                }
                Err(message) => {
                    return Ok(GitCommitResult {
                        ok: false,
                        commit_hash: None,
                        message,
                    });
                }
            }
        } else {
            // Git needs to know new paths before a path-limited commit. Intent-to-add
            // leaves existing staged content intact, including when a hook rejects the commit.
            // Already staged deletions and absent rename sources have no working file to register.
            let existing: Vec<_> = selected
                .iter()
                .map(String::as_str)
                .filter(|path| std::fs::symlink_metadata(repo_abs_path.join(path)).is_ok())
                .collect();
            if !existing.is_empty() {
                let mut add_args = vec![
                    "--literal-pathspecs", "add", "--intent-to-add", "--ignore-removal", "--",
                ];
                add_args.extend(existing);
                let add_res = run_git(git_bin, &repo_abs_path, &add_args, GIT_OP_TIMEOUT).await;
                if add_res.exit_code != 0 {
                    return Ok(GitCommitResult {
                        ok: false,
                        commit_hash: None,
                        message: non_empty_error(&add_res, "暂存勾选文件失败"),
                    });
                }
            }

            // --only works on an unborn branch too. Never unstage unrelated paths
            // or fall back to committing the entire index.
            let mut commit_args = vec![
                "--literal-pathspecs", "commit", "--only", "-m", trimmed_message, "--",
            ];
            commit_args.extend(selected.iter().map(String::as_str));
            commit_args.extend(rename_orig_paths.iter().map(String::as_str));
            run_git(git_bin, &repo_abs_path, &commit_args, GIT_OP_TIMEOUT).await
        }
    } else {
        if stage_all_if_empty.unwrap_or(false) {
            let staged_check = run_git(
                git_bin,
                &repo_abs_path,
                &["diff", "--cached", "--name-only"],
                GIT_OP_TIMEOUT,
            )
            .await;
            if staged_check.exit_code == 0 && staged_check.stdout_lossy().trim().is_empty() {
                let add_res = run_git(git_bin, &repo_abs_path, &["add", "-A"], GIT_OP_TIMEOUT).await;
                if add_res.exit_code != 0 {
                    return Ok(GitCommitResult {
                        ok: false,
                        commit_hash: None,
                        message: non_empty_error(&add_res, "自动暂存失败"),
                    });
                }
            }
        }

        run_git(
            git_bin,
            &repo_abs_path,
            &["commit", "-m", trimmed_message],
            GIT_OP_TIMEOUT,
        )
        .await
    };

    if commit_res.exit_code != 0 {
        return Ok(GitCommitResult {
            ok: false,
            commit_hash: None,
            message: non_empty_error(&commit_res, "提交失败"),
        });
    }

    let hash_res = run_git(
        git_bin,
        &repo_abs_path,
        &["rev-parse", "--short", "HEAD"],
        GIT_OP_TIMEOUT,
    )
    .await;
    let commit_hash = if hash_res.exit_code == 0 {
        let h = hash_res.stdout_lossy().trim().to_string();
        if h.is_empty() {
            None
        } else {
            Some(h)
        }
    } else {
        None
    };

    let base_message = match &commit_hash {
        Some(hash) => format!("提交成功 ({hash})"),
        None => "提交成功".to_string(),
    };
    Ok(GitCommitResult {
        ok: true,
        message: match index_warning {
            Some(warning) => format!("{base_message}，但刷新暂存区失败: {warning}"),
            None => base_message,
        },
        commit_hash,
    })
}

fn combined_sync_output(res: &GitOutput, fallback: &str) -> String {
    let stdout = res.stdout_lossy();
    let stdout_trimmed = stdout.trim();
    if !stdout_trimmed.is_empty() {
        return stdout_trimmed.to_string();
    }
    let stderr_trimmed = res.stderr.trim();
    if !stderr_trimmed.is_empty() {
        return stderr_trimmed.to_string();
    }
    fallback.to_string()
}

/// One-line pull result: git's own output lists every changed file, which is
/// unbounded and unreadable in a toast.
fn pull_success_summary(stdout: &str) -> String {
    let stat = stdout.lines().rev().find(|line| {
        let line = line.trim_start();
        line.starts_with(|c: char| c.is_ascii_digit())
            && (line.contains(" files changed") || line.contains(" file changed"))
    });
    let Some(stat) = stat else {
        return if stdout.contains("Already up to date") {
            "已是最新".into()
        } else {
            "拉取成功".into()
        };
    };
    let count = |key: &str| {
        stat.split(',')
            .find(|part| part.contains(key))
            .and_then(|part| part.split_whitespace().next())
            .unwrap_or("0")
    };
    format!(
        "拉取成功 · {} 个文件变更，+{} −{}",
        count("changed"),
        count("insertion"),
        count("deletion")
    )
}

/// Drop the fetched-ref list git prints before the actual pull error.
fn pull_error(res: &GitOutput) -> String {
    let text = non_empty_error(res, "Pull 失败");
    let lines: Vec<&str> = text.lines().collect();
    if lines.iter().any(|line| line.starts_with("From ")) {
        if let Some(start) = lines
            .iter()
            .position(|line| line.starts_with("error:") || line.starts_with("fatal:"))
        {
            return lines[start..].join("\n");
        }
    }
    text
}

pub async fn perform_git_sync(
    git_bin: &Path,
    cwd: &Path,
    repo_rel_path: &str,
    action: &str,
) -> Result<GitSyncResult, GitError> {
    let repo_abs_path = resolve_repo_path(cwd, repo_rel_path)?;
    if matches!(action, "pull" | "push") {
        ensure_not_merging(git_bin, &repo_abs_path).await?;
    }

    match action {
        "fetch" => {
            let res = run_git(
                git_bin,
                &repo_abs_path,
                &["fetch", "--prune"],
                GIT_SYNC_TIMEOUT,
            )
            .await;
            let ok = res.exit_code == 0;
            let fallback = if ok { "Fetch 完成" } else { "Fetch 失败" };
            Ok(GitSyncResult {
                ok,
                output: combined_sync_output(&res, fallback),
            })
        }
        "pull" => {
            let res = run_git(
                git_bin,
                &repo_abs_path,
                &[
                    "-c", "merge.conflictStyle=diff3", "pull", "--no-rebase", "--ff",
                    "--no-edit", "--autostash",
                ],
                GIT_SYNC_TIMEOUT,
            )
            .await;
            let ok = res.exit_code == 0;
            if crate::git_merge::unmerged(git_bin, &repo_abs_path).await? {
                let output = if crate::git_merge::head(&repo_abs_path).is_some() {
                    "拉取时发现冲突，可在改动面板中处理"
                } else {
                    "恢复本地修改时出现冲突，Git 已保留 stash 备份"
                };
                return Ok(GitSyncResult { ok: false, output: output.into() });
            }
            let output = if ok {
                pull_success_summary(&res.stdout_lossy())
            } else {
                pull_error(&res)
            };
            Ok(GitSyncResult { ok, output })
        }
        "push" => {
            let push_res = run_git(git_bin, &repo_abs_path, &["push"], GIT_SYNC_TIMEOUT).await;
            if push_res.exit_code == 0 {
                return Ok(GitSyncResult {
                    ok: true,
                    output: combined_sync_output(&push_res, "Push 完成"),
                });
            }

            if push_res.stderr.contains("has no upstream branch")
                || push_res.stderr.contains("no upstream configured")
            {
                let branch_res = run_git(
                    git_bin,
                    &repo_abs_path,
                    &["rev-parse", "--abbrev-ref", "HEAD"],
                    GIT_OP_TIMEOUT,
                )
                .await;
                let branch_raw = branch_res.stdout_lossy();
                let branch = branch_raw.trim();
                if branch_res.exit_code == 0 && !branch.is_empty() && branch != "HEAD" {
                    let Some(remote) = preferred_remote(git_bin, &repo_abs_path, branch, true).await else {
                        return Ok(GitSyncResult {
                            ok: false,
                            output: format!(
                                "{}\n无法确定要推送到的远程仓库，请先在终端运行 git push -u <远程名> {branch}",
                                non_empty_error(&push_res, "Push 失败")
                            ),
                        });
                    };
                    let upstream_push = run_git(
                        git_bin,
                        &repo_abs_path,
                        &["push", "-u", &remote, branch],
                        GIT_SYNC_TIMEOUT,
                    )
                    .await;
                    let ok = upstream_push.exit_code == 0;
                    let fallback = if ok {
                        format!("已推送并关联 {remote}/{branch}")
                    } else {
                        "Push 失败".to_string()
                    };
                    return Ok(GitSyncResult {
                        ok,
                        output: combined_sync_output(&upstream_push, &fallback),
                    });
                }
            }

            Ok(GitSyncResult {
                ok: false,
                output: non_empty_error(&push_res, "Push 失败"),
            })
        }
        other => Err(GitError::bad_request(format!("不支持的同步操作: {other}"))),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::fs;
    use std::process::Command as StdCommand;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(1);

    pub(crate) struct TempDir {
        pub(crate) path: PathBuf,
    }

    impl TempDir {
        pub(crate) fn new(label: &str) -> Self {
            let id = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "claude-helm-git-ops-{}-{}-{}",
                label,
                std::process::id(),
                id
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).unwrap();
            Self { path }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    pub(crate) fn git_sync_cmd(cwd: &Path, args: &[&str]) -> String {
        let out = StdCommand::new("git")
            .args(args)
            .current_dir(cwd)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env_remove("GIT_AUTHOR_NAME")
            .env_remove("GIT_AUTHOR_EMAIL")
            .env_remove("GIT_COMMITTER_NAME")
            .env_remove("GIT_COMMITTER_EMAIL")
            .output()
            .expect("git command must run");
        assert!(
            out.status.success(),
            "git {:?} failed in {:?}: stdout={} stderr={}",
            args,
            cwd,
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    pub(crate) fn init_repo(dir: &Path) {
        fs::create_dir_all(dir).unwrap();
        git_sync_cmd(dir, &["init", "-b", "main"]);
        git_sync_cmd(dir, &["config", "user.name", "Test User"]);
        git_sync_cmd(dir, &["config", "user.email", "test@example.com"]);
    }

    #[test]
    fn parse_porcelain_v2_handles_branches_renames_conflicts_and_untracked() {
        let raw = b"# branch.oid abc123\0\
            # branch.head feature/multi\0\
            # branch.upstream origin/feature/multi\0\
            # branch.ab +2 -1\0\
            1 M. N... 100644 100644 100644 111 222 src/main file.rs\0\
            1 .D N... 100644 100644 000000 111 222 deleted.txt\0\
            2 R. N... 100644 100644 100644 111 222 R100 new/name.ts\0old/name.ts\0\
            u UU N... 100644 100644 100644 100644 111 222 333 conflict.md\0\
            ? untracked/file.txt\0";

        let parsed = parse_porcelain_v2_status(raw, "services/order");
        assert!(parsed.has_head);
        assert_eq!(parsed.branch, "feature/multi");
        assert!(!parsed.detached);
        assert_eq!(parsed.upstream.as_deref(), Some("origin/feature/multi"));
        assert_eq!(parsed.ahead, 2);
        assert_eq!(parsed.behind, 1);

        assert_eq!(parsed.staged.len(), 2);
        assert_eq!(parsed.staged[0].path, "src/main file.rs");
        assert_eq!(parsed.staged[0].status, "modified");
        assert_eq!(parsed.staged[0].workspace_rel_path, "services/order/src/main file.rs");
        assert!(parsed.staged[0].staged);

        assert_eq!(parsed.staged[1].path, "new/name.ts");
        assert_eq!(parsed.staged[1].old_path.as_deref(), Some("old/name.ts"));
        assert_eq!(parsed.staged[1].status, "renamed");

        assert_eq!(parsed.unstaged.len(), 3);
        assert_eq!(parsed.unstaged[0].path, "deleted.txt");
        assert_eq!(parsed.unstaged[0].status, "deleted");
        assert_eq!(parsed.unstaged[1].path, "conflict.md");
        assert_eq!(parsed.unstaged[1].status, "conflicted");
        assert_eq!(parsed.unstaged[2].path, "untracked/file.txt");
        assert_eq!(parsed.unstaged[2].status, "untracked");
    }

    #[test]
    fn parse_porcelain_v2_detached_head() {
        let raw = b"# branch.oid deadbeef\0# branch.head (detached)\0";
        let parsed = parse_porcelain_v2_status(raw, ".");
        assert!(parsed.has_head);
        assert!(parsed.detached);
        assert_eq!(parsed.branch, "HEAD (detached)");
        assert_eq!(parsed.upstream, None);
    }

    #[test]
    fn parse_porcelain_v2_initial_unborn_head() {
        let raw = b"# branch.oid (initial)\0# branch.head main\0";
        let parsed = parse_porcelain_v2_status(raw, ".");
        assert!(!parsed.has_head);
        assert!(!parsed.detached);
        assert_eq!(parsed.branch, "main");
        assert_eq!(parsed.upstream, None);
    }

    #[tokio::test]
    async fn snapshot_reports_unpushed_commits_and_has_head_across_shapes() {
        let git_bin = resolve_git_bin(None);

        // Single repo: unborn -> local commits without remote -> pushed to non-tracking remote branch -> new commit
        let single_ws = TempDir::new("unpushed-single");
        let bare = TempDir::new("unpushed-bare");
        git_sync_cmd(&bare.path, &["init", "--bare", "-b", "main", "remote.git"]);
        init_repo(&single_ws.path);

        let unborn_snap = read_workspace_git_snapshot(&git_bin, &single_ws.path, None)
            .await
            .unwrap();
        assert_eq!(unborn_snap.repos.len(), 1);
        assert!(!unborn_snap.repos[0].has_head);
        assert_eq!(unborn_snap.repos[0].unpushed_commits, 0);

        fs::write(single_ws.path.join("one.txt"), "1\n").unwrap();
        git_sync_cmd(&single_ws.path, &["add", "one.txt"]);
        git_sync_cmd(&single_ws.path, &["commit", "-m", "first"]);
        fs::write(single_ws.path.join("two.txt"), "2\n").unwrap();
        git_sync_cmd(&single_ws.path, &["add", "two.txt"]);
        git_sync_cmd(&single_ws.path, &["commit", "-m", "second"]);

        let no_remote_snap = read_workspace_git_snapshot(&git_bin, &single_ws.path, None)
            .await
            .unwrap();
        assert!(no_remote_snap.repos[0].has_head);
        assert_eq!(no_remote_snap.repos[0].unpushed_commits, 2);

        // Push to a non-tracking remote branch (no upstream configured).
        git_sync_cmd(
            &single_ws.path,
            &["remote", "add", "origin", bare.path.join("remote.git").to_str().unwrap()],
        );
        git_sync_cmd(&single_ws.path, &["push", "origin", "main:refs/heads/backup"]);

        let pushed_snap = read_workspace_git_snapshot(&git_bin, &single_ws.path, None)
            .await
            .unwrap();
        assert!(pushed_snap.repos[0].has_head);
        assert_eq!(pushed_snap.repos[0].upstream, None);
        assert_eq!(pushed_snap.repos[0].unpushed_commits, 0);

        fs::write(single_ws.path.join("three.txt"), "3\n").unwrap();
        git_sync_cmd(&single_ws.path, &["add", "three.txt"]);
        git_sync_cmd(&single_ws.path, &["commit", "-m", "third"]);

        let after_commit_snap = read_workspace_git_snapshot(&git_bin, &single_ws.path, None)
            .await
            .unwrap();
        assert!(after_commit_snap.repos[0].has_head);
        assert_eq!(after_commit_snap.repos[0].unpushed_commits, 1);

        // Multi-repo workspace: empty repo, local-only repo, and synced repo.
        let multi_ws = TempDir::new("unpushed-multi");
        let multi_bare = TempDir::new("unpushed-multi-bare");
        git_sync_cmd(&multi_bare.path, &["init", "--bare", "-b", "main", "remote.git"]);

        let empty_repo = multi_ws.path.join("empty-repo");
        init_repo(&empty_repo);

        let local_repo = multi_ws.path.join("local-repo");
        init_repo(&local_repo);
        fs::write(local_repo.join("a.txt"), "a\n").unwrap();
        git_sync_cmd(&local_repo, &["add", "a.txt"]);
        git_sync_cmd(&local_repo, &["commit", "-m", "local 1"]);
        fs::write(local_repo.join("b.txt"), "b\n").unwrap();
        git_sync_cmd(&local_repo, &["add", "b.txt"]);
        git_sync_cmd(&local_repo, &["commit", "-m", "local 2"]);

        let synced_repo = multi_ws.path.join("synced-repo");
        init_repo(&synced_repo);
        git_sync_cmd(
            &synced_repo,
            &["remote", "add", "origin", multi_bare.path.join("remote.git").to_str().unwrap()],
        );
        fs::write(synced_repo.join("s.txt"), "s\n").unwrap();
        git_sync_cmd(&synced_repo, &["add", "s.txt"]);
        git_sync_cmd(&synced_repo, &["commit", "-m", "synced 1"]);
        git_sync_cmd(&synced_repo, &["push", "origin", "main:refs/heads/published"]);

        let multi_snap = read_workspace_git_snapshot(&git_bin, &multi_ws.path, Some(2))
            .await
            .unwrap();
        assert_eq!(multi_snap.repos.len(), 3);
        let by_rel = |rel: &str| {
            multi_snap
                .repos
                .iter()
                .find(|r| r.rel_path == rel)
                .unwrap()
        };
        assert!(!by_rel("empty-repo").has_head);
        assert_eq!(by_rel("empty-repo").unpushed_commits, 0);
        assert!(by_rel("local-repo").has_head);
        assert_eq!(by_rel("local-repo").unpushed_commits, 2);
        assert!(by_rel("synced-repo").has_head);
        assert_eq!(by_rel("synced-repo").unpushed_commits, 0);
    }

    #[test]
    fn parse_numstat_handles_normal_binary_and_renames() {
        let raw = b"10\t2\tsrc/app.ts\0-\t-\tassets/logo.png\05\t1\t\0old.rs\0new.rs\0";
        let stats = parse_numstat(raw);
        assert_eq!(
            stats.get("src/app.ts"),
            Some(&NumstatEntry {
                additions: Some(10),
                deletions: Some(2)
            })
        );
        assert_eq!(
            stats.get("assets/logo.png"),
            Some(&NumstatEntry {
                additions: None,
                deletions: None
            })
        );
        assert_eq!(
            stats.get("new.rs"),
            Some(&NumstatEntry {
                additions: Some(5),
                deletions: Some(1)
            })
        );
    }

    #[test]
    fn parse_unified_diff_tracks_lines_headings_and_binary() {
        let diff = "\
diff --git a/foo.rs b/foo.rs
index 111..222 100644
--- a/foo.rs
+++ b/foo.rs
@@ -10,4 +10,5 @@ fn demo()
 line10
-line11_old
+line11_new
+line12_added
 line13
\\ No newline at end of file
";
        let parsed = parse_unified_diff(diff);
        assert!(!parsed.is_binary);
        assert_eq!(parsed.additions, 2);
        assert_eq!(parsed.deletions, 1);
        assert_eq!(parsed.first_changed_line, 11);
        assert_eq!(parsed.hunks.len(), 1);
        let h = &parsed.hunks[0];
        assert_eq!(h.section_heading, "fn demo()");
        assert_eq!(h.old_start, 10);
        assert_eq!(h.old_count, 4);
        assert_eq!(h.new_start, 10);
        assert_eq!(h.new_count, 5);
        assert_eq!(h.lines.len(), 5);
        assert_eq!(h.lines[1].kind, "del");
        assert_eq!(h.lines[1].old_line, Some(11));
        assert_eq!(h.lines[1].new_line, None);
        assert_eq!(h.lines[2].kind, "add");
        assert_eq!(h.lines[2].new_line, Some(11));
        assert_eq!(h.lines[3].new_line, Some(12));
        assert_eq!(h.lines[4].old_line, Some(12));
        assert_eq!(h.lines[4].new_line, Some(13));

        let bin = parse_unified_diff("Binary files a/img.png and b/img.png differ\n");
        assert!(bin.is_binary);
        assert!(bin.hunks.is_empty());
    }

    #[test]
    fn path_containment_rejects_traversal_and_escapes() {
        let root = TempDir::new("contain");
        let outside = TempDir::new("outside");
        let repo = root.path.join("repo-a");
        fs::create_dir_all(repo.join("src")).unwrap();
        fs::write(outside.path.join("secret.txt"), "secret").unwrap();

        assert!(resolve_repo_path(&root.path, "../outside").is_err());
        assert!(resolve_repo_path(&root.path, "/etc").is_err());
        assert!(resolve_repo_path(&root.path, "repo-a").is_ok());

        assert!(resolve_file_inside_repo(&repo, "../outside/secret.txt").is_err());
        assert!(resolve_file_inside_repo(&repo, "/etc/passwd").is_err());
        assert!(resolve_file_inside_repo(&repo, ".").is_err());
        // Deleted or not-yet-created file inside valid subdir must be allowed.
        assert!(resolve_file_inside_repo(&repo, "src/deleted.rs").is_ok());
        assert!(resolve_file_inside_repo(&repo, "new-dir/new-file.rs").is_ok());

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside.path, repo.join("link-out")).unwrap();
            assert!(resolve_repo_path(&root.path, "repo-a/link-out").is_err());
            assert!(resolve_file_inside_repo(&repo, "link-out/secret.txt").is_err());
            assert!(resolve_file_inside_repo(&repo, "link-out/missing.txt").is_err());
        }
    }

    #[test]
    fn discover_repositories_handles_single_nested_ignored_and_symlinks() {
        // Case 1: workspace itself is a git repo
        let single = TempDir::new("single");
        init_repo(&single.path);
        fs::create_dir_all(single.path.join("nested-repo")).unwrap();
        init_repo(&single.path.join("nested-repo"));
        let found_single = discover_repositories(&single.path, Some(3)).unwrap();
        assert_eq!(found_single.len(), 1);
        assert_eq!(found_single[0].rel_path, ".");

        // Case 2: multi-repo with depth, ignored dirs, nested stop, and symlink cycle
        let multi = TempDir::new("multi");
        init_repo(&multi.path.join("order-core"));
        // Repo nested inside order-core must NOT be discovered (stop descending inside discovered repo)
        init_repo(&multi.path.join("order-core/sub-module"));
        // Depth 2 repo
        init_repo(&multi.path.join("services/payment-gateway"));
        // Depth 3 repo (excluded at default max_depth=2, included at max_depth=3)
        init_repo(&multi.path.join("a/b/deep-repo"));
        // Ignored dirs
        init_repo(&multi.path.join("node_modules/pkg"));
        init_repo(&multi.path.join("target/tmp-repo"));
        init_repo(&multi.path.join(".hidden/repo"));

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&multi.path, multi.path.join("services/loop")).unwrap();
        }

        let depth2 = discover_repositories(&multi.path, None).unwrap();
        let rels2: Vec<&str> = depth2.iter().map(|r| r.rel_path.as_str()).collect();
        assert_eq!(rels2, vec!["order-core", "services/payment-gateway"]);

        let depth3 = discover_repositories(&multi.path, Some(3)).unwrap();
        let rels3: Vec<&str> = depth3.iter().map(|r| r.rel_path.as_str()).collect();
        assert_eq!(rels3, vec!["a/b/deep-repo", "order-core", "services/payment-gateway"]);
    }

    #[tokio::test]
    async fn single_file_diff_treats_bracket_paths_literally_across_shapes() {
        let git_bin = resolve_git_bin(None);
        let ws = TempDir::new("literal-diff-ws");
        let repo_a = ws.path.join("repo-a");
        let repo_b = ws.path.join("repo-b");
        for repo in [&repo_a, &repo_b] {
            init_repo(repo);
            fs::write(repo.join("[id].ts"), "export const id = 1;\n").unwrap();
            fs::write(repo.join("i.ts"), "export const i = 1;\n").unwrap();
            git_sync_cmd(repo, &["--literal-pathspecs", "add", "--", "[id].ts", "i.ts"]);
            git_sync_cmd(repo, &["commit", "-m", "init"]);
            fs::write(repo.join("[id].ts"), "export const id = 2;\n").unwrap();
            fs::write(repo.join("i.ts"), "export const i = 2;\n").unwrap();
        }
        for (cwd, rel_repo) in [(ws.path.clone(), "repo-a"), (repo_a.clone(), ".")] {
            let unstaged = read_file_diff(&git_bin, &cwd, rel_repo, "[id].ts", false, false)
                .await
                .unwrap();
            assert_eq!(unstaged.file_path, "[id].ts");
            assert_eq!(unstaged.additions, 1);
            assert_eq!(unstaged.deletions, 1);
            assert!(unstaged
                .hunks
                .iter()
                .flat_map(|h| &h.lines)
                .any(|l| l.kind == "add" && l.text.contains("id = 2")));
            assert!(!unstaged
                .hunks
                .iter()
                .flat_map(|h| &h.lines)
                .any(|l| l.text.contains("export const i = ")));

            let commit_ctx = read_file_diff_with_context(
                &git_bin, &cwd, rel_repo, "[id].ts", false, false, true,
            )
            .await
            .unwrap();
            assert_eq!(commit_ctx.additions, 1);
            assert_eq!(commit_ctx.deletions, 1);
        }

        git_sync_cmd(&repo_a, &["--literal-pathspecs", "add", "--", "[id].ts"]);
        let staged = read_file_diff(&git_bin, &ws.path, "repo-a", "[id].ts", true, false)
            .await
            .unwrap();
        assert_eq!(staged.additions, 1);
        assert_eq!(staged.deletions, 1);
        assert!(staged
            .hunks
            .iter()
            .flat_map(|h| &h.lines)
            .any(|l| l.kind == "add" && l.text.contains("id = 2")));
    }

    #[tokio::test]
    async fn read_file_diff_reports_errors_and_bounds_large_outputs() {
        let git_bin = resolve_git_bin(None);
        let ws = TempDir::new("diff-errors-bounds");
        init_repo(&ws.path);
        fs::write(ws.path.join("a.txt"), "base\n").unwrap();
        git_sync_cmd(&ws.path, &["add", "a.txt"]);
        git_sync_cmd(&ws.path, &["commit", "-m", "init"]);
        fs::write(ws.path.join("a.txt"), "changed\n").unwrap();

        assert!(read_file_diff(&git_bin, &ws.path, ".", "missing.txt", false, true)
            .await
            .is_err());
        let bad_bin = ws.path.join("nonexistent-git-binary");
        assert!(read_file_diff(&bad_bin, &ws.path, ".", "a.txt", false, false)
            .await
            .is_err());

        let tiny = run_git_bounded(&git_bin, &ws.path, &["--version"], GIT_OP_TIMEOUT, 4).await;
        assert_eq!(tiny.exit_code, 0);
        assert_eq!(tiny.stdout.len(), 4);

        let big_untracked = "u".repeat(MAX_DIFF_BYTES * 2);
        fs::write(ws.path.join("big-new.txt"), big_untracked.as_bytes()).unwrap();
        let untracked = read_file_diff(&git_bin, &ws.path, ".", "big-new.txt", false, true)
            .await
            .unwrap();
        assert!(untracked.is_truncated);
        let rendered_chars: usize = untracked.hunks.iter().map(|h| h.lines.iter().map(|l| l.text.len()).sum::<usize>()).sum();
        assert!(rendered_chars <= MAX_DIFF_BYTES);

        let big_tracked = format!("{}{}", "base\n", "z\n".repeat(MAX_DIFF_BYTES));
        fs::write(ws.path.join("a.txt"), big_tracked.as_bytes()).unwrap();
        let tracked = read_file_diff(&git_bin, &ws.path, ".", "a.txt", false, false)
            .await
            .unwrap();
        assert!(tracked.is_truncated);
        let diff_line_bytes: usize = tracked.hunks.iter().map(|h| h.lines.iter().map(|l| l.text.len()).sum::<usize>()).sum();
        assert!(diff_line_bytes <= MAX_DIFF_BYTES + 64);
    }

    #[tokio::test]
    async fn discard_with_expected_hash_protects_new_external_edits() {
        let git_bin = resolve_git_bin(None);
        let ws = TempDir::new("discard-hash-guard");
        init_repo(&ws.path);
        fs::write(ws.path.join("a.txt"), "v1\n").unwrap();
        git_sync_cmd(&ws.path, &["add", "a.txt"]);
        git_sync_cmd(&ws.path, &["commit", "-m", "init"]);
        fs::write(ws.path.join("a.txt"), "user-v2\n").unwrap();
        fs::write(ws.path.join("new.txt"), "u1\n").unwrap();

        let hashes = compute_worktree_hashes(
            &git_bin,
            &ws.path,
            &["a.txt".to_string(), "new.txt".to_string()],
        )
        .await;
        let hash_a = hashes.get("a.txt").unwrap().clone();
        let hash_new = hashes.get("new.txt").unwrap().clone();

        let ok = perform_git_file_action_with_options(
            &git_bin,
            &ws.path,
            ".",
            "discard",
            Some("a.txt"),
            Some(false),
            Some(&hash_a),
        )
        .await
        .unwrap();
        assert!(ok.ok, "{}", ok.message);
        assert_eq!(fs::read_to_string(ws.path.join("a.txt")).unwrap(), "v1\n");

        fs::write(ws.path.join("a.txt"), "ai-edited-later\n").unwrap();
        let blocked = perform_git_file_action_with_options(
            &git_bin,
            &ws.path,
            ".",
            "discard",
            Some("a.txt"),
            Some(false),
            Some(&hash_a),
        )
        .await
        .unwrap();
        assert!(!blocked.ok);
        assert_eq!(fs::read_to_string(ws.path.join("a.txt")).unwrap(), "ai-edited-later\n");

        fs::write(ws.path.join("new.txt"), "u2-external\n").unwrap();
        let blocked_untracked = perform_git_file_action_with_options(
            &git_bin,
            &ws.path,
            ".",
            "discard",
            Some("new.txt"),
            Some(true),
            Some(&hash_new),
        )
        .await
        .unwrap();
        assert!(!blocked_untracked.ok);
        assert_eq!(fs::read_to_string(ws.path.join("new.txt")).unwrap(), "u2-external\n");

        // Delete action with stale expected hash must also refuse deleting externally edited file.
        let blocked_delete = perform_git_file_action_with_options(
            &git_bin,
            &ws.path,
            ".",
            "delete",
            Some("new.txt"),
            Some(true),
            Some(&hash_new),
        )
        .await
        .unwrap();
        assert!(!blocked_delete.ok);
        assert!(ws.path.join("new.txt").exists());

        let updated_hashes = compute_worktree_hashes(
            &git_bin,
            &ws.path,
            &["new.txt".to_string()],
        )
        .await;
        let hash_new_v2 = updated_hashes.get("new.txt").unwrap().clone();
        let ok_delete = perform_git_file_action_with_options(
            &git_bin,
            &ws.path,
            ".",
            "delete",
            Some("new.txt"),
            Some(true),
            Some(&hash_new_v2),
        )
        .await
        .unwrap();
        assert!(ok_delete.ok, "{}", ok_delete.message);
        assert!(!ws.path.join("new.txt").exists());
    }

    #[tokio::test]
    async fn repo_state_stamp_detects_worktree_edits_and_matches_snapshot() {
        let git_bin = resolve_git_bin(None);
        let ws = TempDir::new("repo-state-stamp");
        init_repo(&ws.path);
        fs::write(ws.path.join("a.txt"), "v1\n").unwrap();
        git_sync_cmd(&ws.path, &["add", "a.txt"]);
        git_sync_cmd(&ws.path, &["commit", "-m", "init"]);

        let snap1 = read_workspace_git_snapshot(&git_bin, &ws.path, None).await.unwrap();
        let direct1 = compute_repo_state_stamp(&git_bin, &ws.path).await;
        assert_eq!(snap1.repos[0].index_stamp, direct1);

        fs::write(ws.path.join("a.txt"), "v2-longer\n").unwrap();
        let stamp2 = compute_repo_state_stamp(&git_bin, &ws.path).await;
        assert_ne!(stamp2, direct1);
        let snap2 = read_workspace_git_snapshot(&git_bin, &ws.path, None).await.unwrap();
        assert_eq!(snap2.repos[0].index_stamp, stamp2);

        // Already-modified file edited again (porcelain XY unchanged) still changes the stamp.
        fs::write(ws.path.join("a.txt"), "v3-even-longer\n").unwrap();
        let stamp3 = compute_repo_state_stamp(&git_bin, &ws.path).await;
        assert_ne!(stamp3, stamp2);

        fs::write(ws.path.join("untracked.txt"), "hello\n").unwrap();
        let stamp4 = compute_repo_state_stamp(&git_bin, &ws.path).await;
        assert_ne!(stamp4, stamp3);

        // Files created and subsequently edited inside a brand-new untracked directory must also
        // advance the stamp and still match read_workspace_git_snapshot.
        fs::create_dir_all(ws.path.join("new-dir/sub")).unwrap();
        fs::write(ws.path.join("new-dir/a.ts"), "export const a = 1;\n").unwrap();
        let stamp5 = compute_repo_state_stamp(&git_bin, &ws.path).await;
        assert_ne!(stamp5, stamp4);
        let snap5 = read_workspace_git_snapshot(&git_bin, &ws.path, None).await.unwrap();
        assert_eq!(snap5.repos[0].index_stamp, stamp5);

        fs::write(ws.path.join("new-dir/a.ts"), "export const a = 123456;\n").unwrap();
        let stamp6 = compute_repo_state_stamp(&git_bin, &ws.path).await;
        assert_ne!(stamp6, stamp5);

        fs::write(ws.path.join("new-dir/sub/b.ts"), "export const b = 2;\n").unwrap();
        let stamp7 = compute_repo_state_stamp(&git_bin, &ws.path).await;
        assert_ne!(stamp7, stamp6);
        let snap7 = read_workspace_git_snapshot(&git_bin, &ws.path, None).await.unwrap();
        assert_eq!(snap7.repos[0].index_stamp, stamp7);
    }

    #[tokio::test]
    async fn single_file_actions_treat_paths_literally_across_workspace_shapes() {
        let git = resolve_git_bin(None);
        for multi in [false, true] {
            let ws = TempDir::new("literal-file-actions");
            let rel = if multi { "packages/app" } else { "." };
            let repo = ws.path.join(rel);
            init_repo(&repo);
            fs::create_dir_all(repo.join("src")).unwrap();
            let paths = ["src/[id].tsx", "src/i.tsx", "src/d.tsx", "src/a*.tsx", "src/ab.tsx", "src/b?.tsx", "src/bc.tsx"];
            for path in paths { fs::write(repo.join(path), "base\n").unwrap(); }

            // Unborn HEAD exercises the rm --cached fallback.
            git_sync_cmd(&repo, &["add", "-A"]);
            let result = perform_git_file_action(&git, &ws.path, rel, "unstage", Some(paths[0]), None).await.unwrap();
            assert!(result.ok, "{}", result.message);
            let staged = git_sync_cmd(&repo, &["diff", "--cached", "--name-only"]);
            assert!(!staged.lines().any(|p| p == paths[0]));
            assert!(staged.lines().any(|p| p == paths[1]));
            assert!(staged.lines().any(|p| p == paths[2]));
            git_sync_cmd(&repo, &["add", "-A"]);
            git_sync_cmd(&repo, &["commit", "-m", "initial"]);

            for selected in [paths[0], paths[3], paths[5]] {
                for path in paths { fs::write(repo.join(path), "changed\n").unwrap(); }
                let result = perform_git_file_action(&git, &ws.path, rel, "stage", Some(selected), None).await.unwrap();
                assert!(result.ok, "{}", result.message);
                assert_eq!(git_sync_cmd(&repo, &["diff", "--cached", "--name-only"]).trim(), selected);

                git_sync_cmd(&repo, &["add", "-A"]);
                let result = perform_git_file_action(&git, &ws.path, rel, "unstage", Some(selected), None).await.unwrap();
                assert!(result.ok, "{}", result.message);
                let staged = git_sync_cmd(&repo, &["diff", "--cached", "--name-only"]);
                for path in paths { assert_eq!(staged.lines().any(|p| p == path), path != selected); }
                git_sync_cmd(&repo, &["reset", "HEAD"]);

                let result = perform_git_file_action(&git, &ws.path, rel, "discard", Some(selected), Some(false)).await.unwrap();
                assert!(result.ok, "{}", result.message);
                for path in paths {
                    assert_eq!(fs::read_to_string(repo.join(path)).unwrap(), if path == selected { "base\n" } else { "changed\n" });
                }
                git_sync_cmd(&repo, &["reset", "--hard", "HEAD"]);
            }

            let untracked = ["src/[xy].tsx", "src/x.tsx", "src/y.tsx"];
            for path in untracked { fs::write(repo.join(path), "new\n").unwrap(); }
            let result = perform_git_file_action(&git, &ws.path, rel, "discard", Some(untracked[0]), Some(true)).await.unwrap();
            assert!(result.ok, "{}", result.message);
            assert!(!repo.join(untracked[0]).exists());
            for path in &untracked[1..] { assert!(repo.join(path).exists()); }

            fs::write(repo.join(untracked[0]), "new\n").unwrap();
            let result = perform_git_file_action(&git, &ws.path, rel, "delete", Some(untracked[0]), None).await.unwrap();
            assert!(result.ok, "{}", result.message);
            assert!(!repo.join(untracked[0]).exists());
            for path in &untracked[1..] { assert!(repo.join(path).exists()); }
        }
    }

    #[tokio::test]
    async fn snapshot_diff_actions_and_unborn_head_work_end_to_end() {
        let ws = TempDir::new("e2e");
        let repo_a = ws.path.join("alpha-clean");
        let repo_b = ws.path.join("beta-dirty");
        init_repo(&repo_a);
        init_repo(&repo_b);

        // Initial commit in repo_a (stays clean)
        fs::write(repo_a.join("README.md"), "alpha\n").unwrap();
        git_sync_cmd(&repo_a, &["add", "README.md"]);
        git_sync_cmd(&repo_a, &["commit", "-m", "init alpha"]);

        // repo_b starts with unborn HEAD: stage a file and test unstage + unstageAll fallback
        let git_bin = resolve_git_bin(None);
        fs::write(repo_b.join("first.txt"), "one\n").unwrap();
        fs::write(repo_b.join("second.txt"), "two\n").unwrap();

        let stage_res = perform_git_file_action(
            &git_bin,
            &ws.path,
            "beta-dirty",
            "stage",
            Some("first.txt"),
            None,
        )
        .await
        .unwrap();
        assert!(stage_res.ok, "{}", stage_res.message);

        // Staged diff on unborn HEAD
        let staged_diff = read_file_diff(&git_bin, &ws.path, "beta-dirty", "first.txt", true, false)
            .await
            .unwrap();
        assert_eq!(staged_diff.additions, 1);
        assert_eq!(staged_diff.hunks.len(), 1);

        // Unstage single file on unborn HEAD (triggers git rm --cached fallback)
        let unstage_res = perform_git_file_action(
            &git_bin,
            &ws.path,
            "beta-dirty",
            "unstage",
            Some("first.txt"),
            None,
        )
        .await
        .unwrap();
        assert!(unstage_res.ok, "{}", unstage_res.message);

        // Stage all then unstageAll on unborn HEAD
        assert!(
            perform_git_file_action(&git_bin, &ws.path, "beta-dirty", "stageAll", None, None)
                .await
                .unwrap()
                .ok
        );
        assert!(
            perform_git_file_action(&git_bin, &ws.path, "beta-dirty", "unstageAll", None, None)
                .await
                .unwrap()
                .ok
        );

        // Commit with stage_all_if_empty = true
        let commit_res = perform_git_commit(
            &git_bin,
            &ws.path,
            "beta-dirty",
            "initial beta commit",
            Some(true),
            None,
            None,
        )
        .await
        .unwrap();
        assert!(commit_res.ok, "{}", commit_res.message);
        assert!(commit_res.commit_hash.is_some());

        // Now modify first.txt, add untracked file, add binary untracked file
        fs::write(repo_b.join("first.txt"), "one\ntwo\n").unwrap();
        fs::write(repo_b.join("notes.txt"), "hello\nworld").unwrap();
        fs::write(repo_b.join("blob.bin"), [0u8, 1, 2, 3]).unwrap();

        let snap = read_workspace_git_snapshot(&git_bin, &ws.path, Some(2))
            .await
            .unwrap();
        assert_eq!(snap.repos.len(), 2);
        // Dirty repo sorts first despite "beta" > "alpha"
        assert_eq!(snap.repos[0].rel_path, "beta-dirty");
        assert_eq!(snap.repos[0].total_changed, 3);
        assert_eq!(snap.repos[1].rel_path, "alpha-clean");
        assert_eq!(snap.repos[1].total_changed, 0);
        assert_eq!(snap.total_changed_files, 3);

        // Untracked text diff
        let untracked_diff = read_file_diff(&git_bin, &ws.path, "beta-dirty", "notes.txt", false, true)
            .await
            .unwrap();
        assert!(!untracked_diff.is_binary);
        assert_eq!(untracked_diff.additions, 2);
        assert_eq!(untracked_diff.hunks[0].section_heading, "新文件（未跟踪）");

        // Untracked binary diff
        let bin_diff = read_file_diff(&git_bin, &ws.path, "beta-dirty", "blob.bin", false, true)
            .await
            .unwrap();
        assert!(bin_diff.is_binary);
        assert!(bin_diff.hunks.is_empty());

        // Tracked modified diff
        let mod_diff = read_file_diff(&git_bin, &ws.path, "beta-dirty", "first.txt", false, false)
            .await
            .unwrap();
        assert_eq!(mod_diff.additions, 1);
        assert_eq!(mod_diff.deletions, 0);

        // Discard tracked change & discard untracked file
        assert!(
            perform_git_file_action(
                &git_bin,
                &ws.path,
                "beta-dirty",
                "discard",
                Some("first.txt"),
                Some(false),
            )
            .await
            .unwrap()
            .ok
        );
        assert_eq!(fs::read_to_string(repo_b.join("first.txt")).unwrap(), "one\n");

        assert!(
            perform_git_file_action(
                &git_bin,
                &ws.path,
                "beta-dirty",
                "discard",
                Some("notes.txt"),
                Some(true),
            )
            .await
            .unwrap()
            .ok
        );
        assert!(!repo_b.join("notes.txt").exists());
    }

    #[tokio::test]
    async fn git_sync_fetch_pull_and_push_with_auto_upstream() {
        let root = TempDir::new("sync");
        let bare = root.path.join("origin.git");
        let local1 = root.path.join("local1");
        let local2 = root.path.join("local2");

        fs::create_dir_all(&bare).unwrap();
        git_sync_cmd(&bare, &["init", "--bare", "-b", "main"]);

        init_repo(&local1);
        git_sync_cmd(&local1, &["remote", "add", "origin", bare.to_str().unwrap()]);
        fs::write(local1.join("a.txt"), "v1\n").unwrap();
        git_sync_cmd(&local1, &["add", "a.txt"]);
        git_sync_cmd(&local1, &["commit", "-m", "v1"]);

        // Push with no upstream configured yet -> auto-retries with `git push -u origin main`
        let git_bin = resolve_git_bin(None);
        let push_res = perform_git_sync(&git_bin, &root.path, "local1", "push")
            .await
            .unwrap();
        assert!(push_res.ok, "{}", push_res.output);

        // Clone into local2, commit in local1 and push, then fetch + pull in local2
        git_sync_cmd(
            &root.path,
            &["clone", bare.to_str().unwrap(), local2.to_str().unwrap()],
        );
        git_sync_cmd(&local2, &["config", "user.name", "Test User"]);
        git_sync_cmd(&local2, &["config", "user.email", "test@example.com"]);

        fs::write(local1.join("a.txt"), "v2\n").unwrap();
        git_sync_cmd(&local1, &["add", "a.txt"]);
        git_sync_cmd(&local1, &["commit", "-m", "v2"]);
        assert!(
            perform_git_sync(&git_bin, &root.path, "local1", "push")
                .await
                .unwrap()
                .ok
        );

        assert!(
            perform_git_sync(&git_bin, &root.path, "local2", "fetch")
                .await
                .unwrap()
                .ok
        );
        let pull_res = perform_git_sync(&git_bin, &root.path, "local2", "pull")
            .await
            .unwrap();
        assert!(pull_res.ok, "{}", pull_res.output);
        assert_eq!(fs::read_to_string(local2.join("a.txt")).unwrap(), "v2\n");
        assert_eq!(pull_res.output, "拉取成功 · 1 个文件变更，+1 −1");

        // A large pull still reports a single line.
        for i in 0..300 {
            fs::write(local1.join(format!("f{i}.txt")), "x\n").unwrap();
        }
        git_sync_cmd(&local1, &["add", "-A"]);
        git_sync_cmd(&local1, &["commit", "-m", "many"]);
        git_sync_cmd(&local1, &["push"]);
        let large = perform_git_sync(&git_bin, &root.path, "local2", "pull").await.unwrap();
        assert!(large.ok, "{}", large.output);
        assert_eq!(large.output, "拉取成功 · 300 个文件变更，+300 −0");

        // A blocked pull leads with the reason, not the fetched refs.
        fs::write(local1.join("new.txt"), "remote\n").unwrap();
        git_sync_cmd(&local1, &["add", "-A"]);
        git_sync_cmd(&local1, &["commit", "-m", "new"]);
        git_sync_cmd(&local1, &["push"]);
        fs::write(local2.join("new.txt"), "untracked\n").unwrap();
        let blocked = perform_git_sync(&git_bin, &root.path, "local2", "pull").await.unwrap();
        assert!(!blocked.ok);
        assert!(blocked.output.starts_with("error:"), "{}", blocked.output);
        assert!(blocked.output.contains("new.txt"), "{}", blocked.output);
    }

    #[tokio::test]
    async fn partial_commit_commits_only_selected_files_and_keeps_others_intact() {
        let ws = TempDir::new("partial-commit");
        let repo = ws.path.join("app");
        init_repo(&repo);

        fs::write(repo.join("mod_selected.txt"), "v1\n").unwrap();
        fs::write(repo.join("mod_unchecked.txt"), "v1\n").unwrap();
        fs::write(repo.join("prestaged_unrelated.txt"), "v1\n").unwrap();
        git_sync_cmd(&repo, &["add", "-A"]);
        git_sync_cmd(&repo, &["commit", "-m", "initial"]);

        // Pre-stage an unrelated file that must stay staged in index (not committed).
        fs::write(repo.join("prestaged_unrelated.txt"), "v2-staged\n").unwrap();
        git_sync_cmd(&repo, &["add", "prestaged_unrelated.txt"]);

        // Modify selected and unchecked files, plus add an untracked selected file.
        fs::write(repo.join("mod_selected.txt"), "v2\n").unwrap();
        fs::write(repo.join("mod_unchecked.txt"), "v2-unchecked\n").unwrap();
        fs::write(repo.join("untracked_selected.txt"), "new-file\n").unwrap();

        let git_bin = resolve_git_bin(None);
        let res = perform_git_commit(
            &git_bin,
            &ws.path,
            "app",
            "partial commit",
            Some(false),
            Some(vec![
                "mod_selected.txt".to_string(),
                "untracked_selected.txt".to_string(),
            ]),
            None,
        )
        .await
        .unwrap();
        assert!(res.ok, "{}", res.message);
        assert!(res.commit_hash.is_some());

        // HEAD commit contains only mod_selected.txt and untracked_selected.txt
        let committed_files = git_sync_cmd(&repo, &["show", "--name-only", "--pretty=format:", "HEAD"]);
        let committed_lines: Vec<&str> = committed_files.lines().filter(|l| !l.is_empty()).collect();
        assert_eq!(committed_lines, vec!["mod_selected.txt", "untracked_selected.txt"]);

        // prestaged_unrelated.txt remains staged in index; mod_unchecked.txt remains unstaged
        let snap = read_workspace_git_snapshot(&git_bin, &ws.path, Some(1))
            .await
            .unwrap();
        let summary = &snap.repos[0];
        assert_eq!(summary.staged.len(), 1);
        assert_eq!(summary.staged[0].path, "prestaged_unrelated.txt");
        assert_eq!(summary.unstaged.len(), 1);
        assert_eq!(summary.unstaged[0].path, "mod_unchecked.txt");
    }

    #[tokio::test]
    async fn partial_commit_on_unborn_repo_and_rejects_empty_or_traversal() {
        let ws = TempDir::new("partial-unborn");
        let repo = ws.path.join("fresh");
        init_repo(&repo);

        fs::write(repo.join("pick.txt"), "pick\n").unwrap();
        fs::write(repo.join("pre_staged_skip.txt"), "skip\n").unwrap();
        fs::write(repo.join("untracked_skip.txt"), "skip2\n").unwrap();
        git_sync_cmd(&repo, &["add", "pre_staged_skip.txt"]);

        let git_bin = resolve_git_bin(None);

        // Empty selection after trimming returns ok: false
        let empty_res = perform_git_commit(
            &git_bin,
            &ws.path,
            "fresh",
            "msg",
            None,
            Some(vec!["  ".to_string(), "".to_string()]),
            None,
        )
        .await
        .unwrap();
        assert!(!empty_res.ok);
        assert_eq!(empty_res.message, "请先勾选至少一个要提交的文件");

        // Traversal inside files is rejected
        let traversal = perform_git_commit(
            &git_bin,
            &ws.path,
            "fresh",
            "msg",
            None,
            Some(vec!["../escape.txt".to_string()]),
            None,
        )
        .await;
        assert!(traversal.is_err());

        // A staged but unchecked file must stay staged after the first commit.
        let res = perform_git_commit(
            &git_bin,
            &ws.path,
            "fresh",
            "initial partial",
            None,
            Some(vec!["pick.txt".to_string()]),
            None,
        )
        .await
        .unwrap();
        assert!(res.ok, "{}", res.message);
        let committed = git_sync_cmd(&repo, &["ls-tree", "--name-only", "HEAD"]);
        assert_eq!(committed, "pick.txt\n");

        let snap = read_workspace_git_snapshot(&git_bin, &ws.path, Some(1))
            .await
            .unwrap();
        let summary = &snap.repos[0];
        assert_eq!(summary.staged.len(), 1);
        assert_eq!(summary.staged[0].path, "pre_staged_skip.txt");
        assert_eq!(summary.unstaged.len(), 1);
        assert_eq!(summary.unstaged[0].path, "untracked_skip.txt");
    }

    #[tokio::test]
    async fn partial_commit_on_unborn_repo_preserves_unchecked_edits_across_shapes() {
        let git_bin = resolve_git_bin(None);
        for rel in [".", "services/app"] {
            let ws = TempDir::new("initial-selection");
            let repo = ws.path.join(rel);
            init_repo(&repo);
            if rel != "." {
                init_repo(&ws.path.join("sibling"));
            }
            fs::write(repo.join("other.txt"), "staged\n").unwrap();
            git_sync_cmd(&repo, &["add", "other.txt"]);
            fs::write(repo.join("other.txt"), "later edit\n").unwrap();
            fs::write(repo.join("pick.txt"), "selected\n").unwrap();

            let result = perform_git_commit(
                &git_bin,
                &ws.path,
                rel,
                "initial selection",
                Some(false),
                Some(vec!["pick.txt".to_string()]),
                Some("main"),
            )
            .await
            .unwrap();
            assert!(result.ok, "{}", result.message);
            let committed = git_sync_cmd(&repo, &["ls-tree", "--name-only", "HEAD"]);
            assert_eq!(committed, "pick.txt\n");
            assert_eq!(git_sync_cmd(&repo, &["show", ":other.txt"]), "staged\n");
            let working = fs::read_to_string(repo.join("other.txt")).unwrap();
            assert_eq!(working, "later edit\n");
            let status = git_sync_cmd(&repo, &["status", "--porcelain"]);
            assert_eq!(status, "AM other.txt\n");
        }
    }

    #[tokio::test]
    async fn partial_commit_treats_paths_literally_and_supports_staged_deletions() {
        let ws = TempDir::new("literal-selection");
        init_repo(&ws.path);
        let git_bin = resolve_git_bin(None);
        let selected = "file[1].txt";
        fs::write(ws.path.join(selected), "selected\n").unwrap();
        fs::write(ws.path.join("file1.txt"), "unchecked\n").unwrap();
        git_sync_cmd(&ws.path, &["add", "file1.txt"]);

        for action in ["add", "delete"] {
            if action == "delete" {
                git_sync_cmd(&ws.path, &["--literal-pathspecs", "rm", "--", selected]);
            }
            let result = perform_git_commit(
                &git_bin,
                &ws.path,
                ".",
                action,
                None,
                Some(vec![selected.to_string()]),
                None,
            )
            .await
            .unwrap();
            assert!(result.ok, "{}", result.message);
            let changed = git_sync_cmd(&ws.path, &["show", "--name-only", "--format=", "HEAD"]);
            assert_eq!(changed.trim(), selected);
            let staged = git_sync_cmd(&ws.path, &["diff", "--cached", "--name-only"]);
            assert_eq!(staged, "file1.txt\n");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn partial_commit_on_unborn_repo_handles_selected_am_and_hook_failure() {
        use std::os::unix::fs::PermissionsExt;

        let git_bin = resolve_git_bin(None);
        for rel in [".", "services/app"] {
            let ws = TempDir::new("unborn-am-hook");
            let repo = ws.path.join(rel);
            init_repo(&repo);
            if rel != "." {
                init_repo(&ws.path.join("sibling"));
            }
            fs::write(repo.join("pick.txt"), "staged pick\n").unwrap();
            fs::write(repo.join("other_a.txt"), "staged other\n").unwrap();
            fs::write(repo.join("other_am.txt"), "staged other am\n").unwrap();
            git_sync_cmd(&repo, &["add", "pick.txt", "other_a.txt", "other_am.txt"]);
            fs::write(repo.join("pick.txt"), "worktree pick\n").unwrap();
            fs::write(repo.join("other_am.txt"), "worktree other am\n").unwrap();

            let hook = repo.join(".git/hooks/pre-commit");
            fs::write(&hook, "#!/bin/sh\necho blocked-by-hook >&2\nexit 1\n").unwrap();
            fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();

            let failed = perform_git_commit(
                &git_bin,
                &ws.path,
                rel,
                "should fail",
                Some(false),
                Some(vec!["pick.txt".to_string()]),
                Some("main"),
            )
            .await
            .unwrap();
            assert!(!failed.ok);
            assert!(failed.message.contains("blocked-by-hook"), "{}", failed.message);
            assert_eq!(git_sync_cmd(&repo, &["show", ":pick.txt"]), "staged pick\n");
            assert_eq!(git_sync_cmd(&repo, &["show", ":other_a.txt"]), "staged other\n");
            assert_eq!(git_sync_cmd(&repo, &["show", ":other_am.txt"]), "staged other am\n");

            fs::remove_file(&hook).unwrap();
            let ok = perform_git_commit(
                &git_bin,
                &ws.path,
                rel,
                "commit selected am",
                Some(false),
                Some(vec!["pick.txt".to_string()]),
                Some("main"),
            )
            .await
            .unwrap();
            assert!(ok.ok, "{}", ok.message);
            assert_eq!(git_sync_cmd(&repo, &["ls-tree", "--name-only", "HEAD"]), "pick.txt\n");
            assert_eq!(git_sync_cmd(&repo, &["show", "HEAD:pick.txt"]), "worktree pick\n");
            assert_eq!(git_sync_cmd(&repo, &["show", ":other_a.txt"]), "staged other\n");
            assert_eq!(git_sync_cmd(&repo, &["show", ":other_am.txt"]), "staged other am\n");
            assert_eq!(
                fs::read_to_string(repo.join("other_am.txt")).unwrap(),
                "worktree other am\n"
            );
            assert_eq!(
                git_sync_cmd(&repo, &["status", "--porcelain"]),
                "A  other_a.txt\nAM other_am.txt\n"
            );
        }
    }

    #[test]
    fn parse_staged_renames_extracts_renames_and_ignores_copies() {
        let raw = b"2 R. N... 100644 100644 100644 aaa bbb R100 dir/new [2].txt\0dir/old [1].txt\0\
2 RM N... 100644 100644 100644 aaa bbb R085 b.txt\0a.txt\0\
2 C. N... 100644 100644 100644 aaa bbb C100 copy.txt\0orig.txt\0\
1 M. N... 100644 100644 100644 aaa bbb plain.txt\0";
        let renames = parse_staged_renames_from_porcelain_v2(raw);
        assert_eq!(
            renames,
            vec![
                ("dir/old [1].txt".to_string(), "dir/new [2].txt".to_string()),
                ("a.txt".to_string(), "b.txt".to_string()),
            ]
        );
    }

    #[tokio::test]
    async fn partial_commit_completes_staged_renames_and_rm_across_shapes() {
        let git_bin = resolve_git_bin(None);
        for rel in [".", "services/app"] {
            let ws = TempDir::new("rename-commit");
            let repo = ws.path.join(rel);
            init_repo(&repo);
            if rel != "." {
                let sibling = ws.path.join("sibling");
                init_repo(&sibling);
                fs::write(sibling.join("s.txt"), "sibling\n").unwrap();
                git_sync_cmd(&sibling, &["add", "s.txt"]);
                git_sync_cmd(&sibling, &["commit", "-m", "sibling init"]);
                fs::write(sibling.join("s.txt"), "sibling dirty\n").unwrap();
            }

            fs::write(repo.join("old.txt"), "hello world\nline 2\nline 3\nline 4\n").unwrap();
            fs::write(repo.join("keep_staged.txt"), "base\n").unwrap();
            fs::write(repo.join("keep_unstaged.txt"), "base\n").unwrap();
            git_sync_cmd(&repo, &["add", "."]);
            git_sync_cmd(&repo, &["commit", "-m", "init"]);

            // 1. Plain staged rename (`R `) with unrelated staged and unstaged changes.
            git_sync_cmd(&repo, &["mv", "old.txt", "new.txt"]);
            fs::write(repo.join("keep_staged.txt"), "staged edit\n").unwrap();
            git_sync_cmd(&repo, &["add", "keep_staged.txt"]);
            fs::write(repo.join("keep_unstaged.txt"), "unstaged edit\n").unwrap();

            let res = perform_git_commit(
                &git_bin,
                &ws.path,
                rel,
                "rename old to new",
                Some(false),
                Some(vec!["new.txt".to_string()]),
                Some("main"),
            )
            .await
            .unwrap();
            assert!(res.ok, "{}", res.message);
            assert_eq!(
                git_sync_cmd(&repo, &["ls-tree", "--name-only", "HEAD"]),
                "keep_staged.txt\nkeep_unstaged.txt\nnew.txt\n"
            );
            assert_eq!(
                git_sync_cmd(&repo, &["status", "--porcelain"]),
                "M  keep_staged.txt\n M keep_unstaged.txt\n"
            );

            // 2. Staged rename + worktree edit (`RM`).
            git_sync_cmd(&repo, &["mv", "new.txt", "final.txt"]);
            fs::write(repo.join("final.txt"), "hello world\nline 2\nline 3\nline 4 edited\n").unwrap();

            let rm_res = perform_git_commit(
                &git_bin,
                &ws.path,
                rel,
                "rename and edit",
                Some(false),
                Some(vec!["final.txt".to_string()]),
                Some("main"),
            )
            .await
            .unwrap();
            assert!(rm_res.ok, "{}", rm_res.message);
            assert_eq!(
                git_sync_cmd(&repo, &["ls-tree", "--name-only", "HEAD"]),
                "final.txt\nkeep_staged.txt\nkeep_unstaged.txt\n"
            );
            assert_eq!(
                git_sync_cmd(&repo, &["show", "HEAD:final.txt"]),
                "hello world\nline 2\nline 3\nline 4 edited\n"
            );
            assert_eq!(
                git_sync_cmd(&repo, &["status", "--porcelain"]),
                "M  keep_staged.txt\n M keep_unstaged.txt\n"
            );

            if rel != "." {
                assert_eq!(
                    git_sync_cmd(&ws.path.join("sibling"), &["status", "--porcelain"]),
                    " M s.txt\n"
                );
            }
        }
    }

    #[tokio::test]
    async fn partial_commit_completes_rename_with_spaces_and_special_chars() {
        let ws = TempDir::new("rename-special");
        let repo = &ws.path;
        init_repo(repo);
        fs::create_dir_all(repo.join("dir")).unwrap();
        let old = "dir/old [1].txt";
        let new = "dir/new [2].txt";
        fs::write(repo.join(old), "special content\n").unwrap();
        fs::write(repo.join("dir/old 1.txt"), "decoy\n").unwrap();
        git_sync_cmd(repo, &["add", "."]);
        git_sync_cmd(repo, &["commit", "-m", "init"]);

        git_sync_cmd(repo, &["--literal-pathspecs", "mv", "--", old, new]);
        let res = perform_git_commit(
            &git_bin_for_test(),
            repo,
            ".",
            "rename special chars",
            Some(false),
            Some(vec![new.to_string()]),
            Some("main"),
        )
        .await
        .unwrap();
        assert!(res.ok, "{}", res.message);
        assert_eq!(
            git_sync_cmd(repo, &["ls-tree", "-r", "--name-only", "HEAD"]),
            "dir/new [2].txt\ndir/old 1.txt\n"
        );
        assert_eq!(git_sync_cmd(repo, &["status", "--porcelain"]), "");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn partial_commit_rename_never_commits_replacement_file_at_old_path() {
        use std::os::unix::fs::PermissionsExt;

        let git_bin = resolve_git_bin(None);
        for rel in [".", "services/app"] {
            let ws = TempDir::new("rename-replacement");
            let repo = ws.path.join(rel);
            init_repo(&repo);
            if rel != "." {
                init_repo(&ws.path.join("sibling"));
            }

            fs::write(repo.join("old.txt"), "original line 1\nline 2\nline 3\nline 4\n").unwrap();
            fs::write(repo.join("other.txt"), "base\n").unwrap();
            git_sync_cmd(&repo, &["add", "."]);
            git_sync_cmd(&repo, &["commit", "-m", "init"]);

            // Stage rename, edit renamed file (`RM`), create unrelated file at `old.txt`,
            // and keep an unrelated staged edit on `other.txt`.
            git_sync_cmd(&repo, &["mv", "old.txt", "new.txt"]);
            fs::write(repo.join("new.txt"), "original line 1\nline 2\nline 3\nline 4 edited\n").unwrap();
            fs::write(repo.join("old.txt"), "brand new unrelated content\n").unwrap();
            fs::write(repo.join("other.txt"), "other staged\n").unwrap();
            git_sync_cmd(&repo, &["add", "other.txt"]);

            // Hook rejection must leave real index and working tree untouched.
            let hook = repo.join(".git/hooks/pre-commit");
            fs::write(&hook, "#!/bin/sh\necho nope >&2\nexit 1\n").unwrap();
            fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
            let rejected = perform_git_commit(
                &git_bin,
                &ws.path,
                rel,
                "rejected rename",
                Some(false),
                Some(vec!["new.txt".to_string()]),
                Some("main"),
            )
            .await
            .unwrap();
            assert!(!rejected.ok);
            assert!(rejected.message.contains("nope"), "{}", rejected.message);
            assert_eq!(
                git_sync_cmd(&repo, &["show", ":new.txt"]),
                "original line 1\nline 2\nline 3\nline 4\n"
            );
            assert_eq!(git_sync_cmd(&repo, &["show", ":other.txt"]), "other staged\n");
            assert_eq!(
                fs::read_to_string(repo.join("old.txt")).unwrap(),
                "brand new unrelated content\n"
            );

            fs::remove_file(&hook).unwrap();
            let res = perform_git_commit(
                &git_bin,
                &ws.path,
                rel,
                "rename without replacement",
                Some(false),
                Some(vec!["new.txt".to_string()]),
                Some("main"),
            )
            .await
            .unwrap();
            assert!(res.ok, "{}", res.message);
            assert_eq!(
                git_sync_cmd(&repo, &["ls-tree", "--name-only", "HEAD"]),
                "new.txt\nother.txt\n"
            );
            assert_eq!(
                git_sync_cmd(&repo, &["show", "HEAD:new.txt"]),
                "original line 1\nline 2\nline 3\nline 4 edited\n"
            );
            assert_eq!(
                fs::read_to_string(repo.join("old.txt")).unwrap(),
                "brand new unrelated content\n"
            );
            assert_eq!(git_sync_cmd(&repo, &["show", ":other.txt"]), "other staged\n");
            assert_eq!(
                git_sync_cmd(&repo, &["status", "--porcelain"]),
                "M  other.txt\n?? old.txt\n"
            );
        }
    }

    #[tokio::test]
    async fn partial_commit_rename_preserves_dir_replacement_symlink_and_case_only_rename() {
        let git_bin = resolve_git_bin(None);

        // 1. Staged rename `old.txt -> new.txt` while an untracked directory `old.txt/` exists on disk.
        let ws = TempDir::new("rename-dir-replacement");
        init_repo(&ws.path);
        fs::write(ws.path.join("old.txt"), "old-alpha\nold-beta\nold-gamma\nold-delta\n").unwrap();
        git_sync_cmd(&ws.path, &["add", "."]);
        git_sync_cmd(&ws.path, &["commit", "-m", "init"]);

        git_sync_cmd(&ws.path, &["mv", "old.txt", "new.txt"]);
        fs::create_dir_all(ws.path.join("old.txt")).unwrap();
        fs::write(ws.path.join("old.txt/nested.txt"), "keep me\n").unwrap();
        let res = perform_git_commit(
            &git_bin,
            &ws.path,
            ".",
            "rename with dir at old path",
            Some(false),
            Some(vec!["new.txt".to_string()]),
            Some("main"),
        )
        .await
        .unwrap();
        assert!(res.ok, "{}", res.message);
        assert_eq!(
            git_sync_cmd(&ws.path, &["ls-tree", "--name-only", "HEAD"]),
            "new.txt\n"
        );
        assert_eq!(
            fs::read_to_string(ws.path.join("old.txt/nested.txt")).unwrap(),
            "keep me\n"
        );
        assert_eq!(
            git_sync_cmd(&ws.path, &["status", "--porcelain"]),
            "?? old.txt/\n"
        );

        // 2. Staged rename `old.txt -> new.txt` while an untracked dangling symlink exists at `old.txt`.
        #[cfg(unix)]
        {
            let sym_ws = TempDir::new("rename-symlink-replacement");
            init_repo(&sym_ws.path);
            fs::write(sym_ws.path.join("old.txt"), "sym-alpha\nsym-beta\n").unwrap();
            git_sync_cmd(&sym_ws.path, &["add", "."]);
            git_sync_cmd(&sym_ws.path, &["commit", "-m", "init"]);

            git_sync_cmd(&sym_ws.path, &["mv", "old.txt", "new.txt"]);
            std::os::unix::fs::symlink("/nonexistent-target", sym_ws.path.join("old.txt")).unwrap();
            let sym_res = perform_git_commit(
                &git_bin,
                &sym_ws.path,
                ".",
                "rename with dangling symlink at old path",
                Some(false),
                Some(vec!["new.txt".to_string()]),
                Some("main"),
            )
            .await
            .unwrap();
            assert!(sym_res.ok, "{}", sym_res.message);
            assert_eq!(
                git_sync_cmd(&sym_ws.path, &["ls-tree", "--name-only", "HEAD"]),
                "new.txt\n"
            );
            assert!(std::fs::symlink_metadata(sym_ws.path.join("old.txt"))
                .unwrap()
                .file_type()
                .is_symlink());
            assert_eq!(
                git_sync_cmd(&sym_ws.path, &["status", "--porcelain"]),
                "?? old.txt\n"
            );
        }

        // 3. Case-only rename (`foo.txt -> Foo.txt`).
        let case_ws = TempDir::new("rename-case-only");
        init_repo(&case_ws.path);
        fs::write(case_ws.path.join("foo.txt"), "case content\n").unwrap();
        git_sync_cmd(&case_ws.path, &["add", "foo.txt"]);
        git_sync_cmd(&case_ws.path, &["commit", "-m", "init"]);

        git_sync_cmd(&case_ws.path, &["mv", "foo.txt", "Foo.txt"]);
        let case_res = perform_git_commit(
            &git_bin,
            &case_ws.path,
            ".",
            "case rename",
            Some(false),
            Some(vec!["Foo.txt".to_string()]),
            Some("main"),
        )
        .await
        .unwrap();
        assert!(case_res.ok, "{}", case_res.message);
        assert_eq!(
            git_sync_cmd(&case_ws.path, &["ls-tree", "--name-only", "HEAD"]),
            "Foo.txt\n"
        );
        assert_eq!(git_sync_cmd(&case_ws.path, &["status", "--porcelain"]), "");
    }

    fn git_bin_for_test() -> PathBuf {
        resolve_git_bin(None)
    }

    #[tokio::test]
    async fn temp_index_rename_commit_refuses_active_merge_cherry_pick_and_revert() {
        let git_bin = resolve_git_bin(None);

        // 1. Active merge with unresolved conflict + incoming file + staged rename + replacement.
        let merge_ws = TempDir::new("temp-index-merge-guard");
        let repo = &merge_ws.path;
        init_repo(repo);
        fs::write(repo.join("shared.txt"), "base\n").unwrap();
        fs::write(repo.join("old.txt"), "old-alpha\nold-beta\nold-gamma\n").unwrap();
        git_sync_cmd(repo, &["add", "."]);
        git_sync_cmd(repo, &["commit", "-m", "base"]);

        git_sync_cmd(repo, &["checkout", "-b", "feature"]);
        fs::write(repo.join("shared.txt"), "feature\n").unwrap();
        fs::write(repo.join("incoming.txt"), "from feature\n").unwrap();
        git_sync_cmd(repo, &["add", "."]);
        git_sync_cmd(repo, &["commit", "-m", "feature commit"]);

        git_sync_cmd(repo, &["checkout", "main"]);
        fs::write(repo.join("shared.txt"), "main\n").unwrap();
        git_sync_cmd(repo, &["add", "shared.txt"]);
        git_sync_cmd(repo, &["commit", "-m", "main commit"]);
        let head_before = git_sync_cmd(repo, &["rev-parse", "HEAD"]);

        let merge_out = std::process::Command::new(&git_bin)
            .args(["merge", "--no-commit", "feature"])
            .current_dir(repo)
            .output()
            .unwrap();
        assert!(!merge_out.status.success(), "merge should stop on conflict");
        let merge_head_before = fs::read_to_string(repo.join(".git/MERGE_HEAD")).unwrap();

        git_sync_cmd(repo, &["mv", "old.txt", "new.txt"]);
        fs::write(repo.join("old.txt"), "replacement\n").unwrap();

        // Direct call to commit_with_temp_index must refuse even if called outside perform_git_commit.
        let direct_err = match commit_with_temp_index(
            &git_bin,
            repo,
            "should refuse merge",
            &["new.txt".to_string()],
            &["old.txt".to_string()],
        )
        .await
        {
            Err(err) => err,
            Ok(_) => panic!("commit_with_temp_index must refuse during active merge"),
        };
        assert!(direct_err.contains("合并"), "unexpected error: {direct_err}");

        // End-to-end perform_git_commit must also refuse and preserve all merge state.
        let api_res = perform_git_commit(
            &git_bin,
            repo,
            ".",
            "should refuse merge via api",
            Some(false),
            Some(vec!["new.txt".to_string()]),
            Some("main"),
        )
        .await;
        match api_res {
            Ok(res) => assert!(!res.ok, "perform_git_commit must not succeed during merge"),
            Err(_) => {}
        }
        assert_eq!(git_sync_cmd(repo, &["rev-parse", "HEAD"]), head_before);
        assert_eq!(
            fs::read_to_string(repo.join(".git/MERGE_HEAD")).unwrap(),
            merge_head_before
        );
        assert_eq!(
            fs::read_to_string(repo.join("incoming.txt")).unwrap(),
            "from feature\n"
        );
        assert_eq!(
            fs::read_to_string(repo.join("old.txt")).unwrap(),
            "replacement\n"
        );
        assert!(!git_sync_cmd(repo, &["ls-files", "-u"]).is_empty());

        // 2. Active cherry-pick (conflict resolved, CHERRY_PICK_HEAD still present) + rename replacement.
        let cp_ws = TempDir::new("temp-index-cherry-pick-guard");
        let cp_repo = &cp_ws.path;
        init_repo(cp_repo);
        fs::write(cp_repo.join("shared.txt"), "base\n").unwrap();
        fs::write(cp_repo.join("old.txt"), "old-one\nold-two\nold-three\n").unwrap();
        git_sync_cmd(cp_repo, &["add", "."]);
        git_sync_cmd(cp_repo, &["commit", "-m", "base"]);

        git_sync_cmd(cp_repo, &["checkout", "-b", "side"]);
        fs::write(cp_repo.join("shared.txt"), "side\n").unwrap();
        fs::write(cp_repo.join("picked.txt"), "picked\n").unwrap();
        git_sync_cmd(cp_repo, &["add", "."]);
        git_sync_cmd(cp_repo, &["commit", "-m", "side commit"]);
        let side_sha = git_sync_cmd(cp_repo, &["rev-parse", "HEAD"]).trim().to_string();

        git_sync_cmd(cp_repo, &["checkout", "main"]);
        fs::write(cp_repo.join("shared.txt"), "main\n").unwrap();
        git_sync_cmd(cp_repo, &["add", "shared.txt"]);
        git_sync_cmd(cp_repo, &["commit", "-m", "main commit"]);
        let cp_head_before = git_sync_cmd(cp_repo, &["rev-parse", "HEAD"]);

        let cp_out = std::process::Command::new(&git_bin)
            .args(["cherry-pick", &side_sha])
            .current_dir(cp_repo)
            .output()
            .unwrap();
        assert!(!cp_out.status.success(), "cherry-pick should stop on conflict");
        fs::write(cp_repo.join("shared.txt"), "resolved\n").unwrap();
        git_sync_cmd(cp_repo, &["add", "shared.txt"]);
        git_sync_cmd(cp_repo, &["mv", "old.txt", "new.txt"]);
        fs::write(cp_repo.join("old.txt"), "replacement\n").unwrap();
        let cp_ref_before = fs::read_to_string(cp_repo.join(".git/CHERRY_PICK_HEAD")).unwrap();

        let cp_res = perform_git_commit(
            &git_bin,
            cp_repo,
            ".",
            "should refuse cherry-pick",
            Some(false),
            Some(vec!["new.txt".to_string()]),
            Some("main"),
        )
        .await
        .unwrap();
        assert!(!cp_res.ok);
        assert!(cp_res.message.contains("cherry-pick"), "{}", cp_res.message);
        assert_eq!(git_sync_cmd(cp_repo, &["rev-parse", "HEAD"]), cp_head_before);
        assert_eq!(
            fs::read_to_string(cp_repo.join(".git/CHERRY_PICK_HEAD")).unwrap(),
            cp_ref_before
        );
        assert_eq!(
            fs::read_to_string(cp_repo.join("picked.txt")).unwrap(),
            "picked\n"
        );
        assert_eq!(
            fs::read_to_string(cp_repo.join("old.txt")).unwrap(),
            "replacement\n"
        );

        // 3. Active revert (conflict resolved, REVERT_HEAD still present) + rename replacement.
        let rv_ws = TempDir::new("temp-index-revert-guard");
        let rv_repo = &rv_ws.path;
        init_repo(rv_repo);
        fs::write(rv_repo.join("shared.txt"), "v1\n").unwrap();
        fs::write(rv_repo.join("old.txt"), "old-one\nold-two\nold-three\n").unwrap();
        git_sync_cmd(rv_repo, &["add", "."]);
        git_sync_cmd(rv_repo, &["commit", "-m", "v1"]);
        fs::write(rv_repo.join("shared.txt"), "v2\n").unwrap();
        git_sync_cmd(rv_repo, &["add", "shared.txt"]);
        git_sync_cmd(rv_repo, &["commit", "-m", "v2"]);
        let v2_sha = git_sync_cmd(rv_repo, &["rev-parse", "HEAD"]).trim().to_string();
        fs::write(rv_repo.join("shared.txt"), "v3\n").unwrap();
        git_sync_cmd(rv_repo, &["add", "shared.txt"]);
        git_sync_cmd(rv_repo, &["commit", "-m", "v3"]);
        let rv_head_before = git_sync_cmd(rv_repo, &["rev-parse", "HEAD"]);

        let rv_out = std::process::Command::new(&git_bin)
            .args(["revert", &v2_sha])
            .current_dir(rv_repo)
            .output()
            .unwrap();
        assert!(!rv_out.status.success(), "revert should stop on conflict");
        fs::write(rv_repo.join("shared.txt"), "resolved\n").unwrap();
        git_sync_cmd(rv_repo, &["add", "shared.txt"]);
        git_sync_cmd(rv_repo, &["mv", "old.txt", "new.txt"]);
        fs::write(rv_repo.join("old.txt"), "replacement\n").unwrap();
        let rv_ref_before = fs::read_to_string(rv_repo.join(".git/REVERT_HEAD")).unwrap();

        let rv_res = perform_git_commit(
            &git_bin,
            rv_repo,
            ".",
            "should refuse revert",
            Some(false),
            Some(vec!["new.txt".to_string()]),
            Some("main"),
        )
        .await
        .unwrap();
        assert!(!rv_res.ok);
        assert!(rv_res.message.contains("revert"), "{}", rv_res.message);
        assert_eq!(git_sync_cmd(rv_repo, &["rev-parse", "HEAD"]), rv_head_before);
        assert_eq!(
            fs::read_to_string(rv_repo.join(".git/REVERT_HEAD")).unwrap(),
            rv_ref_before
        );
        assert_eq!(
            fs::read_to_string(rv_repo.join("old.txt")).unwrap(),
            "replacement\n"
        );
    }

    #[tokio::test]
    async fn preferred_remote_follows_git_configuration_and_never_guesses() {
        let ws = TempDir::new("preferred-remote");
        let repo = ws.path.join("app");
        init_repo(&repo);
        let git = Path::new("git");

        assert_eq!(preferred_remote(git, &repo, "main", true).await, None);

        git_sync_cmd(&repo, &["remote", "add", "upstream", "../upstream.git"]);
        assert_eq!(preferred_remote(git, &repo, "main", true).await.as_deref(), Some("upstream"));
        assert_eq!(preferred_remote(git, &repo, "", false).await.as_deref(), Some("upstream"));

        git_sync_cmd(&repo, &["remote", "add", "mirror", "../mirror.git"]);
        assert_eq!(preferred_remote(git, &repo, "main", true).await, None);
        assert_eq!(preferred_remote(git, &repo, "HEAD", false).await, None);

        git_sync_cmd(&repo, &["config", "branch.main.remote", "mirror"]);
        assert_eq!(preferred_remote(git, &repo, "main", false).await.as_deref(), Some("mirror"));
        assert_eq!(preferred_remote(git, &repo, "main", true).await.as_deref(), Some("mirror"));

        git_sync_cmd(&repo, &["config", "remote.pushDefault", "upstream"]);
        assert_eq!(preferred_remote(git, &repo, "main", true).await.as_deref(), Some("upstream"));
        assert_eq!(preferred_remote(git, &repo, "main", false).await.as_deref(), Some("mirror"));

        git_sync_cmd(&repo, &["config", "branch.main.pushRemote", "mirror"]);
        assert_eq!(preferred_remote(git, &repo, "main", true).await.as_deref(), Some("mirror"));

        git_sync_cmd(&repo, &["config", "branch.main.remote", "."]);
        git_sync_cmd(&repo, &["config", "--unset", "branch.main.pushRemote"]);
        git_sync_cmd(&repo, &["config", "--unset", "remote.pushDefault"]);
        assert_eq!(preferred_remote(git, &repo, "main", true).await, None);

        let sole = ws.path.join("sole");
        init_repo(&sole);
        git_sync_cmd(&sole, &["remote", "add", "upstream", "../upstream.git"]);
        assert_eq!(preferred_remote(git, &sole, "main", true).await.as_deref(), Some("upstream"));
        git_sync_cmd(&sole, &["config", "branch.main.pushRemote", "missing"]);
        assert_eq!(preferred_remote(git, &sole, "main", true).await, None);
        git_sync_cmd(&sole, &["config", "--unset", "branch.main.pushRemote"]);
        git_sync_cmd(&sole, &["config", "branch.main.remote", "missing"]);
        assert_eq!(preferred_remote(git, &sole, "main", false).await, None);
    }

    #[tokio::test]
    async fn first_push_uses_the_only_configured_remote_and_refuses_ambiguity() {
        let root = TempDir::new("push-remote");
        let bare = root.path.join("up.git");
        let local = root.path.join("local");
        fs::create_dir_all(&bare).unwrap();
        git_sync_cmd(&bare, &["init", "--bare", "-b", "main"]);
        init_repo(&local);
        git_sync_cmd(&local, &["remote", "add", "upstream", bare.to_str().unwrap()]);
        fs::write(local.join("a.txt"), "v1\n").unwrap();
        git_sync_cmd(&local, &["add", "a.txt"]);
        git_sync_cmd(&local, &["commit", "-m", "v1"]);

        let git_bin = resolve_git_bin(None);
        let pushed = perform_git_sync(&git_bin, &root.path, "local", "push").await.unwrap();
        assert!(pushed.ok, "{}", pushed.output);
        assert!(pushed.output.contains("upstream/main"), "{}", pushed.output);
        assert_eq!(git_sync_cmd(&local, &["config", "branch.main.remote"]).trim(), "upstream");

        let other = root.path.join("other");
        init_repo(&other);
        git_sync_cmd(&other, &["remote", "add", "one", bare.to_str().unwrap()]);
        git_sync_cmd(&other, &["remote", "add", "two", bare.to_str().unwrap()]);
        fs::write(other.join("b.txt"), "v1\n").unwrap();
        git_sync_cmd(&other, &["add", "b.txt"]);
        git_sync_cmd(&other, &["commit", "-m", "b"]);
        let refused = perform_git_sync(&git_bin, &root.path, "other", "push").await.unwrap();
        assert!(!refused.ok);
        assert!(
            refused.output.contains("No configured push destination") || refused.output.contains("无法确定"),
            "{}",
            refused.output
        );
    }

    #[test]
    fn build_git_path_merges_login_fallback_and_process_paths_in_priority_order() {
        let with_login = build_git_path(
            Some("/Users/dev"),
            Some("/Users/dev/.nvm/versions/node/v20/bin:/opt/homebrew/bin:/usr/bin"),
            Some("/usr/bin:/custom/extra"),
        );
        assert_eq!(
            with_login,
            "/Users/dev/.local/bin:/Users/dev/.nvm/versions/node/v20/bin:/opt/homebrew/bin:/usr/bin:/usr/local/bin:/bin:/usr/sbin:/sbin:/custom/extra"
        );

        // Even when login_path is unavailable, Homebrew fallback directories must precede /usr/bin.
        let without_login = build_git_path(
            Some("/Users/dev"),
            None,
            Some("/usr/bin:/bin:/custom/extra"),
        );
        assert_eq!(
            without_login,
            "/Users/dev/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/custom/extra"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn pre_commit_hook_finds_tool_from_injected_git_path() {
        use std::os::unix::fs::PermissionsExt;

        let root = TempDir::new("git-hook-path");
        let repo = root.path.join("frontend");
        let fake_bin_dir = root.path.join("fake-node-bin");
        fs::create_dir_all(&fake_bin_dir).unwrap();
        init_repo(&repo);

        // Create a fake `node`-like executable outside standard system directories.
        let marker = root.path.join("hook-ran.txt");
        let fake_tool = fake_bin_dir.join("helm-fake-node");
        fs::write(
            &fake_tool,
            format!("#!/bin/sh\necho \"$1\" > \"{}\"\n", marker.display()),
        )
        .unwrap();
        fs::set_permissions(&fake_tool, fs::Permissions::from_mode(0o755)).unwrap();

        // Install a pre-commit hook that invokes the tool via PATH (like husky calling `node`).
        let hook = repo.join(".git/hooks/pre-commit");
        fs::write(&hook, "#!/bin/sh\nhelm-fake-node checked\n").unwrap();
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();

        fs::write(repo.join("app.ts"), "staged\n").unwrap();
        fs::write(repo.join("other.ts"), "unchecked\n").unwrap();
        git_sync_cmd(&repo, &["add", "app.ts", "other.ts"]);
        fs::write(repo.join("app.ts"), "export const ok = true;\n").unwrap();
        let git_bin = resolve_git_bin(None);

        // 1. Minimal GUI PATH without login PATH fails to locate the tool.
        let failed = TEST_GIT_PATH_OVERRIDE
            .scope("/usr/bin:/bin".to_string(), async {
                perform_git_commit(
                    &git_bin,
                    &root.path,
                    "frontend",
                    "test hook failure",
                    Some(true),
                    Some(vec!["app.ts".to_string()]),
                    None,
                )
                .await
                .unwrap()
            })
            .await;
        assert!(!failed.ok, "commit should fail when hook tool is not on PATH");
        assert!(
            failed.message.contains("helm-fake-node"),
            "unexpected error: {}",
            failed.message
        );
        assert!(!marker.exists());
        assert_eq!(git_sync_cmd(&repo, &["show", ":app.ts"]), "staged\n");
        assert_eq!(git_sync_cmd(&repo, &["show", ":other.ts"]), "unchecked\n");

        // 2. Merged login PATH lets the pre-commit hook locate and execute the tool.
        let injected_path = build_git_path(
            None,
            Some(fake_bin_dir.to_str().unwrap()),
            Some("/usr/bin:/bin"),
        );
        let succeeded = TEST_GIT_PATH_OVERRIDE
            .scope(injected_path, async {
                perform_git_commit(
                    &git_bin,
                    &root.path,
                    "frontend",
                    "test hook success",
                    Some(true),
                    Some(vec!["app.ts".to_string()]),
                    None,
                )
                .await
                .unwrap()
            })
            .await;
        assert!(succeeded.ok, "commit should succeed: {}", succeeded.message);
        assert!(succeeded.commit_hash.is_some());
        assert_eq!(fs::read_to_string(&marker).unwrap().trim(), "checked");
    }

    #[test]
    fn parses_diff_old_blob_meta_safely_and_ignores_body() {
        let valid_oid = "1111111111111111111111111111111111111111";
        let new_oid = "2222222222222222222222222222222222222222";
        let renamed_diff = format!(
            "diff --git a/old/name.rs b/new/name.rs\n\
             similarity index 80%\n\
             rename from old/name.rs\n\
             rename to new/name.rs\n\
             index {valid_oid}..{new_oid} 100644\n\
             --- a/old/name.rs\n\
             +++ b/new/name.rs\n\
             @@ -1,2 +1,2 @@\n\
             -index 3333333333333333333333333333333333333333..4444444444444444444444444444444444444444\n"
        );
        let meta = parse_diff_old_blob_meta(&renamed_diff);
        assert_eq!(meta.old_blob_oid.as_deref(), Some(valid_oid));
        assert_eq!(meta.old_path.as_deref(), Some("old/name.rs"));

        let added_diff = format!(
            "diff --git a/added.rs b/added.rs\n\
             new file mode 100644\n\
             index 0000000000000000000000000000000000000000..{new_oid}\n\
             --- /dev/null\n\
             +++ b/added.rs\n\
             @@ -0,0 +1,1 @@\n\
             +fn main() {{}}\n"
        );
        let added_meta = parse_diff_old_blob_meta(&added_diff);
        assert_eq!(added_meta.old_blob_oid, None);
        assert_eq!(added_meta.old_path, None);

        let spoofed_body = format!(
            "diff --git a/a.rs b/a.rs\n\
             @@ -1,1 +1,1 @@\n\
             index {valid_oid}..{new_oid} 100644\n\
             --- a/evil/../path.rs\n"
        );
        let spoof_meta = parse_diff_old_blob_meta(&spoofed_body);
        assert_eq!(spoof_meta.old_blob_oid, None);
        assert_eq!(spoof_meta.old_path, None);
    }

    #[tokio::test]
    async fn reads_versioned_context_lines_and_enforces_security_bounds() {
        let ws = TempDir::new("ctx-ws");
        let repo = ws.path.join("service-a");
        fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);

        let v1_lines: Vec<String> = (1..=10).map(|i| format!("v1 line {i}")).collect();
        fs::write(repo.join("sample.txt"), format!("{}\n", v1_lines.join("\n"))).unwrap();
        git_sync_cmd(&repo, &["add", "sample.txt"]);
        git_sync_cmd(&repo, &["commit", "-m", "initial"]);
        let base_tree = git_sync_cmd(&repo, &["rev-parse", "HEAD^{tree}"])
            .trim()
            .to_string();

        // Stage a v2 version (changes line 10 only), then edit working tree to v3 (changes line 1 & line 10).
        let mut v2_lines = v1_lines.clone();
        v2_lines[9] = "v2 line 10".to_string();
        fs::write(repo.join("sample.txt"), format!("{}\n", v2_lines.join("\n"))).unwrap();
        git_sync_cmd(&repo, &["add", "sample.txt"]);

        let mut v3_lines = v2_lines.clone();
        v3_lines[0] = "v3 line 1".to_string();
        v3_lines[9] = "v3 line 10".to_string();
        fs::write(repo.join("sample.txt"), format!("{}\n", v3_lines.join("\n"))).unwrap();

        let git_bin = resolve_git_bin(None);

        // Unstaged diff uses index (v2) as pre-image.
        let unstaged_diff = read_file_diff(&git_bin, &ws.path, "service-a", "sample.txt", false, false)
            .await
            .unwrap();
        assert!(unstaged_diff.old_blob_oid.is_some());
        let unstaged_ctx = read_diff_context_lines(
            &git_bin,
            &ws.path,
            "service-a",
            "sample.txt",
            GitDiffContextSource::Workspace { staged: false, old_path: None },
            1,
            3,
            unstaged_diff.old_blob_oid.as_deref(),
        )
        .await
        .unwrap();
        assert_eq!(unstaged_ctx.lines, vec!["v1 line 1", "v1 line 2", "v1 line 3"]);
        assert_eq!(unstaged_ctx.total_lines, 10);

        // Staged diff uses HEAD (v1) as pre-image even though index is v2 and worktree is v3.
        let staged_diff = read_file_diff(&git_bin, &ws.path, "service-a", "sample.txt", true, false)
            .await
            .unwrap();
        let staged_ctx = read_diff_context_lines(
            &git_bin,
            &ws.path,
            "service-a",
            "sample.txt",
            GitDiffContextSource::Workspace { staged: true, old_path: None },
            8,
            10,
            staged_diff.old_blob_oid.as_deref(),
        )
        .await
        .unwrap();
        assert_eq!(staged_ctx.lines, vec!["v1 line 8", "v1 line 9", "v1 line 10"]);

        // Commit-context diff intentionally omits --full-index metadata so commit generation stays minimal.
        let commit_ctx_diff = read_file_diff_with_context(
            &git_bin,
            &ws.path,
            "service-a",
            "sample.txt",
            false,
            false,
            true,
        )
        .await
        .unwrap();
        assert_eq!(commit_ctx_diff.old_blob_oid, None);

        // Tree mode reads strictly from the immutable snapshot tree (v1).
        let tree_ctx = read_diff_context_lines(
            &git_bin,
            &ws.path,
            "service-a",
            "sample.txt",
            GitDiffContextSource::Tree {
                base_tree: base_tree.clone(),
                old_path: None,
            },
            1,
            2,
            staged_diff.old_blob_oid.as_deref(),
        )
        .await
        .unwrap();
        assert_eq!(tree_ctx.lines, vec!["v1 line 1", "v1 line 2"]);

        // Stale expected_old_blob_oid is rejected when the index moved on.
        let stale_err = read_diff_context_lines(
            &git_bin,
            &ws.path,
            "service-a",
            "sample.txt",
            GitDiffContextSource::Workspace { staged: false, old_path: None },
            1,
            2,
            staged_diff.old_blob_oid.as_deref(),
        )
        .await
        .unwrap_err();
        assert!(stale_err.message.contains("变化"));

        // Passing a blob OID where a tree OID is expected is rejected.
        let blob_as_tree_err = read_diff_context_lines(
            &git_bin,
            &ws.path,
            "service-a",
            "sample.txt",
            GitDiffContextSource::Tree {
                base_tree: staged_diff.old_blob_oid.clone().unwrap(),
                old_path: None,
            },
            1,
            2,
            None,
        )
        .await
        .unwrap_err();
        assert!(blob_as_tree_err.message.contains("树"));

        // Path traversal and oversized requests are rejected.
        assert!(read_diff_context_lines(
            &git_bin,
            &ws.path,
            "service-a",
            "../secret.txt",
            GitDiffContextSource::Workspace { staged: false, old_path: None },
            1,
            1,
            None,
        )
        .await
        .is_err());

        assert!(read_diff_context_lines(
            &git_bin,
            &ws.path,
            "service-a",
            "sample.txt",
            GitDiffContextSource::Workspace { staged: false, old_path: None },
            1,
            600,
            None,
        )
        .await
        .is_err());

        // Incomplete trailing range beyond total_lines is rejected rather than returning a short read.
        assert!(read_diff_context_lines(
            &git_bin,
            &ws.path,
            "service-a",
            "sample.txt",
            GitDiffContextSource::Workspace { staged: false, old_path: None },
            8,
            12,
            unstaged_diff.old_blob_oid.as_deref(),
        )
        .await
        .is_err());

        // Commit OIDs also work as Tree context bases (used when viewing commit diffs),
        // for both multi-repo and single-repo workspaces.
        let head_commit = git_sync_cmd(&repo, &["rev-parse", "HEAD"]);
        let commit_ctx = read_diff_context_lines(
            &git_bin,
            &ws.path,
            "service-a",
            "sample.txt",
            GitDiffContextSource::Tree {
                base_tree: head_commit,
                old_path: None,
            },
            1,
            2,
            None,
        )
        .await
        .unwrap();
        assert_eq!(commit_ctx.lines, vec!["v1 line 1", "v1 line 2"]);
    }

    #[test]
    fn slice_lf_lines_handles_lf_crlf_standalone_cr_and_rejects_short_reads() {
        let bytes = b"alpha\r\nbeta\rinside\ngamma\n\n";
        let (lines, total) = slice_lf_lines(bytes, 1, 4).unwrap();
        assert_eq!(total, 4);
        assert_eq!(lines, vec!["alpha", "beta\rinside", "gamma", ""]);

        let (mid, mid_total) = slice_lf_lines(bytes, 2, 3).unwrap();
        assert_eq!(mid_total, 4);
        assert_eq!(mid, vec!["beta\rinside", "gamma"]);

        // Single-line files with and without trailing LF/CRLF.
        assert_eq!(slice_lf_lines(b"\n", 1, 1).unwrap(), (vec!["".to_string()], 1));
        assert_eq!(slice_lf_lines(b"\r\n", 1, 1).unwrap(), (vec!["".to_string()], 1));
        assert_eq!(slice_lf_lines(b"only", 1, 1).unwrap(), (vec!["only".to_string()], 1));

        // Empty input and out-of-bounds end_line are rejected instead of returning partial slices.
        assert!(slice_lf_lines(b"", 1, 1).is_err());
        assert!(slice_lf_lines(bytes, 3, 5).is_err());
        assert!(slice_lf_lines(bytes, 0, 1).is_err());
    }

    #[tokio::test]
    async fn perform_git_file_action_delete_handles_tracked_untracked_and_security_guards() {
        let ws = TempDir::new("delete-action");
        let outside = TempDir::new("delete-outside");
        let repo_a = ws.path.join("repo-a");
        init_repo(&repo_a);

        fs::create_dir_all(repo_a.join("src/nested")).unwrap();
        fs::write(repo_a.join("src/tracked.ts"), "export const v = 1;\n").unwrap();
        git_sync_cmd(&repo_a, &["add", "src/tracked.ts"]);
        git_sync_cmd(&repo_a, &["commit", "-m", "init tracked"]);

        // Create an untracked file, a directory, and an outside file.
        fs::write(repo_a.join("src/untracked.ts"), "export const draft = true;\n").unwrap();
        fs::write(outside.path.join("secret.txt"), "keep-me").unwrap();

        let git_bin = resolve_git_bin(None);

        // 1. Delete untracked file -> permanently removed from disk and disappears from snapshot.
        let del_untracked = perform_git_file_action(
            &git_bin,
            &ws.path,
            "repo-a",
            "delete",
            Some("src/untracked.ts"),
            Some(true),
        )
        .await
        .unwrap();
        assert!(del_untracked.ok, "{}", del_untracked.message);
        assert!(!repo_a.join("src/untracked.ts").exists());

        // 2. Delete tracked file -> removed from disk and reported as unstaged deleted in git status.
        let del_tracked = perform_git_file_action(
            &git_bin,
            &ws.path,
            "repo-a",
            "delete",
            Some("src/tracked.ts"),
            Some(false),
        )
        .await
        .unwrap();
        assert!(del_tracked.ok, "{}", del_tracked.message);
        assert!(!repo_a.join("src/tracked.ts").exists());

        let snap = read_workspace_git_snapshot(&git_bin, &ws.path, Some(2))
            .await
            .unwrap();
        assert_eq!(snap.repos.len(), 1);
        assert!(
            snap.repos[0]
                .unstaged
                .iter()
                .any(|f| f.path == "src/tracked.ts" && f.status == "deleted"),
            "expected tracked file to appear as deleted: {:?}",
            snap.repos[0].unstaged
        );

        // 3. Deleting an already missing file returns a friendly ok=false result.
        let del_missing = perform_git_file_action(
            &git_bin,
            &ws.path,
            "repo-a",
            "delete",
            Some("src/untracked.ts"),
            Some(true),
        )
        .await
        .unwrap();
        assert!(!del_missing.ok);

        // 4. Reject directories so subdirs/submodules cannot be deleted.
        assert!(perform_git_file_action(
            &git_bin,
            &ws.path,
            "repo-a",
            "delete",
            Some("src/nested"),
            None,
        )
        .await
        .is_err());
        assert!(repo_a.join("src/nested").is_dir());

        // 5. Reject out-of-repo traversal, absolute paths, and .git paths.
        for forbidden in [
            "../delete-outside/secret.txt",
            "/etc/passwd",
            ".git",
            ".git/config",
            ".GIT/HEAD",
            "src/.git/config",
        ] {
            assert!(
                perform_git_file_action(
                    &git_bin,
                    &ws.path,
                    "repo-a",
                    "delete",
                    Some(forbidden),
                    None,
                )
                .await
                .is_err(),
                "expected {forbidden} to be rejected"
            );
        }
        assert!(outside.path.join("secret.txt").exists());
        assert!(repo_a.join(".git/config").exists());

        // 6. Symlink inside repo can be unlinked without touching its external target.
        #[cfg(unix)]
        {
            let link_path = repo_a.join("src/ext-link.txt");
            std::os::unix::fs::symlink(outside.path.join("secret.txt"), &link_path).unwrap();
            let del_link = perform_git_file_action(
                &git_bin,
                &ws.path,
                "repo-a",
                "delete",
                Some("src/ext-link.txt"),
                Some(true),
            )
            .await
            .unwrap();
            assert!(del_link.ok, "{}", del_link.message);
            assert!(fs::symlink_metadata(&link_path).is_err());
            assert!(outside.path.join("secret.txt").exists());
        }
    }

    #[tokio::test]
    async fn read_workspace_git_file_statuses_single_repo_semantics() {
        let git_bin = resolve_git_bin(None);
        let ws = TempDir::new("file-statuses-single");
        init_repo(&ws.path);

        fs::create_dir_all(ws.path.join("src")).unwrap();
        fs::write(ws.path.join("src/modified.ts"), "v1\n").unwrap();
        fs::write(ws.path.join("src/staged-mod.ts"), "v1\n").unwrap();
        fs::write(ws.path.join("src/both-mod.ts"), "v1\n").unwrap();
        fs::write(ws.path.join("src/old-name.ts"), "rename me with enough content\nline 2\nline 3\n").unwrap();
        fs::write(ws.path.join("src/uncached.ts"), "was tracked\n").unwrap();
        fs::write(ws.path.join("src/deleted.ts"), "remove me\n").unwrap();
        git_sync_cmd(&ws.path, &["add", "."]);
        git_sync_cmd(&ws.path, &["commit", "-m", "initial"]);

        // Clean repo returns empty files map and "." stamp.
        let clean = read_workspace_git_file_statuses(&git_bin, &ws.path, None)
            .await
            .unwrap();
        assert!(clean.files.is_empty());
        assert!(clean.repo_stamps.contains_key("."));
        assert!(!clean.repo_stamps["."].is_empty());

        // Unstaged modified (.M)
        fs::write(ws.path.join("src/modified.ts"), "v2\n").unwrap();
        // Staged modified (M.)
        fs::write(ws.path.join("src/staged-mod.ts"), "v2\n").unwrap();
        git_sync_cmd(&ws.path, &["add", "src/staged-mod.ts"]);
        // Both staged and unstaged modified (MM)
        fs::write(ws.path.join("src/both-mod.ts"), "v2\n").unwrap();
        git_sync_cmd(&ws.path, &["add", "src/both-mod.ts"]);
        fs::write(ws.path.join("src/both-mod.ts"), "v3\n").unwrap();
        // Staged new file (A.)
        fs::write(ws.path.join("src/added.ts"), "new\n").unwrap();
        git_sync_cmd(&ws.path, &["add", "src/added.ts"]);
        // Staged new file + worktree modified (AM -> added)
        fs::write(ws.path.join("src/added-modified.ts"), "new\n").unwrap();
        git_sync_cmd(&ws.path, &["add", "src/added-modified.ts"]);
        fs::write(ws.path.join("src/added-modified.ts"), "new + edited\n").unwrap();
        // Untracked file (??)
        fs::write(ws.path.join("src/untracked.ts"), "untracked\n").unwrap();
        // git rm --cached (D. + ?? -> untracked)
        git_sync_cmd(&ws.path, &["rm", "--cached", "src/uncached.ts"]);
        // Renamed (R.)
        git_sync_cmd(&ws.path, &["mv", "src/old-name.ts", "src/new-name.ts"]);
        // Deleted (.D)
        fs::remove_file(ws.path.join("src/deleted.ts")).unwrap();

        let res = read_workspace_git_file_statuses(&git_bin, &ws.path, None)
            .await
            .unwrap();
        assert_eq!(res.files.get("src/modified.ts").map(String::as_str), Some("modified"));
        assert_eq!(res.files.get("src/staged-mod.ts").map(String::as_str), Some("modified"));
        assert_eq!(res.files.get("src/both-mod.ts").map(String::as_str), Some("modified"));
        assert_eq!(res.files.get("src/added.ts").map(String::as_str), Some("added"));
        assert_eq!(res.files.get("src/added-modified.ts").map(String::as_str), Some("added"));
        assert_eq!(res.files.get("src/untracked.ts").map(String::as_str), Some("untracked"));
        assert_eq!(res.files.get("src/uncached.ts").map(String::as_str), Some("untracked"));
        assert_eq!(res.files.get("src/new-name.ts").map(String::as_str), Some("renamed"));
        assert_eq!(res.files.get("src/deleted.ts").map(String::as_str), Some("deleted"));
        assert!(!res.files.contains_key("src/old-name.ts"));
        assert!(res.repo_stamps.contains_key("."));
    }

    #[tokio::test]
    async fn read_workspace_git_file_statuses_conflict_has_highest_priority() {
        let git_bin = resolve_git_bin(None);
        let ws = TempDir::new("file-statuses-conflict");
        init_repo(&ws.path);

        fs::write(ws.path.join("conflict.txt"), "base\n").unwrap();
        git_sync_cmd(&ws.path, &["add", "conflict.txt"]);
        git_sync_cmd(&ws.path, &["commit", "-m", "base"]);

        git_sync_cmd(&ws.path, &["checkout", "-b", "feature"]);
        fs::write(ws.path.join("conflict.txt"), "feature\n").unwrap();
        git_sync_cmd(&ws.path, &["commit", "-am", "feature"]);

        git_sync_cmd(&ws.path, &["checkout", "main"]);
        fs::write(ws.path.join("conflict.txt"), "main\n").unwrap();
        git_sync_cmd(&ws.path, &["commit", "-am", "main"]);

        let merge_out = StdCommand::new("git")
            .args(["merge", "feature"])
            .current_dir(&ws.path)
            .output()
            .unwrap();
        assert!(!merge_out.status.success());

        let res = read_workspace_git_file_statuses(&git_bin, &ws.path, None)
            .await
            .unwrap();
        assert_eq!(res.files.get("conflict.txt").map(String::as_str), Some("conflicted"));
    }

    #[tokio::test]
    async fn read_workspace_git_file_statuses_multi_repo_and_nested() {
        let git_bin = resolve_git_bin(None);
        let ws = TempDir::new("file-statuses-multi");

        let repo_a = ws.path.join("repo-a");
        init_repo(&repo_a);
        fs::create_dir_all(repo_a.join("src")).unwrap();
        fs::write(repo_a.join("src/App.ts"), "export const v = 1;\n").unwrap();
        git_sync_cmd(&repo_a, &["add", "."]);
        git_sync_cmd(&repo_a, &["commit", "-m", "init a"]);
        fs::write(repo_a.join("src/App.ts"), "export const v = 2;\n").unwrap();
        fs::write(repo_a.join("src/new.ts"), "export const n = 1;\n").unwrap();

        let repo_b = ws.path.join("repo-b");
        init_repo(&repo_b);
        fs::create_dir_all(repo_b.join("com/example")).unwrap();
        fs::write(repo_b.join("com/example/Foo.java"), "class Foo {}\n").unwrap();
        git_sync_cmd(&repo_b, &["add", "com/example/Foo.java"]);
        fs::write(repo_b.join("com/example/Foo.java"), "class Foo { int x; }\n").unwrap();

        let repo_c = ws.path.join("services/repo-c");
        init_repo(&repo_c);
        fs::write(repo_c.join("orig.txt"), "content for rename detection\nline 2\n").unwrap();
        git_sync_cmd(&repo_c, &["add", "."]);
        git_sync_cmd(&repo_c, &["commit", "-m", "init c"]);
        git_sync_cmd(&repo_c, &["mv", "orig.txt", "moved.txt"]);

        let non_git = ws.path.join("docs");
        fs::create_dir_all(&non_git).unwrap();
        fs::write(non_git.join("notes.md"), "# notes\n").unwrap();

        let res = read_workspace_git_file_statuses(&git_bin, &ws.path, Some(2))
            .await
            .unwrap();

        assert_eq!(res.files.get("repo-a/src/App.ts").map(String::as_str), Some("modified"));
        assert_eq!(res.files.get("repo-a/src/new.ts").map(String::as_str), Some("untracked"));
        assert_eq!(
            res.files.get("repo-b/com/example/Foo.java").map(String::as_str),
            Some("added")
        );
        assert_eq!(
            res.files.get("services/repo-c/moved.txt").map(String::as_str),
            Some("renamed")
        );
        assert!(!res.files.contains_key("docs/notes.md"));

        assert_eq!(res.repo_stamps.len(), 3);
        assert!(res.repo_stamps.contains_key("repo-a"));
        assert!(res.repo_stamps.contains_key("repo-b"));
        assert!(res.repo_stamps.contains_key("services/repo-c"));
    }

    #[tokio::test]
    async fn read_workspace_git_file_statuses_non_git_workspace_returns_empty() {
        let git_bin = resolve_git_bin(None);
        let ws = TempDir::new("file-statuses-non-git");
        fs::create_dir_all(ws.path.join("sub")).unwrap();
        fs::write(ws.path.join("sub/plain.txt"), "hello\n").unwrap();

        let res = read_workspace_git_file_statuses(&git_bin, &ws.path, None)
            .await
            .unwrap();
        assert!(res.files.is_empty());
        assert!(res.repo_stamps.is_empty());
    }
}
