use std::fs;
use std::path::Path;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Serialize;

const MAX_RESULTS: usize = 50;
const MAX_SCANNED_ENTRIES: usize = 20_000;
const MAX_IMAGE_BYTES: u64 = 5 * 1024 * 1024;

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

fn image_media_type(ext: Option<&str>) -> Option<&'static str> {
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
    let media_type = image_media_type(ext.as_deref())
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
    let media_type = image_media_type(ext.as_deref()).map(String::from);
    let is_image = media_type.is_some();
    let file_kind = match ext.as_deref() {
        Some("png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "bmp" | "ico") => "image",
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_non_image_extensions() {
        assert!(read_image_file(Path::new("/tmp/notes.txt")).is_err());
    }

    #[test]
    fn inspect_file_infers_kinds_and_rejects_directories() {
        let dir = std::env::temp_dir().join(format!("claude-helm-files-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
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
}
