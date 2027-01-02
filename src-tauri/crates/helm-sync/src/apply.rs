//! Staged atomic file apply, target-side restore points, and persistent batch
//! recovery journal (M3 & M4, zero `git` dependency).
//!
//! Guarantees (§2.2):
//! 1. Refuses apply while target copy has an active write run (`active_write_blocked`).
//! 2. Re-verifies target manifest revision BEFORE writing — any drift since preview
//!    aborts cleanly with error code `"stalePreview"` (never applies stale decisions).
//! 3. Creates a target-side `SyncRestorePoint` backed by `FileSnapshotLedger` before
//!    modifying a single target file.
//! 4. Stages all incoming payloads into a temporary staging dir, verifies every SHA-256
//!    digest, writes a persistent batch recovery journal, and atomically replaces files
//!    one by one.
//! 5. If interrupted mid-batch, leaves the batch journal marked `interrupted` so callers
//!    can inspect, recover (`recover_interrupted_batch`), or roll back to the restore point.
//! 6. Never marks incomplete transfers as consistent; returns exact `confirmed_entries` so
//!    baseline `B` advances ONLY for confirmed-matching files.

use std::collections::{BTreeMap, HashMap};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use helm_core::headless_ops::{sha256_hex, write_file_atomic_mode};
use helm_core::protocol::{
    CoreError, ManifestEntry, ManifestEntryKind, RepoId, RequestId, RequestReceipt,
    RequestReceiptStatus, RestorePointId, SnapshotId, SyncApplyResult, SyncRestorePoint,
    WorkspaceCopyId,
};
use serde::{Deserialize, Serialize};

use crate::manifest::{compute_revision, normalize_rel_path, scan_directory, ScanOptions};
use crate::snapshot::{now_ms, FileSnapshotLedger};

static BATCH_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedFilePayload {
    pub repo_id: RepoId,
    pub rel_path: String,
    /// `Some(bytes)` for write/replace; `None` with `is_delete = true` for deletion.
    pub content: Option<Vec<u8>>,
    pub sha256: Option<String>,
    pub executable: bool,
    pub is_delete: bool,
    /// Optional alternate destination path when user chose `SaveCopy`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub save_copy_rel_path: Option<String>,
}

#[derive(Debug, Clone)]
pub struct StagedBatchRequest {
    pub request_id: RequestId,
    pub workspace_copy_id: WorkspaceCopyId,
    /// `"local"` or `"remote"`
    pub target_side: String,
    pub target_roots: HashMap<RepoId, PathBuf>,
    /// Expected deterministic revision of the target before writing; `None` skips revision check
    /// (only for initial materialization of a brand-new empty directory).
    pub expected_target_revision: Option<String>,
    pub active_write_blocked: bool,
    pub payloads: Vec<StagedFilePayload>,
    pub create_restore_point: bool,
    pub restore_label: String,
    pub scan_options: ScanOptions,
    /// Optional deterministic test fault-injection: fail after applying `N` files
    /// (leaves batch journal in `"interrupted"` state for M4/M5 recovery testing).
    pub fail_after_applied_files: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedBatchOutcome {
    pub result: SyncApplyResult,
    pub new_target_revision: String,
    /// Exact per-repo entries confirmed written/deleted on target so callers only
    /// advance baseline `B` for confirmed paths.
    pub confirmed_by_repo: HashMap<RepoId, BTreeMap<String, Option<ManifestEntry>>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredRestoreEntry {
    pub repo_id: RepoId,
    pub rel_path: String,
    pub existed_before: bool,
    pub blob_sha256: Option<String>,
    pub executable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredRestorePoint {
    meta: SyncRestorePoint,
    entries: Vec<StoredRestoreEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchJournal {
    pub batch_id: String,
    pub request_id: RequestId,
    pub workspace_copy_id: WorkspaceCopyId,
    pub side: String,
    pub restore_point_id: Option<RestorePointId>,
    pub status: String, // "staging" | "applying" | "completed" | "interrupted" | "rolledBack"
    pub planned_paths: Vec<String>,
    pub completed_paths: Vec<String>,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone)]
pub struct ApplyEngine {
    state_dir: PathBuf,
    ledger: FileSnapshotLedger,
}

impl ApplyEngine {
    pub fn open(state_dir: PathBuf) -> Result<Self, CoreError> {
        let ledger = FileSnapshotLedger::open(state_dir.clone())?;
        fs::create_dir_all(state_dir.join("restore_points"))
            .map_err(|e| CoreError::io(e.to_string()))?;
        fs::create_dir_all(state_dir.join("journals"))
            .map_err(|e| CoreError::io(e.to_string()))?;
        fs::create_dir_all(state_dir.join("staging"))
            .map_err(|e| CoreError::io(e.to_string()))?;
        Ok(Self { state_dir, ledger })
    }

    pub fn ledger(&self) -> &FileSnapshotLedger {
        &self.ledger
    }

    fn restore_point_path(&self, id: &RestorePointId) -> Result<PathBuf, CoreError> {
        if id.is_empty() || id.as_str().contains('/') || id.as_str().contains("..") {
            return Err(CoreError::bad_request(format!("无效的恢复点 ID：{id}")));
        }
        Ok(self
            .state_dir
            .join("restore_points")
            .join(format!("{}.json", id.as_str())))
    }

    fn journal_path(&self, batch_id: &str) -> PathBuf {
        self.state_dir
            .join("journals")
            .join(format!("{batch_id}.json"))
    }

    fn write_journal(&self, journal: &BatchJournal) -> Result<(), CoreError> {
        let bytes = serde_json::to_vec_pretty(journal)
            .map_err(|e| CoreError::io(e.to_string()))?;
        write_file_atomic_mode(&self.journal_path(&journal.batch_id), &bytes, 0o600)
    }

    fn save_restore_point(&self, rp: &StoredRestorePoint) -> Result<(), CoreError> {
        let path = self.restore_point_path(&rp.meta.restore_point_id)?;
        let bytes = serde_json::to_vec_pretty(rp).map_err(|e| CoreError::io(e.to_string()))?;
        write_file_atomic_mode(&path, &bytes, 0o600)
    }

    fn load_restore_point(
        &self,
        id: &RestorePointId,
    ) -> Result<Option<StoredRestorePoint>, CoreError> {
        let path = self.restore_point_path(id)?;
        match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(|e| CoreError::io(format!("解析恢复点失败：{e}"))),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(CoreError::io(format!("读取恢复点失败：{e}"))),
        }
    }

    /// Computes combined deterministic revision across `target_roots`, identical to `diff.rs`.
    pub fn compute_combined_revision(
        target_roots: &HashMap<RepoId, PathBuf>,
        opts: &ScanOptions,
    ) -> Result<String, CoreError> {
        let mut combined = BTreeMap::new();
        let mut sorted: Vec<(&RepoId, &PathBuf)> = target_roots.iter().collect();
        sorted.sort_by(|a, b| a.0.cmp(b.0));
        for (repo_id, root) in sorted {
            let scanned = scan_directory(root, opts)?;
            for (k, v) in scanned.entries {
                combined.insert(format!("{}:{}", repo_id.as_str(), k), v);
            }
        }
        Ok(compute_revision(&combined, None))
    }

    /// Executes a staged, verified, atomic sync batch onto the target side.
    pub fn apply_staged_batch(
        &self,
        req: &StagedBatchRequest,
    ) -> Result<StagedBatchOutcome, CoreError> {
        if req.active_write_blocked {
            return Err(CoreError::forbidden(
                "目标任务副本正在运行或已锁定输入，禁止写入文件",
            ));
        }

        // 1. Pre-apply target revision re-verification (§2.2).
        if let Some(expected_rev) = &req.expected_target_revision {
            let current_rev =
                Self::compute_combined_revision(&req.target_roots, &req.scan_options)?;
            if &current_rev != expected_rev {
                return Err(CoreError::new(
                    "stalePreview",
                    "预览后目标目录已发生变化，已中止写入；请刷新预览重新确认",
                ));
            }
        }

        // Validate every payload & verify SHA-256 before touching disk.
        let mut normalized_payloads: Vec<(StagedFilePayload, String, PathBuf)> =
            Vec::with_capacity(req.payloads.len());
        for p in &req.payloads {
            let root = req.target_roots.get(&p.repo_id).ok_or_else(|| {
                CoreError::bad_request(format!("未找到仓库 {} 的目标目录", p.repo_id))
            })?;
            let dest_rel = match &p.save_copy_rel_path {
                Some(alt) => normalize_rel_path(alt)?,
                None => normalize_rel_path(&p.rel_path)?,
            };
            if p.save_copy_rel_path.is_some() && p.is_delete {
                return Err(CoreError::bad_request(format!(
                    "另存副本 {} 不能作为删除操作应用",
                    dest_rel
                )));
            }
            let dest_abs = root.join(&dest_rel);
            if p.save_copy_rel_path.is_some() {
                match fs::symlink_metadata(&dest_abs) {
                    Ok(_) => {
                        return Err(CoreError::bad_request(format!(
                            "另存目标 {} 已存在，未覆盖现有文件",
                            dest_rel
                        )))
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                    Err(err) => {
                        return Err(CoreError::io(format!(
                            "无法校验另存目标 {}：{}",
                            dest_rel, err
                        )))
                    }
                }
            }
            if !p.is_delete {
                let bytes = p.content.as_ref().ok_or_else(|| {
                    CoreError::bad_request(format!("待写入文件 {dest_rel} 缺少内容"))
                })?;
                if let Some(expected_sha) = &p.sha256 {
                    let actual = sha256_hex(bytes);
                    if &actual != expected_sha {
                        return Err(CoreError::bad_request(format!(
                            "文件 {dest_rel} 传输校验失败（SHA-256 不匹配）"
                        )));
                    }
                }
            }
            normalized_payloads.push((p.clone(), dest_rel, dest_abs));
        }

        let seq = BATCH_SEQ.fetch_add(1, Ordering::Relaxed);
        let ts = now_ms();
        let batch_id = format!("batch-{ts}-{}-{seq}", std::process::id());

        // 2. Stage incoming files into temporary staging directory and verify digests on disk.
        let stage_dir = self.state_dir.join("staging").join(&batch_id);
        fs::create_dir_all(&stage_dir).map_err(|e| CoreError::io(e.to_string()))?;
        struct StageCleanup(PathBuf);
        impl Drop for StageCleanup {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let _stage_cleanup = StageCleanup(stage_dir.clone());

        let mut staged_paths: Vec<Option<PathBuf>> = Vec::with_capacity(normalized_payloads.len());
        for (idx, (payload, dest_rel, _)) in normalized_payloads.iter().enumerate() {
            if payload.is_delete {
                staged_paths.push(None);
                continue;
            }
            let bytes = payload.content.as_ref().unwrap();
            let staged_file = stage_dir.join(format!("{idx}.staged"));
            let mode = if payload.executable { 0o755 } else { 0o644 };
            let mut f = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(mode)
                .open(&staged_file)
                .map_err(|e| CoreError::io(format!("暂存文件 {dest_rel} 失败：{e}")))?;
            f.write_all(bytes)
                .and_then(|_| f.sync_all())
                .map_err(|e| CoreError::io(format!("写入暂存文件 {dest_rel} 失败：{e}")))?;
            drop(f);
            // Re-read & verify SHA-256 of staged file before atomic replace.
            let verify_bytes = fs::read(&staged_file)
                .map_err(|e| CoreError::io(format!("校验暂存文件失败：{e}")))?;
            let actual_sha = sha256_hex(&verify_bytes);
            if let Some(expected) = &payload.sha256 {
                if &actual_sha != expected {
                    return Err(CoreError::io(format!("暂存文件 {dest_rel} 摘要校验失败")));
                }
            }
            staged_paths.push(Some(staged_file));
        }

        // 3. Create target-side restore point BEFORE mutating target files.
        let mut stored_rp: Option<StoredRestorePoint> = None;
        if req.create_restore_point {
            let rp_id = RestorePointId::new(format!("rp-{ts}-{}-{seq}", std::process::id()));
            let mut rp_entries = Vec::with_capacity(normalized_payloads.len());
            let mut rp_paths = Vec::with_capacity(normalized_payloads.len());
            for (payload, dest_rel, dest_abs) in &normalized_payloads {
                rp_paths.push(dest_rel.clone());
                if dest_abs.is_file() {
                    let prev_bytes = fs::read(dest_abs).map_err(|e| {
                        CoreError::io(format!("备份目标文件 {dest_rel} 失败：{e}"))
                    })?;
                    let prev_sha = self.ledger.put_blob(&prev_bytes)?;
                    let prev_exec = fs::metadata(dest_abs)
                        .map(|m| (m.permissions().mode() & 0o111) != 0)
                        .unwrap_or(false);
                    rp_entries.push(StoredRestoreEntry {
                        repo_id: payload.repo_id.clone(),
                        rel_path: dest_rel.clone(),
                        existed_before: true,
                        blob_sha256: Some(prev_sha),
                        executable: prev_exec,
                    });
                } else {
                    rp_entries.push(StoredRestoreEntry {
                        repo_id: payload.repo_id.clone(),
                        rel_path: dest_rel.clone(),
                        existed_before: false,
                        blob_sha256: None,
                        executable: false,
                    });
                }
            }
            let rp = StoredRestorePoint {
                meta: SyncRestorePoint {
                    restore_point_id: rp_id,
                    workspace_copy_id: req.workspace_copy_id.clone(),
                    side: req.target_side.clone(),
                    created_at_ms: ts,
                    label: req.restore_label.clone(),
                    file_count: rp_entries.len() as u32,
                    batch_status: "interrupted".to_owned(),
                    paths: rp_paths,
                },
                entries: rp_entries,
            };
            self.save_restore_point(&rp)?;
            stored_rp = Some(rp);
        }

        // 4. Write batch recovery journal before replacing files.
        let planned_paths: Vec<String> = normalized_payloads
            .iter()
            .map(|(_, rel, _)| rel.clone())
            .collect();
        let mut journal = BatchJournal {
            batch_id: batch_id.clone(),
            request_id: req.request_id.clone(),
            workspace_copy_id: req.workspace_copy_id.clone(),
            side: req.target_side.clone(),
            restore_point_id: stored_rp.as_ref().map(|r| r.meta.restore_point_id.clone()),
            status: "applying".to_owned(),
            planned_paths,
            completed_paths: Vec::new(),
            created_at_ms: ts,
            updated_at_ms: ts,
        };
        self.write_journal(&journal)?;

        // 5. Atomically replace/delete target files one by one.
        let mut applied_paths = Vec::new();
        let mut deleted_paths = Vec::new();
        let mut confirmed_by_repo: HashMap<RepoId, BTreeMap<String, Option<ManifestEntry>>> =
            HashMap::new();

        for (idx, (payload, dest_rel, dest_abs)) in normalized_payloads.iter().enumerate() {
            if let Some(fail_at) = req.fail_after_applied_files {
                if idx >= fail_at {
                    journal.status = "interrupted".to_owned();
                    journal.updated_at_ms = now_ms();
                    self.write_journal(&journal)?;
                    if let Some(ref mut rp) = stored_rp {
                        rp.meta.batch_status = "interrupted".to_owned();
                        self.save_restore_point(rp)?;
                    }
                    return Err(CoreError::new(
                        "batchInterrupted",
                        format!(
                            "同步批次在写入第 {} 个文件（{}）前中断，可通过恢复点恢复",
                            idx + 1,
                            dest_rel
                        ),
                    ));
                }
            }

            if payload.is_delete {
                if dest_abs.exists() {
                    fs::remove_file(dest_abs).map_err(|e| {
                        journal.status = "interrupted".to_owned();
                        journal.updated_at_ms = now_ms();
                        let _ = self.write_journal(&journal);
                        CoreError::io(format!("删除目标文件 {dest_rel} 失败：{e}"))
                    })?;
                }
                deleted_paths.push(dest_rel.clone());
                confirmed_by_repo
                    .entry(payload.repo_id.clone())
                    .or_default()
                    .insert(payload.rel_path.clone(), None);
            } else {
                let staged = staged_paths[idx].as_ref().unwrap();
                let bytes = fs::read(staged).map_err(|e| CoreError::io(e.to_string()))?;
                let mode = if payload.executable { 0o755 } else { 0o644 };
                write_file_atomic_mode(dest_abs, &bytes, mode).map_err(|e| {
                    journal.status = "interrupted".to_owned();
                    journal.updated_at_ms = now_ms();
                    let _ = self.write_journal(&journal);
                    e
                })?;
                let _ = fs::set_permissions(dest_abs, fs::Permissions::from_mode(mode));
                let sha = sha256_hex(&bytes);
                applied_paths.push(dest_rel.clone());
                // Only advance baseline for in-place writes (SaveCopy writes to an alternate path
                // so the conflicting original path stays unresolved until confirmed).
                if payload.save_copy_rel_path.is_none() {
                    confirmed_by_repo
                        .entry(payload.repo_id.clone())
                        .or_default()
                        .insert(
                            payload.rel_path.clone(),
                            Some(ManifestEntry {
                                rel_path: payload.rel_path.clone(),
                                kind: ManifestEntryKind::File,
                                size: bytes.len() as u64,
                                sha256: Some(sha),
                                executable: payload.executable,
                                symlink_target: None,
                                mtime_ms: now_ms(),
                            }),
                        );
                }
            }

            journal.completed_paths.push(dest_rel.clone());
            journal.updated_at_ms = now_ms();
            self.write_journal(&journal)?;
        }

        // 6. Mark journal & restore point completed.
        journal.status = "completed".to_owned();
        journal.updated_at_ms = now_ms();
        self.write_journal(&journal)?;
        if let Some(ref mut rp) = stored_rp {
            rp.meta.batch_status = "completed".to_owned();
            self.save_restore_point(rp)?;
        }

        let new_target_revision =
            Self::compute_combined_revision(&req.target_roots, &req.scan_options)?;
        let new_snap = SnapshotId::new(format!("sync-{batch_id}"));

        let receipt = RequestReceipt {
            request_id: req.request_id.clone(),
            status: RequestReceiptStatus::Confirmed,
            action: "syncApply".to_owned(),
            updated_at_ms: now_ms(),
            detail: Some(format!(
                "已写入 {} 个文件，删除 {} 个文件",
                applied_paths.len(),
                deleted_paths.len()
            )),
        };

        Ok(StagedBatchOutcome {
            result: SyncApplyResult {
                receipt,
                restore_point: stored_rp.map(|r| r.meta),
                applied_paths,
                deleted_paths,
                skipped_paths: Vec::new(),
                new_worktree_path: None,
                new_baseline_snapshot_id: Some(new_snap),
                stale_detected: Some(false),
                warnings: Vec::new(),
            },
            new_target_revision,
            confirmed_by_repo,
        })
    }

    /// Lists all restore points belonging to `workspace_copy_id`, newest first.
    pub fn list_restore_points(
        &self,
        workspace_copy_id: &WorkspaceCopyId,
    ) -> Result<Vec<SyncRestorePoint>, CoreError> {
        let dir = self.state_dir.join("restore_points");
        let mut list = Vec::new();
        let Ok(entries) = fs::read_dir(&dir) else {
            return Ok(list);
        };
        for entry in entries.flatten() {
            if entry.path().extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let Ok(bytes) = fs::read(entry.path()) else {
                continue;
            };
            let Ok(stored) = serde_json::from_slice::<StoredRestorePoint>(&bytes) else {
                continue;
            };
            if &stored.meta.workspace_copy_id == workspace_copy_id {
                list.push(stored.meta);
            }
        }
        list.sort_by(|a, b| b.created_at_ms.cmp(&a.created_at_ms));
        Ok(list)
    }

    /// Previews what restoring `restore_point_id` will restore or remove without modifying disk.
    pub fn preview_restore_point(
        &self,
        restore_point_id: &RestorePointId,
    ) -> Result<(Vec<String>, Vec<String>), CoreError> {
        let stored = self
            .load_restore_point(restore_point_id)?
            .ok_or_else(|| CoreError::bad_request(format!("未找到恢复点：{restore_point_id}")))?;
        let mut to_restore = Vec::new();
        let mut to_remove = Vec::new();
        for entry in &stored.entries {
            if entry.existed_before {
                to_restore.push(entry.rel_path.clone());
            } else {
                to_remove.push(entry.rel_path.clone());
            }
        }
        Ok((to_restore, to_remove))
    }

    /// Restores target files to their exact pre-write state recorded in `restore_point_id`.
    pub fn restore_from_point(
        &self,
        request_id: &RequestId,
        workspace_copy_id: &WorkspaceCopyId,
        restore_point_id: &RestorePointId,
        target_roots: &HashMap<RepoId, PathBuf>,
    ) -> Result<SyncApplyResult, CoreError> {
        let mut stored = self
            .load_restore_point(restore_point_id)?
            .ok_or_else(|| CoreError::bad_request(format!("未找到恢复点：{restore_point_id}")))?;
        if &stored.meta.workspace_copy_id != workspace_copy_id {
            return Err(CoreError::forbidden("恢复点不属于当前工作副本"));
        }

        let mut restored_paths = Vec::new();
        let mut removed_paths = Vec::new();
        let mut warnings = Vec::new();

        for entry in &stored.entries {
            let Some(root) = target_roots.get(&entry.repo_id) else {
                warnings.push(format!("未找到仓库 {} 的目标目录，跳过 {}", entry.repo_id, entry.rel_path));
                continue;
            };
            let rel = normalize_rel_path(&entry.rel_path)?;
            let dest = root.join(&rel);
            if entry.existed_before {
                let sha = entry
                    .blob_sha256
                    .as_deref()
                    .ok_or_else(|| CoreError::io(format!("恢复点缺少文件 {rel} 的内容摘要")))?;
                let bytes = self
                    .ledger
                    .read_blob(sha)?
                    .ok_or_else(|| CoreError::io(format!("恢复点对象缺失：{rel}")))?;
                let mode = if entry.executable { 0o755 } else { 0o644 };
                write_file_atomic_mode(&dest, &bytes, mode)?;
                let _ = fs::set_permissions(&dest, fs::Permissions::from_mode(mode));
                restored_paths.push(rel);
            } else if dest.exists() {
                fs::remove_file(&dest).map_err(|e| {
                    CoreError::io(format!("恢复时移除新增文件 {rel} 失败：{e}"))
                })?;
                removed_paths.push(rel);
            }
        }

        stored.meta.batch_status = "restored".to_owned();
        self.save_restore_point(&stored)?;

        Ok(SyncApplyResult {
            receipt: RequestReceipt {
                request_id: request_id.clone(),
                status: RequestReceiptStatus::Confirmed,
                action: "syncRestore".to_owned(),
                updated_at_ms: now_ms(),
                detail: Some(format!(
                    "已从恢复点还原 {} 个文件，移除 {} 个新增文件",
                    restored_paths.len(),
                    removed_paths.len()
                )),
            },
            restore_point: Some(stored.meta),
            applied_paths: restored_paths,
            deleted_paths: removed_paths,
            skipped_paths: Vec::new(),
            new_worktree_path: None,
            new_baseline_snapshot_id: None,
            stale_detected: Some(false),
            warnings,
        })
    }

    /// Lists any interrupted batch journals for `workspace_copy_id`.
    pub fn find_interrupted_batches(
        &self,
        workspace_copy_id: &WorkspaceCopyId,
    ) -> Result<Vec<BatchJournal>, CoreError> {
        let dir = self.state_dir.join("journals");
        let mut out = Vec::new();
        let Ok(entries) = fs::read_dir(&dir) else {
            return Ok(out);
        };
        for entry in entries.flatten() {
            if entry.path().extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let Ok(bytes) = fs::read(entry.path()) else {
                continue;
            };
            let Ok(journal) = serde_json::from_slice::<BatchJournal>(&bytes) else {
                continue;
            };
            if &journal.workspace_copy_id == workspace_copy_id
                && matches!(journal.status.as_str(), "interrupted" | "applying")
            {
                out.push(journal);
            }
        }
        out.sort_by(|a, b| b.updated_at_ms.cmp(&a.updated_at_ms));
        Ok(out)
    }

    /// Recovers the latest interrupted batch by rolling back via its persisted restore point
    /// and marking the journal `rolledBack`.
    pub fn recover_interrupted_batch(
        &self,
        request_id: &RequestId,
        workspace_copy_id: &WorkspaceCopyId,
        target_roots: &HashMap<RepoId, PathBuf>,
    ) -> Result<Option<SyncApplyResult>, CoreError> {
        let interrupted = self.find_interrupted_batches(workspace_copy_id)?;
        let Some(mut journal) = interrupted.into_iter().next() else {
            return Ok(None);
        };
        let Some(rp_id) = journal.restore_point_id.clone() else {
            return Err(CoreError::io("中断批次没有关联的恢复点，无法自动回滚"));
        };
        let result = self.restore_from_point(request_id, workspace_copy_id, &rp_id, target_roots)?;
        journal.status = "rolledBack".to_owned();
        journal.updated_at_ms = now_ms();
        self.write_journal(&journal)?;
        Ok(Some(result))
    }
}
