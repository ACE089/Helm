//! Workspace-wide full-text code search grouped by repository and file.
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use regex::RegexBuilder;
use serde::Serialize;

use crate::git_ops::{self, DiscoveredRepo};
use crate::project_files;

const DEFAULT_MAX_RESULTS: usize = 500;
const HARD_MAX_RESULTS: usize = 2000;
const MAX_MATCHES_PER_FILE: usize = 50;
const MAX_LINE_PREVIEW_CHARS: usize = 300;
const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
const BINARY_CHECK_BYTES: usize = 8 * 1024;
const REGEX_SIZE_LIMIT: usize = 2 * 1024 * 1024;
const REGEX_DFA_SIZE_LIMIT: usize = 2 * 1024 * 1024;
const MAX_SCANNED_FILES: usize = 50_000;
const SKIPPED_DIRS: &[&str] = &[".git", "node_modules", "target", "dist", "build", ".venv"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceSearchError {
    pub code: &'static str,
    pub message: String,
}

impl WorkspaceSearchError {
    fn bad_request(message: impl Into<String>) -> Self {
        Self {
            code: "bad_request",
            message: message.into(),
        }
    }

    fn invalid_regex(message: impl Into<String>) -> Self {
        Self {
            code: "invalid_regex",
            message: message.into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSearchMatch {
    /// 1-based line number.
    pub line: usize,
    /// 1-based UTF-16 code unit column on the original line.
    pub column: usize,
    /// Match length in UTF-16 code units.
    pub length: usize,
    /// Line preview text (truncated around the match to 300 chars when needed).
    pub line_text: String,
    /// 0-based inclusive UTF-16 code unit offset into `line_text` for `lineText.slice(matchStart, matchEnd)`.
    pub match_start: usize,
    /// 0-based exclusive UTF-16 code unit offset into `line_text` for `lineText.slice(matchStart, matchEnd)`.
    pub match_end: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSearchFileGroup {
    /// Workspace-relative POSIX file path.
    pub path: String,
    /// Repository-relative POSIX file path (equals `path` when `repoRelPath == "."`).
    pub repo_path: String,
    pub match_count: usize,
    pub matches: Vec<WorkspaceSearchMatch>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSearchRepoGroup {
    /// Repository path relative to workspace root (`"."` for root repo or loose workspace files).
    pub repo_rel_path: String,
    pub repo_name: String,
    pub match_count: usize,
    pub files: Vec<WorkspaceSearchFileGroup>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceContentSearchResult {
    pub query: String,
    pub groups: Vec<WorkspaceSearchRepoGroup>,
    pub total_matches: usize,
    pub total_files: usize,
    pub truncated: bool,
}

fn to_posix_rel(path: &Path) -> String {
    path.components()
        .filter_map(|part| part.as_os_str().to_str())
        .collect::<Vec<_>>()
        .join("/")
}

fn is_skipped_entry(entry: &ignore::DirEntry) -> bool {
    let Some(name) = entry.file_name().to_str() else {
        return false;
    };
    if name == ".git" {
        return true;
    }
    entry.file_type().is_some_and(|ft| ft.is_dir()) && SKIPPED_DIRS.contains(&name)
}

fn resolve_workspace_name(cwd: &Path, canon_cwd: &Path) -> String {
    cwd.file_name()
        .or_else(|| canon_cwd.file_name())
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| ".".to_string())
}

fn build_regex(
    query: &str,
    case_sensitive: bool,
    is_regex: bool,
) -> Result<regex::Regex, WorkspaceSearchError> {
    let pattern = if is_regex {
        query.to_string()
    } else {
        regex::escape(query)
    };
    RegexBuilder::new(&pattern)
        .case_insensitive(!case_sensitive)
        .size_limit(REGEX_SIZE_LIMIT)
        .dfa_size_limit(REGEX_DFA_SIZE_LIMIT)
        .build()
        .map_err(|err| WorkspaceSearchError::invalid_regex(format!("无效的正则表达式：{err}")))
}

fn char_byte_indices(text: &str) -> Vec<usize> {
    let mut indices: Vec<usize> = text.char_indices().map(|(idx, _)| idx).collect();
    indices.push(text.len());
    indices
}

fn build_match_preview(line: &str, byte_start: usize, byte_end: usize) -> WorkspaceSearchMatch {
    let column = line[..byte_start].encode_utf16().count() + 1;
    let length = line[byte_start..byte_end].encode_utf16().count();

    let boundaries = char_byte_indices(line);
    let total_chars = boundaries.len() - 1;
    if total_chars <= MAX_LINE_PREVIEW_CHARS {
        let match_start = column - 1;
        return WorkspaceSearchMatch {
            line: 0,
            column,
            length,
            line_text: line.to_owned(),
            match_start,
            match_end: match_start + length,
        };
    }

    let match_char_start = line[..byte_start].chars().count();
    let match_char_end = line[..byte_end].chars().count();
    let lead_context = 48usize;
    let win_start = if match_char_start <= lead_context {
        0
    } else {
        let desired = match_char_start.saturating_sub(lead_context);
        desired.min(total_chars.saturating_sub(MAX_LINE_PREVIEW_CHARS))
    };
    let win_end = (win_start + MAX_LINE_PREVIEW_CHARS).min(total_chars);
    let win_start_byte = boundaries[win_start];
    let win_end_byte = boundaries[win_end];
    let prefix = if win_start > 0 { "…" } else { "" };
    let suffix = if win_end < total_chars { "…" } else { "" };

    let clamped_start = byte_start.clamp(win_start_byte, win_end_byte);
    let clamped_end = byte_end.clamp(clamped_start, win_end_byte);
    let prefix_utf16 = prefix.encode_utf16().count();
    let match_start = prefix_utf16 + line[win_start_byte..clamped_start].encode_utf16().count();
    let match_end = match_start + line[clamped_start..clamped_end].encode_utf16().count();
    let line_text = format!("{prefix}{}{suffix}", &line[win_start_byte..win_end_byte]);

    let _ = match_char_end;
    WorkspaceSearchMatch {
        line: 0,
        column,
        length,
        line_text,
        match_start,
        match_end,
    }
}

fn read_searchable_text(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_FILE_BYTES {
        return None;
    }
    let file = File::open(path).ok()?;
    let mut bytes = Vec::with_capacity(meta.len().min(64 * 1024) as usize);
    file.take(MAX_FILE_BYTES + 1).read_to_end(&mut bytes).ok()?;
    if (bytes.len() as u64) > MAX_FILE_BYTES {
        return None;
    }
    let check_len = bytes.len().min(BINARY_CHECK_BYTES);
    if bytes[..check_len].contains(&0) {
        return None;
    }
    String::from_utf8(bytes).ok()
}

fn resolve_owner_repo<'a>(
    rel_path: &'a str,
    repos: &'a [DiscoveredRepo],
    root_name: &'a str,
) -> (&'a str, &'a str, &'a str) {
    for repo in repos {
        if repo.rel_path == "." {
            return (".", &repo.name, rel_path);
        }
        if let Some(rest) = rel_path.strip_prefix(&repo.rel_path).and_then(|s| s.strip_prefix('/')) {
            return (&repo.rel_path, &repo.name, rest);
        }
    }
    (".", root_name, rel_path)
}

fn safe_searchable_file(entry: &ignore::DirEntry, canon_cwd: &Path) -> Option<PathBuf> {
    let ft = entry.file_type()?;
    let path = entry.path();
    if ft.is_symlink() {
        let real = fs::canonicalize(path).ok()?;
        if !real.starts_with(canon_cwd) || !real.is_file() {
            return None;
        }
        if real.components().any(|part| part.as_os_str() == ".git") {
            return None;
        }
        if project_files::is_sensitive_external_path(path)
            || project_files::is_sensitive_external_path(&real)
        {
            return None;
        }
        return Some(real);
    }
    if !ft.is_file() {
        return None;
    }
    if project_files::is_sensitive_external_path(path) {
        return None;
    }
    Some(path.to_path_buf())
}

pub fn search_workspace_content(
    cwd: &Path,
    query: &str,
    case_sensitive: bool,
    is_regex: bool,
    max_results: Option<usize>,
) -> Result<WorkspaceContentSearchResult, WorkspaceSearchError> {
    if !cwd.is_dir() {
        return Err(WorkspaceSearchError::bad_request("工作区目录不存在"));
    }
    if query.trim().is_empty() {
        return Ok(WorkspaceContentSearchResult {
            query: query.to_string(),
            groups: Vec::new(),
            total_matches: 0,
            total_files: 0,
            truncated: false,
        });
    }

    let regex = build_regex(query, case_sensitive, is_regex)?;
    let canon_cwd = fs::canonicalize(cwd)
        .map_err(|err| WorkspaceSearchError::bad_request(format!("无法访问工作区目录：{err}")))?;
    let root_name = resolve_workspace_name(cwd, &canon_cwd);
    let mut repos = git_ops::discover_repositories(&canon_cwd, None).unwrap_or_default();
    repos.sort_by(|a, b| b.rel_path.len().cmp(&a.rel_path.len()).then_with(|| a.rel_path.cmp(&b.rel_path)));

    let limit = max_results.unwrap_or(DEFAULT_MAX_RESULTS).clamp(1, HARD_MAX_RESULTS);
    let walker = ignore::WalkBuilder::new(&canon_cwd)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .ignore(true)
        .parents(true)
        .hidden(false)
        .follow_links(false)
        .sort_by_file_path(|a, b| a.cmp(b))
        .filter_entry(|entry| entry.depth() == 0 || !is_skipped_entry(entry))
        .build();

    // Keyed by (repo_rel_path, repo_name) so groups assemble cleanly.
    let mut repo_map: BTreeMap<(String, String), Vec<WorkspaceSearchFileGroup>> = BTreeMap::new();
    let mut total_matches = 0usize;
    let mut total_files = 0usize;
    let mut scanned_files = 0usize;
    let mut truncated = false;

    'walk: for dir_entry in walker.flatten() {
        if dir_entry.depth() == 0 {
            continue;
        }
        let Some(read_path) = safe_searchable_file(&dir_entry, &canon_cwd) else {
            continue;
        };
        if scanned_files >= MAX_SCANNED_FILES {
            truncated = true;
            break;
        }
        scanned_files += 1;

        let Ok(rel) = dir_entry.path().strip_prefix(&canon_cwd) else {
            continue;
        };
        let rel_path = to_posix_rel(rel);
        if rel_path.is_empty() {
            continue;
        }

        let Some(content) = read_searchable_text(&read_path) else {
            continue;
        };

        let mut file_matches = Vec::new();
        for (line_idx, raw_line) in content.lines().enumerate() {
            let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
            for mat in regex.find_iter(line) {
                if mat.start() == mat.end() {
                    continue;
                }
                if total_matches >= limit {
                    truncated = true;
                    break;
                }
                if file_matches.len() >= MAX_MATCHES_PER_FILE {
                    truncated = true;
                    break;
                }
                let mut item = build_match_preview(line, mat.start(), mat.end());
                item.line = line_idx + 1;
                file_matches.push(item);
                total_matches += 1;
            }
            if total_matches >= limit && truncated {
                break;
            }
            if file_matches.len() >= MAX_MATCHES_PER_FILE && truncated {
                break;
            }
        }

        if !file_matches.is_empty() {
            let (repo_rel, repo_name, repo_path) = resolve_owner_repo(&rel_path, &repos, &root_name);
            let repo_rel = repo_rel.to_owned();
            let repo_name = repo_name.to_owned();
            let repo_path = repo_path.to_owned();
            let match_count = file_matches.len();
            repo_map
                .entry((repo_rel, repo_name))
                .or_default()
                .push(WorkspaceSearchFileGroup {
                    path: rel_path,
                    repo_path,
                    match_count,
                    matches: file_matches,
                });
            total_files += 1;
        }

        if total_matches >= limit && truncated {
            break 'walk;
        }
    }

    let mut groups: Vec<WorkspaceSearchRepoGroup> = repo_map
        .into_iter()
        .map(|((repo_rel_path, repo_name), mut files)| {
            files.sort_by(|a, b| a.path.cmp(&b.path));
            let match_count = files.iter().map(|f| f.match_count).sum();
            WorkspaceSearchRepoGroup {
                repo_rel_path,
                repo_name,
                match_count,
                files,
            }
        })
        .collect();
    groups.sort_by(|a, b| {
        let a_root = a.repo_rel_path != ".";
        let b_root = b.repo_rel_path != ".";
        (a_root, a.repo_name.to_lowercase(), &a.repo_rel_path)
            .cmp(&(b_root, b.repo_name.to_lowercase(), &b.repo_rel_path))
    });

    Ok(WorkspaceContentSearchResult {
        query: query.to_string(),
        groups,
        total_matches,
        total_files,
        truncated,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    struct TempWorkspace(PathBuf);

    impl TempWorkspace {
        fn new(label: &str) -> Self {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir = std::env::temp_dir().join(format!(
                "helm-workspace-search-{label}-{}-{nanos}",
                std::process::id()
            ));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn write(&self, rel: &str, content: impl AsRef<[u8]>) -> PathBuf {
            let path = self.0.join(rel);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(&path, content).unwrap();
            path
        }

        fn init_git(&self, rel: &str) {
            let dir = if rel == "." {
                self.0.clone()
            } else {
                let path = self.0.join(rel);
                fs::create_dir_all(&path).unwrap();
                path
            };
            let status = Command::new("git")
                .args(["init", "-q"])
                .current_dir(&dir)
                .status()
                .unwrap();
            assert!(status.success());
        }
    }

    impl Drop for TempWorkspace {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn slice_utf16(text: &str, start: usize, end: usize) -> String {
        let units: Vec<u16> = text.encode_utf16().collect();
        String::from_utf16(&units[start..end]).unwrap()
    }

    #[test]
    fn single_repo_plain_search_handles_case_sensitivity_and_literal_metachars() {
        let ws = TempWorkspace::new("single");
        ws.init_git(".");
        ws.write("src/main.rs", "fn TargetToken() {}\nlet targettoken = items[0+1];\n");

        let ci = search_workspace_content(&ws.0, "targettoken", false, false, None).unwrap();
        assert_eq!(ci.total_matches, 2);
        assert_eq!(ci.total_files, 1);
        assert!(!ci.truncated);
        assert_eq!(ci.groups.len(), 1);
        assert_eq!(ci.groups[0].repo_rel_path, ".");
        assert_eq!(ci.groups[0].files[0].repo_path, "src/main.rs");

        let cs = search_workspace_content(&ws.0, "TargetToken", true, false, None).unwrap();
        assert_eq!(cs.total_matches, 1);
        assert_eq!(cs.groups[0].files[0].matches[0].line, 1);

        let literal = search_workspace_content(&ws.0, "[0+1]", false, false, None).unwrap();
        assert_eq!(literal.total_matches, 1);
        let m = &literal.groups[0].files[0].matches[0];
        assert_eq!(slice_utf16(&m.line_text, m.match_start, m.match_end), "[0+1]");

        let empty = search_workspace_content(&ws.0, "   ", false, false, None).unwrap();
        assert_eq!(empty.total_matches, 0);
        assert!(empty.groups.is_empty());
    }

    #[test]
    fn multi_repo_groups_subrepos_and_root_files_separately() {
        let ws = TempWorkspace::new("multi");
        ws.init_git("services/user-service");
        ws.init_git("services/order-service");
        ws.write("README.md", "workspace TOKEN_KEY root\n");
        ws.write("services/user-service/src/auth.rs", "const TOKEN_KEY = \"u\";\n");
        ws.write("services/order-service/src/api.rs", "const TOKEN_KEY = \"o\";\nTOKEN_KEY\n");

        let res = search_workspace_content(&ws.0, "TOKEN_KEY", true, false, None).unwrap();
        assert_eq!(res.total_matches, 4);
        assert_eq!(res.total_files, 3);
        assert_eq!(res.groups.len(), 3);

        assert_eq!(res.groups[0].repo_rel_path, ".");
        assert_eq!(res.groups[0].match_count, 1);
        assert_eq!(res.groups[0].files[0].path, "README.md");
        assert_eq!(res.groups[0].files[0].repo_path, "README.md");

        let order = res.groups.iter().find(|g| g.repo_rel_path == "services/order-service").unwrap();
        assert_eq!(order.repo_name, "order-service");
        assert_eq!(order.match_count, 2);
        assert_eq!(order.files[0].path, "services/order-service/src/api.rs");
        assert_eq!(order.files[0].repo_path, "src/api.rs");

        let user = res.groups.iter().find(|g| g.repo_rel_path == "services/user-service").unwrap();
        assert_eq!(user.repo_name, "user-service");
        assert_eq!(user.match_count, 1);
        assert_eq!(user.files[0].repo_path, "src/auth.rs");
    }

    #[test]
    fn regex_search_and_invalid_regex_error() {
        let ws = TempWorkspace::new("regex");
        ws.init_git(".");
        ws.write("src/lib.rs", "let id_12 = 1;\nlet id_abc = 2;\nlet id_99 = 3;\n");

        let res = search_workspace_content(&ws.0, r"id_\d+", true, true, None).unwrap();
        assert_eq!(res.total_matches, 2);
        let matches = &res.groups[0].files[0].matches;
        assert_eq!(slice_utf16(&matches[0].line_text, matches[0].match_start, matches[0].match_end), "id_12");
        assert_eq!(slice_utf16(&matches[1].line_text, matches[1].match_start, matches[1].match_end), "id_99");

        // Zero-length regex must not loop or flood results.
        let zero = search_workspace_content(&ws.0, r"^", true, true, None).unwrap();
        assert_eq!(zero.total_matches, 0);

        let err = search_workspace_content(&ws.0, "(unclosed", false, true, None).unwrap_err();
        assert_eq!(err.code, "invalid_regex");
    }

    #[test]
    fn respects_gitignore_skips_git_skipped_dirs_binary_oversized_and_outside_symlinks() {
        let ws = TempWorkspace::new("filters");
        let outside = TempWorkspace::new("outside");
        outside.write("secret.txt", "FINDME outside\n");
        ws.init_git(".");
        ws.write(".gitignore", "ignored.log\n");
        ws.write("keep.txt", "FINDME keep\n");
        ws.write("ignored.log", "FINDME ignored\n");
        ws.write(".git/internal.txt", "FINDME git\n");
        ws.write("node_modules/pkg/index.js", "FINDME nm\n");
        ws.write("target/debug/out.txt", "FINDME target\n");
        ws.write("bin.dat", b"FINDME\0binary");
        ws.write("huge.txt", format!("FINDME {}", "x".repeat(MAX_FILE_BYTES as usize + 16)));
        #[cfg(unix)]
        std::os::unix::fs::symlink(outside.0.join("secret.txt"), ws.0.join("link_out.txt")).unwrap();

        let res = search_workspace_content(&ws.0, "FINDME", true, false, None).unwrap();
        assert_eq!(res.total_matches, 1);
        assert_eq!(res.groups[0].files[0].path, "keep.txt");
    }

    #[test]
    fn unicode_cjk_emoji_and_long_line_utf16_offsets_slice_exactly() {
        let ws = TempWorkspace::new("unicode");
        ws.init_git(".");
        let cjk_line = "注释😀前缀 搜索目标 后缀";
        let long_prefix = "甲".repeat(120);
        let long_suffix = "乙".repeat(260);
        let long_line = format!("{long_prefix}目标词{long_suffix}");
        ws.write("doc.md", format!("{cjk_line}\n{long_line}\n"));

        let res = search_workspace_content(&ws.0, "搜索目标", false, false, None).unwrap();
        assert_eq!(res.total_matches, 1);
        let m = &res.groups[0].files[0].matches[0];
        assert_eq!(slice_utf16(&m.line_text, m.match_start, m.match_end), "搜索目标");
        assert_eq!(m.column, "注释😀前缀 ".encode_utf16().count() + 1);
        assert_eq!(m.length, "搜索目标".encode_utf16().count());

        let long_res = search_workspace_content(&ws.0, "目标词", false, false, None).unwrap();
        assert_eq!(long_res.total_matches, 1);
        let lm = &long_res.groups[0].files[0].matches[0];
        assert!(lm.line_text.starts_with('…'));
        assert!(lm.line_text.ends_with('…'));
        assert_eq!(slice_utf16(&lm.line_text, lm.match_start, lm.match_end), "目标词");
    }

    #[test]
    fn truncates_at_max_results_and_per_file_cap() {
        let ws = TempWorkspace::new("truncate");
        ws.init_git(".");
        ws.write("a.txt", (0..60).map(|i| format!("HIT line {i}\n")).collect::<String>());
        ws.write("b.txt", "HIT b1\nHIT b2\n");

        let capped = search_workspace_content(&ws.0, "HIT", true, false, Some(5)).unwrap();
        assert_eq!(capped.total_matches, 5);
        assert!(capped.truncated);

        let per_file = search_workspace_content(&ws.0, "HIT", true, false, Some(500)).unwrap();
        assert!(per_file.truncated);
        let file_a = per_file.groups[0].files.iter().find(|f| f.path == "a.txt").unwrap();
        assert_eq!(file_a.match_count, MAX_MATCHES_PER_FILE);
        let file_b = per_file.groups[0].files.iter().find(|f| f.path == "b.txt").unwrap();
        assert_eq!(file_b.match_count, 2);
    }
}
