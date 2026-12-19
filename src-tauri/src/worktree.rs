//! Helm-owned Git worktree "spaces": `<cwd>/.worktree/<name>/` checkouts created with
//! `git worktree add`, listed in candidates, and removed again by Helm — never via the
//! Claude CLI's `--worktree` flag.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::task::JoinSet;

use crate::git_ops::{discover_repositories, preferred_remote, run_git, DiscoveredRepo, GitError, GitOutput};

const QUERY_TIMEOUT: Duration = Duration::from_secs(15);
const WORKTREE_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_SPACE_NAME_CHARS: usize = 80;
const SHARED_ENTRY_ALLOWLIST: &[&str] =
    &["AGENTS.md", "CLAUDE.md", "GEMINI.md", ".agents", ".claude"];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRepoInfo {
    pub rel_path: String,
    pub name: String,
    pub current_branch: String,
    pub default_base: Option<String>,
    pub remote_branches: Vec<String>,
    pub local_branches: Vec<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeCandidates {
    pub cwd: String,
    pub single_repo: bool,
    pub repos: Vec<WorktreeRepoInfo>,
    pub shared_entries: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRepoSelection {
    pub rel_path: String,
    pub base_ref: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeCreateArgs {
    pub cwd: String,
    pub name: String,
    pub branch: String,
    pub repos: Vec<WorktreeRepoSelection>,
    pub fetch: bool,
    pub shared_entries: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeCreatedRepo {
    pub rel_path: String,
    pub base_ref: String,
    pub head: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeCreateResult {
    pub path: String,
    pub name: String,
    pub branch: String,
    pub repos: Vec<WorktreeCreatedRepo>,
    pub linked: Vec<String>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRepoStatus {
    pub rel_path: String,
    pub exists: bool,
    pub changed_files: usize,
    pub unpushed_commits: usize,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRemoveArgs {
    pub cwd: String,
    pub name: String,
    pub branch: String,
    pub repos: Vec<String>,
    pub delete_branch: bool,
    pub force: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRemoveResult {
    pub removed_dir: bool,
    pub warnings: Vec<String>,
}

fn space_dir(cwd: &Path, name: &str) -> PathBuf {
    cwd.join(".worktree").join(name)
}

fn is_single_repo(cwd: &Path) -> bool {
    cwd.join(".git").exists()
}

fn worktree_target(cwd: &Path, name: &str, single: bool, rel_path: &str) -> PathBuf {
    let space = space_dir(cwd, name);
    if single {
        space
    } else {
        space.join(rel_path)
    }
}

/// Validates a stored/UI-supplied repo rel_path before it is joined onto a base dir.
fn check_rel_path(rel_path: &str) -> Result<(), GitError> {
    if rel_path == "." {
        return Ok(());
    }
    let p = Path::new(rel_path);
    if p.is_absolute()
        || rel_path
            .split('/')
            .any(|seg| seg.is_empty() || seg == ".." || seg == ".")
    {
        return Err(GitError::bad_request(format!("非法仓库路径：{rel_path}")));
    }
    Ok(())
}

fn main_repo_path(cwd: &Path, rel_path: &str) -> Result<PathBuf, GitError> {
    check_rel_path(rel_path)?;
    if rel_path == "." {
        Ok(cwd.to_path_buf())
    } else {
        Ok(cwd.join(rel_path))
    }
}

fn display_ref(full_ref: &str) -> &str {
    full_ref
        .strip_prefix("refs/remotes/")
        .or_else(|| full_ref.strip_prefix("refs/heads/"))
        .unwrap_or(full_ref)
}

fn first_stderr_line(res: &GitOutput) -> String {
    res.stderr
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("")
        .to_string()
}

fn git_message(res: &GitOutput, fallback: &str) -> String {
    let line = first_stderr_line(res);
    if !line.is_empty() {
        return line;
    }
    let out = res.stdout_lossy();
    let line = out.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("");
    if !line.is_empty() {
        return line.to_string();
    }
    fallback.to_string()
}

fn sorted_ref_list(res: &GitOutput, drop_head_suffix: bool) -> Vec<String> {
    let mut refs: Vec<String> = res
        .stdout_lossy()
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .filter(|l| !(drop_head_suffix && l.ends_with("/HEAD")))
        .map(str::to_string)
        .collect();
    refs.sort();
    refs
}

pub fn validate_space_name(name: &str) -> Result<&str, GitError> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(GitError::bad_request("空间名称不能为空"));
    }
    if trimmed.chars().count() > MAX_SPACE_NAME_CHARS {
        return Err(GitError::bad_request("空间名称过长（最多 80 个字符）"));
    }
    if trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains("..") {
        return Err(GitError::bad_request("空间名称不能包含路径分隔符或 .."));
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err(GitError::bad_request("空间名称包含非法字符"));
    }
    if trimmed.starts_with('-') || trimmed.starts_with('.') {
        return Err(GitError::bad_request("空间名称不能以 - 或 . 开头"));
    }
    Ok(trimmed)
}

/// Strips Helm-owned `/.worktree/<name>(/...)?` segments from a POSIX absolute path
/// so callers attribute worktree checkouts (including multi-repo subpaths and deleted
/// spaces) to their parent workspace. Matches `resolveProjectLocation` in `sidebar-order.ts`.
pub(crate) fn parent_workspace_cwd(cwd: &str) -> &str {
    let mut current = cwd;
    while current.starts_with('/') {
        let Some((parent, rest)) = current.rsplit_once("/.worktree/") else {
            break;
        };
        let space_name = rest.split('/').next().unwrap_or(rest);
        if validate_space_name(space_name).is_err() {
            break;
        }
        current = if parent.is_empty() { "/" } else { parent };
    }
    current
}

pub(crate) async fn repo_info(git_bin: &Path, repo: DiscoveredRepo) -> WorktreeRepoInfo {
    let branch_res = run_git(
        git_bin,
        &repo.abs_path,
        &["symbolic-ref", "--quiet", "--short", "HEAD"],
        QUERY_TIMEOUT,
    )
    .await;
    let current_branch = if branch_res.exit_code == 0 {
        let b = branch_res.stdout_lossy();
        let b = b.trim();
        if b.is_empty() {
            "HEAD (detached)".to_string()
        } else {
            b.to_string()
        }
    } else {
        "HEAD (detached)".to_string()
    };

    let remote_res = run_git(
        git_bin,
        &repo.abs_path,
        &["for-each-ref", "--format=%(refname)", "refs/remotes"],
        QUERY_TIMEOUT,
    )
    .await;
    let local_res = run_git(
        git_bin,
        &repo.abs_path,
        &["for-each-ref", "--format=%(refname)", "refs/heads"],
        QUERY_TIMEOUT,
    )
    .await;

    let mut error = None;
    if remote_res.exit_code != 0 {
        error = Some(git_message(&remote_res, "无法读取远程分支"));
    } else if local_res.exit_code != 0 {
        error = Some(git_message(&local_res, "无法读取本地分支"));
    }
    let remote_branches = sorted_ref_list(&remote_res, true);
    let local_branches = sorted_ref_list(&local_res, false);

    let branch_name = if current_branch == "HEAD (detached)" { "" } else { current_branch.as_str() };
    let head_res = match preferred_remote(git_bin, &repo.abs_path, branch_name, false).await {
        Some(remote) => {
            let head_ref = format!("refs/remotes/{remote}/HEAD");
            run_git(git_bin, &repo.abs_path, &["symbolic-ref", "--quiet", &head_ref], QUERY_TIMEOUT).await
        }
        None => GitOutput { stdout: Vec::new(), stderr: String::new(), exit_code: 1 },
    };
    let default_base = if head_res.exit_code == 0 {
        let base = head_res.stdout_lossy();
        let base = base.trim().to_string();
        if remote_branches.iter().any(|r| r == &base) {
            Some(base)
        } else {
            None
        }
    } else {
        None
    };

    WorktreeRepoInfo {
        rel_path: repo.rel_path,
        name: repo.name,
        current_branch,
        default_base,
        remote_branches,
        local_branches,
        error,
    }
}

pub async fn list_candidates(
    git_bin: &Path,
    cwd: &Path,
) -> Result<WorktreeCandidates, GitError> {
    let single = is_single_repo(cwd);
    let discovered = discover_repositories(cwd, Some(2))?;

    let mut set = JoinSet::new();
    for repo in discovered {
        let bin = git_bin.to_path_buf();
        set.spawn(async move { repo_info(&bin, repo).await });
    }
    let mut repos = Vec::new();
    while let Some(joined) = set.join_next().await {
        if let Ok(info) = joined {
            repos.push(info);
        }
    }
    repos.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));

    let shared_entries = if single {
        Vec::new()
    } else {
        SHARED_ENTRY_ALLOWLIST
            .iter()
            .filter(|entry| cwd.join(entry).exists())
            .map(|entry| entry.to_string())
            .collect()
    };

    Ok(WorktreeCandidates {
        cwd: cwd.to_string_lossy().into_owned(),
        single_repo: single,
        repos,
        shared_entries,
    })
}

fn remote_of_ref(base_ref: &str) -> Option<&str> {
    let rest = base_ref.strip_prefix("refs/remotes/")?;
    let remote = rest.split('/').next()?;
    if remote.is_empty() {
        None
    } else {
        Some(remote)
    }
}

async fn rollback_created(
    git_bin: &Path,
    created: &[(PathBuf, PathBuf)],
    branch: &str,
    space: &Path,
) {
    for (repo_abs, target) in created.iter().rev() {
        let target_str = target.to_string_lossy().into_owned();
        let _ = run_git(
            git_bin,
            repo_abs,
            &["worktree", "remove", "--force", target_str.as_str()],
            WORKTREE_TIMEOUT,
        )
        .await;
        let _ = run_git(
            git_bin,
            repo_abs,
            &["branch", "-D", branch],
            QUERY_TIMEOUT,
        )
        .await;
    }
    let mut dirs: Vec<PathBuf> = Vec::new();
    for (_, target) in created {
        for anc in target.ancestors() {
            if !anc.starts_with(space) {
                break;
            }
            dirs.push(anc.to_path_buf());
        }
    }
    dirs.push(space.to_path_buf());
    dirs.sort_by_key(|p| std::cmp::Reverse(p.components().count()));
    dirs.dedup();
    for dir in dirs {
        let _ = std::fs::remove_dir(&dir);
    }
}

async fn ensure_worktree_exclude(git_bin: &Path, repo_abs: &Path) -> Result<(), String> {
    let res = run_git(
        git_bin,
        repo_abs,
        &["rev-parse", "--git-common-dir"],
        QUERY_TIMEOUT,
    )
    .await;
    if res.exit_code != 0 {
        return Err(git_message(&res, "无法定位 Git 目录"));
    }
    let common = res.stdout_lossy();
    let common = common.trim();
    if common.is_empty() {
        return Err("无法定位 Git 目录".to_string());
    }
    let common_path = Path::new(common);
    let common_abs = if common_path.is_absolute() {
        common_path.to_path_buf()
    } else {
        repo_abs.join(common_path)
    };
    let exclude = common_abs.join("info").join("exclude");
    let existing = std::fs::read_to_string(&exclude).unwrap_or_default();
    if existing.lines().any(|l| l.trim() == "/.worktree/") {
        return Ok(());
    }
    if let Some(parent) = exclude.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut text = existing;
    if !text.is_empty() && !text.ends_with('\n') {
        text.push('\n');
    }
    text.push_str("/.worktree/\n");
    std::fs::write(&exclude, text).map_err(|e| e.to_string())
}

pub async fn create(
    git_bin: &Path,
    args: WorktreeCreateArgs,
) -> Result<WorktreeCreateResult, GitError> {
    let name = validate_space_name(&args.name)?.to_string();
    let cwd = PathBuf::from(&args.cwd);
    if args.repos.is_empty() {
        return Err(GitError::bad_request("请至少选择一个仓库"));
    }
    for sel in &args.repos {
        if !sel.base_ref.starts_with("refs/heads/") && !sel.base_ref.starts_with("refs/remotes/") {
            return Err(GitError::bad_request(format!("基线引用不合法：{}", sel.base_ref)));
        }
    }
    let single = is_single_repo(&cwd);
    let discovered = discover_repositories(&cwd, Some(2))?;
    let known: HashSet<&str> = discovered.iter().map(|r| r.rel_path.as_str()).collect();

    let mut seen = HashSet::new();
    for sel in &args.repos {
        if !known.contains(sel.rel_path.as_str()) {
            return Err(GitError::bad_request(format!("仓库不在工作区内：{}", sel.rel_path)));
        }
        if !seen.insert(sel.rel_path.as_str()) {
            return Err(GitError::bad_request(format!("仓库重复选择：{}", sel.rel_path)));
        }
    }
    if single && (args.repos.len() != 1 || args.repos[0].rel_path != ".") {
        return Err(GitError::bad_request("单仓库空间只能选择当前仓库"));
    }

    let space = space_dir(&cwd, &name);
    if std::fs::symlink_metadata(&space).is_ok() {
        return Err(GitError::bad_request(format!("空间 {name} 已存在")));
    }

    let repo_by_rel: std::collections::HashMap<&str, &DiscoveredRepo> = discovered
        .iter()
        .map(|r| (r.rel_path.as_str(), r))
        .collect();

    let branch = args.branch.trim().to_string();
    if branch.is_empty() || branch.starts_with('-') {
        return Err(GitError::bad_request(format!("分支名不合法：{}", args.branch)));
    }
    let fmt = run_git(
        git_bin,
        &cwd,
        &["check-ref-format", "--branch", branch.as_str()],
        QUERY_TIMEOUT,
    )
    .await;
    if fmt.exit_code != 0 {
        return Err(GitError::bad_request(format!("分支名不合法：{}", args.branch)));
    }

    for sel in &args.repos {
        let repo = repo_by_rel[sel.rel_path.as_str()];
        let branch_ref = format!("refs/heads/{branch}");
        let exists = run_git(
            git_bin,
            &repo.abs_path,
            &["show-ref", "--verify", "--quiet", branch_ref.as_str()],
            QUERY_TIMEOUT,
        )
        .await;
        match exists.exit_code {
            0 => {
                return Err(GitError::bad_request(format!(
                    "{} 已存在同名分支 {}",
                    repo.name, branch
                )));
            }
            1 => {}
            _ => {
                return Err(GitError::io(git_message(
                    &exists,
                    &format!("无法检查 {} 的分支", repo.name),
                )));
            }
        }
        let base_spec = format!("{}^{{commit}}", sel.base_ref);
        let resolves = run_git(
            git_bin,
            &repo.abs_path,
            &["rev-parse", "--verify", "--quiet", base_spec.as_str()],
            QUERY_TIMEOUT,
        )
        .await;
        if resolves.exit_code != 0 {
            return Err(GitError::bad_request(format!(
                "{} 不存在基线 {}",
                repo.name,
                display_ref(&sel.base_ref)
            )));
        }
    }

    let mut warnings = Vec::new();
    if args.fetch {
        let mut set = JoinSet::new();
        for sel in &args.repos {
            let Some(remote) = remote_of_ref(&sel.base_ref) else {
                continue;
            };
            let repo = repo_by_rel[sel.rel_path.as_str()];
            let bin = git_bin.to_path_buf();
            let abs = repo.abs_path.clone();
            let repo_name = repo.name.clone();
            let remote = remote.to_string();
            set.spawn(async move {
                let res = run_git(&bin, &abs, &["fetch", remote.as_str()], WORKTREE_TIMEOUT).await;
                (repo_name, res)
            });
        }
        while let Some(joined) = set.join_next().await {
            if let Ok((repo_name, res)) = joined {
                if res.exit_code != 0 {
                    let detail = first_stderr_line(&res);
                    let detail = if detail.is_empty() {
                        "未知错误".to_string()
                    } else {
                        detail
                    };
                    warnings.push(format!(
                        "{repo_name} fetch 失败，已基于本地缓存创建：{detail}"
                    ));
                }
            }
        }
    }

    struct Plan {
        rel_path: String,
        repo_abs: PathBuf,
        repo_name: String,
        base_ref: String,
        target: PathBuf,
    }
    let mut plans = Vec::new();
    for sel in &args.repos {
        let repo = repo_by_rel[sel.rel_path.as_str()];
        plans.push(Plan {
            rel_path: sel.rel_path.clone(),
            repo_abs: repo.abs_path.clone(),
            repo_name: repo.name.clone(),
            base_ref: sel.base_ref.clone(),
            target: worktree_target(&cwd, &name, single, &sel.rel_path),
        });
    }

    let mut created: Vec<(PathBuf, PathBuf)> = Vec::new();
    for plan in &plans {
        if let Some(parent) = plan.target.parent() {
            if let Err(e) = std::fs::create_dir_all(parent) {
                let mut all = created.clone();
                all.push((plan.repo_abs.clone(), plan.target.clone()));
                rollback_created(git_bin, &all, &branch, &space).await;
                return Err(GitError::io(format!(
                    "无法创建目录 {}：{e}",
                    parent.display()
                )));
            }
        }
        let target_str = plan.target.to_string_lossy().into_owned();
        let res = run_git(
            git_bin,
            &plan.repo_abs,
            &[
                "worktree",
                "add",
                "--no-track",
                "-b",
                branch.as_str(),
                target_str.as_str(),
                plan.base_ref.as_str(),
            ],
            WORKTREE_TIMEOUT,
        )
        .await;
        if res.exit_code != 0 {
            let mut all = created.clone();
            all.push((plan.repo_abs.clone(), plan.target.clone()));
            rollback_created(git_bin, &all, &branch, &space).await;
            let detail = git_message(&res, "未知错误");
            return Err(GitError {
                code: "worktree_failed",
                message: format!("{} 创建 Worktree 失败：{detail}", plan.repo_name),
            });
        }
        created.push((plan.repo_abs.clone(), plan.target.clone()));
    }

    if single {
        if let Err(msg) = ensure_worktree_exclude(git_bin, &cwd).await {
            warnings.push(format!("无法更新 .git/info/exclude：{msg}"));
        }
    }

    let mut linked = Vec::new();
    if !single {
        let mut seen_entries = HashSet::new();
        for entry in &args.shared_entries {
            if !SHARED_ENTRY_ALLOWLIST.contains(&entry.as_str()) || !seen_entries.insert(entry) {
                continue;
            }
            if !cwd.join(entry).exists() {
                continue;
            }
            let link = space.join(entry);
            #[cfg(unix)]
            {
                let original = Path::new("../../").join(entry);
                match std::os::unix::fs::symlink(&original, &link) {
                    Ok(()) => linked.push(entry.clone()),
                    Err(e) => warnings.push(format!("无法链接 {entry}：{e}")),
                }
            }
            #[cfg(not(unix))]
            {
                let _ = link;
                warnings.push(format!("{entry}：当前平台不支持创建软链接"));
            }
        }
    }

    let mut created_repos = Vec::new();
    for plan in &plans {
        let head_res = run_git(
            git_bin,
            &plan.target,
            &["rev-parse", "--short", "HEAD"],
            QUERY_TIMEOUT,
        )
        .await;
        let head = if head_res.exit_code == 0 {
            head_res.stdout_lossy().trim().to_string()
        } else {
            String::new()
        };
        created_repos.push(WorktreeCreatedRepo {
            rel_path: plan.rel_path.clone(),
            base_ref: plan.base_ref.clone(),
            head,
        });
    }

    let path = std::fs::canonicalize(&space)
        .unwrap_or_else(|_| space.clone())
        .to_string_lossy()
        .into_owned();

    Ok(WorktreeCreateResult {
        path,
        name,
        branch,
        repos: created_repos,
        linked,
        warnings,
    })
}

pub async fn status(
    git_bin: &Path,
    cwd: &Path,
    name: &str,
    branch: &str,
    repos: &[String],
) -> Result<Vec<WorktreeRepoStatus>, GitError> {
    let name = validate_space_name(name)?;
    let single = is_single_repo(cwd);
    let mut out = Vec::new();
    for rel in repos {
        check_rel_path(rel)?;
        let target = worktree_target(cwd, name, single, rel);
        let mut st = WorktreeRepoStatus {
            rel_path: rel.clone(),
            exists: target.is_dir(),
            changed_files: 0,
            unpushed_commits: 0,
            error: None,
        };
        if st.exists {
            let res = run_git(
                git_bin,
                &target,
                &["status", "--porcelain"],
                QUERY_TIMEOUT,
            )
            .await;
            if res.exit_code == 0 {
                st.changed_files = res
                    .stdout_lossy()
                    .lines()
                    .filter(|l| !l.trim().is_empty())
                    .count();
            } else {
                st.error = Some(git_message(&res, "无法读取 git status"));
            }
        }
        if let Ok(main) = main_repo_path(cwd, rel) {
            let branch_ref = format!("refs/heads/{branch}");
            let has_branch = run_git(
                git_bin,
                &main,
                &["show-ref", "--verify", "--quiet", branch_ref.as_str()],
                QUERY_TIMEOUT,
            )
            .await;
            if has_branch.exit_code == 0 {
                let count_res = run_git(
                    git_bin,
                    &main,
                    &[
                        "rev-list",
                        "--count",
                        branch_ref.as_str(),
                        "--not",
                        "--remotes",
                    ],
                    QUERY_TIMEOUT,
                )
                .await;
                if count_res.exit_code == 0 {
                    st.unpushed_commits = count_res.stdout_lossy().trim().parse().unwrap_or(0);
                }
            }
        }
        out.push(st);
    }
    Ok(out)
}

pub async fn remove(
    git_bin: &Path,
    args: WorktreeRemoveArgs,
) -> Result<WorktreeRemoveResult, GitError> {
    let name = validate_space_name(&args.name)?.to_string();
    if args.delete_branch && (args.branch.is_empty() || args.branch.starts_with('-')) {
        return Err(GitError::bad_request(format!("分支名不合法：{}", args.branch)));
    }
    let cwd = PathBuf::from(&args.cwd);
    if !cwd.is_dir() {
        return Err(GitError::bad_request("工作目录不存在"));
    }
    let single = is_single_repo(&cwd);
    let space = space_dir(&cwd, &name);
    let mut warnings = Vec::new();

    let mut rels = args.repos.clone();
    rels.sort();
    rels.dedup();
    let mut plans = Vec::new();
    for rel in &rels {
        let main = main_repo_path(&cwd, rel)?;
        let target = worktree_target(&cwd, &name, single, rel);
        plans.push((rel.clone(), main, target));
    }

    if !args.force {
        for (rel, _main, target) in &plans {
            if !target.is_dir() {
                continue;
            }
            let res = run_git(
                git_bin,
                target,
                &["status", "--porcelain"],
                QUERY_TIMEOUT,
            )
            .await;
            if res.exit_code != 0 {
                return Err(GitError::io(format!(
                    "无法检查 {rel} 的工作区状态：{}",
                    git_message(&res, "未知错误")
                )));
            }
            if res.stdout_lossy().lines().any(|l| !l.trim().is_empty()) {
                return Err(GitError {
                    code: "worktree_dirty",
                    message: "有未提交的改动，未移除任何内容".to_string(),
                });
            }
        }
    }

    for (rel, main, target) in &plans {
        if target.is_dir() {
            let target_str = target.to_string_lossy().into_owned();
            let mut wt_args = vec!["worktree".to_string(), "remove".to_string()];
            if args.force {
                wt_args.push("--force".to_string());
            }
            wt_args.push(target_str);
            let arg_refs: Vec<&str> = wt_args.iter().map(String::as_str).collect();
            let res = run_git(git_bin, main, &arg_refs, WORKTREE_TIMEOUT).await;
            if res.exit_code != 0 {
                let detail = git_message(&res, "未知错误");
                return Err(GitError {
                    code: "worktree_failed",
                    message: format!("{rel} 移除 Worktree 失败：{detail}"),
                });
            }
        } else {
            let res = run_git(git_bin, main, &["worktree", "prune"], QUERY_TIMEOUT).await;
            if res.exit_code != 0 {
                warnings.push(format!(
                    "{rel} worktree prune 失败：{}",
                    git_message(&res, "未知错误")
                ));
            }
        }
        if args.delete_branch {
            let res = run_git(
                git_bin,
                main,
                &["branch", "-D", args.branch.as_str()],
                QUERY_TIMEOUT,
            )
            .await;
            if res.exit_code != 0 {
                warnings.push(format!(
                    "{rel} 删除分支 {} 失败：{}",
                    args.branch,
                    git_message(&res, "未知错误")
                ));
            }
        }
    }

    if let Ok(entries) = std::fs::read_dir(&space) {
        for entry in entries.flatten() {
            let is_link = entry.file_type().map(|t| t.is_symlink()).unwrap_or(false);
            if is_link {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }

    let mut dirs: Vec<PathBuf> = Vec::new();
    for (_rel, _main, target) in &plans {
        for anc in target.ancestors() {
            if !anc.starts_with(&space) {
                break;
            }
            dirs.push(anc.to_path_buf());
        }
    }
    dirs.push(space.clone());
    dirs.sort_by_key(|p| std::cmp::Reverse(p.components().count()));
    dirs.dedup();
    for dir in dirs {
        let _ = std::fs::remove_dir(&dir);
    }

    let removed_dir = std::fs::symlink_metadata(&space).is_err();
    if !removed_dir {
        warnings.push(format!("目录非空，已保留：{}", space.display()));
    }

    Ok(WorktreeRemoveResult {
        removed_dir,
        warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git_ops::tests::{git_sync_cmd, init_repo, TempDir};
    use std::fs;
    use std::process::Command as StdCommand;

    fn git_out(dir: &Path, args: &[&str]) -> std::process::Output {
        StdCommand::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .expect("git command must run")
    }

    fn git_ok(dir: &Path, args: &[&str]) -> String {
        let out = git_out(dir, args);
        assert!(
            out.status.success(),
            "git {:?} failed in {:?}: {}",
            args,
            dir,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    fn commit_file(dir: &Path, name: &str, content: &str) {
        fs::write(dir.join(name), content).unwrap();
        git_sync_cmd(dir, &["add", name]);
        git_sync_cmd(dir, &["commit", "-m", "init"]);
    }

    /// Creates `repo` with a bare `origin` (in `remotes`) that has `main` and `dev` pushed,
    /// leaving `refs/remotes/origin/{main,dev}` plus `origin/HEAD -> origin/main` locally.
    fn repo_with_origin(repo: &Path, origin: &Path) {
        init_repo(repo);
        commit_file(repo, "README.md", "x");
        git_sync_cmd(
            repo,
            &["init", "--bare", origin.to_str().unwrap()],
        );
        git_sync_cmd(repo, &["remote", "add", "origin", origin.to_str().unwrap()]);
        git_sync_cmd(repo, &["push", "-u", "origin", "main"]);
        git_sync_cmd(repo, &["push", "origin", "HEAD:refs/heads/dev"]);
        git_sync_cmd(repo, &["fetch", "origin"]);
        git_sync_cmd(
            repo,
            &[
                "symbolic-ref",
                "refs/remotes/origin/HEAD",
                "refs/remotes/origin/main",
            ],
        );
    }

    fn create_args(cwd: &Path, name: &str, branch: &str, repos: Vec<(&str, &str)>) -> WorktreeCreateArgs {
        WorktreeCreateArgs {
            cwd: cwd.to_string_lossy().into_owned(),
            name: name.to_string(),
            branch: branch.to_string(),
            repos: repos
                .into_iter()
                .map(|(rel, base)| WorktreeRepoSelection {
                    rel_path: rel.to_string(),
                    base_ref: base.to_string(),
                })
                .collect(),
            fetch: false,
            shared_entries: vec![],
        }
    }

    fn remove_args(cwd: &Path, name: &str, branch: &str, repos: Vec<&str>, delete_branch: bool, force: bool) -> WorktreeRemoveArgs {
        WorktreeRemoveArgs {
            cwd: cwd.to_string_lossy().into_owned(),
            name: name.to_string(),
            branch: branch.to_string(),
            repos: repos.into_iter().map(str::to_string).collect(),
            delete_branch,
            force,
        }
    }

    #[tokio::test]
    async fn multi_repo_create_links_and_discovers() {
        let ws = TempDir::new("wt-multi");
        let remotes = TempDir::new("wt-remotes");
        let api = ws.path.join("api");
        let web = ws.path.join("web");
        repo_with_origin(&api, &remotes.path.join("api.git"));
        repo_with_origin(&web, &remotes.path.join("web.git"));
        fs::write(ws.path.join("AGENTS.md"), "rules").unwrap();
        fs::create_dir_all(ws.path.join(".agents")).unwrap();

        let mut args = create_args(
            &ws.path,
            "task-a",
            "feature/x",
            vec![
                ("api", "refs/remotes/origin/dev"),
                ("web", "refs/remotes/origin/dev"),
            ],
        );
        args.shared_entries = vec!["AGENTS.md".to_string(), ".agents".to_string()];
        let result = create(Path::new("git"), args).await.unwrap();

        let space = ws.path.join(".worktree").join("task-a");
        assert_eq!(result.path, std::fs::canonicalize(&space).unwrap().to_string_lossy());
        assert_eq!(result.repos.len(), 2);
        assert_eq!(result.linked, vec!["AGENTS.md".to_string(), ".agents".to_string()]);

        for rel in ["api", "web"] {
            let wt = space.join(rel);
            assert!(wt.join(".git").exists(), "worktree .git missing for {rel}");
            assert_eq!(
                git_ok(&wt, &["symbolic-ref", "--quiet", "--short", "HEAD"]).trim(),
                "feature/x"
            );
            let head = git_ok(&wt, &["rev-parse", "HEAD"]);
            let base = git_ok(&ws.path.join(rel), &["rev-parse", "refs/remotes/origin/dev"]);
            assert_eq!(head.trim(), base.trim());
            let upstream = git_out(&wt, &["rev-parse", "--abbrev-ref", "@{u}"]);
            assert!(!upstream.status.success(), "branch must not track upstream");
        }

        let link = space.join("AGENTS.md");
        assert!(link.symlink_metadata().unwrap().file_type().is_symlink());
        assert_eq!(fs::read_to_string(&link).unwrap(), "rules");
        assert!(space.join(".agents").symlink_metadata().unwrap().file_type().is_symlink());

        let in_space = discover_repositories(&space, None).unwrap();
        let mut rels: Vec<&str> = in_space.iter().map(|r| r.rel_path.as_str()).collect();
        rels.sort();
        assert_eq!(rels, vec!["api", "web"]);
        let in_cwd = discover_repositories(&ws.path, None).unwrap();
        let mut rels: Vec<&str> = in_cwd.iter().map(|r| r.rel_path.as_str()).collect();
        rels.sort();
        assert_eq!(rels, vec!["api", "web"]);
    }

    #[tokio::test]
    async fn prevalidation_failure_leaves_nothing() {
        let ws = TempDir::new("wt-pre");
        let remotes = TempDir::new("wt-pre-remotes");
        repo_with_origin(&ws.path.join("api"), &remotes.path.join("api.git"));
        repo_with_origin(&ws.path.join("web"), &remotes.path.join("web.git"));
        git_sync_cmd(&ws.path.join("web"), &["branch", "dup-branch"]);

        let err = create(
            Path::new("git"),
            create_args(
                &ws.path,
                "task-b",
                "dup-branch",
                vec![
                    ("api", "refs/remotes/origin/dev"),
                    ("web", "refs/remotes/origin/dev"),
                ],
            ),
        )
        .await
        .unwrap_err();
        assert!(err.message.contains("已存在同名分支"), "{}", err.message);

        assert!(!ws.path.join(".worktree").join("task-b").exists());
        let api_refs = git_out(
            &ws.path.join("api"),
            &["show-ref", "--verify", "--quiet", "refs/heads/dup-branch"],
        );
        assert!(!api_refs.status.success());
        let wt_list = git_ok(&ws.path.join("api"), &["worktree", "list", "--porcelain"]);
        assert_eq!(wt_list.lines().filter(|l| l.starts_with("worktree ")).count(), 1);
    }

    #[tokio::test]
    async fn single_repo_checkout_is_space_dir_and_exclude_idempotent() {
        let ws = TempDir::new("wt-single");
        init_repo(&ws.path);
        commit_file(&ws.path, "a.txt", "1");

        for (name, branch) in [("s1", "b1"), ("s2", "b2")] {
            let result = create(
                Path::new("git"),
                create_args(&ws.path, name, branch, vec![(".", "refs/heads/main")]),
            )
            .await
            .unwrap();
            let space = ws.path.join(".worktree").join(name);
            assert_eq!(result.path, std::fs::canonicalize(&space).unwrap().to_string_lossy());
            assert!(space.join(".git").exists());
            assert_eq!(
                git_ok(&space, &["symbolic-ref", "--quiet", "--short", "HEAD"]).trim(),
                branch
            );
        }

        let common = git_ok(&ws.path, &["rev-parse", "--git-common-dir"]);
        let common_path = Path::new(common.trim());
        let exclude = if common_path.is_absolute() {
            common_path.join("info").join("exclude")
        } else {
            ws.path.join(common_path).join("info").join("exclude")
        };
        let content = fs::read_to_string(&exclude).unwrap();
        assert_eq!(
            content.lines().filter(|l| l.trim() == "/.worktree/").count(),
            1
        );
        let status = git_ok(&ws.path, &["status", "--porcelain"]);
        assert!(status.trim().is_empty(), "parent status must stay clean: {status}");
    }

    #[tokio::test]
    async fn remove_dirty_requires_force_and_cleans_up() {
        let ws = TempDir::new("wt-rm");
        init_repo(&ws.path);
        commit_file(&ws.path, "a.txt", "1");
        create(
            Path::new("git"),
            create_args(&ws.path, "s1", "b1", vec![(".", "refs/heads/main")]),
        )
        .await
        .unwrap();
        let space = ws.path.join(".worktree").join("s1");

        fs::write(space.join("dirty.txt"), "x").unwrap();
        let err = remove(
            Path::new("git"),
            remove_args(&ws.path, "s1", "b1", vec!["."], false, false),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "worktree_dirty");
        assert!(space.exists());
        assert!(git_out(&ws.path, &["show-ref", "--verify", "--quiet", "refs/heads/b1"]).status.success());

        let res = remove(
            Path::new("git"),
            remove_args(&ws.path, "s1", "b1", vec!["."], true, true),
        )
        .await
        .unwrap();
        assert!(res.removed_dir);
        assert!(!space.exists());
        let wt_list = git_ok(&ws.path, &["worktree", "list", "--porcelain"]);
        assert!(!wt_list.contains("s1"));
        assert!(!git_out(&ws.path, &["show-ref", "--verify", "--quiet", "refs/heads/b1"]).status.success());

        create(
            Path::new("git"),
            create_args(&ws.path, "s2", "b2", vec![(".", "refs/heads/main")]),
        )
        .await
        .unwrap();
        let res = remove(
            Path::new("git"),
            remove_args(&ws.path, "s2", "b2", vec!["."], false, false),
        )
        .await
        .unwrap();
        assert!(res.removed_dir);
        assert!(git_out(&ws.path, &["show-ref", "--verify", "--quiet", "refs/heads/b2"]).status.success());
    }

    #[tokio::test]
    async fn remove_locked_worktree_fails_without_unregistering() {
        let ws = TempDir::new("wt-locked");
        init_repo(&ws.path);
        commit_file(&ws.path, "a.txt", "1");
        create(
            Path::new("git"),
            create_args(&ws.path, "s1", "b1", vec![(".", "refs/heads/main")]),
        )
        .await
        .unwrap();
        let space = ws.path.join(".worktree").join("s1");
        let space_str = space.to_str().unwrap();
        git_sync_cmd(&ws.path, &["worktree", "lock", space_str]);

        let err = remove(
            Path::new("git"),
            remove_args(&ws.path, "s1", "b1", vec!["."], true, false),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "worktree_failed");
        assert!(err.message.starts_with(". 移除 Worktree 失败："));
        assert!(space.exists());
        assert!(git_out(&ws.path, &["show-ref", "--verify", "--quiet", "refs/heads/b1"]).status.success());

        git_sync_cmd(&ws.path, &["worktree", "unlock", space_str]);
        let result = remove(
            Path::new("git"),
            remove_args(&ws.path, "s1", "b1", vec!["."], true, false),
        )
        .await
        .unwrap();
        assert!(result.removed_dir);
        assert!(!space.exists());
    }

    #[tokio::test]
    async fn boundaries_reject_bad_names_and_paths() {
        for bad in ["", "   ", "../x", "a/b", "a\\b", "-x", ".x", &"a".repeat(81)] {
            assert!(validate_space_name(bad).is_err(), "should reject {bad:?}");
        }
        assert!(validate_space_name("task-a").is_ok());
        assert!(validate_space_name("  task-a  ").is_ok());

        let ws = TempDir::new("wt-bounds");
        init_repo(&ws.path);
        commit_file(&ws.path, "a.txt", "1");
        let err = create(
            Path::new("git"),
            create_args(&ws.path, "s1", "b1", vec![("../outside", "refs/heads/main")]),
        )
        .await
        .unwrap_err();
        assert!(err.message.contains("不在工作区内"), "{}", err.message);

        let err = create(
            Path::new("git"),
            create_args(&ws.path, "s1", "b1", vec![(".", "--upload-pack=x")]),
        )
        .await
        .unwrap_err();
        assert_eq!(err.message, "基线引用不合法：--upload-pack=x");

        create(
            Path::new("git"),
            create_args(&ws.path, "s1", "b1", vec![(".", "refs/heads/main")]),
        )
        .await
        .unwrap();
        let err = remove(
            Path::new("git"),
            remove_args(&ws.path, "s1", "-D", vec!["."], true, false),
        )
        .await
        .unwrap_err();
        assert_eq!(err.message, "分支名不合法：-D");
        assert!(ws.path.join(".worktree").join("s1").exists());
    }

    #[tokio::test]
    async fn candidates_lists_refs_and_flags() {
        let origin1 = TempDir::new("wt-cand-origin");
        let ws = TempDir::new("wt-cand-single");
        repo_with_origin(&ws.path, &origin1.path.join("origin.git"));

        let single = list_candidates(Path::new("git"), &ws.path).await.unwrap();
        assert!(single.single_repo);
        assert!(single.shared_entries.is_empty());
        assert_eq!(single.repos.len(), 1);
        let repo = &single.repos[0];
        assert!(repo.remote_branches.contains(&"refs/remotes/origin/dev".to_string()));
        assert!(!repo.remote_branches.iter().any(|r| r.ends_with("/HEAD")));
        assert_eq!(repo.default_base.as_deref(), Some("refs/remotes/origin/main"));
        assert_eq!(repo.current_branch, "main");

        let origin2 = TempDir::new("wt-cand-o2");
        let multi = TempDir::new("wt-cand-multi");
        repo_with_origin(&multi.path.join("api"), &origin2.path.join("api.git"));
        fs::write(multi.path.join("AGENTS.md"), "r").unwrap();
        let c = list_candidates(Path::new("git"), &multi.path).await.unwrap();
        assert!(!c.single_repo);
        assert_eq!(c.shared_entries, vec!["AGENTS.md".to_string()]);
    }

    #[tokio::test]
    async fn default_base_comes_from_the_branch_remote_not_a_hardcoded_origin() {
        let remotes = TempDir::new("wt-custom-remote-bare");
        let ws = TempDir::new("wt-custom-remote");
        let repo = &ws.path;
        git_sync_cmd(repo, &["init", "-b", "main"]);
        git_sync_cmd(repo, &["config", "user.name", "Test User"]);
        git_sync_cmd(repo, &["config", "user.email", "test@example.com"]);
        fs::write(repo.join("a.txt"), "a").unwrap();
        git_sync_cmd(repo, &["add", "a.txt"]);
        git_sync_cmd(repo, &["commit", "-m", "init"]);
        let bare = remotes.path.join("up.git");
        git_sync_cmd(&remotes.path, &["init", "--bare", "-b", "main", bare.to_str().unwrap()]);
        git_sync_cmd(repo, &["remote", "add", "upstream", bare.to_str().unwrap()]);
        git_sync_cmd(repo, &["push", "-u", "upstream", "main"]);
        git_sync_cmd(repo, &["fetch", "upstream"]);
        git_sync_cmd(repo, &["symbolic-ref", "refs/remotes/upstream/HEAD", "refs/remotes/upstream/main"]);

        let candidates = list_candidates(Path::new("git"), repo).await.unwrap();
        assert_eq!(candidates.repos[0].default_base.as_deref(), Some("refs/remotes/upstream/main"));

        git_sync_cmd(repo, &["remote", "add", "mirror", bare.to_str().unwrap()]);
        git_sync_cmd(repo, &["config", "--unset", "branch.main.remote"]);
        let ambiguous = list_candidates(Path::new("git"), repo).await.unwrap();
        assert_eq!(ambiguous.repos[0].default_base, None);
    }
}
