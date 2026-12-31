//! Named stashes are shared by linked worktrees. Only write into the chosen worktree.
use crate::git_ops::{
    compute_repo_state_stamp_from_porcelain_v2, ensure_not_merging, is_valid_full_oid,
    new_temp_index_path, non_empty_error, parse_porcelain_v2_status, resolve_repo_path, run_git,
    run_git_impl, snapshot_status, validate_clean_rel_path, GitActionResult, GitError, GitOutput,
    ParsedPorcelainStatus, GIT_OP_TIMEOUT,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use tokio::sync::Mutex;

// Serialize Helm's check/apply/drop sequences, including calls from different windows.
static WRITES: Mutex<()> = Mutex::const_new(());

#[derive(Debug, Serialize)]
pub struct Entry {
    index: usize,
    oid: String,
    subject: String,
    timestamp: i64,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Request {
    Push {
        stamp: String,
        paths: Vec<String>,
        message: String,
        #[serde(rename = "includeUntracked")]
        include_untracked: bool,
    },
    Pop {
        stamp: String,
        index: usize,
        oid: String,
        keep: bool,
    },
    Drop {
        index: usize,
        oid: String,
    },
}

fn repository(cwd: &Path, rel: &str) -> Result<PathBuf, GitError> {
    let repo = resolve_repo_path(cwd, rel)?;
    // Git would otherwise walk up from a nested directory and stash its parent.
    if !repo.join(".git").exists() {
        return Err(GitError::bad_request("找不到 Git 仓库"));
    }
    Ok(repo)
}

fn invalid_list() -> GitError {
    GitError::io("无法读取储藏列表")
}

async fn entries(bin: &Path, repo: &Path) -> Result<Vec<Entry>, GitError> {
    let out = run_git(
        bin,
        repo,
        &[
            "stash",
            "list",
            "--no-color",
            "--no-show-signature",
            "--format=%H%x00%ct%x00%gs",
            "-z",
        ],
        GIT_OP_TIMEOUT,
    )
    .await;
    if out.exit_code != 0 {
        return Err(GitError::io(non_empty_error(&out, "无法读取储藏列表")));
    }
    let text = out.stdout_lossy();
    let mut fields = text.split_terminator('\0');
    let mut items = Vec::new();
    while let Some(oid) = fields.next() {
        if !is_valid_full_oid(oid) {
            return Err(invalid_list());
        }
        let timestamp = fields
            .next()
            .and_then(|n| n.parse().ok())
            .ok_or_else(invalid_list)?;
        let subject = fields.next().ok_or_else(invalid_list)?.to_owned();
        items.push(Entry {
            index: items.len(),
            oid: oid.to_owned(),
            subject,
            timestamp,
        });
    }
    Ok(items)
}

pub async fn list(bin: &Path, cwd: &Path, rel: &str) -> Result<Vec<Entry>, GitError> {
    entries(bin, &repository(cwd, rel)?).await
}

fn success(message: &str) -> GitActionResult {
    GitActionResult {
        ok: true,
        message: message.to_owned(),
    }
}

fn checked(output: GitOutput) -> Result<Vec<u8>, GitError> {
    if output.exit_code != 0 {
        return Err(GitError::io(non_empty_error(&output, "Git 操作失败")));
    }
    Ok(output.stdout)
}

async fn push_selected(
    bin: &Path,
    repo: &Path,
    files: &ParsedPorcelainStatus,
    paths: &[String],
    include_untracked: bool,
    message: &str,
    previous_count: usize,
) -> Result<(), GitError> {
    let selected: BTreeSet<_> = paths.iter().map(String::as_str).collect();
    if selected.is_empty() {
        return Err(GitError::bad_request("没有可储藏的更改"));
    }
    let eligible: BTreeSet<_> = files
        .staged
        .iter()
        .chain(&files.unstaged)
        .filter(|f| include_untracked || f.status != "untracked")
        .map(|f| f.path.as_str())
        .collect();
    if !selected.is_subset(&eligible) {
        return Err(GitError::bad_request("仓库状态已变化，请刷新后重新确认"));
    }

    let mut args = vec!["stash", "push"];
    let has_selected_untracked = include_untracked
        && files
            .unstaged
            .iter()
            .any(|f| f.status == "untracked" && selected.contains(f.path.as_str()));
    if has_selected_untracked {
        args.push("--include-untracked");
    }
    if !message.is_empty() {
        args.extend(["--message", message]);
    }
    let partial = selected != eligible;
    let mut remove = BTreeSet::new();
    let mut specs = selected.clone();
    let temp = new_temp_index_path();
    let mut env = Vec::new();
    if partial {
        // A path-limited stash still snapshots the *entire* index. Give Git an
        // index based on HEAD containing only the selected staged changes.
        for file in &files.staged {
            if !selected.contains(file.path.as_str()) {
                continue;
            }
            if file.status == "deleted" {
                remove.insert(file.path.as_str());
            } else if file.status == "renamed" {
                if let Some(source) = file.old_path.as_deref() {
                    remove.insert(source);
                }
            }
        }
        for path in selected.union(&remove) {
            validate_clean_rel_path(path, false)?;
            if path.contains('\u{fffd}')
                || repo.join(path).is_dir()
                || (remove.contains(path) && repo.join(path).symlink_metadata().is_ok())
            {
                return Err(GitError::bad_request(
                    "无法单独储藏该路径，请检查重命名或目录替换",
                ));
            }
        }
        // Paths removed from the index are already in the stash's index tree
        // but Git rejects them as cleanup pathspecs.
        specs.retain(|p| !remove.contains(p));
        env.push(("GIT_INDEX_FILE", temp.0.as_os_str()));
        checked(run_git_impl(bin, repo, &env, &["read-tree", "HEAD"], GIT_OP_TIMEOUT).await)?;
        if !files.staged.is_empty() {
            let tree = checked(run_git(bin, repo, &["write-tree"], GIT_OP_TIMEOUT).await)?;
            let tree = String::from_utf8_lossy(&tree);
            let mut reset = vec!["--literal-pathspecs", "reset", "-q", tree.trim(), "--"];
            reset.extend(selected.union(&remove).copied());
            checked(run_git_impl(bin, repo, &env, &reset, GIT_OP_TIMEOUT).await)?;
        }
        if specs.is_empty() {
            args.push("--staged");
        } else {
            args.insert(0, "--literal-pathspecs");
            args.push("--");
            args.extend(specs.iter().copied());
        }
    }
    let out = run_git_impl(bin, repo, &env, &args, GIT_OP_TIMEOUT).await;
    if out.exit_code != 0 {
        return Err(GitError::io(non_empty_error(&out, "储藏失败")));
    }
    // Git also exits successfully for a no-op. Never reset real paths on a no-op.
    if entries(bin, repo).await?.len() <= previous_count {
        return Err(GitError::bad_request("没有可储藏的更改"));
    }
    if partial {
        if !remove.is_empty() && !specs.is_empty() {
            if remove
                .iter()
                .any(|p| repo.join(p).symlink_metadata().is_ok())
            {
                return Err(GitError::bad_request("仓库状态已变化，请刷新后重新确认"));
            }
            let mut restore = vec![
                "--literal-pathspecs",
                "restore",
                "--source=HEAD",
                "--worktree",
                "--",
            ];
            restore.extend(remove.iter().copied());
            checked(run_git(bin, repo, &restore, GIT_OP_TIMEOUT).await)?;
        }
        let mut reset = vec!["--literal-pathspecs", "reset", "-q", "HEAD", "--"];
        reset.extend(selected.union(&remove).copied());
        checked(run_git(bin, repo, &reset, GIT_OP_TIMEOUT).await)?;
    }
    Ok(())
}

async fn apply_entry(bin: &Path, repo: &Path, oid: &str, has_staged: bool) -> Result<(), GitError> {
    if !has_staged {
        checked(
            run_git(
                bin,
                repo,
                &["stash", "apply", "--index", oid],
                GIT_OP_TIMEOUT,
            )
            .await,
        )?;
        return Ok(());
    }
    // With unrelated staged changes, a failed "apply --index" can reset
    // those entries to HEAD. Apply normally, then restore only the saved
    // index paths, and only if their current index still matches the base.
    let base = format!("{oid}^1");
    let index = format!("{oid}^2");
    let names = checked(
        run_git(
            bin,
            repo,
            &[
                "diff",
                "--name-only",
                "--no-renames",
                "-z",
                &base,
                &index,
                "--",
            ],
            GIT_OP_TIMEOUT,
        )
        .await,
    )?;
    let names =
        std::str::from_utf8(&names).map_err(|_| GitError::bad_request("无法读取储藏列表"))?;
    let paths: Vec<_> = names.split_terminator('\0').collect();
    if !paths.is_empty() {
        let mut check = vec![
            "--literal-pathspecs",
            "diff",
            "--cached",
            "--quiet",
            &base,
            "--",
        ];
        check.extend(&paths);
        if run_git(bin, repo, &check, GIT_OP_TIMEOUT).await.exit_code != 0 {
            return Err(GitError::bad_request(
                "目标文件的暂存版本已变化，请先处理当前暂存的更改",
            ));
        }
    }
    checked(
        run_git(
            bin,
            repo,
            &["-c", "stash.index=false", "stash", "apply", oid],
            GIT_OP_TIMEOUT,
        )
        .await,
    )?;
    if !paths.is_empty() {
        let mut reset = vec!["--literal-pathspecs", "reset", "-q", &index, "--"];
        reset.extend(paths);
        checked(run_git(bin, repo, &reset, GIT_OP_TIMEOUT).await)?;
    }
    Ok(())
}

pub async fn execute(
    bin: &Path,
    cwd: &Path,
    rel: &str,
    request: Request,
) -> Result<GitActionResult, GitError> {
    let _guard = WRITES.lock().await;
    let repo = repository(cwd, rel)?;
    let previous = entries(bin, &repo).await?;
    if let Request::Drop { index, oid } = request {
        if !previous.get(index).is_some_and(|entry| entry.oid == oid) {
            return Err(GitError::bad_request("储藏列表已变化，请重新选择"));
        }
        let selector = format!("stash@{{{index}}}");
        let drop = run_git(bin, &repo, &["stash", "drop", &selector], GIT_OP_TIMEOUT).await;
        if drop.exit_code != 0 {
            return Err(GitError::io(non_empty_error(&drop, "删除储藏失败")));
        }
        return Ok(success("已删除储藏"));
    }
    let expected = match &request {
        Request::Push { stamp, .. } | Request::Pop { stamp, .. } => stamp,
        Request::Drop { .. } => unreachable!(),
    };
    ensure_not_merging(bin, &repo).await?;
    let status = snapshot_status(bin, &repo).await;
    if status.exit_code != 0 {
        return Err(GitError::io(non_empty_error(
            &status,
            "无法读取 git status",
        )));
    }
    let files = parse_porcelain_v2_status(&status.stdout, rel);
    if compute_repo_state_stamp_from_porcelain_v2(&repo, status.stdout).await != *expected {
        return Err(GitError::bad_request("仓库状态已变化，请刷新后重新确认"));
    }
    match request {
        Request::Push {
            message,
            include_untracked,
            paths,
            ..
        } => {
            push_selected(
                bin,
                &repo,
                &files,
                &paths,
                include_untracked,
                message.trim(),
                previous.len(),
            )
            .await?;
            Ok(success("已储藏当前更改"))
        }
        Request::Pop {
            index, oid, keep, ..
        } => {
            if !previous.get(index).is_some_and(|entry| entry.oid == oid) {
                return Err(GitError::bad_request("储藏列表已变化，请重新选择"));
            }
            // Apply the immutable object, never an ordinal that another client can shift.
            if let Err(error) = apply_entry(bin, &repo, &oid, !files.staged.is_empty()).await {
                return Err(GitError::io(format!(
                    "取出未完成，已保留储藏。请检查工作区：{}",
                    error.message
                )));
            }
            if keep {
                return Ok(success("已取出更改并保留储藏"));
            }

            // A successful apply must never be retried because cleanup failed.
            let unchanged = entries(bin, &repo)
                .await
                .is_ok_and(|items| items.get(index).is_some_and(|entry| entry.oid == oid));
            if unchanged {
                let selector = format!("stash@{{{index}}}");
                let drop = run_git(bin, &repo, &["stash", "drop", &selector], GIT_OP_TIMEOUT).await;
                if drop.exit_code == 0 {
                    return Ok(success("已取出储藏"));
                }
            }
            Ok(success("更改已取出，未能移除原储藏，请检查储藏列表"))
        }
        Request::Drop { .. } => unreachable!(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git_ops::{
        compute_repo_state_stamp, read_workspace_git_snapshot,
        tests::{git_sync_cmd as git, init_repo, TempDir},
        RepoSummary,
    };
    use std::fs;

    fn bin() -> &'static Path {
        Path::new("git")
    }

    fn select(repo: &RepoSummary, selection: &[&str]) -> Request {
        let mut request = push(repo, true);
        if let Request::Push {
            paths,
            include_untracked,
            ..
        } = &mut request
        {
            paths.retain(|p| selection.contains(&p.as_str()));
            *include_untracked = repo
                .unstaged
                .iter()
                .any(|f| f.status == "untracked" && paths.contains(&f.path));
        }
        request
    }

    #[tokio::test]
    async fn partial_stash_keeps_other_staged_and_unstaged_versions_out() {
        let temp = TempDir::new("stash-partial");
        let cwd = &temp.path;
        setup(cwd);
        fs::write(cwd.join("other.txt"), "original\n").unwrap();
        git(cwd, &["add", "."]);
        git(cwd, &["commit", "-m", "other"]);
        for path in ["file.txt", "other.txt", "added.txt"] {
            fs::write(cwd.join(path), "staged\n").unwrap();
            git(cwd, &["add", path]);
            fs::write(cwd.join(path), "working\n").unwrap();
        }
        fs::write(cwd.join("draft [1].txt"), "selected").unwrap();
        fs::write(cwd.join("draft 1.txt"), "untouched").unwrap();
        let initial = snapshot(cwd, ".").await;
        execute(
            bin(),
            cwd,
            ".",
            select(&initial, &["file.txt", "draft [1].txt"]),
        )
        .await
        .unwrap();
        let check_untouched = || {
            for path in ["other.txt", "added.txt"] {
                assert_eq!(git(cwd, &["show", &format!(":{path}")]), "staged\n");
                assert_eq!(fs::read_to_string(cwd.join(path)).unwrap(), "working\n");
            }
            assert_eq!(
                fs::read_to_string(cwd.join("draft 1.txt")).unwrap(),
                "untouched"
            );
        };
        check_untouched();
        assert_eq!(
            git(cwd, &["stash", "show", "-u", "--name-only"]),
            "draft [1].txt\nfile.txt\n"
        );
        assert_eq!(
            git(cwd, &["diff", "--name-only", "HEAD", "stash^2"]),
            "file.txt\n"
        );
        assert_eq!(fs::read_to_string(cwd.join("file.txt")).unwrap(), "base\n");
        assert!(!cwd.join("draft [1].txt").exists());
        let current = snapshot(cwd, ".").await;
        let saved = list(bin(), cwd, ".").await.unwrap();
        execute(bin(), cwd, ".", pop(&current, &saved[0], false))
            .await
            .unwrap();
        check_untouched();
        assert_eq!(git(cwd, &["show", ":file.txt"]), "staged\n");
        assert_eq!(
            fs::read_to_string(cwd.join("file.txt")).unwrap(),
            "working\n"
        );
        assert_eq!(
            fs::read_to_string(cwd.join("draft [1].txt")).unwrap(),
            "selected"
        );
    }

    #[tokio::test]
    async fn partial_stash_handles_staged_deletions_and_renames() {
        for rename in [false, true] {
            let temp = TempDir::new("stash-delete");
            let cwd = &temp.path;
            setup(cwd);
            let target = if rename {
                git(cwd, &["mv", "file.txt", "renamed.txt"]);
                "renamed.txt"
            } else {
                git(cwd, &["rm", "file.txt"]);
                "file.txt"
            };
            fs::write(cwd.join(".gitignore"), "other\n").unwrap();
            if !rename {
                fs::write(cwd.join("other-untracked.txt"), "keep\n").unwrap();
            } else {
                git(cwd, &["add", ".gitignore"]);
            }
            let initial = snapshot(cwd, ".").await;
            let mut req = select(&initial, &[target]);
            if let Request::Push {
                include_untracked, ..
            } = &mut req
            {
                if !rename {
                    *include_untracked = true;
                }
            }
            execute(bin(), cwd, ".", req).await.unwrap();
            assert_eq!(fs::read_to_string(cwd.join("file.txt")).unwrap(), "base\n");
            assert!(!cwd.join("renamed.txt").exists());
            if rename {
                assert_eq!(git(cwd, &["status", "--short"]), "M  .gitignore\n");
            } else {
                assert_eq!(
                    git(cwd, &["status", "--short"]),
                    " M .gitignore\n?? other-untracked.txt\n"
                );
            }
            let current = snapshot(cwd, ".").await;
            let saved = list(bin(), cwd, ".").await.unwrap();
            execute(bin(), cwd, ".", pop(&current, &saved[0], false))
                .await
                .unwrap();
            assert!(!cwd.join("file.txt").exists());
            assert_eq!(cwd.join("renamed.txt").exists(), rename);
            assert_eq!(
                fs::read_to_string(cwd.join(".gitignore")).unwrap(),
                "other\n"
            );
            if rename {
                assert_eq!(git(cwd, &["show", ":.gitignore"]), "other\n");
            } else {
                assert_eq!(
                    fs::read_to_string(cwd.join("other-untracked.txt")).unwrap(),
                    "keep\n"
                );
            }
        }
    }

    fn setup(path: &Path) {
        init_repo(path);
        fs::write(path.join("file.txt"), "base\n").unwrap();
        fs::write(path.join(".gitignore"), "*.log\n").unwrap();
        git(path, &["add", "."]);
        git(path, &["commit", "-m", "initial"]);
    }

    async fn snapshot(cwd: &Path, rel: &str) -> RepoSummary {
        read_workspace_git_snapshot(bin(), cwd, None)
            .await
            .unwrap()
            .repos
            .into_iter()
            .find(|r| r.rel_path == rel)
            .unwrap()
    }

    fn push(repo: &RepoSummary, include_untracked: bool) -> Request {
        Request::Push {
            stamp: repo.index_stamp.clone(),
            paths: repo
                .staged
                .iter()
                .chain(&repo.unstaged)
                .filter(|f| include_untracked || f.status != "untracked")
                .map(|f| f.path.clone())
                .collect(),
            message: "  --note: 保留 100%  ".into(),
            include_untracked,
        }
    }

    fn pop(repo: &RepoSummary, entry: &Entry, keep: bool) -> Request {
        Request::Pop {
            stamp: repo.index_stamp.clone(),
            index: entry.index,
            oid: entry.oid.clone(),
            keep,
        }
    }

    fn drop_req(entry: &Entry) -> Request {
        Request::Drop {
            index: entry.index,
            oid: entry.oid.clone(),
        }
    }

    #[tokio::test]
    async fn drops_selected_stash_with_oid_check_and_leaves_worktree_untouched() {
        for rel in [".", "services/api"] {
            let temp = TempDir::new("stash-drop");
            let cwd = &temp.path;
            let repo = cwd.join(rel);
            setup(&repo);
            if rel != "." {
                setup(&cwd.join("other"));
                fs::write(cwd.join("other/file.txt"), "other-stash\n").unwrap();
                git(&cwd.join("other"), &["stash", "push", "-m", "other"]);
            }
            let file = repo.join("file.txt");
            fs::write(&file, "first\n").unwrap();
            git(&repo, &["stash", "push", "-m", "first"]);
            let only_first = list(bin(), cwd, rel).await.unwrap();
            fs::write(&file, "second\n").unwrap();
            git(&repo, &["stash", "push", "-m", "second"]);
            // Unrelated staged and unstaged changes must stay untouched and not block drop.
            fs::write(&file, "staged\n").unwrap();
            git(&repo, &["add", "file.txt"]);
            fs::write(&file, "working\n").unwrap();

            // Stale index/oid pair from before the second stash must be rejected.
            assert!(execute(bin(), cwd, rel, drop_req(&only_first[0]))
                .await
                .is_err());
            let saved = list(bin(), cwd, rel).await.unwrap();
            assert_eq!(saved.len(), 2);

            // Drop the older stash (index 1); newer stash (index 0) and worktree remain intact.
            let res = execute(bin(), cwd, rel, drop_req(&saved[1])).await.unwrap();
            assert!(res.ok);
            let after = list(bin(), cwd, rel).await.unwrap();
            assert_eq!(after.len(), 1);
            assert_eq!(after[0].oid, saved[0].oid);
            assert_eq!(git(&repo, &["show", ":file.txt"]), "staged\n");
            assert_eq!(fs::read_to_string(&file).unwrap(), "working\n");
            if rel != "." {
                assert_eq!(list(bin(), cwd, "other").await.unwrap().len(), 1);
            }
        }
    }

    #[tokio::test]
    async fn drops_stash_even_while_conflicted_and_rejects_invalid_targets() {
        let temp = TempDir::new("stash-drop-conflict");
        let cwd = &temp.path;
        setup(cwd);
        fs::create_dir(cwd.join("subdir")).unwrap();
        let file = cwd.join("file.txt");
        fs::write(&file, "stashed\n").unwrap();
        git(cwd, &["stash", "push", "-m", "old"]);
        let saved = list(bin(), cwd, ".").await.unwrap();
        for bad in ["..", "subdir"] {
            assert!(execute(bin(), cwd, bad, drop_req(&saved[0])).await.is_err());
        }
        fs::write(&file, "conflicting\n").unwrap();
        git(cwd, &["commit", "-am", "conflict"]);
        // Force a merge conflict via stash apply so worktree is unmerged.
        let dirty = snapshot(cwd, ".").await;
        assert!(execute(bin(), cwd, ".", pop(&dirty, &saved[0], false))
            .await
            .is_err());
        assert!(crate::git_merge::unmerged(bin(), cwd).await.unwrap());
        // Dropping the stash still succeeds without touching unmerged files.
        execute(bin(), cwd, ".", drop_req(&saved[0])).await.unwrap();
        assert!(list(bin(), cwd, ".").await.unwrap().is_empty());
        assert!(crate::git_merge::unmerged(bin(), cwd).await.unwrap());
    }

    #[tokio::test]
    async fn restores_index_and_worktree_in_single_and_nested_repos() {
        for rel in [".", "services/api"] {
            let temp = TempDir::new("stash-roundtrip");
            let cwd = &temp.path;
            let repo = cwd.join(rel);
            setup(&repo);
            if rel != "." {
                setup(&cwd.join("other"));
                fs::write(cwd.join("other/file.txt"), "unrelated\n").unwrap();
            }
            let file = repo.join("file.txt");
            fs::write(&file, "staged\n").unwrap();
            git(&repo, &["add", "file.txt"]);
            fs::write(&file, "working\n").unwrap();
            fs::write(repo.join("draft [1].txt"), "draft").unwrap();
            fs::write(repo.join("ignored.log"), "ignored").unwrap();
            let before = snapshot(cwd, rel).await;
            assert_eq!(before.stash_count, 0);
            execute(bin(), cwd, rel, push(&before, true)).await.unwrap();
            assert_eq!(fs::read_to_string(&file).unwrap(), "base\n");
            assert!(!repo.join("draft [1].txt").exists());
            assert!(repo.join("ignored.log").exists());
            let clean = snapshot(cwd, rel).await;
            assert_eq!(clean.total_changed, 0);
            assert_eq!(clean.stash_count, 1);
            assert_eq!(
                compute_repo_state_stamp(bin(), &repo).await,
                clean.index_stamp
            );
            let saved = list(bin(), cwd, rel).await.unwrap();
            assert_eq!(saved.len(), 1);
            assert!(saved[0].subject.ends_with("--note: 保留 100%"));
            assert!(saved[0].timestamp > 0);
            execute(bin(), cwd, rel, pop(&clean, &saved[0], false))
                .await
                .unwrap();
            assert!(list(bin(), cwd, rel).await.unwrap().is_empty());
            assert_eq!(git(&repo, &["show", ":file.txt"]), "staged\n");
            assert_eq!(fs::read_to_string(file).unwrap(), "working\n");
            assert_eq!(
                fs::read_to_string(repo.join("draft [1].txt")).unwrap(),
                "draft"
            );
            if rel != "." {
                assert!(list(bin(), cwd, "other").await.unwrap().is_empty());
                assert_eq!(
                    fs::read_to_string(cwd.join("other/file.txt")).unwrap(),
                    "unrelated\n"
                );
            }
        }
    }

    #[tokio::test]
    async fn untracked_opt_out_noop_and_keep() {
        let temp = TempDir::new("stash-untracked");
        let cwd = &temp.path;
        setup(cwd);
        fs::write(cwd.join("new.txt"), "new").unwrap();
        let untracked = snapshot(cwd, ".").await;
        assert!(execute(bin(), cwd, ".", push(&untracked, false))
            .await
            .is_err());
        assert!(list(bin(), cwd, ".").await.unwrap().is_empty());
        fs::write(cwd.join("file.txt"), "tracked\n").unwrap();
        let current = snapshot(cwd, ".").await;
        execute(bin(), cwd, ".", push(&current, false))
            .await
            .unwrap();
        assert!(cwd.join("new.txt").exists());
        let saved = list(bin(), cwd, ".").await.unwrap();
        let next = snapshot(cwd, ".").await;
        execute(bin(), cwd, ".", pop(&next, &saved[0], true))
            .await
            .unwrap();
        assert_eq!(list(bin(), cwd, ".").await.unwrap()[0].oid, saved[0].oid);
        assert_eq!(
            fs::read_to_string(cwd.join("file.txt")).unwrap(),
            "tracked\n"
        );
    }

    #[tokio::test]
    async fn rejects_stale_worktree_and_reordered_entry_then_pops_selected_older_stash() {
        let temp = TempDir::new("stash-selection");
        let cwd = &temp.path;
        setup(cwd);
        let file = cwd.join("file.txt");
        fs::write(&file, "first\n").unwrap();
        let first = snapshot(cwd, ".").await;
        fs::write(&file, "first updated\n").unwrap();
        assert!(execute(bin(), cwd, ".", push(&first, true)).await.is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), "first updated\n");
        git(cwd, &["stash", "push"]);
        let old = list(bin(), cwd, ".").await.unwrap();
        fs::write(&file, "second\n").unwrap();
        git(cwd, &["stash", "push", "-m", "second"]);
        let current = snapshot(cwd, ".").await;
        assert!(execute(bin(), cwd, ".", pop(&current, &old[0], false))
            .await
            .is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), "base\n");
        let saved = list(bin(), cwd, ".").await.unwrap();
        assert_eq!(saved.len(), 2);
        assert_eq!(saved[1].index, 1);
        execute(bin(), cwd, ".", pop(&current, &saved[1], false))
            .await
            .unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "first updated\n");
        assert_eq!(list(bin(), cwd, ".").await.unwrap()[0].oid, saved[0].oid);
    }

    #[tokio::test]
    async fn failed_restore_preserves_stash_and_rejects_invalid_targets() {
        let temp = TempDir::new("stash-conflict");
        let cwd = &temp.path;
        setup(cwd);
        fs::create_dir(cwd.join("subdir")).unwrap();
        let file = cwd.join("file.txt");
        fs::write(&file, "stashed\n").unwrap();
        let current = snapshot(cwd, ".").await;
        for bad in ["..", "subdir"] {
            assert!(execute(bin(), cwd, bad, push(&current, true))
                .await
                .is_err());
        }
        git(cwd, &["stash", "push"]);
        let saved = list(bin(), cwd, ".").await.unwrap();
        fs::write(&file, "conflicting change\n").unwrap();
        git(cwd, &["commit", "-am", "conflict"]);
        let dirty = snapshot(cwd, ".").await;
        let err = execute(bin(), cwd, ".", pop(&dirty, &saved[0], false))
            .await
            .unwrap_err();
        assert!(err.message.contains("已保留储藏"));
        assert_eq!(list(bin(), cwd, ".").await.unwrap()[0].oid, saved[0].oid);
        assert!(crate::git_merge::unmerged(bin(), cwd).await.unwrap());
        let conflict = snapshot(cwd, ".").await;
        assert!(execute(bin(), cwd, ".", push(&conflict, true))
            .await
            .is_err());
    }

    #[tokio::test]
    async fn observes_stash_only_changes_in_linked_worktree() {
        let temp = TempDir::new("stash-linked");
        let cwd = &temp.path;
        let main = cwd.join("main");
        setup(&main);
        git(&main, &["worktree", "add", "-b", "other", "../other"]);
        let other = cwd.join("other");
        let before = compute_repo_state_stamp(bin(), &other).await;
        fs::write(main.join("file.txt"), "shared\n").unwrap();
        git(&main, &["stash", "push"]);
        let after = compute_repo_state_stamp(bin(), &other).await;
        assert_ne!(before, after);
        let target = snapshot(cwd, "other").await;
        assert_eq!(target.stash_count, 1);
        assert_eq!(target.index_stamp, after);
        let saved = list(bin(), cwd, "other").await.unwrap();
        execute(bin(), cwd, "other", pop(&target, &saved[0], false))
            .await
            .unwrap();
        assert_eq!(
            fs::read_to_string(other.join("file.txt")).unwrap(),
            "shared\n"
        );
        assert_eq!(fs::read_to_string(main.join("file.txt")).unwrap(), "base\n");
    }
}
