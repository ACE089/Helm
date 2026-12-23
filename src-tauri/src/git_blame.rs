use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;

use serde::Serialize;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

use crate::git_ops::{self, GitError, GIT_OP_TIMEOUT};

const MAX_FILE_BYTES: u64 = 512 * 1024;
const MAX_FILE_LINES: u32 = 20_000;
const MAX_OUTPUT_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitBlameRange {
    pub start_line: u32,
    pub line_count: u32,
    pub author: String,
    pub author_time: i64,
    pub hash: String,
    pub summary: String,
}

impl GitBlameRange {
    fn uncommitted(line_count: u32) -> Self {
        Self {
            start_line: 1,
            line_count,
            author: String::new(),
            author_time: 0,
            hash: String::new(),
            summary: String::new(),
        }
    }
}

fn unavailable() -> GitError {
    GitError::io("无法读取 Git 作者信息，请确认 Git 可用后重试")
}

fn invalid_output() -> GitError {
    GitError::io("Git 作者信息不完整，请刷新文件后重试")
}

fn resolve_file(cwd: &Path, rel_path: &str) -> Result<(PathBuf, PathBuf), GitError> {
    let root = git_ops::resolve_repo_path(cwd, ".")?;
    let clean = git_ops::validate_clean_rel_path(rel_path, false)?;
    if clean.components().any(|part| part.as_os_str().to_str().is_some_and(|name| name.eq_ignore_ascii_case(".git"))) {
        return Err(GitError::bad_request("Git 内部文件不支持显示作者信息"));
    }
    let path = std::fs::canonicalize(root.join(clean))
        .map_err(|_| GitError::bad_request("文件不存在或无法访问"))?;
    if !path.starts_with(&root) {
        return Err(GitError::bad_request("文件路径超出工作区范围"));
    }
    let relative = path.strip_prefix(&root).map_err(|_| invalid_output())?;
    if relative.components().any(|part| part.as_os_str().to_str().is_some_and(|name| name.eq_ignore_ascii_case(".git"))) {
        return Err(GitError::bad_request("Git 内部文件不支持显示作者信息"));
    }
    let metadata = std::fs::metadata(&path)
        .map_err(|_| GitError::bad_request("文件不存在或无法访问"))?;
    if !metadata.is_file() {
        return Err(GitError::bad_request("仅普通文本文件支持显示作者信息"));
    }
    if metadata.len() > MAX_FILE_BYTES {
        return Err(GitError::bad_request("文件过大，暂不支持显示 Git 作者信息"));
    }
    Ok((root, path))
}

async fn read_limited(reader: impl AsyncRead + Unpin, limit: u64) -> Result<Vec<u8>, GitError> {
    let mut bytes = Vec::new();
    reader.take(limit + 1).read_to_end(&mut bytes).await.map_err(|_| unavailable())?;
    if bytes.len() as u64 > limit {
        return Err(GitError::bad_request("Git 作者信息过多，暂不支持显示"));
    }
    Ok(bytes)
}

async fn blame_output(git_bin: &Path, repo: &Path, file: &str, content: &[u8]) -> Result<Option<Vec<u8>>, GitError> {
    let mut child = Command::new(git_bin)
        .args(["--no-pager", "-c", "core.quotePath=true", "blame", "--incremental", "--no-textconv", "--contents", "-", "--", file])
        .current_dir(repo)
        .env("PATH", git_ops::effective_git_path())
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| unavailable())?;
    let mut stdin = child.stdin.take().ok_or_else(unavailable)?;
    let stdout = child.stdout.take().ok_or_else(unavailable)?;
    let stderr = child.stderr.take().ok_or_else(unavailable)?;
    let operation = async {
        let write = async {
            // Git can reject a new file before reading stdin. Its exit status decides
            // whether the file has history; a closed input pipe is not itself fatal.
            let _ = stdin.write_all(content).await;
            drop(stdin);
            Ok::<_, GitError>(())
        };
        let wait = async { child.wait().await.map_err(|_| unavailable()) };
        let (_, output, _, status) = tokio::try_join!(
            write,
            read_limited(stdout, MAX_OUTPUT_BYTES),
            read_limited(stderr, 16 * 1024),
            wait,
        )?;
        Ok(status.success().then_some(output))
    };
    tokio::time::timeout(GIT_OP_TIMEOUT, operation)
        .await
        .map_err(|_| GitError::io("读取 Git 作者信息超时，请稍后重试"))?
}

/// Resolves only the selected file's repository, so large multi-repository workspaces
/// do not require discovery or a status scan. Git also resolves linked worktrees here.
pub async fn read_file_blame(git_bin: &Path, cwd: &Path, rel_path: &str) -> Result<Vec<GitBlameRange>, GitError> {
    let (root, file) = resolve_file(cwd, rel_path)?;
    let parent = file.parent().ok_or_else(invalid_output)?;
    let found = git_ops::run_git(git_bin, parent, &["rev-parse", "--show-toplevel"], GIT_OP_TIMEOUT).await;
    if found.exit_code != 0 {
        return Err(GitError::bad_request("此文件不在 Git 仓库中"));
    }
    let repo = std::fs::canonicalize(found.stdout_lossy().trim_end_matches('\n'))
        .map_err(|_| unavailable())?;
    if !repo.starts_with(&root) {
        return Err(GitError::bad_request("此文件不在工作区内的 Git 仓库中"));
    }
    let repo_file = file.strip_prefix(&repo).map_err(|_| invalid_output())?;
    let repo_file = repo_file.to_str().ok_or_else(|| GitError::bad_request("文件路径编码不受支持"))?;
    // Snapshot the bounded content once; blame must match the preview's worktree lines,
    // including staged and unstaged edits, without allowing Git to reread a changed file.
    let input = tokio::fs::File::open(&file).await.map_err(|_| unavailable())?;
    let content = read_limited(input, MAX_FILE_BYTES).await.map_err(|error| {
        if error.code == "bad_request" {
            GitError::bad_request("文件过大，暂不支持显示 Git 作者信息")
        } else {
            error
        }
    })?;
    if content.contains(&0) {
        return Err(GitError::bad_request("二进制文件不支持显示 Git 作者信息"));
    }
    let line_count = content.iter().filter(|&&byte| byte == b'\n').count()
        + usize::from(!content.is_empty() && content.last() != Some(&b'\n'));
    if line_count > MAX_FILE_LINES as usize {
        return Err(GitError::bad_request("文件行数过多，暂不支持显示 Git 作者信息"));
    }
    if line_count == 0 {
        return Ok(Vec::new());
    }
    if let Some(output) = blame_output(git_bin, &repo, repo_file, &content).await? {
        return parse_incremental(&output, line_count as u32);
    }
    // New files (including an unborn repository) have no committed attribution.
    // Check history separately rather than interpreting localized Git error text.
    let head = git_ops::run_git(git_bin, &repo, &["rev-parse", "--verify", "--quiet", "HEAD"], GIT_OP_TIMEOUT).await;
    let new_file = if head.exit_code == 1 {
        true
    } else if head.exit_code == 0 {
        let literal = format!(":(literal){repo_file}");
        let tracked = git_ops::run_git(git_bin, &repo, &["ls-tree", "--name-only", "-z", "HEAD", "--", &literal], GIT_OP_TIMEOUT).await;
        tracked.exit_code == 0 && tracked.stdout.is_empty()
    } else {
        false
    };
    if new_file {
        Ok(vec![GitBlameRange::uncommitted(line_count as u32)])
    } else {
        Err(unavailable())
    }
}

fn parse_incremental(output: &[u8], expected_lines: u32) -> Result<Vec<GitBlameRange>, GitError> {
    let text = String::from_utf8_lossy(output);
    let mut lines = text.lines();
    let mut commits: HashMap<String, (String, i64, String)> = HashMap::new();
    let mut ranges: Vec<GitBlameRange> = Vec::new();
    while let Some(header) = lines.next() {
        let fields: Vec<_> = header.split(' ').collect();
        if fields.len() != 4 || !matches!(fields[0].len(), 40 | 64)
            || !fields[0].bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(invalid_output());
        }
        let start_line = fields[2].parse::<u32>().map_err(|_| invalid_output())?;
        let line_count = fields[3].parse::<u32>().map_err(|_| invalid_output())?;
        if start_line == 0 || line_count == 0
            || start_line.checked_add(line_count - 1).filter(|&end| end <= expected_lines).is_none() {
            return Err(invalid_output());
        }
        let hash = fields[0];
        let mut author = None;
        let mut author_time = None;
        let mut summary = None;
        let mut complete = false;
        for metadata in lines.by_ref() {
            if let Some(value) = metadata.strip_prefix("author ") {
                author = Some(value.to_string());
            } else if let Some(value) = metadata.strip_prefix("author-time ") {
                author_time = Some(value.parse::<i64>().map_err(|_| invalid_output())?);
            } else if let Some(value) = metadata.strip_prefix("summary ") {
                summary = Some(value.to_string());
            } else if metadata.starts_with("filename ") {
                complete = true;
                break;
            }
        }
        if !complete {
            return Err(invalid_output());
        }
        let mut range = if hash.bytes().all(|byte| byte == b'0') {
            GitBlameRange::uncommitted(line_count)
        } else {
            if let (Some(author), Some(time), Some(summary)) = (author, author_time, summary) {
                commits.insert(hash.to_string(), (author, time, summary));
            }
            let (author, author_time, summary) = commits.get(hash).ok_or_else(invalid_output)?;
            GitBlameRange {
                start_line,
                line_count,
                author: author.clone(),
                author_time: *author_time,
                hash: hash.to_string(),
                summary: summary.clone(),
            }
        };
        range.start_line = start_line;
        ranges.push(range);
    }
    ranges.sort_unstable_by_key(|range| range.start_line);
    let mut merged: Vec<GitBlameRange> = Vec::new();
    let mut next_line = 1;
    for range in ranges {
        if range.start_line != next_line {
            return Err(invalid_output());
        }
        next_line += range.line_count;
        if let Some(last) = merged.last_mut() {
            if last.hash == range.hash && last.author == range.author
                && last.author_time == range.author_time && last.summary == range.summary {
                last.line_count += range.line_count;
                continue;
            }
        }
        merged.push(range);
    }
    if next_line != expected_lines + 1 {
        return Err(invalid_output());
    }
    Ok(merged)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git_ops::tests::{git_sync_cmd, init_repo, TempDir};
    use std::fs;

    fn commit(repo: &Path, message: &str) -> String {
        git_sync_cmd(repo, &["add", "."]);
        git_sync_cmd(repo, &["commit", "-m", message]);
        git_sync_cmd(repo, &["rev-parse", "HEAD"]).trim().to_string()
    }

    #[tokio::test]
    async fn blame_tracks_commits_and_staged_and_unstaged_lines() {
        let temp = TempDir::new("blame-edits");
        init_repo(&temp.path);
        let file = temp.path.join("sample.txt");
        fs::write(&file, "alpha\nbeta\ngamma\n").unwrap();
        let first = commit(&temp.path, "Initial lines");
        fs::write(&file, "alpha\nbeta changed\ngamma\n").unwrap();
        git_sync_cmd(&temp.path, &["config", "user.name", "Second Author"]);
        let second = commit(&temp.path, "Update middle line");
        let git = git_ops::resolve_git_bin(None);
        let ranges = read_file_blame(&git, &temp.path, "sample.txt").await.unwrap();
        assert_eq!(ranges.len(), 3);
        assert_eq!(ranges[0].hash, first);
        assert_eq!(ranges[0].author, "Test User");
        assert_eq!(ranges[1].hash, second);
        assert_eq!(ranges[1].author, "Second Author");
        assert_eq!(ranges[1].summary, "Update middle line");
        let time = git_sync_cmd(&temp.path, &["show", "-s", "--format=%at", "HEAD"]);
        assert_eq!(ranges[1].author_time, time.trim().parse::<i64>().unwrap());
        assert_eq!(ranges[2].hash, first);

        fs::write(&file, "alpha\nbeta changed\ngamma\nstaged\n").unwrap();
        git_sync_cmd(&temp.path, &["add", "sample.txt"]);
        fs::write(&file, "alpha\nworking\ngamma\nstaged\nextra").unwrap();
        let ranges = read_file_blame(&git, &temp.path, "sample.txt").await.unwrap();
        assert_eq!(ranges.iter().map(|r| (r.start_line, r.line_count, r.hash.as_str())).collect::<Vec<_>>(),
            vec![(1, 1, first.as_str()), (2, 1, ""), (3, 1, first.as_str()), (4, 2, "")]);
        assert_eq!(ranges[1].author_time, 0);
        assert!(ranges[1].author.is_empty());
        assert!(ranges[1].summary.is_empty());
    }

    #[tokio::test]
    async fn blame_resolves_multi_repo_workspaces_and_linked_worktrees() {
        let temp = TempDir::new("blame-workspaces");
        let repo = temp.path.join("group").join("repo");
        init_repo(&repo);
        fs::write(repo.join("-file name.txt"), "one\ntwo\n").unwrap();
        let hash = commit(&repo, "Add sample");
        let git = git_ops::resolve_git_bin(None);
        let ranges = read_file_blame(&git, &temp.path, "group/repo/-file name.txt").await.unwrap();
        assert_eq!(ranges.len(), 1);
        assert_eq!(ranges[0].line_count, 2);
        assert_eq!(ranges[0].hash, hash);
        let linked = temp.path.join("linked");
        git_sync_cmd(&repo, &["worktree", "add", "-b", "review", linked.to_str().unwrap()]);
        for (cwd, path) in [(&temp.path, "linked/-file name.txt"), (&linked, "-file name.txt")] {
            let linked_ranges = read_file_blame(&git, cwd, path).await.unwrap();
            assert_eq!(ranges, linked_ranges);
        }
    }

    #[tokio::test]
    async fn blame_handles_new_unborn_empty_and_renamed_files() {
        let temp = TempDir::new("blame-new");
        init_repo(&temp.path);
        let git = git_ops::resolve_git_bin(None);
        fs::write(temp.path.join("new.txt"), "new\nline").unwrap();
        assert_eq!(read_file_blame(&git, &temp.path, "new.txt").await.unwrap(), vec![GitBlameRange::uncommitted(2)]);
        let hash = commit(&temp.path, "Add original file");
        git_sync_cmd(&temp.path, &["mv", "new.txt", "renamed.txt"]);
        let ranges = read_file_blame(&git, &temp.path, "renamed.txt").await.unwrap();
        assert_eq!(ranges[0].hash, hash);
        fs::write(temp.path.join("untracked.txt"), "brand new line\n").unwrap();
        assert_eq!(read_file_blame(&git, &temp.path, "untracked.txt").await.unwrap(), vec![GitBlameRange::uncommitted(1)]);
        git_sync_cmd(&temp.path, &["add", "untracked.txt"]);
        assert_eq!(read_file_blame(&git, &temp.path, "untracked.txt").await.unwrap(), vec![GitBlameRange::uncommitted(1)]);
        fs::write(temp.path.join("empty.txt"), "").unwrap();
        assert!(read_file_blame(&git, &temp.path, "empty.txt").await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn blame_rejects_escape_metadata_binary_and_large_files() {
        let temp = TempDir::new("blame-limits");
        let repo = temp.path.join("repo");
        init_repo(&repo);
        let git = git_ops::resolve_git_bin(None);
        fs::write(repo.join("safe.txt"), "safe\n").unwrap();
        commit(&repo, "Add safe file");
        fs::write(temp.path.join("outside.txt"), "outside\n").unwrap();
        for path in ["../outside.txt", "/etc/passwd", "", ".", ".git/config", "./.git/HEAD"] {
            assert!(read_file_blame(&git, &repo, path).await.is_err(), "accepted {path}");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(temp.path.join("outside.txt"), repo.join("escape.txt")).unwrap();
            std::os::unix::fs::symlink(&temp.path, repo.join("escape-dir")).unwrap();
            std::os::unix::fs::symlink(repo.join(".git/config"), repo.join("metadata.txt")).unwrap();
            for path in ["escape.txt", "escape-dir/outside.txt", "metadata.txt"] {
                assert!(read_file_blame(&git, &repo, path).await.is_err());
            }
        }
        fs::write(repo.join("binary.bin"), b"text\0binary").unwrap();
        fs::write(repo.join("large.txt"), vec![b'a'; MAX_FILE_BYTES as usize + 1]).unwrap();
        fs::write(repo.join("many.txt"), "x\n".repeat(MAX_FILE_LINES as usize + 1)).unwrap();
        for path in ["binary.bin", "large.txt", "many.txt"] {
            assert!(read_file_blame(&git, &repo, path).await.is_err());
        }
        assert!(read_file_blame(&git, &temp.path, "outside.txt").await.is_err());
    }

    #[test]
    fn blame_parser_rejects_incomplete_overlapping_and_out_of_range_output() {
        let hash = "a".repeat(40);
        let block = format!("{hash} 1 1 2\nauthor Test Author\nauthor-time 100\nsummary Add lines\nfilename sample.txt\n");
        assert_eq!(parse_incremental(block.as_bytes(), 2).unwrap()[0].line_count, 2);
        assert!(parse_incremental(block.as_bytes(), 1).is_err());
        assert!(parse_incremental(block.as_bytes(), 3).is_err());
        assert!(parse_incremental(format!("{block}{block}").as_bytes(), 2).is_err());
        assert!(parse_incremental(format!("{hash} 1 1 2\nauthor Test Author\n").as_bytes(), 2).is_err());
    }
}
