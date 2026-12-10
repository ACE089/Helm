use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tokio::process::Command;
use tokio::task::JoinSet;

use crate::git_ops::{
    contains_nul_prefix, discover_repositories, join_workspace_rel_path, non_empty_error,
    parse_unified_diff, resolve_file_inside_repo, resolve_repo_path, take_snippet, to_posix_path,
    validate_clean_rel_path, GitDiffHunk, GitError, GitOutput, GIT_OP_TIMEOUT, MAX_DIFF_BYTES,
};

const CAPTURE_OP_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_UNTRACKED_CAPTURE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_TREE_DIFF_FILES: usize = 5_000;
const GIT_ADD_BATCH_SIZE: usize = 200;
const FUZZY_HINT_MAX_OFFSET: usize = 50;
const FUZZY_HINT_MIN_SEPARATION: usize = 5;

static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RepoTreeState {
    pub rel_path: String,
    pub head: Option<String>,
    pub tree: Option<String>,
    pub excluded_paths: Vec<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceTreeCapture {
    pub cwd: String,
    pub repos: Vec<RepoTreeState>,
    pub captured_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TreeDiffFile {
    pub path: String,
    pub old_path: Option<String>,
    pub status: String,
    pub additions: Option<u64>,
    pub deletions: Option<u64>,
    pub is_binary: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TreeDiffFiles {
    pub repo_rel_path: String,
    pub base_tree: String,
    pub target_tree: String,
    pub files: Vec<TreeDiffFile>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TreeFileDiff {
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
    pub target_tree: String,
    pub status: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HunkPatchSpec {
    pub find: Vec<String>,
    pub replace: Vec<String>,
    #[serde(default)]
    pub hint_line: Option<u32>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HunkNearby {
    pub start_line: u32,
    pub lines: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HunkApplyResult {
    pub ok: bool,
    pub code: String,
    pub message: String,
    pub applied_at_line: Option<u32>,
    pub nearby: Option<HunkNearby>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TreeRestoreSkipped {
    pub path: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TreeRestoreResult {
    pub ok: bool,
    pub message: String,
    pub repo_rel_path: String,
    pub safety_tree: Option<String>,
    pub restored: Vec<String>,
    pub removed: Vec<String>,
    pub skipped: Vec<TreeRestoreSkipped>,
}

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn create(prefix: &str) -> Result<Self, std::io::Error> {
        let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let now_nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "helm-review-{prefix}-{}-{seq}-{now_nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&path)?;
        Ok(Self { path })
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

async fn run_git_env(
    git_bin: &Path,
    cwd: &Path,
    args: &[&str],
    extra_env: &[(&str, &Path)],
    timeout: Duration,
) -> GitOutput {
    let mut cmd = Command::new(git_bin);
    cmd.args(args)
        .current_dir(cwd)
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
            exit_code: output
                .status
                .code()
                .unwrap_or(if output.status.success() { 0 } else { 1 }),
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

fn validate_tree_oid(raw: &str) -> Result<&str, GitError> {
    let trimmed = raw.trim();
    if trimmed.len() < 7
        || trimmed.len() > 64
        || !trimmed.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(GitError::bad_request(format!("无效的树对象 ID: {raw}")));
    }
    Ok(trimmed)
}

fn clean_posix_rel_path(raw: &str) -> Result<String, GitError> {
    let clean = validate_clean_rel_path(raw, false)?;
    Ok(to_posix_path(&clean.to_string_lossy()))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

async fn resolve_unmerged_in_temp_index(
    git_bin: &Path,
    canon_repo: &Path,
    temp_index: &Path,
) {
    let env = [("GIT_INDEX_FILE", temp_index)];
    let unmerged_res = run_git_env(
        git_bin,
        canon_repo,
        &["ls-files", "--unmerged", "-z"],
        &env,
        CAPTURE_OP_TIMEOUT,
    )
    .await;
    if unmerged_res.exit_code != 0 {
        return;
    }

    let mut seen = HashSet::new();
    let mut paths = Vec::new();
    for entry in unmerged_res.stdout.split(|&b| b == 0) {
        if entry.is_empty() {
            continue;
        }
        let text = String::from_utf8_lossy(entry);
        if let Some((_, path)) = text.split_once('\t') {
            let posix = to_posix_path(path);
            if !posix.is_empty() && seen.insert(posix.clone()) {
                paths.push(posix);
            }
        }
    }

    for path in paths {
        let Ok(abs_path) = resolve_file_inside_repo(canon_repo, &path) else {
            continue;
        };
        if std::fs::symlink_metadata(&abs_path).is_ok() {
            let _ = run_git_env(
                git_bin,
                canon_repo,
                &["--literal-pathspecs", "add", "--", path.as_str()],
                &env,
                CAPTURE_OP_TIMEOUT,
            )
            .await;
        } else {
            let _ = run_git_env(
                git_bin,
                canon_repo,
                &[
                    "--literal-pathspecs",
                    "rm",
                    "--cached",
                    "--ignore-unmatch",
                    "--",
                    path.as_str(),
                ],
                &env,
                CAPTURE_OP_TIMEOUT,
            )
            .await;
        }
    }
}

/// Captures one repository's working tree into a git tree object via a temporary `GIT_INDEX_FILE`.
/// Never modifies the real `.git/index`, `HEAD`, refs, stash, or working files.
async fn capture_repo_tree(git_bin: &Path, repo_abs_path: &Path, rel_path: &str) -> RepoTreeState {
    let canon_repo = match std::fs::canonicalize(repo_abs_path) {
        Ok(p) => p,
        Err(err) => {
            return RepoTreeState {
                rel_path: rel_path.to_string(),
                head: None,
                tree: None,
                excluded_paths: Vec::new(),
                error: Some(format!("无法访问仓库目录: {err}")),
            };
        }
    };

    let (head_res, index_path_res) = tokio::join!(
        run_git_env(
            git_bin,
            &canon_repo,
            &["rev-parse", "--verify", "--quiet", "HEAD"],
            &[],
            GIT_OP_TIMEOUT,
        ),
        run_git_env(
            git_bin,
            &canon_repo,
            &["rev-parse", "--git-path", "index"],
            &[],
            GIT_OP_TIMEOUT,
        ),
    );

    let head = if head_res.exit_code == 0 {
        let oid = head_res.stdout_lossy().trim().to_string();
        (!oid.is_empty()).then_some(oid)
    } else {
        None
    };

    let temp_dir = match TempDirGuard::create("idx") {
        Ok(dir) => dir,
        Err(err) => {
            return RepoTreeState {
                rel_path: rel_path.to_string(),
                head,
                tree: None,
                excluded_paths: Vec::new(),
                error: Some(format!("无法创建临时索引目录: {err}")),
            };
        }
    };
    let temp_index = temp_dir.path.join("index");

    // Seed the temp index from a read-only copy of the real index when available so git reuses
    // its stat cache for unchanged tracked files instead of re-hashing the whole repository.
    if index_path_res.exit_code == 0 {
        let raw_idx = index_path_res.stdout_lossy();
        let trimmed = raw_idx.trim();
        if !trimmed.is_empty() {
            let real_index = {
                let candidate = Path::new(trimmed);
                if candidate.is_absolute() {
                    candidate.to_path_buf()
                } else {
                    canon_repo.join(candidate)
                }
            };
            if real_index.is_file() && std::fs::copy(&real_index, &temp_index).is_err() {
                let _ = std::fs::remove_file(&temp_index);
            }
        }
    }

    let env = [("GIT_INDEX_FILE", temp_index.as_path())];

    let update_res = run_git_env(
        git_bin,
        &canon_repo,
        &["add", "-u"],
        &env,
        CAPTURE_OP_TIMEOUT,
    )
    .await;
    if update_res.exit_code != 0 {
        return RepoTreeState {
            rel_path: rel_path.to_string(),
            head,
            tree: None,
            excluded_paths: Vec::new(),
            error: Some(non_empty_error(&update_res, "更新临时索引失败")),
        };
    }

    let others_res = run_git_env(
        git_bin,
        &canon_repo,
        &["ls-files", "--others", "--exclude-standard", "-z"],
        &env,
        CAPTURE_OP_TIMEOUT,
    )
    .await;
    if others_res.exit_code != 0 {
        return RepoTreeState {
            rel_path: rel_path.to_string(),
            head,
            tree: None,
            excluded_paths: Vec::new(),
            error: Some(non_empty_error(&others_res, "列出未跟踪文件失败")),
        };
    }

    let mut excluded_paths: Vec<String> = Vec::new();
    let mut untracked_to_add: Vec<String> = Vec::new();

    for token in others_res.stdout.split(|&b| b == 0) {
        if token.is_empty() {
            continue;
        }
        let raw = String::from_utf8_lossy(token);
        if raw.ends_with('/') {
            // Embedded git repository or directory marker; do not add as gitlink.
            continue;
        }
        let posix = to_posix_path(&raw);
        let Ok(abs_path) = resolve_file_inside_repo(&canon_repo, &posix) else {
            continue;
        };
        let Ok(meta) = std::fs::symlink_metadata(&abs_path) else {
            continue;
        };
        if meta.file_type().is_file() {
            if meta.len() > MAX_UNTRACKED_CAPTURE_BYTES {
                excluded_paths.push(posix);
            } else {
                untracked_to_add.push(posix);
            }
        } else if meta.file_type().is_symlink() {
            untracked_to_add.push(posix);
        }
    }

    for chunk in untracked_to_add.chunks(GIT_ADD_BATCH_SIZE) {
        let mut args: Vec<&str> = Vec::with_capacity(chunk.len() + 3);
        args.push("--literal-pathspecs");
        args.push("add");
        args.push("--");
        args.extend(chunk.iter().map(String::as_str));

        let add_res = run_git_env(git_bin, &canon_repo, &args, &env, CAPTURE_OP_TIMEOUT).await;
        if add_res.exit_code != 0 {
            // Fallback per-file if one file vanished or became unreadable concurrently.
            for path in chunk {
                let single = run_git_env(
                    git_bin,
                    &canon_repo,
                    &["--literal-pathspecs", "add", "--", path.as_str()],
                    &env,
                    CAPTURE_OP_TIMEOUT,
                )
                .await;
                if single.exit_code != 0 && canon_repo.join(path).exists() {
                    excluded_paths.push(path.clone());
                }
            }
        }
    }

    let mut write_res = run_git_env(
        git_bin,
        &canon_repo,
        &["write-tree"],
        &env,
        CAPTURE_OP_TIMEOUT,
    )
    .await;

    if write_res.exit_code != 0 && write_res.stderr.to_lowercase().contains("unmerged") {
        resolve_unmerged_in_temp_index(git_bin, &canon_repo, &temp_index).await;
        write_res = run_git_env(
            git_bin,
            &canon_repo,
            &["write-tree"],
            &env,
            CAPTURE_OP_TIMEOUT,
        )
        .await;
    }

    excluded_paths.sort();
    excluded_paths.dedup();

    if write_res.exit_code != 0 {
        return RepoTreeState {
            rel_path: rel_path.to_string(),
            head,
            tree: None,
            excluded_paths,
            error: Some(non_empty_error(&write_res, "写入快照树失败")),
        };
    }

    let tree_oid = write_res.stdout_lossy().trim().to_string();
    if tree_oid.is_empty() {
        return RepoTreeState {
            rel_path: rel_path.to_string(),
            head,
            tree: None,
            excluded_paths,
            error: Some("git write-tree 未返回有效的树对象 ID".to_string()),
        };
    }

    RepoTreeState {
        rel_path: rel_path.to_string(),
        head,
        tree: Some(tree_oid),
        excluded_paths,
        error: None,
    }
}

pub async fn capture_workspace_trees(
    git_bin: &Path,
    cwd: &Path,
) -> Result<WorkspaceTreeCapture, GitError> {
    let discovered = discover_repositories(cwd, None)?;
    let mut set = JoinSet::new();
    for repo in discovered {
        let bin = git_bin.to_path_buf();
        set.spawn(async move { capture_repo_tree(&bin, &repo.abs_path, &repo.rel_path).await });
    }

    let mut repos = Vec::new();
    while let Some(res) = set.join_next().await {
        if let Ok(state) = res {
            repos.push(state);
        }
    }
    repos.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));

    Ok(WorkspaceTreeCapture {
        cwd: cwd.to_string_lossy().into_owned(),
        repos,
        captured_at_ms: now_ms(),
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct NameStatusEntry {
    path: String,
    old_path: Option<String>,
    status: &'static str,
}

fn parse_tree_name_status(output: &[u8]) -> Vec<NameStatusEntry> {
    let tokens: Vec<&[u8]> = output.split(|&b| b == 0).collect();
    let mut idx = 0;
    let mut entries = Vec::new();

    while idx < tokens.len() {
        let code_bytes = tokens[idx];
        idx += 1;
        if code_bytes.is_empty() {
            continue;
        }
        let code = String::from_utf8_lossy(code_bytes);
        let first = code.chars().next().unwrap_or('M');
        match first {
            'R' => {
                let Some(old_b) = tokens.get(idx) else { break };
                let Some(new_b) = tokens.get(idx + 1) else { break };
                idx += 2;
                let old_path = to_posix_path(&String::from_utf8_lossy(old_b));
                let new_path = to_posix_path(&String::from_utf8_lossy(new_b));
                if !new_path.is_empty() {
                    entries.push(NameStatusEntry {
                        path: new_path,
                        old_path: (!old_path.is_empty()).then_some(old_path),
                        status: "renamed",
                    });
                }
            }
            'C' => {
                let Some(old_b) = tokens.get(idx) else { break };
                let Some(new_b) = tokens.get(idx + 1) else { break };
                idx += 2;
                let old_path = to_posix_path(&String::from_utf8_lossy(old_b));
                let new_path = to_posix_path(&String::from_utf8_lossy(new_b));
                if !new_path.is_empty() {
                    entries.push(NameStatusEntry {
                        path: new_path,
                        old_path: (!old_path.is_empty()).then_some(old_path),
                        status: "added",
                    });
                }
            }
            'A' | 'D' | 'M' | 'T' => {
                let Some(path_b) = tokens.get(idx) else { break };
                idx += 1;
                let path = to_posix_path(&String::from_utf8_lossy(path_b));
                if !path.is_empty() {
                    let status = match first {
                        'A' => "added",
                        'D' => "deleted",
                        _ => "modified",
                    };
                    entries.push(NameStatusEntry {
                        path,
                        old_path: None,
                        status,
                    });
                }
            }
            _ => {
                if let Some(path_b) = tokens.get(idx) {
                    idx += 1;
                    let path = to_posix_path(&String::from_utf8_lossy(path_b));
                    if !path.is_empty() {
                        entries.push(NameStatusEntry {
                            path,
                            old_path: None,
                            status: "modified",
                        });
                    }
                }
            }
        }
    }

    entries
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TreeNumstatEntry {
    additions: Option<u64>,
    deletions: Option<u64>,
    is_binary: bool,
}

fn parse_tree_numstat(output: &[u8]) -> HashMap<String, TreeNumstatEntry> {
    let mut stats = HashMap::new();
    let tokens: Vec<&[u8]> = output.split(|&b| b == 0).collect();
    let mut idx = 0;

    while idx < tokens.len() {
        let entry_bytes = tokens[idx];
        idx += 1;
        if entry_bytes.is_empty() {
            continue;
        }
        let entry = String::from_utf8_lossy(entry_bytes);
        let parts: Vec<&str> = entry.splitn(3, '\t').collect();
        if parts.len() < 3 {
            continue;
        }

        let is_binary = parts[0] == "-" && parts[1] == "-";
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
        if file_path.is_empty() {
            let old_path = tokens
                .get(idx)
                .map(|b| String::from_utf8_lossy(b).into_owned());
            let new_path = tokens
                .get(idx + 1)
                .map(|b| String::from_utf8_lossy(b).into_owned());
            idx += 2;
            file_path = new_path.or(old_path).unwrap_or_default();
        }

        if !file_path.is_empty() {
            stats.insert(
                to_posix_path(&file_path),
                TreeNumstatEntry {
                    additions,
                    deletions,
                    is_binary,
                },
            );
        }
    }

    stats
}

async fn resolve_target_tree(
    git_bin: &Path,
    repo_abs_path: &Path,
    repo_rel_path: &str,
    target_tree: Option<&str>,
) -> Result<String, GitError> {
    if let Some(raw) = target_tree {
        return Ok(validate_tree_oid(raw)?.to_string());
    }
    let captured = capture_repo_tree(git_bin, repo_abs_path, repo_rel_path).await;
    captured.tree.ok_or_else(|| {
        GitError::io(
            captured
                .error
                .unwrap_or_else(|| "无法捕获当前工作区快照".to_string()),
        )
    })
}

pub async fn diff_tree_files(
    git_bin: &Path,
    cwd: &Path,
    repo_rel_path: &str,
    base_tree: &str,
    target_tree: Option<&str>,
) -> Result<TreeDiffFiles, GitError> {
    let repo_abs_path = resolve_repo_path(cwd, repo_rel_path)?;
    let base_oid = validate_tree_oid(base_tree)?.to_string();
    let target_oid = resolve_target_tree(git_bin, &repo_abs_path, repo_rel_path, target_tree).await?;

    if base_oid == target_oid {
        return Ok(TreeDiffFiles {
            repo_rel_path: repo_rel_path.to_string(),
            base_tree: base_oid,
            target_tree: target_oid,
            files: Vec::new(),
            truncated: false,
        });
    }

    let status_args = [
        "diff-tree",
        "-r",
        "-M",
        "--name-status",
        "-z",
        &base_oid,
        &target_oid,
    ];
    let numstat_args = [
        "diff-tree",
        "-r",
        "-M",
        "--numstat",
        "-z",
        &base_oid,
        &target_oid,
    ];
    let (status_res, numstat_res) = tokio::join!(
        run_git_env(git_bin, &repo_abs_path, &status_args, &[], GIT_OP_TIMEOUT),
        run_git_env(git_bin, &repo_abs_path, &numstat_args, &[], GIT_OP_TIMEOUT),
    );

    if status_res.exit_code != 0 {
        return Err(GitError::io(non_empty_error(
            &status_res,
            "读取快照文件变更列表失败",
        )));
    }
    if numstat_res.exit_code != 0 {
        return Err(GitError::io(non_empty_error(
            &numstat_res,
            "读取快照行数统计失败",
        )));
    }

    let name_entries = parse_tree_name_status(&status_res.stdout);
    let numstats = parse_tree_numstat(&numstat_res.stdout);

    let mut files: Vec<TreeDiffFile> = name_entries
        .into_iter()
        .map(|entry| {
            let stat = numstats.get(&entry.path);
            TreeDiffFile {
                path: entry.path,
                old_path: entry.old_path,
                status: entry.status.to_string(),
                additions: stat.and_then(|s| s.additions),
                deletions: stat.and_then(|s| s.deletions),
                is_binary: stat.map(|s| s.is_binary).unwrap_or(false),
            }
        })
        .collect();

    files.sort_by(|a, b| a.path.cmp(&b.path).then_with(|| a.old_path.cmp(&b.old_path)));

    let truncated = files.len() > MAX_TREE_DIFF_FILES;
    if truncated {
        files.truncate(MAX_TREE_DIFF_FILES);
    }

    Ok(TreeDiffFiles {
        repo_rel_path: repo_rel_path.to_string(),
        base_tree: base_oid,
        target_tree: target_oid,
        files,
        truncated,
    })
}

pub async fn diff_tree_file(
    git_bin: &Path,
    cwd: &Path,
    repo_rel_path: &str,
    base_tree: &str,
    target_tree: Option<&str>,
    file_path: &str,
    old_path: Option<&str>,
) -> Result<TreeFileDiff, GitError> {
    let repo_abs_path = resolve_repo_path(cwd, repo_rel_path)?;
    let base_oid = validate_tree_oid(base_tree)?.to_string();
    let clean_file_path = clean_posix_rel_path(file_path)?;
    let clean_old_path = match old_path.filter(|p| !p.trim().is_empty()) {
        Some(raw) => Some(clean_posix_rel_path(raw)?),
        None => None,
    };
    let target_oid = resolve_target_tree(git_bin, &repo_abs_path, repo_rel_path, target_tree).await?;
    let workspace_rel_path = join_workspace_rel_path(repo_rel_path, &clean_file_path);

    if base_oid == target_oid {
        return Ok(TreeFileDiff {
            repo_rel_path: repo_rel_path.to_string(),
            file_path: clean_file_path,
            workspace_rel_path,
            staged: false,
            hunks: Vec::new(),
            additions: 0,
            deletions: 0,
            first_changed_line: 1,
            is_binary: false,
            is_truncated: false,
            raw_snippet: String::new(),
            target_tree: target_oid,
            status: "modified".to_string(),
        });
    }

    // Determine exact status and pathspecs (handling renames safely without mixing unrelated files).
    let (status, pathspecs): (&'static str, Vec<String>) = match &clean_old_path {
        Some(old) if old != &clean_file_path => {
            let status_res = run_git_env(
                git_bin,
                &repo_abs_path,
                &[
                    "--literal-pathspecs",
                    "diff-tree",
                    "-r",
                    "-M",
                    "--name-status",
                    "-z",
                    &base_oid,
                    &target_oid,
                    "--",
                    old.as_str(),
                    clean_file_path.as_str(),
                ],
                &[],
                GIT_OP_TIMEOUT,
            )
            .await;
            if status_res.exit_code != 0 {
                return Err(GitError::io(non_empty_error(
                    &status_res,
                    "读取文件变更状态失败",
                )));
            }
            let entries = parse_tree_name_status(&status_res.stdout);
            if entries.iter().any(|e| {
                e.status == "renamed"
                    && e.path == clean_file_path
                    && e.old_path.as_deref() == Some(old.as_str())
            }) {
                ("renamed", vec![old.clone(), clean_file_path.clone()])
            } else {
                let single_status = entries
                    .iter()
                    .find(|e| e.path == clean_file_path)
                    .map(|e| e.status)
                    .unwrap_or("modified");
                (single_status, vec![clean_file_path.clone()])
            }
        }
        _ => {
            let status_res = run_git_env(
                git_bin,
                &repo_abs_path,
                &[
                    "--literal-pathspecs",
                    "diff-tree",
                    "-r",
                    "--name-status",
                    "-z",
                    &base_oid,
                    &target_oid,
                    "--",
                    clean_file_path.as_str(),
                ],
                &[],
                GIT_OP_TIMEOUT,
            )
            .await;
            if status_res.exit_code != 0 {
                return Err(GitError::io(non_empty_error(
                    &status_res,
                    "读取文件变更状态失败",
                )));
            }
            let entries = parse_tree_name_status(&status_res.stdout);
            let single_status = entries
                .iter()
                .find(|e| e.path == clean_file_path)
                .map(|e| e.status)
                .unwrap_or("modified");
            (single_status, vec![clean_file_path.clone()])
        }
    };

    let mut diff_args: Vec<&str> = vec![
        "--literal-pathspecs",
        "diff-tree",
        "-p",
        "-M",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--unified=3",
        &base_oid,
        &target_oid,
        "--",
    ];
    diff_args.extend(pathspecs.iter().map(String::as_str));

    let diff_res = run_git_env(git_bin, &repo_abs_path, &diff_args, &[], GIT_OP_TIMEOUT).await;
    if diff_res.exit_code != 0 {
        return Err(GitError::io(non_empty_error(
            &diff_res,
            "读取文件快照差异失败",
        )));
    }

    let raw_bytes = &diff_res.stdout;
    let has_nul = contains_nul_prefix(raw_bytes);
    let is_truncated = raw_bytes.len() > MAX_DIFF_BYTES;
    let bounded_bytes = &raw_bytes[..raw_bytes.len().min(MAX_DIFF_BYTES)];
    let bounded_raw = String::from_utf8_lossy(bounded_bytes).into_owned();
    let parsed = parse_unified_diff(&bounded_raw);
    let is_binary = has_nul || parsed.is_binary;

    Ok(TreeFileDiff {
        repo_rel_path: repo_rel_path.to_string(),
        file_path: clean_file_path,
        workspace_rel_path,
        staged: false,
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
        target_tree: target_oid,
        status: status.to_string(),
    })
}

struct SplitText {
    lines: Vec<String>,
    eol: &'static str,
    has_trailing_newline: bool,
}

fn split_lines_preserving_style(text: &str) -> SplitText {
    if text.is_empty() {
        return SplitText {
            lines: Vec::new(),
            eol: "\n",
            has_trailing_newline: false,
        };
    }

    let crlf_count = text.matches("\r\n").count();
    let lf_count = text.matches('\n').count();
    let eol = if crlf_count > 0 && crlf_count * 2 >= lf_count {
        "\r\n"
    } else {
        "\n"
    };
    let has_trailing_newline = text.ends_with('\n');
    let body = text
        .strip_suffix("\r\n")
        .or_else(|| text.strip_suffix('\n'))
        .unwrap_or(text);

    let lines = body
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line).to_string())
        .collect();

    SplitText {
        lines,
        eol,
        has_trailing_newline,
    }
}

fn join_lines_preserving_style(lines: &[String], eol: &str, has_trailing_newline: bool) -> String {
    if lines.is_empty() {
        return String::new();
    }
    let mut out = lines.join(eol);
    if has_trailing_newline {
        out.push_str(eol);
    }
    out
}

#[derive(Debug, PartialEq, Eq)]
enum HunkMatch {
    Found(usize),
    NotFound,
    Ambiguous(usize),
}

fn locate_hunk_match(lines: &[String], find: &[String], hint_line: Option<u32>) -> HunkMatch {
    if find.is_empty() || find.len() > lines.len() {
        return HunkMatch::NotFound;
    }

    let mut hits: Vec<usize> = Vec::new();
    let max_start = lines.len() - find.len();
    for start in 0..=max_start {
        if lines[start..start + find.len()] == *find {
            hits.push(start);
        }
    }

    match hits.len() {
        0 => HunkMatch::NotFound,
        1 => HunkMatch::Found(hits[0]),
        count => {
            let Some(hint) = hint_line.filter(|&l| l > 0) else {
                return HunkMatch::Ambiguous(count);
            };
            let hint_idx = (hint - 1) as usize;
            if hits.contains(&hint_idx) {
                return HunkMatch::Found(hint_idx);
            }
            hits.sort_by_key(|&pos| pos.abs_diff(hint_idx));
            let best = hits[0];
            let d0 = best.abs_diff(hint_idx);
            let d1 = hits[1].abs_diff(hint_idx);
            if d0 <= FUZZY_HINT_MAX_OFFSET
                && d0 * 2 < d1
                && d1.saturating_sub(d0) >= FUZZY_HINT_MIN_SEPARATION
            {
                HunkMatch::Found(best)
            } else {
                HunkMatch::Ambiguous(count)
            }
        }
    }
}

fn build_nearby(lines: &[String], hint_line: Option<u32>) -> HunkNearby {
    if lines.is_empty() {
        return HunkNearby {
            start_line: 1,
            lines: Vec::new(),
        };
    }
    let anchor = hint_line.unwrap_or(1).max(1) as usize;
    let start_1 = anchor.saturating_sub(3).max(1).min(lines.len());
    let start_idx = start_1 - 1;
    let end_idx = (start_idx + 12).min(lines.len());
    HunkNearby {
        start_line: start_1 as u32,
        lines: lines[start_idx..end_idx].to_vec(),
    }
}

fn write_bytes_atomically(
    target_path: &Path,
    bytes: &[u8],
    preserve_perms: Option<std::fs::Permissions>,
) -> Result<(), std::io::Error> {
    let parent = target_path.parent().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "缺少父目录")
    })?;
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = parent.join(format!(".helm-tmp-{}-{seq}", std::process::id()));

    let write_res = (|| -> Result<(), std::io::Error> {
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&tmp_path)?;
        file.write_all(bytes)?;
        file.flush()?;
        if let Some(perms) = preserve_perms {
            let _ = file.set_permissions(perms);
        }
        drop(file);
        std::fs::rename(&tmp_path, target_path)?;
        Ok(())
    })();

    if write_res.is_err() {
        let _ = std::fs::remove_file(&tmp_path);
    }
    write_res
}

pub async fn apply_hunk(
    cwd: &Path,
    workspace_rel_path: &str,
    patch: HunkPatchSpec,
) -> Result<HunkApplyResult, GitError> {
    if !cwd.is_dir() {
        return Err(GitError::bad_request("工作区目录不存在"));
    }
    let canon_cwd = std::fs::canonicalize(cwd)
        .map_err(|e| GitError::io(format!("无法访问工作区目录: {e}")))?;
    let abs_path = resolve_file_inside_repo(&canon_cwd, workspace_rel_path)?;

    let sym_meta = match std::fs::symlink_metadata(&abs_path) {
        Ok(meta) => meta,
        Err(err) => {
            return Ok(HunkApplyResult {
                ok: false,
                code: "io_error".to_string(),
                message: format!("无法读取目标文件: {err}"),
                applied_at_line: None,
                nearby: None,
            });
        }
    };

    if sym_meta.file_type().is_symlink() {
        return Err(GitError::bad_request(format!(
            "不允许通过符号链接修改文件: {workspace_rel_path}"
        )));
    }
    if !sym_meta.file_type().is_file() {
        return Err(GitError::bad_request(format!(
            "目标路径不是普通文件: {workspace_rel_path}"
        )));
    }

    let canon_target = std::fs::canonicalize(&abs_path)
        .map_err(|e| GitError::io(format!("无法验证文件路径: {e}")))?;
    if !canon_target.starts_with(&canon_cwd) {
        return Err(GitError::bad_request(format!(
            "文件路径超出工作区范围: {workspace_rel_path}"
        )));
    }

    if patch
        .find
        .iter()
        .chain(patch.replace.iter())
        .any(|line| line.contains('\0'))
    {
        return Ok(HunkApplyResult {
            ok: false,
            code: "invalid".to_string(),
            message: "补丁包含非法空字符".to_string(),
            applied_at_line: None,
            nearby: None,
        });
    }
    if patch.find.is_empty() && patch.replace.is_empty() {
        return Ok(HunkApplyResult {
            ok: false,
            code: "invalid".to_string(),
            message: "补丁内容为空".to_string(),
            applied_at_line: None,
            nearby: None,
        });
    }

    let original_perms = sym_meta.permissions();
    let bytes = match tokio::fs::read(&canon_target).await {
        Ok(b) => b,
        Err(err) => {
            return Ok(HunkApplyResult {
                ok: false,
                code: "io_error".to_string(),
                message: format!("读取文件失败: {err}"),
                applied_at_line: None,
                nearby: None,
            });
        }
    };

    if contains_nul_prefix(&bytes) || bytes.contains(&0) {
        return Ok(HunkApplyResult {
            ok: false,
            code: "binary".to_string(),
            message: "二进制文件不支持按块应用补丁".to_string(),
            applied_at_line: None,
            nearby: None,
        });
    }
    let Ok(text) = std::str::from_utf8(&bytes) else {
        return Ok(HunkApplyResult {
            ok: false,
            code: "binary".to_string(),
            message: "非 UTF-8 文件不支持按块应用补丁".to_string(),
            applied_at_line: None,
            nearby: None,
        });
    };

    let mut split = split_lines_preserving_style(text);
    let find_lines: Vec<String> = patch
        .find
        .iter()
        .map(|s| s.strip_suffix('\r').unwrap_or(s).to_string())
        .collect();
    let replace_lines: Vec<String> = patch
        .replace
        .iter()
        .map(|s| s.strip_suffix('\r').unwrap_or(s).to_string())
        .collect();

    if find_lines.is_empty() {
        // Pure insertion is unambiguous only when the file is currently empty and hint is start.
        if split.lines.is_empty() && matches!(patch.hint_line, None | Some(0) | Some(1)) {
            let new_text = join_lines_preserving_style(&replace_lines, "\n", true);
            if let Err(err) =
                write_bytes_atomically(&canon_target, new_text.as_bytes(), Some(original_perms))
            {
                return Ok(HunkApplyResult {
                    ok: false,
                    code: "io_error".to_string(),
                    message: format!("写入文件失败: {err}"),
                    applied_at_line: None,
                    nearby: None,
                });
            }
            return Ok(HunkApplyResult {
                ok: true,
                code: "applied".to_string(),
                message: "已应用补丁".to_string(),
                applied_at_line: Some(1),
                nearby: None,
            });
        }
        return Ok(HunkApplyResult {
            ok: false,
            code: "invalid".to_string(),
            message: "缺少用于定位的原始行内容".to_string(),
            applied_at_line: None,
            nearby: Some(build_nearby(&split.lines, patch.hint_line)),
        });
    }

    match locate_hunk_match(&split.lines, &find_lines, patch.hint_line) {
        HunkMatch::Found(start_idx) => {
            split
                .lines
                .splice(start_idx..start_idx + find_lines.len(), replace_lines);
            let new_text =
                join_lines_preserving_style(&split.lines, split.eol, split.has_trailing_newline);
            if let Err(err) =
                write_bytes_atomically(&canon_target, new_text.as_bytes(), Some(original_perms))
            {
                return Ok(HunkApplyResult {
                    ok: false,
                    code: "io_error".to_string(),
                    message: format!("写入文件失败: {err}"),
                    applied_at_line: None,
                    nearby: None,
                });
            }
            Ok(HunkApplyResult {
                ok: true,
                code: "applied".to_string(),
                message: "已应用补丁".to_string(),
                applied_at_line: Some((start_idx + 1) as u32),
                nearby: None,
            })
        }
        HunkMatch::NotFound => Ok(HunkApplyResult {
            ok: false,
            code: "not_found".to_string(),
            message: "当前文件中找不到要替换的原始内容，文件可能已被后续修改".to_string(),
            applied_at_line: None,
            nearby: Some(build_nearby(&split.lines, patch.hint_line)),
        }),
        HunkMatch::Ambiguous(count) => Ok(HunkApplyResult {
            ok: false,
            code: "ambiguous".to_string(),
            message: format!("当前文件中存在 {count} 处相同片段，无法唯一确定应用位置"),
            applied_at_line: None,
            nearby: Some(build_nearby(&split.lines, patch.hint_line)),
        }),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TreeBlobEntry {
    path: String,
    mode: String,
    oid: String,
}

#[derive(Debug, Default)]
struct RestorePlan {
    to_remove: Vec<String>,
    to_restore: Vec<TreeBlobEntry>,
}

fn parse_raw_diff_tree_for_restore(output: &[u8]) -> RestorePlan {
    let mut plan = RestorePlan::default();
    let tokens: Vec<&[u8]> = output.split(|&b| b == 0).collect();
    let mut idx = 0;

    while idx + 1 < tokens.len() {
        let meta_bytes = tokens[idx];
        let path_bytes = tokens[idx + 1];
        idx += 2;
        if meta_bytes.is_empty() || path_bytes.is_empty() {
            continue;
        }
        let meta = String::from_utf8_lossy(meta_bytes);
        let Some(rest) = meta.strip_prefix(':') else {
            continue;
        };
        let parts: Vec<&str> = rest.split_whitespace().collect();
        if parts.len() < 5 {
            continue;
        }
        let dst_mode = parts[1];
        let dst_oid = parts[3];
        let status = parts[4];
        let path = to_posix_path(&String::from_utf8_lossy(path_bytes));
        if path.is_empty() {
            continue;
        }

        match status.chars().next().unwrap_or('M') {
            'D' => plan.to_remove.push(path),
            'A' | 'M' | 'T' => plan.to_restore.push(TreeBlobEntry {
                path,
                mode: dst_mode.to_string(),
                oid: dst_oid.to_string(),
            }),
            _ => {}
        }
    }

    plan
}

fn parse_ls_tree(output: &[u8]) -> Vec<TreeBlobEntry> {
    let mut entries = Vec::new();
    for record in output.split(|&b| b == 0) {
        if record.is_empty() {
            continue;
        }
        let text = String::from_utf8_lossy(record);
        let Some((header, path)) = text.split_once('\t') else {
            continue;
        };
        let parts: Vec<&str> = header.split_whitespace().collect();
        if parts.len() < 3 {
            continue;
        }
        let mode = parts[0];
        let oid = parts[2];
        let posix = to_posix_path(path);
        if !posix.is_empty() {
            entries.push(TreeBlobEntry {
                path: posix,
                mode: mode.to_string(),
                oid: oid.to_string(),
            });
        }
    }
    entries
}

fn normalize_lexical_join(base: &Path, rel: &Path) -> Option<PathBuf> {
    let mut stack: Vec<Component<'_>> = base.components().collect();
    for comp in rel.components() {
        match comp {
            Component::CurDir => {}
            Component::Normal(seg) => stack.push(Component::Normal(seg)),
            Component::ParentDir => {
                if matches!(stack.last(), Some(Component::Normal(_))) {
                    stack.pop();
                } else {
                    return None;
                }
            }
            Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    let mut out = PathBuf::new();
    for comp in stack {
        out.push(comp.as_os_str());
    }
    Some(out)
}

fn prune_empty_parents(mut dir: Option<&Path>, repo_root: &Path) {
    while let Some(cur) = dir {
        if cur == repo_root || !cur.starts_with(repo_root) {
            break;
        }
        if std::fs::remove_dir(cur).is_err() {
            break;
        }
        dir = cur.parent();
    }
}

#[cfg(unix)]
fn perms_for_git_mode(mode: &str) -> Option<std::fs::Permissions> {
    use std::os::unix::fs::PermissionsExt;
    match mode {
        "100755" => Some(std::fs::Permissions::from_mode(0o755)),
        "100644" => Some(std::fs::Permissions::from_mode(0o644)),
        _ => None,
    }
}

#[cfg(not(unix))]
fn perms_for_git_mode(_mode: &str) -> Option<std::fs::Permissions> {
    None
}

pub async fn restore_tree(
    git_bin: &Path,
    cwd: &Path,
    repo_rel_path: &str,
    target_tree: &str,
    files: Option<Vec<String>>,
    excluded_paths: Option<Vec<String>>,
) -> Result<TreeRestoreResult, GitError> {
    let repo_abs_path = resolve_repo_path(cwd, repo_rel_path)?;
    let target_oid = validate_tree_oid(target_tree)?.to_string();

    let wanted: Option<HashSet<String>> = match files {
        Some(list) => {
            let mut set = HashSet::new();
            for raw in list {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    continue;
                }
                set.insert(clean_posix_rel_path(trimmed)?);
            }
            Some(set)
        }
        None => None,
    };

    // Always capture a safety tree BEFORE touching any working file.
    let safety_capture = capture_repo_tree(git_bin, &repo_abs_path, repo_rel_path).await;
    let safety_tree = safety_capture.tree.clone();

    let verify_res = run_git_env(
        git_bin,
        &repo_abs_path,
        &["cat-file", "-t", &target_oid],
        &[],
        GIT_OP_TIMEOUT,
    )
    .await;
    if verify_res.exit_code != 0 || verify_res.stdout_lossy().trim() != "tree" {
        return Ok(TreeRestoreResult {
            ok: false,
            message: "目标快照树不存在或已失效".to_string(),
            repo_rel_path: repo_rel_path.to_string(),
            safety_tree,
            restored: Vec::new(),
            removed: Vec::new(),
            skipped: Vec::new(),
        });
    }

    let mut excluded: HashSet<String> = safety_capture.excluded_paths.into_iter().collect();
    if let Some(extra) = excluded_paths {
        for raw in extra {
            let normalized = to_posix_path(raw.trim()).trim_start_matches("./").to_string();
            if !normalized.is_empty() {
                excluded.insert(normalized);
            }
        }
    }

    let plan = if let Some(ref current_tree) = safety_tree {
        if current_tree == &target_oid {
            return Ok(TreeRestoreResult {
                ok: true,
                message: "工作区已与目标快照一致".to_string(),
                repo_rel_path: repo_rel_path.to_string(),
                safety_tree,
                restored: Vec::new(),
                removed: Vec::new(),
                skipped: Vec::new(),
            });
        }

        let diff_res = run_git_env(
            git_bin,
            &repo_abs_path,
            &[
                "diff-tree",
                "-r",
                "--no-renames",
                "-z",
                current_tree,
                &target_oid,
            ],
            &[],
            CAPTURE_OP_TIMEOUT,
        )
        .await;
        if diff_res.exit_code != 0 {
            return Err(GitError::io(non_empty_error(
                &diff_res,
                "计算快照恢复清单失败",
            )));
        }
        parse_raw_diff_tree_for_restore(&diff_res.stdout)
    } else {
        // If current tree capture failed, restore target files without blindly deleting files.
        let ls_res = run_git_env(
            git_bin,
            &repo_abs_path,
            &["ls-tree", "-r", "-z", &target_oid],
            &[],
            CAPTURE_OP_TIMEOUT,
        )
        .await;
        if ls_res.exit_code != 0 {
            return Err(GitError::io(non_empty_error(
                &ls_res,
                "读取目标快照文件列表失败",
            )));
        }
        RestorePlan {
            to_remove: Vec::new(),
            to_restore: parse_ls_tree(&ls_res.stdout),
        }
    };

    let mut restored: Vec<String> = Vec::new();
    let mut removed: Vec<String> = Vec::new();
    let mut skipped: Vec<TreeRestoreSkipped> = Vec::new();

    // Process removals FIRST so file <-> directory transitions resolve cleanly.
    for path in plan.to_remove {
        if let Some(ref filter) = wanted {
            if !filter.contains(&path) {
                continue;
            }
        }
        if excluded.contains(&path) {
            if wanted.is_some() {
                skipped.push(TreeRestoreSkipped {
                    path,
                    reason: "快照捕获时因体积过大已跳过，保留本地文件".to_string(),
                });
            }
            continue;
        }
        let abs_path = match resolve_file_inside_repo(&repo_abs_path, &path) {
            Ok(p) => p,
            Err(err) => {
                skipped.push(TreeRestoreSkipped {
                    path,
                    reason: err.message,
                });
                continue;
            }
        };

        let meta = match std::fs::symlink_metadata(&abs_path) {
            Ok(m) => m,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(err) => {
                skipped.push(TreeRestoreSkipped {
                    path,
                    reason: format!("无法访问文件: {err}"),
                });
                continue;
            }
        };

        if meta.file_type().is_dir() {
            skipped.push(TreeRestoreSkipped {
                path,
                reason: "目标路径是目录，未自动删除".to_string(),
            });
            continue;
        }

        match std::fs::remove_file(&abs_path) {
            Ok(()) => {
                prune_empty_parents(abs_path.parent(), &repo_abs_path);
                removed.push(path);
            }
            Err(err) => {
                skipped.push(TreeRestoreSkipped {
                    path,
                    reason: format!("删除文件失败: {err}"),
                });
            }
        }
    }

    // Process restores SECOND.
    for entry in plan.to_restore {
        if let Some(ref filter) = wanted {
            if !filter.contains(&entry.path) {
                continue;
            }
        }
        if entry.mode == "160000" {
            skipped.push(TreeRestoreSkipped {
                path: entry.path,
                reason: "子模块条目不支持自动还原".to_string(),
            });
            continue;
        }

        let abs_path = match resolve_file_inside_repo(&repo_abs_path, &entry.path) {
            Ok(p) => p,
            Err(err) => {
                skipped.push(TreeRestoreSkipped {
                    path: entry.path,
                    reason: err.message,
                });
                continue;
            }
        };

        if let Ok(meta) = std::fs::symlink_metadata(&abs_path) {
            if meta.file_type().is_dir() && std::fs::remove_dir(&abs_path).is_err() {
                skipped.push(TreeRestoreSkipped {
                    path: entry.path,
                    reason: "目标路径当前是非空目录".to_string(),
                });
                continue;
            }
        }

        let blob_res = run_git_env(
            git_bin,
            &repo_abs_path,
            &["cat-file", "blob", &entry.oid],
            &[],
            CAPTURE_OP_TIMEOUT,
        )
        .await;
        if blob_res.exit_code != 0 {
            skipped.push(TreeRestoreSkipped {
                path: entry.path,
                reason: non_empty_error(&blob_res, "读取快照文件内容失败"),
            });
            continue;
        }

        let Some(parent) = abs_path.parent() else {
            skipped.push(TreeRestoreSkipped {
                path: entry.path,
                reason: "缺少父目录".to_string(),
            });
            continue;
        };

        if let Err(err) = std::fs::create_dir_all(parent) {
            skipped.push(TreeRestoreSkipped {
                path: entry.path,
                reason: format!("创建目录失败: {err}"),
            });
            continue;
        }
        let Ok(canon_parent) = std::fs::canonicalize(parent) else {
            skipped.push(TreeRestoreSkipped {
                path: entry.path,
                reason: "无法验证目标父目录".to_string(),
            });
            continue;
        };
        if !canon_parent.starts_with(&repo_abs_path) {
            skipped.push(TreeRestoreSkipped {
                path: entry.path,
                reason: "目标路径超出仓库范围".to_string(),
            });
            continue;
        }

        if entry.mode == "120000" {
            let Ok(link_target) = std::str::from_utf8(&blob_res.stdout) else {
                skipped.push(TreeRestoreSkipped {
                    path: entry.path,
                    reason: "符号链接目标编码无效".to_string(),
                });
                continue;
            };
            let target_rel = Path::new(link_target);
            let safe_target = !target_rel.is_absolute()
                && normalize_lexical_join(&canon_parent, target_rel)
                    .is_some_and(|resolved| resolved.starts_with(&repo_abs_path));
            if !safe_target {
                skipped.push(TreeRestoreSkipped {
                    path: entry.path,
                    reason: "符号链接指向仓库外部，已跳过还原".to_string(),
                });
                continue;
            }
            if std::fs::symlink_metadata(&abs_path).is_ok() {
                let _ = std::fs::remove_file(&abs_path);
            }
            #[cfg(unix)]
            {
                if let Err(err) = std::os::unix::fs::symlink(target_rel, &abs_path) {
                    skipped.push(TreeRestoreSkipped {
                        path: entry.path,
                        reason: format!("恢复符号链接失败: {err}"),
                    });
                    continue;
                }
            }
            #[cfg(not(unix))]
            {
                skipped.push(TreeRestoreSkipped {
                    path: entry.path,
                    reason: "当前平台不支持恢复符号链接".to_string(),
                });
                continue;
            }
            restored.push(entry.path);
            continue;
        }

        // Remove an existing symlink at the target path so we never follow it on write.
        if let Ok(meta) = std::fs::symlink_metadata(&abs_path) {
            if meta.file_type().is_symlink() {
                if let Err(err) = std::fs::remove_file(&abs_path) {
                    skipped.push(TreeRestoreSkipped {
                        path: entry.path,
                        reason: format!("移除旧符号链接失败: {err}"),
                    });
                    continue;
                }
            }
        }

        let perms = perms_for_git_mode(&entry.mode);
        match write_bytes_atomically(&abs_path, &blob_res.stdout, perms) {
            Ok(()) => restored.push(entry.path),
            Err(err) => {
                skipped.push(TreeRestoreSkipped {
                    path: entry.path,
                    reason: format!("写入文件失败: {err}"),
                });
            }
        }
    }

    restored.sort();
    removed.sort();
    skipped.sort_by(|a, b| a.path.cmp(&b.path));

    let ok = skipped.is_empty() || !restored.is_empty() || !removed.is_empty();
    let message = if skipped.is_empty() {
        format!("已恢复 {} 个文件，移除 {} 个", restored.len(), removed.len())
    } else {
        format!(
            "已恢复 {} 个文件，移除 {} 个，跳过 {} 个",
            restored.len(),
            removed.len(),
            skipped.len()
        )
    };

    Ok(TreeRestoreResult {
        ok,
        message,
        repo_rel_path: repo_rel_path.to_string(),
        safety_tree,
        restored,
        removed,
        skipped,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git_ops::tests::{git_sync_cmd, init_repo, TempDir};
    use crate::git_ops::{read_workspace_git_snapshot, resolve_git_bin};
    use std::fs;

    #[test]
    fn serde_contracts_match_typescript_camel_case_exactly() {
        let capture = WorkspaceTreeCapture {
            cwd: "/ws".into(),
            repos: vec![RepoTreeState {
                rel_path: ".".into(),
                head: Some("abc1234".into()),
                tree: Some("def5678".into()),
                excluded_paths: vec!["big.bin".into()],
                error: None,
            }],
            captured_at_ms: 123,
        };
        let cap_json = serde_json::to_value(&capture).unwrap();
        assert_eq!(cap_json["capturedAtMs"], 123);
        assert_eq!(cap_json["repos"][0]["relPath"], ".");
        assert_eq!(cap_json["repos"][0]["excludedPaths"][0], "big.bin");

        let diff_files = TreeDiffFiles {
            repo_rel_path: ".".into(),
            base_tree: "aaaaaaa".into(),
            target_tree: "bbbbbbb".into(),
            files: vec![TreeDiffFile {
                path: "b.rs".into(),
                old_path: Some("a.rs".into()),
                status: "renamed".into(),
                additions: Some(2),
                deletions: Some(1),
                is_binary: false,
            }],
            truncated: false,
        };
        let df_json = serde_json::to_value(&diff_files).unwrap();
        assert_eq!(df_json["repoRelPath"], ".");
        assert_eq!(df_json["baseTree"], "aaaaaaa");
        assert_eq!(df_json["targetTree"], "bbbbbbb");
        assert_eq!(df_json["files"][0]["oldPath"], "a.rs");
        assert_eq!(df_json["files"][0]["isBinary"], false);

        let file_diff = TreeFileDiff {
            repo_rel_path: ".".into(),
            file_path: "a.rs".into(),
            workspace_rel_path: "a.rs".into(),
            staged: false,
            hunks: vec![],
            additions: 1,
            deletions: 0,
            first_changed_line: 1,
            is_binary: false,
            is_truncated: false,
            raw_snippet: String::new(),
            target_tree: "bbbbbbb".into(),
            status: "modified".into(),
        };
        let fd_json = serde_json::to_value(&file_diff).unwrap();
        assert_eq!(fd_json["repoRelPath"], ".");
        assert_eq!(fd_json["filePath"], "a.rs");
        assert_eq!(fd_json["workspaceRelPath"], "a.rs");
        assert_eq!(fd_json["firstChangedLine"], 1);
        assert_eq!(fd_json["isBinary"], false);
        assert_eq!(fd_json["isTruncated"], false);
        assert_eq!(fd_json["rawSnippet"], "");
        assert_eq!(fd_json["targetTree"], "bbbbbbb");
        assert_eq!(fd_json["status"], "modified");

        // HunkPatchSpec accepts omitted hintLine as None and present hintLine as Some.
        let omitted: HunkPatchSpec =
            serde_json::from_str(r#"{"find":["a"],"replace":["b"]}"#).unwrap();
        assert_eq!(omitted.hint_line, None);
        let present: HunkPatchSpec =
            serde_json::from_str(r#"{"find":["a"],"replace":["b"],"hintLine":7}"#).unwrap();
        assert_eq!(present.hint_line, Some(7));

        let apply_res = HunkApplyResult {
            ok: false,
            code: "not_found".into(),
            message: "missing".into(),
            applied_at_line: None,
            nearby: Some(HunkNearby {
                start_line: 3,
                lines: vec!["x".into()],
            }),
        };
        let ar_json = serde_json::to_value(&apply_res).unwrap();
        assert_eq!(ar_json["appliedAtLine"], serde_json::Value::Null);
        assert_eq!(ar_json["nearby"]["startLine"], 3);

        let restore_res = TreeRestoreResult {
            ok: true,
            message: "ok".into(),
            repo_rel_path: "app".into(),
            safety_tree: Some("ccccccc".into()),
            restored: vec!["a.rs".into()],
            removed: vec!["b.rs".into()],
            skipped: vec![TreeRestoreSkipped {
                path: "c.rs".into(),
                reason: "skip".into(),
            }],
        };
        let rr_json = serde_json::to_value(&restore_res).unwrap();
        assert_eq!(rr_json["repoRelPath"], "app");
        assert_eq!(rr_json["safetyTree"], "ccccccc");
        assert_eq!(rr_json["skipped"][0]["reason"], "skip");
    }

    #[tokio::test]
    async fn capture_leaves_real_index_head_and_status_untouched_and_skips_oversized() {
        let ws = TempDir::new("review-capture");
        let repo = ws.path.join("app");
        init_repo(&repo);

        fs::write(repo.join(".gitignore"), "ignored.log\n").unwrap();
        fs::write(repo.join("tracked.txt"), "v1\n").unwrap();
        fs::write(repo.join("staged_and_dirty.txt"), "base\n").unwrap();
        git_sync_cmd(&repo, &["add", "-A"]);
        git_sync_cmd(&repo, &["commit", "-m", "initial"]);

        // Stage one change, leave another unstaged, add untracked small/ignored/oversized files.
        fs::write(repo.join("staged_and_dirty.txt"), "staged\n").unwrap();
        git_sync_cmd(&repo, &["add", "staged_and_dirty.txt"]);
        fs::write(repo.join("staged_and_dirty.txt"), "working-tree\n").unwrap();
        fs::write(repo.join("tracked.txt"), "v2-unstaged\n").unwrap();
        fs::write(repo.join("untracked.txt"), "hello\n").unwrap();
        fs::write(repo.join("ignored.log"), "secret\n").unwrap();
        let oversized_len = (MAX_UNTRACKED_CAPTURE_BYTES as usize) + 64;
        fs::write(repo.join("huge.bin"), vec![b'X'; oversized_len]).unwrap();

        let index_before = fs::read(repo.join(".git/index")).unwrap();
        let status_before = git_sync_cmd(&repo, &["status", "--porcelain=v2", "-uall"]);
        let head_before = git_sync_cmd(&repo, &["rev-parse", "HEAD"]);

        let git_bin = resolve_git_bin(None);
        let cap1 = capture_workspace_trees(&git_bin, &ws.path).await.unwrap();
        assert_eq!(cap1.repos.len(), 1);
        let state = &cap1.repos[0];
        assert_eq!(state.rel_path, "app");
        assert_eq!(state.error, None);
        assert_eq!(state.head.as_deref(), Some(head_before.trim()));
        assert!(state.tree.is_some());
        assert_eq!(state.excluded_paths, vec!["huge.bin".to_string()]);

        // Real index, status, and HEAD must be byte-for-byte untouched!
        let index_after = fs::read(repo.join(".git/index")).unwrap();
        let status_after = git_sync_cmd(&repo, &["status", "--porcelain=v2", "-uall"]);
        let head_after = git_sync_cmd(&repo, &["rev-parse", "HEAD"]);
        assert_eq!(index_before, index_after);
        assert_eq!(status_before, status_after);
        assert_eq!(head_before, head_after);

        // Captured tree contains working-tree bytes of staged_and_dirty.txt and untracked.txt,
        // excludes ignored.log and huge.bin.
        let tree_oid = state.tree.as_deref().unwrap();
        let listed = git_sync_cmd(&repo, &["ls-tree", "-r", "--name-only", tree_oid]);
        let tree_files: Vec<&str> = listed.lines().collect();
        assert!(tree_files.contains(&"tracked.txt"));
        assert!(tree_files.contains(&"staged_and_dirty.txt"));
        assert!(tree_files.contains(&"untracked.txt"));
        assert!(!tree_files.contains(&"ignored.log"));
        assert!(!tree_files.contains(&"huge.bin"));

        let captured_staged =
            git_sync_cmd(&repo, &["show", &format!("{tree_oid}:staged_and_dirty.txt")]);
        assert_eq!(captured_staged, "working-tree\n");

        // Second capture without changes produces the identical content-addressed tree id.
        let cap2 = capture_workspace_trees(&git_bin, &ws.path).await.unwrap();
        assert_eq!(cap2.repos[0].tree, cap1.repos[0].tree);
    }

    #[tokio::test]
    async fn capture_handles_unborn_repo_without_creating_real_index() {
        let ws = TempDir::new("review-unborn");
        init_repo(&ws.path);
        fs::write(ws.path.join("hello.txt"), "world\n").unwrap();
        assert!(!ws.path.join(".git/index").exists());

        let git_bin = resolve_git_bin(None);
        let cap = capture_workspace_trees(&git_bin, &ws.path).await.unwrap();
        assert_eq!(cap.repos.len(), 1);
        assert_eq!(cap.repos[0].rel_path, ".");
        assert_eq!(cap.repos[0].head, None);
        assert!(cap.repos[0].tree.is_some());
        assert_eq!(cap.repos[0].error, None);
        // Real .git/index must still not exist!
        assert!(!ws.path.join(".git/index").exists());
    }

    #[tokio::test]
    async fn tree_diff_files_and_file_hunks_handle_modify_add_delete_rename_binary_and_brackets() {
        let ws = TempDir::new("review-diff");
        init_repo(&ws.path);
        fs::write(ws.path.join("keep.txt"), "line1\nline2\nline3\n").unwrap();
        fs::write(ws.path.join("delete_me.txt"), "bye1\nbye2\n").unwrap();
        fs::write(
            ws.path.join("old_name.rs"),
            "fn alpha() {\n    println!(\"a\");\n}\nfn beta() {\n    println!(\"b\");\n}\n",
        )
        .unwrap();
        git_sync_cmd(&ws.path, &["add", "-A"]);
        git_sync_cmd(&ws.path, &["commit", "-m", "base"]);

        let git_bin = resolve_git_bin(None);
        let base_cap = capture_workspace_trees(&git_bin, &ws.path).await.unwrap();
        let base_tree = base_cap.repos[0].tree.clone().unwrap();

        // Make changes across all categories, including a Next.js-style `[id]` literal path.
        fs::write(ws.path.join("keep.txt"), "line1\nline2-edited\nline3\nline4\n").unwrap();
        fs::remove_file(ws.path.join("delete_me.txt")).unwrap();
        fs::remove_file(ws.path.join("old_name.rs")).unwrap();
        fs::write(
            ws.path.join("new_name.rs"),
            "fn alpha() {\n    println!(\"a\");\n}\nfn beta() {\n    println!(\"b-updated\");\n}\n",
        )
        .unwrap();
        fs::create_dir_all(ws.path.join("routes")).unwrap();
        fs::write(ws.path.join("routes/[id].tsx"), "export default 1;\n").unwrap();
        fs::write(ws.path.join("img.bin"), [0u8, 1, 2, 3, 255]).unwrap();

        // target_tree = None captures live working tree automatically.
        let diff_files = diff_tree_files(&git_bin, &ws.path, ".", &base_tree, None)
            .await
            .unwrap();
        assert!(!diff_files.truncated);
        assert_ne!(diff_files.target_tree, base_tree);

        let by_path: HashMap<&str, &TreeDiffFile> = diff_files
            .files
            .iter()
            .map(|f| (f.path.as_str(), f))
            .collect();

        assert_eq!(by_path["keep.txt"].status, "modified");
        assert_eq!(by_path["keep.txt"].additions, Some(2));
        assert_eq!(by_path["keep.txt"].deletions, Some(1));
        assert!(!by_path["keep.txt"].is_binary);

        assert_eq!(by_path["delete_me.txt"].status, "deleted");
        assert_eq!(by_path["delete_me.txt"].additions, Some(0));
        assert_eq!(by_path["delete_me.txt"].deletions, Some(2));

        assert_eq!(by_path["new_name.rs"].status, "renamed");
        assert_eq!(by_path["new_name.rs"].old_path.as_deref(), Some("old_name.rs"));

        assert_eq!(by_path["routes/[id].tsx"].status, "added");
        assert_eq!(by_path["routes/[id].tsx"].additions, Some(1));

        assert_eq!(by_path["img.bin"].status, "added");
        assert!(by_path["img.bin"].is_binary);
        assert_eq!(by_path["img.bin"].additions, None);
        assert_eq!(by_path["img.bin"].deletions, None);

        let target_tree = &diff_files.target_tree;

        // Modified file hunks
        let mod_diff = diff_tree_file(
            &git_bin,
            &ws.path,
            ".",
            &base_tree,
            Some(target_tree),
            "keep.txt",
            None,
        )
        .await
        .unwrap();
        assert_eq!(mod_diff.status, "modified");
        assert_eq!(mod_diff.additions, 2);
        assert_eq!(mod_diff.deletions, 1);
        assert_eq!(mod_diff.hunks.len(), 1);
        assert!(!mod_diff.staged);

        // Deleted file hunks: all deletions
        let del_diff = diff_tree_file(
            &git_bin,
            &ws.path,
            ".",
            &base_tree,
            Some(target_tree),
            "delete_me.txt",
            None,
        )
        .await
        .unwrap();
        assert_eq!(del_diff.status, "deleted");
        assert_eq!(del_diff.additions, 0);
        assert_eq!(del_diff.deletions, 2);
        assert_eq!(del_diff.first_changed_line, 1);

        // Renamed file hunks with old_path
        let ren_diff = diff_tree_file(
            &git_bin,
            &ws.path,
            ".",
            &base_tree,
            Some(target_tree),
            "new_name.rs",
            Some("old_name.rs"),
        )
        .await
        .unwrap();
        assert_eq!(ren_diff.status, "renamed");
        assert_eq!(ren_diff.additions, 1);
        assert_eq!(ren_diff.deletions, 1);

        // Bracket literal filename
        let bracket_diff = diff_tree_file(
            &git_bin,
            &ws.path,
            ".",
            &base_tree,
            Some(target_tree),
            "routes/[id].tsx",
            None,
        )
        .await
        .unwrap();
        assert_eq!(bracket_diff.status, "added");
        assert_eq!(bracket_diff.additions, 1);

        // Binary file diff
        let bin_diff = diff_tree_file(
            &git_bin,
            &ws.path,
            ".",
            &base_tree,
            Some(target_tree),
            "img.bin",
            None,
        )
        .await
        .unwrap();
        assert!(bin_diff.is_binary);
        assert!(bin_diff.hunks.is_empty());

        // Same tree short-circuit
        let same = diff_tree_files(&git_bin, &ws.path, ".", &base_tree, Some(&base_tree))
            .await
            .unwrap();
        assert!(same.files.is_empty());
    }

    #[tokio::test]
    async fn apply_hunk_supports_exact_shifted_undo_conflicts_crlf_empty_and_containment() {
        let ws = TempDir::new("review-hunk");
        let outside = TempDir::new("review-hunk-outside");
        fs::write(outside.path.join("secret.txt"), "do not touch\n").unwrap();

        let file = ws.path.join("demo.ts");
        fs::write(
            &file,
            "line 1\nline 2\nconst x = 10;\nconst y = 20;\nline 5\n",
        )
        .unwrap();

        // 1. Exact apply
        let r1 = apply_hunk(
            &ws.path,
            "demo.ts",
            HunkPatchSpec {
                find: vec!["const x = 10;".into(), "const y = 20;".into()],
                replace: vec!["const x = 1;".into()],
                hint_line: Some(3),
            },
        )
        .await
        .unwrap();
        assert!(r1.ok);
        assert_eq!(r1.code, "applied");
        assert_eq!(r1.applied_at_line, Some(3));
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            "line 1\nline 2\nconst x = 1;\nline 5\n"
        );

        // 2. Undo (swap find/replace)
        let undo = apply_hunk(
            &ws.path,
            "demo.ts",
            HunkPatchSpec {
                find: vec!["const x = 1;".into()],
                replace: vec!["const x = 10;".into(), "const y = 20;".into()],
                hint_line: r1.applied_at_line,
            },
        )
        .await
        .unwrap();
        assert!(undo.ok);
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            "line 1\nline 2\nconst x = 10;\nconst y = 20;\nline 5\n"
        );

        // 3. Shifted lines: insert 4 lines above, keep old hint_line=3 -> still applies at line 7
        fs::write(
            &file,
            "a\nb\nc\nd\nline 1\nline 2\nconst x = 10;\nconst y = 20;\nline 5\n",
        )
        .unwrap();
        let shifted = apply_hunk(
            &ws.path,
            "demo.ts",
            HunkPatchSpec {
                find: vec!["const x = 10;".into(), "const y = 20;".into()],
                replace: vec!["const x = 99;".into()],
                hint_line: Some(3),
            },
        )
        .await
        .unwrap();
        assert!(shifted.ok);
        assert_eq!(shifted.applied_at_line, Some(7));

        // 4. Conflict detection (`not_found`) with nearby preview
        let conflict = apply_hunk(
            &ws.path,
            "demo.ts",
            HunkPatchSpec {
                find: vec!["const x = 10;".into()],
                replace: vec!["const x = 0;".into()],
                hint_line: Some(7),
            },
        )
        .await
        .unwrap();
        assert!(!conflict.ok);
        assert_eq!(conflict.code, "not_found");
        assert!(conflict.nearby.is_some());

        // 5. Ambiguity handling: two identical blocks
        let dup_file = ws.path.join("dup.ts");
        let mut dup_lines = vec!["block();".to_string()];
        for i in 0..30 {
            dup_lines.push(format!("mid_{i}();"));
        }
        dup_lines.push("block();".to_string());
        fs::write(&dup_file, format!("{}\n", dup_lines.join("\n"))).unwrap();

        // Without hint -> ambiguous
        let ambig = apply_hunk(
            &ws.path,
            "dup.ts",
            HunkPatchSpec {
                find: vec!["block();".into()],
                replace: vec!["replaced();".into()],
                hint_line: None,
            },
        )
        .await
        .unwrap();
        assert!(!ambig.ok);
        assert_eq!(ambig.code, "ambiguous");

        // With nearby shifted hint (line 3 -> 2 lines from hit@1, 29 lines from hit@32) -> applies at 1
        let disambig = apply_hunk(
            &ws.path,
            "dup.ts",
            HunkPatchSpec {
                find: vec!["block();".into()],
                replace: vec!["replaced();".into()],
                hint_line: Some(3),
            },
        )
        .await
        .unwrap();
        assert!(disambig.ok);
        assert_eq!(disambig.applied_at_line, Some(1));

        // 6. CRLF preservation
        let crlf_file = ws.path.join("win.txt");
        fs::write(&crlf_file, "one\r\ntwo\r\nthree\r\n").unwrap();
        let crlf_res = apply_hunk(
            &ws.path,
            "win.txt",
            HunkPatchSpec {
                find: vec!["two".into()],
                replace: vec!["TWO".into()],
                hint_line: Some(2),
            },
        )
        .await
        .unwrap();
        assert!(crlf_res.ok);
        assert_eq!(
            fs::read(&crlf_file).unwrap(),
            b"one\r\nTWO\r\nthree\r\n"
        );

        // 7. Empty-file delete and undo round-trip
        let whole_file = ws.path.join("whole.txt");
        fs::write(&whole_file, "a\nb\n").unwrap();
        let cleared = apply_hunk(
            &ws.path,
            "whole.txt",
            HunkPatchSpec {
                find: vec!["a".into(), "b".into()],
                replace: vec![],
                hint_line: Some(1),
            },
        )
        .await
        .unwrap();
        assert!(cleared.ok);
        assert_eq!(fs::read_to_string(&whole_file).unwrap(), "");
        let restored = apply_hunk(
            &ws.path,
            "whole.txt",
            HunkPatchSpec {
                find: vec![],
                replace: vec!["a".into(), "b".into()],
                hint_line: Some(1),
            },
        )
        .await
        .unwrap();
        assert!(restored.ok);
        assert_eq!(fs::read_to_string(&whole_file).unwrap(), "a\nb\n");

        // 8. Binary rejection
        fs::write(ws.path.join("bin.dat"), [0u8, 1, 2, 3]).unwrap();
        let bin_res = apply_hunk(
            &ws.path,
            "bin.dat",
            HunkPatchSpec {
                find: vec!["x".into()],
                replace: vec!["y".into()],
                hint_line: Some(1),
            },
        )
        .await
        .unwrap();
        assert!(!bin_res.ok);
        assert_eq!(bin_res.code, "binary");

        // 9. Traversal & symlink rejection
        assert!(apply_hunk(
            &ws.path,
            "../review-hunk-outside/secret.txt",
            HunkPatchSpec {
                find: vec!["do not touch".into()],
                replace: vec!["pwned".into()],
                hint_line: Some(1),
            },
        )
        .await
        .is_err());

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(
                outside.path.join("secret.txt"),
                ws.path.join("escape_link.txt"),
            )
            .unwrap();
            assert!(apply_hunk(
                &ws.path,
                "escape_link.txt",
                HunkPatchSpec {
                    find: vec!["do not touch".into()],
                    replace: vec!["pwned".into()],
                    hint_line: Some(1),
                },
            )
            .await
            .is_err());
            assert_eq!(
                fs::read_to_string(outside.path.join("secret.txt")).unwrap(),
                "do not touch\n"
            );
        }
    }

    #[tokio::test]
    async fn restore_tree_restores_partial_and_full_preserves_excluded_and_leaves_index_intact() {
        let ws = TempDir::new("review-restore");
        let repo = ws.path.join("svc");
        init_repo(&repo);

        fs::write(repo.join("a.txt"), "a-v1\n").unwrap();
        fs::write(repo.join("b.txt"), "b-v1\n").unwrap();
        fs::write(repo.join("run.sh"), "#!/bin/sh\necho v1\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(repo.join("run.sh"), fs::Permissions::from_mode(0o755)).unwrap();
        }
        git_sync_cmd(&repo, &["add", "-A"]);
        git_sync_cmd(&repo, &["commit", "-m", "initial"]);

        // Create a staged change in real index + an oversized excluded untracked file.
        fs::write(repo.join("a.txt"), "a-staged\n").unwrap();
        git_sync_cmd(&repo, &["add", "a.txt"]);
        let oversized_len = (MAX_UNTRACKED_CAPTURE_BYTES as usize) + 32;
        fs::write(repo.join("huge.bin"), vec![b'Z'; oversized_len]).unwrap();

        let git_bin = resolve_git_bin(None);
        let base_cap = capture_workspace_trees(&git_bin, &ws.path).await.unwrap();
        let base_tree = base_cap.repos[0].tree.clone().unwrap();
        let base_excluded = base_cap.repos[0].excluded_paths.clone();
        assert_eq!(base_excluded, vec!["huge.bin".to_string()]);

        let index_before = fs::read(repo.join(".git/index")).unwrap();
        let head_before = git_sync_cmd(&repo, &["rev-parse", "HEAD"]);

        // Simulate subsequent AI edits: edit a.txt, delete b.txt, modify run.sh, add nested file,
        // and shrink huge.bin so it would otherwise appear in current_tree as an extra file!
        fs::write(repo.join("a.txt"), "a-ai-edit\n").unwrap();
        fs::remove_file(repo.join("b.txt")).unwrap();
        fs::write(repo.join("run.sh"), "#!/bin/sh\necho ai\n").unwrap();
        fs::create_dir_all(repo.join("nested/dir")).unwrap();
        fs::write(repo.join("nested/dir/new.txt"), "created by ai\n").unwrap();
        fs::write(repo.join("huge.bin"), b"shrunk-but-still-excluded").unwrap();

        // 1. Partial restore of only `a.txt`
        let partial = restore_tree(
            &git_bin,
            &ws.path,
            "svc",
            &base_tree,
            Some(vec!["a.txt".into()]),
            Some(base_excluded.clone()),
        )
        .await
        .unwrap();
        assert!(partial.ok);
        assert_eq!(partial.restored, vec!["a.txt".to_string()]);
        assert!(partial.removed.is_empty());
        assert!(partial.safety_tree.is_some());
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "a-staged\n");
        assert!(!repo.join("b.txt").exists());
        assert!(repo.join("nested/dir/new.txt").exists());

        // 2. Full restore back to base_tree (must preserve huge.bin in excluded_paths!)
        let full = restore_tree(
            &git_bin,
            &ws.path,
            "svc",
            &base_tree,
            None,
            Some(base_excluded.clone()),
        )
        .await
        .unwrap();
        assert!(full.ok, "{}", full.message);
        assert_eq!(
            full.restored,
            vec!["b.txt".to_string(), "run.sh".to_string()]
        );
        assert_eq!(full.removed, vec!["nested/dir/new.txt".to_string()]);
        assert!(full.skipped.is_empty());

        assert_eq!(fs::read_to_string(repo.join("b.txt")).unwrap(), "b-v1\n");
        assert_eq!(
            fs::read_to_string(repo.join("run.sh")).unwrap(),
            "#!/bin/sh\necho v1\n"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(repo.join("run.sh")).unwrap().permissions().mode();
            assert_ne!(mode & 0o111, 0, "executable bit should be restored");
        }
        assert!(!repo.join("nested/dir/new.txt").exists());
        assert!(!repo.join("nested").exists(), "empty parent dirs should be pruned");
        // Excluded file MUST be preserved!
        assert_eq!(
            fs::read(repo.join("huge.bin")).unwrap(),
            b"shrunk-but-still-excluded"
        );

        // Real index and HEAD must STILL be untouched!
        assert_eq!(fs::read(repo.join(".git/index")).unwrap(), index_before);
        assert_eq!(git_sync_cmd(&repo, &["rev-parse", "HEAD"]), head_before);

        // 3. Undo via safety_tree from the partial restore -> returns to AI state!
        let safety_oid = partial.safety_tree.unwrap();
        let undo = restore_tree(
            &git_bin,
            &ws.path,
            "svc",
            &safety_oid,
            None,
            Some(base_excluded),
        )
        .await
        .unwrap();
        assert!(undo.ok);
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "a-ai-edit\n");
        assert!(!repo.join("b.txt").exists());
        assert_eq!(
            fs::read_to_string(repo.join("nested/dir/new.txt")).unwrap(),
            "created by ai\n"
        );

        // 4. Invalid target tree returns ok=false cleanly
        let bad = restore_tree(
            &git_bin,
            &ws.path,
            "svc",
            "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
            None,
            None,
        )
        .await
        .unwrap();
        assert!(!bad.ok);
    }

    #[tokio::test]
    async fn worktree_hash_detects_edits_and_returns_none_for_deleted_oversized_or_symlinks() {
        let ws = TempDir::new("review-wthash");
        let outside = TempDir::new("review-wthash-outside");
        fs::write(outside.path.join("ext.txt"), "external\n").unwrap();

        init_repo(&ws.path);
        fs::write(ws.path.join("mod.txt"), "v1\n").unwrap();
        fs::write(ws.path.join("del.txt"), "gone\n").unwrap();
        git_sync_cmd(&ws.path, &["add", "-A"]);
        git_sync_cmd(&ws.path, &["commit", "-m", "init"]);

        fs::write(ws.path.join("mod.txt"), "v2\n").unwrap();
        fs::remove_file(ws.path.join("del.txt")).unwrap();
        fs::write(ws.path.join("new.txt"), "untracked-v1\n").unwrap();
        fs::write(
            ws.path.join("too_big.bin"),
            vec![0u8; (crate::git_ops::MAX_WORKTREE_HASH_BYTES as usize) + 16],
        )
        .unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(
                outside.path.join("ext.txt"),
                ws.path.join("escape.lnk"),
            )
            .unwrap();
        }

        let git_bin = resolve_git_bin(None);
        let snap1 = read_workspace_git_snapshot(&git_bin, &ws.path, Some(1))
            .await
            .unwrap();
        let unstaged1: HashMap<&str, Option<&str>> = snap1.repos[0]
            .unstaged
            .iter()
            .map(|f| (f.path.as_str(), f.worktree_hash.as_deref()))
            .collect();

        let mod_hash_v2 = unstaged1["mod.txt"].expect("modified file should have worktree_hash");
        let new_hash_v1 = unstaged1["new.txt"].expect("untracked file should have worktree_hash");
        assert_eq!(unstaged1["del.txt"], None);
        assert_eq!(unstaged1["too_big.bin"], None);
        #[cfg(unix)]
        assert_eq!(unstaged1["escape.lnk"], None);

        // Edit both mod.txt and new.txt -> worktree_hash must change!
        fs::write(ws.path.join("mod.txt"), "v3\n").unwrap();
        fs::write(ws.path.join("new.txt"), "untracked-v2\n").unwrap();

        let snap2 = read_workspace_git_snapshot(&git_bin, &ws.path, Some(1))
            .await
            .unwrap();
        let unstaged2: HashMap<&str, Option<&str>> = snap2.repos[0]
            .unstaged
            .iter()
            .map(|f| (f.path.as_str(), f.worktree_hash.as_deref()))
            .collect();

        let mod_hash_v3 = unstaged2["mod.txt"].unwrap();
        let new_hash_v2 = unstaged2["new.txt"].unwrap();
        assert_ne!(mod_hash_v2, mod_hash_v3);
        assert_ne!(new_hash_v1, new_hash_v2);

        // Reverting mod.txt bytes back to v2 restores the exact previous worktree_hash.
        fs::write(ws.path.join("mod.txt"), "v2\n").unwrap();
        let snap3 = read_workspace_git_snapshot(&git_bin, &ws.path, Some(1))
            .await
            .unwrap();
        let mod_hash_back = snap3.repos[0]
            .unstaged
            .iter()
            .find(|f| f.path == "mod.txt")
            .and_then(|f| f.worktree_hash.as_deref())
            .unwrap();
        assert_eq!(mod_hash_back, mod_hash_v2);
    }
}
