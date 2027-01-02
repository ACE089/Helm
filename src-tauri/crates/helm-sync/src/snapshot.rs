//! Content-addressed non-Git snapshot & common-baseline (`B`) store.
//!
//! Stores zstd-compressed blobs keyed by SHA-256 and JSON manifests under a
//! Helm-managed state directory. **Never creates `.git`, never runs `git`.**
//! Enables Git-like task copies, start/end review diffs, selective baseline
//! advancement, and recovery for plain folders (M4) as well as draft baselines
//! for Git repos (M3).

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use helm_core::headless_ops::{sha256_hex, write_file_atomic_mode};
use helm_core::protocol::{
    CoreError, ManifestEntry, ManifestEntryKind, RepoId, SnapshotId, SyncBaseline, WorkspaceCopyId,
};
use serde::{Deserialize, Serialize};

use crate::manifest::{normalize_rel_path, scan_directory, ScanOptions};

static SNAP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredSnapshot {
    pub snapshot_id: SnapshotId,
    pub label: String,
    pub created_at_ms: u64,
    pub source_root: String,
    pub entries: BTreeMap<String, ManifestEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotFileDiff {
    pub rel_path: String,
    /// `"added" | "modified" | "deleted"`
    pub status: String,
    pub base_sha256: Option<String>,
    pub target_sha256: Option<String>,
    pub base_executable: bool,
    pub target_executable: bool,
}

#[derive(Debug, Clone)]
pub struct FileSnapshotLedger {
    state_dir: PathBuf,
}

impl FileSnapshotLedger {
    pub fn open(state_dir: PathBuf) -> Result<Self, CoreError> {
        fs::create_dir_all(state_dir.join("blobs")).map_err(|e| CoreError::io(e.to_string()))?;
        fs::create_dir_all(state_dir.join("snapshots"))
            .map_err(|e| CoreError::io(e.to_string()))?;
        fs::create_dir_all(state_dir.join("baselines"))
            .map_err(|e| CoreError::io(e.to_string()))?;
        Ok(Self { state_dir })
    }

    pub fn state_dir(&self) -> &Path {
        &self.state_dir
    }

    fn blob_path(&self, sha256: &str) -> Result<PathBuf, CoreError> {
        if sha256.len() != 64 || !sha256.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(CoreError::bad_request(format!("无效的内容哈希：{sha256}")));
        }
        Ok(self
            .state_dir
            .join("blobs")
            .join(&sha256[0..2])
            .join(format!("{sha256}.zst")))
    }

    fn snapshot_path(&self, snapshot_id: &SnapshotId) -> Result<PathBuf, CoreError> {
        validate_safe_id(snapshot_id.as_str(), "snapshotId")?;
        Ok(self
            .state_dir
            .join("snapshots")
            .join(format!("{}.json", snapshot_id.as_str())))
    }

    fn baseline_path(
        &self,
        workspace_copy_id: &WorkspaceCopyId,
        repo_id: &RepoId,
    ) -> Result<PathBuf, CoreError> {
        let key = sha256_hex(format!("{}\0{}", workspace_copy_id.as_str(), repo_id.as_str()).as_bytes());
        Ok(self.state_dir.join("baselines").join(format!("{key}.json")))
    }

    /// Stores raw bytes compressed with zstd into the content-addressed store,
    /// returning its SHA-256 hex digest.
    pub fn put_blob(&self, bytes: &[u8]) -> Result<String, CoreError> {
        let digest = sha256_hex(bytes);
        let path = self.blob_path(&digest)?;
        if path.is_file() {
            return Ok(digest);
        }
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| CoreError::io(e.to_string()))?;
        }
        let compressed = zstd::bulk::compress(bytes, 3)
            .map_err(|e| CoreError::io(format!("压缩快照内容失败：{e}")))?;
        write_file_atomic_mode(&path, &compressed, 0o600)?;
        Ok(digest)
    }

    /// Reads and verifies raw bytes for `sha256` from the blob store.
    pub fn read_blob(&self, sha256: &str) -> Result<Option<Vec<u8>>, CoreError> {
        let path = self.blob_path(sha256)?;
        let compressed = match fs::read(&path) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(CoreError::io(format!("读取快照对象失败：{e}"))),
        };
        let bytes = zstd::stream::decode_all(compressed.as_slice())
            .map_err(|e| CoreError::io(format!("解压快照对象失败：{e}")))?;
        let actual = sha256_hex(&bytes);
        if actual != sha256 {
            return Err(CoreError::io(format!(
                "快照对象校验失败：期望 {sha256}，实际 {actual}"
            )));
        }
        Ok(Some(bytes))
    }

    pub fn new_snapshot_id(&self) -> SnapshotId {
        let ts = now_ms();
        let seq = SNAP_SEQ.fetch_add(1, Ordering::Relaxed);
        SnapshotId::new(format!("snap-{ts}-{}-{seq}", std::process::id()))
    }

    /// Captures all scanned entries under `root` into a new immutable `StoredSnapshot`.
    pub fn capture_snapshot(
        &self,
        root: &Path,
        label: &str,
        opts: &ScanOptions,
    ) -> Result<StoredSnapshot, CoreError> {
        let scanned = scan_directory(root, opts)?;
        self.store_manifest_as_snapshot(&scanned.root, label, scanned.entries)
    }

    /// Captures ONLY `selected_paths` under `root` into an immutable snapshot (V4 §1 "从文件夹创建").
    pub fn capture_selected_snapshot(
        &self,
        root: &Path,
        label: &str,
        selected_paths: &[String],
        opts: &ScanOptions,
    ) -> Result<StoredSnapshot, CoreError> {
        let mut selected_set = BTreeSet::new();
        for p in selected_paths {
            selected_set.insert(normalize_rel_path(p)?);
        }
        let mut scan_opts = opts.clone();
        scan_opts.include_paths.extend(selected_set.iter().cloned());
        let scanned = scan_directory(root, &scan_opts)?;
        let filtered: BTreeMap<String, ManifestEntry> = scanned
            .entries
            .into_iter()
            .filter(|(rel, _)| selected_set.is_empty() || selected_set.contains(rel))
            .collect();
        self.store_manifest_as_snapshot(&scanned.root, label, filtered)
    }

    fn store_manifest_as_snapshot(
        &self,
        canon_root: &Path,
        label: &str,
        entries: BTreeMap<String, ManifestEntry>,
    ) -> Result<StoredSnapshot, CoreError> {
        for (rel, entry) in &entries {
            if entry.kind == ManifestEntryKind::File {
                let bytes = fs::read(canon_root.join(rel)).map_err(|e| {
                    CoreError::io(format!("读取文件以保存快照失败：{rel} ({e})"))
                })?;
                let stored_sha = self.put_blob(&bytes)?;
                if let Some(expected) = &entry.sha256 {
                    if expected != &stored_sha {
                        return Err(CoreError::new(
                            "stalePreview",
                            format!("采集快照期间文件 {rel} 发生变更，请重试"),
                        ));
                    }
                }
            }
        }

        let snapshot = StoredSnapshot {
            snapshot_id: self.new_snapshot_id(),
            label: label.to_owned(),
            created_at_ms: now_ms(),
            source_root: canon_root.to_string_lossy().into_owned(),
            entries,
        };
        self.save_snapshot(&snapshot)?;
        Ok(snapshot)
    }

    pub fn save_snapshot(&self, snapshot: &StoredSnapshot) -> Result<(), CoreError> {
        let path = self.snapshot_path(&snapshot.snapshot_id)?;
        let bytes = serde_json::to_vec_pretty(snapshot)
            .map_err(|e| CoreError::io(format!("序列化快照失败：{e}")))?;
        write_file_atomic_mode(&path, &bytes, 0o600)
    }

    pub fn load_snapshot(&self, snapshot_id: &SnapshotId) -> Result<Option<StoredSnapshot>, CoreError> {
        let path = self.snapshot_path(snapshot_id)?;
        match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(|e| CoreError::io(format!("解析快照失败：{e}"))),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(CoreError::io(format!("读取快照失败：{e}"))),
        }
    }

    /// Materializes a stored snapshot into a brand-new independent task directory,
    /// leaving the original source folder completely untouched (and NEVER creating `.git`).
    pub fn materialize_snapshot(
        &self,
        snapshot_id: &SnapshotId,
        target_dir: &Path,
    ) -> Result<Vec<String>, CoreError> {
        let snapshot = self
            .load_snapshot(snapshot_id)?
            .ok_or_else(|| CoreError::bad_request(format!("快照不存在：{snapshot_id}")))?;
        if target_dir.exists() && fs::read_dir(target_dir).is_ok_and(|mut it| it.next().is_some()) {
            return Err(CoreError::bad_request(format!(
                "目标任务目录已存在且非空：{}",
                target_dir.display()
            )));
        }
        fs::create_dir_all(target_dir)
            .map_err(|e| CoreError::io(format!("创建任务目录失败：{e}")))?;

        let mut written = Vec::with_capacity(snapshot.entries.len());
        for (rel, entry) in &snapshot.entries {
            let safe_rel = normalize_rel_path(rel)?;
            let dest = target_dir.join(&safe_rel);
            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent).map_err(|e| CoreError::io(e.to_string()))?;
            }
            match entry.kind {
                ManifestEntryKind::File => {
                    let sha = entry
                        .sha256
                        .as_deref()
                        .ok_or_else(|| CoreError::io(format!("快照文件 {safe_rel} 缺少摘要")))?;
                    let bytes = self.read_blob(sha)?.ok_or_else(|| {
                        CoreError::io(format!("快照对象缺失：{safe_rel} ({sha})"))
                    })?;
                    let mode = if entry.executable { 0o755 } else { 0o644 };
                    let mut f = OpenOptions::new()
                        .write(true)
                        .create(true)
                        .truncate(true)
                        .mode(mode)
                        .open(&dest)
                        .map_err(|e| CoreError::io(e.to_string()))?;
                    f.write_all(&bytes)
                        .map_err(|e| CoreError::io(e.to_string()))?;
                    fs::set_permissions(&dest, fs::Permissions::from_mode(mode))
                        .map_err(|e| CoreError::io(e.to_string()))?;
                    written.push(safe_rel);
                }
                ManifestEntryKind::Symlink => {
                    if let Some(target) = &entry.symlink_target {
                        std::os::unix::fs::symlink(target, &dest)
                            .map_err(|e| CoreError::io(e.to_string()))?;
                        written.push(safe_rel);
                    }
                }
                ManifestEntryKind::Submodule | ManifestEntryKind::Special => {}
            }
        }
        Ok(written)
    }

    /// Compares two snapshots for plain-folder start/end review diffs (V4 §6 M4).
    pub fn diff_snapshots(
        &self,
        base_id: &SnapshotId,
        target_id: &SnapshotId,
    ) -> Result<Vec<SnapshotFileDiff>, CoreError> {
        let base = self
            .load_snapshot(base_id)?
            .ok_or_else(|| CoreError::bad_request(format!("基线快照不存在：{base_id}")))?;
        let target = self
            .load_snapshot(target_id)?
            .ok_or_else(|| CoreError::bad_request(format!("目标快照不存在：{target_id}")))?;

        let mut all_paths: BTreeSet<&str> = BTreeSet::new();
        for p in base.entries.keys() {
            all_paths.insert(p.as_str());
        }
        for p in target.entries.keys() {
            all_paths.insert(p.as_str());
        }

        let mut diffs = Vec::new();
        for path in all_paths {
            match (base.entries.get(path), target.entries.get(path)) {
                (None, Some(t)) => diffs.push(SnapshotFileDiff {
                    rel_path: path.to_owned(),
                    status: "added".to_owned(),
                    base_sha256: None,
                    target_sha256: t.sha256.clone(),
                    base_executable: false,
                    target_executable: t.executable,
                }),
                (Some(b), None) => diffs.push(SnapshotFileDiff {
                    rel_path: path.to_owned(),
                    status: "deleted".to_owned(),
                    base_sha256: b.sha256.clone(),
                    target_sha256: None,
                    base_executable: b.executable,
                    target_executable: false,
                }),
                (Some(b), Some(t)) => {
                    if b.sha256 != t.sha256
                        || b.executable != t.executable
                        || b.symlink_target != t.symlink_target
                    {
                        diffs.push(SnapshotFileDiff {
                            rel_path: path.to_owned(),
                            status: "modified".to_owned(),
                            base_sha256: b.sha256.clone(),
                            target_sha256: t.sha256.clone(),
                            base_executable: b.executable,
                            target_executable: t.executable,
                        });
                    }
                }
                (None, None) => {}
            }
        }
        Ok(diffs)
    }

    // -----------------------------------------------------------------------
    // Common Baseline `B` per (workspace_copy_id, repo_id)
    // -----------------------------------------------------------------------

    pub fn load_baseline(
        &self,
        workspace_copy_id: &WorkspaceCopyId,
        repo_id: &RepoId,
    ) -> Result<Option<SyncBaseline>, CoreError> {
        let path = self.baseline_path(workspace_copy_id, repo_id)?;
        match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(|e| CoreError::io(format!("解析同步基线失败：{e}"))),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(CoreError::io(format!("读取同步基线失败：{e}"))),
        }
    }

    pub fn save_baseline(&self, baseline: &SyncBaseline) -> Result<(), CoreError> {
        let path = self.baseline_path(&baseline.workspace_copy_id, &baseline.repo_id)?;
        let bytes = serde_json::to_vec_pretty(baseline)
            .map_err(|e| CoreError::io(format!("序列化同步基线失败：{e}")))?;
        write_file_atomic_mode(&path, &bytes, 0o600)
    }

    /// Selectively advances common baseline `B` ONLY for files confirmed consistent
    /// between both ends. Unselected or one-sided files retain their old baseline entry
    /// so their diffs remain visible on the next comparison (V4 §2.2).
    pub fn advance_baseline_entries(
        &self,
        workspace_copy_id: &WorkspaceCopyId,
        repo_id: &RepoId,
        confirmed_entries: &BTreeMap<String, Option<ManifestEntry>>,
        new_snapshot_id: SnapshotId,
        git_commit_oid: Option<String>,
        captured_at_ms: u64,
    ) -> Result<SyncBaseline, CoreError> {
        let existing = self.load_baseline(workspace_copy_id, repo_id)?;
        let mut map: BTreeMap<String, ManifestEntry> = existing
            .as_ref()
            .map(|b| {
                b.entries
                    .iter()
                    .map(|e| (e.rel_path.clone(), e.clone()))
                    .collect()
            })
            .unwrap_or_default();

        for (rel, maybe_entry) in confirmed_entries {
            match maybe_entry {
                Some(entry) => {
                    map.insert(rel.clone(), entry.clone());
                }
                None => {
                    map.remove(rel);
                }
            }
        }

        let updated = SyncBaseline {
            snapshot_id: new_snapshot_id,
            workspace_copy_id: workspace_copy_id.clone(),
            repo_id: repo_id.clone(),
            captured_at_ms,
            git_commit_oid: git_commit_oid.or_else(|| existing.and_then(|b| b.git_commit_oid)),
            entries: map.into_values().collect(),
        };
        self.save_baseline(&updated)?;
        Ok(updated)
    }
}

fn validate_safe_id(raw: &str, label: &str) -> Result<(), CoreError> {
    if raw.trim().is_empty()
        || raw.len() > 128
        || !raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        || raw.contains("..")
    {
        return Err(CoreError::bad_request(format!("非法的 {label}：{raw}")));
    }
    Ok(())
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Tmp(PathBuf);
    impl Tmp {
        fn new(tag: &str) -> Self {
            let n = SNAP_SEQ.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!("helm-sync-snap-{tag}-{}-{n}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn snapshot_capture_materialize_diff_and_selective_baseline_advance_without_git() {
        let tmp = Tmp::new("roundtrip");
        let ledger = FileSnapshotLedger::open(tmp.0.join("state")).unwrap();
        let src = tmp.0.join("plain_folder");
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("a.txt"), "alpha\n").unwrap();
        fs::write(src.join("b.txt"), "beta\n").unwrap();
        fs::write(src.join("run.sh"), "#!/bin/sh\necho ok\n").unwrap();
        fs::set_permissions(src.join("run.sh"), fs::Permissions::from_mode(0o755)).unwrap();

        let snap1 = ledger
            .capture_selected_snapshot(
                &src,
                "S1",
                &["a.txt".into(), "run.sh".into()],
                &ScanOptions::default(),
            )
            .unwrap();
        assert_eq!(snap1.entries.len(), 2);
        assert!(!snap1.entries.contains_key("b.txt"));

        // Materialize into independent task folder; original stays untouched; zero `.git`.
        let task = tmp.0.join("task_copy");
        let written = ledger.materialize_snapshot(&snap1.snapshot_id, &task).unwrap();
        assert_eq!(written.len(), 2);
        assert!(!task.join(".git").exists());
        assert!(!src.join(".git").exists());
        assert_eq!(fs::read_to_string(task.join("a.txt")).unwrap(), "alpha\n");
        let mode = fs::metadata(task.join("run.sh")).unwrap().permissions().mode();
        assert_ne!(mode & 0o111, 0);

        // Edit task copy and capture end snapshot -> diff shows modified + added.
        fs::write(task.join("a.txt"), "alpha v2\n").unwrap();
        fs::write(task.join("c.txt"), "gamma\n").unwrap();
        let snap2 = ledger
            .capture_snapshot(&task, "S2", &ScanOptions::default())
            .unwrap();
        let diffs = ledger
            .diff_snapshots(&snap1.snapshot_id, &snap2.snapshot_id)
            .unwrap();
        assert_eq!(diffs.len(), 2);
        assert!(diffs.iter().any(|d| d.rel_path == "a.txt" && d.status == "modified"));
        assert!(diffs.iter().any(|d| d.rel_path == "c.txt" && d.status == "added"));

        // Selective baseline advance only updates `a.txt`, leaving `run.sh` as S1 and `c.txt` absent.
        let copy_id = WorkspaceCopyId::from("copy-1");
        let repo_id = RepoId::from("docs");
        ledger
            .save_baseline(&SyncBaseline {
                snapshot_id: snap1.snapshot_id.clone(),
                workspace_copy_id: copy_id.clone(),
                repo_id: repo_id.clone(),
                captured_at_ms: 1,
                git_commit_oid: None,
                entries: snap1.entries.values().cloned().collect(),
            })
            .unwrap();
        let mut confirmed = BTreeMap::new();
        confirmed.insert("a.txt".to_owned(), snap2.entries.get("a.txt").cloned());
        let b2 = ledger
            .advance_baseline_entries(
                &copy_id,
                &repo_id,
                &confirmed,
                snap2.snapshot_id.clone(),
                None,
                2,
            )
            .unwrap();
        let map: BTreeMap<_, _> = b2.entries.into_iter().map(|e| (e.rel_path.clone(), e)).collect();
        assert_eq!(map["a.txt"].sha256, snap2.entries["a.txt"].sha256);
        assert_eq!(map["run.sh"].sha256, snap1.entries["run.sh"].sha256);
        assert!(!map.contains_key("c.txt"));
    }
}
