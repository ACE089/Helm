use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::http::{header, Response, StatusCode};

pub const MEDIA_SCHEME: &str = "helm-media";
const EXTERNAL_FILE_PREFIX: &str = "external:";
const MAX_OPEN_RANGE_CHUNK_BYTES: u64 = 2 * 1024 * 1024;
const MAX_FULL_BODY_BYTES: u64 = 16 * 1024 * 1024;
pub const MAX_FULL_IMAGE_BODY_BYTES: u64 = 128 * 1024 * 1024;
const MAX_CLIPBOARD_IMAGE_BYTES: usize = 20 * 1024 * 1024;

static TOKEN_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredMedia {
    pub url: String,
    pub media_type: String,
    pub size: u64,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaEntry {
    pub path: PathBuf,
    pub media_type: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedMedia {
    pub canon: PathBuf,
    pub media_type: &'static str,
    pub size: u64,
    pub name: String,
    pub is_image: bool,
}

#[derive(Default)]
pub struct MediaRegistry {
    entries: HashMap<String, MediaEntry>,
    by_path: HashMap<PathBuf, String>,
}

pub fn video_media_type(ext: Option<&str>) -> Option<&'static str> {
    match ext {
        Some("mp4") => Some("video/mp4"),
        Some("mov") => Some("video/quicktime"),
        Some("webm") => Some("video/webm"),
        Some("mkv") => Some("video/x-matroska"),
        Some("avi") => Some("video/x-msvideo"),
        Some("m4v") => Some("video/x-m4v"),
        _ => None,
    }
}

pub fn image_media_type(ext: Option<&str>) -> Option<&'static str> {
    match ext {
        Some("png") => Some("image/png"),
        Some("jpg") | Some("jpeg") => Some("image/jpeg"),
        Some("gif") => Some("image/gif"),
        Some("webp") => Some("image/webp"),
        Some("bmp") => Some("image/bmp"),
        Some("ico") => Some("image/x-icon"),
        Some("avif") => Some("image/avif"),
        Some("heic") => Some("image/heic"),
        _ => None,
    }
}

pub fn audio_media_type(ext: Option<&str>) -> Option<&'static str> {
    match ext {
        Some("mp3") => Some("audio/mpeg"),
        Some("wav") => Some("audio/wav"),
        Some("m4a") => Some("audio/mp4"),
        Some("aac") => Some("audio/aac"),
        Some("ogg") => Some("audio/ogg"),
        Some("flac") => Some("audio/flac"),
        Some("opus") => Some("audio/opus"),
        Some("weba") => Some("audio/webm"),
        Some("aiff") | Some("aif") => Some("audio/aiff"),
        _ => None,
    }
}

pub fn pdf_media_type(ext: Option<&str>) -> Option<&'static str> {
    match ext {
        Some("pdf") => Some("application/pdf"),
        _ => None,
    }
}

pub fn svg_media_type(ext: Option<&str>) -> Option<&'static str> {
    match ext {
        Some("svg") => Some("image/svg+xml"),
        _ => None,
    }
}

fn image_ext_for_mime(mime: &str) -> Option<&'static str> {
    match mime.trim().to_ascii_lowercase().as_str() {
        "image/png" => Some("png"),
        "image/jpeg" | "image/jpg" => Some("jpg"),
        "image/gif" => Some("gif"),
        "image/webp" => Some("webp"),
        "image/bmp" => Some("bmp"),
        "image/x-icon" | "image/vnd.microsoft.icon" => Some("ico"),
        "image/avif" => Some("avif"),
        "image/heic" => Some("heic"),
        _ => None,
    }
}

fn expand_media_path(path: &Path) -> Result<PathBuf, String> {
    let raw = path.to_string_lossy();
    if raw.is_empty() || raw.contains('\0') {
        return Err("媒体路径不能为空".to_string());
    }
    let stripped = raw.strip_prefix(EXTERNAL_FILE_PREFIX).unwrap_or(&raw);
    if stripped.is_empty() {
        return Err("媒体路径不能为空".to_string());
    }
    let normalized = stripped.replace('\\', "/");
    let expanded = if let Some(rest) = normalized.strip_prefix("~/") {
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .ok_or_else(|| "无法解析用户主目录".to_string())?;
        home.join(rest)
    } else {
        PathBuf::from(&normalized)
    };
    if !expanded.is_absolute() {
        return Err(format!("媒体路径必须是绝对路径: {stripped}"));
    }
    if expanded
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(format!("媒体路径不允许包含上级目录跳转: {stripped}"));
    }
    Ok(expanded)
}

pub fn validate_media_path(path: &Path) -> Result<ValidatedMedia, String> {
    let expanded = expand_media_path(path)?;
    if crate::project_files::is_sensitive_external_path(&expanded) {
        return Err("涉及敏感路径，禁止预览".to_string());
    }
    let canon = fs::canonicalize(&expanded).map_err(|_| "媒体文件不存在或无法访问".to_string())?;
    if crate::project_files::is_sensitive_external_path(&canon) {
        return Err("涉及敏感路径，禁止预览".to_string());
    }
    let meta = fs::metadata(&canon).map_err(|e| format!("无法读取媒体信息: {e}"))?;
    if !meta.is_file() {
        return Err("目标路径不是有效文件".to_string());
    }
    let ext = canon
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_lowercase);
    let (media_type, is_image) = if let Some(mime) = image_media_type(ext.as_deref()) {
        (mime, true)
    } else if let Some(mime) = video_media_type(ext.as_deref())
        .or_else(|| audio_media_type(ext.as_deref()))
        .or_else(|| pdf_media_type(ext.as_deref()))
        .or_else(|| svg_media_type(ext.as_deref()))
    {
        (mime, false)
    } else {
        return Err("不支持的媒体格式".to_string());
    };
    let mut header_buf = [0u8; 128];
    let mut file = File::open(&canon).map_err(|e| format!("无法读取媒体文件: {e}"))?;
    let n = file
        .read(&mut header_buf)
        .map_err(|e| format!("无法读取媒体文件: {e}"))?;
    if crate::project_files::has_private_key_header(&header_buf[..n]) {
        return Err("涉及敏感路径，禁止预览".to_string());
    }
    let name = canon
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok(ValidatedMedia {
        canon,
        media_type,
        size: meta.len(),
        name,
        is_image,
    })
}

fn generate_token(path: &Path) -> String {
    let seq = TOKEN_COUNTER.fetch_add(1, Ordering::Relaxed);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let pid = std::process::id();
    let mut hasher = Sha256::new();
    hasher.update(seq.to_le_bytes());
    hasher.update(now.to_le_bytes());
    hasher.update(pid.to_le_bytes());
    hasher.update(path.to_string_lossy().as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(32);
    for byte in &digest[..16] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

fn media_url_for_token(token: &str) -> String {
    format!("{MEDIA_SCHEME}://localhost/{token}")
}

impl MediaRegistry {
    pub fn register_validated(&mut self, validated: ValidatedMedia) -> RegisteredMedia {
        let token = if let Some(existing) = self.by_path.get(&validated.canon) {
            existing.clone()
        } else {
            let token = generate_token(&validated.canon);
            self.entries.insert(
                token.clone(),
                MediaEntry {
                    path: validated.canon.clone(),
                    media_type: validated.media_type,
                },
            );
            self.by_path.insert(validated.canon, token.clone());
            token
        };
        RegisteredMedia {
            url: media_url_for_token(&token),
            media_type: validated.media_type.to_string(),
            size: validated.size,
            name: validated.name,
        }
    }

    pub fn register(&mut self, path: &Path) -> Result<RegisteredMedia, String> {
        let validated = validate_media_path(path)?;
        Ok(self.register_validated(validated))
    }

    pub fn lookup(&self, token: &str) -> Option<MediaEntry> {
        let clean = token.trim_matches('/');
        if clean.is_empty() || clean.contains('/') || clean.contains("..") {
            return None;
        }
        self.entries.get(clean).cloned()
    }
}

pub fn open_media_file(path: &Path) -> Result<(), String> {
    let validated = validate_media_path(path)?;
    #[cfg(target_os = "macos")]
    {
        Command::new("/usr/bin/open")
            .arg("--")
            .arg(&validated.canon)
            .spawn()
            .map_err(|e| format!("无法用系统应用打开文件: {e}"))?;
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = validated;
        Err("当前系统暂不支持外部打开文件".to_string())
    }
}

struct TempFileGuard(PathBuf);

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn prepare_clipboard_image_source(
    path: Option<&Path>,
    data_base64: Option<&str>,
    media_type: Option<&str>,
) -> Result<(PathBuf, bool, Option<TempFileGuard>), String> {
    if let Some(raw_path) = path.filter(|p| !p.as_os_str().is_empty()) {
        let validated = validate_media_path(raw_path)?;
        if !validated.is_image {
            return Err("仅支持复制图片文件".to_string());
        }
        return Ok((validated.canon, validated.media_type == "image/png", None));
    }

    let raw_data = data_base64
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "缺少可复制的图片数据".to_string())?;
    let mime = media_type.unwrap_or("image/png");
    let ext = image_ext_for_mime(mime).ok_or_else(|| "不支持的图片格式".to_string())?;
    // Reject obviously oversized base64 payloads before decoding into RAM.
    if raw_data.len() > (MAX_CLIPBOARD_IMAGE_BYTES / 3 + 1) * 4 + 16 {
        return Err("图片超过剪贴板大小上限".to_string());
    }
    let bytes = STANDARD
        .decode(raw_data)
        .map_err(|_| "图片数据无效".to_string())?;
    if bytes.is_empty() {
        return Err("图片数据为空".to_string());
    }
    if bytes.len() > MAX_CLIPBOARD_IMAGE_BYTES {
        return Err("图片超过剪贴板大小上限".to_string());
    }
    if crate::project_files::has_private_key_header(&bytes) {
        return Err("涉及敏感路径，禁止复制".to_string());
    }

    let seq = TOKEN_COUNTER.fetch_add(1, Ordering::Relaxed);
    let temp_path = std::env::temp_dir().join(format!(
        "helm-copy-image-{}-{seq}.{ext}",
        std::process::id()
    ));
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&temp_path)
            .map_err(|e| format!("无法创建临时图片文件: {e}"))?;
        file.write_all(&bytes)
            .map_err(|e| format!("无法写入临时图片文件: {e}"))?;
    }
    #[cfg(not(unix))]
    {
        fs::write(&temp_path, &bytes).map_err(|e| format!("无法写入临时图片文件: {e}"))?;
    }
    let guard = TempFileGuard(temp_path.clone());
    Ok((temp_path, ext == "png", Some(guard)))
}

pub fn copy_image_to_clipboard(
    path: Option<&Path>,
    data_base64: Option<&str>,
    media_type: Option<&str>,
) -> Result<(), String> {
    let (target_path, is_png, _guard) =
        prepare_clipboard_image_source(path, data_base64, media_type)?;

    #[cfg(target_os = "macos")]
    {
        // Pass path via argv to avoid shell/script injection on filenames with quotes or newlines.
        let script = r#"
ObjC.import("AppKit");
function run(argv) {
  var filePath = argv[0];
  var isPng = argv[1] === "1";
  var data = $.NSData.dataWithContentsOfFile(filePath);
  if (!data || data.isNil()) { throw new Error("Failed to read image file"); }
  var image = $.NSImage.alloc.initWithData(data);
  if (!image || image.isNil()) { throw new Error("Failed to decode image"); }
  var pb = $.NSPasteboard.generalPasteboard;
  pb.clearContents;
  if (isPng) {
    var wrotePng = pb.setDataForType(data, $.NSPasteboardTypePNG);
    var tiff = image.TIFFRepresentation;
    if (tiff && !tiff.isNil()) { pb.setDataForType(tiff, $.NSPasteboardTypeTIFF); }
    if (wrotePng) { return "ok"; }
  } else {
    var tiffData = image.TIFFRepresentation;
    if (tiffData && !tiffData.isNil()) {
      var rep = $.NSBitmapImageRep.imageRepWithData(tiffData);
      if (rep && !rep.isNil()) {
        var pngData = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $());
        if (pngData && !pngData.isNil()) {
          var okPng = pb.setDataForType(pngData, $.NSPasteboardTypePNG);
          pb.setDataForType(tiffData, $.NSPasteboardTypeTIFF);
          if (okPng) { return "ok"; }
        }
      }
    }
  }
  var ok = pb.writeObjects($.NSArray.arrayWithObject(image));
  if (!ok) { throw new Error("Failed to write pasteboard"); }
  return "ok";
}
"#;
        let output = Command::new("/usr/bin/osascript")
            .args(["-l", "JavaScript", "-e", script, "--"])
            .arg(&target_path)
            .arg(if is_png { "1" } else { "0" })
            .output()
            .map_err(|e| format!("无法写入系统剪贴板: {e}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!("复制图片失败: {}", stderr.trim()));
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (target_path, is_png);
        Err("当前系统暂不支持原生复制图片".to_string())
    }
}

/// Parse a single HTTP `Range: bytes=...` header into an inclusive `(start, end)` byte range.
pub fn parse_byte_range(
    header_value: &str,
    file_size: u64,
    max_chunk: u64,
) -> Result<(u64, u64), ()> {
    if file_size == 0 || max_chunk == 0 {
        return Err(());
    }
    let trimmed = header_value.trim();
    let spec = trimmed
        .strip_prefix("bytes=")
        .ok_or(())?
        .split(',')
        .next()
        .ok_or(())?
        .trim();
    let (start_str, end_str) = spec.split_once('-').ok_or(())?;
    let last_byte = file_size - 1;

    if start_str.is_empty() {
        // Suffix range: bytes=-N
        let suffix_len: u64 = end_str.trim().parse().map_err(|_| ())?;
        if suffix_len == 0 {
            return Err(());
        }
        let clamped = suffix_len.min(file_size).min(max_chunk);
        let start = file_size - clamped;
        return Ok((start, last_byte));
    }

    let start: u64 = start_str.trim().parse().map_err(|_| ())?;
    if start >= file_size {
        return Err(());
    }

    let end = if end_str.trim().is_empty() {
        start
            .saturating_add(max_chunk - 1)
            .min(last_byte)
    } else {
        let parsed_end: u64 = end_str.trim().parse().map_err(|_| ())?;
        if parsed_end < start {
            return Err(());
        }
        parsed_end
            .min(last_byte)
            .min(start.saturating_add(max_chunk - 1))
    };

    Ok((start, end))
}

fn empty_response(status: StatusCode) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(header::CONTENT_LENGTH, "0")
        .body(Vec::new())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

pub fn not_found_response() -> Response<Vec<u8>> {
    empty_response(StatusCode::NOT_FOUND)
}

fn apply_media_security_headers(
    mut builder: tauri::http::response::Builder,
    media_type: &str,
) -> tauri::http::response::Builder {
    builder = builder.header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    if media_type == "image/svg+xml" {
        builder = builder.header(
            header::CONTENT_SECURITY_POLICY,
            "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;",
        );
    } else if media_type == "application/pdf" {
        builder = builder.header(header::CONTENT_DISPOSITION, "inline");
    }
    builder
}

pub fn build_media_response(
    entry: &MediaEntry,
    method: &str,
    range_header: Option<&str>,
) -> Response<Vec<u8>> {
    let is_head = method.eq_ignore_ascii_case("HEAD");
    if !is_head && !method.eq_ignore_ascii_case("GET") {
        return empty_response(StatusCode::METHOD_NOT_ALLOWED);
    }

    let canon = match fs::canonicalize(&entry.path) {
        Ok(canon) => canon,
        Err(_) => return not_found_response(),
    };
    if crate::project_files::is_sensitive_external_path(&canon) {
        return empty_response(StatusCode::FORBIDDEN);
    }
    let ext = canon
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_lowercase);
    let resolved_media_type = image_media_type(ext.as_deref())
        .or_else(|| video_media_type(ext.as_deref()))
        .or_else(|| audio_media_type(ext.as_deref()))
        .or_else(|| pdf_media_type(ext.as_deref()))
        .or_else(|| svg_media_type(ext.as_deref()));
    if resolved_media_type != Some(entry.media_type) {
        return empty_response(StatusCode::FORBIDDEN);
    }

    let mut file = match File::open(&canon) {
        Ok(file) => file,
        Err(_) => return not_found_response(),
    };
    let file_size = match file.metadata() {
        Ok(meta) if meta.is_file() => meta.len(),
        _ => return not_found_response(),
    };
    let is_full_document =
        entry.media_type.starts_with("image/") || entry.media_type == "application/pdf";
    let cache_control = if is_full_document {
        "no-store"
    } else {
        "private, max-age=300"
    };
    let mut header_buf = [0u8; 128];
    let n = match file.read(&mut header_buf) {
        Ok(n) => n,
        Err(_) => return empty_response(StatusCode::INTERNAL_SERVER_ERROR),
    };
    if crate::project_files::has_private_key_header(&header_buf[..n]) {
        return empty_response(StatusCode::FORBIDDEN);
    }
    if file.seek(SeekFrom::Start(0)).is_err() {
        return empty_response(StatusCode::INTERNAL_SERVER_ERROR);
    }

    if file_size == 0 {
        return apply_media_security_headers(
            Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, entry.media_type)
                .header(header::ACCEPT_RANGES, "bytes")
                .header(header::CONTENT_LENGTH, "0")
                .header(header::CACHE_CONTROL, cache_control)
                .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"),
            entry.media_type,
        )
        .body(Vec::new())
        .unwrap_or_else(|_| Response::new(Vec::new()));
    }

    let range = match range_header {
        Some(raw) => match parse_byte_range(raw, file_size, MAX_OPEN_RANGE_CHUNK_BYTES) {
            Ok(bounds) => Some(bounds),
            Err(()) => {
                return Response::builder()
                    .status(StatusCode::RANGE_NOT_SATISFIABLE)
                    .header(header::CONTENT_RANGE, format!("bytes */{file_size}"))
                    .header(header::ACCEPT_RANGES, "bytes")
                    .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                    .body(Vec::new())
                    .unwrap_or_else(|_| Response::new(Vec::new()));
            }
        },
        None => {
            if is_full_document {
                if !is_head && file_size > MAX_FULL_IMAGE_BODY_BYTES {
                    return empty_response(StatusCode::PAYLOAD_TOO_LARGE);
                }
                None
            } else if !is_head && file_size > MAX_FULL_BODY_BYTES {
                // Stream first chunk as 206 so large local videos never load fully into RAM.
                Some((0, (MAX_OPEN_RANGE_CHUNK_BYTES - 1).min(file_size - 1)))
            } else {
                None
            }
        }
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
        return apply_media_security_headers(
            Response::builder()
                .status(StatusCode::PARTIAL_CONTENT)
                .header(header::CONTENT_TYPE, entry.media_type)
                .header(header::ACCEPT_RANGES, "bytes")
                .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{file_size}"))
                .header(header::CONTENT_LENGTH, len.to_string())
                .header(header::CACHE_CONTROL, cache_control)
                .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"),
            entry.media_type,
        )
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()));
    }

    let max_body = if is_full_document {
        MAX_FULL_IMAGE_BODY_BYTES
    } else {
        MAX_FULL_BODY_BYTES
    };
    let (body, content_length) = if is_head {
        (Vec::new(), file_size)
    } else {
        let mut buf = Vec::with_capacity((file_size.min(max_body)) as usize);
        if file.take(max_body + 1).read_to_end(&mut buf).is_err() {
            return empty_response(StatusCode::INTERNAL_SERVER_ERROR);
        }
        if buf.len() as u64 > max_body {
            return empty_response(StatusCode::PAYLOAD_TOO_LARGE);
        }
        let len = buf.len() as u64;
        (buf, len)
    };

    apply_media_security_headers(
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, entry.media_type)
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CONTENT_LENGTH, content_length.to_string())
            .header(header::CACHE_CONTROL, cache_control)
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"),
        entry.media_type,
    )
    .body(body)
    .unwrap_or_else(|_| Response::new(Vec::new()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_video_file(label: &str, ext: &str, bytes: &[u8]) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "helm-media-{label}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join(format!("sample.{ext}"));
        fs::write(&file, bytes).unwrap();
        file
    }

    #[test]
    fn recognizes_supported_video_extensions() {
        assert_eq!(video_media_type(Some("mp4")), Some("video/mp4"));
        assert_eq!(video_media_type(Some("mov")), Some("video/quicktime"));
        assert_eq!(video_media_type(Some("webm")), Some("video/webm"));
        assert_eq!(video_media_type(Some("mkv")), Some("video/x-matroska"));
        assert_eq!(video_media_type(Some("avi")), Some("video/x-msvideo"));
        assert_eq!(video_media_type(Some("m4v")), Some("video/x-m4v"));
        assert_eq!(video_media_type(Some("png")), None);
        assert_eq!(video_media_type(None), None);
    }

    #[test]
    fn registers_deduplicates_and_rejects_non_videos() {
        let video = temp_video_file("reg", "mp4", b"0123456789abcdef");
        let text = temp_video_file("txt", "txt", b"hello");

        let mut registry = MediaRegistry::default();
        let first = registry.register(&video).unwrap();
        let second = registry.register(&video).unwrap();
        assert_eq!(first.url, second.url);
        assert_eq!(first.media_type, "video/mp4");
        assert_eq!(first.size, 16);
        assert!(first.url.starts_with("helm-media://localhost/"));

        let token = first.url.trim_start_matches("helm-media://localhost/");
        let entry = registry.lookup(token).unwrap();
        assert_eq!(entry.media_type, "video/mp4");
        assert!(registry.lookup("../etc/passwd").is_none());
        assert!(registry.register(&text).is_err());

        let _ = fs::remove_dir_all(video.parent().unwrap());
        let _ = fs::remove_dir_all(text.parent().unwrap());
    }

    #[test]
    fn parses_byte_ranges_correctly() {
        assert_eq!(parse_byte_range("bytes=0-1", 100, 50), Ok((0, 1)));
        assert_eq!(parse_byte_range("bytes=10-20", 100, 50), Ok((10, 20)));
        assert_eq!(parse_byte_range("bytes=10-", 100, 50), Ok((10, 59)));
        assert_eq!(parse_byte_range("bytes=80-", 100, 50), Ok((80, 99)));
        assert_eq!(parse_byte_range("bytes=-10", 100, 50), Ok((90, 99)));
        assert_eq!(parse_byte_range("bytes=0-999", 100, 200), Ok((0, 99)));
        assert!(parse_byte_range("bytes=100-110", 100, 50).is_err());
        assert!(parse_byte_range("bytes=20-10", 100, 50).is_err());
        assert!(parse_byte_range("items=0-1", 100, 50).is_err());
    }

    #[test]
    fn recognizes_supported_image_extensions() {
        assert_eq!(image_media_type(Some("png")), Some("image/png"));
        assert_eq!(image_media_type(Some("jpg")), Some("image/jpeg"));
        assert_eq!(image_media_type(Some("jpeg")), Some("image/jpeg"));
        assert_eq!(image_media_type(Some("gif")), Some("image/gif"));
        assert_eq!(image_media_type(Some("webp")), Some("image/webp"));
        assert_eq!(image_media_type(Some("bmp")), Some("image/bmp"));
        assert_eq!(image_media_type(Some("ico")), Some("image/x-icon"));
        assert_eq!(image_media_type(Some("avif")), Some("image/avif"));
        assert_eq!(image_media_type(Some("heic")), Some("image/heic"));
        assert_eq!(image_media_type(Some("svg")), None);
        assert_eq!(image_media_type(Some("mp4")), None);
    }

    #[test]
    fn registers_images_and_blocks_sensitive_paths() {
        let dir = std::env::temp_dir().join(format!(
            "helm-media-sec-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::create_dir_all(dir.join(".codex")).unwrap();
        let shot = dir.join("shot.webp");
        fs::write(&shot, b"RIFF0000WEBP").unwrap();
        let heic = dir.join("photo.heic");
        fs::write(&heic, b"heicdata").unwrap();
        let secret = dir.join(".codex/auth.json");
        fs::write(&secret, b"{}").unwrap();
        let disguised = dir.join("fake.png");
        fs::write(&disguised, b"-----BEGIN OPENSSH PRIVATE KEY-----\nsecret\n").unwrap();

        let mut registry = MediaRegistry::default();
        let registered = registry.register(&shot).unwrap();
        assert_eq!(registered.media_type, "image/webp");
        assert!(registered.url.starts_with("helm-media://localhost/"));

        let ext_registered = registry
            .register(Path::new(&format!("external:{}", heic.to_string_lossy())))
            .unwrap();
        assert_eq!(ext_registered.media_type, "image/heic");

        assert!(registry.register(&secret).is_err());
        assert!(registry.register(&disguised).is_err());
        let disguised_video = dir.join("fake.mp4");
        fs::write(&disguised_video, b"-----BEGIN OPENSSH PRIVATE KEY-----\nsecret\n").unwrap();
        assert!(registry.register(&disguised_video).is_err());
        assert!(registry.register(Path::new("external:/tmp/../etc/hosts")).is_err());
        assert!(registry.register(Path::new("relative.png")).is_err());
        assert!(registry.register(Path::new("external:relative/shot.png")).is_err());

        let img_entry = registry
            .lookup(registered.url.trim_start_matches("helm-media://localhost/"))
            .unwrap();
        assert_eq!(
            build_media_response(&img_entry, "GET", None)
                .headers()
                .get(header::CACHE_CONTROL)
                .unwrap(),
            "no-store"
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let link = dir.join("symlink.png");
            symlink(&secret, &link).unwrap();
            assert!(registry.register(&link).is_err());

            // Also verify response-time guard rejects swapped private keys (GET & HEAD) and videos.
            let swapped = dir.join("swapped.png");
            fs::write(&swapped, b"\x89PNG\r\n\x1a\n").unwrap();
            let reg = registry.register(&swapped).unwrap();
            let token = reg.url.trim_start_matches("helm-media://localhost/");
            let entry = registry.lookup(token).unwrap();
            fs::write(&swapped, b"-----BEGIN RSA PRIVATE KEY-----\n").unwrap();
            assert_eq!(
                build_media_response(&entry, "GET", None).status(),
                StatusCode::FORBIDDEN
            );
            assert_eq!(
                build_media_response(&entry, "HEAD", None).status(),
                StatusCode::FORBIDDEN
            );

            let swapped_vid = dir.join("swapped.mp4");
            fs::write(&swapped_vid, b"mp4data").unwrap();
            let vid_reg = registry.register(&swapped_vid).unwrap();
            let vid_entry = registry
                .lookup(vid_reg.url.trim_start_matches("helm-media://localhost/"))
                .unwrap();
            assert_eq!(
                build_media_response(&vid_entry, "GET", None)
                    .headers()
                    .get(header::CACHE_CONTROL)
                    .unwrap(),
                "private, max-age=300"
            );
            fs::write(&swapped_vid, b"-----BEGIN OPENSSH PRIVATE KEY-----\n").unwrap();
            assert_eq!(
                build_media_response(&vid_entry, "HEAD", None).status(),
                StatusCode::FORBIDDEN
            );

            // Symlink swap from registered .png to non-media .txt must be rejected with 403.
            let notes = dir.join("notes.txt");
            fs::write(&notes, b"private notes").unwrap();
            let swapped_link = dir.join("replaced.png");
            fs::write(&swapped_link, b"\x89PNG\r\n\x1a\n").unwrap();
            let link_reg = registry.register(&swapped_link).unwrap();
            let link_entry = registry
                .lookup(link_reg.url.trim_start_matches("helm-media://localhost/"))
                .unwrap();
            fs::remove_file(&swapped_link).unwrap();
            symlink(&notes, &swapped_link).unwrap();
            assert_eq!(
                build_media_response(&link_entry, "GET", None).status(),
                StatusCode::FORBIDDEN
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn serves_large_images_in_full_while_chunking_large_videos() {
        let dir = std::env::temp_dir().join(format!(
            "helm-media-large-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let size = MAX_FULL_BODY_BYTES + 1024;
        let big_img = dir.join("huge.png");
        File::create(&big_img).unwrap().set_len(size).unwrap();
        let big_vid = dir.join("huge.mp4");
        File::create(&big_vid).unwrap().set_len(size).unwrap();

        let img_entry = MediaEntry {
            path: big_img,
            media_type: "image/png",
        };
        let img_resp = build_media_response(&img_entry, "GET", None);
        assert_eq!(img_resp.status(), StatusCode::OK);
        assert_eq!(img_resp.body().len() as u64, size);

        let img_range = build_media_response(&img_entry, "GET", Some("bytes=0-15"));
        assert_eq!(img_range.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(img_range.body().len(), 16);

        let vid_entry = MediaEntry {
            path: big_vid,
            media_type: "video/mp4",
        };
        let vid_resp = build_media_response(&vid_entry, "GET", None);
        assert_eq!(vid_resp.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(vid_resp.body().len() as u64, MAX_OPEN_RANGE_CHUNK_BYTES);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn validates_clipboard_image_inputs_without_touching_pasteboard() {
        let video = temp_video_file("clip-vid", "mp4", b"0123");
        assert!(prepare_clipboard_image_source(Some(&video), None, None).is_err());
        assert!(prepare_clipboard_image_source(None, None, None).is_err());
        assert!(prepare_clipboard_image_source(None, Some("not-base64!!!"), Some("image/png")).is_err());
        assert!(prepare_clipboard_image_source(None, Some("AQID"), Some("image/svg+xml")).is_err());
        let key_b64 = STANDARD.encode(b"-----BEGIN PRIVATE KEY-----\nabc");
        assert!(prepare_clipboard_image_source(None, Some(&key_b64), Some("image/png")).is_err());

        let png_b64 = STANDARD.encode(b"\x89PNG\r\n\x1a\n");
        let temp_path = {
            let (path, is_png, guard) =
                prepare_clipboard_image_source(None, Some(&png_b64), Some("image/png")).unwrap();
            assert!(is_png);
            assert!(path.exists());
            assert!(guard.is_some());
            path
        };
        // Guard dropped immediately -> temp file must be cleaned up.
        assert!(!temp_path.exists());

        let _ = fs::remove_dir_all(video.parent().unwrap());
    }

    #[test]
    fn builds_full_partial_head_and_error_responses() {
        let video = temp_video_file("resp", "mp4", b"0123456789abcdef");
        let entry = MediaEntry {
            path: video.clone(),
            media_type: "video/mp4",
        };

        let probe = build_media_response(&entry, "GET", Some("bytes=0-1"));
        assert_eq!(probe.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(probe.body(), b"01");
        assert_eq!(
            probe.headers().get(header::CONTENT_RANGE).unwrap(),
            "bytes 0-1/16"
        );
        assert_eq!(probe.headers().get(header::ACCEPT_RANGES).unwrap(), "bytes");

        let full = build_media_response(&entry, "GET", None);
        assert_eq!(full.status(), StatusCode::OK);
        assert_eq!(full.body(), b"0123456789abcdef");

        let head = build_media_response(&entry, "HEAD", None);
        assert_eq!(head.status(), StatusCode::OK);
        assert!(head.body().is_empty());
        assert_eq!(head.headers().get(header::CONTENT_LENGTH).unwrap(), "16");

        let invalid = build_media_response(&entry, "GET", Some("bytes=99-120"));
        assert_eq!(invalid.status(), StatusCode::RANGE_NOT_SATISFIABLE);

        let method = build_media_response(&entry, "POST", None);
        assert_eq!(method.status(), StatusCode::METHOD_NOT_ALLOWED);

        let _ = fs::remove_dir_all(video.parent().unwrap());
    }

    #[test]
    fn supports_audio_pdf_and_svg_media_with_security_headers() {
        let dir = std::env::temp_dir().join(format!(
            "helm-media-ext-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let mp3 = dir.join("clip.mp3");
        let pdf = dir.join("doc.pdf");
        let svg = dir.join("logo.svg");
        fs::write(&mp3, b"ID3audio").unwrap();
        fs::write(&pdf, b"%PDF-1.7\n").unwrap();
        fs::write(&svg, b"<svg xmlns='http://www.w3.org/2000/svg'/>").unwrap();

        let mut registry = MediaRegistry::default();
        let reg_mp3 = registry.register(&mp3).unwrap();
        assert_eq!(reg_mp3.media_type, "audio/mpeg");
        let reg_pdf = registry.register(&pdf).unwrap();
        assert_eq!(reg_pdf.media_type, "application/pdf");
        let reg_svg = registry.register(&svg).unwrap();
        assert_eq!(reg_svg.media_type, "image/svg+xml");

        let pdf_entry = registry
            .lookup(reg_pdf.url.trim_start_matches("helm-media://localhost/"))
            .unwrap();
        let pdf_resp = build_media_response(&pdf_entry, "GET", None);
        assert_eq!(pdf_resp.status(), StatusCode::OK);
        assert_eq!(
            pdf_resp.headers().get(header::CONTENT_DISPOSITION).unwrap(),
            "inline"
        );
        assert_eq!(
            pdf_resp.headers().get(header::X_CONTENT_TYPE_OPTIONS).unwrap(),
            "nosniff"
        );

        let svg_entry = registry
            .lookup(reg_svg.url.trim_start_matches("helm-media://localhost/"))
            .unwrap();
        let svg_resp = build_media_response(&svg_entry, "GET", None);
        assert_eq!(svg_resp.status(), StatusCode::OK);
        assert_eq!(
            svg_resp.headers().get(header::CONTENT_SECURITY_POLICY).unwrap(),
            "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;"
        );

        // SVG still rejected by raster clipboard helper
        assert!(prepare_clipboard_image_source(Some(&svg), None, None).is_err());

        let _ = fs::remove_dir_all(&dir);
    }
}
