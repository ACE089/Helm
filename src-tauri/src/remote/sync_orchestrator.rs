//! Mac-side bidirectional sync orchestrator bridging `helm-sync` locally and
//! `helm-host`'s `sync.*` RPC primitives over SSH (`SshBridgeConnection`).
//!
//! Covers M3 (Git single-repo + depth-2 multi-repo, Git bundles + disk draft overlay,
//! separate `taskDiff`/`commitDiff`/`pushDiff`, Worktree open + duplicate-import guard)
//! and M4 (pure non-Git snapshot compare/3-way merge/apply/restore without `.git`).

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::PathBuf;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::json;

use helm_core::headless_ops::{resolve_git_bin, sha256_hex};
use helm_core::protocol::{
    CoreError, GitBundlePlan, ManifestEntry, RepoId, RequestId, RequestReceipt,
    RequestReceiptStatus, RestorePointId, SnapshotId, SyncApplyRequest, SyncApplyResult,
    SyncBaseline, SyncComparison, SyncDiffBreakdown, SyncDiffItem, SyncDirection,
    SyncOpenWorktreeRequest, SyncOpenWorktreeResult, SyncPreviewRequest, SyncPreviewResult,
    SyncResolutionAction, SyncResolveConflictRequest, SyncRestorePoint, WorkspaceCopy,
    WorkspaceCopyId, WorkspaceRepoMapping,
};
use helm_sync::{
    build_sync_preview, compare_workspace, compute_git_bundle_plan, compute_git_diff_accounting,
    export_unpushed_bundle, open_in_local_worktree, resolve_conflict_item, scan_directory,
    ApplyEngine, CompareOptions, DuplicateImportGuard, FileSnapshotLedger, FsBlobReader,
    ExclusionKind, GitBundleTransfer, LedgerBlobReader, ManifestWarning, MemoryBlobReader,
    RepoCompareInput, ScanOptions, ScannedManifest, StagedBatchRequest, StagedFilePayload,
};

use super::registry::now_ms;
use super::ssh_transport::SshBridgeConnection;

// ---------------------------------------------------------------------------
// Wire shapes for `helm-host` `sync.*` RPCs (frozen per board #30 & #38)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteScanResponse {
    revision: String,
    #[serde(default)]
    entries: Vec<ManifestEntry>,
    #[serde(default)]
    excluded_warnings: Vec<String>,
    #[serde(default)]
    excluded_paths: Vec<String>,
    #[serde(default)]
    excluded_count: u32,
    #[serde(default)]
    active_write_blocked: bool,
    #[serde(default)]
    git_head: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    git_remote: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteBlobEntry {
    rel_path: String,
    #[serde(default)]
    content_base64: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    sha256: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    executable: bool,
    #[serde(default)]
    exists: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteReadBlobsResponse {
    #[serde(default)]
    blobs: Vec<RemoteBlobEntry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RemoteStageWrite {
    rel_path: String,
    content_base64: String,
    sha256: String,
    executable: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteStageApplyResponse {
    receipt: RequestReceipt,
    #[serde(default)]
    restore_point: Option<SyncRestorePoint>,
    #[serde(default)]
    applied_paths: Vec<String>,
    #[serde(default)]
    deleted_paths: Vec<String>,
    #[serde(default)]
    #[allow(dead_code)]
    new_remote_revision: Option<String>,
    #[serde(default)]
    stale_detected: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteExportBundleResponse {
    bundle_base64: String,
    sha256: String,
    commit_count: u32,
    head_oid: String,
}

pub struct SyncOrchestrator {
    state_dir: PathBuf,
}

impl SyncOrchestrator {
    pub fn new(state_dir: PathBuf) -> Self {
        Self { state_dir }
    }

    fn ledger(&self) -> Result<FileSnapshotLedger, CoreError> {
        FileSnapshotLedger::open(self.state_dir.join("ledger"))
    }

    fn apply_engine(&self) -> Result<ApplyEngine, CoreError> {
        ApplyEngine::open(self.state_dir.join("apply"))
    }

    fn duplicate_guard(&self) -> Result<DuplicateImportGuard, CoreError> {
        DuplicateImportGuard::open(self.state_dir.join("imports"))
    }

    fn local_repo_root(ws: &WorkspaceCopy, repo: &WorkspaceRepoMapping) -> Option<PathBuf> {
        if let Some(abs) = repo.local_abs_path.as_deref().filter(|s| !s.is_empty()) {
            return Some(PathBuf::from(abs));
        }
        let local_root = ws.local_root_path.as_deref().filter(|s| !s.is_empty())?;
        let base = PathBuf::from(local_root);
        if repo.rel_path.is_empty() || repo.rel_path == "." {
            Some(base)
        } else {
            Some(base.join(&repo.rel_path))
        }
    }

    async fn fetch_remote_scan(
        conn: &SshBridgeConnection,
        ws_id: &WorkspaceCopyId,
        repo_id: &RepoId,
    ) -> Result<RemoteScanResponse, CoreError> {
        let val = conn
            .request(
                "sync.scan_manifest",
                json!({ "workspaceCopyId": ws_id, "repoId": repo_id }),
            )
            .await?;
        serde_json::from_value(val)
            .map_err(|e| CoreError::io(format!("解析远端清单失败：{e}")))
    }

    async fn fetch_remote_baseline(
        conn: &SshBridgeConnection,
        ws_id: &WorkspaceCopyId,
        repo_id: &RepoId,
    ) -> Result<Option<SyncBaseline>, CoreError> {
        let val = conn
            .request(
                "sync.get_baseline",
                json!({ "workspaceCopyId": ws_id, "repoId": repo_id }),
            )
            .await?;
        serde_json::from_value(val)
            .map_err(|e| CoreError::io(format!("解析远端基线失败：{e}")))
    }

    async fn fetch_remote_blobs(
        conn: &SshBridgeConnection,
        ws_id: &WorkspaceCopyId,
        repo_id: &RepoId,
        paths: &[String],
        snapshot_id: Option<&SnapshotId>,
    ) -> Result<HashMap<String, (Vec<u8>, bool)>, CoreError> {
        if paths.is_empty() {
            return Ok(HashMap::new());
        }
        let val = conn
            .request(
                "sync.read_blobs",
                json!({
                    "workspaceCopyId": ws_id,
                    "repoId": repo_id,
                    "paths": paths,
                    "snapshotId": snapshot_id,
                }),
            )
            .await?;
        let resp: RemoteReadBlobsResponse = serde_json::from_value(val)
            .map_err(|e| CoreError::io(format!("解析远端文件内容失败：{e}")))?;
        let mut map = HashMap::new();
        for blob in resp.blobs {
            if blob.exists {
                if let Some(b64) = blob.content_base64 {
                    let bytes = B64
                        .decode(b64.as_bytes())
                        .map_err(|e| CoreError::io(format!("解码远端文件内容失败：{e}")))?;
                    map.insert(blob.rel_path, (bytes, blob.executable));
                }
            }
        }
        Ok(map)
    }

    pub async fn compare(
        &self,
        conn: &SshBridgeConnection,
        ws: &WorkspaceCopy,
        direction: SyncDirection,
    ) -> Result<SyncComparison, CoreError> {
        let (cmp, _) = self.compare_internal(conn, ws, direction).await?;
        Ok(cmp)
    }

    async fn compare_internal(
        &self,
        conn: &SshBridgeConnection,
        ws: &WorkspaceCopy,
        direction: SyncDirection,
    ) -> Result<(SyncComparison, HashMap<String, String>), CoreError> {
        let ledger = self.ledger()?;
        let scan_opts = ScanOptions::default();
        let git_bin = resolve_git_bin(None);

        struct PreparedRepo {
            repo: WorkspaceRepoMapping,
            local_manifest: ScannedManifest,
            remote_manifest: ScannedManifest,
            baseline: Option<SyncBaseline>,
            remote_mem_blobs: MemoryBlobReader,
            base_mem_blobs: Option<MemoryBlobReader>,
            local_fs_blobs: FsBlobReader,
        }

        let mut prepared = Vec::new();
        let mut remote_revs: HashMap<String, String> = HashMap::new();
        let mut active_write_blocked = ws.active_write_run_id.is_some() || ws.input_pinned;
        let mut remote_excluded_warnings = Vec::new();
        let mut bundle_plans: Vec<GitBundlePlan> = Vec::new();
        let mut computed_git_accounting = false;
        let mut agg_task = SyncDiffBreakdown {
            label: "本次任务改动".to_owned(),
            ..Default::default()
        };
        let mut agg_commit = SyncDiffBreakdown {
            label: "拟提交范围".to_owned(),
            ..Default::default()
        };
        let mut agg_push = SyncDiffBreakdown {
            label: "准备推送范围".to_owned(),
            ..Default::default()
        };
        let mut first_baseline_snapshot_id: Option<SnapshotId> = ws.origin_snapshot_id.clone();

        for repo in &ws.repos {
            let local_root = Self::local_repo_root(ws, repo).ok_or_else(|| {
                CoreError::bad_request(format!(
                    "工作区「{}」未关联本机路径，无法执行双向对比",
                    ws.project_name
                ))
            })?;
            let local_manifest = if local_root.is_dir() {
                scan_directory(&local_root, &scan_opts)?
            } else {
                ScannedManifest {
                    root: local_root.clone(),
                    entries: BTreeMap::new(),
                    excluded_count: 0,
                    excluded_categories: Vec::new(),
                    warnings: Vec::new(),
                    revision: sha256_hex(b"empty-local"),
                }
            };

            let remote_scan =
                Self::fetch_remote_scan(conn, &ws.workspace_copy_id, &repo.repo_id).await?;
            remote_revs.insert(repo.repo_id.0.clone(), remote_scan.revision.clone());
            if remote_scan.active_write_blocked {
                active_write_blocked = true;
            }
            remote_excluded_warnings.extend(remote_scan.excluded_warnings.clone());

            let mut remote_entries = BTreeMap::new();
            for entry in remote_scan.entries {
                remote_entries.insert(entry.rel_path.clone(), entry);
            }
            let remote_manifest = ScannedManifest {
                root: PathBuf::from(&repo.remote_abs_path),
                entries: remote_entries,
                excluded_count: remote_scan.excluded_count,
                excluded_categories: Vec::new(),
                warnings: remote_scan
                    .excluded_paths
                    .into_iter()
                    .map(|rel_path| ManifestWarning {
                        rel_path,
                        kind: ExclusionKind::Ignored,
                        detail: "服务器端扫描已排除该路径".to_owned(),
                    })
                    .collect(),
                revision: remote_scan.revision.clone(),
            };

            // Load common baseline B (prefer Mac local ledger; fall back to remote daemon).
            let local_baseline = ledger.load_baseline(&ws.workspace_copy_id, &repo.repo_id)?;
            let baseline = match local_baseline {
                Some(b) => Some(b),
                None => {
                    let remote =
                        Self::fetch_remote_baseline(conn, &ws.workspace_copy_id, &repo.repo_id)
                            .await?;
                    if let Some(ref baseline) = remote {
                        ledger.save_baseline(baseline)?;
                    }
                    remote
                }
            };
            if first_baseline_snapshot_id.is_none() {
                first_baseline_snapshot_id = baseline.as_ref().map(|b| b.snapshot_id.clone());
            }

            // Fetch remote & baseline blobs needed for 3-way merge & conflict preview (capped at 2 MiB).
            let base_map: HashMap<&str, &ManifestEntry> = baseline
                .as_ref()
                .map(|b| b.entries.iter().map(|e| (e.rel_path.as_str(), e)).collect())
                .unwrap_or_default();
            let mut need_remote_paths = Vec::new();
            let mut need_base_paths = Vec::new();
            for (path, r_entry) in &remote_manifest.entries {
                if r_entry.size > 2 * 1024 * 1024 {
                    continue;
                }
                let l_hash = local_manifest
                    .entries
                    .get(path)
                    .and_then(|e| e.sha256.as_deref());
                let b_hash = base_map
                    .get(path.as_str())
                    .and_then(|e| e.sha256.as_deref());
                if r_entry.sha256.as_deref() != l_hash || r_entry.sha256.as_deref() != b_hash {
                    need_remote_paths.push(path.clone());
                }
            }
            if let Some(ref b) = baseline {
                for b_entry in &b.entries {
                    if b_entry.size > 2 * 1024 * 1024 {
                        continue;
                    }
                    let have_local_blob = b_entry
                        .sha256
                        .as_deref()
                        .and_then(|sha| ledger.read_blob(sha).ok().flatten())
                        .is_some();
                    if !have_local_blob {
                        let l_hash = local_manifest
                            .entries
                            .get(&b_entry.rel_path)
                            .and_then(|e| e.sha256.as_deref());
                        let r_hash = remote_manifest
                            .entries
                            .get(&b_entry.rel_path)
                            .and_then(|e| e.sha256.as_deref());
                        if l_hash != b_entry.sha256.as_deref()
                            || r_hash != b_entry.sha256.as_deref()
                        {
                            need_base_paths.push(b_entry.rel_path.clone());
                        }
                    }
                }
            }

            let remote_blobs = Self::fetch_remote_blobs(
                conn,
                &ws.workspace_copy_id,
                &repo.repo_id,
                &need_remote_paths,
                None,
            )
            .await?;

            let base_mem_blobs = if !need_base_paths.is_empty() {
                if let Some(ref b) = baseline {
                    let fetched = Self::fetch_remote_blobs(
                        conn,
                        &ws.workspace_copy_id,
                        &repo.repo_id,
                        &need_base_paths,
                        Some(&b.snapshot_id),
                    )
                    .await
                    .unwrap_or_default();
                    let mut mem = MemoryBlobReader::new();
                    for (p, (bytes, _exec)) in fetched {
                        let _ = ledger.put_blob(&bytes);
                        mem.insert_path(p, bytes);
                    }
                    Some(mem)
                } else {
                    None
                }
            } else {
                None
            };

            let mut remote_mem = MemoryBlobReader::new();
            for (p, (bytes, _exec)) in remote_blobs {
                remote_mem.insert_path(p, bytes);
            }

            // Git bundle plan + separate task/commit/push diff accounting (M3 only, skipped in M4).
            if ws.is_git && repo.is_git && local_root.join(".git").exists() {
                let remote_ref = repo
                    .baseline_commit
                    .as_deref()
                    .or(remote_scan.git_head.as_deref())
                    .or(repo.git_remote_name.as_deref().map(|_| "origin/HEAD"));
                let target_ref = format!("refs/helm/tasks/{}/base", ws.workspace_copy_id.as_str());
                if let Ok(Some(plan)) = compute_git_bundle_plan(
                    &git_bin,
                    &local_root,
                    &repo.repo_id,
                    &repo.name,
                    remote_ref,
                    &target_ref,
                )
                .await
                {
                    bundle_plans.push(plan);
                }
                if let Some(base_commit) = repo
                    .baseline_commit
                    .as_deref()
                    .or(remote_scan.git_head.as_deref())
                {
                    if let Ok((td, cd, pd)) = compute_git_diff_accounting(
                        &git_bin,
                        &local_root,
                        None,
                        base_commit,
                        repo.git_remote_name.as_deref().map(|_| "origin/HEAD"),
                    )
                    .await
                    {
                        computed_git_accounting = true;
                        agg_task.changed_files += td.changed_files;
                        agg_task.additions += td.additions;
                        agg_task.deletions += td.deletions;
                        agg_commit.changed_files += cd.changed_files;
                        agg_commit.additions += cd.additions;
                        agg_commit.deletions += cd.deletions;
                        agg_push.changed_files += pd.changed_files;
                        agg_push.additions += pd.additions;
                        agg_push.deletions += pd.deletions;
                        agg_push.commit_count = Some(
                            agg_push.commit_count.unwrap_or(0) + pd.commit_count.unwrap_or(0),
                        );
                    }
                }
            }

            prepared.push(PreparedRepo {
                repo: repo.clone(),
                local_manifest,
                remote_manifest,
                baseline,
                remote_mem_blobs: remote_mem,
                base_mem_blobs,
                local_fs_blobs: FsBlobReader::new(local_root),
            });
        }

        let ledger_reader = LedgerBlobReader::new(&ledger);
        let inputs: Vec<RepoCompareInput<'_>> = prepared
            .iter()
            .map(|p| RepoCompareInput {
                repo_id: p.repo.repo_id.clone(),
                repo_name: p.repo.name.clone(),
                repo_rel_path: p.repo.rel_path.clone(),
                local_manifest: &p.local_manifest,
                remote_manifest: &p.remote_manifest,
                baseline: p.baseline.as_ref(),
                local_blobs: &p.local_fs_blobs,
                remote_blobs: &p.remote_mem_blobs,
                base_blobs: match &p.base_mem_blobs {
                    Some(mem) => mem,
                    None => &ledger_reader,
                },
            })
            .collect();

        let opts = CompareOptions {
            workspace_copy_id: ws.workspace_copy_id.clone(),
            direction,
            baseline_snapshot_id: first_baseline_snapshot_id,
            baseline_label: Some(ws.origin_label.clone()),
            active_write_run_id: if active_write_blocked {
                ws.active_write_run_id
                    .clone()
                    .or_else(|| Some(helm_core::protocol::RunId::from("active-write")))
            } else {
                None
            },
            input_pinned: ws.input_pinned || active_write_blocked,
            task_diff: computed_git_accounting.then_some(agg_task),
            commit_diff: computed_git_accounting.then_some(agg_commit),
            push_diff: computed_git_accounting.then_some(agg_push),
            bundle_plans,
            now_ms: now_ms(),
        };

        let mut cmp = compare_workspace(&inputs, &opts)?;
        cmp.excluded_warnings.extend(remote_excluded_warnings);
        Ok((cmp, remote_revs))
    }

    pub async fn preview(
        &self,
        conn: &SshBridgeConnection,
        ws: &WorkspaceCopy,
        req: &SyncPreviewRequest,
    ) -> Result<SyncPreviewResult, CoreError> {
        let comparison = self.compare(conn, ws, req.direction).await?;
        build_sync_preview(&comparison, &req.selections)
    }

    pub async fn resolve_conflict(
        &self,
        conn: &SshBridgeConnection,
        ws: &WorkspaceCopy,
        req: &SyncResolveConflictRequest,
    ) -> Result<SyncDiffItem, CoreError> {
        let direction = req.direction.unwrap_or(SyncDirection::ToLocal);
        let comparison = self.compare(conn, ws, direction).await?;
        resolve_conflict_item(&comparison, req)
    }

    pub async fn apply(
        &self,
        conn: &SshBridgeConnection,
        ws: &WorkspaceCopy,
        req: &SyncApplyRequest,
    ) -> Result<SyncApplyResult, CoreError> {
        let (comparison, remote_revs) = self.compare_internal(conn, ws, req.direction).await?;

        if comparison.active_write_blocked {
            return Err(CoreError::forbidden(
                "当前工作副本存在活动写入任务，输入已固定，禁止向使用中的副本注入文件",
            ));
        }
        // Pre-apply revision re-check (§2.2): refuse stale decisions if either side drifted.
        if comparison.local_revision != req.expected_local_revision
            || comparison.remote_revision != req.expected_remote_revision
        {
            return Ok(SyncApplyResult {
                receipt: RequestReceipt {
                    request_id: req.request_id.clone(),
                    status: RequestReceiptStatus::Failed,
                    action: "sync.apply".to_owned(),
                    updated_at_ms: now_ms(),
                    detail: Some("预览后文件已发生变化，请刷新预览后重新确认".to_owned()),
                },
                restore_point: None,
                applied_paths: Vec::new(),
                deleted_paths: Vec::new(),
                skipped_paths: Vec::new(),
                new_worktree_path: None,
                new_baseline_snapshot_id: None,
                stale_detected: Some(true),
                warnings: vec!["预览后两端内容已变化，未执行任何写入".to_owned()],
            });
        }

        // Validate selections using build_sync_preview (blocks unresolved conflicts).
        let preview = build_sync_preview(&comparison, &req.selections)?;
        if !preview.unresolved_conflicts.is_empty() {
            return Err(CoreError::bad_request(format!(
                "仍有 {} 个未解决冲突，请先处理冲突或取消勾选",
                preview.unresolved_conflicts.len()
            )));
        }

        let item_by_id: HashMap<&str, &SyncDiffItem> = comparison
            .items
            .iter()
            .map(|i| (i.item_id.as_str(), i))
            .collect();
        let repo_by_id: HashMap<&str, &WorkspaceRepoMapping> = ws
            .repos
            .iter()
            .map(|r| (r.repo_id.as_str(), r))
            .collect();

        match req.direction {
            SyncDirection::ToLocal => {
                self.apply_to_local(conn, ws, req, &comparison, &item_by_id, &repo_by_id)
                    .await
            }
            SyncDirection::ToRemote => {
                self.apply_to_remote(
                    conn,
                    ws,
                    req,
                    &comparison,
                    &remote_revs,
                    &item_by_id,
                    &repo_by_id,
                )
                .await
            }
        }
    }

    async fn apply_to_local(
        &self,
        conn: &SshBridgeConnection,
        ws: &WorkspaceCopy,
        req: &SyncApplyRequest,
        comparison: &SyncComparison,
        item_by_id: &HashMap<&str, &SyncDiffItem>,
        repo_by_id: &HashMap<&str, &WorkspaceRepoMapping>,
    ) -> Result<SyncApplyResult, CoreError> {
        let ledger = self.ledger()?;
        let engine = self.apply_engine()?;

        // Gather remote blobs to pull per repo.
        let mut need_remote_by_repo: HashMap<String, Vec<String>> = HashMap::new();
        for sel in &req.selections {
            let Some(item) = item_by_id.get(sel.item_id.as_str()) else {
                continue;
            };
            if matches!(
                sel.action,
                SyncResolutionAction::Apply
                    | SyncResolutionAction::KeepRemote
                    | SyncResolutionAction::SaveCopy
            ) && item.remote_exists
                && !item.is_delete
            {
                need_remote_by_repo
                    .entry(item.repo_id.0.clone())
                    .or_default()
                    .push(item.rel_path.clone());
            }
        }

        let mut fetched_remote: HashMap<(String, String), (Vec<u8>, bool)> = HashMap::new();
        for (repo_id_str, paths) in need_remote_by_repo {
            let rid = RepoId::from(repo_id_str.as_str());
            let blobs =
                Self::fetch_remote_blobs(conn, &ws.workspace_copy_id, &rid, &paths, None).await?;
            for (rel, data) in blobs {
                fetched_remote.insert((repo_id_str.clone(), rel), data);
            }
        }

        let mut payloads: Vec<StagedFilePayload> = Vec::new();
        let mut target_roots: HashMap<RepoId, PathBuf> = HashMap::new();
        // Track paths eligible for baseline advancement (excludes UseMerged & SaveCopy).
        let mut baseline_eligible: HashMap<String, HashSet<String>> = HashMap::new();
        let mut skipped_paths = Vec::new();

        for repo in &ws.repos {
            if let Some(root) = Self::local_repo_root(ws, repo) {
                if !root.exists() {
                    fs::create_dir_all(&root).map_err(|e| {
                        CoreError::io(format!("创建本机目标目录 {} 失败：{e}", root.display()))
                    })?;
                }
                target_roots.insert(repo.repo_id.clone(), root);
            }
        }

        for sel in &req.selections {
            let Some(item) = item_by_id.get(sel.item_id.as_str()) else {
                continue;
            };
            let Some(repo) = repo_by_id.get(item.repo_id.as_str()) else {
                continue;
            };
            let Some(local_root) = Self::local_repo_root(ws, repo) else {
                return Err(CoreError::bad_request("工作区未关联本机目录"));
            };
            if !local_root.exists() {
                fs::create_dir_all(&local_root).map_err(|e| {
                    CoreError::io(format!("创建本机目标目录 {} 失败：{e}", local_root.display()))
                })?;
            }
            target_roots.insert(item.repo_id.clone(), local_root.clone());

            match sel.action {
                SyncResolutionAction::Skip | SyncResolutionAction::KeepLocal => {
                    skipped_paths.push(item.rel_path.clone());
                }
                SyncResolutionAction::ConfirmDelete => {
                    payloads.push(StagedFilePayload {
                        repo_id: item.repo_id.clone(),
                        rel_path: item.rel_path.clone(),
                        content: None,
                        sha256: None,
                        executable: false,
                        is_delete: true,
                        save_copy_rel_path: None,
                    });
                    baseline_eligible
                        .entry(item.repo_id.0.clone())
                        .or_default()
                        .insert(item.rel_path.clone());
                }
                SyncResolutionAction::UseMerged => {
                    let text = sel
                        .merged_text
                        .as_deref()
                        .or(item.merged_preview.as_deref())
                        .ok_or_else(|| CoreError::bad_request("缺少合并后的文本内容"))?;
                    let bytes = text.as_bytes().to_vec();
                    let sha = ledger.put_blob(&bytes)?;
                    payloads.push(StagedFilePayload {
                        repo_id: item.repo_id.clone(),
                        rel_path: item.rel_path.clone(),
                        content: Some(bytes),
                        sha256: Some(sha),
                        executable: false,
                        is_delete: false,
                        save_copy_rel_path: None,
                    });
                    // Merged text only exists on local side until sent back; do NOT advance baseline yet.
                }
                SyncResolutionAction::SaveCopy => {
                    if !item.remote_exists {
                        return Err(CoreError::bad_request(format!(
                            "文件 {} 在服务器端不存在，不能带回副本",
                            item.rel_path
                        )));
                    }
                    let (bytes, executable) = fetched_remote
                        .get(&(item.repo_id.0.clone(), item.rel_path.clone()))
                        .cloned()
                        .or_else(|| {
                            item.remote_content
                                .as_deref()
                                .map(|s| (s.as_bytes().to_vec(), false))
                        })
                        .ok_or_else(|| CoreError::io(format!("缺少远端文件内容：{}", item.rel_path)))?;
                    let copy_rel_path =
                        make_copy_rel_path(&item.rel_path, SyncDirection::ToLocal);
                    if local_root.join(&copy_rel_path).exists() {
                        return Err(CoreError::bad_request(format!(
                            "另存目标 {} 已存在，请刷新预览后再试",
                            copy_rel_path
                        )));
                    }
                    let sha = sha256_hex(&bytes);
                    payloads.push(StagedFilePayload {
                        repo_id: item.repo_id.clone(),
                        rel_path: item.rel_path.clone(),
                        content: Some(bytes),
                        sha256: Some(sha),
                        executable,
                        is_delete: false,
                        save_copy_rel_path: Some(copy_rel_path),
                    });
                }
                SyncResolutionAction::Apply | SyncResolutionAction::KeepRemote => {
                    if !item.remote_exists {
                        if item.is_delete && sel.action == SyncResolutionAction::Apply {
                            return Err(CoreError::bad_request(format!(
                                "删除文件 {} 需要显式确认（confirmDelete）",
                                item.rel_path
                            )));
                        }
                        // Explicit KeepRemote on a DeleteModifyConflict where remote deleted the file.
                        payloads.push(StagedFilePayload {
                            repo_id: item.repo_id.clone(),
                            rel_path: item.rel_path.clone(),
                            content: None,
                            sha256: None,
                            executable: false,
                            is_delete: true,
                            save_copy_rel_path: None,
                        });
                        baseline_eligible
                            .entry(item.repo_id.0.clone())
                            .or_default()
                            .insert(item.rel_path.clone());
                        continue;
                    }
                    let (bytes, executable) = fetched_remote
                        .get(&(item.repo_id.0.clone(), item.rel_path.clone()))
                        .cloned()
                        .or_else(|| {
                            item.remote_content
                                .as_deref()
                                .map(|s| (s.as_bytes().to_vec(), false))
                        })
                        .ok_or_else(|| CoreError::io(format!("缺少远端文件内容：{}", item.rel_path)))?;
                    let sha = ledger.put_blob(&bytes)?;
                    payloads.push(StagedFilePayload {
                        repo_id: item.repo_id.clone(),
                        rel_path: item.rel_path.clone(),
                        content: Some(bytes),
                        sha256: Some(sha),
                        executable,
                        is_delete: false,
                        save_copy_rel_path: None,
                    });
                    baseline_eligible
                        .entry(item.repo_id.0.clone())
                        .or_default()
                        .insert(item.rel_path.clone());
                }
            }
        }

        let batch_req = StagedBatchRequest {
            request_id: req.request_id.clone(),
            workspace_copy_id: ws.workspace_copy_id.clone(),
            target_side: "local".to_owned(),
            target_roots,
            expected_target_revision: Some(req.expected_local_revision.clone()),
            active_write_blocked: comparison.active_write_blocked,
            payloads,
            create_restore_point: true,
            restore_label: format!("带回本机 · {}", ws.task_title),
            scan_options: ScanOptions::default(),
            fail_after_applied_files: None,
        };

        let outcome = engine.apply_staged_batch(&batch_req)?;

        // Advance baseline B ONLY for files confirmed written/deleted on disk & matching both sides (§2.2).
        let mut last_snap_id: Option<SnapshotId> = None;
        for (rid, confirmed_map) in &outcome.confirmed_by_repo {
            let Some(allowed) = baseline_eligible.get(rid.as_str()) else {
                continue;
            };
            let updates: BTreeMap<String, Option<ManifestEntry>> = confirmed_map
                .iter()
                .filter(|(rel, _)| allowed.contains(*rel))
                .map(|(rel, entry)| (rel.clone(), entry.clone()))
                .collect();
            if updates.is_empty() {
                continue;
            }
            let git_commit_oid = repo_by_id
                .get(rid.as_str())
                .and_then(|r| r.baseline_commit.clone());
            let snap_id = ledger.new_snapshot_id();
            let updated = ledger.advance_baseline_entries(
                &ws.workspace_copy_id,
                rid,
                &updates,
                snap_id.clone(),
                git_commit_oid,
                now_ms(),
            )?;
            let _ = conn
                .request(
                    "sync.save_baseline",
                    serde_json::to_value(&updated).map_err(|e| CoreError::io(e.to_string()))?,
                )
                .await;
            last_snap_id = Some(snap_id);
        }

        let mut res = outcome.result;
        res.skipped_paths.extend(skipped_paths);
        res.new_baseline_snapshot_id = last_snap_id;
        Ok(res)
    }

    async fn apply_to_remote(
        &self,
        conn: &SshBridgeConnection,
        ws: &WorkspaceCopy,
        req: &SyncApplyRequest,
        comparison: &SyncComparison,
        remote_revs: &HashMap<String, String>,
        item_by_id: &HashMap<&str, &SyncDiffItem>,
        repo_by_id: &HashMap<&str, &WorkspaceRepoMapping>,
    ) -> Result<SyncApplyResult, CoreError> {
        let ledger = self.ledger()?;
        let git_bin = resolve_git_bin(None);

        // Optional Git bundle transfer for unpushed commits before overlaying disk drafts.
        if req.allow_unpushed_bundle.unwrap_or(false) && ws.is_git {
            let bundle_repos: HashSet<&str> = req
                .include_bundle_repo_ids
                .as_deref()
                .unwrap_or(&[])
                .iter()
                .map(RepoId::as_str)
                .collect();
            let plan_by_repo: HashMap<&str, &GitBundlePlan> = comparison
                .bundle_plans
                .iter()
                .map(|p| (p.repo_id.as_str(), p))
                .collect();
            for repo in &ws.repos {
                if !repo.is_git {
                    continue;
                }
                if !bundle_repos.is_empty() && !bundle_repos.contains(repo.repo_id.as_str()) {
                    continue;
                }
                let Some(local_root) = Self::local_repo_root(ws, repo) else {
                    continue;
                };
                if !local_root.join(".git").exists() {
                    continue;
                }
                // Honor the computed bundle plan (handles missing common history via `HEAD`
                // and skips repos with zero unpushed commits).
                let Some(plan) = plan_by_repo.get(repo.repo_id.as_str()) else {
                    continue;
                };
                if plan.unpushed_commit_count == 0 {
                    continue;
                }
                let transfer = export_unpushed_bundle(
                    &git_bin,
                    &local_root,
                    &repo.repo_id,
                    &plan.commit_range,
                )
                .await?;
                let bundle_b64 = B64.encode(&transfer.bundle_bytes);
                let _ = conn
                    .request(
                        "sync.import_bundle",
                        json!({
                            "workspaceCopyId": ws.workspace_copy_id,
                            "repoId": repo.repo_id,
                            "taskId": ws.workspace_copy_id.as_str(),
                            "srcRef": transfer.src_ref,
                            "bundleBase64": bundle_b64,
                            "sha256": transfer.sha256,
                        }),
                    )
                    .await?;
            }
        }

        // Partition selections by repo and send via `sync.stage_apply`.
        let mut writes_by_repo: HashMap<String, Vec<RemoteStageWrite>> = HashMap::new();
        let mut deletes_by_repo: HashMap<String, Vec<String>> = HashMap::new();
        let mut baseline_updates: HashMap<String, BTreeMap<String, Option<ManifestEntry>>> =
            HashMap::new();
        let mut skipped_paths = Vec::new();

        for sel in &req.selections {
            let Some(item) = item_by_id.get(sel.item_id.as_str()) else {
                continue;
            };
            let Some(repo) = repo_by_id.get(item.repo_id.as_str()) else {
                continue;
            };
            let Some(local_root) = Self::local_repo_root(ws, repo) else {
                return Err(CoreError::bad_request("工作区未关联本机目录"));
            };

            match sel.action {
                SyncResolutionAction::Skip | SyncResolutionAction::KeepRemote => {
                    skipped_paths.push(item.rel_path.clone());
                }
                SyncResolutionAction::ConfirmDelete => {
                    deletes_by_repo
                        .entry(item.repo_id.0.clone())
                        .or_default()
                        .push(item.rel_path.clone());
                    baseline_updates
                        .entry(item.repo_id.0.clone())
                        .or_default()
                        .insert(item.rel_path.clone(), None);
                }
                SyncResolutionAction::UseMerged => {
                    let text = sel
                        .merged_text
                        .as_deref()
                        .or(item.merged_preview.as_deref())
                        .ok_or_else(|| CoreError::bad_request("缺少合并后的文本内容"))?;
                    let bytes = text.as_bytes();
                    let sha = ledger.put_blob(bytes)?;
                    writes_by_repo
                        .entry(item.repo_id.0.clone())
                        .or_default()
                        .push(RemoteStageWrite {
                            rel_path: item.rel_path.clone(),
                            content_base64: B64.encode(bytes),
                            sha256: sha,
                            executable: false,
                        });
                }
                SyncResolutionAction::Apply
                | SyncResolutionAction::KeepLocal
                | SyncResolutionAction::SaveCopy => {
                    if sel.action == SyncResolutionAction::SaveCopy && !item.local_exists {
                        return Err(CoreError::bad_request(format!(
                            "文件 {} 在本机不存在，不能发送副本",
                            item.rel_path
                        )));
                    }
                    if !item.local_exists {
                        if item.is_delete && sel.action == SyncResolutionAction::Apply {
                            return Err(CoreError::bad_request(format!(
                                "删除远端文件 {} 需要显式确认（confirmDelete）",
                                item.rel_path
                            )));
                        }
                        // Explicit KeepLocal on a DeleteModifyConflict where local deleted the file.
                        deletes_by_repo
                            .entry(item.repo_id.0.clone())
                            .or_default()
                            .push(item.rel_path.clone());
                        baseline_updates
                            .entry(item.repo_id.0.clone())
                            .or_default()
                            .insert(item.rel_path.clone(), None);
                        continue;
                    }
                    let abs = local_root.join(&item.rel_path);
                    let bytes = fs::read(&abs).map_err(|e| {
                        CoreError::io(format!("读取本机文件 {} 失败：{e}", item.rel_path))
                    })?;
                    let executable = {
                        use std::os::unix::fs::PermissionsExt;
                        fs::metadata(&abs)
                            .map(|m| m.permissions().mode() & 0o111 != 0)
                            .unwrap_or(false)
                    };
                    let sha = ledger.put_blob(&bytes)?;
                    let size = bytes.len() as u64;
                    let target_rel = if sel.action == SyncResolutionAction::SaveCopy {
                        make_copy_rel_path(&item.rel_path, SyncDirection::ToRemote)
                    } else {
                        item.rel_path.clone()
                    };
                    if sel.action == SyncResolutionAction::SaveCopy {
                        let target_scan =
                            Self::fetch_remote_scan(conn, &ws.workspace_copy_id, &item.repo_id)
                                .await?;
                        if target_scan
                            .entries
                            .iter()
                            .any(|entry| entry.rel_path == target_rel)
                            || target_scan
                                .excluded_paths
                                .iter()
                                .any(|path| path == &target_rel)
                        {
                            return Err(CoreError::bad_request(format!(
                                "另存目标 {} 已存在或被排除，请刷新预览后再试",
                                target_rel
                            )));
                        }
                    }
                    writes_by_repo
                        .entry(item.repo_id.0.clone())
                        .or_default()
                        .push(RemoteStageWrite {
                            rel_path: target_rel,
                            content_base64: B64.encode(&bytes),
                            sha256: sha.clone(),
                            executable,
                        });
                    if sel.action != SyncResolutionAction::SaveCopy {
                        baseline_updates
                            .entry(item.repo_id.0.clone())
                            .or_default()
                            .insert(
                                item.rel_path.clone(),
                                Some(ManifestEntry {
                                    rel_path: item.rel_path.clone(),
                                    kind: helm_core::protocol::ManifestEntryKind::File,
                                    size,
                                    sha256: Some(sha),
                                    executable,
                                    symlink_target: None,
                                    mtime_ms: now_ms(),
                                }),
                            );
                    }
                }
            }
        }

        let mut all_applied = Vec::new();
        let mut all_deleted = Vec::new();
        let mut last_restore_point = None;
        let mut last_snap_id = None;

        let touched_repos: BTreeSet<String> = writes_by_repo
            .keys()
            .chain(deletes_by_repo.keys())
            .cloned()
            .collect();

        for repo_id_str in touched_repos {
            let rid = RepoId::from(repo_id_str.as_str());
            let writes = writes_by_repo.remove(&repo_id_str).unwrap_or_default();
            let deletes = deletes_by_repo.remove(&repo_id_str).unwrap_or_default();
            let expected_repo_rev = match remote_revs.get(&repo_id_str) {
                Some(rev) => rev.clone(),
                None => Self::fetch_remote_scan(conn, &ws.workspace_copy_id, &rid)
                    .await?
                    .revision,
            };
            let repo_req_id =
                RequestId::from(format!("{}-{}", req.request_id.as_str(), repo_id_str));
            let val = conn
                .request_with_id(
                    Some(repo_req_id.clone()),
                    "sync.stage_apply",
                    json!({
                        "requestId": repo_req_id,
                        "workspaceCopyId": ws.workspace_copy_id,
                        "repoId": rid,
                        "expectedRemoteRevision": expected_repo_rev,
                        "writes": writes,
                        "deletes": deletes,
                        "createRestorePoint": true,
                    }),
                )
                .await?;
            let resp: RemoteStageApplyResponse = serde_json::from_value(val)
                .map_err(|e| CoreError::io(format!("解析远端写入回执失败：{e}")))?;
            if resp.stale_detected {
                return Ok(SyncApplyResult {
                    receipt: resp.receipt,
                    restore_point: resp.restore_point,
                    applied_paths: all_applied,
                    deleted_paths: all_deleted,
                    skipped_paths,
                    new_worktree_path: None,
                    new_baseline_snapshot_id: last_snap_id,
                    stale_detected: Some(true),
                    warnings: vec!["远端内容在预览后已变化，请刷新预览后重试".to_owned()],
                });
            }
            let confirmed_set: HashSet<&str> = resp
                .applied_paths
                .iter()
                .chain(resp.deleted_paths.iter())
                .map(String::as_str)
                .collect();
            if let Some(updates) = baseline_updates.remove(&repo_id_str) {
                let confirmed_updates: BTreeMap<String, Option<ManifestEntry>> = updates
                    .into_iter()
                    .filter(|(rel, _)| confirmed_set.contains(rel.as_str()))
                    .collect();
                if !confirmed_updates.is_empty() {
                    let git_commit_oid = repo_by_id
                        .get(repo_id_str.as_str())
                        .and_then(|r| r.baseline_commit.clone());
                    let snap_id = ledger.new_snapshot_id();
                    let updated = ledger.advance_baseline_entries(
                        &ws.workspace_copy_id,
                        &rid,
                        &confirmed_updates,
                        snap_id.clone(),
                        git_commit_oid,
                        now_ms(),
                    )?;
                    let _ = conn
                        .request(
                            "sync.save_baseline",
                            serde_json::to_value(&updated)
                                .map_err(|e| CoreError::io(e.to_string()))?,
                        )
                        .await;
                    last_snap_id = Some(snap_id);
                }
            }
            all_applied.extend(resp.applied_paths);
            all_deleted.extend(resp.deleted_paths);
            if resp.restore_point.is_some() {
                last_restore_point = resp.restore_point;
            }
        }

        Ok(SyncApplyResult {
            receipt: RequestReceipt {
                request_id: req.request_id.clone(),
                status: RequestReceiptStatus::Confirmed,
                action: "sync.apply.toRemote".to_owned(),
                updated_at_ms: now_ms(),
                detail: Some(format!(
                    "已发送 {} 个文件至服务器，删除 {} 个文件",
                    all_applied.len(),
                    all_deleted.len()
                )),
            },
            restore_point: last_restore_point,
            applied_paths: all_applied,
            deleted_paths: all_deleted,
            skipped_paths,
            new_worktree_path: None,
            new_baseline_snapshot_id: last_snap_id,
            stale_detected: Some(false),
            warnings: Vec::new(),
        })
    }

    pub async fn list_restore_points(
        &self,
        conn: Option<&SshBridgeConnection>,
        ws_id: &WorkspaceCopyId,
    ) -> Result<Vec<SyncRestorePoint>, CoreError> {
        let engine = self.apply_engine()?;
        let mut points = engine.list_restore_points(ws_id)?;
        if let Some(conn) = conn {
            if let Ok(val) = conn
                .request("sync.list_restore_points", json!({ "workspaceCopyId": ws_id }))
                .await
            {
                if let Ok(remote_points) = serde_json::from_value::<Vec<SyncRestorePoint>>(val) {
                    points.extend(remote_points);
                }
            }
        }
        points.sort_by(|a, b| b.created_at_ms.cmp(&a.created_at_ms));
        Ok(points)
    }

    pub async fn restore_point(
        &self,
        conn: &SshBridgeConnection,
        ws: &WorkspaceCopy,
        request_id: RequestId,
        restore_point_id: &RestorePointId,
    ) -> Result<SyncApplyResult, CoreError> {
        let engine = self.apply_engine()?;
        let local_points = engine.list_restore_points(&ws.workspace_copy_id)?;
        if local_points
            .iter()
            .any(|p| &p.restore_point_id == restore_point_id)
        {
            let mut target_roots = HashMap::new();
            for repo in &ws.repos {
                if let Some(root) = Self::local_repo_root(ws, repo) {
                    target_roots.insert(repo.repo_id.clone(), root);
                }
            }
            return engine.restore_from_point(
                &request_id,
                &ws.workspace_copy_id,
                restore_point_id,
                &target_roots,
            );
        }

        // Otherwise restore on the remote host.
        let val = conn
            .request_with_id(
                Some(request_id.clone()),
                "sync.restore_point",
                json!({
                    "requestId": request_id,
                    "workspaceCopyId": ws.workspace_copy_id,
                    "restorePointId": restore_point_id,
                    "previewOnly": false,
                }),
            )
            .await?;
        serde_json::from_value(val)
            .map_err(|e| CoreError::io(format!("解析恢复点结果失败：{e}")))
    }

    pub async fn open_in_local_worktree(
        &self,
        conn: &SshBridgeConnection,
        ws: &WorkspaceCopy,
        req: &SyncOpenWorktreeRequest,
    ) -> Result<SyncOpenWorktreeResult, CoreError> {
        if !ws.is_git {
            return Err(CoreError::bad_request("普通文件夹工作区不支持 Git Worktree 打开"));
        }
        let local_root = ws
            .local_root_path
            .as_deref()
            .map(PathBuf::from)
            .ok_or_else(|| CoreError::bad_request("工作区未关联本机目录"))?;
        let git_bin = resolve_git_bin(None);
        let guard = self.duplicate_guard()?;

        let worktree_space = local_root.join(".worktree").join(&req.worktree_name);
        let mut imported_commit_by_repo = BTreeMap::new();
        let mut already_imported_repos = Vec::new();
        let mut warnings = Vec::new();

        for repo_id in &req.repo_ids {
            let Some(repo) = ws.repos.iter().find(|r| &r.repo_id == repo_id) else {
                continue;
            };
            let Some(local_repo_dir) = Self::local_repo_root(ws, repo) else {
                continue;
            };
            let val = conn
                .request(
                    "sync.export_bundle",
                    json!({
                        "workspaceCopyId": ws.workspace_copy_id,
                        "repoId": repo_id,
                        "revRange": "HEAD",
                    }),
                )
                .await?;
            let resp: RemoteExportBundleResponse = serde_json::from_value(val)
                .map_err(|e| CoreError::io(format!("解析远端 Git bundle 失败：{e}")))?;
            let bundle_bytes = B64
                .decode(resp.bundle_base64.as_bytes())
                .map_err(|e| CoreError::io(format!("解码 Git bundle 失败：{e}")))?;
            if sha256_hex(&bundle_bytes) != resp.sha256 {
                return Err(CoreError::io("传输的 Git bundle 校验和不匹配"));
            }

            let transfer = GitBundleTransfer {
                repo_id: repo_id.clone(),
                bundle_bytes,
                sha256: resp.sha256,
                commit_count: resp.commit_count,
                head_oid: resp.head_oid,
                src_ref: "HEAD".to_owned(),
            };

            let target_dir = if ws.repos.len() == 1 && (repo.rel_path == "." || repo.rel_path.is_empty()) {
                worktree_space.clone()
            } else {
                worktree_space.join(&repo.rel_path)
            };
            let branch_name = format!(
                "helm/import-{}-{}",
                sanitize_branch_part(&req.worktree_name),
                &transfer.head_oid[..8.min(transfer.head_oid.len())]
            );

            let outcome = open_in_local_worktree(
                &git_bin,
                &local_repo_dir,
                &target_dir,
                &branch_name,
                Some(&transfer),
                None,
                &ws.workspace_copy_id,
                repo_id,
                &guard,
            )
            .await?;

            if outcome.already_imported {
                already_imported_repos.push(repo_id.clone());
            }
            imported_commit_by_repo.insert(repo_id.clone(), outcome.imported_commit_oid);
            warnings.extend(outcome.warnings);
        }

        Ok(SyncOpenWorktreeResult {
            receipt: RequestReceipt {
                request_id: req.request_id.clone(),
                status: RequestReceiptStatus::Confirmed,
                action: "sync.openInLocalWorktree".to_owned(),
                updated_at_ms: now_ms(),
                detail: Some(format!("已在新 Worktree 打开：{}", worktree_space.display())),
            },
            local_worktree_path: worktree_space.to_string_lossy().into_owned(),
            imported_commit_by_repo,
            already_imported_repos,
            warnings,
        })
    }
}

fn sanitize_branch_part(raw: &str) -> String {
    let s: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
                c
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = s.trim_matches('-');
    if trimmed.is_empty() {
        "worktree".to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn make_copy_rel_path(rel_path: &str, direction: SyncDirection) -> String {
    helm_sync::diff::save_copy_name(rel_path, direction)
}
