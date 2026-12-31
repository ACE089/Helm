//! Only the live parent bridge owns originals. Each child gets a separate
//! directory containing just the requested files for the life of its socket.
use std::collections::VecDeque;
use std::fs::{self, DirBuilder, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::PathBuf;
use std::sync::Arc;

use base64::prelude::*;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::protocol::ImageInput;

const MAX_BYTES: usize = 64 * 1024 * 1024;
const MAX_IMAGES: usize = 128;
const PREFIX: &str = "helm-agy-images-";

struct Image {
    ext: &'static str,
    bytes: Vec<u8>,
    digest: String,
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hex = String::with_capacity(64);
    for byte in Sha256::digest(bytes) {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

struct Batch {
    id: String,
    sent_at: u64,
    image_count: usize,
    images: Vec<Option<Arc<Image>>>,
    size: usize,
}

#[derive(Default)]
pub(super) struct Cache {
    batches: VecDeque<Batch>,
    size: usize,
    count: usize,
}

impl Cache {
    pub(super) fn remember(&mut self, images: &[ImageInput]) {
        if images.is_empty() {
            return;
        }
        let mut size = 0;
        let originals = images
            .iter()
            .take(MAX_IMAGES)
            .map(|image| {
                let ext = match image.media_type.as_str() {
                    "image/png" => "png",
                    "image/jpeg" | "image/jpg" => "jpg",
                    "image/gif" => "gif",
                    "image/webp" => "webp",
                    _ => return None,
                };
                if image.data.len() / 4 * 3 > MAX_BYTES - size + 2 {
                    return None;
                }
                let bytes = BASE64_STANDARD.decode(&image.data).ok()?;
                if bytes.is_empty() || bytes.len() > MAX_BYTES - size {
                    return None;
                }
                size += bytes.len();
                let digest = sha256_hex(&bytes);
                Some(Arc::new(Image { ext, bytes, digest }))
            })
            .collect::<Vec<_>>();
        self.size += size;
        self.count += originals.len();
        self.batches.push_back(Batch {
            id: crate::history::new_uuid_v4(),
            sent_at: crate::provider::now_ms(),
            image_count: images.len(),
            images: originals,
            size,
        });
        while self.size > MAX_BYTES || self.count > MAX_IMAGES {
            let batch = self.batches.pop_front().unwrap();
            self.size -= batch.size;
            self.count -= batch.images.len();
        }
    }

    pub(super) fn list(&self) -> Value {
        Value::Array(
            self.batches
                .iter()
                .map(|batch| {
                    let ids: Vec<_> = batch
                        .images
                        .iter()
                        .enumerate()
                        .map(|(i, image)| image.as_ref().map(|_| format!("{}-{}", batch.id, i + 1)))
                        .collect();
                    json!({"sentAtMs":batch.sent_at, "imageCount":batch.image_count, "imageIds":ids})
                })
                .collect(),
        )
    }

    pub(super) fn select(&self, ids: &[String]) -> Option<Selection> {
        if ids.is_empty() || ids.len() > MAX_IMAGES {
            return None;
        }
        let mut files = Vec::new();
        for (i, id) in ids.iter().enumerate() {
            if ids[..i].contains(id) {
                return None;
            }
            let (group, index) = id.rsplit_once('-')?;
            let index = index.parse::<usize>().ok()?.checked_sub(1)?;
            let batch = self.batches.iter().find(|b| b.id == group)?;
            files.push(batch.images.get(index)?.as_ref()?.clone());
        }
        Some(Selection(files))
    }
}

pub(super) struct Selection(Vec<Arc<Image>>);

pub(super) struct Files {
    directory: PathBuf,
    pub(super) paths: Vec<PathBuf>,
}

impl Selection {
    pub(super) fn digests(&self) -> Vec<String> {
        self.0.iter().map(|image| image.digest.clone()).collect()
    }

    pub(super) fn write(self) -> io::Result<Files> {
        let directory = std::env::temp_dir().canonicalize()?.join(format!(
            "{PREFIX}{}-{}",
            std::process::id(),
            crate::history::new_uuid_v4()
        ));
        DirBuilder::new().mode(0o700).create(&directory)?;
        let mut files = Files {
            directory,
            paths: Vec::new(),
        };
        for (i, image) in self.0.iter().enumerate() {
            let path = files
                .directory
                .join(format!("image-{}.{}", i + 1, image.ext));
            OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(&path)?
                .write_all(&image.bytes)?;
            files.paths.push(path);
        }
        Ok(files)
    }
}

impl Drop for Files {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.directory);
    }
}

// A crash skips Drop. Only reclaim private directories from dead instances.
pub(crate) fn cleanup_stale() {
    cleanup_in(std::env::temp_dir());
}

fn cleanup_in(root: PathBuf) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some((pid, id)) = name
            .to_str()
            .and_then(|n| n.strip_prefix(PREFIX))
            .and_then(|n| n.split_once('-'))
        else {
            continue;
        };
        let Ok(pid) = pid.parse::<i32>() else {
            continue;
        };
        if pid <= 0
            || id.len() != 36
            || !id.bytes().enumerate().all(|(i, byte)| match i {
                8 | 13 | 18 | 23 => byte == b'-',
                _ => byte.is_ascii_hexdigit(),
            })
        {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir()
            && meta.uid() == unsafe { libc::geteuid() }
            && meta.mode() & 0o077 == 0
            && unsafe { libc::kill(pid, 0) } == -1
            && io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
        {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_local_to_one_cache_and_never_retarget_after_eviction() {
        let mut cache = Cache::default();
        let mut other = Cache::default();
        let image = ImageInput {
            media_type: "image/png".into(),
            data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=".into(),
            label: None,
        };
        let mut broken = image.clone();
        broken.data = "invalid!".into();
        cache.remember(&[broken, image.clone()]);
        let list = cache.list();
        assert!(list[0]["imageIds"][0].is_null());
        let id = list[0]["imageIds"][1].as_str().unwrap().to_owned();
        let ids = std::slice::from_ref(&id);
        let selection = cache.select(ids).unwrap();
        assert_eq!(
            selection.digests(),
            vec![sha256_hex(&BASE64_STANDARD.decode(&image.data).unwrap())]
        );
        assert!(cache.select(&[id.clone(), id.clone()]).is_none());
        other.remember(std::slice::from_ref(&image));
        assert!(other.select(ids).is_none());
        cache.remember(&vec![image; MAX_IMAGES]);
        assert!(cache.select(ids).is_none());
        assert_eq!(cache.count, MAX_IMAGES);
    }

    #[test]
    fn crash_cleanup_preserves_live_and_unrelated_directories() {
        let root = std::env::temp_dir().join(crate::history::new_uuid_v4());
        fs::create_dir(&root).unwrap();
        let id = crate::history::new_uuid_v4();
        let live = root.join(format!("{PREFIX}{}-{id}", std::process::id()));
        let dead = root.join(format!("{PREFIX}{}-{id}", i32::MAX));
        let unrelated = root.join(format!("{PREFIX}{}-other", i32::MAX));
        for path in [&live, &dead, &unrelated] {
            DirBuilder::new().mode(0o700).create(path).unwrap();
            fs::write(path.join("image-1.png"), b"example").unwrap();
        }
        cleanup_in(root.clone());
        assert!(live.exists() && unrelated.exists());
        assert!(!dead.exists());
        fs::remove_dir_all(root).unwrap();
    }
}
