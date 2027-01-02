//! Dedicated isolated new-task-branch publish executor (§4.3 #1–#5 & decision #10).
//!
//! Never reuses manual interactive `git_branches::push_target` directly.
//! Enforces:
//! 1. Host isolation policy (`OsSandbox` or explicit `allow_single_user_auto_push` opt-in).
//! 2. Agent/test child environment scrubbing helper (`scrub_untrusted_child_env`).
//! 3. Pinned remote URL verification (never trusts mutable `.git/config`).
//! 4. Frozen tested tree OID verification (`HEAD^{tree} == expected_tested_tree_oid`).
//! 5. Candidate tree scan for secrets, private keys, conflicts, and path-scope bounds.
//! 6. Create-only new task branch push with `-c core.hooksPath=/dev/null` and
//!    `--force-with-lease=refs/heads/<target>:` (atomic create-only, rejects pre-existing branch).
//! 7. Timeout / lost-receipt reconciliation via `git ls-remote`.

use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use tokio::process::Command;

use crate::commit_prompt::glob_matches;
use crate::protocol::{CoreError, IsolationMode, RemotePermissionMode, RepoPushStatus};

const GIT_QUERY_TIMEOUT: Duration = Duration::from_secs(20);
const GIT_PUSH_TIMEOUT: Duration = Duration::from_secs(90);

const SENSITIVE_FILENAMES: &[&str] = &[
    ".env",
    "session.token",
    "profiles.json",
    "applied.json",
    "host-settings.json",
    "id_rsa",
    "id_ed25519",
    "id_ecdsa",
    "id_dsa",
];

const SENSITIVE_EXTENSIONS: &[&str] = &[".pem", ".p12", ".pfx", ".key", ".token", ".keystore"];

/// Scrubs push credentials & Git hooks/askpass from agent and test child processes
/// (§4.3 #3 pragmatic single-user boundary).
pub fn scrub_untrusted_child_env(env: &mut HashMap<String, String>) {
    for key in [
        "SSH_AUTH_SOCK",
        "SSH_AGENT_PID",
        "GIT_ASKPASS",
        "SSH_ASKPASS",
        "GH_TOKEN",
        "GITHUB_TOKEN",
        "GITLAB_TOKEN",
        "GL_TOKEN",
        "GIT_CREDENTIAL_HELPER",
        "HELM_PUBLISH_SSH_KEY",
    ] {
        env.remove(key);
    }
    env.insert("GIT_SSH_COMMAND".to_owned(), "/bin/false".to_owned());
    env.insert("GIT_ASKPASS".to_owned(), "/bin/false".to_owned());
    env.insert("GIT_TERMINAL_PROMPT".to_owned(), "0".to_owned());
    env.insert("GIT_CONFIG_NOSYSTEM".to_owned(), "1".to_owned());
    env.insert("GIT_CONFIG_GLOBAL".to_owned(), "/dev/null".to_owned());
}

#[derive(Debug, Clone)]
pub struct PublishPolicyCheck {
    pub isolation_mode: IsolationMode,
    pub allow_single_user_auto_push: bool,
    pub max_permission_ceiling: RemotePermissionMode,
}

impl PublishPolicyCheck {
    pub fn verify(&self) -> Result<(), CoreError> {
        if self.max_permission_ceiling == RemotePermissionMode::ReadOnly {
            return Err(CoreError::forbidden("主机权限上限为只读，已阻止自动推送"));
        }
        match self.isolation_mode {
            IsolationMode::OsSandbox => Ok(()),
            IsolationMode::SingleUserScrubbed => {
                if self.allow_single_user_auto_push {
                    Ok(())
                } else {
                    Err(CoreError::forbidden(
                        "单用户主机默认禁止无人值守自动推送，请停在提交待确认或在主机设置中显式开启",
                    ))
                }
            }
        }
    }
}

#[derive(Debug, Clone)]
pub struct NewBranchPublishRequest<'a> {
    pub git_bin: &'a Path,
    pub repo_dir: &'a Path,
    pub remote_name: &'a str,
    pub expected_remote_url: &'a str,
    pub local_branch: &'a str,
    pub target_branch: &'a str,
    pub required_branch_prefix: &'a str,
    pub base_commit_oid: &'a str,
    pub expected_tested_tree_oid: &'a str,
    pub allowed_path_globs: &'a [String],
    pub blocked_path_globs: &'a [String],
    pub policy: PublishPolicyCheck,
    /// Optional isolated publish-only environment variables (e.g. dedicated deploy-key
    /// `GIT_SSH_COMMAND` held exclusively by `helm-host`).
    pub publish_env: &'a HashMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublishOutcome {
    pub status: RepoPushStatus,
    pub commit_oid: Option<String>,
    pub tree_oid: Option<String>,
    pub target_branch: String,
    pub detail: String,
    pub retryable: bool,
}

#[derive(Debug)]
struct GitExecOutput {
    stdout: Vec<u8>,
    stderr: String,
    exit_code: i32,
    timed_out: bool,
}

impl GitExecOutput {
    fn stdout_text(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }
}

async fn run_isolated_git(
    git_bin: &Path,
    repo_dir: &Path,
    args: &[&str],
    extra_env: &HashMap<String, String>,
    timeout: Duration,
) -> GitExecOutput {
    let mut cmd = Command::new(git_bin);
    cmd.arg("-c")
        .arg("core.hooksPath=/dev/null")
        .arg("-c")
        .arg("protocol.ext.allow=never")
        .args(args)
        .current_dir(repo_dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (k, v) in extra_env {
        cmd.env(k, v);
    }

    match tokio::time::timeout(timeout, cmd.output()).await {
        Ok(Ok(out)) => GitExecOutput {
            stdout: out.stdout,
            stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
            exit_code: out.status.code().unwrap_or(if out.status.success() { 0 } else { 1 }),
            timed_out: false,
        },
        Ok(Err(err)) => GitExecOutput {
            stdout: Vec::new(),
            stderr: err.to_string(),
            exit_code: 1,
            timed_out: false,
        },
        Err(_) => GitExecOutput {
            stdout: Vec::new(),
            stderr: format!("git 命令超时（{}s）", timeout.as_secs()),
            exit_code: 124,
            timed_out: true,
        },
    }
}

fn normalize_remote_url(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    trimmed.strip_suffix(".git").unwrap_or(trimmed).to_owned()
}

pub fn is_sensitive_repo_path(rel_path: &str) -> bool {
    let lower = rel_path.to_ascii_lowercase();
    let filename = lower.rsplit('/').next().unwrap_or(&lower);
    if SENSITIVE_FILENAMES.contains(&filename) || filename.starts_with(".env.") && filename != ".env.example" {
        return true;
    }
    SENSITIVE_EXTENSIONS.iter().any(|ext| filename.ends_with(ext))
}

pub fn has_private_key_marker(bytes: &[u8]) -> bool {
    let text = String::from_utf8_lossy(&bytes[..bytes.len().min(64 * 1024)]);
    text.lines().any(|line| {
        let trimmed = line.trim();
        trimmed.starts_with("-----BEGIN ") && trimmed.ends_with("PRIVATE KEY-----")
    })
}

pub fn validate_new_task_branch_name(branch: &str, required_prefix: &str) -> Result<(), CoreError> {
    let trimmed = branch.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') || trimmed.contains("..") {
        return Err(CoreError::bad_request(format!("任务分支名不合法：{branch}")));
    }
    if matches!(trimmed, "main" | "master" | "HEAD" | "develop") {
        return Err(CoreError::forbidden(format!(
            "禁止向受保护主干分支 {trimmed} 自动推送"
        )));
    }
    if !required_prefix.is_empty() && !trimmed.starts_with(required_prefix) {
        return Err(CoreError::forbidden(format!(
            "任务分支 {trimmed} 未位于授权前缀 {required_prefix} 范围内"
        )));
    }
    Ok(())
}

/// Checks changed files between `base_commit_oid` and `HEAD` for conflicts,
/// sensitive filenames/private keys, and allowed/blocked path globs.
pub async fn scan_candidate_tree(
    git_bin: &Path,
    repo_dir: &Path,
    base_commit_oid: &str,
    head_commit_oid: &str,
    allowed_path_globs: &[String],
    blocked_path_globs: &[String],
) -> Result<Vec<String>, CoreError> {
    let empty_env = HashMap::new();

    // 1. No unmerged conflict entries.
    let unmerged = run_isolated_git(
        git_bin,
        repo_dir,
        &["ls-files", "--unmerged"],
        &empty_env,
        GIT_QUERY_TIMEOUT,
    )
    .await;
    if unmerged.exit_code != 0 {
        return Err(CoreError::io(format!("无法检查冲突状态：{}", unmerged.stderr)));
    }
    if !unmerged.stdout.is_empty() {
        return Err(CoreError::forbidden("仓库存在未解决的合并冲突，已阻止发布"));
    }

    // 2. List changed paths in base..head.
    let range = format!("{base_commit_oid}..{head_commit_oid}");
    let diff = run_isolated_git(
        git_bin,
        repo_dir,
        &["diff", "--name-only", "-z", &range],
        &empty_env,
        GIT_QUERY_TIMEOUT,
    )
    .await;
    if diff.exit_code != 0 {
        return Err(CoreError::io(format!("无法读取待发布文件清单：{}", diff.stderr)));
    }

    let mut changed = Vec::new();
    for raw in diff.stdout.split(|&b| b == 0) {
        if raw.is_empty() {
            continue;
        }
        let path = String::from_utf8_lossy(raw).into_owned();

        if is_sensitive_repo_path(&path) {
            return Err(CoreError::forbidden(format!(
                "待提交范围包含敏感文件：{path}，已阻止发布"
            )));
        }
        if blocked_path_globs.iter().any(|g| glob_matches(g, &path)) {
            return Err(CoreError::forbidden(format!(
                "文件 {path} 命中禁止发布规则，已阻止发布"
            )));
        }
        if !allowed_path_globs.is_empty()
            && !allowed_path_globs.iter().any(|g| glob_matches(g, &path))
        {
            return Err(CoreError::forbidden(format!(
                "文件 {path} 超出预先授权的文件范围，已阻止发布"
            )));
        }

        // Inspect blob contents at HEAD for private key headers (skip deleted files).
        let spec = format!("{head_commit_oid}:{path}");
        let blob = run_isolated_git(
            git_bin,
            repo_dir,
            &["cat-file", "-p", &spec],
            &empty_env,
            GIT_QUERY_TIMEOUT,
        )
        .await;
        if blob.exit_code == 0 && has_private_key_marker(&blob.stdout) {
            return Err(CoreError::forbidden(format!(
                "文件 {path} 包含私钥内容，已阻止发布"
            )));
        }

        changed.push(path);
    }

    Ok(changed)
}

/// Queries remote ref `refs/heads/<target_branch>` to reconcile push timeouts
/// or lost receipts (§4.3 #5).
pub async fn reconcile_push_receipt(
    git_bin: &Path,
    repo_dir: &Path,
    remote_name: &str,
    target_branch: &str,
    expected_commit_oid: &str,
    publish_env: &HashMap<String, String>,
) -> PublishOutcome {
    let ref_name = format!("refs/heads/{target_branch}");
    let ls = run_isolated_git(
        git_bin,
        repo_dir,
        &["ls-remote", "--heads", remote_name, &ref_name],
        publish_env,
        GIT_QUERY_TIMEOUT,
    )
    .await;
    if ls.exit_code != 0 {
        return PublishOutcome {
            status: RepoPushStatus::PendingVerification,
            commit_oid: Some(expected_commit_oid.to_owned()),
            tree_oid: None,
            target_branch: target_branch.to_owned(),
            detail: format!("无法核实远端分支状态：{}", ls.stderr.trim()),
            retryable: true,
        };
    }

    let remote_oid = ls
        .stdout_text()
        .lines()
        .find_map(|line| {
            let (oid, name) = line.split_once('\t')?;
            (name.trim() == ref_name).then(|| oid.trim().to_owned())
        });

    match remote_oid {
        Some(oid) if oid == expected_commit_oid => PublishOutcome {
            status: RepoPushStatus::Pushed,
            commit_oid: Some(oid),
            tree_oid: None,
            target_branch: target_branch.to_owned(),
            detail: format!("已核实远端新分支 {target_branch} 指向预期提交"),
            retryable: false,
        },
        Some(other_oid) => PublishOutcome {
            status: RepoPushStatus::BranchAlreadyExists,
            commit_oid: Some(expected_commit_oid.to_owned()),
            tree_oid: None,
            target_branch: target_branch.to_owned(),
            detail: format!(
                "远端已存在同名分支 {target_branch}（指向 {other_oid}），已暂停并保留本地提交"
            ),
            retryable: false,
        },
        None => PublishOutcome {
            status: RepoPushStatus::Failed,
            commit_oid: Some(expected_commit_oid.to_owned()),
            tree_oid: None,
            target_branch: target_branch.to_owned(),
            detail: format!("核实远端不存在分支 {target_branch}，推送未生效，可重试"),
            retryable: true,
        },
    }
}

/// Executes a pre-authorized, create-only new task branch push.
pub async fn publish_new_task_branch(
    req: &NewBranchPublishRequest<'_>,
) -> Result<PublishOutcome, CoreError> {
    // 1. Host isolation & policy gate (#10).
    req.policy.verify()?;

    // 2. Branch prefix & ref format gate.
    validate_new_task_branch_name(req.target_branch, req.required_branch_prefix)?;
    let empty_env = HashMap::new();
    let ref_check = run_isolated_git(
        req.git_bin,
        req.repo_dir,
        &["check-ref-format", "--branch", req.target_branch],
        &empty_env,
        GIT_QUERY_TIMEOUT,
    )
    .await;
    if ref_check.exit_code != 0 {
        return Err(CoreError::bad_request(format!(
            "任务分支名格式非法：{}",
            req.target_branch
        )));
    }

    // 3. Pinned remote URL verification (§4.3 #1 & #3).
    let url_res = run_isolated_git(
        req.git_bin,
        req.repo_dir,
        &["remote", "get-url", "--push", req.remote_name],
        &empty_env,
        GIT_QUERY_TIMEOUT,
    )
    .await;
    if url_res.exit_code != 0 {
        return Err(CoreError::forbidden(format!(
            "无法读取远端 {} 的推送地址：{}",
            req.remote_name,
            url_res.stderr.trim()
        )));
    }
    let actual_url = url_res.stdout_text();
    if normalize_remote_url(&actual_url) != normalize_remote_url(req.expected_remote_url) {
        return Err(CoreError::forbidden(format!(
            "远端 {} 地址与授权目标不一致，已阻止推送",
            req.remote_name
        )));
    }

    // 4. Verify local branch HEAD & frozen tested tree OID (§4.3 #4).
    let local_ref = format!("refs/heads/{}", req.local_branch);
    let head_res = run_isolated_git(
        req.git_bin,
        req.repo_dir,
        &["rev-parse", "--verify", "--quiet", &format!("{local_ref}^{{commit}}")],
        &empty_env,
        GIT_QUERY_TIMEOUT,
    )
    .await;
    if head_res.exit_code != 0 {
        return Err(CoreError::bad_request(format!(
            "本地任务分支 {} 不存在或无提交",
            req.local_branch
        )));
    }
    let commit_oid = head_res.stdout_text().trim().to_owned();

    let tree_res = run_isolated_git(
        req.git_bin,
        req.repo_dir,
        &["rev-parse", "--verify", "--quiet", &format!("{commit_oid}^{{tree}}")],
        &empty_env,
        GIT_QUERY_TIMEOUT,
    )
    .await;
    if tree_res.exit_code != 0 {
        return Err(CoreError::io("无法读取待推送提交的树对象"));
    }
    let actual_tree = tree_res.stdout_text().trim().to_owned();
    if actual_tree != req.expected_tested_tree_oid.trim() {
        return Err(CoreError::forbidden(
            "待推送内容与已通过测试的冻结版本不一致，已阻止推送",
        ));
    }

    // Ensure base_commit_oid is an ancestor of commit_oid (prevent rewritten history).
    let anc = run_isolated_git(
        req.git_bin,
        req.repo_dir,
        &["merge-base", "--is-ancestor", req.base_commit_oid, &commit_oid],
        &empty_env,
        GIT_QUERY_TIMEOUT,
    )
    .await;
    if anc.exit_code != 0 {
        return Err(CoreError::forbidden(
            "任务分支提交历史已偏离基线提交，已阻止推送",
        ));
    }

    // 5. Scan candidate tree for secrets, conflicts, and path-scope compliance.
    let changed = scan_candidate_tree(
        req.git_bin,
        req.repo_dir,
        req.base_commit_oid,
        &commit_oid,
        req.allowed_path_globs,
        req.blocked_path_globs,
    )
    .await?;
    if changed.is_empty() {
        return Ok(PublishOutcome {
            status: RepoPushStatus::SkippedNoChanges,
            commit_oid: Some(commit_oid),
            tree_oid: Some(actual_tree),
            target_branch: req.target_branch.to_owned(),
            detail: "无有效变更，已跳过推送".to_owned(),
            retryable: false,
        });
    }

    // 6. Pre-check remote does not already have target branch (§4.3).
    let target_ref = format!("refs/heads/{}", req.target_branch);
    let pre_ls = run_isolated_git(
        req.git_bin,
        req.repo_dir,
        &["ls-remote", "--heads", req.remote_name, &target_ref],
        req.publish_env,
        GIT_QUERY_TIMEOUT,
    )
    .await;
    if pre_ls.exit_code == 0 && !pre_ls.stdout_text().trim().is_empty() {
        return Ok(PublishOutcome {
            status: RepoPushStatus::BranchAlreadyExists,
            commit_oid: Some(commit_oid),
            tree_oid: Some(actual_tree),
            target_branch: req.target_branch.to_owned(),
            detail: format!(
                "远端已存在同名分支 {}，暂停推送并保留本地提交",
                req.target_branch
            ),
            retryable: false,
        });
    }

    // 7. Create-only push via `--force-with-lease=refs/heads/<target>:` (empty expected OID
    //    guarantees atomic server-side rejection if someone raced to create the branch!).
    let lease_arg = format!("--force-with-lease={target_ref}:");
    let refspec = format!("{local_ref}:{target_ref}");
    let push_res = run_isolated_git(
        req.git_bin,
        req.repo_dir,
        &[
            "push",
            "--no-follow-tags",
            "--no-verify",
            &lease_arg,
            req.remote_name,
            &refspec,
        ],
        req.publish_env,
        GIT_PUSH_TIMEOUT,
    )
    .await;

    if push_res.exit_code == 0 {
        return Ok(PublishOutcome {
            status: RepoPushStatus::Pushed,
            commit_oid: Some(commit_oid),
            tree_oid: Some(actual_tree),
            target_branch: req.target_branch.to_owned(),
            detail: format!("已推送至新任务分支 {}", req.target_branch),
            retryable: false,
        });
    }

    if push_res.timed_out {
        return Ok(reconcile_push_receipt(
            req.git_bin,
            req.repo_dir,
            req.remote_name,
            req.target_branch,
            &commit_oid,
            req.publish_env,
        )
        .await);
    }

    let stderr = push_res.stderr.trim().to_owned();
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("stale info") || lower.contains("fetch first") || lower.contains("already exists")
    {
        return Ok(reconcile_push_receipt(
            req.git_bin,
            req.repo_dir,
            req.remote_name,
            req.target_branch,
            &commit_oid,
            req.publish_env,
        )
        .await);
    }

    Ok(PublishOutcome {
        status: RepoPushStatus::Failed,
        commit_oid: Some(commit_oid),
        tree_oid: Some(actual_tree),
        target_branch: req.target_branch.to_owned(),
        detail: if stderr.is_empty() {
            "推送失败".to_owned()
        } else {
            stderr
        },
        retryable: true,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(tag: &str) -> Self {
            let n = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "helm-publish-{tag}-{}-{n}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn git_sync(dir: &Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "Helm Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Helm Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .output()
            .expect("git");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    }

    fn setup_repo_and_bare_remote(tag: &str) -> (TempDir, PathBuf, PathBuf, String, String, String) {
        let tmp = TempDir::new(tag);
        let remote = tmp.0.join("remote.git");
        let work = tmp.0.join("work");
        std::fs::create_dir_all(&remote).unwrap();
        std::fs::create_dir_all(&work).unwrap();
        git_sync(&remote, &["init", "--bare"]);
        git_sync(&work, &["init", "-b", "main"]);
        std::fs::write(work.join("app.txt"), "v1\n").unwrap();
        git_sync(&work, &["add", "app.txt"]);
        git_sync(&work, &["commit", "-m", "init"]);
        let base_oid = git_sync(&work, &["rev-parse", "HEAD"]);
        let remote_url = remote.to_string_lossy().into_owned();
        git_sync(&work, &["remote", "add", "origin", &remote_url]);
        git_sync(&work, &["push", "-u", "origin", "main"]);

        git_sync(&work, &["checkout", "-b", "helm/task-1"]);
        std::fs::write(work.join("app.txt"), "v2\n").unwrap();
        git_sync(&work, &["add", "app.txt"]);
        git_sync(&work, &["commit", "-m", "feat: update app"]);
        let head_oid = git_sync(&work, &["rev-parse", "HEAD"]);
        let tree_oid = git_sync(&work, &["rev-parse", "HEAD^{tree}"]);
        (tmp, work, remote, remote_url, base_oid, format!("{head_oid}:{tree_oid}"))
    }

    #[test]
    fn scrub_untrusted_child_env_strips_credentials_and_blocks_git_push() {
        let mut env = HashMap::from([
            ("SSH_AUTH_SOCK".into(), "/tmp/agent.sock".into()),
            ("GH_TOKEN".into(), "ghp_secret".into()),
            ("PATH".into(), "/usr/bin:/bin".into()),
        ]);
        scrub_untrusted_child_env(&mut env);
        assert!(!env.contains_key("SSH_AUTH_SOCK"));
        assert!(!env.contains_key("GH_TOKEN"));
        assert_eq!(env.get("GIT_SSH_COMMAND").map(String::as_str), Some("/bin/false"));
        assert_eq!(env.get("GIT_ASKPASS").map(String::as_str), Some("/bin/false"));
        assert_eq!(env.get("GIT_CONFIG_NOSYSTEM").map(String::as_str), Some("1"));
    }

    #[tokio::test]
    async fn publish_enforces_single_user_policy_tree_match_remote_url_and_branch_race() {
        let (_tmp, work, _remote, remote_url, base_oid, pair) = setup_repo_and_bare_remote("flow");
        let (head_oid, tree_oid) = pair.split_once(':').unwrap();
        let git_bin = Path::new("git");
        let empty_env = HashMap::new();

        // 1. Default single-user host without opt-in -> forbidden.
        let denied = publish_new_task_branch(&NewBranchPublishRequest {
            git_bin,
            repo_dir: &work,
            remote_name: "origin",
            expected_remote_url: &remote_url,
            local_branch: "helm/task-1",
            target_branch: "helm/task-1",
            required_branch_prefix: "helm/",
            base_commit_oid: &base_oid,
            expected_tested_tree_oid: tree_oid,
            allowed_path_globs: &[],
            blocked_path_globs: &[],
            policy: PublishPolicyCheck {
                isolation_mode: IsolationMode::SingleUserScrubbed,
                allow_single_user_auto_push: false,
                max_permission_ceiling: RemotePermissionMode::Default,
            },
            publish_env: &empty_env,
        })
        .await;
        assert!(denied.is_err());

        // 2. Wrong tested tree OID -> forbidden.
        let wrong_tree = publish_new_task_branch(&NewBranchPublishRequest {
            git_bin,
            repo_dir: &work,
            remote_name: "origin",
            expected_remote_url: &remote_url,
            local_branch: "helm/task-1",
            target_branch: "helm/task-1",
            required_branch_prefix: "helm/",
            base_commit_oid: &base_oid,
            expected_tested_tree_oid: "0000000000000000000000000000000000000000",
            allowed_path_globs: &[],
            blocked_path_globs: &[],
            policy: PublishPolicyCheck {
                isolation_mode: IsolationMode::SingleUserScrubbed,
                allow_single_user_auto_push: true,
                max_permission_ceiling: RemotePermissionMode::Default,
            },
            publish_env: &empty_env,
        })
        .await;
        assert!(wrong_tree.is_err());

        // 3. Opted-in single-user host -> creates new branch cleanly.
        let ok = publish_new_task_branch(&NewBranchPublishRequest {
            git_bin,
            repo_dir: &work,
            remote_name: "origin",
            expected_remote_url: &remote_url,
            local_branch: "helm/task-1",
            target_branch: "helm/task-1",
            required_branch_prefix: "helm/",
            base_commit_oid: &base_oid,
            expected_tested_tree_oid: tree_oid,
            allowed_path_globs: &[],
            blocked_path_globs: &[],
            policy: PublishPolicyCheck {
                isolation_mode: IsolationMode::SingleUserScrubbed,
                allow_single_user_auto_push: true,
                max_permission_ceiling: RemotePermissionMode::Default,
            },
            publish_env: &empty_env,
        })
        .await
        .unwrap();
        assert_eq!(ok.status, RepoPushStatus::Pushed);
        assert_eq!(ok.commit_oid.as_deref(), Some(head_oid));

        // 4. Pushing again to an already-existing branch -> BranchAlreadyExists (never overwrites).
        let race = publish_new_task_branch(&NewBranchPublishRequest {
            git_bin,
            repo_dir: &work,
            remote_name: "origin",
            expected_remote_url: &remote_url,
            local_branch: "helm/task-1",
            target_branch: "helm/task-1",
            required_branch_prefix: "helm/",
            base_commit_oid: &base_oid,
            expected_tested_tree_oid: tree_oid,
            allowed_path_globs: &[],
            blocked_path_globs: &[],
            policy: PublishPolicyCheck {
                isolation_mode: IsolationMode::SingleUserScrubbed,
                allow_single_user_auto_push: true,
                max_permission_ceiling: RemotePermissionMode::Default,
            },
            publish_env: &empty_env,
        })
        .await
        .unwrap();
        assert_eq!(race.status, RepoPushStatus::BranchAlreadyExists);

        // 5. Timeout reconciliation confirms the pushed branch matches expected commit OID.
        let reconciled = reconcile_push_receipt(
            git_bin,
            &work,
            "origin",
            "helm/task-1",
            head_oid,
            &empty_env,
        )
        .await;
        assert_eq!(reconciled.status, RepoPushStatus::Pushed);
    }

    #[tokio::test]
    async fn publish_blocks_sensitive_files_and_private_keys() {
        let (_tmp, work, _remote, remote_url, base_oid, _) = setup_repo_and_bare_remote("secret");
        let pem = format!("-----BEGIN RSA {}-----\nabc\n-----END RSA {}-----\n", "PRIVATE KEY", "PRIVATE KEY");
        std::fs::write(work.join("notes.txt"), pem).unwrap();
        git_sync(&work, &["add", "notes.txt"]);
        git_sync(&work, &["commit", "-m", "oops"]);
        let tree_oid = git_sync(&work, &["rev-parse", "HEAD^{tree}"]);

        let res = publish_new_task_branch(&NewBranchPublishRequest {
            git_bin: Path::new("git"),
            repo_dir: &work,
            remote_name: "origin",
            expected_remote_url: &remote_url,
            local_branch: "helm/task-1",
            target_branch: "helm/task-secret",
            required_branch_prefix: "helm/",
            base_commit_oid: &base_oid,
            expected_tested_tree_oid: &tree_oid,
            allowed_path_globs: &[],
            blocked_path_globs: &[],
            policy: PublishPolicyCheck {
                isolation_mode: IsolationMode::OsSandbox,
                allow_single_user_auto_push: false,
                max_permission_ceiling: RemotePermissionMode::Default,
            },
            publish_env: &HashMap::new(),
        })
        .await;
        assert!(res.is_err());
        assert!(res.unwrap_err().message.contains("私钥"));
    }
}
