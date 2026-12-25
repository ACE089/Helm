use std::fs::{self, File};
use std::io::Read;
use std::process::{Command, Stdio};
use std::path::{Component, Path, PathBuf};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Mutex,
};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Serialize;

const MAX_RESULTS: usize = 50;
const MAX_SEARCH_RESULTS: usize = 200;
const MAX_SYMBOL_MATCHES: usize = 150;
const MAX_SYMBOL_RAW_COLLECT: usize = 400;
const MAX_SCANNED_ENTRIES: usize = 20_000;
const MAX_IMAGE_BYTES: u64 = 5 * 1024 * 1024;
pub(crate) const MAX_TEXT_BYTES: usize = 512 * 1024;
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
pub struct WorkspaceSymbolMatch {
    pub path: String,
    pub name: String,
    pub line: usize,
    pub line_text: String,
    pub match_start: usize,
    pub match_end: usize,
    pub is_declaration: bool,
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
    let needle = query.trim().to_lowercase();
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
        let rel_lower = rel_str.to_lowercase();
        if !needle.is_empty() && !rel_lower.contains(&needle) {
            continue;
        }

        let name = dir_entry.file_name().to_string_lossy().into_owned();
        let name_lower = name.to_lowercase();
        let is_hidden = rel_str.split('/').any(|seg| seg.starts_with('.'));
        let match_tier = if needle.is_empty() || name_lower == needle {
            0
        } else if name_lower.starts_with(&needle) {
            1
        } else if name_lower.contains(&needle) {
            2
        } else {
            3
        };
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

pub(crate) fn is_java_identifier(segment: &str) -> bool {
    let mut chars = segment.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_' || c == '$')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
}

fn validate_jdk_source(source: &str) -> Result<(), ProjectFileError> {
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

fn find_jdk_source_zip(home: &Path) -> Option<PathBuf> {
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

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

fn contains_whole_word(haystack: &[u8], word: &[u8]) -> bool {
    if word.is_empty() || haystack.len() < word.len() {
        return false;
    }
    let mut from = 0;
    while from + word.len() <= haystack.len() {
        let Some(pos) = haystack[from..]
            .windows(word.len())
            .position(|w| w == word)
        else {
            break;
        };
        let idx = from + pos;
        let end = idx + word.len();
        let left_ok = idx == 0 || !is_ident_byte(haystack[idx - 1]);
        let right_ok = end == haystack.len() || !is_ident_byte(haystack[end]);
        if left_ok && right_ok {
            return true;
        }
        from = idx + 1;
    }
    false
}

/// Mask comments (`//`, `/* */`) and string/char/text-block literals with ASCII spaces
/// while preserving newlines and exact byte length.
fn mask_java_like_source(src: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(src.len());
    let mut i = 0;
    while i < src.len() {
        let b = src[i];
        let next = src.get(i + 1).copied();
        if b == b'/' && next == Some(b'/') {
            while i < src.len() && src[i] != b'\n' && src[i] != b'\r' {
                out.push(b' ');
                i += 1;
            }
        } else if b == b'/' && next == Some(b'*') {
            out.extend_from_slice(b"  ");
            i += 2;
            while i < src.len() && !(src[i] == b'*' && src.get(i + 1) == Some(&b'/')) {
                out.push(if src[i] == b'\n' || src[i] == b'\r' {
                    src[i]
                } else {
                    b' '
                });
                i += 1;
            }
            if i + 1 < src.len() {
                out.extend_from_slice(b"  ");
                i += 2;
            }
        } else if b == b'"' && next == Some(b'"') && src.get(i + 2) == Some(&b'"') {
            out.extend_from_slice(b"   ");
            i += 3;
            while i < src.len()
                && !(src[i] == b'"'
                    && src.get(i + 1) == Some(&b'"')
                    && src.get(i + 2) == Some(&b'"'))
            {
                if src[i] == b'\\' && i + 1 < src.len() {
                    out.push(b' ');
                    out.push(if src[i + 1] == b'\n' || src[i + 1] == b'\r' {
                        src[i + 1]
                    } else {
                        b' '
                    });
                    i += 2;
                } else {
                    out.push(if src[i] == b'\n' || src[i] == b'\r' {
                        src[i]
                    } else {
                        b' '
                    });
                    i += 1;
                }
            }
            if i + 2 < src.len() {
                out.extend_from_slice(b"   ");
                i += 3;
            }
        } else if b == b'"' || b == b'\'' {
            let quote = b;
            out.push(b' ');
            i += 1;
            while i < src.len() && src[i] != quote && src[i] != b'\n' && src[i] != b'\r' {
                if src[i] == b'\\' && i + 1 < src.len() {
                    out.push(b' ');
                    out.push(if src[i + 1] == b'\n' || src[i + 1] == b'\r' {
                        src[i + 1]
                    } else {
                        b' '
                    });
                    i += 2;
                } else {
                    out.push(b' ');
                    i += 1;
                }
            }
            if i < src.len() && src[i] == quote {
                out.push(b' ');
                i += 1;
            }
        } else {
            out.push(b);
            i += 1;
        }
    }
    out
}

fn skip_ws_fwd(bytes: &[u8], mut pos: usize) -> usize {
    while pos < bytes.len() && bytes[pos].is_ascii_whitespace() {
        pos += 1;
    }
    pos
}

fn prev_non_ws(bytes: &[u8], pos: usize) -> Option<usize> {
    let mut i = pos;
    while i > 0 {
        i -= 1;
        if !bytes[i].is_ascii_whitespace() {
            return Some(i);
        }
    }
    None
}

fn word_ending_at(bytes: &[u8], end_inclusive: usize) -> &[u8] {
    let mut start = end_inclusive;
    while start > 0 && is_ident_byte(bytes[start - 1]) {
        start -= 1;
    }
    &bytes[start..=end_inclusive]
}

fn word_starting_at(bytes: &[u8], start: usize) -> &[u8] {
    let mut end = start;
    while end < bytes.len() && is_ident_byte(bytes[end]) {
        end += 1;
    }
    &bytes[start..end]
}

fn find_matching_paren(bytes: &[u8], open_pos: usize, limit: usize) -> Option<usize> {
    if bytes.get(open_pos) != Some(&b'(') {
        return None;
    }
    let max_end = (open_pos + limit).min(bytes.len());
    let mut depth = 0usize;
    let mut i = open_pos;
    while i < max_end {
        match bytes[i] {
            b'(' => depth += 1,
            b')' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return Some(i);
                }
            }
            _ => {}
        }
        i += 1;
    }
    None
}

fn is_java_method_declaration_at(
    masked: &[u8],
    idx: usize,
    end_idx: usize,
    symbol: &[u8],
) -> bool {
    let next_pos = skip_ws_fwd(masked, end_idx);
    if masked.get(next_pos) != Some(&b'(') {
        return false;
    }
    let Some(prev) = prev_non_ws(masked, idx) else {
        return false;
    };
    let prev_byte = masked[prev];
    if prev_byte == b'.' || (prev_byte == b':' && prev > 0 && masked[prev - 1] == b':') {
        return false;
    }

    let Some(close_paren) = find_matching_paren(masked, next_pos, 2048) else {
        return false;
    };
    let after_paren = skip_ws_fwd(masked, close_paren + 1);
    let after_byte = masked.get(after_paren).copied();
    let valid_tail = match after_byte {
        Some(b'{' | b';' | b':' | b'=') => true,
        Some(b) if is_ident_byte(b) => {
            let kw = word_starting_at(masked, after_paren);
            kw == b"throws" || kw == b"default"
        }
        _ => false,
    };
    if !valid_tail {
        return false;
    }

    if prev_byte == b'>' || prev_byte == b']' {
        return true;
    }
    if is_ident_byte(prev_byte) {
        let prev_word = word_ending_at(masked, prev);
        return !matches!(
            prev_word,
            b"return"
                | b"new"
                | b"else"
                | b"case"
                | b"throw"
                | b"yield"
                | b"assert"
                | b"instanceof"
                | b"extends"
                | b"implements"
                | b"throws"
                | b"if"
                | b"for"
                | b"while"
                | b"switch"
                | b"catch"
                | b"synchronized"
        );
    }
    // Package-private constructor inside class/enum body (e.g. `SearchDimension(...) {`)
    if matches!(prev_byte, b'{' | b';' | b'}')
        && symbol.first().is_some_and(u8::is_ascii_uppercase)
    {
        return matches!(after_byte, Some(b'{'))
            || (after_byte.is_some_and(is_ident_byte)
                && word_starting_at(masked, after_paren) == b"throws");
    }
    false
}

fn is_test_source_path(rel_path: &str) -> bool {
    let parts: Vec<&str> = rel_path.split('/').collect();
    if parts.len() > 1
        && parts[..parts.len() - 1].iter().any(|seg| {
            matches!(
                seg.to_ascii_lowercase().as_str(),
                "test" | "tests" | "__tests__" | "spec" | "specs" | "androidtest" | "testfixtures"
            )
        })
    {
        return true;
    }
    let name = parts.last().copied().unwrap_or("");
    name.ends_with("Test.java")
        || name.ends_with("Tests.java")
        || name.ends_with("IT.java")
        || name.ends_with("Test.kt")
        || name.ends_with("Tests.kt")
        || name.ends_with("Spec.kt")
}

fn common_dir_prefix_len(a: &str, b: &str) -> usize {
    let dir_a = a.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
    let dir_b = b.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
    dir_a
        .split('/')
        .zip(dir_b.split('/'))
        .take_while(|(x, y)| !x.is_empty() && x == y)
        .count()
}

fn build_line_preview(raw_line: &str, rel_byte_start: usize, sym_len: usize) -> (String, usize, usize) {
    let trimmed_start = raw_line.len() - raw_line.trim_start().len();
    let trimmed = raw_line.trim();
    let start_in_trimmed = rel_byte_start.saturating_sub(trimmed_start).min(trimmed.len());
    let end_in_trimmed = (start_in_trimmed + sym_len).min(trimmed.len());

    const MAX_PREVIEW_CHARS: usize = 200;
    if trimmed.chars().count() <= MAX_PREVIEW_CHARS {
        let match_start = trimmed[..start_in_trimmed].encode_utf16().count();
        let match_end = match_start + trimmed[start_in_trimmed..end_in_trimmed].encode_utf16().count();
        return (trimmed.to_string(), match_start, match_end);
    }

    // Center window around the match on char boundaries.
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
    let match_end = match_start + trimmed[start_in_trimmed..end_in_trimmed].encode_utf16().count();
    (snippet, match_start, match_end)
}

pub fn search_workspace_symbol(
    cwd: &Path,
    symbol: &str,
    mode: &str,
    exts: &[String],
    source_path: Option<&str>,
    source_line: Option<usize>,
    owner_type: Option<&str>,
) -> Result<Vec<WorkspaceSymbolMatch>, ProjectFileError> {
    let canon_cwd = canonicalize_cwd(cwd)?;
    let symbol = symbol.trim();
    if symbol.is_empty() || symbol.len() > 128 || !is_java_identifier(symbol) {
        return Err(ProjectFileError::bad_request(format!("非法符号名称: {symbol}")));
    }
    let search_declarations = match mode {
        "usages" => false,
        "declarations" => true,
        _ => {
            return Err(ProjectFileError::bad_request(format!(
                "不支持的符号搜索模式: {mode}"
            )))
        }
    };

    let allowed_exts: Vec<String> = if exts.is_empty() {
        vec!["java".to_string(), "kt".to_string()]
    } else {
        exts.iter()
            .map(|e| e.trim().trim_start_matches('.').to_ascii_lowercase())
            .filter(|e| !e.is_empty() && e.chars().all(|c| c.is_ascii_alphanumeric()))
            .collect()
    };
    let norm_source_path = source_path
        .map(|p| p.trim().replace('\\', "/").trim_start_matches("./").trim_start_matches('/').to_string())
        .filter(|p| !p.is_empty());
    let owner_bytes = owner_type
        .map(str::trim)
        .filter(|s| !s.is_empty() && is_java_identifier(s))
        .map(|s| s.as_bytes().to_vec());

    struct RankedMatch {
        tier: u8,
        is_test: bool,
        prefix_overlap: usize,
        item: WorkspaceSymbolMatch,
    }

    let collected: Mutex<Vec<RankedMatch>> = Mutex::new(Vec::new());
    let total_found = AtomicUsize::new(0);
    let sym_bytes = symbol.as_bytes();

    let walker = ignore::WalkBuilder::new(&canon_cwd)
        .standard_filters(true)
        .hidden(false)
        .filter_entry(|entry| {
            entry.depth() == 0
                || !matches!(
                    entry.file_name().to_str(),
                    Some(".git" | "node_modules" | "target" | ".idea" | "dist")
                )
        })
        .build_parallel();

    walker.run(|| {
        let canon_cwd = &canon_cwd;
        let allowed_exts = &allowed_exts;
        let norm_source_path = norm_source_path.as_deref();
        let owner_bytes = owner_bytes.as_deref();
        let collected = &collected;
        let total_found = &total_found;

        Box::new(move |entry| {
            if total_found.load(Ordering::Relaxed) >= MAX_SYMBOL_RAW_COLLECT {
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
            let path = dir_entry.path();
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .map(str::to_ascii_lowercase);
            let Some(ext) = ext else {
                return ignore::WalkState::Continue;
            };
            if !allowed_exts.iter().any(|allowed| allowed == &ext) {
                return ignore::WalkState::Continue;
            }
            let Ok(meta) = fs::metadata(path) else {
                return ignore::WalkState::Continue;
            };
            if meta.len() == 0 || meta.len() > MAX_TEXT_BYTES as u64 {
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
            if !content.contains(symbol) {
                return ignore::WalkState::Continue;
            }

            let Ok(rel) = path.strip_prefix(canon_cwd) else {
                return ignore::WalkState::Continue;
            };
            let rel_str = to_posix_rel(rel);
            let file_name = dir_entry.file_name().to_string_lossy().into_owned();
            let masked = mask_java_like_source(bytes.as_slice());

            let is_same_file = norm_source_path == Some(rel_str.as_str());
            let mentions_owner = owner_bytes.is_none()
                || is_same_file
                || owner_bytes.is_some_and(|owner| contains_whole_word(&masked, owner));

            // Precompute line start byte offsets for O(log L) line lookup.
            let mut line_starts = vec![0usize];
            for (idx, &b) in bytes.iter().enumerate() {
                if b == b'\n' {
                    line_starts.push(idx + 1);
                }
            }

            let mut local_matches = Vec::new();
            let mut search_from = 0usize;
            while search_from + sym_bytes.len() <= masked.len() {
                let Some(rel_pos) = masked[search_from..]
                    .windows(sym_bytes.len())
                    .position(|w| w == sym_bytes)
                else {
                    break;
                };
                let idx = search_from + rel_pos;
                let end_idx = idx + sym_bytes.len();
                search_from = end_idx;

                let left_ok = idx == 0 || !is_ident_byte(masked[idx - 1]);
                let right_ok = end_idx == masked.len() || !is_ident_byte(masked[end_idx]);
                if !left_ok || !right_ok {
                    continue;
                }

                let line_idx = match line_starts.binary_search(&idx) {
                    Ok(i) => i,
                    Err(i) => i.saturating_sub(1),
                };
                let line_num = line_idx + 1;
                let line_start = line_starts[line_idx];
                let line_end_raw = line_starts
                    .get(line_idx + 1)
                    .map(|&s| s.saturating_sub(1))
                    .unwrap_or(bytes.len());
                let line_end = if line_end_raw > line_start && bytes[line_end_raw - 1] == b'\r' {
                    line_end_raw - 1
                } else {
                    line_end_raw
                };

                // Skip `import` / `package` lines.
                let line_prefix = masked[line_start..line_end]
                    .iter()
                    .position(|b| !b.is_ascii_whitespace())
                    .map(|off| word_starting_at(&masked, line_start + off))
                    .unwrap_or(b"");
                if line_prefix == b"import" || line_prefix == b"package" {
                    continue;
                }

                let is_decl = is_java_method_declaration_at(&masked, idx, end_idx, sym_bytes);
                if search_declarations {
                    if !is_decl {
                        continue;
                    }
                } else {
                    if is_decl {
                        continue;
                    }
                    if is_same_file && source_line == Some(line_num) {
                        continue;
                    }
                    let next_pos = skip_ws_fwd(&masked, end_idx);
                    let has_paren = masked.get(next_pos) == Some(&b'(');
                    let prev_pos = prev_non_ws(&masked, idx);
                    let is_method_ref = prev_pos
                        .is_some_and(|p| p > 0 && masked[p] == b':' && masked[p - 1] == b':');
                    if !has_paren && !is_method_ref {
                        continue;
                    }
                }

                // Demote explicit static calls on an unrelated PascalCase type (e.g. `OtherUtil.foo(`).
                let mut tier = if mentions_owner { 0u8 } else { 1u8 };
                if !search_declarations {
                    if let (Some(owner), Some(p)) = (owner_bytes, prev_non_ws(&masked, idx)) {
                        let qual_end = if masked[p] == b'.' {
                            prev_non_ws(&masked, p)
                        } else if masked[p] == b':' && p > 0 && masked[p - 1] == b':' {
                            prev_non_ws(&masked, p - 1)
                        } else {
                            None
                        };
                        if let Some(qe) = qual_end {
                            if is_ident_byte(masked[qe]) {
                                let qual = word_ending_at(&masked, qe);
                                let looks_like_type = qual.first().is_some_and(u8::is_ascii_uppercase)
                                    && qual.iter().any(u8::is_ascii_lowercase);
                                if looks_like_type && qual != owner {
                                    tier = 2;
                                }
                            }
                        }
                    }
                }

                let raw_line = &content[line_start..line_end];
                let (line_text, match_start, match_end) =
                    build_line_preview(raw_line, idx - line_start, sym_bytes.len());
                let is_test = is_test_source_path(&rel_str);
                let prefix_overlap = norm_source_path
                    .map(|src| common_dir_prefix_len(&rel_str, src))
                    .unwrap_or(0);

                local_matches.push(RankedMatch {
                    tier,
                    is_test,
                    prefix_overlap,
                    item: WorkspaceSymbolMatch {
                        path: rel_str.clone(),
                        name: file_name.clone(),
                        line: line_num,
                        line_text,
                        match_start,
                        match_end,
                        is_declaration: is_decl,
                    },
                });
            }

            if !local_matches.is_empty() {
                total_found.fetch_add(local_matches.len(), Ordering::Relaxed);
                if let Ok(mut guard) = collected.lock() {
                    guard.extend(local_matches);
                }
            }
            ignore::WalkState::Continue
        })
    });

    let mut ranked = collected
        .into_inner()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    ranked.sort_by(|a, b| {
        a.tier
            .cmp(&b.tier)
            .then_with(|| a.is_test.cmp(&b.is_test))
            .then_with(|| b.prefix_overlap.cmp(&a.prefix_overlap))
            .then_with(|| a.item.path.cmp(&b.item.path))
            .then_with(|| a.item.line.cmp(&b.item.line))
            .then_with(|| a.item.match_start.cmp(&b.item.match_start))
    });
    ranked.truncate(MAX_SYMBOL_MATCHES);
    Ok(ranked.into_iter().map(|r| r.item).collect())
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

    let mut buf = Vec::with_capacity(size.min(MAX_TEXT_BYTES as u64) as usize);
    file.take(MAX_TEXT_BYTES as u64)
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

    let exceeds_limit = size > MAX_TEXT_BYTES as u64;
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

        // Truncate multi-byte UTF-8 safely at <= 512 KB boundary without falsely marking binary.
        let large_utf8 = "中".repeat(200_000); // 600,000 bytes
        fs::write(root.join("large.md"), large_utf8.as_bytes()).unwrap();
        let large_file = read_workspace_file(&root, "large.md").unwrap();
        assert!(!large_file.is_binary);
        assert!(large_file.truncated);
        assert_eq!(large_file.language.as_deref(), Some("markdown"));
        assert_eq!(large_file.size, 600_000);
        let content = large_file.content.unwrap();
        assert!(content.len() <= MAX_TEXT_BYTES);
        assert!(content.chars().all(|c| c == '中'));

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
}
