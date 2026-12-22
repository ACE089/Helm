use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::http::{header, Response, StatusCode};

pub const MEDIA_SCHEME: &str = "helm-media";
const MAX_OPEN_RANGE_CHUNK_BYTES: u64 = 2 * 1024 * 1024;
const MAX_FULL_BODY_BYTES: u64 = 16 * 1024 * 1024;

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

fn validate_video_path(path: &Path) -> Result<(PathBuf, &'static str, u64, String), String> {
    if path.as_os_str().is_empty() {
        return Err("视频路径不能为空".to_string());
    }
    let canon = fs::canonicalize(path).map_err(|_| "视频文件不存在或无法访问".to_string())?;
    let meta = fs::metadata(&canon).map_err(|e| format!("无法读取视频信息: {e}"))?;
    if !meta.is_file() {
        return Err("目标路径不是有效文件".to_string());
    }
    let ext = canon
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_lowercase);
    let media_type = video_media_type(ext.as_deref())
        .ok_or_else(|| "不支持的视频格式".to_string())?;
    let name = canon
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok((canon, media_type, meta.len(), name))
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
    pub fn register(&mut self, path: &Path) -> Result<RegisteredMedia, String> {
        let (canon, media_type, size, name) = validate_video_path(path)?;
        let token = if let Some(existing) = self.by_path.get(&canon) {
            existing.clone()
        } else {
            let token = generate_token(&canon);
            self.entries.insert(
                token.clone(),
                MediaEntry {
                    path: canon.clone(),
                    media_type,
                },
            );
            self.by_path.insert(canon, token.clone());
            token
        };
        Ok(RegisteredMedia {
            url: media_url_for_token(&token),
            media_type: media_type.to_string(),
            size,
            name,
        })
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
    let (canon, _, _, _) = validate_video_path(path)?;
    #[cfg(target_os = "macos")]
    {
        Command::new("/usr/bin/open")
            .arg("--")
            .arg(&canon)
            .spawn()
            .map_err(|e| format!("无法用系统应用打开视频: {e}"))?;
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = canon;
        Err("当前系统暂不支持外部打开视频".to_string())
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

pub fn build_media_response(
    entry: &MediaEntry,
    method: &str,
    range_header: Option<&str>,
) -> Response<Vec<u8>> {
    let is_head = method.eq_ignore_ascii_case("HEAD");
    if !is_head && !method.eq_ignore_ascii_case("GET") {
        return empty_response(StatusCode::METHOD_NOT_ALLOWED);
    }

    let mut file = match File::open(&entry.path) {
        Ok(file) => file,
        Err(_) => return not_found_response(),
    };
    let file_size = match file.metadata() {
        Ok(meta) if meta.is_file() => meta.len(),
        _ => return not_found_response(),
    };

    if file_size == 0 {
        return Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, entry.media_type)
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CONTENT_LENGTH, "0")
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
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
            if !is_head && file_size > MAX_FULL_BODY_BYTES {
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
        return Response::builder()
            .status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_TYPE, entry.media_type)
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{file_size}"))
            .header(header::CONTENT_LENGTH, len.to_string())
            .header(header::CACHE_CONTROL, "private, max-age=300")
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .body(body)
            .unwrap_or_else(|_| Response::new(Vec::new()));
    }

    let body = if is_head {
        Vec::new()
    } else {
        let mut buf = Vec::with_capacity(file_size as usize);
        if file.read_to_end(&mut buf).is_err() {
            return empty_response(StatusCode::INTERNAL_SERVER_ERROR);
        }
        buf
    };

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, entry.media_type)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, file_size.to_string())
        .header(header::CACHE_CONTROL, "private, max-age=300")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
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
}
