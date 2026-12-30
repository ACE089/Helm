//! Commit history inspection, commit detail viewing, safe reset, and conflict-aborting revert.
//!
//! All mutating operations re-verify repository boundaries, absence of ongoing Git operations
//! or conflicts, exact expected HEAD/branch state, and commit ancestry before modifying HEAD.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::git_merge;
use crate::git_ops::{
    parse_porcelain_v2_status, resolve_repo_path, run_git, to_posix_path, GitActionResult,
    GitCommitResult, GitError, GitOutput,
};

const QUERY_TIMEOUT: Duration = Duration::from_secs(15);
const DEFAULT_LOG_LIMIT: u32 = 30;
const MAX_LOG_LIMIT: u32 = 100;
const MAX_DETAIL_FILES: usize = 200;
const MIN_UNPUSHED_SET_CAP: usize = 2_048;
const UNPUSHED_SET_MARGIN: usize = 256;

const OP_MARKERS: &[&str] = &[
    "MERGE_HEAD",
    "REBASE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "rebase-merge",
    "rebase-apply",
    "BISECT_START",
];

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum GitResetMode {
    Soft,
    Mixed,
    Hard,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitRef {
    pub name: String,
    pub kind: String, // "local" | "remote" | "tag"
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitItem {
    pub hash: String,
    pub short_hash: String,
    pub subject: String,
    pub body: String,
    pub author_name: String,
    pub authored_at_ms: i64,
    pub parents: Vec<String>,
    pub refs: Vec<GitCommitRef>,
    pub pushed: bool,
    pub is_head: bool,
    pub is_mine: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitLogPage {
    /// Tip of the requested branch. HEAD and branch always describe the checkout.
    pub tip: Option<String>,
    pub head: Option<String>,
    pub branch: String,
    pub detached: bool,
    pub upstream: Option<String>,
    pub unpushed_commits: u32,
    pub commits: Vec<GitCommitItem>,
    pub has_more: bool,
    pub has_earlier: bool,
    pub has_current_user: bool,
    pub has_uncommitted_changes: bool,
    pub operation_in_progress: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitFileStat {
    pub path: String,
    pub old_path: Option<String>,
    pub status: String, // "added" | "modified" | "deleted" | "renamed" | "copied"
    pub additions: Option<u64>,
    pub deletions: Option<u64>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitDetail {
    pub hash: String,
    pub short_hash: String,
    pub subject: String,
    pub body: String,
    pub author_name: String,
    pub authored_at_ms: i64,
    pub parents: Vec<String>,
    pub files: Vec<GitCommitFileStat>,
    pub total_additions: u64,
    pub total_deletions: u64,
    pub truncated: bool,
    pub reset_impact: Option<GitResetImpact>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitResetImpact {
    pub head: String,
    pub target: String,
    pub count: u64,
    pub pushed_count: u64,
}

// Git stderr can echo remote URLs (and embedded credentials); drop them before displaying.
fn sanitize_text(text: &str) -> String {
    text.split_whitespace()
        .map(|tok| {
            if tok.contains("://") || (tok.contains('@') && tok.contains(':')) {
                "<remote>"
            } else {
                tok
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn sanitize_error(res: &GitOutput) -> String {
    let line = res
        .stderr
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(String::from)
        .or_else(|| {
            res.stdout_lossy()
                .lines()
                .map(str::trim)
                .find(|l| !l.is_empty())
                .map(String::from)
        });
    match line {
        Some(l) => sanitize_text(&l),
        None => "未知错误".to_string(),
    }
}

fn checked_repo(cwd: &Path, repo_rel_path: &str) -> Result<PathBuf, GitError> {
    let abs = resolve_repo_path(cwd, repo_rel_path)?;
    if !abs.join(".git").exists() {
        return Err(GitError::bad_request(format!(
            "不是 Git 仓库：{repo_rel_path}"
        )));
    }
    Ok(abs)
}

async fn git_dir_for(git_bin: &Path, repo: &Path) -> Result<PathBuf, GitError> {
    let res = run_git(
        git_bin,
        repo,
        &["rev-parse", "--absolute-git-dir"],
        QUERY_TIMEOUT,
    )
    .await;
    if res.exit_code != 0 {
        return Err(GitError::io(format!(
            "无法检查仓库状态：{}",
            sanitize_error(&res)
        )));
    }
    let dir = res.stdout_lossy().trim().to_string();
    if dir.is_empty() {
        return Err(GitError::io("无法检查仓库状态"));
    }
    Ok(PathBuf::from(dir))
}

async fn has_op_marker(git_bin: &Path, repo: &Path) -> Result<bool, GitError> {
    let dir = git_dir_for(git_bin, repo).await?;
    Ok(OP_MARKERS.iter().any(|marker| dir.join(marker).exists()))
}

async fn has_operation_in_progress(git_bin: &Path, repo: &Path) -> Result<bool, GitError> {
    let (marker_res, unmerged_res) =
        tokio::join!(has_op_marker(git_bin, repo), git_merge::unmerged(git_bin, repo));
    if marker_res? {
        return Ok(true);
    }
    unmerged_res
}

async fn ensure_no_operation_or_conflict(git_bin: &Path, repo: &Path) -> Result<(), GitError> {
    if has_op_marker(git_bin, repo).await? {
        return Err(GitError::bad_request(
            "仓库存在进行中的合并或变基操作，请先完成或中止",
        ));
    }
    if git_merge::unmerged(git_bin, repo).await? {
        return Err(GitError::bad_request("请先解决工作区中的冲突"));
    }
    Ok(())
}

fn validate_full_oid(raw: &str) -> Result<String, GitError> {
    let trimmed = raw.trim();
    if !matches!(trimmed.len(), 40 | 64) || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(GitError::bad_request("提交标识不合法"));
    }
    Ok(trimmed.to_ascii_lowercase())
}

async fn resolve_commit_oid(git_bin: &Path, repo: &Path, spec: &str) -> Result<String, GitError> {
    let res = run_git(
        git_bin,
        repo,
        &["rev-parse", "--verify", spec],
        QUERY_TIMEOUT,
    )
    .await;
    if res.exit_code != 0 {
        return Err(GitError::bad_request("无法解析提交标识"));
    }
    validate_full_oid(&res.stdout_lossy())
}

async fn verify_expected_state(
    git_bin: &Path,
    repo: &Path,
    expected_head: &str,
    expected_branch: Option<&str>,
) -> Result<String, GitError> {
    let expected_oid = validate_full_oid(expected_head)?;
    let stale_err = || GitError::bad_request("分支或提交状态已变化，请刷新后重试");

    let (head_res, sym_res) = tokio::join!(
        run_git(
            git_bin,
            repo,
            &["rev-parse", "--verify", "HEAD^{commit}"],
            QUERY_TIMEOUT,
        ),
        run_git(
            git_bin,
            repo,
            &["symbolic-ref", "--quiet", "HEAD"],
            QUERY_TIMEOUT,
        ),
    );
    if head_res.exit_code != 0 {
        return Err(stale_err());
    }
    let current_head = validate_full_oid(&head_res.stdout_lossy()).map_err(|_| stale_err())?;
    if current_head != expected_oid {
        return Err(stale_err());
    }

    match expected_branch {
        Some(branch) => {
            let expected_ref = format!("refs/heads/{branch}");
            if sym_res.exit_code != 0 || sym_res.stdout_lossy().trim() != expected_ref {
                return Err(stale_err());
            }
        }
        None => {
            if sym_res.exit_code == 0 {
                return Err(stale_err());
            }
        }
    }

    Ok(current_head)
}

async fn is_ancestor(
    git_bin: &Path,
    repo: &Path,
    ancestor: &str,
    descendant: &str,
) -> Result<bool, GitError> {
    let res = run_git(
        git_bin,
        repo,
        &["merge-base", "--is-ancestor", ancestor, descendant],
        QUERY_TIMEOUT,
    )
    .await;
    match res.exit_code {
        0 => Ok(true),
        1 => Ok(false),
        _ => Err(GitError::io(format!(
            "无法校验提交历史关系：{}",
            sanitize_error(&res)
        ))),
    }
}

struct ParsedCommitHeader {
    hash: String,
    short_hash: String,
    parents: Vec<String>,
    author_name: String,
    author_email: String,
    authored_at_ms: i64,
    subject: String,
    body: String,
}

fn parse_commit_record(record: &str) -> Option<ParsedCommitHeader> {
    let trimmed = record.trim_start_matches(['\r', '\n']);
    if trimmed.is_empty() {
        return None;
    }
    let mut parts = trimmed.splitn(8, '\x1f');
    let hash = parts.next()?.trim().to_ascii_lowercase();
    if hash.is_empty() {
        return None;
    }
    let short_hash = parts.next()?.trim().to_string();
    let raw_parents = parts.next().unwrap_or("");
    let author_name = parts.next().unwrap_or("").to_string();
    let author_email = parts.next().unwrap_or("").trim().to_string();
    let timestamp_secs = parts
        .next()
        .and_then(|v| v.trim().parse::<i64>().ok())
        .unwrap_or(0);
    let subject = parts.next().unwrap_or("").to_string();
    let body = parts.next().unwrap_or("").trim().to_string();
    let parents = raw_parents
        .split_whitespace()
        .map(|s| s.to_ascii_lowercase())
        .collect();

    Some(ParsedCommitHeader {
        hash,
        short_hash,
        parents,
        author_name,
        author_email,
        authored_at_ms: timestamp_secs.saturating_mul(1_000),
        subject,
        body,
    })
}

async fn resolve_current_user(git_bin: &Path, repo: &Path) -> (Option<String>, Option<String>) {
    let res = run_git(
        git_bin,
        repo,
        &[
            "--no-optional-locks",
            "config",
            "--get-regexp",
            r"^user\.(name|email)$",
        ],
        QUERY_TIMEOUT,
    )
    .await;
    if res.exit_code != 0 {
        return (None, None);
    }
    let mut name = None;
    let mut email = None;
    for line in res.stdout_lossy().lines() {
        let Some((key, value)) = line.split_once(' ') else {
            continue;
        };
        let trimmed = value.trim();
        if trimmed.is_empty() {
            continue;
        }
        if key.eq_ignore_ascii_case("user.name") {
            name = Some(trimmed.to_string());
        } else if key.eq_ignore_ascii_case("user.email") {
            email = Some(trimmed.to_string());
        }
    }
    (name, email)
}

fn commit_matches_current_user(
    author_name: &str,
    author_email: &str,
    me_name: Option<&str>,
    me_email: Option<&str>,
) -> bool {
    if let Some(email) = me_email {
        if !author_email.is_empty() && author_email.trim().eq_ignore_ascii_case(email) {
            return true;
        }
    }
    if let Some(name) = me_name {
        if !author_name.trim().is_empty() && author_name.trim().eq_ignore_ascii_case(name) {
            return true;
        }
    }
    false
}

fn parse_ref_decorations(
    stdout: &str,
    current_branch: &str,
    detached: bool,
) -> HashMap<String, Vec<GitCommitRef>> {
    let mut map: HashMap<String, Vec<GitCommitRef>> = HashMap::new();
    for line in stdout.lines() {
        if line.is_empty() {
            continue;
        }
        let mut parts = line.split('\t');
        let objectname = parts.next().unwrap_or("").trim();
        let refname = parts.next().unwrap_or("").trim();
        let peeled = parts.next().unwrap_or("").trim();
        if objectname.is_empty() || refname.is_empty() {
            continue;
        }

        let (target_oid, item) = if let Some(name) = refname.strip_prefix("refs/heads/") {
            if name.is_empty() {
                continue;
            }
            (
                objectname.to_ascii_lowercase(),
                GitCommitRef {
                    name: name.to_string(),
                    kind: "local".to_string(),
                },
            )
        } else if let Some(rest) = refname.strip_prefix("refs/remotes/") {
            if rest.is_empty() || rest.ends_with("/HEAD") {
                continue;
            }
            (
                objectname.to_ascii_lowercase(),
                GitCommitRef {
                    name: rest.to_string(),
                    kind: "remote".to_string(),
                },
            )
        } else if let Some(name) = refname.strip_prefix("refs/tags/") {
            if name.is_empty() {
                continue;
            }
            let target = if !peeled.is_empty() {
                peeled
            } else {
                objectname
            };
            (
                target.to_ascii_lowercase(),
                GitCommitRef {
                    name: name.to_string(),
                    kind: "tag".to_string(),
                },
            )
        } else {
            continue;
        };

        map.entry(target_oid).or_default().push(item);
    }

    let ref_rank = |r: &GitCommitRef| -> (u8, bool) {
        match r.kind.as_str() {
            "local" => (0, !(!detached && r.name == current_branch)),
            "remote" => (1, false),
            _ => (2, false),
        }
    };
    for refs in map.values_mut() {
        refs.sort_by(|a, b| ref_rank(a).cmp(&ref_rank(b)).then_with(|| a.name.cmp(&b.name)));
    }
    map
}

fn map_status_code(code: &str) -> &'static str {
    match code.bytes().next().unwrap_or(b'M') {
        b'A' => "added",
        b'D' => "deleted",
        b'R' => "renamed",
        b'C' => "copied",
        _ => "modified",
    }
}

fn parse_diff_tree_name_status(output: &[u8]) -> Vec<(String, Option<String>, &'static str)> {
    let tokens: Vec<&[u8]> = output.split(|&b| b == 0).collect();
    let mut files = Vec::new();
    let mut index = 0;

    while index < tokens.len() {
        let code_bytes = tokens[index];
        index += 1;
        if code_bytes.is_empty() {
            continue;
        }
        let code = String::from_utf8_lossy(code_bytes);
        let status = map_status_code(&code);
        if matches!(status, "renamed" | "copied") {
            if index + 1 >= tokens.len() {
                break;
            }
            let old_path = to_posix_path(&String::from_utf8_lossy(tokens[index]));
            let new_path = to_posix_path(&String::from_utf8_lossy(tokens[index + 1]));
            index += 2;
            files.push((new_path, (!old_path.is_empty()).then_some(old_path), status));
        } else {
            if index >= tokens.len() {
                break;
            }
            let path = to_posix_path(&String::from_utf8_lossy(tokens[index]));
            index += 1;
            files.push((path, None, status));
        }
    }

    files
}

fn parse_diff_tree_numstat(output: &[u8]) -> (HashMap<String, (Option<u64>, Option<u64>)>, u64, u64) {
    let tokens: Vec<&[u8]> = output.split(|&b| b == 0).collect();
    let mut stats = HashMap::new();
    let mut total_additions: u64 = 0;
    let mut total_deletions: u64 = 0;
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

        let file_path = if parts[2].is_empty() {
            if index + 1 >= tokens.len() {
                break;
            }
            let old_path = String::from_utf8_lossy(tokens[index]).into_owned();
            let new_path = String::from_utf8_lossy(tokens[index + 1]).into_owned();
            index += 2;
            if !new_path.is_empty() {
                new_path
            } else {
                old_path
            }
        } else {
            parts[2].to_string()
        };

        if let Some(a) = additions {
            total_additions = total_additions.saturating_add(a);
        }
        if let Some(d) = deletions {
            total_deletions = total_deletions.saturating_add(d);
        }

        if !file_path.is_empty() {
            stats.insert(to_posix_path(&file_path), (additions, deletions));
        }
    }

    (stats, total_additions, total_deletions)
}

async fn commit_is_unpushed(git_bin: &Path, repo: &Path, hash: &str) -> bool {
    let res = run_git(
        git_bin,
        repo,
        &[
            "--no-optional-locks",
            "for-each-ref",
            "--count=1",
            "--format=%(refname)",
            "--contains",
            hash,
            "refs/remotes",
        ],
        QUERY_TIMEOUT,
    )
    .await;
    res.exit_code == 0 && res.stdout_lossy().trim().is_empty()
}

async fn review_branch_oid(git_bin: &Path, repo: &Path, name: &str) -> Result<String, GitError> {
    let branch = crate::git_branches::validate_ref(git_bin, repo, name, true).await?;
    resolve_commit_oid(git_bin, repo, &format!("{branch}^{{commit}}")).await
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchTip {
    pub hash: String,
    pub short_hash: String,
    pub subject: String,
    pub author_name: String,
    pub authored_at_ms: i64,
}

// Resolve the ref and its display metadata in one read, even if the branch moves.
async fn comparison_tip(
    git_bin: &Path,
    repo: &Path,
    name: &str,
    allow_commit: bool,
) -> Result<BranchTip, GitError> {
    let revision = if allow_commit && validate_full_oid(name).is_ok() {
        name.trim()
    } else {
        crate::git_branches::validate_ref(git_bin, repo, name, true).await?
    };
    let result = run_git(
        git_bin,
        repo,
        &[
            "--no-optional-locks",
            "log",
            "-1",
            "--no-show-signature",
            "--format=%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s%x1f",
            &format!("{revision}^{{commit}}"),
            "--",
        ],
        QUERY_TIMEOUT,
    )
    .await;
    if result.exit_code != 0 {
        return Err(GitError::bad_request("无法解析提交标识"));
    }
    let meta = parse_commit_record(&result.stdout_lossy())
        .ok_or_else(|| GitError::bad_request("无法解析提交标识"))?;
    Ok(BranchTip {
        hash: validate_full_oid(&meta.hash)?,
        short_hash: meta.short_hash,
        subject: meta.subject,
        author_name: meta.author_name,
        authored_at_ms: meta.authored_at_ms,
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchComparison {
    pub commit_count: u64,
    // The selected base can be ahead of the merge base used for the file diff.
    pub base_tip: BranchTip,
    pub target_tip: BranchTip,
    #[serde(flatten)]
    pub diff: crate::review_ledger::TreeDiffFiles,
}

/// Resolve both sides once. File reads use these immutable IDs even if refs advance.
pub async fn compare_branch(
    git_bin: &Path,
    cwd: &Path,
    repo_rel_path: &str,
    base_ref: &str,
    target_ref: &str,
) -> Result<BranchComparison, GitError> {
    let repo = checked_repo(cwd, repo_rel_path)?;
    let (base_tip, target_tip) = tokio::try_join!(
        comparison_tip(git_bin, &repo, base_ref, true),
        comparison_tip(git_bin, &repo, target_ref, false),
    )?;
    let (base, target) = (&base_tip.hash, &target_tip.hash);
    let common = run_git(git_bin, &repo, &["--no-optional-locks", "merge-base", base, target], QUERY_TIMEOUT).await;
    if common.exit_code == 1 {
        return Err(GitError::bad_request("所选分支与基线没有共同祖先"));
    }
    if common.exit_code != 0 {
        return Err(GitError::io("无法计算共同祖先"));
    }
    let start = validate_full_oid(&common.stdout_lossy())?;
    let range = format!("{base}..{target}");
    let args = ["--no-optional-locks", "rev-list", "--count", &range];
    let (commit_count, diff) = tokio::try_join!(
        count_commits(git_bin, &repo, &args),
        crate::review_ledger::diff_tree_files(git_bin, cwd, repo_rel_path, &start, Some(target))
    )?;
    Ok(BranchComparison { commit_count, base_tip, target_tip, diff })
}

pub async fn log_page(
    git_bin: &Path,
    cwd: &Path,
    repo_rel_path: &str,
    limit: Option<u32>,
    skip: Option<u32>,
    target_ref: Option<&str>,
    exclude_refs: Option<&[String]>,
    first_parent: bool,
) -> Result<GitCommitLogPage, GitError> {
    let repo = checked_repo(cwd, repo_rel_path)?;
    let limit = limit.unwrap_or(DEFAULT_LOG_LIMIT).clamp(1, MAX_LOG_LIMIT);
    let skip = skip.unwrap_or(0);

    let (status_res, op_res, (me_name, me_email)) = tokio::join!(
        run_git(
            git_bin,
            &repo,
            &[
                "--no-optional-locks",
                "status",
                "--porcelain=v2",
                "--branch",
                "-uall",
                "-z",
            ],
            QUERY_TIMEOUT,
        ),
        has_operation_in_progress(git_bin, &repo),
        resolve_current_user(git_bin, &repo),
    );
    if status_res.exit_code != 0 {
        return Err(GitError::io(format!(
            "无法检查仓库状态：{}",
            sanitize_error(&status_res)
        )));
    }
    let operation_in_progress = op_res?;
    let has_current_user = me_name.is_some() || me_email.is_some();
    let parsed = parse_porcelain_v2_status(&status_res.stdout, repo_rel_path);
    let has_uncommitted_changes = !parsed.staged.is_empty() || !parsed.unstaged.is_empty();

    let checkout = format!("refs/heads/{}", parsed.branch);
    let current = target_ref.map_or(true, |name| {
        name == "HEAD" || (!parsed.detached && name == checkout)
    });
    if !parsed.has_head && current {
        return Ok(GitCommitLogPage {
            tip: None,
            head: None,
            branch: parsed.branch,
            detached: parsed.detached,
            upstream: parsed.upstream,
            unpushed_commits: 0,
            commits: Vec::new(),
            has_more: false,
            has_earlier: false,
            has_current_user,
            has_uncommitted_changes,
            operation_in_progress,
        });
    }

    let head = if parsed.has_head {
        Some(resolve_commit_oid(git_bin, &repo, "HEAD^{commit}").await?)
    } else {
        None
    };
    let tip = match target_ref {
        Some(name) if name != "HEAD" => review_branch_oid(git_bin, &repo, name).await?,
        _ => head.clone().ok_or_else(|| GitError::bad_request("无法解析提交标识"))?,
    };

    // Validate all requested exclude refs strictly; skip any valid ref that disappeared externally.
    let mut exclude_oids: Vec<String> = Vec::new();
    if let Some(raw_excludes) = exclude_refs {
        let mut seen = HashSet::new();
        for raw in raw_excludes {
            let valid = crate::git_branches::validate_ref(git_bin, &repo, raw, false).await?;
            if let Ok(oid) = resolve_commit_oid(git_bin, &repo, &format!("{valid}^{{commit}}")).await {
                if seen.insert(oid.clone()) {
                    exclude_oids.push(oid);
                }
            }
        }
    }

    let unpushed_cap = (skip as usize)
        .saturating_add(limit as usize)
        .saturating_add(UNPUSHED_SET_MARGIN)
        .max(MIN_UNPUSHED_SET_CAP);
    let skip_arg = format!("--skip={skip}");
    let max_count_arg = format!("--max-count={}", limit.saturating_add(1));
    let unpushed_max_arg = format!("--max-count={unpushed_cap}");

    let mut unpushed_args: Vec<&str> = vec!["--no-optional-locks", "rev-list", "--count"];
    if first_parent {
        unpushed_args.push("--first-parent");
    }
    unpushed_args.push(&tip);
    unpushed_args.push("--not");
    unpushed_args.push("--remotes");
    for oid in &exclude_oids {
        unpushed_args.push(oid.as_str());
    }

    let mut log_args: Vec<&str> = vec![
        "--no-optional-locks",
        "log",
        &skip_arg,
        &max_count_arg,
        "--format=%x1e%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s%x1f%b",
    ];
    if first_parent {
        log_args.push("--first-parent");
    }
    log_args.push(&tip);
    if !exclude_oids.is_empty() {
        log_args.push("--not");
        for oid in &exclude_oids {
            log_args.push(oid.as_str());
        }
    }
    log_args.push("--");

    let (unpushed_count_res, refs_res, log_res) = tokio::join!(
        run_git(git_bin, &repo, &unpushed_args, QUERY_TIMEOUT),
        run_git(
            git_bin,
            &repo,
            &[
                "--no-optional-locks",
                "for-each-ref",
                "--format=%(objectname)%09%(refname)%09%(*objectname)",
                "refs/heads",
                "refs/remotes",
                "refs/tags",
            ],
            QUERY_TIMEOUT,
        ),
        run_git(git_bin, &repo, &log_args, QUERY_TIMEOUT),
    );
    if log_res.exit_code != 0 {
        return Err(GitError::io(format!(
            "无法读取提交历史：{}",
            sanitize_error(&log_res)
        )));
    }

    let unpushed_commits = if unpushed_count_res.exit_code == 0 {
        unpushed_count_res
            .stdout_lossy()
            .trim()
            .parse::<u32>()
            .unwrap_or(0)
    } else {
        0
    };

    let unpushed_set: HashSet<String> = if unpushed_commits > 0 {
        let mut list_args: Vec<&str> = vec!["--no-optional-locks", "rev-list", &unpushed_max_arg];
        if first_parent {
            list_args.push("--first-parent");
        }
        list_args.push(&tip);
        list_args.push("--not");
        list_args.push("--remotes");
        for oid in &exclude_oids {
            list_args.push(oid.as_str());
        }
        let list_res = run_git(git_bin, &repo, &list_args, QUERY_TIMEOUT).await;
        if list_res.exit_code == 0 {
            list_res
                .stdout_lossy()
                .lines()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_ascii_lowercase())
                .collect()
        } else {
            HashSet::new()
        }
    } else {
        HashSet::new()
    };
    let unpushed_truncated = (unpushed_commits as usize) > unpushed_set.len();

    let mut refs_map = if refs_res.exit_code == 0 {
        parse_ref_decorations(&refs_res.stdout_lossy(), &parsed.branch, parsed.detached)
    } else {
        HashMap::new()
    };

    let log_stdout = log_res.stdout_lossy();
    let mut records: Vec<ParsedCommitHeader> = log_stdout
        .split('\x1e')
        .filter_map(parse_commit_record)
        .collect();
    let has_more = records.len() > limit as usize;
    if has_more {
        records.truncate(limit as usize);
    }

    let mut commits = Vec::with_capacity(records.len());
    for rec in records {
        let pushed = if unpushed_commits == 0 {
            true
        } else if unpushed_set.contains(&rec.hash) {
            false
        } else if unpushed_truncated {
            !commit_is_unpushed(git_bin, &repo, &rec.hash).await
        } else {
            true
        };
        let is_head = head.as_ref() == Some(&rec.hash);
        let is_mine = commit_matches_current_user(
            &rec.author_name,
            &rec.author_email,
            me_name.as_deref(),
            me_email.as_deref(),
        );
        let refs = refs_map.remove(&rec.hash).unwrap_or_default();
        commits.push(GitCommitItem {
            hash: rec.hash,
            short_hash: rec.short_hash,
            subject: rec.subject,
            body: rec.body,
            author_name: rec.author_name,
            authored_at_ms: rec.authored_at_ms,
            parents: rec.parents,
            refs,
            pushed,
            is_head,
            is_mine,
        });
    }

    // When scoped to branch-only commits, earlier history exists if no commits remain (tip itself
    // is in an excluded base), if the oldest displayed commit has a parent, or if a merge hid side commits.
    let has_earlier = !exclude_oids.is_empty()
        && (commits.is_empty()
            || commits.last().is_some_and(|c| !c.parents.is_empty())
            || (first_parent && commits.iter().any(|c| c.parents.len() > 1)));

    Ok(GitCommitLogPage {
        tip: Some(tip),
        head,
        branch: parsed.branch,
        detached: parsed.detached,
        upstream: parsed.upstream,
        unpushed_commits,
        commits,
        has_more,
        has_earlier,
        has_current_user,
        has_uncommitted_changes,
        operation_in_progress,
    })
}

async fn count_commits(
    git_bin: &Path,
    repo: &Path,
    args: &[&str],
) -> Result<u64, GitError> {
    let result = run_git(git_bin, repo, args, QUERY_TIMEOUT).await;
    if result.exit_code != 0 {
        return Err(GitError::io("无法统计提交数"));
    }
    result
        .stdout_lossy()
        .trim()
        .parse()
        .map_err(|_| GitError::io("无法统计提交数"))
}

async fn commit_reset_impact(
    git_bin: &Path,
    repo: &Path,
    selected: &ParsedCommitHeader,
) -> Option<GitResetImpact> {
    let head = resolve_commit_oid(git_bin, repo, "HEAD^{commit}").await.ok()?;
    let target = if selected.hash == head {
        selected.parents.first()?.clone()
    } else {
        selected.hash.clone()
    };
    let range = format!("{target}..{head}");
    let count_args = ["rev-list", "--count", &range];
    let unpushed_args = ["rev-list", "--count", &range, "--not", "--remotes"];
    let (count, unpushed_count) = tokio::join!(
        count_commits(git_bin, repo, &count_args),
        count_commits(git_bin, repo, &unpushed_args),
    );
    let count = count.ok()?;
    Some(GitResetImpact {
        head,
        target,
        count,
        pushed_count: count.checked_sub(unpushed_count.ok()?)?,
    })
}

pub async fn commit_detail(
    git_bin: &Path,
    cwd: &Path,
    repo_rel_path: &str,
    hash: &str,
) -> Result<GitCommitDetail, GitError> {
    let repo = checked_repo(cwd, repo_rel_path)?;
    let validated = validate_full_oid(hash)?;
    let oid = resolve_commit_oid(git_bin, &repo, &format!("{validated}^{{commit}}")).await?;

    let meta_args = [
        "--no-optional-locks",
        "log",
        "-n",
        "1",
        "--format=%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s%x1f%b",
        &oid,
    ];
    let meta_res = run_git(git_bin, &repo, &meta_args, QUERY_TIMEOUT).await;
    if meta_res.exit_code != 0 {
        return Err(GitError::io(format!(
            "无法读取提交详情：{}",
            sanitize_error(&meta_res)
        )));
    }
    let meta = parse_commit_record(&meta_res.stdout_lossy())
        .ok_or_else(|| GitError::io("无法读取提交详情"))?;

    let reset_impact = commit_reset_impact(git_bin, &repo, &meta);
    let (status_res, numstat_res, reset_impact) = if let Some(first_parent) = meta.parents.first() {
        let status_args = [
            "--no-optional-locks",
            "diff-tree",
            "--no-commit-id",
            "-r",
            "-M",
            "-C",
            "--name-status",
            "-z",
            first_parent.as_str(),
            &oid,
        ];
        let numstat_args = [
            "--no-optional-locks",
            "diff-tree",
            "--no-commit-id",
            "-r",
            "-M",
            "-C",
            "--numstat",
            "-z",
            first_parent.as_str(),
            &oid,
        ];
        tokio::join!(
            run_git(git_bin, &repo, &status_args, QUERY_TIMEOUT),
            run_git(git_bin, &repo, &numstat_args, QUERY_TIMEOUT),
            reset_impact,
        )
    } else {
        let status_args = [
            "--no-optional-locks",
            "diff-tree",
            "--root",
            "--no-commit-id",
            "-r",
            "-M",
            "-C",
            "--name-status",
            "-z",
            &oid,
        ];
        let numstat_args = [
            "--no-optional-locks",
            "diff-tree",
            "--root",
            "--no-commit-id",
            "-r",
            "-M",
            "-C",
            "--numstat",
            "-z",
            &oid,
        ];
        tokio::join!(
            run_git(git_bin, &repo, &status_args, QUERY_TIMEOUT),
            run_git(git_bin, &repo, &numstat_args, QUERY_TIMEOUT),
            reset_impact,
        )
    };
    if status_res.exit_code != 0 {
        return Err(GitError::io(format!(
            "无法读取提交详情：{}",
            sanitize_error(&status_res)
        )));
    }
    if numstat_res.exit_code != 0 {
        return Err(GitError::io(format!(
            "无法读取提交详情：{}",
            sanitize_error(&numstat_res)
        )));
    }

    let name_statuses = parse_diff_tree_name_status(&status_res.stdout);
    let (numstat_map, total_additions, total_deletions) =
        parse_diff_tree_numstat(&numstat_res.stdout);

    let truncated = name_statuses.len() > MAX_DETAIL_FILES;
    let files = name_statuses
        .into_iter()
        .take(MAX_DETAIL_FILES)
        .map(|(path, old_path, status)| {
            let (additions, deletions) = numstat_map.get(&path).copied().unwrap_or((None, None));
            GitCommitFileStat {
                path,
                old_path,
                status: status.to_string(),
                additions,
                deletions,
            }
        })
        .collect();

    Ok(GitCommitDetail {
        hash: meta.hash,
        short_hash: meta.short_hash,
        subject: meta.subject,
        body: meta.body,
        author_name: meta.author_name,
        authored_at_ms: meta.authored_at_ms,
        parents: meta.parents,
        files,
        total_additions,
        total_deletions,
        truncated,
        reset_impact,
    })
}

pub async fn reset_commit(
    git_bin: &Path,
    cwd: &Path,
    repo_rel_path: &str,
    target_hash: &str,
    mode: GitResetMode,
    expected_head: &str,
    expected_branch: Option<&str>,
) -> Result<GitActionResult, GitError> {
    let repo = checked_repo(cwd, repo_rel_path)?;
    ensure_no_operation_or_conflict(git_bin, &repo).await?;
    let target_oid = validate_full_oid(target_hash)?;
    let head_oid = verify_expected_state(git_bin, &repo, expected_head, expected_branch).await?;

    if target_oid == head_oid {
        return Err(GitError::bad_request("当前已位于该提交，无需回退"));
    }
    let resolved_target =
        resolve_commit_oid(git_bin, &repo, &format!("{target_oid}^{{commit}}")).await?;
    if !is_ancestor(git_bin, &repo, &resolved_target, &head_oid).await? {
        return Err(GitError::bad_request("目标提交不在当前分支历史中"));
    }

    let range = format!("{resolved_target}..{head_oid}");
    let count_args = ["rev-list", "--count", &range];
    let short_args = ["rev-parse", "--short", &resolved_target];
    let (count, short_res) = tokio::join!(
        count_commits(git_bin, &repo, &count_args),
        run_git(git_bin, &repo, &short_args, QUERY_TIMEOUT),
    );
    let count = count?;
    let short_hash = if short_res.exit_code == 0 {
        let s = short_res.stdout_lossy().trim().to_string();
        if s.is_empty() {
            resolved_target[..7.min(resolved_target.len())].to_string()
        } else {
            s
        }
    } else {
        resolved_target[..7.min(resolved_target.len())].to_string()
    };

    let mode_flag = match mode {
        GitResetMode::Soft => "--soft",
        GitResetMode::Mixed => "--mixed",
        GitResetMode::Hard => "--hard",
    };
    let res = run_git(
        git_bin,
        &repo,
        &["reset", mode_flag, &resolved_target],
        QUERY_TIMEOUT,
    )
    .await;
    if res.exit_code != 0 {
        return Err(GitError::io(format!("回退失败：{}", sanitize_error(&res))));
    }

    let message = match mode {
        GitResetMode::Mixed => {
            format!("已回退 {count} 个提交至 {short_hash}（保留改动到工作区）")
        }
        GitResetMode::Soft => {
            format!("已回退 {count} 个提交至 {short_hash}（保留在暂存区）")
        }
        GitResetMode::Hard => {
            format!("已回退 {count} 个提交至 {short_hash}（已丢弃改动）")
        }
    };
    Ok(GitActionResult { ok: true, message })
}

pub async fn revert_commit(
    git_bin: &Path,
    cwd: &Path,
    repo_rel_path: &str,
    target_hash: &str,
    expected_head: &str,
    expected_branch: Option<&str>,
) -> Result<GitCommitResult, GitError> {
    let repo = checked_repo(cwd, repo_rel_path)?;
    ensure_no_operation_or_conflict(git_bin, &repo).await?;
    let target_oid = validate_full_oid(target_hash)?;
    let head_oid = verify_expected_state(git_bin, &repo, expected_head, expected_branch).await?;

    let resolved_target =
        resolve_commit_oid(git_bin, &repo, &format!("{target_oid}^{{commit}}")).await?;
    if !is_ancestor(git_bin, &repo, &resolved_target, &head_oid).await? {
        return Err(GitError::bad_request("目标提交不在当前分支历史中"));
    }

    let parents_res = run_git(
        git_bin,
        &repo,
        &["rev-list", "--parents", "-n", "1", &resolved_target],
        QUERY_TIMEOUT,
    )
    .await;
    if parents_res.exit_code != 0 {
        return Err(GitError::io(format!(
            "无法读取提交详情：{}",
            sanitize_error(&parents_res)
        )));
    }
    let parent_count = parents_res
        .stdout_lossy()
        .split_whitespace()
        .skip(1)
        .count();
    if parent_count == 0 {
        return Err(GitError::bad_request("首次提交不支持反向提交"));
    }
    if parent_count > 1 {
        return Err(GitError::bad_request(
            "合并提交暂不支持反向提交，请使用回退或在终端处理",
        ));
    }

    let res = run_git(
        git_bin,
        &repo,
        &["revert", "--no-edit", &resolved_target],
        QUERY_TIMEOUT,
    )
    .await;
    if res.exit_code != 0 {
        let has_revert_head = git_dir_for(git_bin, &repo)
            .await
            .map(|dir| dir.join("REVERT_HEAD").exists())
            .unwrap_or(false);
        let has_unmerged = git_merge::unmerged(git_bin, &repo).await.unwrap_or(false);
        if has_revert_head || has_unmerged {
            let _ = run_git(git_bin, &repo, &["revert", "--abort"], QUERY_TIMEOUT).await;
            return Ok(GitCommitResult {
                ok: false,
                commit_hash: None,
                message: "反向提交存在冲突，已自动中止以保持工作区状态，请在终端手动处理"
                    .to_string(),
            });
        }
        return Ok(GitCommitResult {
            ok: false,
            commit_hash: None,
            message: format!("反向提交失败：{}", sanitize_error(&res)),
        });
    }

    let short_res = run_git(
        git_bin,
        &repo,
        &["rev-parse", "--short", "HEAD"],
        QUERY_TIMEOUT,
    )
    .await;
    let short = if short_res.exit_code == 0 {
        short_res.stdout_lossy().trim().to_string()
    } else {
        String::new()
    };
    let commit_hash = (!short.is_empty()).then_some(short.clone());
    let message = match &commit_hash {
        Some(h) => format!("已生成反向提交 ({h})"),
        None => "已生成反向提交".to_string(),
    };
    Ok(GitCommitResult {
        ok: true,
        commit_hash,
        message,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git_ops::resolve_git_bin;
    use crate::git_ops::tests::{git_sync_cmd as git, init_repo, TempDir};
    use std::fs;

    fn commit_file(repo: &Path, rel: &str, content: &str, msg: &str) -> String {
        if let Some(parent) = repo.join(rel).parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(repo.join(rel), content).unwrap();
        git(repo, &["add", "--", rel]);
        git(repo, &["commit", "-m", msg]);
        git(repo, &["rev-parse", "HEAD"]).trim().to_string()
    }

    fn setup_remote_pair(label: &str) -> (TempDir, TempDir, PathBuf) {
        let ws = TempDir::new(label);
        let remote = TempDir::new(&format!("{label}-remote"));
        let bare = remote.path.join("remote.git");
        git(&remote.path, &["init", "--bare", "-b", "main", "remote.git"]);
        let repo = ws.path.join("repo");
        init_repo(&repo);
        git(&repo, &["remote", "add", "origin", bare.to_str().unwrap()]);
        (ws, remote, repo)
    }

    #[tokio::test]
    async fn branch_review_uses_the_fork_point_and_never_changes_the_checkout() {
        let ws = TempDir::new("branch-review");
        let repo = ws.path.join("repo");
        init_repo(&repo);
        let bin = resolve_git_bin(None);
        let fork = commit_file(&repo, "file.txt", "original\n", "start");
        git(&repo, &["checkout", "-b", "topic"]);
        let midway = commit_file(&repo, "file.txt", "temporary\n", "edit");
        commit_file(&repo, "file.txt", "original\n", "undo edit");
        let tip = commit_file(&repo, "new.txt", "topic\n", "add file");
        git(&repo, &["update-ref", "refs/remotes/origin/topic", &tip]);
        git(&repo, &["checkout", "main"]);
        let head = commit_file(&repo, "other.txt", "unrelated\n", "advance main");
        fs::write(repo.join("file.txt"), "work in progress\n").unwrap();
        let before = git(&repo, &["status", "--porcelain", "--branch"]);

        for (cwd, rel) in [(&repo, "."), (&ws.path, "repo")] {
            for target in ["refs/heads/topic", "refs/remotes/origin/topic"] {
                let page = log_page(&bin, cwd, rel, Some(2), None, Some(target), None, false).await.unwrap();
                assert_eq!(page.head.as_deref(), Some(head.as_str()));
                assert_eq!(page.tip.as_deref(), Some(tip.as_str()));
                assert_eq!(page.branch, "main");
                assert_eq!(page.commits[0].hash, tip);
                assert!(!page.commits[0].is_head);
                assert!(page.has_more);
                assert_eq!(page.unpushed_commits, 0);
                let next = log_page(&bin, cwd, rel, Some(2), Some(2), Some(target), None, false).await.unwrap();
                assert_eq!(next.commits[0].hash, midway);

                let range = compare_branch(&bin, cwd, rel, "refs/heads/main", target).await.unwrap();
                assert_eq!(range.commit_count, 3);
                assert_eq!(range.base_tip.hash, head);
                assert_eq!(range.base_tip.subject, "advance main");
                assert_eq!(range.target_tip.hash, tip);
                assert_eq!(range.target_tip.short_hash, page.commits[0].short_hash);
                assert_eq!(range.target_tip.subject, "add file");
                assert_eq!(range.target_tip.author_name, page.commits[0].author_name);
                assert_eq!(range.target_tip.authored_at_ms, page.commits[0].authored_at_ms);
                assert_eq!(range.diff.base_tree, fork);
                assert_eq!(range.diff.target_tree, tip);
                assert_eq!(range.diff.files.len(), 1);
                assert_eq!(range.diff.files[0].path, "new.txt");
                assert_eq!(range.diff.files[0].additions, Some(1));
            }
        }
        let pinned = compare_branch(&bin, &repo, ".", &midway, "refs/heads/topic").await.unwrap();
        assert_eq!(pinned.base_tip.hash, midway);
        assert_eq!(pinned.base_tip.subject, "edit");
        assert_eq!(pinned.commit_count, 2);
        assert_eq!(pinned.diff.files.len(), 2);
        let empty = compare_branch(&bin, &repo, ".", "refs/heads/main", "HEAD").await.unwrap();
        assert_eq!(empty.base_tip.hash, empty.target_tip.hash);
        assert_eq!(empty.commit_count, 0);
        assert!(empty.diff.files.is_empty());
        for invalid in ["main", "--all", "refs/tags/topic", "refs/heads/topic~1", "refs/heads/missing"] {
            assert!(log_page(&bin, &repo, ".", None, None, Some(invalid), None, false).await.is_err());
            assert!(compare_branch(&bin, &repo, ".", invalid, "HEAD").await.is_err());
            assert!(compare_branch(&bin, &repo, ".", "HEAD", invalid).await.is_err());
        }
        assert!(compare_branch(&bin, &repo, ".", "HEAD", &tip).await.is_err());
        assert!(compare_branch(&bin, &repo, "../repo", &fork, "HEAD").await.is_err());
        assert_eq!(git(&repo, &["status", "--porcelain", "--branch"]), before);
        assert_eq!(fs::read_to_string(repo.join("file.txt")).unwrap(), "work in progress\n");
    }

    #[tokio::test]
    async fn log_page_handles_empty_repo_and_multi_repo_workspace() {
        let ws = TempDir::new("commits-empty-multi");
        let empty = ws.path.join("empty-repo");
        let active = ws.path.join("active-repo");
        init_repo(&empty);
        init_repo(&active);
        let h1 = commit_file(&active, "a.txt", "1\n", "first commit");
        let bin = resolve_git_bin(None);

        let empty_page = log_page(&bin, &ws.path, "empty-repo", None, None, None, None, false)
            .await
            .unwrap();
        assert_eq!(empty_page.head, None);
        assert_eq!(empty_page.branch, "main");
        assert!(!empty_page.detached);
        assert_eq!(empty_page.unpushed_commits, 0);
        assert!(empty_page.commits.is_empty());
        assert!(!empty_page.has_more);
        assert!(!empty_page.has_earlier);
        assert!(empty_page.has_current_user);
        assert!(!empty_page.has_uncommitted_changes);
        assert!(!empty_page.operation_in_progress);

        let active_page = log_page(&bin, &ws.path, "active-repo", None, None, None, None, false)
            .await
            .unwrap();
        assert_eq!(active_page.head.as_deref(), Some(h1.as_str()));
        assert_eq!(active_page.unpushed_commits, 1);
        assert_eq!(active_page.commits.len(), 1);
        assert!(!active_page.commits[0].pushed);
        assert!(active_page.commits[0].is_head);
        assert!(active_page.commits[0].is_mine);
        assert_eq!(active_page.commits[0].subject, "first commit");
        assert!(active_page.commits[0].parents.is_empty());

        // Untracked file marks has_uncommitted_changes.
        fs::write(active.join("dirty.txt"), "dirty\n").unwrap();
        let dirty_page = log_page(&bin, &ws.path, "active-repo", None, None, None, None, false)
            .await
            .unwrap();
        assert!(dirty_page.has_uncommitted_changes);

        // Traversal is rejected.
        assert!(log_page(&bin, &ws.path, "../escape", None, None, None, None, false)
            .await
            .is_err());
    }

    #[tokio::test]
    async fn log_page_branch_scope_keeps_first_parent_commits_and_merges_and_marks_current_user() {
        let ws = TempDir::new("commits-branch-scope");
        let repo = ws.path.join("repo");
        init_repo(&repo);
        let bin = resolve_git_bin(None);

        // Base commits on main by a teammate.
        git(&repo, &["config", "user.name", "Teammate"]);
        git(&repo, &["config", "user.email", "teammate@example.com"]);
        let base_0 = commit_file(&repo, "base.txt", "v0\n", "base 0");
        git(&repo, &["update-ref", "refs/remotes/origin/main", &base_0]);

        // Create feature branch and switch user identity to current developer.
        git(&repo, &["checkout", "-b", "feat/work"]);
        git(&repo, &["config", "user.name", "Current Dev"]);
        git(&repo, &["config", "user.email", "dev@example.com"]);
        let feat_1 = commit_file(&repo, "feat.txt", "1\n", "feat commit 1");

        // Teammate advances main (simulating stale origin/main while main moves ahead).
        git(&repo, &["checkout", "main"]);
        git(&repo, &["config", "user.name", "Teammate"]);
        git(&repo, &["config", "user.email", "teammate@example.com"]);
        let main_1 = commit_file(&repo, "other.txt", "a\n", "main teammate 1");
        let main_2 = commit_file(&repo, "other.txt", "b\n", "main teammate 2");

        // Back on feat/work: merge main (creates M1), then add two more commits.
        git(&repo, &["checkout", "feat/work"]);
        git(&repo, &["config", "user.name", "Current Dev"]);
        git(&repo, &["config", "user.email", "dev@example.com"]);
        git(&repo, &["merge", "--no-ff", "main", "-m", "merge main into feat"]);
        let merge_1 = git(&repo, &["rev-parse", "HEAD"]).trim().to_string();
        let feat_2 = commit_file(&repo, "feat.txt", "2\n", "feat commit 2");
        let feat_3 = commit_file(&repo, "feat.txt", "3\n", "feat commit 3");

        // Even with only stale origin/main excluded, first-parent keeps [feat_3, feat_2, merge_1, feat_1]
        // and never dumps main_1/main_2 or base_0.
        let excludes = vec!["refs/remotes/origin/main".to_string()];
        for (cwd, rel) in [(&repo, "."), (&ws.path, "repo")] {
            let scoped = log_page(
                &bin,
                cwd,
                rel,
                Some(40),
                Some(0),
                Some("refs/heads/feat/work"),
                Some(&excludes),
                true,
            )
            .await
            .unwrap();
            let hashes: Vec<&str> = scoped.commits.iter().map(|c| c.hash.as_str()).collect();
            assert_eq!(hashes, vec![feat_3.as_str(), feat_2.as_str(), merge_1.as_str(), feat_1.as_str()]);
            assert!(scoped.has_earlier);
            assert!(scoped.has_current_user);
            assert!(scoped.commits.iter().all(|c| c.is_mine));
            assert_eq!(scoped.unpushed_commits, 4);

            // Expanding earlier history returns all commits including teammate's commits with accurate is_mine.
            let full = log_page(
                &bin,
                cwd,
                rel,
                Some(40),
                Some(0),
                Some("refs/heads/feat/work"),
                None,
                false,
            )
            .await
            .unwrap();
            assert!(!full.has_earlier);
            assert!(full.commits.iter().any(|c| c.hash == base_0 && !c.is_mine));
            assert!(full.commits.iter().any(|c| c.hash == main_1 && !c.is_mine));
            assert!(full.commits.iter().any(|c| c.hash == main_2 && !c.is_mine));
            assert!(full.commits.iter().any(|c| c.hash == feat_3 && c.is_mine));
        }

        // Fresh branch pointing at origin/main has 0 scoped commits and has_earlier = true.
        git(&repo, &["branch", "feat/empty", "refs/remotes/origin/main"]);
        let empty_feat = log_page(
            &bin,
            &repo,
            ".",
            Some(40),
            Some(0),
            Some("refs/heads/feat/empty"),
            Some(&excludes),
            true,
        )
        .await
        .unwrap();
        assert!(empty_feat.commits.is_empty());
        assert!(empty_feat.has_earlier);

        // Malformed exclude refs are rejected.
        let bad_exclude = vec!["--all".to_string()];
        assert!(log_page(
            &bin,
            &repo,
            ".",
            Some(10),
            Some(0),
            Some("refs/heads/feat/work"),
            Some(&bad_exclude),
            true,
        )
        .await
        .is_err());
    }

    #[tokio::test]
    async fn log_page_tracks_non_tracking_push_refs_and_pagination() {
        let (ws, _remote, repo) = setup_remote_pair("commits-push-page");
        let bin = resolve_git_bin(None);

        let c1 = commit_file(&repo, "f1.txt", "1\n", "c1");
        let c2 = commit_file(&repo, "f2.txt", "2\n", "c2");
        git(&repo, &["tag", "-a", "v1.0", "-m", "release v1"]);
        git(&repo, &["branch", "alpha"]);
        git(&repo, &["push", "origin", "main:refs/heads/published"]);

        let c3 = commit_file(&repo, "f3.txt", "3\n", "c3");
        fs::write(repo.join("f4.txt"), "4\n").unwrap();
        git(&repo, &["add", "f4.txt"]);
        git(&repo, &["commit", "-m", "c4", "-m", "detailed body line"]);
        let c4 = git(&repo, &["rev-parse", "HEAD"]).trim().to_string();

        // First page of 2
        let p1 = log_page(&bin, &ws.path, "repo", Some(2), Some(0), None, None, false)
            .await
            .unwrap();
        assert_eq!(p1.unpushed_commits, 2);
        assert!(p1.has_more);
        assert_eq!(p1.commits.len(), 2);
        assert_eq!(p1.commits[0].hash, c4);
        assert!(!p1.commits[0].pushed);
        assert!(p1.commits[0].is_head);
        assert_eq!(p1.commits[0].body, "detailed body line");
        assert_eq!(p1.commits[0].author_name, "Test User");
        assert!(p1.commits[0].authored_at_ms > 0);
        // Current branch "main" sorts first among local refs.
        assert_eq!(
            p1.commits[0].refs,
            vec![GitCommitRef {
                name: "main".to_string(),
                kind: "local".to_string(),
            }]
        );
        assert_eq!(p1.commits[1].hash, c3);
        assert!(!p1.commits[1].pushed);
        assert!(!p1.commits[1].is_head);

        // Second page of 2
        let p2 = log_page(&bin, &ws.path, "repo", Some(2), Some(2), None, None, false)
            .await
            .unwrap();
        assert!(!p2.has_more);
        assert_eq!(p2.commits.len(), 2);
        assert_eq!(p2.commits[0].hash, c2);
        assert!(p2.commits[0].pushed);
        assert_eq!(p2.commits[1].hash, c1);
        assert!(p2.commits[1].pushed);
        // Annotated tag v1.0 is peeled onto c2, ordered local -> remote -> tag.
        assert_eq!(
            p2.commits[0].refs,
            vec![
                GitCommitRef {
                    name: "alpha".to_string(),
                    kind: "local".to_string(),
                },
                GitCommitRef {
                    name: "origin/published".to_string(),
                    kind: "remote".to_string(),
                },
                GitCommitRef {
                    name: "v1.0".to_string(),
                    kind: "tag".to_string(),
                },
            ]
        );
        // Remote HEAD symref is excluded.
        git(&repo, &["remote", "set-head", "origin", "published"]);
        let p2_with_sym = log_page(&bin, &ws.path, "repo", Some(2), Some(2), None, None, false)
            .await
            .unwrap();
        assert!(!p2_with_sym.commits[0]
            .refs
            .iter()
            .any(|r| r.name.ends_with("/HEAD")));
    }

    #[tokio::test]
    async fn commit_detail_handles_add_modify_delete_rename_binary_spaces_root_and_merge() {
        let ws = TempDir::new("commits-detail");
        let repo = ws.path.join("app");
        init_repo(&repo);
        let bin = resolve_git_bin(None);

        // Root commit with file containing spaces
        let root_oid = commit_file(&repo, "dir with space/old name.txt", "line1\nline2\n", "root");
        let root_detail = commit_detail(&bin, &ws.path, "app", &root_oid)
            .await
            .unwrap();
        assert_eq!(root_detail.hash, root_oid);
        assert!(root_detail.parents.is_empty());
        assert_eq!(root_detail.total_additions, 2);
        assert_eq!(root_detail.total_deletions, 0);
        assert!(!root_detail.truncated);
        assert_eq!(root_detail.files.len(), 1);
        assert_eq!(root_detail.files[0].status, "added");
        assert_eq!(root_detail.files[0].path, "dir with space/old name.txt");
        assert_eq!(root_detail.files[0].additions, Some(2));
        assert_eq!(root_detail.files[0].deletions, Some(0));

        // Add files to modify/delete/binary in subsequent commit
        commit_file(&repo, "to_delete.txt", "bye\n", "add deletable");
        commit_file(&repo, "mod.txt", "a\nb\n", "add modifiable");

        git(&repo, &["mv", "dir with space/old name.txt", "dir with space/new name.txt"]);
        fs::remove_file(repo.join("to_delete.txt")).unwrap();
        git(&repo, &["rm", "to_delete.txt"]);
        fs::write(repo.join("mod.txt"), "a\nB\nc\n").unwrap();
        fs::write(repo.join("new.txt"), "hello\n").unwrap();
        fs::write(repo.join("image.bin"), [0u8, 1, 2, 3, 4]).unwrap();
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-m", "mixed changes"]);
        let mixed_oid = git(&repo, &["rev-parse", "HEAD"]).trim().to_string();

        let detail = commit_detail(&bin, &ws.path, "app", &mixed_oid)
            .await
            .unwrap();
        assert_eq!(detail.total_additions, 3); // mod (+2) + new (+1)
        assert_eq!(detail.total_deletions, 2); // mod (-1) + to_delete (-1)
        assert!(!detail.truncated);

        let by_path = |p: &str| detail.files.iter().find(|f| f.path == p).unwrap();
        let renamed = by_path("dir with space/new name.txt");
        assert_eq!(renamed.status, "renamed");
        assert_eq!(renamed.old_path.as_deref(), Some("dir with space/old name.txt"));
        assert_eq!(renamed.additions, Some(0));
        assert_eq!(renamed.deletions, Some(0));

        let deleted = by_path("to_delete.txt");
        assert_eq!(deleted.status, "deleted");
        assert_eq!(deleted.additions, Some(0));
        assert_eq!(deleted.deletions, Some(1));

        let modified = by_path("mod.txt");
        assert_eq!(modified.status, "modified");
        assert_eq!(modified.additions, Some(2));
        assert_eq!(modified.deletions, Some(1));

        let added = by_path("new.txt");
        assert_eq!(added.status, "added");
        assert_eq!(added.additions, Some(1));
        assert_eq!(added.deletions, Some(0));

        let binary = by_path("image.bin");
        assert_eq!(binary.status, "added");
        assert_eq!(binary.additions, None);
        assert_eq!(binary.deletions, None);

        // Merge commit diff is computed against first parent.
        git(&repo, &["switch", "-c", "feature"]);
        let feature_oid = commit_file(&repo, "feat.txt", "feat1\nfeat2\n", "feature commit");
        git(&repo, &["update-ref", "refs/remotes/origin/feature", &feature_oid]);
        git(&repo, &["switch", "main"]);
        commit_file(&repo, "main_only.txt", "main\n", "main commit");
        git(&repo, &["merge", "--no-ff", "feature", "-m", "merge feature"]);
        let merge_oid = git(&repo, &["rev-parse", "HEAD"]).trim().to_string();

        let merge_detail = commit_detail(&bin, &ws.path, "app", &merge_oid)
            .await
            .unwrap();
        assert_eq!(merge_detail.parents.len(), 2);
        assert_eq!(merge_detail.files.len(), 1);
        assert_eq!(merge_detail.files[0].path, "feat.txt");
        assert_eq!(merge_detail.total_additions, 2);
        assert_eq!(merge_detail.total_deletions, 0);
        let impact = merge_detail.reset_impact.unwrap();
        assert_eq!(impact.head, merge_oid);
        assert_eq!(impact.target, merge_detail.parents[0]);
        assert_eq!(impact.count, 2);
        assert_eq!(impact.pushed_count, 1);
        let single_repo_detail = commit_detail(&bin, &repo, ".", &merge_oid)
            .await
            .unwrap();
        assert_eq!(single_repo_detail.reset_impact, Some(impact));

        let feature_detail = commit_detail(&bin, &ws.path, "app", &feature_oid)
            .await
            .unwrap();
        let impact = feature_detail.reset_impact.unwrap();
        assert_eq!(impact.target, feature_oid);
        assert_eq!(impact.count, 2);
        assert_eq!(impact.pushed_count, 0);

        // Truncation keeps full totals when files > MAX_DETAIL_FILES.
        for i in 0..(MAX_DETAIL_FILES + 5) {
            fs::write(repo.join(format!("bulk_{i}.txt")), "x\n").unwrap();
        }
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-m", "bulk add"]);
        let bulk_oid = git(&repo, &["rev-parse", "HEAD"]).trim().to_string();
        let bulk_detail = commit_detail(&bin, &ws.path, "app", &bulk_oid)
            .await
            .unwrap();
        assert!(bulk_detail.truncated);
        assert_eq!(bulk_detail.files.len(), MAX_DETAIL_FILES);
        assert_eq!(bulk_detail.total_additions, (MAX_DETAIL_FILES + 5) as u64);
        assert_eq!(bulk_detail.total_deletions, 0);
    }

    #[tokio::test]
    async fn reset_commit_supports_soft_mixed_and_hard_modes() {
        let ws = TempDir::new("commits-reset");
        let repo = ws.path.join("app");
        init_repo(&repo);
        let bin = resolve_git_bin(None);

        let c1 = commit_file(&repo, "a.txt", "1\n", "c1");
        let _c2 = commit_file(&repo, "a.txt", "2\n", "c2");
        let c3 = commit_file(&repo, "a.txt", "3\n", "c3");
        let short_c1 = git(&repo, &["rev-parse", "--short", &c1]).trim().to_string();

        // Soft reset
        let soft_res = reset_commit(&bin, &ws.path, "app", &c1, GitResetMode::Soft, &c3, Some("main"))
            .await
            .unwrap();
        assert!(soft_res.ok);
        assert_eq!(
            soft_res.message,
            format!("已回退 2 个提交至 {short_c1}（保留在暂存区）")
        );
        assert_eq!(git(&repo, &["rev-parse", "HEAD"]).trim(), c1);
        assert_eq!(git(&repo, &["diff", "--cached", "--name-only"]).trim(), "a.txt");
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "3\n");

        // Recommit and test mixed reset
        git(&repo, &["commit", "-m", "recommit"]);
        let c4 = git(&repo, &["rev-parse", "HEAD"]).trim().to_string();
        let mixed_res = reset_commit(&bin, &ws.path, "app", &c1, GitResetMode::Mixed, &c4, Some("main"))
            .await
            .unwrap();
        assert!(mixed_res.ok);
        assert_eq!(
            mixed_res.message,
            format!("已回退 1 个提交至 {short_c1}（保留改动到工作区）")
        );
        assert_eq!(git(&repo, &["diff", "--cached", "--name-only"]).trim(), "");
        assert_eq!(git(&repo, &["diff", "--name-only"]).trim(), "a.txt");
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "3\n");

        // Recommit and test hard reset
        git(&repo, &["add", "a.txt"]);
        git(&repo, &["commit", "-m", "recommit 2"]);
        let c5 = git(&repo, &["rev-parse", "HEAD"]).trim().to_string();
        let hard_res = reset_commit(&bin, &ws.path, "app", &c1, GitResetMode::Hard, &c5, Some("main"))
            .await
            .unwrap();
        assert!(hard_res.ok);
        assert_eq!(
            hard_res.message,
            format!("已回退 1 个提交至 {short_c1}（已丢弃改动）")
        );
        assert_eq!(git(&repo, &["status", "--porcelain"]).trim(), "");
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "1\n");

        // Detached HEAD reset works when expected_branch is None
        let c6 = commit_file(&repo, "b.txt", "b\n", "c6");
        git(&repo, &["checkout", "--detach", &c6]);
        let detached_res = reset_commit(&bin, &ws.path, "app", &c1, GitResetMode::Hard, &c6, None)
            .await
            .unwrap();
        assert!(detached_res.ok);
        assert_eq!(git(&repo, &["rev-parse", "HEAD"]).trim(), c1);
    }

    #[tokio::test]
    async fn revert_commit_succeeds_and_aborts_cleanly_on_conflict() {
        let ws = TempDir::new("commits-revert");
        let repo = ws.path.join("app");
        init_repo(&repo);
        let bin = resolve_git_bin(None);

        let root = commit_file(&repo, "file.txt", "line1\n", "root");
        let middle = commit_file(&repo, "file.txt", "line1\nline2\n", "add line2");
        let tip = commit_file(&repo, "other.txt", "other\n", "add other");

        // Clean revert succeeds
        let ok_res = revert_commit(&bin, &ws.path, "app", &tip, &tip, Some("main"))
            .await
            .unwrap();
        assert!(ok_res.ok, "{}", ok_res.message);
        let short = ok_res.commit_hash.clone().unwrap();
        assert_eq!(ok_res.message, format!("已生成反向提交 ({short})"));
        assert!(!repo.join("other.txt").exists());
        assert_eq!(git(&repo, &["rev-parse", "--short", "HEAD"]).trim(), short);

        // Conflicting revert aborts automatically and leaves no REVERT_HEAD
        let conflict_base = commit_file(&repo, "file.txt", "line1\nline2\nline3\n", "add line3");
        let before_head = conflict_base.clone();
        let before_content = fs::read_to_string(repo.join("file.txt")).unwrap();

        let conflict_res = revert_commit(
            &bin,
            &ws.path,
            "app",
            &middle,
            &before_head,
            Some("main"),
        )
        .await
        .unwrap();
        assert!(!conflict_res.ok);
        assert_eq!(conflict_res.commit_hash, None);
        assert_eq!(
            conflict_res.message,
            "反向提交存在冲突，已自动中止以保持工作区状态，请在终端手动处理"
        );
        assert!(!repo.join(".git/REVERT_HEAD").exists());
        assert_eq!(git(&repo, &["rev-parse", "HEAD"]).trim(), before_head);
        assert_eq!(fs::read_to_string(repo.join("file.txt")).unwrap(), before_content);
        assert_eq!(git(&repo, &["status", "--porcelain"]).trim(), "");

        // Root commit rejected
        let root_err = revert_commit(&bin, &ws.path, "app", &root, &before_head, Some("main"))
            .await
            .unwrap_err();
        assert_eq!(root_err.message, "首次提交不支持反向提交");

        // Merge commit rejected
        git(&repo, &["switch", "-c", "side"]);
        commit_file(&repo, "side.txt", "side\n", "side");
        git(&repo, &["switch", "main"]);
        commit_file(&repo, "main2.txt", "main2\n", "main2");
        git(&repo, &["merge", "--no-ff", "side", "-m", "merge side"]);
        let merge_oid = git(&repo, &["rev-parse", "HEAD"]).trim().to_string();
        let merge_err = revert_commit(&bin, &ws.path, "app", &merge_oid, &merge_oid, Some("main"))
            .await
            .unwrap_err();
        assert_eq!(
            merge_err.message,
            "合并提交暂不支持反向提交，请使用回退或在终端处理"
        );
    }

    #[tokio::test]
    async fn guards_reject_invalid_oid_non_ancestor_stale_state_and_ongoing_merge() {
        let ws = TempDir::new("commits-guards");
        let repo = ws.path.join("app");
        init_repo(&repo);
        let bin = resolve_git_bin(None);

        let c1 = commit_file(&repo, "a.txt", "base\n", "c1");
        git(&repo, &["switch", "-c", "other"]);
        let other_tip = commit_file(&repo, "a.txt", "other\n", "other");
        git(&repo, &["switch", "main"]);
        let main_tip = commit_file(&repo, "a.txt", "main\n", "main");

        // Invalid OID
        assert!(commit_detail(&bin, &ws.path, "app", "not-an-oid")
            .await
            .is_err());
        assert!(reset_commit(
            &bin,
            &ws.path,
            "app",
            "deadbeef",
            GitResetMode::Mixed,
            &main_tip,
            Some("main"),
        )
        .await
        .is_err());

        // Same commit reset rejected
        let same_err = reset_commit(
            &bin,
            &ws.path,
            "app",
            &main_tip,
            GitResetMode::Mixed,
            &main_tip,
            Some("main"),
        )
        .await
        .unwrap_err();
        assert_eq!(same_err.message, "当前已位于该提交，无需回退");

        // Non-ancestor rejected for both reset and revert
        let non_anc_reset = reset_commit(
            &bin,
            &ws.path,
            "app",
            &other_tip,
            GitResetMode::Mixed,
            &main_tip,
            Some("main"),
        )
        .await
        .unwrap_err();
        assert_eq!(non_anc_reset.message, "目标提交不在当前分支历史中");

        let non_anc_revert = revert_commit(
            &bin,
            &ws.path,
            "app",
            &other_tip,
            &main_tip,
            Some("main"),
        )
        .await
        .unwrap_err();
        assert_eq!(non_anc_revert.message, "目标提交不在当前分支历史中");

        // Stale HEAD rejected
        let stale_head = reset_commit(
            &bin,
            &ws.path,
            "app",
            &c1,
            GitResetMode::Mixed,
            &c1,
            Some("main"),
        )
        .await
        .unwrap_err();
        assert_eq!(stale_head.message, "分支或提交状态已变化，请刷新后重试");

        // Branch changed (same OID) rejected
        git(&repo, &["branch", "alias", &main_tip]);
        let wrong_branch = reset_commit(
            &bin,
            &ws.path,
            "app",
            &c1,
            GitResetMode::Mixed,
            &main_tip,
            Some("alias"),
        )
        .await
        .unwrap_err();
        assert_eq!(wrong_branch.message, "分支或提交状态已变化，请刷新后重试");

        // Expected detached while on branch rejected
        let wrong_detached = revert_commit(
            &bin,
            &ws.path,
            "app",
            &main_tip,
            &main_tip,
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(wrong_detached.message, "分支或提交状态已变化，请刷新后重试");

        // Ongoing merge conflict blocks reset & revert and sets operation_in_progress in log_page
        let merge_out = run_git(&bin, &repo, &["merge", "other"], QUERY_TIMEOUT).await;
        assert_ne!(merge_out.exit_code, 0);
        let log_during_merge = log_page(&bin, &ws.path, "app", None, None, None, None, false).await.unwrap();
        assert!(log_during_merge.operation_in_progress);

        let reset_err = reset_commit(
            &bin,
            &ws.path,
            "app",
            &c1,
            GitResetMode::Hard,
            &main_tip,
            Some("main"),
        )
        .await
        .unwrap_err();
        assert_eq!(
            reset_err.message,
            "仓库存在进行中的合并或变基操作，请先完成或中止"
        );
        let revert_err = revert_commit(
            &bin,
            &ws.path,
            "app",
            &main_tip,
            &main_tip,
            Some("main"),
        )
        .await
        .unwrap_err();
        assert_eq!(
            revert_err.message,
            "仓库存在进行中的合并或变基操作，请先完成或中止"
        );
        git(&repo, &["merge", "--abort"]);
    }
}
