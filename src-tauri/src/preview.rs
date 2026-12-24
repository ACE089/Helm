use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};
use tauri::http::{header, Response, StatusCode};

pub const PREVIEW_SCHEME: &str = "helm-preview";
pub const MAX_PREVIEW_FILE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_PREVIEW_RANGE_CHUNK_BYTES: u64 = 2 * 1024 * 1024;
const HTML_PREVIEW_CSP: &str = "default-src 'self' helm-preview: data: blob: 'unsafe-inline' 'unsafe-eval'; script-src 'self' helm-preview: data: blob: 'unsafe-inline' 'unsafe-eval'; style-src 'self' helm-preview: data: blob: 'unsafe-inline'; img-src 'self' helm-preview: data: blob:; font-src 'self' helm-preview: data: blob:; media-src 'self' helm-preview: data: blob:; connect-src 'self' helm-preview: data: blob:; frame-src 'self' helm-preview: data: blob:; object-src 'none'; base-uri 'self' helm-preview:; form-action 'self' helm-preview:;";
const SVG_PREVIEW_CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;";

static PREVIEW_TOKEN_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreviewEntry {
    pub scope_root: PathBuf,
    pub entry_file: PathBuf,
    pub entry_only: bool,
}

#[derive(Default)]
pub struct PreviewRegistry {
    entries: HashMap<String, PreviewEntry>,
    by_key: HashMap<(PathBuf, PathBuf, bool), String>,
}

pub fn is_html_extension(ext: Option<&str>) -> bool {
    matches!(ext, Some("html" | "htm"))
}

fn is_blocked_preview_component(component: &std::ffi::OsStr) -> bool {
    let lower = component.to_string_lossy().to_ascii_lowercase();
    matches!(
        lower.as_str(),
        ".git"
            | ".ssh"
            | ".aws"
            | ".gnupg"
            | ".kube"
            | ".claude"
            | ".codex"
            | ".helm"
            | ".claude-guard"
            | ".npmrc"
            | ".netrc"
            | ".env"
            | ".envrc"
    ) || lower.starts_with(".env.")
}

fn has_blocked_preview_component(rel: &Path) -> bool {
    rel.components().any(|comp| match comp {
        Component::Normal(seg) => is_blocked_preview_component(seg),
        _ => false,
    })
}

pub fn is_broad_external_scope(dir: &Path) -> bool {
    if dir.parent().is_none() {
        return true;
    }
    if let Some(home) = dirs::home_dir() {
        if let Ok(canon_home) = fs::canonicalize(home) {
            if dir == canon_home {
                return true;
            }
        }
    }
    false
}

/// Find the narrowest safe scope root for an HTML file inside `workspace_root`.
/// In a multi-repo workspace, narrows `scope_root` to the containing Git repository so sibling repos
/// cannot be read via relative paths from the previewed HTML document.
pub fn workspace_preview_scope_root(workspace_root: &Path, html_file: &Path) -> PathBuf {
    let Ok(canon_ws) = fs::canonicalize(workspace_root) else {
        return workspace_root.to_path_buf();
    };
    let Ok(canon_file) = fs::canonicalize(html_file) else {
        return canon_ws;
    };
    if !canon_file.starts_with(&canon_ws) {
        return canon_ws;
    }
    // Single-repo workspace: keep workspace root so assets like ../dist/app.js work.
    if canon_ws.join(".git").exists() {
        return canon_ws;
    }
    // Multi-repo workspace: walk upward from the HTML file to the containing repo root (if any).
    let mut cur = canon_file.parent();
    while let Some(dir) = cur {
        if dir == canon_ws {
            break;
        }
        if dir.join(".git").exists() {
            return dir.to_path_buf();
        }
        cur = dir.parent();
    }
    canon_file.parent().unwrap_or(&canon_ws).to_path_buf()
}

fn preview_content_type(ext: Option<&str>) -> Option<&'static str> {
    match ext {
        Some("html" | "htm") => Some("text/html; charset=utf-8"),
        Some("css") => Some("text/css; charset=utf-8"),
        Some("js" | "mjs" | "cjs") => Some("text/javascript; charset=utf-8"),
        Some("json" | "map") => Some("application/json; charset=utf-8"),
        Some("xml") => Some("application/xml; charset=utf-8"),
        Some("svg") => Some("image/svg+xml"),
        Some("txt" | "md" | "markdown" | "csv" | "tsv") => Some("text/plain; charset=utf-8"),
        Some("png") => Some("image/png"),
        Some("jpg" | "jpeg") => Some("image/jpeg"),
        Some("gif") => Some("image/gif"),
        Some("webp") => Some("image/webp"),
        Some("bmp") => Some("image/bmp"),
        Some("ico") => Some("image/x-icon"),
        Some("avif") => Some("image/avif"),
        Some("heic") => Some("image/heic"),
        Some("woff2") => Some("font/woff2"),
        Some("woff") => Some("font/woff"),
        Some("ttf") => Some("font/ttf"),
        Some("otf") => Some("font/otf"),
        Some("wasm") => Some("application/wasm"),
        Some("pdf") => Some("application/pdf"),
        Some("mp4") => Some("video/mp4"),
        Some("webm") => Some("video/webm"),
        Some("mov") => Some("video/quicktime"),
        Some("m4v") => Some("video/x-m4v"),
        Some("mp3") => Some("audio/mpeg"),
        Some("wav") => Some("audio/wav"),
        Some("ogg") => Some("audio/ogg"),
        Some("m4a") => Some("audio/mp4"),
        Some("aac") => Some("audio/aac"),
        Some("flac") => Some("audio/flac"),
        _ => None,
    }
}

fn percent_encode_segment(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for byte in segment.as_bytes() {
        let unreserved = byte.is_ascii_alphanumeric()
            || matches!(*byte, b'-' | b'_' | b'.' | b'~');
        if unreserved {
            out.push(*byte as char);
        } else {
            use std::fmt::Write as _;
            let _ = write!(&mut out, "%{byte:02X}");
        }
    }
    out
}

fn percent_encode_rel_path(rel: &Path) -> Result<String, String> {
    let mut encoded_segments = Vec::new();
    for component in rel.components() {
        match component {
            Component::Normal(seg) => {
                encoded_segments.push(percent_encode_segment(&seg.to_string_lossy()));
            }
            Component::CurDir => {}
            _ => return Err("预览路径非法".to_string()),
        }
    }
    if encoded_segments.is_empty() {
        return Err("预览路径为空".to_string());
    }
    Ok(encoded_segments.join("/"))
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn percent_decode(raw: &str) -> Result<String, ()> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(());
            }
            let hi = hex_val(bytes[i + 1]).ok_or(())?;
            let lo = hex_val(bytes[i + 2]).ok_or(())?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| ())
}

fn sanitize_preview_rel_path(raw_rel: &str) -> Result<PathBuf, ()> {
    let decoded = percent_decode(raw_rel)?;
    if decoded.is_empty() || decoded.contains('\0') || decoded.contains('\\') {
        return Err(());
    }
    let trimmed = decoded.trim_start_matches('/');
    if trimmed.is_empty() {
        return Err(());
    }
    let mut clean = PathBuf::new();
    for component in Path::new(trimmed).components() {
        match component {
            Component::Normal(seg) => clean.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return Err(()),
        }
    }
    if clean.as_os_str().is_empty() {
        return Err(());
    }
    Ok(clean)
}

fn generate_preview_token(scope_root: &Path, entry_file: &Path) -> String {
    let seq = PREVIEW_TOKEN_COUNTER.fetch_add(1, Ordering::Relaxed);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let pid = std::process::id();
    let mut hasher = Sha256::new();
    hasher.update(seq.to_le_bytes());
    hasher.update(now.to_le_bytes());
    hasher.update(pid.to_le_bytes());
    hasher.update(scope_root.to_string_lossy().as_bytes());
    hasher.update(b"\0");
    hasher.update(entry_file.to_string_lossy().as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(32);
    for byte in &digest[..16] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

pub fn validate_html_preview(
    scope_root: &Path,
    html_file: &Path,
) -> Result<(PathBuf, PathBuf, String), String> {
    let canon_root = fs::canonicalize(scope_root).map_err(|_| "预览根目录不可访问".to_string())?;
    if !canon_root.is_dir() {
        return Err("预览根目录无效".to_string());
    }
    if crate::project_files::is_sensitive_external_path(html_file) {
        return Err("涉及敏感路径，禁止预览".to_string());
    }
    let canon_file = fs::canonicalize(html_file).map_err(|_| "预览文件不存在或无法访问".to_string())?;
    if crate::project_files::is_sensitive_external_path(&canon_file) {
        return Err("涉及敏感路径，禁止预览".to_string());
    }
    if !canon_file.starts_with(&canon_root) {
        return Err("预览文件超出允许目录范围".to_string());
    }
    let meta = fs::metadata(&canon_file).map_err(|e| format!("无法读取文件信息: {e}"))?;
    if !meta.is_file() {
        return Err("目标路径不是有效文件".to_string());
    }
    let ext = canon_file
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    if !is_html_extension(ext.as_deref()) {
        return Err("不支持的 HTML 预览格式".to_string());
    }
    let mut header_buf = [0u8; 128];
    let mut file = File::open(&canon_file).map_err(|e| format!("无法读取预览文件: {e}"))?;
    let n = file
        .read(&mut header_buf)
        .map_err(|e| format!("无法读取预览文件: {e}"))?;
    if crate::project_files::has_private_key_header(&header_buf[..n]) {
        return Err("涉及敏感路径，禁止预览".to_string());
    }
    let rel = canon_file
        .strip_prefix(&canon_root)
        .map_err(|_| "无法解析预览相对路径".to_string())?;
    let encoded_rel = percent_encode_rel_path(rel)?;
    Ok((canon_root, canon_file, encoded_rel))
}

impl PreviewRegistry {
    pub fn register_validated(
        &mut self,
        scope_root: PathBuf,
        entry_file: PathBuf,
        encoded_rel: &str,
        entry_only: bool,
    ) -> String {
        let key = (scope_root.clone(), entry_file.clone(), entry_only);
        let token = if let Some(existing) = self.by_key.get(&key) {
            existing.clone()
        } else {
            let token = generate_preview_token(&scope_root, &entry_file);
            self.entries.insert(
                token.clone(),
                PreviewEntry {
                    scope_root,
                    entry_file,
                    entry_only,
                },
            );
            self.by_key.insert(key, token.clone());
            token
        };
        format!("{PREVIEW_SCHEME}://localhost/{token}/{encoded_rel}")
    }

    pub fn register_html(&mut self, scope_root: &Path, html_file: &Path) -> Result<String, String> {
        let (canon_root, canon_file, encoded_rel) = validate_html_preview(scope_root, html_file)?;
        Ok(self.register_validated(canon_root, canon_file, &encoded_rel, false))
    }

    pub fn lookup(&self, token: &str) -> Option<PreviewEntry> {
        let clean = token.trim_matches('/');
        if clean.is_empty() || clean.contains('/') || clean.contains("..") {
            return None;
        }
        self.entries.get(clean).cloned()
    }
}

pub fn split_request_path(uri_path: &str) -> Option<(&str, &str)> {
    let trimmed = uri_path.trim_start_matches('/');
    let (token, rel) = trimmed.split_once('/')?;
    if token.is_empty() || rel.is_empty() {
        return None;
    }
    Some((token, rel))
}

fn empty_response(status: StatusCode) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_LENGTH, "0")
        .body(Vec::new())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

pub fn not_found_response() -> Response<Vec<u8>> {
    empty_response(StatusCode::NOT_FOUND)
}

pub fn build_preview_response(
    entry: &PreviewEntry,
    method: &str,
    raw_rel_path: &str,
    range_header: Option<&str>,
) -> Response<Vec<u8>> {
    use std::io::{Seek, SeekFrom};

    let is_head = method.eq_ignore_ascii_case("HEAD");
    if !is_head && !method.eq_ignore_ascii_case("GET") {
        return empty_response(StatusCode::METHOD_NOT_ALLOWED);
    }

    let Ok(clean_rel) = sanitize_preview_rel_path(raw_rel_path) else {
        return empty_response(StatusCode::FORBIDDEN);
    };
    if has_blocked_preview_component(&clean_rel) {
        return empty_response(StatusCode::FORBIDDEN);
    }
    let candidate = entry.scope_root.join(&clean_rel);
    if crate::project_files::is_sensitive_external_path(&candidate) {
        return empty_response(StatusCode::FORBIDDEN);
    }
    let Ok(canon) = fs::canonicalize(&candidate) else {
        return not_found_response();
    };
    if !canon.starts_with(&entry.scope_root)
        || (entry.entry_only && canon != entry.entry_file)
        || crate::project_files::is_sensitive_external_path(&canon)
    {
        return empty_response(StatusCode::FORBIDDEN);
    }
    if let Ok(canon_rel) = canon.strip_prefix(&entry.scope_root) {
        if has_blocked_preview_component(canon_rel) {
            return empty_response(StatusCode::FORBIDDEN);
        }
    }

    let ext = canon
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    let Some(content_type) = preview_content_type(ext.as_deref()) else {
        return empty_response(StatusCode::FORBIDDEN);
    };

    let mut file = match File::open(&canon) {
        Ok(file) => file,
        Err(_) => return not_found_response(),
    };
    let file_size = match file.metadata() {
        Ok(meta) if meta.is_file() => meta.len(),
        _ => return not_found_response(),
    };
    let is_streamable_media =
        content_type.starts_with("video/") || content_type.starts_with("audio/");

    let mut header_buf = [0u8; 128];
    let n = match file.read(&mut header_buf) {
        Ok(n) => n,
        Err(_) => return empty_response(StatusCode::INTERNAL_SERVER_ERROR),
    };
    if crate::project_files::has_private_key_header(&header_buf[..n]) {
        return empty_response(StatusCode::FORBIDDEN);
    }

    if is_streamable_media && file_size > 0 {
        let range = match range_header {
            Some(raw) => match crate::media::parse_byte_range(
                raw,
                file_size,
                MAX_PREVIEW_RANGE_CHUNK_BYTES,
            ) {
                Ok(bounds) => Some(bounds),
                Err(()) => {
                    return Response::builder()
                        .status(StatusCode::RANGE_NOT_SATISFIABLE)
                        .header(header::CONTENT_RANGE, format!("bytes */{file_size}"))
                        .header(header::ACCEPT_RANGES, "bytes")
                        .body(Vec::new())
                        .unwrap_or_else(|_| Response::new(Vec::new()));
                }
            },
            None if !is_head && file_size > MAX_PREVIEW_FILE_BYTES => {
                Some((0, (MAX_PREVIEW_RANGE_CHUNK_BYTES - 1).min(file_size - 1)))
            }
            None => None,
        };
        if let Some((start, end)) = range {
            let len = end - start + 1;
            let body = if is_head {
                Vec::new()
            } else {
                if file.seek(SeekFrom::Start(start)).is_err() {
                    return empty_response(StatusCode::INTERNAL_SERVER_ERROR);
                }
                let mut buf = vec![0u8; len as usize];
                if file.read_exact(&mut buf).is_err() {
                    return empty_response(StatusCode::INTERNAL_SERVER_ERROR);
                }
                buf
            };
            return Response::builder()
                .status(StatusCode::PARTIAL_CONTENT)
                .header(header::CONTENT_TYPE, content_type)
                .header(header::ACCEPT_RANGES, "bytes")
                .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{file_size}"))
                .header(header::CONTENT_LENGTH, len.to_string())
                .header(header::CACHE_CONTROL, "no-store")
                .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
                .body(body)
                .unwrap_or_else(|_| Response::new(Vec::new()));
        }
    }

    if !is_head && file_size > MAX_PREVIEW_FILE_BYTES {
        return empty_response(StatusCode::PAYLOAD_TOO_LARGE);
    }

    let (body, content_length) = if is_head {
        (Vec::new(), file_size)
    } else {
        let mut buf = Vec::with_capacity((file_size.min(MAX_PREVIEW_FILE_BYTES)) as usize);
        buf.extend_from_slice(&header_buf[..n]);
        let remaining_cap = MAX_PREVIEW_FILE_BYTES.saturating_sub(n as u64) + 1;
        if file.take(remaining_cap).read_to_end(&mut buf).is_err() {
            return empty_response(StatusCode::INTERNAL_SERVER_ERROR);
        }
        if buf.len() as u64 > MAX_PREVIEW_FILE_BYTES {
            return empty_response(StatusCode::PAYLOAD_TOO_LARGE);
        }
        let len = buf.len() as u64;
        (buf, len)
    };

    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CONTENT_LENGTH, content_length.to_string())
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");

    if is_streamable_media {
        builder = builder.header(header::ACCEPT_RANGES, "bytes");
    }
    if content_type.starts_with("text/html") {
        builder = builder.header(header::CONTENT_SECURITY_POLICY, HTML_PREVIEW_CSP);
    } else if content_type == "image/svg+xml" {
        builder = builder.header(header::CONTENT_SECURITY_POLICY, SVG_PREVIEW_CSP);
    }

    builder
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "helm-preview-{label}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn registers_html_serves_relative_assets_and_sets_isolated_csp() {
        let root = temp_dir("basic");
        fs::create_dir_all(root.join("docs/assets")).unwrap();
        let html = root.join("docs/预览 (1).html");
        let css = root.join("docs/assets/style.css");
        let svg = root.join("docs/assets/icon.svg");
        fs::write(&html, b"<!doctype html><h1>Hello</h1>").unwrap();
        fs::write(&css, b"body { color: red; }").unwrap();
        fs::write(&svg, b"<svg xmlns='http://www.w3.org/2000/svg'/>").unwrap();

        let mut registry = PreviewRegistry::default();
        let url = registry.register_html(&root, &html).unwrap();
        let url2 = registry.register_html(&root, &html).unwrap();
        assert_eq!(url, url2);
        assert!(url.starts_with("helm-preview://localhost/"));

        let path_part = url.trim_start_matches("helm-preview://localhost");
        let (token, rel) = split_request_path(path_part).unwrap();
        let entry = registry.lookup(token).unwrap();

        let html_resp = build_preview_response(&entry, "GET", rel, None);
        assert_eq!(html_resp.status(), StatusCode::OK);
        assert_eq!(
            html_resp.headers().get(header::CONTENT_TYPE).unwrap(),
            "text/html; charset=utf-8"
        );
        let csp = html_resp
            .headers()
            .get(header::CONTENT_SECURITY_POLICY)
            .unwrap()
            .to_str()
            .unwrap();
        assert!(csp.contains("helm-preview:"));
        assert!(csp.contains("object-src 'none'"));
        assert!(!csp.contains("ipc:"));
        assert!(!csp.contains("http:"));
        assert!(!csp.contains("https:"));
        assert!(html_resp
            .headers()
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .is_none());
        assert_eq!(html_resp.body(), b"<!doctype html><h1>Hello</h1>");

        let css_resp = build_preview_response(&entry, "GET", "docs/assets/style.css", None);
        assert_eq!(css_resp.status(), StatusCode::OK);
        assert_eq!(
            css_resp.headers().get(header::CONTENT_TYPE).unwrap(),
            "text/css; charset=utf-8"
        );
        assert_eq!(css_resp.body(), b"body { color: red; }");

        let svg_resp = build_preview_response(&entry, "GET", "docs/assets/icon.svg", None);
        assert_eq!(svg_resp.status(), StatusCode::OK);
        assert_eq!(
            svg_resp.headers().get(header::CONTENT_SECURITY_POLICY).unwrap(),
            SVG_PREVIEW_CSP
        );

        let head_resp = build_preview_response(&entry, "HEAD", "docs/assets/style.css", None);
        assert_eq!(head_resp.status(), StatusCode::OK);
        assert!(head_resp.body().is_empty());

        let mp4 = root.join("docs/assets/clip.mp4");
        fs::write(&mp4, b"0123456789abcdef").unwrap();
        let range_resp =
            build_preview_response(&entry, "GET", "docs/assets/clip.mp4", Some("bytes=2-5"));
        assert_eq!(range_resp.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(range_resp.body(), b"2345");
        assert_eq!(
            range_resp.headers().get(header::CONTENT_RANGE).unwrap(),
            "bytes 2-5/16"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn blocks_traversal_symlinks_sensitive_files_and_private_keys() {
        let root = temp_dir("sec-root");
        let outside = temp_dir("sec-outside");
        let html = root.join("index.html");
        fs::write(&html, b"<html></html>").unwrap();
        let env_file = root.join(".env");
        fs::write(&env_file, b"SECRET=1").unwrap();
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join(".git/config"), b"[core]\n").unwrap();
        fs::write(root.join("secret.rs"), b"fn main() {}").unwrap();
        let key_file = root.join("disguised.js");
        fs::write(&key_file, b"-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n").unwrap();
        let secret_out = outside.join("outside.txt");
        fs::write(&secret_out, b"outside").unwrap();

        let mut registry = PreviewRegistry::default();
        let url = registry.register_html(&root, &html).unwrap();
        let (token, _) = split_request_path(url.trim_start_matches("helm-preview://localhost")).unwrap();
        let entry = registry.lookup(token).unwrap();

        assert_eq!(
            build_preview_response(&entry, "GET", "../sec-outside/outside.txt", None).status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            build_preview_response(&entry, "GET", "%2e%2e/outside.txt", None).status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            build_preview_response(&entry, "GET", ".env", None).status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            build_preview_response(&entry, "GET", ".git/config", None).status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            build_preview_response(&entry, "GET", "secret.rs", None).status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            build_preview_response(&entry, "GET", "disguised.js", None).status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            build_preview_response(&entry, "POST", "index.html", None).status(),
            StatusCode::METHOD_NOT_ALLOWED
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let escape_link = root.join("escape.txt");
            symlink(&secret_out, &escape_link).unwrap();
            assert_eq!(
                build_preview_response(&entry, "GET", "escape.txt", None).status(),
                StatusCode::FORBIDDEN
            );
        }

        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }
}
