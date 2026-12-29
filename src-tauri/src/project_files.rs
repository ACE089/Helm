use std::fs::{self, File};
use std::io::Read;
use std::process::{Command, Stdio};
use std::path::{Component, Path, PathBuf};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Serialize;

const MAX_RESULTS: usize = 50;
const MAX_SEARCH_RESULTS: usize = 200;
const MAX_SCANNED_ENTRIES: usize = 20_000;
const MAX_TEXT_SEARCH_RESULTS: usize = 200;
const MAX_TEXT_SEARCH_COLLECTED: usize = 1_200;
const MAX_TEXT_SEARCH_MATCHES_PER_FILE: usize = 20;
const MAX_TEXT_SEARCH_FILES: usize = 25_000;
const MAX_TEXT_SEARCH_FILE_BYTES: u64 = 1024 * 1024;
const TEXT_SEARCH_BUDGET_MS: u64 = 2_500;
const MAX_IMAGE_BYTES: u64 = 5 * 1024 * 1024;
pub(crate) const MAX_TEXT_BYTES: usize = 512 * 1024;
const MAX_WRITE_BYTES: usize = 2 * 1024 * 1024;
// Match the write limit so files saved by Helm remain editable after reopening.
const MAX_READ_TEXT_BYTES: usize = MAX_WRITE_BYTES;
const BINARY_CHECK_BYTES: usize = 8 * 1024;
pub(crate) const EXTERNAL_FILE_PREFIX: &str = "external:";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectFileError {
    pub code: &'static str,
    pub message: String,
}

impl ProjectFileError {
    pub fn bad_request(message: impl Into<String>) -> Self {
        Self {
            code: "bad_request",
            message: message.into(),
        }
    }

    pub fn io(message: impl Into<String>) -> Self {
        Self {
            code: "io",
            message: message.into(),
        }
    }

    fn external_preview_unavailable(message: impl Into<String>) -> Self {
        Self {
            code: "external_preview_unavailable",
            message: message.into(),
        }
    }

    pub fn conflict(message: impl Into<String>) -> Self {
        Self {
            code: "file_conflict",
            message: message.into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: Option<u64>,
    pub is_hidden: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileWriteResult {
    pub path: String,
    pub size: u64,
    pub stamp: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSymbolMatch {
    pub path: String,
    pub name: String,
    pub line: usize,
    pub line_text: String,
    pub match_start: usize,
    pub match_end: usize,
    pub is_declaration: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confidence: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceTextMatch {
    pub path: String,
    pub name: String,
    pub line: usize,
    pub line_text: String,
    pub match_start: usize,
    pub match_end: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceTextSearchResult {
    pub matches: Vec<WorkspaceTextMatch>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileContent {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub is_binary: bool,
    pub is_image: bool,
    pub truncated: bool,
    pub content: Option<String>,
    pub media_type: Option<String>,
    pub image_data: Option<String>,
    pub language: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stamp: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub abs_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_decompiled: Option<bool>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImageFile {
    pub media_type: String,
    pub data: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileMeta {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub is_image: bool,
    pub media_type: Option<String>,
    pub file_kind: String,
}

pub fn list_project_files(cwd: &Path, query: &str) -> Vec<String> {
    let needle = query.to_lowercase();
    let mut results = Vec::new();
    let walker = ignore::WalkBuilder::new(cwd).standard_filters(true).build();
    for entry in walker.flatten().take(MAX_SCANNED_ENTRIES) {
        if results.len() >= MAX_RESULTS {
            break;
        }
        if !entry.file_type().is_some_and(|kind| kind.is_file()) {
            continue;
        }
        let Ok(relative) = entry.path().strip_prefix(cwd) else {
            continue;
        };
        let relative = relative.to_string_lossy().replace('\\', "/");
        if needle.is_empty() || relative.to_lowercase().contains(&needle) {
            results.push(relative);
        }
    }
    results
}

fn chat_image_media_type(ext: Option<&str>) -> Option<&'static str> {
    match ext {
        Some("png") => Some("image/png"),
        Some("jpg") | Some("jpeg") => Some("image/jpeg"),
        Some("gif") => Some("image/gif"),
        Some("webp") => Some("image/webp"),
        _ => None,
    }
}

pub fn read_image_file(path: &Path) -> Result<ImageFile, String> {
    let ext = path.extension().and_then(|ext| ext.to_str()).map(str::to_lowercase);
    let media_type = chat_image_media_type(ext.as_deref())
        .ok_or_else(|| "仅支持 png、jpeg、gif、webp 图片".to_string())?;
    let size = fs::metadata(path).map_err(|e| e.to_string())?.len();
    if size > MAX_IMAGE_BYTES {
        return Err("图片超过 5 MB，请压缩后再添加".into());
    }
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    Ok(ImageFile {
        media_type: media_type.to_string(),
        data: STANDARD.encode(bytes),
        name: path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
    })
}

pub fn inspect_file(path: &Path) -> Result<FileMeta, String> {
    let meta = fs::metadata(path).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("目标路径不是有效文件".to_string());
    }
    let ext = path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_lowercase);
    let image_type = chat_image_media_type(ext.as_deref());
    let is_image = image_type.is_some();
    let media_type = image_type
        .or_else(|| crate::media::image_media_type(ext.as_deref()))
        .or_else(|| crate::media::video_media_type(ext.as_deref()))
        .map(String::from);
    let file_kind = match ext.as_deref() {
        Some("png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "bmp" | "ico" | "avif" | "heic") => "image",
        Some("mp4" | "mov" | "webm" | "mkv" | "avi" | "m4v") => "video",
        Some(
            "rs" | "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "py" | "go" | "java" | "c"
            | "cpp" | "h" | "hpp" | "css" | "scss" | "html" | "json" | "toml" | "yaml" | "yml"
            | "sh" | "zsh" | "sql",
        ) => "code",
        Some("md" | "mdx" | "txt" | "pdf" | "doc" | "docx" | "csv" | "log") => "doc",
        _ => "file",
    }
    .to_string();
    Ok(FileMeta {
        path: path.to_string_lossy().into_owned(),
        name: path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default(),
        size: meta.len(),
        is_image,
        media_type,
        file_kind,
    })
}

pub(crate) fn to_posix_rel(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

pub(crate) fn canonicalize_cwd(cwd: &Path) -> Result<PathBuf, ProjectFileError> {
    if cwd.as_os_str().is_empty() {
        return Err(ProjectFileError::bad_request("工作区目录不能为空"));
    }
    let canon = fs::canonicalize(cwd).map_err(|_| {
        ProjectFileError::bad_request(format!("工作区目录不存在: {}", cwd.display()))
    })?;
    if !canon.is_dir() {
        return Err(ProjectFileError::bad_request(format!(
            "工作区路径不是有效目录: {}",
            cwd.display()
        )));
    }
    Ok(canon)
}

fn validate_clean_rel_path(raw: &str, allow_empty: bool) -> Result<PathBuf, ProjectFileError> {
    if raw.contains('\0') {
        return Err(ProjectFileError::bad_request(format!("非法路径: {raw}")));
    }
    if allow_empty && (raw.is_empty() || raw == ".") {
        return Ok(PathBuf::new());
    }
    if raw.starts_with('/') || raw.starts_with('\\') {
        return Err(ProjectFileError::bad_request(format!("不允许绝对路径: {raw}")));
    }
    let normalized = raw.replace('\\', "/");
    let mut clean = PathBuf::new();
    for component in Path::new(&normalized).components() {
        match component {
            Component::Normal(seg) => clean.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(ProjectFileError::bad_request(format!("路径越界: {raw}")));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        if allow_empty {
            return Ok(PathBuf::new());
        }
        return Err(ProjectFileError::bad_request(format!("无效相对路径: {raw}")));
    }
    Ok(clean)
}

fn resolve_inside_cwd(
    cwd: &Path,
    raw_rel: &str,
    allow_empty: bool,
) -> Result<(PathBuf, PathBuf, PathBuf), ProjectFileError> {
    let canon_cwd = canonicalize_cwd(cwd)?;
    let clean_rel = validate_clean_rel_path(raw_rel, allow_empty)?;
    let candidate = if clean_rel.as_os_str().is_empty() {
        canon_cwd.clone()
    } else {
        canon_cwd.join(&clean_rel)
    };
    let canon_target = fs::canonicalize(&candidate).map_err(|err| match err.kind() {
        std::io::ErrorKind::NotFound => {
            ProjectFileError::bad_request(format!("路径不存在: {raw_rel}"))
        }
        _ => ProjectFileError::io(format!("无法访问路径 {raw_rel}: {err}")),
    })?;
    if !canon_target.starts_with(&canon_cwd) {
        return Err(ProjectFileError::bad_request(format!(
            "路径超出工作区范围: {raw_rel}"
        )));
    }
    Ok((canon_cwd, clean_rel, canon_target))
}

pub(crate) fn infer_language(name: &str, ext: Option<&str>) -> Option<&'static str> {
    match ext {
        Some("ts" | "mts" | "cts") => Some("typescript"),
        Some("tsx") => Some("tsx"),
        Some("js" | "mjs" | "cjs") => Some("javascript"),
        Some("jsx") => Some("jsx"),
        Some("rs") => Some("rust"),
        Some("py" | "pyi") => Some("python"),
        Some("go") => Some("go"),
        Some("java") => Some("java"),
        Some("kt" | "kts") => Some("kotlin"),
        Some("swift") => Some("swift"),
        Some("c" | "h") => Some("c"),
        Some("cc" | "cpp" | "cxx" | "hpp" | "hxx") => Some("cpp"),
        Some("cs") => Some("csharp"),
        Some("rb") => Some("ruby"),
        Some("php") => Some("php"),
        Some("json" | "jsonc" | "json5") => Some("json"),
        Some("md" | "mdx") => Some("markdown"),
        Some("css") => Some("css"),
        Some("scss") => Some("scss"),
        Some("less") => Some("less"),
        Some("html" | "htm") => Some("html"),
        Some("xml" | "svg" | "plist") => Some("xml"),
        Some("toml") => Some("toml"),
        Some("yaml" | "yml") => Some("yaml"),
        Some("sh" | "bash" | "zsh") => Some("bash"),
        Some("sql") => Some("sql"),
        Some("graphql" | "gql") => Some("graphql"),
        Some("diff" | "patch") => Some("diff"),
        Some("ini" | "conf") => Some("ini"),
        _ => match name.to_lowercase().as_str() {
            "dockerfile" => Some("dockerfile"),
            "makefile" | "gnumakefile" => Some("makefile"),
            _ => None,
        },
    }
}

fn classify_entry_kind(
    path: &Path,
    ft: &fs::FileType,
    canon_cwd: &Path,
    read_file_size: bool,
) -> Option<(bool, Option<u64>)> {
    if ft.is_symlink() {
        let canon_entry = fs::canonicalize(path).ok()?;
        if !canon_entry.starts_with(canon_cwd) {
            return None;
        }
        let meta = fs::metadata(&canon_entry).ok()?;
        if meta.is_dir() {
            Some((true, None))
        } else if meta.is_file() {
            Some((false, read_file_size.then_some(meta.len())))
        } else {
            None
        }
    } else if ft.is_dir() {
        Some((true, None))
    } else if ft.is_file() {
        let size = if read_file_size {
            fs::metadata(path).ok().map(|m| m.len())
        } else {
            None
        };
        Some((false, size))
    } else {
        None
    }
}

pub fn list_workspace_dir(
    cwd: &Path,
    rel_dir: &str,
    show_hidden: bool,
) -> Result<Vec<WorkspaceFileEntry>, ProjectFileError> {
    let (canon_cwd, clean_rel, canon_dir) = resolve_inside_cwd(cwd, rel_dir, true)?;
    if !canon_dir.is_dir() {
        return Err(ProjectFileError::bad_request(format!(
            "目标路径不是有效目录: {rel_dir}"
        )));
    }
    let clean_prefix = to_posix_rel(&clean_rel);
    let read_dir = fs::read_dir(&canon_dir)
        .map_err(|err| ProjectFileError::io(format!("读取目录失败: {err}")))?;

    let mut entries = Vec::new();
    for item in read_dir {
        let Ok(entry) = item else {
            continue;
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.is_empty() || name == ".git" {
            continue;
        }
        let is_hidden = name.starts_with('.');
        if !show_hidden && is_hidden {
            continue;
        }
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        let Some((is_dir, size)) = classify_entry_kind(&entry.path(), &ft, &canon_cwd, true) else {
            continue;
        };

        let path = if clean_prefix.is_empty() {
            name.clone()
        } else {
            format!("{clean_prefix}/{name}")
        };
        entries.push(WorkspaceFileEntry {
            name,
            path,
            is_dir,
            size,
            is_hidden,
        });
    }

    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(entries)
}

pub fn search_workspace_files(
    cwd: &Path,
    query: &str,
    show_hidden: bool,
) -> Result<Vec<WorkspaceFileEntry>, ProjectFileError> {
    let canon_cwd = canonicalize_cwd(cwd)?;
    let raw_query = query.trim();
    let needle = raw_query.to_lowercase();
    let allow_camel = raw_query.len() >= 2
        && raw_query.is_ascii()
        && !raw_query.contains('/')
        && !raw_query.contains('\\')
        && !raw_query.contains('.');
    let walker = ignore::WalkBuilder::new(&canon_cwd)
        .standard_filters(true)
        .hidden(!show_hidden)
        .filter_entry(|entry| entry.depth() == 0 || entry.file_name().to_str() != Some(".git"))
        .build();

    struct SearchCandidate {
        entry: WorkspaceFileEntry,
        abs_path: PathBuf,
        rank: (u8, bool, usize, String),
    }

    let mut candidates = Vec::new();
    for dir_entry in walker.flatten().take(MAX_SCANNED_ENTRIES) {
        if dir_entry.depth() == 0 {
            continue;
        }
        let Some(ft) = dir_entry.file_type() else {
            continue;
        };
        let Some((is_dir, _)) = classify_entry_kind(dir_entry.path(), &ft, &canon_cwd, false) else {
            continue;
        };

        let Ok(rel) = dir_entry.path().strip_prefix(&canon_cwd) else {
            continue;
        };
        let rel_str = to_posix_rel(rel);
        if rel_str.is_empty() {
            continue;
        }
        let name = dir_entry.file_name().to_string_lossy().into_owned();
        let rel_lower = rel_str.to_lowercase();
        let name_lower = name.to_lowercase();

        let match_tier = if needle.is_empty() || name_lower == needle {
            Some(0)
        } else if name_lower.starts_with(&needle) {
            Some(1)
        } else if name_lower.contains(&needle) {
            Some(2)
        } else if rel_lower.contains(&needle) {
            Some(3)
        } else if allow_camel && !is_dir {
            let stem = name.rsplit_once('.').map(|(s, _)| s).unwrap_or(&name);
            crate::external_deps::matches_camel_case(stem, raw_query).then_some(4)
        } else {
            None
        };
        let Some(match_tier) = match_tier else {
            continue;
        };

        let is_hidden = rel_str.split('/').any(|seg| seg.starts_with('.'));
        let depth = rel_str.matches('/').count();
        let rank = (match_tier, is_dir, depth, rel_lower);
        candidates.push(SearchCandidate {
            entry: WorkspaceFileEntry {
                name,
                path: rel_str,
                is_dir,
                size: None,
                is_hidden,
            },
            abs_path: dir_entry.into_path(),
            rank,
        });
    }

    candidates.sort_by(|a, b| a.rank.cmp(&b.rank));
    candidates.truncate(MAX_SEARCH_RESULTS);

    let results = candidates
        .into_iter()
        .map(|mut candidate| {
            if !candidate.entry.is_dir {
                candidate.entry.size = fs::metadata(&candidate.abs_path).ok().map(|m| m.len());
            }
            candidate.entry
        })
        .collect();
    Ok(results)
}

fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

fn has_word_boundaries(line: &str, start: usize, end: usize) -> bool {
    let left_ok = line[..start]
        .chars()
        .next_back()
        .map_or(true, |ch| !is_word_char(ch));
    let right_ok = line[end..]
        .chars()
        .next()
        .map_or(true, |ch| !is_word_char(ch));
    left_ok && right_ok
}

fn contains_ascii_icase(haystack: &[u8], needle_lower: &[u8]) -> bool {
    if needle_lower.is_empty() || haystack.len() < needle_lower.len() {
        return false;
    }
    let first = needle_lower[0];
    let first_upper = first.to_ascii_uppercase();
    let last_start = haystack.len() - needle_lower.len();
    let mut i = 0;
    while i <= last_start {
        let b = haystack[i];
        if b == first || b == first_upper {
            if haystack[i..i + needle_lower.len()]
                .iter()
                .zip(needle_lower.iter())
                .all(|(hb, nb)| hb.to_ascii_lowercase() == *nb)
            {
                return true;
            }
        }
        i += 1;
    }
    false
}

fn find_line_text_match(
    raw_line: &str,
    query: &str,
    query_lower: &str,
    query_lower_chars: &[char],
    case_sensitive: bool,
    whole_word: bool,
) -> Option<(usize, usize)> {
    if case_sensitive {
        let mut from = 0;
        while from <= raw_line.len().saturating_sub(query.len()) {
            let pos = raw_line[from..].find(query)?;
            let start = from + pos;
            let end = start + query.len();
            if !whole_word || has_word_boundaries(raw_line, start, end) {
                return Some((start, end));
            }
            let step = raw_line[start..].chars().next().map_or(1, char::len_utf8);
            from = start + step;
        }
        return None;
    }

    if query.is_ascii() {
        let hay = raw_line.as_bytes();
        let needle = query_lower.as_bytes();
        if hay.len() < needle.len() {
            return None;
        }
        let first = needle[0];
        let first_upper = first.to_ascii_uppercase();
        let last_start = hay.len() - needle.len();
        let mut i = 0;
        while i <= last_start {
            let b = hay[i];
            if (b == first || b == first_upper)
                && hay[i..i + needle.len()]
                    .iter()
                    .zip(needle.iter())
                    .all(|(hb, nb)| hb.to_ascii_lowercase() == *nb)
            {
                let start = i;
                let end = i + needle.len();
                if raw_line.is_char_boundary(start)
                    && raw_line.is_char_boundary(end)
                    && (!whole_word || has_word_boundaries(raw_line, start, end))
                {
                    return Some((start, end));
                }
            }
            i += 1;
        }
        return None;
    }

    // Unicode case-insensitive search preserving exact UTF-8 byte offsets in raw_line.
    let mut lowered_chars: Vec<char> = Vec::new();
    let mut char_byte_starts: Vec<usize> = Vec::new();
    let mut char_byte_ends: Vec<usize> = Vec::new();
    for (byte_idx, ch) in raw_line.char_indices() {
        let end = byte_idx + ch.len_utf8();
        for lch in ch.to_lowercase() {
            lowered_chars.push(lch);
            char_byte_starts.push(byte_idx);
            char_byte_ends.push(end);
        }
    }
    let qlen = query_lower_chars.len();
    if qlen == 0 || lowered_chars.len() < qlen {
        return None;
    }
    for i in 0..=lowered_chars.len() - qlen {
        if lowered_chars[i..i + qlen] == *query_lower_chars {
            let start = char_byte_starts[i];
            let end = char_byte_ends[i + qlen - 1];
            if !whole_word || has_word_boundaries(raw_line, start, end) {
                return Some((start, end));
            }
        }
    }
    None
}

fn build_text_line_preview(
    raw_line: &str,
    rel_byte_start: usize,
    rel_byte_end: usize,
) -> (String, usize, usize) {
    let trimmed_start = raw_line.len() - raw_line.trim_start().len();
    let trimmed = raw_line.trim();
    let mut start_in_trimmed = rel_byte_start
        .saturating_sub(trimmed_start)
        .min(trimmed.len());
    while start_in_trimmed > 0 && !trimmed.is_char_boundary(start_in_trimmed) {
        start_in_trimmed -= 1;
    }
    let mut end_in_trimmed = rel_byte_end
        .saturating_sub(trimmed_start)
        .min(trimmed.len())
        .max(start_in_trimmed);
    while end_in_trimmed < trimmed.len() && !trimmed.is_char_boundary(end_in_trimmed) {
        end_in_trimmed += 1;
    }

    const MAX_PREVIEW_CHARS: usize = 200;
    if trimmed.chars().count() <= MAX_PREVIEW_CHARS {
        let match_start = trimmed[..start_in_trimmed].encode_utf16().count();
        let match_end =
            match_start + trimmed[start_in_trimmed..end_in_trimmed].encode_utf16().count();
        return (trimmed.to_string(), match_start, match_end);
    }

    let mut byte_start = start_in_trimmed;
    let mut left_chars = 0usize;
    for (idx, _) in trimmed[..start_in_trimmed].char_indices().rev() {
        byte_start = idx;
        left_chars += 1;
        if left_chars >= 60 {
            break;
        }
    }
    let mut byte_end = end_in_trimmed;
    let mut right_chars = 0usize;
    for (idx, ch) in trimmed[end_in_trimmed..].char_indices() {
        byte_end = end_in_trimmed + idx + ch.len_utf8();
        right_chars += 1;
        if right_chars >= 120 {
            break;
        }
    }
    let prefix = if byte_start > 0 { "…" } else { "" };
    let suffix = if byte_end < trimmed.len() { "…" } else { "" };
    let snippet = format!("{prefix}{}{suffix}", &trimmed[byte_start..byte_end]);
    let match_start = prefix.encode_utf16().count()
        + trimmed[byte_start..start_in_trimmed].encode_utf16().count();
    let match_end =
        match_start + trimmed[start_in_trimmed..end_in_trimmed].encode_utf16().count();
    (snippet, match_start, match_end)
}

fn is_likely_test_path(rel_path: &str) -> bool {
    let lower = rel_path.to_ascii_lowercase();
    lower.contains("/test/")
        || lower.contains("/tests/")
        || lower.contains("/__tests__/")
        || lower.starts_with("test/")
        || lower.starts_with("tests/")
        || lower.ends_with(".test.ts")
        || lower.ends_with(".test.tsx")
        || lower.ends_with(".spec.ts")
        || lower.ends_with(".spec.tsx")
        || lower.ends_with(".test.js")
        || lower.ends_with(".spec.js")
        || lower.ends_with("test.java")
        || lower.ends_with("tests.java")
        || lower.ends_with("_test.go")
        || lower.ends_with("_test.rs")
}

pub fn search_workspace_text(
    cwd: &Path,
    query: &str,
    case_sensitive: bool,
    whole_word: bool,
    show_hidden: bool,
) -> Result<WorkspaceTextSearchResult, ProjectFileError> {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Mutex;
    use std::time::{Duration, Instant};

    let canon_cwd = canonicalize_cwd(cwd)?;
    if query.trim().is_empty() || query.len() > 256 || query.contains('\0') {
        return Ok(WorkspaceTextSearchResult {
            matches: Vec::new(),
            truncated: false,
        });
    }

    let query_lower = query.to_lowercase();
    let query_lower_chars: Vec<char> = query_lower.chars().collect();
    let query_is_ascii = query.is_ascii();
    let started = Instant::now();
    let budget = Duration::from_millis(TEXT_SEARCH_BUDGET_MS);

    let collected: Mutex<Vec<WorkspaceTextMatch>> = Mutex::new(Vec::new());
    let collected_count = AtomicUsize::new(0);
    let scanned_files = AtomicUsize::new(0);
    let hit_cap = AtomicBool::new(false);

    let walker = ignore::WalkBuilder::new(&canon_cwd)
        .standard_filters(true)
        .hidden(!show_hidden)
        .filter_entry(|entry| {
            entry.depth() == 0
                || !matches!(
                    entry.file_name().to_str(),
                    Some(".git" | "node_modules" | "target" | ".idea" | ".gradle" | "__pycache__")
                )
        })
        .build_parallel();

    walker.run(|| {
        let canon_cwd = &canon_cwd;
        let query = query;
        let query_lower = query_lower.as_str();
        let query_lower_chars = query_lower_chars.as_slice();
        let collected = &collected;
        let collected_count = &collected_count;
        let scanned_files = &scanned_files;
        let hit_cap = &hit_cap;

        Box::new(move |entry| {
            if collected_count.load(Ordering::Relaxed) >= MAX_TEXT_SEARCH_COLLECTED
                || started.elapsed() >= budget
            {
                hit_cap.store(true, Ordering::Relaxed);
                return ignore::WalkState::Quit;
            }
            let Ok(dir_entry) = entry else {
                return ignore::WalkState::Continue;
            };
            if dir_entry.depth() == 0 {
                return ignore::WalkState::Continue;
            }
            let Some(ft) = dir_entry.file_type() else {
                return ignore::WalkState::Continue;
            };
            if !ft.is_file() || ft.is_symlink() {
                return ignore::WalkState::Continue;
            }
            if scanned_files.fetch_add(1, Ordering::Relaxed) >= MAX_TEXT_SEARCH_FILES {
                hit_cap.store(true, Ordering::Relaxed);
                return ignore::WalkState::Quit;
            }
            let path = dir_entry.path();
            let Ok(meta) = fs::metadata(path) else {
                return ignore::WalkState::Continue;
            };
            if meta.len() == 0 || meta.len() > MAX_TEXT_SEARCH_FILE_BYTES {
                return ignore::WalkState::Continue;
            }
            let Ok(bytes) = fs::read(path) else {
                return ignore::WalkState::Continue;
            };
            let check_len = bytes.len().min(BINARY_CHECK_BYTES);
            if bytes[..check_len].contains(&0) {
                return ignore::WalkState::Continue;
            }
            let Ok(content) = std::str::from_utf8(&bytes) else {
                return ignore::WalkState::Continue;
            };

            // Fast whole-file pre-filter before line scanning.
            let has_candidate = if case_sensitive {
                content.contains(query)
            } else if query_is_ascii {
                contains_ascii_icase(&bytes, query_lower.as_bytes())
            } else {
                content.to_lowercase().contains(query_lower)
            };
            if !has_candidate {
                return ignore::WalkState::Continue;
            }

            let Ok(rel) = path.strip_prefix(canon_cwd) else {
                return ignore::WalkState::Continue;
            };
            let rel_str = to_posix_rel(rel);
            let file_name = dir_entry.file_name().to_string_lossy().into_owned();

            let mut local_matches = Vec::new();
            for (idx, raw_line) in content.lines().enumerate() {
                if let Some((b_start, b_end)) = find_line_text_match(
                    raw_line,
                    query,
                    query_lower,
                    query_lower_chars,
                    case_sensitive,
                    whole_word,
                ) {
                    if local_matches.len() >= MAX_TEXT_SEARCH_MATCHES_PER_FILE {
                        hit_cap.store(true, Ordering::Relaxed);
                        break;
                    }
                    let (line_text, match_start, match_end) =
                        build_text_line_preview(raw_line, b_start, b_end);
                    local_matches.push(WorkspaceTextMatch {
                        path: rel_str.clone(),
                        name: file_name.clone(),
                        line: idx + 1,
                        line_text,
                        match_start,
                        match_end,
                    });
                }
            }

            if !local_matches.is_empty() {
                let added = local_matches.len();
                if let Ok(mut guard) = collected.lock() {
                    guard.extend(local_matches);
                }
                if collected_count.fetch_add(added, Ordering::Relaxed) + added
                    >= MAX_TEXT_SEARCH_COLLECTED
                {
                    hit_cap.store(true, Ordering::Relaxed);
                    return ignore::WalkState::Quit;
                }
            }
            ignore::WalkState::Continue
        })
    });

    let mut matches = collected
        .into_inner()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    matches.sort_by(|a, b| {
        is_likely_test_path(&a.path)
            .cmp(&is_likely_test_path(&b.path))
            .then_with(|| a.path.cmp(&b.path))
            .then_with(|| a.line.cmp(&b.line))
    });
    let truncated = hit_cap.load(Ordering::Relaxed) || matches.len() > MAX_TEXT_SEARCH_RESULTS;
    matches.truncate(MAX_TEXT_SEARCH_RESULTS);
    Ok(WorkspaceTextSearchResult { matches, truncated })
}

pub(crate) fn is_java_identifier(segment: &str) -> bool {
    let mut chars = segment.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_' || c == '$')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
}

pub(crate) fn validate_jdk_source(source: &str) -> Result<(), ProjectFileError> {
    let invalid = || ProjectFileError::bad_request(format!("非法 JDK 源码路径: {source}"));
    let stem = source.strip_suffix(".java").ok_or_else(invalid)?;
    let mut segments = stem.split('/');
    match segments.next() {
        Some("java") | Some("javax") => {}
        _ => return Err(invalid()),
    }
    let mut count = 0;
    for segment in segments {
        if !is_java_identifier(segment) {
            return Err(invalid());
        }
        count += 1;
    }
    if count == 0 {
        return Err(invalid());
    }
    Ok(())
}

pub(crate) fn find_jdk_source_zip(home: &Path) -> Option<PathBuf> {
    let mut candidates = vec![home.join("lib/src.zip"), home.join("src.zip")];
    if let Some(parent) = home.parent() {
        candidates.push(parent.join("src.zip"));
    }
    candidates.into_iter().find(|path| path.is_file())
}

fn jdk_source_archive() -> Result<PathBuf, ProjectFileError> {
    let unavailable = || ProjectFileError::io("未找到本机 JDK 的 src.zip，无法查看 JDK 源码");
    if !cfg!(target_os = "macos") {
        return Err(ProjectFileError::io("仅 macOS 支持查看 JDK 源码"));
    }
    let configured = std::env::var_os("JAVA_HOME")
        .map(PathBuf::from)
        .filter(|home| home.is_absolute() && home.is_dir());
    if let Some(found) = configured.as_deref().and_then(find_jdk_source_zip) {
        return Ok(found);
    }
    let output = Command::new("/usr/libexec/java_home")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .map_err(|_| unavailable())?;
    if !output.status.success() {
        return Err(unavailable());
    }
    let home = PathBuf::from(String::from_utf8_lossy(&output.stdout).trim());
    find_jdk_source_zip(&home).ok_or_else(unavailable)
}

pub(crate) fn unzip_entry(archive: &Path, pattern: &str) -> Result<Vec<u8>, ProjectFileError> {
    let mut child = Command::new("/usr/bin/unzip")
        .env_remove("UNZIP")
        .env_remove("UNZIPOPT")
        .arg("-p")
        .arg(archive)
        .arg(pattern)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|err| ProjectFileError::io(format!("无法读取 JDK 源码: {err}")))?;
    let mut buf = Vec::new();
    if let Some(stdout) = child.stdout.take() {
        let mut limited = stdout.take(MAX_TEXT_BYTES as u64 + 1);
        let _ = limited.read_to_end(&mut buf);
    }
    if buf.len() > MAX_TEXT_BYTES {
        let _ = child.kill();
    }
    let _ = child.wait();
    Ok(buf)
}

fn read_jdk_source(source: &str) -> Result<WorkspaceFileContent, ProjectFileError> {
    validate_jdk_source(source)?;
    let archive = jdk_source_archive()?;
    let mut bytes = unzip_entry(&archive, &format!("*/{source}"))?;
    if bytes.is_empty() {
        bytes = unzip_entry(&archive, source)?;
    }
    if bytes.is_empty() {
        return Err(ProjectFileError::bad_request(format!(
            "JDK 源码中未找到: {source}"
        )));
    }
    let truncated = bytes.len() > MAX_TEXT_BYTES;
    bytes.truncate(MAX_TEXT_BYTES);
    let size = bytes.len() as u64;
    let content = String::from_utf8_lossy(&bytes).into_owned();
    Ok(WorkspaceFileContent {
        path: format!("jdk:/{source}"),
        name: source.rsplit('/').next().unwrap_or(source).to_string(),
        size,
        is_binary: false,
        is_image: false,
        truncated,
        content: Some(content),
        media_type: None,
        image_data: None,
        language: Some("java".to_string()),
        stamp: Some("virtual".to_string()),
        media_url: None,
        preview_url: None,
        abs_path: None,
        origin_label: None,
        is_decompiled: None,
    })
}

pub fn search_java_types(
    cwd: &Path,
    query: &str,
    show_hidden: bool,
) -> Result<Vec<WorkspaceFileEntry>, ProjectFileError> {
    let canon_cwd = canonicalize_cwd(cwd)?;
    let query = query.trim().trim_matches('/');
    if query.is_empty()
        || !query
            .split('/')
            .all(is_java_identifier)
    {
        return Err(ProjectFileError::bad_request(format!("非法类型查询: {query}")));
    }
    let suffixes = [format!("/{query}.java"), format!("/{query}.kt")];
    let exact = [format!("{query}.java"), format!("{query}.kt")];
    let walker = ignore::WalkBuilder::new(&canon_cwd)
        .standard_filters(true)
        .hidden(!show_hidden)
        .filter_entry(|entry| entry.depth() == 0 || entry.file_name().to_str() != Some(".git"))
        .build();
    let mut results = Vec::new();
    for dir_entry in walker.flatten() {
        if dir_entry.depth() == 0 {
            continue;
        }
        let Some(ft) = dir_entry.file_type() else {
            continue;
        };
        if !ft.is_file() || ft.is_symlink() {
            continue;
        }
        let Ok(rel) = dir_entry.path().strip_prefix(&canon_cwd) else {
            continue;
        };
        let rel_str = to_posix_rel(rel);
        let matched = exact.iter().any(|name| &rel_str == name)
            || suffixes.iter().any(|suffix| rel_str.ends_with(suffix.as_str()));
        if !matched {
            continue;
        }
        results.push(WorkspaceFileEntry {
            name: dir_entry.file_name().to_string_lossy().into_owned(),
            is_hidden: rel_str.split('/').any(|seg| seg.starts_with('.')),
            size: fs::metadata(dir_entry.path()).ok().map(|m| m.len()),
            path: rel_str,
            is_dir: false,
        });
        if results.len() >= MAX_SEARCH_RESULTS {
            break;
        }
    }
    results.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(results)
}

pub use crate::code_nav::{search_workspace_symbol_with_options, SearchSymbolOptions};

#[cfg(test)]
pub fn search_workspace_symbol(
    cwd: &Path,
    symbol: &str,
    mode: &str,
    exts: &[String],
    source_path: Option<&str>,
    source_line: Option<usize>,
    owner_type: Option<&str>,
) -> Result<Vec<WorkspaceSymbolMatch>, ProjectFileError> {
    search_workspace_symbol_with_options(
        cwd,
        &SearchSymbolOptions {
            symbol,
            mode,
            exts,
            source_path,
            source_line,
            owner_type,
            ..Default::default()
        },
    )
}

fn metadata_stamp(meta: &fs::Metadata) -> String {
    let kind = if meta.is_dir() {
        'd'
    } else if meta.is_file() {
        'f'
    } else {
        'o'
    };
    let (secs, nanos) = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| (d.as_secs(), d.subsec_nanos()))
        .unwrap_or((0, 0));
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        format!("{kind}:{secs}.{nanos}:{}:{}", meta.len(), meta.ino())
    }
    #[cfg(not(unix))]
    {
        format!("{kind}:{secs}.{nanos}:{}", meta.len())
    }
}

pub(crate) fn home_dir_from_env() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
}

fn is_sensitive_external_filename(name_lower: &str) -> bool {
    if matches!(
        name_lower,
        ".env"
            | ".npmrc"
            | ".netrc"
            | ".pypirc"
            | ".git-credentials"
            | ".bash_history"
            | ".zsh_history"
            | ".zhistory"
            | ".fish_history"
            | "fish_history"
            | ".python_history"
            | ".node_repl_history"
            | ".pgpass"
            | ".my.cnf"
            | "id_rsa"
            | "id_ed25519"
            | "id_ecdsa"
            | "id_dsa"
            | "authorized_keys"
            | "known_hosts"
            | "credentials"
            | "credentials.json"
            | ".credentials.json"
            | "application_default_credentials.json"
            | "accesstokens.json"
            | "session.token"
            | "profiles.json"
            | "applied.json"
            | "host-settings.json"
            | "auth.json"
            | "token.json"
            | "oauth_creds.json"
            | "secrets.json"
            | "secrets.yaml"
            | "secrets.yml"
            | "secret.json"
            | "secret.yaml"
            | "secret.yml"
            | "cookies"
            | "login data"
            | "cookies.binarycookies"
            | "logins.json"
            | "keychain-2.db"
    ) {
        return true;
    }
    if name_lower.starts_with(".env.")
        && !matches!(
            name_lower,
            ".env.example" | ".env.sample" | ".env.template" | ".env.dist"
        )
    {
        return true;
    }
    if let Some(ext) = Path::new(name_lower)
        .extension()
        .and_then(|e| e.to_str())
    {
        if matches!(
            ext,
            "pem" | "key" | "p12" | "pfx" | "jks" | "keystore" | "kdbx" | "mobileprovision"
                | "keychain" | "keychain-db" | "ppk" | "p8"
        ) {
            return true;
        }
    }
    false
}

pub(crate) fn is_sensitive_external_path(path: &Path) -> bool {
    let Some(name) = path.file_name() else {
        return false;
    };
    let name = name.to_string_lossy().to_ascii_lowercase();
    if is_sensitive_external_filename(&name) {
        return true;
    }

    // Some credential stores use generic filenames. Match the file, not the whole tree.
    let Some(dir) = path.parent() else {
        return false;
    };
    if matches!(name.as_str(), "settings.json" | "settings.local.json") {
        let root = crate::claude_root();
        if dir == root || fs::canonicalize(root).is_ok_and(|canon| dir == canon) {
            return true;
        }
    }
    let parent = dir
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase();
    matches!(
        (parent.as_str(), name.as_str()),
        (".claude", "settings.json" | "settings.local.json")
            | (".docker" | ".claude-guard" | "claude-guard" | "claudeguard" | ".helm", "config.json")
            | ("etc", "shadow" | "master.passwd")
            | (".kube", "config")
            | ("gh", "hosts.yml")
            | ("gcloud", "credentials.db" | "access_tokens.db")
            | (".gnupg", "secring.gpg")
    )
}

pub(crate) fn friendly_external_display_path(canon: &Path) -> String {
    for alias in ["/tmp", "/var/tmp", "/var"] {
        let alias_path = Path::new(alias);
        if let Ok(alias_canon) = fs::canonicalize(alias_path) {
            if alias_canon != alias_path {
                if let Ok(rest) = canon.strip_prefix(&alias_canon) {
                    let rebuilt = if rest.as_os_str().is_empty() {
                        alias_path.to_path_buf()
                    } else {
                        alias_path.join(rest)
                    };
                    return to_posix_rel(&rebuilt);
                }
            }
        }
    }
    to_posix_rel(canon)
}

fn resolve_external_file(raw_external: &str) -> Result<(PathBuf, String), ProjectFileError> {
    if raw_external.is_empty() || raw_external.contains('\0') {
        return Err(ProjectFileError::bad_request(format!(
            "非法路径: {raw_external}"
        )));
    }
    let normalized = raw_external.replace('\\', "/");
    let home = home_dir_from_env();
    let expanded = if let Some(rest) = normalized.strip_prefix("~/") {
        let Some(home_dir) = home.as_ref() else {
            return Err(ProjectFileError::bad_request("无法解析用户主目录"));
        };
        home_dir.join(rest)
    } else {
        PathBuf::from(&normalized)
    };

    if !expanded.is_absolute() {
        return Err(ProjectFileError::bad_request(format!(
            "非法路径: {raw_external}"
        )));
    }
    if expanded
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(ProjectFileError::external_preview_unavailable(format!(
            "外部路径不允许包含上级目录跳转: {raw_external}"
        )));
    }

    let check_path = |path: &Path| {
        if is_sensitive_external_path(path) {
            return Err(ProjectFileError::external_preview_unavailable(format!(
                "涉及敏感路径，禁止预览: {raw_external}"
            )));
        }
        Ok(())
    };
    check_path(&expanded)?;
    let canon = fs::canonicalize(&expanded).map_err(|err| {
        if err.kind() != std::io::ErrorKind::NotFound {
            return ProjectFileError::external_preview_unavailable(format!(
                "无法访问路径 {raw_external}: {err}"
            ));
        }

        // Missing container paths can still match workspace files. Avoid substituting
        // a namesake for a missing local artifact in the home or temporary directory.
        let local = [
            Some(std::env::temp_dir()),
            Some(PathBuf::from("/tmp")),
            Some(PathBuf::from("/var/tmp")),
            home,
        ]
        .into_iter()
        .flatten()
        .any(|root| {
            expanded.starts_with(&root)
                || fs::canonicalize(root).is_ok_and(|canon| expanded.starts_with(canon))
        });
        let message = format!("路径不存在: {raw_external}");
        if local {
            ProjectFileError::external_preview_unavailable(message)
        } else {
            ProjectFileError::bad_request(message)
        }
    })?;
    check_path(&canon)?;

    let meta = fs::metadata(&canon).map_err(|err| {
        ProjectFileError::external_preview_unavailable(format!("读取文件元数据失败: {err}"))
    })?;
    if !meta.is_file() {
        return Err(ProjectFileError::external_preview_unavailable(format!(
            "目标路径不是有效文件: {raw_external}"
        )));
    }

    let display_abs = friendly_external_display_path(&canon);
    Ok((canon, format!("{EXTERNAL_FILE_PREFIX}{display_abs}")))
}

pub fn workspace_file_stamps(
    cwd: &Path,
    rel_paths: &[String],
) -> Result<Vec<Option<String>>, ProjectFileError> {
    let canon_cwd = canonicalize_cwd(cwd)?;
    let mut stamps = Vec::with_capacity(rel_paths.len());
    for raw_rel in rel_paths {
        if raw_rel.starts_with("jdk:/") || raw_rel.starts_with("jar:") {
            stamps.push(Some("virtual".to_string()));
            continue;
        }
        if let Some(ext_path) = raw_rel.strip_prefix(EXTERNAL_FILE_PREFIX) {
            let stamp = resolve_external_file(ext_path)
                .ok()
                .and_then(|(canon, _)| fs::metadata(&canon).ok().map(|m| metadata_stamp(&m)));
            stamps.push(stamp);
            continue;
        }
        let Ok(clean_rel) = validate_clean_rel_path(raw_rel, true) else {
            stamps.push(None);
            continue;
        };
        let candidate = if clean_rel.as_os_str().is_empty() {
            canon_cwd.clone()
        } else {
            canon_cwd.join(&clean_rel)
        };
        let Ok(canon_target) = fs::canonicalize(&candidate) else {
            stamps.push(None);
            continue;
        };
        if !canon_target.starts_with(&canon_cwd) {
            stamps.push(None);
            continue;
        }
        stamps.push(fs::metadata(&canon_target).ok().map(|m| metadata_stamp(&m)));
    }
    Ok(stamps)
}

pub fn reveal_workspace_path(cwd: &Path, rel_path: &str) -> Result<(), ProjectFileError> {
    let canon_target = if let Some(ext_path) = rel_path.strip_prefix(EXTERNAL_FILE_PREFIX) {
        resolve_external_file(ext_path)?.0
    } else {
        resolve_inside_cwd(cwd, rel_path, true)?.2
    };
    #[cfg(target_os = "macos")]
    {
        let status = Command::new("/usr/bin/open")
            .arg("-R")
            .arg(&canon_target)
            .status()
            .map_err(|err| ProjectFileError::io(format!("无法打开 Finder: {err}")))?;
        if !status.success() {
            return Err(ProjectFileError::io("无法在 Finder 中显示该路径"));
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = canon_target;
        Err(ProjectFileError::bad_request("当前系统不支持在 Finder 中打开"))
    }
}

pub(crate) fn has_private_key_header(bytes: &[u8]) -> bool {
    let header = bytes[..bytes.len().min(128)]
        .split(|&b| b == b'\n' || b == b'\r')
        .next()
        .unwrap_or_default();
    header.starts_with(b"-----BEGIN ") && header.ends_with(b"PRIVATE KEY-----")
}

fn read_file_content(
    canon_file: &Path,
    display_path: String,
    name: String,
    raw_label: &str,
) -> Result<WorkspaceFileContent, ProjectFileError> {
    let path_meta = fs::metadata(canon_file)
        .map_err(|err| ProjectFileError::io(format!("读取文件元数据失败: {err}")))?;
    if !path_meta.is_file() {
        return Err(ProjectFileError::bad_request(format!(
            "目标路径不是有效文件: {raw_label}"
        )));
    }

    let ext = Path::new(&name)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_lowercase);

    // A private key can have an arbitrary name, including an image extension.
    let check_key_header = |bytes: &[u8]| {
        if let Some(path) = raw_label.strip_prefix(EXTERNAL_FILE_PREFIX) {
            if has_private_key_header(bytes) {
                return Err(ProjectFileError::external_preview_unavailable(format!(
                    "涉及敏感路径，禁止预览: {path}"
                )));
            }
        }
        Ok(())
    };

    if let Some(mime) = crate::media::image_media_type(ext.as_deref()) {
        let size = path_meta.len();
        let stamp = Some(metadata_stamp(&path_meta));
        let abs_path = Some(to_posix_rel(canon_file));
        let inline_supported = chat_image_media_type(ext.as_deref()).is_some();
        if inline_supported && size <= MAX_IMAGE_BYTES {
            let bytes = fs::read(canon_file)
                .map_err(|err| ProjectFileError::io(format!("读取图片失败: {err}")))?;
            check_key_header(&bytes)?;
            return Ok(WorkspaceFileContent {
                path: display_path,
                name,
                size,
                is_binary: false,
                is_image: true,
                truncated: false,
                content: None,
                media_type: Some(mime.to_string()),
                image_data: Some(STANDARD.encode(bytes)),
                language: None,
                stamp,
                media_url: None,
                preview_url: None,
                abs_path,
                origin_label: None,
                is_decompiled: None,
            });
        }
        let mut header_buf = [0u8; 128];
        let mut file = File::open(canon_file)
            .map_err(|err| ProjectFileError::io(format!("打开图片失败: {err}")))?;
        let n = file
            .read(&mut header_buf)
            .map_err(|err| ProjectFileError::io(format!("读取图片失败: {err}")))?;
        check_key_header(&header_buf[..n])?;
        return Ok(WorkspaceFileContent {
            path: display_path,
            name,
            size,
            is_binary: size > MAX_IMAGE_BYTES,
            is_image: true,
            truncated: false,
            content: None,
            media_type: Some(mime.to_string()),
            image_data: None,
            language: None,
            stamp,
            media_url: None,
            preview_url: None,
            abs_path,
            origin_label: None,
            is_decompiled: None,
        });
    }

    if let Some(mime) = crate::media::video_media_type(ext.as_deref())
        .or_else(|| crate::media::audio_media_type(ext.as_deref()))
        .or_else(|| crate::media::pdf_media_type(ext.as_deref()))
    {
        let size = path_meta.len();
        let stamp = Some(metadata_stamp(&path_meta));
        let abs_path = Some(to_posix_rel(canon_file));
        let mut header_buf = [0u8; 128];
        let mut file = File::open(canon_file)
            .map_err(|err| ProjectFileError::io(format!("打开文件失败: {err}")))?;
        let n = file
            .read(&mut header_buf)
            .map_err(|err| ProjectFileError::io(format!("读取文件失败: {err}")))?;
        check_key_header(&header_buf[..n])?;
        return Ok(WorkspaceFileContent {
            path: display_path,
            name,
            size,
            is_binary: true,
            is_image: false,
            truncated: false,
            content: None,
            media_type: Some(mime.to_string()),
            image_data: None,
            language: None,
            stamp,
            media_url: None,
            preview_url: None,
            abs_path,
            origin_label: None,
            is_decompiled: None,
        });
    }

    let media_type = if ext.as_deref() == Some("svg") {
        Some("image/svg+xml".to_string())
    } else {
        None
    };
    let needs_preview_path = matches!(ext.as_deref(), Some("svg" | "html" | "htm"));
    let language = infer_language(&name, ext.as_deref()).map(String::from);

    let file = File::open(canon_file)
        .map_err(|err| ProjectFileError::io(format!("打开文件失败: {err}")))?;
    let meta = file
        .metadata()
        .map_err(|err| ProjectFileError::io(format!("读取文件元数据失败: {err}")))?;
    if !meta.is_file() {
        return Err(ProjectFileError::bad_request(format!(
            "目标路径不是有效文件: {raw_label}"
        )));
    }
    let size = meta.len();
    let stamp = Some(metadata_stamp(&meta));

    let mut buf = Vec::with_capacity(size.min(MAX_READ_TEXT_BYTES as u64) as usize);
    file.take(MAX_READ_TEXT_BYTES as u64)
        .read_to_end(&mut buf)
        .map_err(|err| ProjectFileError::io(format!("读取文件失败: {err}")))?;

    check_key_header(&buf)?;
    let prefix_len = buf.len().min(BINARY_CHECK_BYTES);
    if buf[..prefix_len].contains(&0) || buf[prefix_len..].contains(&0) {
        return Ok(WorkspaceFileContent {
            path: display_path,
            name,
            size,
            is_binary: true,
            is_image: false,
            truncated: false,
            content: None,
            media_type,
            image_data: None,
            language: None,
            stamp,
            media_url: None,
            preview_url: None,
            abs_path: None,
            origin_label: None,
            is_decompiled: None,
        });
    }

    let exceeds_limit = size > MAX_READ_TEXT_BYTES as u64;
    let (content, truncated) = match std::str::from_utf8(&buf) {
        Ok(text) => (Some(text.to_string()), exceeds_limit),
        Err(err) => {
            if err.error_len().is_none() && size > buf.len() as u64 {
                let valid = std::str::from_utf8(&buf[..err.valid_up_to()])
                    .map_err(|e| ProjectFileError::io(e.to_string()))?;
                (Some(valid.to_string()), true)
            } else {
                return Ok(WorkspaceFileContent {
                    path: display_path,
                    name,
                    size,
                    is_binary: true,
                    is_image: false,
                    truncated: false,
                    content: None,
                    media_type,
                    image_data: None,
                    language: None,
                    stamp,
                    media_url: None,
                    preview_url: None,
                    abs_path: None,
                    origin_label: None,
                    is_decompiled: None,
                });
            }
        }
    };

    Ok(WorkspaceFileContent {
        path: display_path,
        name,
        size,
        is_binary: false,
        is_image: false,
        truncated,
        content,
        media_type,
        image_data: None,
        language,
        stamp,
        media_url: None,
        preview_url: None,
        abs_path: needs_preview_path.then(|| to_posix_rel(canon_file)),
        origin_label: None,
        is_decompiled: None,
    })
}

pub(crate) fn read_external_dependency_file(
    cwd: &Path,
    canon_file: &Path,
    origin_label: Option<String>,
) -> Result<WorkspaceFileContent, ProjectFileError> {
    if is_sensitive_external_path(canon_file) {
        return Err(ProjectFileError::external_preview_unavailable(format!(
            "涉及敏感路径，禁止预览: {}",
            canon_file.display()
        )));
    }
    let canon_cwd = canonicalize_cwd(cwd).ok();
    let (display_path, raw_label) = match canon_cwd
        .as_ref()
        .and_then(|root| canon_file.strip_prefix(root).ok())
    {
        Some(rel) => {
            let rel_posix = to_posix_rel(rel);
            let raw = format!("{EXTERNAL_FILE_PREFIX}{}", to_posix_rel(canon_file));
            (rel_posix, raw)
        }
        None => {
            let disp = format!(
                "{EXTERNAL_FILE_PREFIX}{}",
                friendly_external_display_path(canon_file)
            );
            (disp.clone(), disp)
        }
    };
    let name = canon_file
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| display_path.clone());
    let mut content = read_file_content(canon_file, display_path, name, &raw_label)?;
    content.origin_label = origin_label;
    content.is_decompiled = None;
    Ok(content)
}

pub fn read_workspace_file(
    cwd: &Path,
    rel_path: &str,
) -> Result<WorkspaceFileContent, ProjectFileError> {
    if let Some(source) = rel_path.strip_prefix("jdk:/") {
        return read_jdk_source(source);
    }
    if rel_path.starts_with("jar:") {
        return crate::external_deps::read_jar_entry(cwd, rel_path);
    }
    if let Some(ext_path) = rel_path.strip_prefix(EXTERNAL_FILE_PREFIX) {
        let (canon_file, display_path) = resolve_external_file(ext_path)?;
        let name = canon_file
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| display_path.clone());
        return read_file_content(&canon_file, display_path, name, rel_path)
            .map_err(|err| ProjectFileError::external_preview_unavailable(err.message));
    }
    let (_canon_cwd, clean_rel, canon_file) = resolve_inside_cwd(cwd, rel_path, false)?;
    let rel_posix = to_posix_rel(&clean_rel);
    let name = clean_rel
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| rel_posix.clone());
    read_file_content(&canon_file, rel_posix, name, rel_path)
}

pub fn write_workspace_file(
    cwd: &Path,
    rel_path: &str,
    content: &str,
    expected_stamp: Option<&str>,
) -> Result<WorkspaceFileWriteResult, ProjectFileError> {
    if rel_path.starts_with("jdk:/")
        || rel_path.starts_with("jar:")
        || rel_path.starts_with(EXTERNAL_FILE_PREFIX)
    {
        return Err(ProjectFileError::bad_request("只读文件不支持直接保存"));
    }
    if content.len() > MAX_WRITE_BYTES {
        return Err(ProjectFileError::bad_request("保存内容超过大小限制（2 MB）"));
    }
    // Serialize the stamp check and atomic replacement across editor panes.
    static SAVE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _save = SAVE_LOCK.lock().unwrap_or_else(|err| err.into_inner());
    let (canon_cwd, clean_rel, canon_file) = resolve_inside_cwd(cwd, rel_path, false)?;
    let meta = fs::metadata(&canon_file)
        .map_err(|err| ProjectFileError::io(format!("读取文件元数据失败: {err}")))?;
    if !meta.is_file() {
        return Err(ProjectFileError::bad_request(format!(
            "目标路径不是有效文件: {rel_path}"
        )));
    }
    // A truncated preview must never replace the original, even on a forced save.
    if meta.len() > MAX_READ_TEXT_BYTES as u64 {
        return Err(ProjectFileError::bad_request("文件超过 2 MB，仅支持预览"));
    }
    if let Some(expected) = expected_stamp.filter(|s| !s.is_empty()) {
        let current = metadata_stamp(&meta);
        if current != expected {
            return Err(ProjectFileError::conflict(
                "文件已在外部修改，请重新加载或覆盖保存",
            ));
        }
    }

    #[cfg(unix)]
    let mode = {
        use std::os::unix::fs::PermissionsExt;
        Some(meta.permissions().mode() & 0o777)
    };
    #[cfg(not(unix))]
    let mode = None;

    crate::atomic_file::write_file_atomic(&canon_file, content.as_bytes(), mode)
        .map_err(|err| ProjectFileError::io(format!("保存文件失败: {err}")))?;

    let rel_posix = to_posix_rel(&clean_rel);
    crate::code_nav::invalidate_workspace_file(&canon_cwd, &rel_posix);

    let updated = fs::metadata(&canon_file)
        .map_err(|err| ProjectFileError::io(format!("读取保存后元数据失败: {err}")))?;
    Ok(WorkspaceFileWriteResult {
        path: rel_posix,
        size: updated.len(),
        stamp: Some(metadata_stamp(&updated)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_workspace(label: &str) -> PathBuf {
        let unique = format!(
            "helm-project-files-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        );
        let dir = std::env::temp_dir().join(unique);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn rejects_non_image_extensions() {
        assert!(read_image_file(Path::new("/tmp/notes.txt")).is_err());
    }

    #[test]
    fn inspect_file_infers_kinds_and_rejects_directories() {
        let dir = temp_workspace("inspect");
        assert!(inspect_file(&dir).is_err());

        let png = dir.join("shot.PNG");
        fs::write(&png, b"1234").unwrap();
        let meta = inspect_file(&png).unwrap();
        assert_eq!(meta.file_kind, "image");
        assert!(meta.is_image);
        assert_eq!(meta.media_type.as_deref(), Some("image/png"));
        assert_eq!(meta.size, 4);

        let svg = dir.join("icon.svg");
        fs::write(&svg, b"<svg/>").unwrap();
        let svg_meta = inspect_file(&svg).unwrap();
        assert_eq!(svg_meta.file_kind, "image");
        assert!(!svg_meta.is_image);
        assert_eq!(svg_meta.media_type, None);

        let rs = dir.join("main.rs");
        fs::write(&rs, b"fn main() {}").unwrap();
        assert_eq!(inspect_file(&rs).unwrap().file_kind, "code");

        let bin = dir.join("archive.tar.gz");
        fs::write(&bin, b"0").unwrap();
        assert_eq!(inspect_file(&bin).unwrap().file_kind, "file");

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn rejects_path_traversal_and_absolute_paths() {
        let root = temp_workspace("security");
        let outside = temp_workspace("outside");
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/main.rs"), b"fn main() {}").unwrap();
        fs::write(outside.join("secret.txt"), b"top secret").unwrap();

        assert!(list_workspace_dir(&root, "../outside", true).is_err());
        assert!(list_workspace_dir(&root, "src/../../outside", true).is_err());
        assert!(list_workspace_dir(&root, "/etc", true).is_err());

        assert!(read_workspace_file(&root, "../outside/secret.txt").is_err());
        assert!(read_workspace_file(&root, "/etc/passwd").is_err());
        assert!(read_workspace_file(&root, "").is_err());
        assert!(read_workspace_file(&root, ".").is_err());
        assert!(read_workspace_file(&root, "src").is_err());

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, root.join("escape_dir")).unwrap();
            std::os::unix::fs::symlink(outside.join("secret.txt"), root.join("escape_file.txt"))
                .unwrap();
            std::os::unix::fs::symlink(root.join("src"), root.join("internal_src")).unwrap();

            assert!(list_workspace_dir(&root, "escape_dir", true).is_err());
            assert!(read_workspace_file(&root, "escape_file.txt").is_err());

            let listed = list_workspace_dir(&root, "", true).unwrap();
            let names: Vec<&str> = listed.iter().map(|e| e.name.as_str()).collect();
            assert!(!names.contains(&"escape_dir"));
            assert!(!names.contains(&"escape_file.txt"));
            assert!(names.contains(&"internal_src"));

            let internal_entries = list_workspace_dir(&root, "internal_src", true).unwrap();
            assert_eq!(internal_entries.len(), 1);
            assert_eq!(internal_entries[0].path, "internal_src/main.rs");
        }

        fs::remove_dir_all(&root).unwrap();
        fs::remove_dir_all(&outside).unwrap();
    }

    #[test]
    fn list_workspace_dir_filters_hidden_and_sorts_dirs_first() {
        let root = temp_workspace("list-dir");
        fs::create_dir_all(root.join(".git/objects")).unwrap();
        fs::create_dir_all(root.join(".claude")).unwrap();
        fs::create_dir_all(root.join("zeta")).unwrap();
        fs::create_dir_all(root.join("Alpha")).unwrap();
        fs::write(root.join(".gitignore"), b"target/\n").unwrap();
        fs::write(root.join("readme.md"), b"# Helm").unwrap();
        fs::write(root.join("App.tsx"), b"export {}").unwrap();

        let visible = list_workspace_dir(&root, "", false).unwrap();
        let visible_names: Vec<(&str, bool)> =
            visible.iter().map(|e| (e.name.as_str(), e.is_dir)).collect();
        assert_eq!(
            visible_names,
            vec![
                ("Alpha", true),
                ("zeta", true),
                ("App.tsx", false),
                ("readme.md", false),
            ]
        );
        assert!(visible[0].size.is_none());
        assert_eq!(visible[2].size, Some(9));

        let with_hidden = list_workspace_dir(&root, "", true).unwrap();
        let hidden_names: Vec<&str> = with_hidden.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(
            hidden_names,
            vec![".claude", "Alpha", "zeta", ".gitignore", "App.tsx", "readme.md"]
        );
        assert!(with_hidden[0].is_hidden);
        assert!(with_hidden[3].is_hidden);
        assert!(!with_hidden[1].is_hidden);

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn search_workspace_files_respects_gitignore_hidden_and_skips_git() {
        let root = temp_workspace("search");
        fs::create_dir_all(root.join(".git/hooks")).unwrap();
        fs::write(root.join(".git/HEAD"), b"ref: refs/heads/main\n").unwrap();
        fs::write(root.join(".gitignore"), b"ignored_dir/\n*.log\n").unwrap();
        fs::create_dir_all(root.join("ignored_dir")).unwrap();
        fs::write(root.join("ignored_dir/secret.ts"), b"export {}").unwrap();
        fs::write(root.join("debug.log"), b"log").unwrap();
        fs::create_dir_all(root.join(".claude")).unwrap();
        fs::write(root.join(".claude/settings.json"), b"{}").unwrap();
        fs::create_dir_all(root.join("src/bridge")).unwrap();
        fs::write(root.join("src/bridge/types.ts"), b"export {}").unwrap();
        fs::write(root.join("src/App.tsx"), b"export {}").unwrap();

        let no_hidden = search_workspace_files(&root, "ts", false).unwrap();
        let no_hidden_paths: Vec<&str> = no_hidden.iter().map(|e| e.path.as_str()).collect();
        assert!(no_hidden_paths.contains(&"src/bridge/types.ts"));
        assert!(no_hidden_paths.contains(&"src/App.tsx"));
        assert!(!no_hidden_paths.contains(&"ignored_dir/secret.ts"));

        let no_hidden_settings = search_workspace_files(&root, "settings", false).unwrap();
        assert!(no_hidden_settings.is_empty());

        let with_hidden = search_workspace_files(&root, "settings", true).unwrap();
        assert_eq!(with_hidden.len(), 1);
        assert_eq!(with_hidden[0].path, ".claude/settings.json");
        assert!(with_hidden[0].is_hidden);

        let git_internals = search_workspace_files(&root, "HEAD", true).unwrap();
        assert!(git_internals.is_empty());

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn read_workspace_file_handles_text_truncation_binary_and_images() {
        let root = temp_workspace("read-file");
        fs::create_dir_all(root.join("src")).unwrap();

        fs::write(root.join("src/main.rs"), b"fn main() {}\n").unwrap();
        let rust_file = read_workspace_file(&root, "src/main.rs").unwrap();
        assert!(!rust_file.is_binary);
        assert!(!rust_file.is_image);
        assert!(!rust_file.truncated);
        assert_eq!(rust_file.language.as_deref(), Some("rust"));
        assert_eq!(rust_file.content.as_deref(), Some("fn main() {}\n"));

        // 600 KB fits within the 2 MB editable round-trip limit and must stay untruncated.
        let large_utf8 = "中".repeat(200_000);
        fs::write(root.join("large.md"), large_utf8.as_bytes()).unwrap();
        let large_file = read_workspace_file(&root, "large.md").unwrap();
        assert!(!large_file.is_binary);
        assert!(!large_file.truncated);
        assert_eq!(large_file.language.as_deref(), Some("markdown"));
        assert_eq!(large_file.size, 600_000);
        let stamp = large_file.stamp.clone();
        let content = large_file.content.unwrap();
        assert_eq!(content.len(), 600_000);
        assert!(content.chars().all(|c| c == '中'));
        let written = write_workspace_file(&root, "large.md", &content, stamp.as_deref()).unwrap();
        let reloaded = read_workspace_file(&root, "large.md").unwrap();
        assert!(!reloaded.truncated);
        assert_eq!(reloaded.stamp, written.stamp);
        assert_eq!(reloaded.content.as_deref(), Some(content.as_str()));

        // Files above 2 MB truncate safely at a UTF-8 boundary and stay read-only.
        let oversized_utf8 = "中".repeat(750_000); // 2,250,000 bytes
        fs::write(root.join("oversized.md"), oversized_utf8.as_bytes()).unwrap();
        let oversized = read_workspace_file(&root, "oversized.md").unwrap();
        assert!(!oversized.is_binary);
        assert!(oversized.truncated);
        let oversized_content = oversized.content.unwrap();
        assert!(oversized_content.len() <= MAX_READ_TEXT_BYTES);
        assert!(oversized_content.chars().all(|c| c == '中'));
        for expected in [oversized.stamp.as_deref(), None] {
            assert!(
                write_workspace_file(&root, "oversized.md", &oversized_content, expected).is_err()
            );
            assert_eq!(
                fs::read_to_string(root.join("oversized.md")).unwrap(),
                oversized_utf8
            );
        }

        // Binary with NUL byte and binary with invalid UTF-8
        fs::write(root.join("bin.dat"), b"abc\0def").unwrap();
        let bin_file = read_workspace_file(&root, "bin.dat").unwrap();
        assert!(bin_file.is_binary);
        assert!(!bin_file.is_image);
        assert!(bin_file.content.is_none());

        fs::write(root.join("invalid.txt"), &[0xFF, 0xFE, 0x80]).unwrap();
        let invalid_utf8 = read_workspace_file(&root, "invalid.txt").unwrap();
        assert!(invalid_utf8.is_binary);
        assert!(invalid_utf8.content.is_none());

        // Raster image <= 5 MB
        fs::write(root.join("logo.png"), b"\x89PNG\r\n\x1a\n").unwrap();
        let img = read_workspace_file(&root, "logo.png").unwrap();
        assert!(img.is_image);
        assert!(!img.is_binary);
        assert_eq!(img.media_type.as_deref(), Some("image/png"));
        assert_eq!(
            img.image_data.as_deref(),
            Some(STANDARD.encode(b"\x89PNG\r\n\x1a\n").as_str())
        );
        assert!(img.content.is_none());

        // Oversized raster image > 5 MB keeps metadata + abs_path for helm-media:// streaming.
        let big_img_path = root.join("huge.jpg");
        let big_img_file = File::create(&big_img_path).unwrap();
        big_img_file.set_len(MAX_IMAGE_BYTES + 1).unwrap();
        let big_img = read_workspace_file(&root, "huge.jpg").unwrap();
        assert!(big_img.is_image);
        assert!(big_img.is_binary);
        assert_eq!(big_img.size, MAX_IMAGE_BYTES + 1);
        assert_eq!(big_img.media_type.as_deref(), Some("image/jpeg"));
        assert!(big_img.image_data.is_none());
        assert!(big_img.content.is_none());
        assert!(big_img.abs_path.as_deref().is_some_and(|p| p.ends_with("/huge.jpg")));

        // Extended raster formats stream via helm-media:// without base64 bloat.
        for (file_name, expected_mime) in [
            ("photo.avif", "image/avif"),
            ("capture.heic", "image/heic"),
            ("bitmap.bmp", "image/bmp"),
            ("favicon.ico", "image/x-icon"),
        ] {
            fs::write(root.join(file_name), b"imgbytes").unwrap();
            let preview = read_workspace_file(&root, file_name).unwrap();
            assert!(preview.is_image);
            assert!(!preview.is_binary);
            assert_eq!(preview.media_type.as_deref(), Some(expected_mime));
            assert!(preview.image_data.is_none());
            assert!(preview.abs_path.as_deref().is_some_and(|p| p.ends_with(file_name)));
        }

        // Oversized external file disguised as image with private key header is blocked.
        let big_key_path = root.join("big-key.jpg");
        {
            use std::io::Write;
            let mut big_key = File::create(&big_key_path).unwrap();
            big_key
                .write_all(b"-----BEGIN OPENSSH PRIVATE KEY-----\n")
                .unwrap();
            big_key.set_len(MAX_IMAGE_BYTES + 1).unwrap();
        }
        let big_key_req = format!("external:{}", to_posix_rel(&big_key_path));
        let err = read_workspace_file(&root, &big_key_req).unwrap_err();
        assert_eq!(err.code, "external_preview_unavailable");
        assert!(err.message.contains("敏感路径"));

        // SVG keeps text content + image/svg+xml media type
        fs::write(root.join("mark.svg"), b"<svg/>").unwrap();
        let svg = read_workspace_file(&root, "mark.svg").unwrap();
        assert!(!svg.is_image);
        assert!(!svg.is_binary);
        assert_eq!(svg.media_type.as_deref(), Some("image/svg+xml"));
        assert_eq!(svg.language.as_deref(), Some("xml"));
        assert_eq!(svg.content.as_deref(), Some("<svg/>"));

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn rejects_invalid_jdk_sources() {
        for bad in [
            "jdk:/",
            "jdk:/java/sql/ResultSet",
            "jdk:/java/../etc/passwd.java",
            "jdk:/java/sql/*.java",
            "jdk:/com/foo/Bar.java",
            "jdk:/java//Bar.java",
            "jdk://java/sql/ResultSet.java",
            "jdk:/java/sql/Re sultSet.java",
            "jdk:/java.java",
            "jdk:/java/sql/\u{00e9}.java",
        ] {
            assert!(read_workspace_file(Path::new("/tmp"), bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn exact_java_type_search_matches_whole_components() {
        let dir = temp_workspace("java-types");
        for rel in [
            "repoA/src/main/java/com/foo/ResultSet.java",
            "repoB/ResultSet.kt",
            "ResultSet.java",
            "repoA/src/main/java/com/foo/MyResultSet.java",
            "repoA/src/main/java/com/foo/ResultSetX.java",
            "repoA/src/main/java/com/other/ResultSet.txt",
        ] {
            let path = dir.join(rel);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "class X {}").unwrap();
        }
        let found = search_java_types(&dir, "ResultSet", false).unwrap();
        let paths: Vec<_> = found.iter().map(|e| e.path.as_str()).collect();
        assert_eq!(
            paths,
            vec![
                "ResultSet.java",
                "repoA/src/main/java/com/foo/ResultSet.java",
                "repoB/ResultSet.kt"
            ]
        );
        let scoped = search_java_types(&dir, "com/foo/ResultSet", false).unwrap();
        assert_eq!(scoped.len(), 1);
        assert!(search_java_types(&dir, "../x", false).is_err());
        assert!(search_java_types(&dir, "", false).is_err());
    }

    #[test]
    fn search_workspace_symbol_finds_java_method_usages_and_declarations() {
        let dir = temp_workspace("java-symbol");
        let files = [
            (
                "demo-console/src/main/java/com/demo/SessionSearchFilter.java",
                r#"package com.demo;
public class SessionSearchFilter {
    // resolveActiveRules(ignored, "comment");
    public List<FieldRule> resolveActiveRules(List<FieldRule> rules, String type) {
        String s = "resolveActiveRules(x)";
        return rules;
    }
    protected String[] getNames(int limit) throws IOException {
        return new String[0];
    }
}
"#,
            ),
            (
                "demo-console/src/main/java/com/demo/DatabaseService.java",
                r#"package com.demo;
public class DatabaseService {
    private final SessionSearchFilter sessionSearchFilter;
    void query() {
        var active = sessionSearchFilter.resolveActiveRules(rules, "ALL");
        var fn = sessionSearchFilter::resolveActiveRules;
    }
}
"#,
            ),
            (
                "demo-console/src/test/java/com/demo/SessionSearchFilterTest.java",
                r#"package com.demo;
public class SessionSearchFilterTest {
    void test() {
        filter.resolveActiveRules(mysqlRules, "SESSION_ID");
        filter.resolveActiveRules(pgRules, "USER");
    }
}
"#,
            ),
        ];
        for (rel, body) in files {
            let path = dir.join(rel);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, body).unwrap();
        }

        let usages = search_workspace_symbol(
            &dir,
            "resolveActiveRules",
            "usages",
            &["java".to_string()],
            Some("demo-console/src/main/java/com/demo/SessionSearchFilter.java"),
            Some(4),
            Some("SessionSearchFilter"),
        )
        .unwrap();
        let summary: Vec<(&str, usize)> = usages.iter().map(|m| (m.name.as_str(), m.line)).collect();
        // Production DatabaseService.java comes before test SessionSearchFilterTest.java; comments/strings/decl excluded.
        assert_eq!(
            summary,
            vec![
                ("DatabaseService.java", 5),
                ("DatabaseService.java", 6),
                ("SessionSearchFilterTest.java", 4),
                ("SessionSearchFilterTest.java", 5),
            ]
        );
        assert_eq!(
            &usages[0].line_text[usages[0].match_start..usages[0].match_end],
            "resolveActiveRules"
        );

        let decls = search_workspace_symbol(
            &dir,
            "resolveActiveRules",
            "declarations",
            &["java".to_string()],
            None,
            None,
            None,
        )
        .unwrap();
        assert_eq!(decls.len(), 1);
        assert_eq!(decls[0].name, "SessionSearchFilter.java");
        assert_eq!(decls[0].line, 4);
        assert!(decls[0].is_declaration);

        let array_decls = search_workspace_symbol(
            &dir,
            "getNames",
            "declarations",
            &["java".to_string()],
            None,
            None,
            None,
        )
        .unwrap();
        assert_eq!(array_decls.len(), 1);
        assert_eq!(array_decls[0].line, 8);

        assert!(search_workspace_symbol(&dir, "../bad", "usages", &[], None, None, None).is_err());
        assert!(search_workspace_symbol(&dir, "foo", "invalid", &[], None, None, None).is_err());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    #[ignore = "needs macOS JDK with src.zip"]
    fn reads_jdk_result_set_source() {
        let content = read_workspace_file(Path::new("/tmp"), "jdk:/java/sql/ResultSet.java").unwrap();
        assert_eq!(content.path, "jdk:/java/sql/ResultSet.java");
        let text = content.content.unwrap();
        assert!(text.contains("public interface ResultSet"));
        assert!(text.contains("int TYPE_FORWARD_ONLY = 1003;"));
    }

    #[test]
    fn jdk_sources_are_found_in_the_standard_locations() {
        let root = temp_workspace("jdk-src");
        let home = root.join("jdk 21/Contents/Home");
        fs::create_dir_all(home.join("lib")).unwrap();
        assert_eq!(find_jdk_source_zip(&home), None);
        fs::write(root.join("jdk 21/Contents/src.zip"), b"zip").unwrap();
        assert_eq!(find_jdk_source_zip(&home), Some(root.join("jdk 21/Contents/src.zip")));
        fs::write(home.join("lib/src.zip"), b"zip").unwrap();
        assert_eq!(find_jdk_source_zip(&home), Some(home.join("lib/src.zip")));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn workspace_file_stamps_detect_edits_deletions_and_reject_traversal() {
        let root = temp_workspace("stamps");
        fs::create_dir_all(root.join("src")).unwrap();
        let file = root.join("src/app.sql");
        fs::write(&file, "select 1;").unwrap();

        let initial_content = read_workspace_file(&root, "src/app.sql").unwrap();
        assert!(initial_content.stamp.is_some());

        let stamps = workspace_file_stamps(
            &root,
            &[
                "src/app.sql".to_string(),
                "src".to_string(),
                "".to_string(),
                "../escape".to_string(),
                "missing.txt".to_string(),
                "jdk:/java/lang/String.java".to_string(),
            ],
        )
        .unwrap();
        assert_eq!(stamps[0], initial_content.stamp);
        assert!(stamps[1].is_some());
        assert!(stamps[2].is_some());
        assert_eq!(stamps[3], None);
        assert_eq!(stamps[4], None);
        assert_eq!(stamps[5].as_deref(), Some("virtual"));

        fs::write(&file, "select 1;\nselect 2;").unwrap();
        let after_edit = workspace_file_stamps(&root, &["src/app.sql".to_string()]).unwrap();
        assert_ne!(after_edit[0], initial_content.stamp);

        fs::remove_file(&file).unwrap();
        let after_delete = workspace_file_stamps(&root, &["src/app.sql".to_string()]).unwrap();
        assert_eq!(after_delete[0], None);

        assert!(reveal_workspace_path(&root, "../escape").is_err());
        assert!(reveal_workspace_path(&root, "missing.txt").is_err());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn reads_safe_external_files_and_blocks_sensitive_paths() {
        let workspace = temp_workspace("ext-ws");
        let outside = temp_workspace("ext-outside");

        // 1. Safe temp screenshot and markdown log outside workspace are readable via external: prefix.
        let shot = outside.join("screenshot.png");
        fs::write(&shot, b"\x89PNG\r\n\x1a\n").unwrap();
        let shot_req = format!("external:{}", to_posix_rel(&shot));
        let img = read_workspace_file(&workspace, &shot_req).unwrap();
        assert!(img.path.starts_with("external:/"));
        assert!(img.is_image);
        assert!(!img.is_binary);
        assert_eq!(img.media_type.as_deref(), Some("image/png"));
        assert!(img.image_data.is_some());
        assert!(img.stamp.is_some());

        let note = outside.join("debug.md");
        fs::write(&note, "# preview\nhello\n").unwrap();
        let note_req = format!("external:{}", to_posix_rel(&note));
        let md = read_workspace_file(&workspace, &note_req).unwrap();
        assert_eq!(md.language.as_deref(), Some("markdown"));
        assert_eq!(md.content.as_deref(), Some("# preview\nhello\n"));

        // Stamps track external file edits and deletions too.
        let stamps_before =
            workspace_file_stamps(&workspace, std::slice::from_ref(&md.path)).unwrap();
        assert_eq!(stamps_before[0], md.stamp);
        fs::write(&note, "# preview\nupdated\n").unwrap();
        let stamps_after =
            workspace_file_stamps(&workspace, std::slice::from_ref(&md.path)).unwrap();
        assert_ne!(stamps_after[0], md.stamp);
        fs::remove_file(&note).unwrap();
        assert_eq!(
            read_workspace_file(&workspace, &note_req).unwrap_err().code,
            "external_preview_unavailable"
        );

        // Agent outputs and ordinary files are previewable regardless of their parent.
        for relative in [
            ".gemini/antigravity-cli/brain/example/verify/preview.png",
            ".claude/plans/plan.md",
            ".codex/reports/result.md",
            ".ssh/config",
            "Library/Application Support/Example/notes.txt",
            ".env.example",
        ] {
            let file = outside.join(relative);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(&file, b"preview").unwrap();
            let request = format!("external:{}", to_posix_rel(&file));
            let preview = read_workspace_file(&workspace, &request).unwrap();
            if relative.ends_with(".png") {
                assert!(preview.is_image && preview.image_data.is_some());
            } else {
                assert_eq!(preview.content.as_deref(), Some("preview"));
            }
            let stamps = workspace_file_stamps(&workspace, &[preview.path]).unwrap();
            assert_eq!(stamps[0], preview.stamp);
        }

        // Reject traversal and non-files even when the OS would resolve the path.
        assert!(read_workspace_file(&workspace, "external:").is_err());
        assert!(read_workspace_file(&workspace, "external:relative/path.txt").is_err());
        assert!(read_workspace_file(&workspace, "external:/tmp/../etc/hosts").is_err());
        assert!(
            read_workspace_file(&workspace, &format!("external:{}", to_posix_rel(&outside)))
                .is_err()
        );

        for bad_name in [
            ".env",
            ".env.local",
            ".zsh_history",
            "fish_history",
            ".ssh/id_rsa",
            ".claude/settings.json",
            ".claude/.credentials.json",
            ".codex/auth.json",
            ".gemini/oauth_creds.json",
            ".aws/credentials",
            ".docker/config.json",
            "Library/Application Support/ClaudeGuard/config.json",
            ".kube/config",
            "profiles.json",
            "session.token",
            "applied.json",
            "cert.pem",
            "private.KEY",
        ] {
            let file = outside.join(bad_name);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(&file, b"placeholder").unwrap();
            let request = format!("external:{}", to_posix_rel(&file));
            let err = read_workspace_file(&workspace, &request).unwrap_err();
            assert_eq!(err.code, "external_preview_unavailable");
            assert!(err.message.contains("敏感路径"), "{bad_name}");
        }

        for name in [".ssh/custom", "renamed.png"] {
            let file = outside.join(name);
            fs::write(&file, b"-----BEGIN OPENSSH PRIVATE KEY-----\n").unwrap();
            let request = format!("external:{}", to_posix_rel(&file));
            let err = read_workspace_file(&workspace, &request).unwrap_err();
            assert_eq!(err.code, "external_preview_unavailable");
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            // A regular system file outside the old roots can resolve directly or via a link.
            if Path::new("/etc/hosts").is_file() {
                let link = outside.join("hosts.txt");
                symlink("/etc/hosts", &link).unwrap();
                assert_eq!(
                    resolve_external_file("/etc/hosts").unwrap(),
                    resolve_external_file(&to_posix_rel(&link)).unwrap()
                );
            }
            assert!(resolve_external_file("/dev/null").is_err());

            for (alias, target) in [
                ("preview.png", ".codex/auth.json"),
                (".env.test", "screenshot.png"),
            ] {
                let link = outside.join(alias);
                symlink(outside.join(target), &link).unwrap();
                let request = format!("external:{}", to_posix_rel(&link));
                let err = read_workspace_file(&workspace, &request).unwrap_err();
                assert_eq!(err.code, "external_preview_unavailable");
                assert_eq!(workspace_file_stamps(&workspace, &[request]).unwrap(), [None]);
            }
        }

        let _ = fs::remove_dir_all(&workspace);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn reads_preview_metadata_for_video_audio_pdf_html_and_svg() {
        let root = temp_workspace("preview-meta");
        fs::write(root.join("demo.mp4"), b"0000ftypisom").unwrap();
        fs::write(root.join("sound.mp3"), b"ID3\x03\x00").unwrap();
        fs::write(root.join("doc.pdf"), b"%PDF-1.7\n").unwrap();
        fs::write(root.join("page.html"), b"<!doctype html><h1>Hi</h1>").unwrap();
        fs::write(root.join("logo.svg"), b"<svg xmlns='http://www.w3.org/2000/svg'/>").unwrap();

        let mp4 = read_workspace_file(&root, "demo.mp4").unwrap();
        assert!(mp4.is_binary);
        assert!(!mp4.is_image);
        assert_eq!(mp4.media_type.as_deref(), Some("video/mp4"));
        assert!(mp4.abs_path.is_some());

        let mp3 = read_workspace_file(&root, "sound.mp3").unwrap();
        assert!(mp3.is_binary);
        assert_eq!(mp3.media_type.as_deref(), Some("audio/mpeg"));
        assert!(mp3.abs_path.is_some());

        let pdf = read_workspace_file(&root, "doc.pdf").unwrap();
        assert!(pdf.is_binary);
        assert_eq!(pdf.media_type.as_deref(), Some("application/pdf"));
        assert!(pdf.abs_path.is_some());

        let html = read_workspace_file(&root, "page.html").unwrap();
        assert!(!html.is_binary);
        assert_eq!(html.language.as_deref(), Some("html"));
        assert!(html.abs_path.is_some());

        let svg = read_workspace_file(&root, "logo.svg").unwrap();
        assert!(!svg.is_binary);
        assert_eq!(svg.media_type.as_deref(), Some("image/svg+xml"));
        assert!(svg.abs_path.is_some());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn simultaneous_saves_from_one_revision_have_only_one_winner() {
        let root = temp_workspace("parallel-save");
        fs::write(root.join("note.txt"), "initial").unwrap();
        let stamp = read_workspace_file(&root, "note.txt").unwrap().stamp.unwrap();
        let barrier = std::sync::Barrier::new(2);
        let save = |content| {
            barrier.wait();
            write_workspace_file(&root, "note.txt", content, Some(&stamp))
        };
        let (a, b) = std::thread::scope(|scope| {
            let first = scope.spawn(|| save("first"));
            let second = save("second");
            (first.join().unwrap(), second)
        });
        fs::remove_dir_all(&root).unwrap();
        assert_ne!(a.is_ok(), b.is_ok());
        assert_eq!(a.err().or(b.err()).unwrap().code, "file_conflict");
    }

    #[test]
    fn write_workspace_file_saves_atomically_preserves_mode_detects_conflict_and_blocks_escapes() {
        let root = temp_workspace("write-file");
        let outside = temp_workspace("write-outside");
        fs::create_dir_all(root.join("src")).unwrap();
        let target = root.join("src/script.sh");
        fs::write(&target, "#!/bin/sh\necho one\n").unwrap();
        let outside_file = outside.join("secret.txt");
        fs::write(&outside_file, "secret").unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&target, fs::Permissions::from_mode(0o755)).unwrap();
        }

        let initial = read_workspace_file(&root, "src/script.sh").unwrap();
        let saved = write_workspace_file(
            &root,
            "src/script.sh",
            "#!/bin/sh\necho two\n",
            initial.stamp.as_deref(),
        )
        .unwrap();
        assert_eq!(saved.path, "src/script.sh");
        assert_eq!(fs::read_to_string(&target).unwrap(), "#!/bin/sh\necho two\n");
        assert!(saved.stamp.is_some());
        assert_ne!(saved.stamp, initial.stamp);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&target).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o755);
        }

        let conflict = write_workspace_file(
            &root,
            "src/script.sh",
            "#!/bin/sh\necho three\n",
            initial.stamp.as_deref(),
        )
        .unwrap_err();
        assert_eq!(conflict.code, "file_conflict");

        write_workspace_file(&root, "src/script.sh", "#!/bin/sh\necho force\n", None).unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "#!/bin/sh\necho force\n");

        assert!(write_workspace_file(&root, "jdk:/java/lang/String.java", "x", None).is_err());
        assert!(write_workspace_file(&root, "jar:/a.jar!/A.class", "x", None).is_err());
        assert!(
            write_workspace_file(
                &root,
                &format!("external:{}", to_posix_rel(&outside_file)),
                "x",
                None
            )
            .is_err()
        );
        assert!(write_workspace_file(&root, "../write-outside/secret.txt", "x", None).is_err());

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside_file, root.join("escape.txt")).unwrap();
            assert!(write_workspace_file(&root, "escape.txt", "x", None).is_err());
        }

        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn search_workspace_text_supports_multirepo_case_whole_word_utf16_and_skips_binaries() {
        let root = temp_workspace("text-search");
        // Multi-repo layout: repo-a and repo-b each have their own .git + .gitignore
        fs::create_dir_all(root.join("repo-a/.git")).unwrap();
        fs::create_dir_all(root.join("repo-a/src")).unwrap();
        fs::create_dir_all(root.join("repo-a/tests")).unwrap();
        fs::create_dir_all(root.join("repo-a/ignored")).unwrap();
        fs::create_dir_all(root.join("repo-b/.git")).unwrap();
        fs::create_dir_all(root.join("repo-b/src")).unwrap();

        fs::write(root.join("repo-a/.gitignore"), "ignored/\n").unwrap();
        fs::write(
            root.join("repo-a/ignored/skip.java"),
            "class TaskRunner {}\n",
        )
        .unwrap();
        fs::write(
            root.join("repo-a/src/Service.java"),
            "package com.example;\n// 任务调度 TaskRunner 入口\npublic class TaskRunnerService { TaskRunner runner; }\n",
        )
        .unwrap();
        fs::write(
            root.join("repo-a/tests/ServiceTest.java"),
            "public class ServiceTest { TaskRunner runner; }\n",
        )
        .unwrap();
        fs::write(
            root.join("repo-b/src/worker.ts"),
            "export const taskrunner = createRunner();\nexport const other = 1;\n",
        )
        .unwrap();
        fs::write(root.join("repo-b/src/binary.bin"), b"TaskRunner\0binary").unwrap();

        // 1. Default case-insensitive search finds both repos, skips ignored + binary, ranks prod before test
        let res = search_workspace_text(&root, "taskrunner", false, false, false).unwrap();
        assert!(!res.truncated);
        let paths: Vec<&str> = res.matches.iter().map(|m| m.path.as_str()).collect();
        assert!(paths.contains(&"repo-a/src/Service.java"));
        assert!(paths.contains(&"repo-b/src/worker.ts"));
        assert!(paths.contains(&"repo-a/tests/ServiceTest.java"));
        assert!(!paths.contains(&"repo-a/ignored/skip.java"));
        assert!(!paths.contains(&"repo-b/src/binary.bin"));
        // Production files appear before tests/
        let last_prod = paths
            .iter()
            .rposition(|p| !p.contains("/tests/"))
            .unwrap();
        let first_test = paths
            .iter()
            .position(|p| p.contains("/tests/"))
            .unwrap();
        assert!(last_prod < first_test);

        // UTF-16 offset verification on line with CJK characters (`// 任务调度 TaskRunner 入口`)
        let cjk_match = res
            .matches
            .iter()
            .find(|m| m.path == "repo-a/src/Service.java" && m.line == 2)
            .unwrap();
        let utf16: Vec<u16> = cjk_match.line_text.encode_utf16().collect();
        let sliced = String::from_utf16(&utf16[cjk_match.match_start..cjk_match.match_end]).unwrap();
        assert_eq!(sliced, "TaskRunner");

        // 2. Case-sensitive search skips lowercase `taskrunner` in worker.ts
        let cs = search_workspace_text(&root, "TaskRunner", true, false, false).unwrap();
        assert!(!cs.matches.iter().any(|m| m.path == "repo-b/src/worker.ts"));
        assert!(cs.matches.iter().any(|m| m.path == "repo-a/src/Service.java"));

        // 3. Whole-word search on line 3 skips `TaskRunnerService` and hits `TaskRunner`
        let ww = search_workspace_text(&root, "TaskRunner", true, true, false).unwrap();
        let line3 = ww
            .matches
            .iter()
            .find(|m| m.path == "repo-a/src/Service.java" && m.line == 3)
            .unwrap();
        let utf16_l3: Vec<u16> = line3.line_text.encode_utf16().collect();
        let sliced_l3 = String::from_utf16(&utf16_l3[line3.match_start..line3.match_end]).unwrap();
        assert_eq!(sliced_l3, "TaskRunner");
        assert!(line3.match_start > line3.line_text.find("TaskRunnerService").unwrap());

        // 4. Unicode query (Chinese text)
        let zh = search_workspace_text(&root, "任务调度", false, false, false).unwrap();
        assert_eq!(zh.matches.len(), 1);
        let utf16_zh: Vec<u16> = zh.matches[0].line_text.encode_utf16().collect();
        let sliced_zh =
            String::from_utf16(&utf16_zh[zh.matches[0].match_start..zh.matches[0].match_end])
                .unwrap();
        assert_eq!(sliced_zh, "任务调度");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn search_workspace_files_supports_camel_case_queries() {
        let root = temp_workspace("camel-files");
        fs::create_dir_all(root.join("src/ui")).unwrap();
        fs::write(root.join("src/ui/FilePicker.tsx"), "export {}").unwrap();
        fs::write(root.join("src/ui/App.tsx"), "export {}").unwrap();

        let hits = search_workspace_files(&root, "FP", false).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].path, "src/ui/FilePicker.tsx");

        let _ = fs::remove_dir_all(&root);
    }
}
