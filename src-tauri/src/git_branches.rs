//! Branch inspection, creation, switching and explicit-target pushing.
//!
//! Every mutating call re-validates its inputs inside the repo it targets: refs are
//! passed to git only as validated `refs/heads/...` / `refs/remotes/...` names, remotes
//! only as configured remote names, and never as URLs or option-looking strings.

pub mod merge;

use std::collections::{BTreeMap, HashSet};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::git_ops::{
    discover_repositories, parse_porcelain_v2_status, preferred_remote, resolve_repo_path, run_git,
    DiscoveredRepo, GitError, GitOutput, GitSyncResult,
};
use crate::worktree::WorktreeRepoInfo;

const QUERY_TIMEOUT: Duration = Duration::from_secs(15);
const FETCH_TIMEOUT: Duration = Duration::from_secs(60);
const PUSH_TIMEOUT: Duration = Duration::from_secs(60);
const PREVIEW_COMMITS: usize = 50;
const REFLOG_SCAN_LIMIT: usize = 200;
const REFLOG_TAIL_BYTES: u64 = 4096;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBranchInfo {
    #[serde(flatten)]
    pub repo: WorktreeRepoInfo,
    pub remotes: Vec<String>,
    pub push_remote: Option<String>,
    pub occupied: Vec<String>,
    pub upstream: Option<String>,
    pub default_branches: Vec<String>,
    pub ref_activity_ms: BTreeMap<String, i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCreatePlan {
    pub branch: String,
    pub base_ref: String,
    pub checkout: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitPushTarget {
    pub branch: String,
    pub remote: String,
    pub target: String,
    pub track: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitPreviewCommit {
    pub hash: String,
    pub subject: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitPushPreview {
    pub exists: bool,
    pub count: u32,
    pub commits: Vec<GitPreviewCommit>,
    pub behind: u32,
    pub head: Option<String>,
}

const OP_MARKERS: &[&str] = &[
    "MERGE_HEAD",
    "REBASE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "rebase-merge",
    "rebase-apply",
    "BISECT_START",
];

// Git stderr can echo remote URLs (and tokens embedded in them); drop them from
// messages shown to the user.
fn sanitize(text: &str) -> String {
    text.split_whitespace()
        .map(|tok| {
            if tok.contains("://") || tok.contains('@') && tok.contains(':') {
                "<remote>"
            } else {
                tok
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn message_of(res: &GitOutput, fallback: &str) -> String {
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
        Some(l) => sanitize(&l),
        None => fallback.to_string(),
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

async fn ensure_no_operation(git_bin: &Path, repo: &Path) -> Result<(), GitError> {
    let res = run_git(
        git_bin,
        repo,
        &["rev-parse", "--absolute-git-dir"],
        QUERY_TIMEOUT,
    )
    .await;
    if res.exit_code != 0 {
        return Err(GitError::io(message_of(&res, "无法检查仓库状态")));
    }
    let dir = PathBuf::from(res.stdout_lossy().trim().to_string());
    if OP_MARKERS.iter().any(|marker| dir.join(marker).exists()) {
        return Err(GitError::bad_request(
            "仓库存在进行中的合并或变基操作，请先完成或中止",
        ));
    }
    Ok(())
}

async fn list_remotes(git_bin: &Path, repo: &Path) -> Result<Vec<String>, GitError> {
    let res = run_git(git_bin, repo, &["remote"], QUERY_TIMEOUT).await;
    if res.exit_code != 0 {
        return Err(GitError::io(message_of(&res, "无法读取远程列表")));
    }
    let mut remotes: Vec<String> = res
        .stdout_lossy()
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(String::from)
        .collect();
    remotes.sort();
    Ok(remotes)
}

async fn check_ref_format(git_bin: &Path, repo: &Path, candidate: &str) -> bool {
    run_git(
        git_bin,
        repo,
        &["check-ref-format", candidate],
        QUERY_TIMEOUT,
    )
    .await
    .exit_code
        == 0
}

/// Validates a short branch name: no option-looking prefixes, no `HEAD`, no revision syntax.
async fn validate_branch_name<'a>(
    git_bin: &Path,
    repo: &Path,
    raw: &'a str,
) -> Result<&'a str, GitError> {
    let name = raw.trim();
    if name.is_empty()
        || name == "HEAD"
        || name == "@"
        || name.starts_with('-')
        || name.contains("..")
        || name.bytes().any(|b| {
            matches!(b, b'~' | b'^' | b':' | b'?' | b'*' | b'[')
                || b.is_ascii_control()
        })
    {
        return Err(GitError::bad_request(format!("分支名不合法：{raw}")));
    }
    let candidate = format!("refs/heads/{name}");
    if !check_ref_format(git_bin, repo, &candidate).await {
        return Err(GitError::bad_request(format!("分支名不合法：{raw}")));
    }
    Ok(name)
}

/// Only `refs/heads/...`, `refs/remotes/...` (and `HEAD` where allowed) pass.
pub(crate) async fn validate_ref<'a>(
    git_bin: &Path,
    repo: &Path,
    raw: &'a str,
    allow_head: bool,
) -> Result<&'a str, GitError> {
    let r = raw.trim();
    if allow_head && r == "HEAD" {
        return Ok(r);
    }
    let ok = r.strip_prefix("refs/heads/").or_else(|| r.strip_prefix("refs/remotes/"));
    let Some(rest) = ok else {
        return Err(GitError::bad_request(format!("引用不合法：{raw}")));
    };
    if rest.is_empty()
        || rest == "@"
        || rest.starts_with('-')
        || rest.contains("..")
        || rest.bytes().any(|b| {
            matches!(b, b'~' | b'^' | b':' | b'?' | b'*' | b'[')
                || b.is_ascii_control()
        })
        || !check_ref_format(git_bin, repo, r).await
    {
        return Err(GitError::bad_request(format!("引用不合法：{raw}")));
    }
    Ok(r)
}

async fn validate_remote<'a>(
    git_bin: &Path,
    repo: &Path,
    raw: &'a str,
) -> Result<&'a str, GitError> {
    let name = raw.trim();
    if name.is_empty() || name.starts_with('-') || name.contains("://") || name.contains('@') {
        return Err(GitError::bad_request("远程仓库参数不合法"));
    }
    let remotes = list_remotes(git_bin, repo).await?;
    if remotes.iter().any(|r| r == name) {
        Ok(name)
    } else {
        Err(GitError::bad_request(format!("未配置的远程仓库：{name}")))
    }
}

fn remote_ref_parts(full: &str) -> Option<(&str, &str)> {
    let rest = full.strip_prefix("refs/remotes/")?;
    let (remote, name) = rest.split_once('/')?;
    if remote.is_empty() || name.is_empty() {
        None
    } else {
        Some((remote, name))
    }
}

async fn local_ref_names(git_bin: &Path, repo: &Path) -> Result<Vec<String>, GitError> {
    let res = run_git(
        git_bin,
        repo,
        &["for-each-ref", "--format=%(refname)", "refs/heads"],
        QUERY_TIMEOUT,
    )
    .await;
    if res.exit_code != 0 {
        return Err(GitError::io(message_of(&res, "无法读取本地分支")));
    }
    Ok(res
        .stdout_lossy()
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(String::from)
        .collect())
}

async fn ensure_branch_absent(git_bin: &Path, repo: &Path, branch: &str) -> Result<(), GitError> {
    let target = format!("refs/heads/{branch}");
    for existing in local_ref_names(git_bin, repo).await? {
        if existing == target
            || existing.starts_with(&format!("{target}/"))
            || target.starts_with(&format!("{existing}/"))
        {
            return Err(GitError::bad_request(format!(
                "分支 {branch} 与已有分支冲突"
            )));
        }
    }
    Ok(())
}

async fn ref_exists(git_bin: &Path, repo: &Path, full_ref: &str) -> Result<bool, GitError> {
    let res = run_git(
        git_bin,
        repo,
        &["show-ref", "--verify", "--quiet", full_ref],
        QUERY_TIMEOUT,
    )
    .await;
    match res.exit_code {
        0 => Ok(true),
        1 => Ok(false),
        _ => Err(GitError::io(message_of(&res, "无法检查引用"))),
    }
}

/// Branches checked out in *other* worktrees, as full `refs/heads/...` names.
async fn occupied_branches(git_bin: &Path, repo: &Path) -> Result<Vec<String>, GitError> {
    let res = run_git(
        git_bin,
        repo,
        &[
            "for-each-ref",
            "--format=%(refname)%09%(worktreepath)",
            "refs/heads",
        ],
        QUERY_TIMEOUT,
    )
    .await;
    if res.exit_code != 0 {
        return Err(GitError::io(message_of(&res, "无法读取分支占用")));
    }
    let own = std::fs::canonicalize(repo).unwrap_or_else(|_| repo.to_path_buf());
    let mut occupied = Vec::new();
    for line in res.stdout_lossy().lines() {
        let Some((refname, wt)) = line.split_once('\t') else {
            continue;
        };
        let wt = wt.trim();
        if wt.is_empty() {
            continue;
        }
        let wt_path = std::fs::canonicalize(wt).unwrap_or_else(|_| PathBuf::from(wt));
        if wt_path != own {
            occupied.push(refname.trim().to_string());
        }
    }
    occupied.sort();
    Ok(occupied)
}

fn bump_activity(map: &mut BTreeMap<String, i64>, full_ref: &str, ms: i64) {
    if ms <= 0 {
        return;
    }
    map.entry(full_ref.to_string())
        .and_modify(|cur| {
            if ms > *cur {
                *cur = ms;
            }
        })
        .or_insert(ms);
}

fn parse_reflog_line_unix_secs(line: &str) -> Option<i64> {
    let meta = line.split('\t').next()?.trim();
    let mut iter = meta.split_whitespace().rev();
    let tz = iter.next()?;
    if tz.len() != 5
        || !matches!(tz.as_bytes()[0], b'+' | b'-')
        || !tz[1..].bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let ts: i64 = iter.next()?.parse().ok()?;
    (ts > 0).then_some(ts)
}

fn read_branch_reflog_ts_secs(common_dir: &Path, full_ref: &str) -> Option<i64> {
    let rest = full_ref.strip_prefix("refs/heads/")?;
    if rest.is_empty()
        || rest
            .split('/')
            .any(|seg| seg.is_empty() || seg == "." || seg == ".." || seg.contains('\\'))
    {
        return None;
    }
    let mut path = common_dir.join("logs").join("refs").join("heads");
    for seg in rest.split('/') {
        path.push(seg);
    }
    let mut file = std::fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    if len == 0 {
        return None;
    }
    let start = len.saturating_sub(REFLOG_TAIL_BYTES);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = Vec::with_capacity((len - start) as usize);
    file.read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);
    for line in text.lines().rev() {
        let trimmed = line.trim();
        if !trimmed.is_empty() {
            return parse_reflog_line_unix_secs(trimmed);
        }
    }
    None
}

fn parse_head_reflog_checkout(line: &str) -> Option<(i64, &str, &str)> {
    let (selector, subject) = line.split_once('\t')?;
    let start = selector.find("@{")?;
    let after = &selector[start + 2..];
    let end = after.find('}')?;
    let ts: i64 = after[..end].parse().ok()?;
    if ts <= 0 {
        return None;
    }
    let rest = subject.trim().strip_prefix("checkout: moving from ")?;
    let (from, to) = rest.split_once(" to ")?;
    let from = from.trim();
    let to = to.trim();
    if from.is_empty() || to.is_empty() {
        return None;
    }
    Some((ts, from, to))
}

/// Best-effort per-ref activity timestamps (Unix ms) for sorting and display in the
/// branch switcher. Combines committer dates (all local and remote refs), recent HEAD
/// reflog switch events, and per-branch reflog last updates (creation, commit, merge).
async fn collect_ref_activity_ms(
    git_bin: &Path,
    repo: &Path,
    local_branches: &[String],
    remote_branches: &[String],
) -> BTreeMap<String, i64> {
    let mut activity = BTreeMap::new();
    if local_branches.is_empty() && remote_branches.is_empty() {
        return activity;
    }

    let local_set: HashSet<&str> = local_branches.iter().map(String::as_str).collect();
    let remote_set: HashSet<&str> = remote_branches.iter().map(String::as_str).collect();
    let limit_arg = format!("-n{REFLOG_SCAN_LIMIT}");
    let head_reflog_args = [
        "reflog",
        "--date=unix",
        "--format=%gd%x09%gs",
        limit_arg.as_str(),
        "HEAD",
    ];

    let (refs_res, head_reflog_res, common_dir_res) = tokio::join!(
        run_git(
            git_bin,
            repo,
            &[
                "for-each-ref",
                "--format=%(refname)%09%(committerdate:unix)",
                "refs/heads",
                "refs/remotes",
            ],
            QUERY_TIMEOUT,
        ),
        run_git(git_bin, repo, &head_reflog_args, QUERY_TIMEOUT),
        run_git(
            git_bin,
            repo,
            &["rev-parse", "--git-common-dir"],
            QUERY_TIMEOUT,
        ),
    );

    if refs_res.exit_code == 0 {
        for line in refs_res.stdout_lossy().lines() {
            let Some((refname, ts_raw)) = line.split_once('\t') else {
                continue;
            };
            let refname = refname.trim();
            if !local_set.contains(refname) && !remote_set.contains(refname) {
                continue;
            }
            if let Ok(ts) = ts_raw.trim().parse::<i64>() {
                bump_activity(&mut activity, refname, ts.saturating_mul(1_000));
            }
        }
    }

    if head_reflog_res.exit_code == 0 {
        for (index, line) in head_reflog_res
            .stdout_lossy()
            .lines()
            .take(REFLOG_SCAN_LIMIT)
            .enumerate()
        {
            let Some((ts, from, to)) = parse_head_reflog_checkout(line) else {
                continue;
            };
            // Preserve exact reflog recency order when multiple switches occur in the same second.
            let order_bonus = ((REFLOG_SCAN_LIMIT - index) as i64) * 2;
            let base_ms = ts.saturating_mul(1_000).saturating_add(order_bonus);
            let to_ref = format!("refs/heads/{to}");
            if local_set.contains(to_ref.as_str()) {
                bump_activity(&mut activity, &to_ref, base_ms.saturating_add(1));
            }
            let from_ref = format!("refs/heads/{from}");
            if local_set.contains(from_ref.as_str()) {
                bump_activity(&mut activity, &from_ref, base_ms);
            }
        }
    }

    if common_dir_res.exit_code == 0 {
        let raw_dir = common_dir_res.stdout_lossy();
        let trimmed = raw_dir.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            let common_dir = if p.is_absolute() { p } else { repo.join(p) };
            for full_ref in local_branches {
                if let Some(ts) = read_branch_reflog_ts_secs(&common_dir, full_ref) {
                    bump_activity(&mut activity, full_ref, ts.saturating_mul(1_000));
                }
            }
        }
    }

    activity
}

/// Refreshes exactly one remote branch ref; failure is an error, never a stale fallback.
async fn fetch_remote_branch(
    git_bin: &Path,
    repo: &Path,
    remote: &str,
    name: &str,
) -> Result<(), GitError> {
    validate_remote(git_bin, repo, remote).await?;
    let spec = format!("refs/heads/{name}:refs/remotes/{remote}/{name}");
    let res = run_git(
        git_bin,
        repo,
        &["fetch", "--no-tags", remote, spec.as_str()],
        FETCH_TIMEOUT,
    )
    .await;
    if res.exit_code != 0 {
        return Err(GitError::io(format!(
            "拉取远程分支 {remote}/{name} 失败：{}",
            message_of(&res, "请检查网络后重试")
        )));
    }
    Ok(())
}

async fn resolve_commit(git_bin: &Path, repo: &Path, spec: &str) -> Result<String, GitError> {
    let res = run_git(
        git_bin,
        repo,
        &["rev-parse", "--verify", spec],
        QUERY_TIMEOUT,
    )
    .await;
    if res.exit_code != 0 {
        return Err(GitError::bad_request("无法解析基线提交"));
    }
    let oid = res.stdout_lossy().trim().to_string();
    if oid.is_empty() {
        return Err(GitError::bad_request("无法解析基线提交"));
    }
    Ok(oid)
}

pub async fn info(
    git_bin: &Path,
    cwd: &Path,
    repo_rel_path: &str,
) -> Result<GitBranchInfo, GitError> {
    let abs = checked_repo(cwd, repo_rel_path)?;
    let name = abs
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| repo_rel_path.to_string());
    let base = crate::worktree::repo_info(
        git_bin,
        DiscoveredRepo {
            rel_path: repo_rel_path.to_string(),
            name,
            abs_path: abs.clone(),
        },
    )
    .await;

    let branch_name = if base.current_branch == "HEAD (detached)" {
        ""
    } else {
        base.current_branch.as_str()
    };

    let remotes = list_remotes(git_bin, &abs).await.unwrap_or_default();
    let push_remote = preferred_remote(git_bin, &abs, branch_name, true).await;
    let occupied = occupied_branches(git_bin, &abs).await.unwrap_or_default();

    let upstream = if branch_name.is_empty() {
        None
    } else {
        let res = run_git(
            git_bin,
            &abs,
            &[
                "for-each-ref",
                "--format=%(upstream:short)",
                &format!("refs/heads/{branch_name}"),
            ],
            QUERY_TIMEOUT,
        )
        .await;
        if res.exit_code == 0 {
            let u = res.stdout_lossy().trim().to_string();
            (!u.is_empty()).then_some(u)
        } else {
            None
        }
    };

    let mut default_branches = Vec::new();
    for remote in &remotes {
        let head_ref = format!("refs/remotes/{remote}/HEAD");
        let res = run_git(
            git_bin,
            &abs,
            &["symbolic-ref", "--quiet", &head_ref],
            QUERY_TIMEOUT,
        )
        .await;
        if res.exit_code == 0 {
            let target = res.stdout_lossy().trim().to_string();
            if !target.is_empty() {
                default_branches.push(target);
            }
        }
    }
    default_branches.sort();

    let ref_activity_ms =
        collect_ref_activity_ms(git_bin, &abs, &base.local_branches, &base.remote_branches).await;

    Ok(GitBranchInfo {
        repo: base,
        remotes,
        push_remote,
        occupied,
        upstream,
        default_branches,
        ref_activity_ms,
    })
}

/// Preflights a create plan and returns the exact base commit OID to pin.
/// Mutates nothing except refreshing a remote-tracking base when selected.
pub async fn prepare(
    git_bin: &Path,
    cwd: &Path,
    repo_rel_path: &str,
    plan: GitCreatePlan,
) -> Result<String, GitError> {
    let abs = checked_repo(cwd, repo_rel_path)?;
    ensure_no_operation(git_bin, &abs).await?;
    let branch = validate_branch_name(git_bin, &abs, &plan.branch).await?;
    let base = validate_ref(git_bin, &abs, &plan.base_ref, true).await?;
    ensure_branch_absent(git_bin, &abs, branch).await?;

    if base != "HEAD" {
        if let Some((remote, name)) = remote_ref_parts(base) {
            fetch_remote_branch(git_bin, &abs, remote, name).await?;
        }
    }

    let spec = format!("{base}^{{commit}}");
    let oid = resolve_commit(git_bin, &abs, &spec).await.map_err(|_| {
        GitError::bad_request(format!("不存在基线 {base}"))
    })?;

    if plan.checkout {
        let res = run_git(
            git_bin,
            &abs,
            &["read-tree", "-n", "-m", "-u", "HEAD", oid.as_str()],
            QUERY_TIMEOUT,
        )
        .await;
        if res.exit_code != 0 {
            return Err(GitError::bad_request(format!(
                "本地改动与新分支内容冲突：{}",
                message_of(&res, "请先提交或处理改动")
            )));
        }
    }

    Ok(oid)
}

/// Executes a previously prepared plan. Re-validates everything (no fetch) and pins
/// the pinned OID so a base that moved between prepare and create fails here.
pub async fn create(
    git_bin: &Path,
    cwd: &Path,
    repo_rel_path: &str,
    plan: GitCreatePlan,
    oid: &str,
) -> Result<(), GitError> {
    let abs = checked_repo(cwd, repo_rel_path)?;
    ensure_no_operation(git_bin, &abs).await?;
    let branch = validate_branch_name(git_bin, &abs, &plan.branch).await?;
    let base = validate_ref(git_bin, &abs, &plan.base_ref, true).await?;
    let oid = oid.trim();
    if !matches!(oid.len(), 40 | 64) || !oid.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(GitError::bad_request("基线提交标识不合法"));
    }
    ensure_branch_absent(git_bin, &abs, branch).await?;

    let spec = format!("{base}^{{commit}}");
    let resolved = resolve_commit(git_bin, &abs, &spec).await.map_err(|_| {
        GitError::bad_request(format!("不存在基线 {base}"))
    })?;
    if resolved != oid {
        return Err(GitError::bad_request("基线已变化，请重新创建"));
    }
    let pinned = resolve_commit(git_bin, &abs, &format!("{oid}^{{commit}}")).await?;
    if pinned != oid {
        return Err(GitError::bad_request("基线提交标识不合法"));
    }

    let res = if plan.checkout {
        run_git(
            git_bin,
            &abs,
            &["switch", "--no-track", "-c", branch, oid],
            QUERY_TIMEOUT,
        )
        .await
    } else {
        run_git(
            git_bin,
            &abs,
            &["branch", "--no-track", branch, oid],
            QUERY_TIMEOUT,
        )
        .await
    };
    if res.exit_code != 0 {
        return Err(GitError::io(format!(
            "创建分支失败：{}",
            message_of(&res, "未知错误")
        )));
    }
    Ok(())
}

/// `ref_name` is a full `refs/heads/...` or `refs/remotes/...` ref.
pub async fn switch(
    git_bin: &Path,
    cwd: &Path,
    repo_rel_path: &str,
    ref_name: &str,
) -> Result<(), GitError> {
    let abs = checked_repo(cwd, repo_rel_path)?;
    ensure_no_operation(git_bin, &abs).await?;
    let target = validate_ref(git_bin, &abs, ref_name, false).await?;
    let occupied: HashSet<String> = occupied_branches(git_bin, &abs)
        .await?
        .into_iter()
        .collect();

    if let Some(name) = target.strip_prefix("refs/heads/") {
        if !ref_exists(git_bin, &abs, target).await? {
            return Err(GitError::bad_request(format!("分支 {name} 不存在")));
        }
        if occupied.contains(target) {
            return Err(GitError::bad_request(format!(
                "分支 {name} 已在其他 Worktree 检出"
            )));
        }
        let res = run_git(git_bin, &abs, &["switch", "--no-guess", name], QUERY_TIMEOUT).await;
        if res.exit_code != 0 {
            return Err(GitError::io(format!(
                "切换分支失败：{}",
                message_of(&res, "请先提交或处理本地改动")
            )));
        }
        return Ok(());
    }

    let Some((remote, name)) = remote_ref_parts(target) else {
        return Err(GitError::bad_request(format!("引用不合法：{ref_name}")));
    };
    validate_branch_name(git_bin, &abs, name).await?;
    fetch_remote_branch(git_bin, &abs, remote, name).await?;

    let local = format!("refs/heads/{name}");
    if ref_exists(git_bin, &abs, &local).await? {
        if occupied.contains(&local) {
            return Err(GitError::bad_request(format!(
                "分支 {name} 已在其他 Worktree 检出"
            )));
        }
        let upstream_res = run_git(
            git_bin,
            &abs,
            &["for-each-ref", "--format=%(upstream)", local.as_str()],
            QUERY_TIMEOUT,
        )
        .await;
        let upstream = upstream_res.stdout_lossy().trim().to_string();
        if upstream_res.exit_code != 0 || upstream != target {
            return Err(GitError::bad_request(format!(
                "本地分支 {name} 跟踪的是其他分支，请手动处理"
            )));
        }
        let res = run_git(git_bin, &abs, &["switch", "--no-guess", name], QUERY_TIMEOUT).await;
        if res.exit_code != 0 {
            return Err(GitError::io(format!(
                "切换分支失败：{}",
                message_of(&res, "请先提交或处理本地改动")
            )));
        }
        return Ok(());
    }

    let res = run_git(
        git_bin,
        &abs,
        &["switch", "-c", name, "--track", target],
        QUERY_TIMEOUT,
    )
    .await;
    if res.exit_code != 0 {
        return Err(GitError::io(format!(
            "切换分支失败：{}",
            message_of(&res, "未知错误")
        )));
    }
    Ok(())
}

/// The branch argument must still be the checked-out branch.
async fn require_current(git_bin: &Path, repo: &Path, branch: &str) -> Result<(), GitError> {
    let res = run_git(
        git_bin,
        repo,
        &["symbolic-ref", "--quiet", "HEAD"],
        QUERY_TIMEOUT,
    )
    .await;
    if res.exit_code != 0 || res.stdout_lossy().trim() != format!("refs/heads/{branch}") {
        return Err(GitError::bad_request("分支已变化，请刷新后重试"));
    }
    Ok(())
}

fn parse_commits(out: &GitOutput) -> Vec<GitPreviewCommit> {
    out.stdout_lossy()
        .lines()
        .filter_map(|line| {
            let (hash, subject) = line.split_once('\t')?;
            Some(GitPreviewCommit {
                hash: hash.trim().to_string(),
                subject: subject.trim().to_string(),
            })
        })
        .collect()
}

/// Counts and lists what an explicit `git push` of the current HEAD would send,
/// using only the locally cached remote-tracking refs (the UI labels it as such).
pub async fn push_preview(
    git_bin: &Path,
    cwd: &Path,
    repo_rel_path: &str,
    target: GitPushTarget,
) -> Result<GitPushPreview, GitError> {
    let abs = checked_repo(cwd, repo_rel_path)?;
    let remote = validate_remote(git_bin, &abs, &target.remote).await?;
    let branch = validate_branch_name(git_bin, &abs, &target.branch).await?;
    let target_name = validate_branch_name(git_bin, &abs, &target.target).await?;
    require_current(git_bin, &abs, branch).await?;
    let local = format!("refs/heads/{branch}");
    let head = if ref_exists(git_bin, &abs, &local).await? {
        Some(resolve_commit(git_bin, &abs, &format!("{local}^{{commit}}")).await?)
    } else {
        None
    };

    let target_ref = format!("refs/remotes/{remote}/{target_name}");
    let exists = ref_exists(git_bin, &abs, &target_ref).await?;

    let Some(head) = head else {
        return Ok(GitPushPreview {
            exists,
            count: 0,
            commits: Vec::new(),
            behind: 0,
            head: None,
        });
    };

    if exists {
        let range = format!("{target_ref}...{head}");
        let counts = run_git(
            git_bin,
            &abs,
            &["rev-list", "--left-right", "--count", range.as_str()],
            QUERY_TIMEOUT,
        )
        .await;
        if counts.exit_code != 0 {
            return Err(GitError::io(message_of(&counts, "无法统计待推送提交")));
        }
        let text = counts.stdout_lossy();
        let mut parts = text.split_whitespace();
        let behind: u32 = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0);
        let count: u32 = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0);
        let log = run_git(
            git_bin,
            &abs,
            &[
                "log",
                &format!("--max-count={PREVIEW_COMMITS}"),
                "--format=%h%x09%s",
                format!("{target_ref}..{head}").as_str(),
            ],
            QUERY_TIMEOUT,
        )
        .await;
        let commits = if log.exit_code == 0 {
            parse_commits(&log)
        } else {
            Vec::new()
        };
        Ok(GitPushPreview {
            exists: true,
            count,
            commits,
            behind,
            head: Some(head),
        })
    } else {
        let not_remote = format!("--remotes={remote}");
        let counts = run_git(
            git_bin,
            &abs,
            &["rev-list", "--count", head.as_str(), "--not", not_remote.as_str()],
            QUERY_TIMEOUT,
        )
        .await;
        if counts.exit_code != 0 {
            return Err(GitError::io(message_of(&counts, "无法统计待推送提交")));
        }
        let count: u32 = counts.stdout_lossy().trim().parse().unwrap_or(0);
        let log = run_git(
            git_bin,
            &abs,
            &[
                "log",
                &format!("--max-count={PREVIEW_COMMITS}"),
                "--format=%h%x09%s",
                head.as_str(),
                "--not",
                not_remote.as_str(),
            ],
            QUERY_TIMEOUT,
        )
        .await;
        let commits = if log.exit_code == 0 {
            parse_commits(&log)
        } else {
            Vec::new()
        };
        Ok(GitPushPreview {
            exists: false,
            count,
            commits,
            behind: 0,
            head: Some(head),
        })
    }
}

/// A failed `git push` still prints "To <remote>" on stdout — prefer the rejected /
/// error lines, and translate a non-fast-forward refusal into actionable text.
fn push_output(res: &GitOutput) -> String {
    if res.exit_code == 0 {
        return message_of(res, "Push 完成");
    }
    let stdout = res.stdout_lossy();
    let rejected = res
        .stderr
        .lines()
        .chain(stdout.lines())
        .map(str::trim)
        .any(|l| l.contains("[rejected]") || l.contains("non-fast-forward") || l.contains("fetch first"));
    if rejected {
        return "远程包含本地没有的提交，请先同步后再推送".to_string();
    }
    message_of(res, "Push 失败")
}

/// Pushes `refs/heads/<branch>` to `<remote>/refs/heads/<target>` — an explicit target,
/// never the configured upstream, never forced. `expected_head` may be a full or short
/// hash and must still match the branch tip.
pub async fn push_target(
    git_bin: &Path,
    cwd: &Path,
    repo_rel_path: &str,
    target: GitPushTarget,
    expected_head: &str,
) -> Result<GitSyncResult, GitError> {
    let abs = checked_repo(cwd, repo_rel_path)?;
    ensure_no_operation(git_bin, &abs).await?;
    let remote = validate_remote(git_bin, &abs, &target.remote).await?;
    let branch = validate_branch_name(git_bin, &abs, &target.branch).await?;
    let target_name = validate_branch_name(git_bin, &abs, &target.target).await?;
    require_current(git_bin, &abs, branch).await?;

    let expected = expected_head.trim();
    if expected.len() < 4
        || expected.len() > 64
        || !expected.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(GitError::bad_request("提交标识不合法"));
    }
    let expected_oid = resolve_commit(git_bin, &abs, &format!("{expected}^{{commit}}"))
        .await
        .map_err(|_| GitError::bad_request("无法解析提交标识"))?;

    let local = format!("refs/heads/{branch}");
    if !ref_exists(git_bin, &abs, &local).await? {
        return Err(GitError::bad_request(format!("分支 {branch} 不存在")));
    }
    let head_oid = resolve_commit(git_bin, &abs, &format!("{local}^{{commit}}")).await?;
    if head_oid != expected_oid {
        return Err(GitError::bad_request("分支已在外部更新，请刷新后重试"));
    }

    let refspec = format!("{local}:refs/heads/{target_name}");
    let mut args: Vec<&str> = vec!["push", "--no-follow-tags"];
    if target.track {
        args.push("--set-upstream");
    }
    args.push(remote);
    args.push(refspec.as_str());
    let res = run_git(git_bin, &abs, &args, PUSH_TIMEOUT).await;
    Ok(GitSyncResult {
        ok: res.exit_code == 0,
        output: push_output(&res),
    })
}

/// Total number of files with staged or unstaged changes across the workspace.
/// A path changed in both counts once.
pub async fn changed_count(git_bin: &Path, cwd: &Path) -> Result<usize, GitError> {
    let repos = discover_repositories(cwd, Some(2))?;
    let mut total = 0usize;
    for repo in repos {
        let res = run_git(
            git_bin,
            &repo.abs_path,
            &[
                "--no-optional-locks",
                "status",
                "--porcelain=v2",
                "-z",
                "--untracked-files=all",
            ],
            QUERY_TIMEOUT,
        )
        .await;
        if res.exit_code != 0 {
            continue;
        }
        let parsed = parse_porcelain_v2_status(&res.stdout, &repo.rel_path);
        let paths: HashSet<&str> = parsed
            .staged
            .iter()
            .chain(parsed.unstaged.iter())
            .map(|c| c.path.as_str())
            .collect();
        total += paths.len();
    }
    Ok(total)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git_ops::tests::{git_sync_cmd, init_repo, TempDir};

    fn git_bin() -> PathBuf {
        crate::git_ops::resolve_git_bin(None)
    }

    fn plan(branch: &str, base_ref: &str, checkout: bool) -> GitCreatePlan {
        GitCreatePlan {
            branch: branch.to_string(),
            base_ref: base_ref.to_string(),
            checkout,
        }
    }

    fn target(branch: &str, remote: &str, target: &str, track: bool) -> GitPushTarget {
        GitPushTarget {
            branch: branch.to_string(),
            remote: remote.to_string(),
            target: target.to_string(),
            track,
        }
    }

    pub(super) fn setup_repo_with_remote() -> (TempDir, TempDir, PathBuf) {
        let ws = TempDir::new("branches");
        let remote_dir = TempDir::new("branches-remote");
        let bare = remote_dir.path.join("remote.git");
        git_sync_cmd(&remote_dir.path, &["init", "--bare", "-b", "main", "remote.git"]);
        let repo = ws.path.join("repo");
        init_repo(&repo);
        git_sync_cmd(&repo, &["remote", "add", "origin", bare.to_str().unwrap()]);
        std::fs::write(repo.join("a.txt"), "v1\n").unwrap();
        git_sync_cmd(&repo, &["add", "a.txt"]);
        git_sync_cmd(&repo, &["commit", "-m", "v1"]);
        git_sync_cmd(&repo, &["push", "-u", "origin", "main"]);
        git_sync_cmd(&repo, &["remote", "set-head", "origin", "main"]);
        (ws, remote_dir, repo)
    }

    #[tokio::test]
    async fn branches_info_lists_refs_remotes_and_push_remote() {
        let (ws, _r, repo) = setup_repo_with_remote();
        let bin = git_bin();
        git_sync_cmd(&repo, &["branch", "feat/x"]);
        let info = info(&bin, &ws.path, "repo").await.unwrap();
        assert_eq!(info.repo.rel_path, "repo");
        assert_eq!(info.repo.current_branch, "main");
        assert!(info
            .repo
            .local_branches
            .iter()
            .any(|r| r == "refs/heads/feat/x"));
        assert!(info
            .repo
            .remote_branches
            .iter()
            .any(|r| r == "refs/remotes/origin/main"));
        assert_eq!(info.remotes, vec!["origin".to_string()]);
        assert_eq!(info.push_remote.as_deref(), Some("origin"));
        assert_eq!(info.upstream.as_deref(), Some("origin/main"));
        assert_eq!(
            info.default_branches,
            vec!["refs/remotes/origin/main".to_string()]
        );
        assert!(info.occupied.is_empty());
    }

    #[tokio::test]
    async fn prepare_and_create_at_independent_base_without_upstream() {
        let (ws, _r, repo) = setup_repo_with_remote();
        let bin = git_bin();
        std::fs::write(repo.join("b.txt"), "other\n").unwrap();
        git_sync_cmd(&repo, &["checkout", "-b", "topic"]);
        git_sync_cmd(&repo, &["add", "b.txt"]);
        git_sync_cmd(&repo, &["commit", "-m", "topic"]);
        git_sync_cmd(&repo, &["switch", "main"]);

        // Base is a local branch that moved after 'main'; created branch must pin it
        // and must not get an upstream.
        let oid = prepare(
            &bin,
            &ws.path,
            "repo",
            plan("new-branch", "refs/heads/topic", true),
        )
        .await
        .unwrap();
        create(
            &bin,
            &ws.path,
            "repo",
            plan("new-branch", "refs/heads/topic", true),
            &oid,
        )
        .await
        .unwrap();

        assert_eq!(
            git_sync_cmd(&repo, &["rev-parse", "--abbrev-ref", "HEAD"]).trim(),
            "new-branch"
        );
        assert_eq!(
            git_sync_cmd(&repo, &["rev-parse", "HEAD"]).trim(),
            git_sync_cmd(&repo, &["rev-parse", "topic"]).trim()
        );
        // No upstream configured.
        let out = std::process::Command::new("git")
            .args(["rev-parse", "--abbrev-ref", "new-branch@{upstream}"])
            .current_dir(&repo)
            .output()
            .unwrap();
        assert!(!out.status.success());
        // The unselected base branch is untouched.
        assert_eq!(
            git_sync_cmd(&repo, &["rev-parse", "main"]).trim(),
            git_sync_cmd(&repo, &["rev-parse", "origin/main"]).trim()
        );
    }

    #[tokio::test]
    async fn prepare_rejects_existing_branch_and_dirty_conflict() {
        let (ws, _r, repo) = setup_repo_with_remote();
        let bin = git_bin();
        let err = prepare(&bin, &ws.path, "repo", plan("main", "refs/heads/main", false))
            .await
            .unwrap_err();
        assert_eq!(err.code, "bad_request");

        // Diverging base + local edit to a differing file must fail the read-tree
        // preflight and leave the working edit intact.
        git_sync_cmd(&repo, &["checkout", "-b", "diverge"]);
        std::fs::write(repo.join("a.txt"), "v2\n").unwrap();
        git_sync_cmd(&repo, &["commit", "-am", "v2"]);
        git_sync_cmd(&repo, &["switch", "main"]);
        std::fs::write(repo.join("a.txt"), "local edit\n").unwrap();

        let err = prepare(&bin, &ws.path, "repo", plan("nb", "refs/heads/diverge", true))
            .await
            .unwrap_err();
        assert_eq!(err.code, "bad_request");
        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "local edit\n");
        assert_eq!(
            git_sync_cmd(&repo, &["rev-parse", "--abbrev-ref", "HEAD"]).trim(),
            "main"
        );

        // Without checkout the same base is fine.
        let oid = prepare(&bin, &ws.path, "repo", plan("nb", "refs/heads/diverge", false))
            .await
            .unwrap();
        assert_eq!(oid, git_sync_cmd(&repo, &["rev-parse", "diverge"]).trim());
    }

    #[tokio::test]
    async fn switch_remote_branch_creates_tracking_local() {
        let (ws, _r, repo) = setup_repo_with_remote();
        let bin = git_bin();
        // Add a remote-only branch on origin.
        git_sync_cmd(&repo, &["push", "origin", "main:refs/heads/feature-remote"]);
        git_sync_cmd(&repo, &["fetch", "--no-tags", "origin"]);

        switch(
            &bin,
            &ws.path,
            "repo",
            "refs/remotes/origin/feature-remote",
        )
        .await
        .unwrap();
        assert_eq!(
            git_sync_cmd(&repo, &["rev-parse", "--abbrev-ref", "HEAD"]).trim(),
            "feature-remote"
        );
        assert_eq!(
            git_sync_cmd(&repo, &["config", "branch.feature-remote.remote"]).trim(),
            "origin"
        );

        // Switching back to a local branch works.
        switch(&bin, &ws.path, "repo", "refs/heads/main").await.unwrap();
        assert_eq!(
            git_sync_cmd(&repo, &["rev-parse", "--abbrev-ref", "HEAD"]).trim(),
            "main"
        );
        // Existing tracked local for the remote ref switches to it instead of repointing.
        switch(
            &bin,
            &ws.path,
            "repo",
            "refs/remotes/origin/feature-remote",
        )
        .await
        .unwrap();
        assert_eq!(
            git_sync_cmd(&repo, &["rev-parse", "--abbrev-ref", "HEAD"]).trim(),
            "feature-remote"
        );
    }

    #[tokio::test]
    async fn push_to_new_and_renamed_remote_targets() {
        let (ws, remote_dir, repo) = setup_repo_with_remote();
        let bin = git_bin();
        let bare = remote_dir.path.join("remote.git");

        // Push current branch under the same name: remote gains origin's ref, no force.
        let head = git_sync_cmd(&repo, &["rev-parse", "HEAD"]).trim().to_string();
        let res = push_target(
            &bin,
            &ws.path,
            "repo",
            target("main", "origin", "main", false),
            &head,
        )
        .await
        .unwrap();
        assert!(res.ok, "{}", res.output);

        // Push under a different name without tracking: remote ref created, no
        // branch.<name>.* config added.
        std::fs::write(repo.join("c.txt"), "more\n").unwrap();
        git_sync_cmd(&repo, &["add", "c.txt"]);
        git_sync_cmd(&repo, &["commit", "-m", "v2"]);
        let head = git_sync_cmd(&repo, &["rev-parse", "HEAD"]).trim().to_string();
        let res = push_target(
            &bin,
            &ws.path,
            "repo",
            target("main", "origin", "release-1", false),
            &head,
        )
        .await
        .unwrap();
        assert!(res.ok, "{}", res.output);
        assert_eq!(
            git_sync_cmd(&bare, &["rev-parse", "refs/heads/release-1"]).trim(),
            head
        );
        let cfg = git_sync_cmd(&repo, &["config", "--get", "branch.main.merge"]);
        assert_eq!(cfg.trim(), "refs/heads/main"); // unchanged upstream

        // Stale expected head is rejected.
        let stale = push_target(
            &bin,
            &ws.path,
            "repo",
            target("main", "origin", "release-2", false),
            "deadbeef",
        )
        .await;
        assert!(stale.is_err());
    }

    #[tokio::test]
    async fn preview_on_unborn_branch_reports_no_head() {
        let ws = TempDir::new("branches-unborn");
        let remote_dir = TempDir::new("branches-unborn-remote");
        git_sync_cmd(&remote_dir.path, &["init", "--bare", "-b", "main", "remote.git"]);
        let repo = ws.path.join("repo");
        init_repo(&repo);
        git_sync_cmd(
            &repo,
            &[
                "remote",
                "add",
                "origin",
                remote_dir.path.join("remote.git").to_str().unwrap(),
            ],
        );
        let bin = git_bin();
        let preview = push_preview(
            &bin,
            &ws.path,
            "repo",
            target("main", "origin", "main", false),
        )
        .await
        .unwrap();
        assert!(!preview.exists);
        assert_eq!(preview.count, 0);
        assert_eq!(preview.head, None);
    }

    #[tokio::test]
    async fn preview_counts_and_lists_commits_for_existing_target() {
        let (ws, _r, repo) = setup_repo_with_remote();
        let bin = git_bin();
        std::fs::write(repo.join("n1.txt"), "1\n").unwrap();
        git_sync_cmd(&repo, &["add", "n1.txt"]);
        git_sync_cmd(&repo, &["commit", "-m", "add n1"]);
        std::fs::write(repo.join("n2.txt"), "2\n").unwrap();
        git_sync_cmd(&repo, &["add", "n2.txt"]);
        git_sync_cmd(&repo, &["commit", "-m", "add n2"]);

        let preview = push_preview(
            &bin,
            &ws.path,
            "repo",
            target("main", "origin", "main", false),
        )
        .await
        .unwrap();
        assert!(preview.exists);
        assert_eq!(preview.count, 2);
        assert_eq!(preview.behind, 0);
        assert_eq!(
            preview.head.as_deref(),
            Some(git_sync_cmd(&repo, &["rev-parse", "HEAD"]).trim())
        );
        let subjects: Vec<&str> = preview.commits.iter().map(|c| c.subject.as_str()).collect();
        assert_eq!(subjects, vec!["add n2", "add n1"]);
    }

    #[tokio::test]
    async fn push_rejects_after_checking_out_other_branch_at_same_oid() {
        let (ws, _r, repo) = setup_repo_with_remote();
        let bin = git_bin();
        git_sync_cmd(&repo, &["branch", "other"]);
        git_sync_cmd(&repo, &["switch", "other"]);
        let head = git_sync_cmd(&repo, &["rev-parse", "HEAD"]).trim().to_string();
        // Same commit, but HEAD is no longer the branch being pushed.
        let err = push_target(
            &bin,
            &ws.path,
            "repo",
            target("main", "origin", "main", false),
            &head,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "bad_request");
        let err = push_preview(
            &bin,
            &ws.path,
            "repo",
            target("main", "origin", "main", false),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "bad_request");
    }

    #[tokio::test]
    async fn create_from_remote_base_does_not_track() {
        let (ws, _r, repo) = setup_repo_with_remote();
        let bin = git_bin();
        git_sync_cmd(&repo, &["push", "origin", "main:refs/heads/upstream-only"]);
        let oid = prepare(
            &bin,
            &ws.path,
            "repo",
            plan("from-remote", "refs/remotes/origin/upstream-only", true),
        )
        .await
        .unwrap();
        create(
            &bin,
            &ws.path,
            "repo",
            plan("from-remote", "refs/remotes/origin/upstream-only", true),
            &oid,
        )
        .await
        .unwrap();
        assert_eq!(
            git_sync_cmd(&repo, &["rev-parse", "--abbrev-ref", "HEAD"]).trim(),
            "from-remote"
        );
        let out = std::process::Command::new("git")
            .args(["rev-parse", "--abbrev-ref", "from-remote@{upstream}"])
            .current_dir(&repo)
            .output()
            .unwrap();
        assert!(!out.status.success());
    }

    #[tokio::test]
    async fn rejects_invalid_refs_and_unconfigured_remote() {
        let (ws, _r, _repo) = setup_repo_with_remote();
        let bin = git_bin();
        for bad in [
            "main",
            "origin/main",
            "refs/tags/v1",
            "--help",
            "refs/heads/../x",
        ] {
            assert!(
                switch(&bin, &ws.path, "repo", bad).await.is_err(),
                "switch {bad}"
            );
            assert!(
                prepare(&bin, &ws.path, "repo", plan("nb", bad, false))
                    .await
                    .is_err(),
                "prepare base {bad}"
            );
        }
        for bad_branch in ["-f", "HEAD", "@", "a..b", "x@{y}"] {
            assert!(
                prepare(&bin, &ws.path, "repo", plan(bad_branch, "HEAD", false))
                    .await
                    .is_err(),
                "branch {bad_branch}"
            );
        }
        // '@' alone in a name is legal (dependabot-style names).
        assert!(
            prepare(&bin, &ws.path, "repo", plan("deps/pkg@1", "HEAD", false))
                .await
                .is_ok()
        );
        assert!(
            push_target(
                &bin,
                &ws.path,
                "repo",
                target("main", "https://example.com/x.git", "main", false),
                "abcdef",
            )
            .await
            .is_err()
        );
        assert!(
            push_target(
                &bin,
                &ws.path,
                "repo",
                target("main", "nonexistent", "main", false),
                "abcdef",
            )
            .await
            .is_err()
        );
    }

    #[tokio::test]
    async fn changed_count_dedupes_staged_and_unstaged_paths() {
        let ws = TempDir::new("changed-count");
        let repo = ws.path.join("repo");
        init_repo(&repo);
        std::fs::write(repo.join("a.txt"), "1\n").unwrap();
        std::fs::write(repo.join("b.txt"), "1\n").unwrap();
        git_sync_cmd(&repo, &["add", "."]);
        git_sync_cmd(&repo, &["commit", "-m", "init"]);

        // a.txt: staged + unstaged (counted once); b.txt: unstaged; c.txt: untracked.
        std::fs::write(repo.join("a.txt"), "staged\n").unwrap();
        git_sync_cmd(&repo, &["add", "a.txt"]);
        std::fs::write(repo.join("a.txt"), "staged+unstaged\n").unwrap();
        std::fs::write(repo.join("b.txt"), "changed\n").unwrap();
        std::fs::write(repo.join("c.txt"), "new\n").unwrap();

        let bin = git_bin();
        let count = changed_count(&bin, &ws.path).await.unwrap();
        assert_eq!(count, 3);
    }

    fn git_with_date(dir: &Path, args: &[&str], iso_date: &str) {
        let out = std::process::Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_AUTHOR_DATE", iso_date)
            .env("GIT_COMMITTER_DATE", iso_date)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    #[tokio::test]
    async fn ref_activity_tracks_switches_creations_and_remote_commits() {
        let (ws, _r, repo) = setup_repo_with_remote();
        let bin = git_bin();

        // Create two historical branches with distinct committer dates and clear their reflogs
        // so only their committer dates remain before user activity.
        git_sync_cmd(&repo, &["checkout", "-b", "feat/ancient"]);
        std::fs::write(repo.join("ancient.txt"), "1\n").unwrap();
        git_sync_cmd(&repo, &["add", "ancient.txt"]);
        git_with_date(&repo, &["commit", "-m", "ancient"], "2022-01-01T00:00:00Z");

        git_sync_cmd(&repo, &["checkout", "-b", "feat/mid", "main"]);
        std::fs::write(repo.join("mid.txt"), "1\n").unwrap();
        git_sync_cmd(&repo, &["add", "mid.txt"]);
        git_with_date(&repo, &["commit", "-m", "mid"], "2024-06-01T00:00:00Z");

        // Push both as remote branches so remote committer dates differ.
        git_sync_cmd(&repo, &["push", "origin", "feat/ancient:refs/heads/remote-old"]);
        git_sync_cmd(&repo, &["push", "origin", "feat/mid:refs/heads/remote-new"]);
        git_sync_cmd(&repo, &["fetch", "--no-tags", "origin"]);

        // Return to main and expire reflogs to simulate a quiet baseline where
        // feat/mid (2024) has a newer committer date than feat/ancient (2022).
        git_sync_cmd(&repo, &["switch", "main"]);
        git_sync_cmd(&repo, &["reflog", "expire", "--expire=now", "--all"]);

        // Now switch to feat/ancient (older commit) and back to main.
        git_sync_cmd(&repo, &["switch", "feat/ancient"]);
        git_sync_cmd(&repo, &["switch", "main"]);

        // Also create a branch without checking it out, based on the older commit.
        git_sync_cmd(&repo, &["branch", "feat/created-only", "feat/mid"]);

        let branch_info = info(&bin, &ws.path, "repo").await.unwrap();
        let act = &branch_info.ref_activity_ms;

        let ancient_ms = act["refs/heads/feat/ancient"];
        let mid_ms = act["refs/heads/feat/mid"];
        let created_ms = act["refs/heads/feat/created-only"];
        assert_eq!(mid_ms, 1_717_200_000_000);
        assert!(
            ancient_ms > mid_ms,
            "recently switched branch ({ancient_ms}) should outrank older untouched branch ({mid_ms})"
        );
        assert!(
            created_ms > mid_ms,
            "newly created non-checkout branch ({created_ms}) should outrank its base commit ({mid_ms})"
        );

        let remote_new_ms = act["refs/remotes/origin/remote-new"];
        let remote_old_ms = act["refs/remotes/origin/remote-old"];
        assert!(
            remote_new_ms > remote_old_ms,
            "newer remote branch ({remote_new_ms}) should outrank older remote branch ({remote_old_ms})"
        );
        assert!(!act.contains_key("refs/remotes/origin/HEAD"));
    }

    #[tokio::test]
    async fn ref_activity_preserves_same_second_switch_order() {
        let (ws, _r, repo) = setup_repo_with_remote();
        let bin = git_bin();
        git_sync_cmd(&repo, &["branch", "feat/first"]);
        git_sync_cmd(&repo, &["branch", "feat/second"]);
        git_sync_cmd(&repo, &["switch", "feat/first"]);
        git_sync_cmd(&repo, &["switch", "feat/second"]);
        git_sync_cmd(&repo, &["switch", "main"]);

        let branch_info = info(&bin, &ws.path, "repo").await.unwrap();
        let act = &branch_info.ref_activity_ms;
        assert!(
            act["refs/heads/feat/second"] > act["refs/heads/feat/first"],
            "most recently left branch should rank ahead of earlier switch"
        );
    }

    #[test]
    fn parse_reflog_helpers_handle_valid_and_malformed_lines() {
        assert_eq!(
            parse_reflog_line_unix_secs(
                "00000000 11111111 Dev User <dev@example.com> 1700000123 +0800\tbranch: Created from HEAD"
            ),
            Some(1_700_000_123)
        );
        assert_eq!(parse_reflog_line_unix_secs("malformed line"), None);
        assert_eq!(
            parse_head_reflog_checkout(
                "HEAD@{1700000456}\tcheckout: moving from feat/a to main"
            ),
            Some((1_700_000_456, "feat/a", "main"))
        );
        assert_eq!(
            parse_head_reflog_checkout("HEAD@{1700000456}\tcommit: some message"),
            None
        );
    }
}
