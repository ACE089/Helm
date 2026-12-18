//! Merge a selected local or remote branch without changing upstream tracking.
use super::*;
use crate::git_merge;

#[derive(Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    branch: String,
    source: String,
    head: String,
    source_oid: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    plan: Plan,
    count: u32,
    commits: Vec<GitPreviewCommit>,
    files: usize,
    fast_forward: bool,
    conflicts: Option<Vec<String>>,
}

async fn inspect(
    bin: &Path,
    repo: &Path,
    branch: &str,
    source: &str,
    fetch: bool,
) -> Result<Plan, GitError> {
    let branch = validate_branch_name(bin, repo, branch).await?;
    let source = validate_ref(bin, repo, source, false).await?;
    require_current(bin, repo, branch).await?;
    ensure_no_operation(bin, repo).await?;
    if git_merge::unmerged(bin, repo).await? {
        return Err(GitError::bad_request("请先解决工作区中的冲突"));
    }
    if source == format!("refs/heads/{branch}") || !ref_exists(bin, repo, source).await? {
        return Err(GitError::bad_request("请选择当前分支以外的有效来源分支"));
    }
    if source.starts_with("refs/remotes/") {
        let (remote, name) =
            remote_ref_parts(source).ok_or_else(|| GitError::bad_request("远程分支无效"))?;
        validate_branch_name(bin, repo, name).await?;
        if fetch {
            fetch_remote_branch(bin, repo, remote, name).await?;
        } else {
            validate_remote(bin, repo, remote).await?;
        }
    }
    let source_oid = resolve_commit(bin, repo, &format!("{source}^{{commit}}")).await?;
    let head = resolve_commit(bin, repo, "HEAD^{commit}").await?;
    Ok(Plan {
        branch: branch.to_owned(),
        source: source.to_owned(),
        head,
        source_oid,
    })
}

// No index or working tree changes. Older Git versions may not support --write-tree.
async fn predicted_conflicts(
    bin: &Path,
    repo: &Path,
    head: &str,
    tip: &str,
) -> Option<Vec<String>> {
    let result = run_git(
        bin,
        repo,
        &[
            "merge-tree",
            "--write-tree",
            "--name-only",
            "--no-messages",
            "-z",
            head,
            tip,
        ],
        QUERY_TIMEOUT,
    )
    .await;
    match result.exit_code {
        0 => Some(Vec::new()),
        1 => {
            let paths: Vec<_> = result
                .stdout_lossy()
                .split('\0')
                .skip(1)
                .take_while(|path| !path.is_empty())
                .map(String::from)
                .collect();
            (!paths.is_empty()).then_some(paths)
        }
        _ => None,
    }
}

pub async fn preview(
    bin: &Path,
    cwd: &Path,
    rel: &str,
    branch: &str,
    source: &str,
) -> Result<Preview, GitError> {
    let repo = checked_repo(cwd, rel)?;
    let plan = inspect(bin, &repo, branch, source, true).await?;
    let (head, tip) = (&plan.head, &plan.source_oid);
    let base = run_git(bin, &repo, &["merge-base", head, tip], QUERY_TIMEOUT).await;
    if base.exit_code != 0 {
        return Err(GitError::bad_request(
            "找不到共同祖先，请检查分支或仓库历史是否完整",
        ));
    }
    let base = base.stdout_lossy();
    let fast_forward = base.trim() == head;
    let range = format!("{head}..{tip}");
    let counts = run_git(bin, &repo, &["rev-list", "--count", &range], QUERY_TIMEOUT).await;
    let log = run_git(
        bin,
        &repo,
        &[
            "log",
            &format!("--max-count={PREVIEW_COMMITS}"),
            "--format=%h%x09%s",
            &range,
        ],
        QUERY_TIMEOUT,
    )
    .await;
    let diff = run_git(
        bin,
        &repo,
        &["diff", "--name-only", "-z", base.trim(), tip, "--"],
        QUERY_TIMEOUT,
    )
    .await;
    if counts.exit_code != 0 || log.exit_code != 0 || diff.exit_code != 0 {
        return Err(GitError::io("无法读取合并预览"));
    }
    let count = counts
        .stdout_lossy()
        .trim()
        .parse()
        .map_err(|_| GitError::io("无法统计提交数"))?;
    let conflicts = if fast_forward || count == 0 {
        Some(Vec::new())
    } else {
        predicted_conflicts(bin, &repo, head, tip).await
    };
    Ok(Preview {
        plan,
        count,
        commits: parse_commits(&log),
        files: diff.stdout.iter().filter(|&&b| b == 0).count(),
        fast_forward,
        conflicts,
    })
}

pub async fn execute(
    bin: &Path,
    cwd: &Path,
    rel: &str,
    plan: Plan,
) -> Result<GitSyncResult, GitError> {
    let repo = checked_repo(cwd, rel)?;
    if inspect(bin, &repo, &plan.branch, &plan.source, false).await? != plan {
        return Err(GitError::bad_request("分支已更新，请重新预览后再合并"));
    }
    let source = plan
        .source
        .trim_start_matches("refs/heads/")
        .trim_start_matches("refs/remotes/");
    let message = format!("Merge branch '{source}' into {}", plan.branch);
    let result = run_git(
        bin,
        &repo,
        &[
            "-c",
            "merge.conflictStyle=diff3",
            "merge",
            "--ff",
            "--no-squash",
            "--commit",
            "--no-edit",
            "--autostash",
            "-m",
            &message,
            &plan.source_oid,
        ],
        FETCH_TIMEOUT,
    )
    .await;
    if git_merge::unmerged(bin, &repo).await? {
        let output = if git_merge::head(&repo).is_some() {
            "合并时发现冲突，可在改动面板中处理"
        } else {
            "恢复本地修改时出现冲突，Git 已保留 stash 备份"
        };
        return Ok(GitSyncResult {
            ok: false,
            output: output.into(),
        });
    }
    if result.exit_code != 0 {
        return Err(GitError::io(message_of(&result, "合并失败")));
    }
    Ok(GitSyncResult {
        ok: true,
        output: format!("已将 {source} 合入 {}", plan.branch),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git_branches::tests::setup_repo_with_remote;
    use crate::git_ops::tests::{git_sync_cmd as git, init_repo};
    use std::fs;

    fn commit(repo: &Path, path: &str, text: &str) {
        fs::write(repo.join(path), text).unwrap();
        git(repo, &["add", path]);
        git(repo, &["commit", "-m", text]);
    }

    #[tokio::test]
    async fn unpublished_topic_fetches_main_without_tracking_or_publishing() {
        let bin = Path::new("git");
        let (ws, remote, repo) = setup_repo_with_remote();
        let sibling = ws.path.join("sibling");
        init_repo(&sibling);
        git(
            &repo,
            &["switch", "--no-track", "-c", "topic", "origin/main"],
        );
        let other = ws.path.join("other");
        git(&repo, &["worktree", "add", other.to_str().unwrap(), "main"]);
        commit(&other, "new.txt", "incoming");
        // Push from a separate clone so our cached remote ref is stale.
        let clone = ws.path.join("publisher");
        git(
            &ws.path,
            &[
                "clone",
                remote.path.join("remote.git").to_str().unwrap(),
                "publisher",
            ],
        );
        git(&clone, &["fetch", other.to_str().unwrap(), "main"]);
        git(&clone, &["push", "origin", "FETCH_HEAD:refs/heads/main"]);
        fs::write(repo.join("a.txt"), "local edits").unwrap();
        let source = "refs/remotes/origin/main";
        let p = preview(bin, &ws.path, "repo", "topic", source)
            .await
            .unwrap();
        assert!(p.fast_forward);
        assert_eq!((p.count, p.files), (1, 1));
        assert_eq!(p.commits[0].subject, "incoming");
        assert!(!repo.join("new.txt").exists());
        assert!(execute(bin, &ws.path, "repo", p.plan).await.unwrap().ok);
        assert_eq!(
            fs::read_to_string(repo.join("new.txt")).unwrap(),
            "incoming"
        );
        assert_eq!(
            fs::read_to_string(repo.join("a.txt")).unwrap(),
            "local edits"
        );
        assert!(!sibling.join("new.txt").exists());
        assert_eq!(git(&repo, &["branch", "--show-current"]).trim(), "topic");
        assert!(info(bin, &repo, ".").await.unwrap().upstream.is_none());
        assert!(git(&repo, &["ls-remote", "--heads", "origin", "topic"]).is_empty());
        assert_eq!(
            preview(bin, &repo, ".", "topic", source)
                .await
                .unwrap()
                .count,
            0
        );
    }

    #[tokio::test]
    async fn merge_from_occupied_branch_keeps_tracking_and_both_parents() {
        let bin = Path::new("git");
        let (ws, _remote, repo) = setup_repo_with_remote();
        let other = ws.path.join("topic");
        git(
            &repo,
            &["worktree", "add", "-b", "topic", other.to_str().unwrap()],
        );
        commit(&other, "topic.txt", "topic change");
        commit(&repo, "main.txt", "main change");
        let p = preview(bin, &repo, ".", "main", "refs/heads/topic")
            .await
            .unwrap();
        assert!(!p.fast_forward);
        assert_eq!(p.count, 1);
        assert!(execute(bin, &repo, ".", p.plan).await.unwrap().ok);
        assert_eq!(
            git(&repo, &["rev-parse", "HEAD^2"]),
            git(&other, &["rev-parse", "HEAD"])
        );
        assert!(!other.join("main.txt").exists());
        assert_eq!(
            info(bin, &repo, ".").await.unwrap().upstream.as_deref(),
            Some("origin/main")
        );
    }

    #[tokio::test]
    async fn predicts_conflict_and_leaves_it_to_merge_editor() {
        let bin = Path::new("git");
        let (_ws, _remote, repo) = setup_repo_with_remote();
        git(&repo, &["switch", "-c", "topic"]);
        commit(&repo, "a.txt", "ours");
        git(&repo, &["switch", "main"]);
        commit(&repo, "a.txt", "theirs");
        let source = "refs/heads/topic";
        let p = preview(bin, &repo, ".", "main", source).await.unwrap();
        assert_eq!(p.conflicts.unwrap(), vec!["a.txt"]);
        assert!(git_merge::head(&repo).is_none());
        assert!(!execute(bin, &repo, ".", p.plan).await.unwrap().ok);
        assert!(git_merge::head(&repo).is_some());
        assert!(git_merge::unmerged(bin, &repo).await.unwrap());
        assert!(preview(bin, &repo, ".", "main", source).await.is_err());
        git(&repo, &["merge", "--abort"]);
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "theirs");
    }

    #[tokio::test]
    async fn rejects_bad_sources_and_stale_previews() {
        let bin = Path::new("git");
        let (_ws, _remote, repo) = setup_repo_with_remote();
        for source in [
            "--abort",
            "refs/heads/main",
            "refs/heads/main~1",
            "refs/remotes/origin/HEAD",
            "refs/heads/missing",
        ] {
            assert!(preview(bin, &repo, ".", "main", source).await.is_err());
        }
        git(&repo, &["switch", "-c", "topic"]);
        commit(&repo, "b.txt", "incoming");
        git(&repo, &["switch", "main"]);
        let source = "refs/heads/topic";
        let p = preview(bin, &repo, ".", "main", source).await.unwrap();
        git(&repo, &["switch", "-c", "same-tip"]);
        assert!(execute(bin, &repo, ".", p.plan).await.is_err());
        git(&repo, &["switch", "main"]);
        let p = preview(bin, &repo, ".", "main", source).await.unwrap();
        commit(&repo, "c.txt", "moved");
        assert!(execute(bin, &repo, ".", p.plan).await.is_err());
        let p = preview(bin, &repo, ".", "main", source).await.unwrap();
        git(&repo, &["branch", "-f", "topic", "HEAD"]);
        assert!(execute(bin, &repo, ".", p.plan).await.is_err());
        assert!(!repo.join("b.txt").exists());
    }
}
