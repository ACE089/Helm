//! Git owns the operation and its lifetime. Never infer completion from the last UI action.
use crate::git_ops::{
    non_empty_error, read_snapshot_stamp, resolve_file_inside_repo, resolve_repo_path, run_git,
    GitError, GIT_OP_TIMEOUT, MAX_WORKTREE_HASH_BYTES,
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Request {
    Read {
        path: String,
    },
    Resolve {
        path: String,
        version: String,
        result: Resolution,
    },
    Finish {
        head: String,
        stamp: String,
        message: String,
    },
    Abort {
        head: String,
        stamp: String,
    },
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Resolution {
    Text { text: String },
    Ours,
    Theirs,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Conflict {
    version: String,
    base: Option<String>,
    ours: Option<String>,
    theirs: Option<String>,
    has_ours: bool,
    has_theirs: bool,
    working: Option<String>,
    binary: bool,
}

// .git is a pointer in linked worktrees. MERGE_HEAD and index are worktree-local.
fn git_dir(repo: &Path) -> PathBuf {
    let dot = repo.join(".git");
    if dot.is_file() {
        if let Ok(pointer) = fs::read_to_string(&dot) {
            if let Some(dir) = pointer.trim_end().strip_prefix("gitdir: ") {
                return repo.join(dir);
            }
        }
    }
    dot
}

pub fn head(repo: &Path) -> Option<String> {
    let path = git_dir(repo).join("MERGE_HEAD");
    if !fs::symlink_metadata(&path).is_ok_and(|m| m.is_file() && m.len() < 4096) {
        return None;
    }
    let value = fs::read_to_string(path).ok()?;
    let value = value.trim();
    (!value.is_empty()
        && value
            .lines()
            .all(|id| matches!(id.len(), 40 | 64) && id.bytes().all(|c| c.is_ascii_hexdigit())))
    .then(|| value.to_owned())
}

// The metadata portion of the review snapshot. Merge confirmations use the full index_stamp.
pub fn stamp(repo: &Path) -> String {
    let dir = git_dir(repo);
    ["index", "MERGE_HEAD", "HEAD"]
        .map(|key| {
            fs::metadata(dir.join(key))
                .ok()
                .map(|m| {
                    let t = m
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok());
                    format!("{}-{}", m.len(), t.unwrap_or_default().as_nanos())
                })
                .unwrap_or_default()
        })
        .join(":")
}

async fn git(bin: &Path, repo: &Path, args: &[&str]) -> Result<Vec<u8>, GitError> {
    let out = run_git(bin, repo, args, GIT_OP_TIMEOUT).await;
    if out.exit_code != 0 {
        return Err(GitError::io(non_empty_error(&out, "Git 操作失败")));
    }
    Ok(out.stdout)
}

pub async fn unmerged(bin: &Path, repo: &Path) -> Result<bool, GitError> {
    Ok(!git(bin, repo, &["ls-files", "-u", "-z"]).await?.is_empty())
}

fn stale() -> GitError {
    GitError::bad_request("文件或合并状态已在外部更新。已保留草稿，请重新读取后再处理。")
}

async fn check_confirmation(
    bin: &Path,
    repo: &Path,
    expected_head: &str,
    expected_stamp: &str,
) -> Result<(), GitError> {
    if read_snapshot_stamp(bin, repo).await? != expected_stamp
        || head(repo).as_deref() != Some(expected_head)
    {
        return Err(stale());
    }
    Ok(())
}

fn checked_file(repo: &Path, path: &str) -> Result<PathBuf, GitError> {
    let file = resolve_file_inside_repo(repo, path)?;
    if path.contains('\\')
        || path
            .split('/')
            .any(|s| s.eq_ignore_ascii_case(".git") || s.is_empty() || s == ".")
    {
        return Err(GitError::bad_request("不支持此冲突路径"));
    }
    let mut parent = repo.to_owned();
    for segment in path.split('/') {
        parent.push(segment);
        if parent.is_symlink() {
            return Err(GitError::bad_request("请在外部处理符号链接冲突"));
        }
    }
    Ok(file)
}

struct Stages {
    ids: [Option<String>; 3],
    version: String,
}
async fn stages(bin: &Path, repo: &Path, path: &str) -> Result<Stages, GitError> {
    let file = checked_file(repo, path)?;
    let raw = git(
        bin,
        repo,
        &["--literal-pathspecs", "ls-files", "-u", "-z", "--", path],
    )
    .await?;
    let index = String::from_utf8(raw).map_err(|_| stale())?;
    let mut ids = [None, None, None];
    if index.is_empty() {
        return Err(stale());
    }
    for entry in index.split_terminator('\0') {
        let (meta, name) = entry.split_once('\t').ok_or_else(stale)?;
        let fields = meta.split_whitespace().collect::<Vec<_>>();
        if name != path || fields.len() != 3 || !matches!(fields[0], "100644" | "100755") {
            return Err(GitError::bad_request("请在外部处理子模块、链接或目录冲突"));
        }
        let i = match fields[2] {
            "1" => 0,
            "2" => 1,
            "3" => 2,
            _ => return Err(stale()),
        };
        ids[i] = Some(fields[1].to_owned());
    }
    let working = match fs::symlink_metadata(&file) {
        Ok(m) if m.is_file() => {
            let bytes = git(bin, repo, &["hash-object", "--no-filters", "--", path]).await?;
            format!("{}:{:?}", String::from_utf8_lossy(&bytes), m.permissions())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => "missing".into(),
        _ => return Err(GitError::bad_request("无法安全读取工作区文件")),
    };
    Ok(Stages {
        ids,
        version: format!("{}:{index}:{working}", head(repo).unwrap_or_default()),
    })
}

fn text(bytes: Vec<u8>) -> Option<String> {
    if bytes.contains(&0) {
        None
    } else {
        String::from_utf8(bytes).ok()
    }
}
async fn read(bin: &Path, repo: &Path, path: &str) -> Result<Conflict, GitError> {
    let Stages { ids, version } = stages(bin, repo, path).await?;
    let mut contents = [None, None, None];
    let mut binary = false;
    for (i, id) in ids.iter().enumerate() {
        let Some(id) = id else { continue };
        let size = git(bin, repo, &["cat-file", "-s", id]).await?;
        if String::from_utf8_lossy(&size)
            .trim()
            .parse::<u64>()
            .unwrap_or(u64::MAX)
            <= MAX_WORKTREE_HASH_BYTES
        {
            contents[i] = text(git(bin, repo, &["cat-file", "blob", id]).await?);
        }
        binary |= contents[i].is_none();
    }
    let file = checked_file(repo, path)?;
    let working = if file.is_file() {
        let size = fs::metadata(&file).map_err(|_| stale())?.len();
        let value = if size <= MAX_WORKTREE_HASH_BYTES {
            text(fs::read(file).map_err(|_| stale())?)
        } else {
            None
        };
        binary |= value.is_none();
        value
    } else {
        None
    };
    let [base, ours, theirs] = contents;
    Ok(Conflict {
        version,
        base,
        ours,
        theirs,
        has_ours: ids[1].is_some(),
        has_theirs: ids[2].is_some(),
        working,
        binary,
    })
}

fn replace_text(file: &Path, content: &str) -> Result<(), GitError> {
    let tmp = file.with_file_name(format!(
        ".helm-merge-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    ));
    let io = |e: std::io::Error| GitError::io(e.to_string());
    let mut out = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .map_err(io)?;
    let result = (|| {
        if let Ok(meta) = fs::metadata(file) {
            out.set_permissions(meta.permissions())?;
        }
        out.write_all(content.as_bytes())?;
        out.sync_all()?;
        fs::rename(&tmp, file)
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result.map_err(io)
}

async fn resolve(
    bin: &Path,
    repo: &Path,
    path: &str,
    version: &str,
    result: Resolution,
) -> Result<(), GitError> {
    let current = stages(bin, repo, path).await?;
    if current.version != version {
        return Err(stale());
    }
    let file = checked_file(repo, path)?;
    match result {
        Resolution::Text { text } => {
            if text.contains('\0')
                || text.lines().any(|line| {
                    let marker = line.split_whitespace().next().unwrap_or("");
                    marker.len() >= 3
                        && (marker.bytes().all(|c| c == b'<') || marker.bytes().all(|c| c == b'>'))
                })
            {
                return Err(GitError::bad_request("合并结果仍含冲突标记或二进制内容"));
            }
            replace_text(&file, &text)?;
        }
        Resolution::Ours | Resolution::Theirs => {
            let (idx, side) = if matches!(result, Resolution::Ours) {
                (1, "--ours")
            } else {
                (2, "--theirs")
            };
            if current.ids[idx].is_none() {
                git(bin, repo, &["--literal-pathspecs", "rm", "-f", "--", path]).await?;
                return Ok(());
            }
            git(
                bin,
                repo,
                &["--literal-pathspecs", "checkout", side, "--", path],
            )
            .await?;
        }
    }
    git(bin, repo, &["--literal-pathspecs", "add", "--", path]).await?;
    Ok(())
}

pub async fn execute(
    bin: &Path,
    cwd: &Path,
    rel: &str,
    request: Request,
) -> Result<Option<Conflict>, GitError> {
    let repo = resolve_repo_path(cwd, rel)?;
    if !repo.join(".git").exists() {
        return Err(GitError::bad_request("找不到 Git 仓库"));
    }
    match request {
        Request::Read { path } => return read(bin, &repo, &path).await.map(Some),
        Request::Resolve {
            path,
            version,
            result,
        } => resolve(bin, &repo, &path, &version, result).await?,
        Request::Finish {
            head: expected,
            stamp: expected_stamp,
            message,
        } => {
            if message.trim().is_empty() || unmerged(bin, &repo).await? {
                return Err(GitError::bad_request("请先解决全部冲突并填写合并信息"));
            }
            check_confirmation(bin, &repo, &expected, &expected_stamp).await?;
            git(bin, &repo, &["commit", "-m", message.trim()]).await?;
        }
        Request::Abort {
            head: expected,
            stamp: expected_stamp,
        } => {
            check_confirmation(bin, &repo, &expected, &expected_stamp).await?;
            git(bin, &repo, &["merge", "--abort"]).await?;
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git_ops::{
        perform_git_sync, read_workspace_git_snapshot,
        tests::{git_sync_cmd as cmd, init_repo, TempDir},
        RepoSummary,
    };

    fn bin() -> &'static Path {
        Path::new("git")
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
    fn finish(summary: RepoSummary) -> Request {
        Request::Finish {
            head: summary.merge_head.unwrap(),
            stamp: summary.index_stamp,
            message: "merge".into(),
        }
    }
    const NAME: &str = "a [1].txt";
    fn commit(root: &Path, text: &str) {
        fs::write(root.join(NAME), text).unwrap();
        cmd(root, &["add", "-A"]);
        cmd(root, &["commit", "-m", "update"]);
    }
    fn pair() -> TempDir {
        let temp = TempDir::new("merge-test");
        let upstream = temp.path.join("remote");
        init_repo(&upstream);
        fs::write(upstream.join("draft"), "base").unwrap();
        commit(&upstream, "base\n");
        cmd(&temp.path, &["clone", "remote", "local"]);
        let repo = temp.path.join("local");
        cmd(&repo, &["config", "user.name", "Test User"]);
        cmd(&repo, &["config", "user.email", "test@example.com"]);
        cmd(&repo, &["config", "pull.ff", "only"]);
        cmd(&repo, &["config", "pull.rebase", "true"]);
        commit(&upstream, "remote\n");
        temp
    }
    async fn pull(root: &Path) {
        let out = perform_git_sync(bin(), root, "local", "pull")
            .await
            .unwrap();
        assert!(!out.ok, "{}", out.output);
        assert!(
            unmerged(bin(), &root.join("local")).await.unwrap(),
            "{}",
            out.output
        );
    }
    #[tokio::test]
    async fn manual_branch_resolution_finishes_with_the_refreshed_snapshot() {
        let temp = TempDir::new("manual-merge");
        let repo = &temp.path;
        init_repo(repo);
        commit(repo, "base\n");
        cmd(repo, &["switch", "-c", "topic"]);
        fs::write(repo.join("incoming.txt"), "automatic\n").unwrap();
        commit(repo, "theirs\n");
        cmd(repo, &["switch", "main"]);
        commit(repo, "ours\n");
        let merge = run_git(bin(), repo, &["merge", "topic"], GIT_OP_TIMEOUT).await;
        assert_eq!(merge.exit_code, 1);

        let conflict = read(bin(), repo, NAME).await.unwrap();
        execute(
            bin(),
            repo,
            ".",
            Request::Resolve {
                path: NAME.into(),
                version: conflict.version,
                result: Resolution::Text {
                    text: "manual\n".into(),
                },
            },
        )
        .await
        .unwrap();
        let ready = snapshot(repo, ".").await;
        assert!(ready.unstaged.is_empty());
        assert_eq!(ready.staged.len(), 2);
        execute(bin(), repo, ".", finish(ready)).await.unwrap();
        assert!(head(repo).is_none());
        assert_eq!(cmd(repo, &["show", "HEAD:a [1].txt"]), "manual\n");
        assert_eq!(cmd(repo, &["show", "HEAD:incoming.txt"]), "automatic\n");
        assert_eq!(
            cmd(repo, &["rev-parse", "HEAD^2"]),
            cmd(repo, &["rev-parse", "topic"])
        );
    }
    #[tokio::test]
    async fn divergent_pull_preserves_draft_and_guards_against_external_updates() {
        let temp = pair();
        let root = &temp.path;
        let repo = root.join("local");
        commit(&repo, "local\n");
        fs::write(repo.join("draft"), "mine").unwrap();
        let before = stamp(&repo);
        pull(root).await;
        assert_ne!(before, stamp(&repo));
        let local = snapshot(root, "local").await;
        assert_eq!(local.unstaged[0].status, "conflicted");
        let c = read(bin(), &repo, NAME).await.unwrap();
        assert_eq!(c.base.as_deref(), Some("base\n"));
        assert_eq!(c.ours.as_deref(), Some("local\n"));
        assert_eq!(c.theirs.as_deref(), Some("remote\n"));
        assert!(execute(bin(), root, "local", finish(local)).await.is_err());
        fs::write(repo.join(NAME), "external\n").unwrap();
        assert!(resolve(bin(), &repo, NAME, &c.version, Resolution::Ours)
            .await
            .is_err());
        assert_eq!(fs::read_to_string(repo.join(NAME)).unwrap(), "external\n");
        let updated = read(bin(), &repo, NAME).await.unwrap();
        resolve(
            bin(),
            &repo,
            NAME,
            &updated.version,
            Resolution::Text {
                text: "both\n".into(),
            },
        )
        .await
        .unwrap();
        assert!(!unmerged(bin(), &repo).await.unwrap());
        assert!(head(&repo).is_some());
        let ready = snapshot(root, "local").await;
        execute(bin(), root, "local", finish(ready)).await.unwrap();
        assert!(head(&repo).is_none());
        assert_eq!(cmd(&repo, &["show", "HEAD:a [1].txt"]), "both\n");
        assert_eq!(fs::read_to_string(repo.join("draft")).unwrap(), "mine");
        assert_eq!(
            cmd(&repo, &["rev-list", "--parents", "-1", "HEAD"])
                .split_whitespace()
                .count(),
            3
        );
    }
    #[tokio::test]
    async fn autostash_restore_conflict_has_no_merge_commit() {
        let temp = pair();
        let repo = temp.path.join("local");
        fs::write(repo.join(NAME), "uncommitted\n").unwrap();
        pull(&temp.path).await;
        assert!(head(&repo).is_none());
        assert!(!cmd(&repo, &["stash", "list"]).is_empty());
        let c = read(bin(), &repo, NAME).await.unwrap();
        resolve(bin(), &repo, NAME, &c.version, Resolution::Theirs)
            .await
            .unwrap();
        assert_eq!(
            fs::read_to_string(repo.join(NAME)).unwrap(),
            "uncommitted\n"
        );
    }
    #[tokio::test]
    async fn abort_is_scoped_to_worktree() {
        let temp = pair();
        let repo = temp.path.join("local");
        cmd(&repo, &["worktree", "add", "-b", "topic", "../space"]);
        let space = temp.path.join("space");
        cmd(&space, &["branch", "--set-upstream-to=origin/main"]);
        commit(&space, "local\n");
        fs::write(space.join("draft"), "mine").unwrap();
        let out = perform_git_sync(bin(), &space, ".", "pull").await.unwrap();
        assert!(!out.ok);
        assert!(head(&repo).is_none());
        let abort = |summary: RepoSummary| Request::Abort {
            head: summary.merge_head.unwrap(),
            stamp: summary.index_stamp,
        };
        let pending = snapshot(&space, ".").await;
        fs::write(space.join(NAME), "worktree edit\n").unwrap();
        assert_eq!(
            execute(bin(), &space, ".", abort(pending))
                .await
                .unwrap_err(),
            stale()
        );
        assert_eq!(
            fs::read_to_string(space.join(NAME)).unwrap(),
            "worktree edit\n"
        );
        let refreshed = snapshot(&space, ".").await;
        execute(bin(), &space, ".", abort(refreshed)).await.unwrap();
        assert_eq!(fs::read_to_string(space.join(NAME)).unwrap(), "local\n");
        assert_eq!(fs::read_to_string(space.join("draft")).unwrap(), "mine");
        assert!(head(&space).is_none());
    }
    #[tokio::test]
    async fn binary_add_add_and_delete_modify_only_stage_selected_literal_path() {
        let temp = TempDir::new("binary-merge");
        let repo = &temp.path;
        init_repo(repo);
        commit(repo, "base");
        cmd(repo, &["checkout", "-b", "other"]);
        fs::remove_file(repo.join(NAME)).unwrap();
        fs::write(repo.join("new.bin"), b"\0incoming").unwrap();
        cmd(repo, &["add", "-A"]);
        cmd(repo, &["commit", "-m", "delete"]);
        cmd(repo, &["checkout", "main"]);
        fs::write(repo.join("new.bin"), b"\0local").unwrap();
        commit(repo, "changed");
        let out = run_git(bin(), repo, &["merge", "other"], GIT_OP_TIMEOUT).await;
        assert_ne!(out.exit_code, 0);
        let binary = read(bin(), repo, "new.bin").await.unwrap();
        assert!(binary.binary && binary.base.is_none());
        resolve(bin(), repo, "new.bin", &binary.version, Resolution::Theirs)
            .await
            .unwrap();
        assert_eq!(fs::read(repo.join("new.bin")).unwrap(), b"\0incoming");
        assert!(unmerged(bin(), repo).await.unwrap());
        let deleted = read(bin(), repo, NAME).await.unwrap();
        assert!(deleted.has_ours && !deleted.has_theirs);
        assert!(read(bin(), repo, "../file").await.is_err());
        assert!(read(bin(), repo, "*").await.is_err());
        resolve(bin(), repo, NAME, &deleted.version, Resolution::Theirs)
            .await
            .unwrap();
        assert!(!repo.join(NAME).exists());
        assert!(!unmerged(bin(), repo).await.unwrap());
    }

    #[tokio::test]
    async fn external_resolution_and_commit_invalidate_the_review_snapshot() {
        let temp = pair();
        let repo = temp.path.join("local");
        commit(&repo, "different");
        pull(&temp.path).await;
        let pending = snapshot(&repo, ".").await;
        fs::write(repo.join(NAME), "resolved").unwrap();
        cmd(&repo, &["add", "-A"]);
        let staged = snapshot(&repo, ".").await;
        assert_ne!(pending.index_stamp, staged.index_stamp);
        assert_eq!(
            execute(bin(), &repo, ".", finish(pending))
                .await
                .unwrap_err(),
            stale()
        );
        assert!(head(&repo).is_some());
        assert!(!unmerged(bin(), &repo).await.unwrap());
        cmd(&repo, &["commit", "-m", "external merge"]);
        assert_ne!(staged.index_stamp, snapshot(&repo, ".").await.index_stamp);
        assert!(head(&repo).is_none());
    }

    #[tokio::test]
    async fn clean_divergence_merges_and_does_not_push() {
        let temp = pair();
        let repo = temp.path.join("local");
        fs::write(repo.join("separate"), "local").unwrap();
        cmd(&repo, &["add", "-A"]);
        cmd(&repo, &["commit", "-m", "independent"]);
        let result = perform_git_sync(bin(), &repo, ".", "pull").await.unwrap();
        assert!(result.ok, "{}", result.output);
        assert_eq!(
            cmd(&repo, &["rev-list", "--parents", "-1", "HEAD"])
                .split_whitespace()
                .count(),
            3
        );
        assert_eq!(
            cmd(&repo, &["rev-list", "--count", "origin/main..HEAD"]).trim(),
            "2"
        );
        assert!(!temp.path.join("remote/separate").exists());
    }
}
