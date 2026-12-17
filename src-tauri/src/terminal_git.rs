//! Read-only Git metadata for the foreground shell. The command line stays in xterm.
use std::path::Path;
use std::time::Duration;

use serde::Serialize;
use tauri::State;

use crate::git_ops::{cached_login_path, resolve_git_bin, run_git};
use crate::terminal::Terminals;

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitContext {
    commands: Vec<String>,
    pub remotes: Vec<String>,
    pub branches: Vec<String>,
    remote_branches: Vec<String>,
    tags: Vec<String>,
    pub ancestors: Vec<String>,
}

pub(crate) async fn read_context(cwd: &Path) -> GitContext {
    let git = resolve_git_bin(cached_login_path());
    let timeout = Duration::from_secs(2);
    let (commands, refs, remotes, log) = tokio::join!(
        run_git(&git, cwd, &["--list-cmds=main,others,alias,nohelpers"], timeout),
        run_git(&git, cwd, &[
            "for-each-ref", "--sort=-committerdate", "--format=%(HEAD)%09%(refname)",
            "refs/heads", "refs/remotes", "refs/tags",
        ], timeout),
        run_git(&git, cwd, &["remote"], timeout),
        run_git(&git, cwd, &["log", "-6", "--first-parent", "--format=%h %s"], timeout),
    );
    let mut context = GitContext::default();
    for line in refs.stdout_lossy().lines() {
        let Some((head, name)) = line.split_once('\t') else { continue };
        if let Some(branch) = name.strip_prefix("refs/heads/") {
            if head == "*" {
                context.branches.insert(0, branch.into());
            } else {
                context.branches.push(branch.into());
            }
        } else if let Some(remote) = name.strip_prefix("refs/remotes/") {
            if !remote.ends_with("/HEAD") {
                context.remote_branches.push(remote.into());
            }
        } else if let Some(tag) = name.strip_prefix("refs/tags/") {
            context.tags.push(tag.into());
        }
    }
    context.commands = commands.stdout_lossy().lines().map(String::from).collect();
    context.remotes = remotes.stdout_lossy().lines().map(String::from).collect();
    context.ancestors = log.stdout_lossy().lines()
        .map(|line| line.chars().take(100).collect()).collect();
    context
}

#[tauri::command]
pub async fn terminal_git_context(
    state: State<'_, Terminals>,
    id: u32,
) -> Result<Option<GitContext>, String> {
    let Some(cwd) = state.shell_cwd(id) else { return Ok(None) };
    Ok(Some(read_context(&cwd).await))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git_ops::tests::{git_sync_cmd, init_repo, TempDir};

    #[tokio::test]
    async fn handles_no_repo_unborn_head_and_local_only_branches() {
        let dir = TempDir::new("terminal-empty");
        let outside = read_context(&dir.path).await;
        assert!(outside.branches.is_empty() && outside.remotes.is_empty());

        init_repo(&dir.path);
        let empty = read_context(&dir.path).await;
        assert!(empty.remotes.is_empty());
        assert!(empty.branches.is_empty());
        assert!(empty.ancestors.is_empty());

        git_sync_cmd(&dir.path, &["commit", "--allow-empty", "-m", "initial"]);
        git_sync_cmd(&dir.path, &["tag", "v1"]);
        let local = read_context(&dir.path).await;
        assert_eq!(local.branches, ["main"]);
        assert_eq!(local.tags, ["v1"]);
        assert!(local.remotes.is_empty() && local.remote_branches.is_empty());
        assert_eq!(local.ancestors.len(), 1);
        assert!(local.ancestors[0].ends_with(" initial"));
    }

    #[tokio::test]
    async fn remote_does_not_imply_a_local_branch_or_fetched_refs() {
        let dir = TempDir::new("terminal-remote");
        init_repo(&dir.path);
        git_sync_cmd(&dir.path, &["remote", "add", "upstream", "../offline"]);
        let context = read_context(&dir.path).await;
        assert_eq!(context.remotes, ["upstream"]);
        assert!(context.branches.is_empty() && context.remote_branches.is_empty());
        assert!(context.ancestors.is_empty());
    }
}
