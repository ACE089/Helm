//! Host-side Sync & Workspace RPC handlers backed by `helm-sync` and `helm-core`.
//!
//! Implements the frozen #30 / #33 contract for:
//! - `workspace.*` (list, get, create, update_mappings, delete, discover_repos)
//! - `sync.*` (scan_manifest, read_blobs [with optional `snapshotId`], stage_apply,
//!   get_baseline, save_baseline, list_restore_points, restore_point,
//!   export_bundle, import_bundle, capture_snapshot)

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use helm_core::headless_ops::{
    create_task_worktree, export_git_bundle, import_git_bundle_to_task_ref, resolve_git_bin, sha256_hex, strict_fetch,
    verify_exact_oid,
};
use helm_core::protocol::{
    CloudEventPayload, CoreError, DiscoveredRemoteRepo, ManifestEntry, ProjectId, RepoId,
    RequestId, RequestReceipt, RequestReceiptStatus, RestorePointId, SnapshotId, SyncApplyResult,
    SyncBaseline, SyncRestorePoint, WorkspaceCopy, WorkspaceCopyId, WorkspaceCreateRequest,
    WorkspaceEntryMode, WorkspaceKind, WorkspaceMappingPatch, WorkspaceRepoMapping,
};

use crate::doctor::effective_service_path;
use crate::store::{generate_id, now_ms, HostStore};

// ---------------------------------------------------------------------------
// Workspace RPCs
// ---------------------------------------------------------------------------

async fn run_git_stdout(git_bin: &Path, repo_dir: &Path, args: &[&str]) -> Option<String> {
    let out = tokio::process::Command::new(git_bin)
        .args(args)
        .current_dir(repo_dir)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .output()
        .await
        .ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}

async fn probe_git_repo_meta(
    git_bin: &Path,
    repo_dir: &Path,
) -> (Option<String>, Option<String>, Option<String>, u32) {
    let branch = run_git_stdout(git_bin, repo_dir, &["rev-parse", "--abbrev-ref", "HEAD"])
        .await
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty() && s != "HEAD");
    let default_base = run_git_stdout(
        git_bin,
        repo_dir,
        &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
    )
    .await
    .map(|s| s.trim().to_owned())
    .filter(|s| !s.is_empty())
    .or_else(|| branch.clone());
    let remote_url = run_git_stdout(git_bin, repo_dir, &["remote", "get-url", "origin"])
        .await
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let dirty_files = run_git_stdout(git_bin, repo_dir, &["status", "--porcelain"])
        .await
        .map(|s| s.lines().filter(|l| !l.trim().is_empty()).count() as u32)
        .unwrap_or(0);
    (branch, default_base, remote_url, dirty_files)
}

pub async fn discover_remote_repos(
    remote_path: &str,
    max_depth: Option<u32>,
) -> Result<Vec<DiscoveredRemoteRepo>, CoreError> {
    let root = Path::new(remote_path);
    if !root.is_dir() {
        return Err(CoreError::bad_request(format!(
            "远端目录不存在：{remote_path}"
        )));
    }
    let git_bin = resolve_git_bin(Some(&effective_service_path()));
    let repos = helm_sync::manifest::discover_workspace_repos(root, max_depth)?;
    let mut out = Vec::with_capacity(repos.len());
    for r in repos {
        let (current_branch, default_base_ref, git_remote_url, dirty_files) = if r.is_git {
            probe_git_repo_meta(&git_bin, &r.abs_path).await
        } else {
            (None, None, None, 0)
        };
        out.push(DiscoveredRemoteRepo {
            name: r.name,
            rel_path: r.rel_path,
            remote_abs_path: r.abs_path.to_string_lossy().into_owned(),
            is_git: r.is_git,
            current_branch,
            default_base_ref,
            git_remote_url,
            dirty_files,
        });
    }
    Ok(out)
}

pub async fn create_workspace(
    store: &HostStore,
    req: &WorkspaceCreateRequest,
) -> Result<(WorkspaceCopy, RequestReceipt), CoreError> {
    if let Some((receipt, Some(cached), _)) = store.get_idempotent_request(&req.request_id)? {
        if let Ok(ws) = serde_json::from_value::<WorkspaceCopy>(cached) {
            return Ok((ws, receipt));
        }
    }

    let meta = store.host_meta()?;
    let now = now_ms();
    let ws_id = WorkspaceCopyId::from(generate_id("ws"));
    let project_id = ProjectId::from(generate_id("proj"));

    let requires_project = matches!(req.entry_mode, WorkspaceEntryMode::StartFromGit | WorkspaceEntryMode::OpenRemoteDir);
    if requires_project && !req.remote_project_root.as_deref().is_some_and(|p| Path::new(p).is_dir()) {
        return Err(CoreError::bad_request("请选择已有的服务器项目目录"));
    }
    let remote_project_root = req
        .remote_project_root
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| {
            store
                .state_dir()
                .join("projects")
                .join(sanitize_seg(&req.project_name))
                .to_string_lossy()
                .into_owned()
        });
    let remote_task_path = req
        .remote_task_path
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| {
            if req.entry_mode == WorkspaceEntryMode::OpenRemoteDir {
                remote_project_root.clone()
            } else {
                store
                    .state_dir()
                    .join("workspaces")
                    .join(ws_id.as_str())
                    .to_string_lossy()
                    .into_owned()
            }
        });

    let task_dir = PathBuf::from(&remote_task_path);
    if !task_dir.is_absolute() || !Path::new(&remote_project_root).is_absolute() {
        return Err(CoreError::bad_request("服务器项目与任务目录必须使用绝对路径"));
    }
    if req.entry_mode == WorkspaceEntryMode::OpenRemoteDir &&
        fs::canonicalize(&task_dir).ok() != fs::canonicalize(&remote_project_root).ok() {
        return Err(CoreError::bad_request("打开已有目录时，任务目录必须与服务器项目目录一致"));
    }
    let is_plain_folder = req.entry_mode == WorkspaceEntryMode::CreateFromFolder
        || (req.entry_mode == WorkspaceEntryMode::ContinueInCloud && req.file_only_fallback == Some(true));
    let discovered = if !is_plain_folder && Path::new(&remote_project_root).is_dir() {
        helm_sync::manifest::discover_workspace_repos(Path::new(&remote_project_root), Some(2))?
    } else {
        Vec::new()
    };

    let selected_filter: Option<std::collections::HashSet<&str>> = req
        .selected_repo_rel_paths
        .as_ref()
        .map(|v| v.iter().map(String::as_str).collect());
    if let Some(selected) = &selected_filter {
        if selected.is_empty() || selected.iter().any(|p| !discovered.iter().any(|d| d.rel_path == *p)) {
            return Err(CoreError::bad_request("所选仓库列表已变化，请重新扫描并选择仓库"));
        }
    }

    let mut repos: Vec<WorkspaceRepoMapping> = Vec::new();
    let mut git_repo_count = 0usize;

    let git_bin = resolve_git_bin(Some(&effective_service_path()));
    for d in discovered {
        if let Some(ref f) = selected_filter {
            if !f.contains(d.rel_path.as_str()) {
                continue;
            }
        }
        let (current_branch, _default_base, git_remote_url, dirty_files) = if d.is_git {
            git_repo_count += 1;
            probe_git_repo_meta(&git_bin, &d.abs_path).await
        } else {
            (None, None, None, 0)
        };
        let repo_id = RepoId::from(if d.rel_path == "." {
            d.name.clone()
        } else {
            d.rel_path.clone()
        });
        let repo_task_abs = if d.rel_path == "." {
            remote_task_path.clone()
        } else {
            task_dir.join(&d.rel_path).to_string_lossy().into_owned()
        };
        repos.push(WorkspaceRepoMapping {
            repo_id,
            name: d.name,
            rel_path: d.rel_path.clone(),
            local_abs_path: req.local_root_path.as_ref().map(|lp| {
                if d.rel_path == "." {
                    lp.clone()
                } else {
                    Path::new(lp)
                        .join(&d.rel_path)
                        .to_string_lossy()
                        .into_owned()
                }
            }),
            remote_abs_path: d.abs_path.to_string_lossy().into_owned(),
            task_abs_path: Some(repo_task_abs),
            is_git: d.is_git,
            local_branch: None,
            remote_task_branch: current_branch,
            git_remote_name: d.is_git.then(|| "origin".to_owned()),
            git_remote_url,
            push_target_remote: d.is_git.then(|| "origin".to_owned()),
            baseline_commit: None,
            baseline_snapshot_id: None,
            local_changed_count: 0,
            remote_changed_count: dirty_files,
            conflict_count: 0,
            sync_state: if req.local_root_path.is_none() {
                "remoteOnly".to_owned()
            } else {
                "synced".to_owned()
            },
        });
    }

    if req.entry_mode == WorkspaceEntryMode::StartFromGit && git_repo_count == 0 {
        return Err(CoreError::bad_request("项目目录中未找到可用的 Git 仓库"));
    }
    if repos.is_empty() {
        repos.push(WorkspaceRepoMapping {
            repo_id: RepoId::from("root"),
            name: req.project_name.clone(),
            rel_path: ".".to_owned(),
            local_abs_path: req.local_root_path.clone(),
            remote_abs_path: remote_task_path.clone(),
            task_abs_path: Some(remote_task_path.clone()),
            is_git: false,
            local_branch: None,
            remote_task_branch: None,
            git_remote_name: None,
            git_remote_url: None,
            push_target_remote: None,
            baseline_commit: None,
            baseline_snapshot_id: None,
            local_changed_count: 0,
            remote_changed_count: 0,
            conflict_count: 0,
            sync_state: if req.local_root_path.is_none() {
                "remoteOnly".to_owned()
            } else {
                "uninitialized".to_owned()
            },
        });
    }

    // Validate no two mappings target the same canonical directory (§1).
    let mapping_pairs: Vec<(RepoId, PathBuf)> = repos
        .iter()
        .map(|r| (r.repo_id.clone(), PathBuf::from(&r.remote_abs_path)))
        .collect();
    helm_sync::manifest::validate_repo_mappings(&mapping_pairs)?;

    if req.entry_mode != WorkspaceEntryMode::OpenRemoteDir {
        if git_repo_count > 0 {
            // Resolve every input before creating any worktree. Never touch the source checkout.
            if task_dir.exists() {
                return Err(CoreError::bad_request("任务目录已存在，请指定新目录"));
            }
            let base = req.git_base_ref.as_deref().map(str::trim).filter(|s| !s.is_empty())
                .unwrap_or(if req.entry_mode == WorkspaceEntryMode::StartFromGit { "origin/main" } else { "HEAD" });
            for repo in &mut repos {
                let source = Path::new(&repo.remote_abs_path);
                if base.starts_with("origin/") || base.starts_with("refs/remotes/origin/") {
                    strict_fetch(&git_bin, source, "origin").await?;
                }
                repo.baseline_commit = Some(verify_exact_oid(&git_bin, source, base).await?);
            }
            let branch = format!("helm/{ws_id}");
            for repo in &mut repos {
                let target = task_dir.join(&repo.rel_path);
                let target = if repo.rel_path == "." { &task_dir } else { &target };
                create_task_worktree(&git_bin, Path::new(&repo.remote_abs_path), target, &branch,
                    repo.baseline_commit.as_deref().unwrap()).await?;
                repo.remote_task_branch = Some(branch.clone());
                repo.remote_changed_count = 0;
                if repo.local_abs_path.is_some() {
                    repo.sync_state = "uninitialized".to_owned();
                }
            }
        } else {
            if req.local_root_path.is_some() && task_dir.is_dir() &&
                fs::read_dir(&task_dir).map_err(|e| CoreError::io(e.to_string()))?.next().is_some() {
                return Err(CoreError::bad_request("任务目录非空，请指定新目录或打开已有服务器目录"));
            }
            fs::create_dir_all(&task_dir)
                .map_err(|e| CoreError::io(format!("无法创建远端工作目录：{e}")))?;
        }
    }
    let (kind, is_git) = if is_plain_folder || git_repo_count == 0 {
        (WorkspaceKind::PlainFolder, false)
    } else if git_repo_count == 1 && repos.len() == 1 && repos[0].rel_path == "." {
        (WorkspaceKind::GitSingle, true)
    } else {
        (WorkspaceKind::GitMultiRepo, true)
    };

    let origin_label = match req.entry_mode {
        WorkspaceEntryMode::ContinueInCloud => "本机快照交接".to_owned(),
        WorkspaceEntryMode::StartFromGit => format!(
            "Git {}",
            req.git_base_ref.as_deref().unwrap_or("main")
        ),
        WorkspaceEntryMode::OpenRemoteDir => "远端现有目录".to_owned(),
        WorkspaceEntryMode::CreateFromFolder => "普通文件夹快照（无 Git）".to_owned(),
    };

    let ws = WorkspaceCopy {
        workspace_copy_id: ws_id,
        project_id,
        project_name: req.project_name.clone(),
        task_title: req.task_title.clone(),
        host_id: meta.host_id,
        host_label: meta.label,
        entry_mode: req.entry_mode,
        kind,
        is_git,
        local_root_path: req.local_root_path.clone(),
        remote_project_root,
        remote_task_path,
        origin_label,
        origin_snapshot_id: None,
        origin_timestamp_ms: now,
        repos,
        active_write_run_id: None,
        input_pinned: false,
        has_unbrought_changes: false,
        last_synced_at_ms: None,
        created_at_ms: now,
        updated_at_ms: now,
    };

    store.save_workspace(&ws)?;
    let receipt = RequestReceipt {
        request_id: req.request_id.clone(),
        status: RequestReceiptStatus::Confirmed,
        action: "workspace.create".to_owned(),
        updated_at_ms: now,
        detail: Some("已创建远端工作副本".to_owned()),
    };
    store.save_idempotent_request(
        &receipt,
        Some(&serde_json::to_value(&ws).unwrap_or_default()),
        None,
    )?;
    let _ = store.append_event(CloudEventPayload::WorkspaceUpdated {
        workspace: ws.clone(),
    });
    Ok((ws, receipt))
}

pub fn update_workspace_mappings(
    store: &HostStore,
    patch: &WorkspaceMappingPatch,
) -> Result<WorkspaceCopy, CoreError> {
    let Some(mut ws) = store.get_workspace(&patch.workspace_copy_id)? else {
        return Err(CoreError::bad_request("未找到指定工作副本"));
    };

    if ws.active_write_run_id.is_some() || ws.input_pinned {
        return Err(CoreError::forbidden("活动任务运行中，无法更改工作副本映射"));
    }
    for item in &patch.mappings {
        let repo = ws.repos.iter_mut().find(|r| r.repo_id == item.repo_id)
            .ok_or_else(|| CoreError::bad_request("未找到要更新的仓库映射"))?;
        if !Path::new(&item.remote_abs_path).is_absolute() || !Path::new(&item.remote_abs_path).is_dir() {
            return Err(CoreError::bad_request("请选择已有的服务器项目目录"));
        }
        repo.local_abs_path = item.local_abs_path.clone();
        // Saving a local mapping must never redirect sync from a task worktree to its source.
        if repo.remote_abs_path != item.remote_abs_path {
            if repo.task_abs_path.as_ref().is_some_and(|p| p != &repo.remote_abs_path) {
                return Err(CoreError::bad_request("独立任务副本不能更换来源仓库，请创建新副本"));
            }
            repo.remote_abs_path = item.remote_abs_path.clone();
            repo.task_abs_path = Some(item.remote_abs_path.clone());
            if repo.rel_path == "." {
                ws.remote_task_path = item.remote_abs_path.clone();
                ws.remote_project_root = item.remote_abs_path.clone();
            }
        }
        if repo.rel_path == "." {
            ws.local_root_path = repo.local_abs_path.clone();
        }
        repo.push_target_remote = item.push_target_remote.clone();
    }

    // Forbid two mappings writing to the same canonical real directory (§1).
    let pairs: Vec<(RepoId, PathBuf)> = ws
        .repos
        .iter()
        .map(|r| (r.repo_id.clone(), PathBuf::from(&r.remote_abs_path)))
        .collect();
    helm_sync::manifest::validate_repo_mappings(&pairs)?;

    ws.updated_at_ms = now_ms();
    store.save_workspace(&ws)?;
    let _ = store.append_event(CloudEventPayload::WorkspaceUpdated {
        workspace: ws.clone(),
    });
    Ok(ws)
}

// ---------------------------------------------------------------------------
// Sync Primitives RPCs (called by Mac `sync_orchestrator.rs`)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanManifestParams {
    pub workspace_copy_id: WorkspaceCopyId,
    #[serde(default)]
    pub repo_id: Option<RepoId>,
    #[serde(default)]
    pub include_paths: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanManifestResponse {
    pub revision: String,
    pub entries: Vec<ManifestEntry>,
    pub excluded_warnings: Vec<String>,
    pub excluded_paths: Vec<String>,
    pub excluded_count: u32,
    pub active_write_blocked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub git_head: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub git_remote: Option<String>,
}

pub async fn sync_scan_manifest(
    store: &HostStore,
    params: ScanManifestParams,
) -> Result<ScanManifestResponse, CoreError> {
    let (ws, repo_dir, is_git, git_remote) =
        resolve_repo_target(store, &params.workspace_copy_id, params.repo_id.as_ref())?;
    let opts = helm_sync::manifest::ScanOptions {
        include_paths: params.include_paths,
        ..Default::default()
    };
    let scanned = helm_sync::manifest::scan_directory(&repo_dir, &opts)?;
    let git_head = if is_git {
        let git_bin = resolve_git_bin(Some(&effective_service_path()));
        verify_exact_oid(&git_bin, &repo_dir, "HEAD").await.ok()
    } else {
        None
    };
    let excluded_paths: Vec<String> = scanned
        .warnings
        .iter()
        .map(|w| w.rel_path.clone())
        .collect();
    let excluded_warnings: Vec<String> = scanned
        .warnings
        .iter()
        .filter(|w| w.kind != helm_sync::manifest::ExclusionKind::Ignored)
        .map(|w| format!("{}: {}", w.rel_path, w.detail))
        .collect();
    Ok(ScanManifestResponse {
        revision: scanned.revision,
        entries: scanned.entries.into_values().collect(),
        excluded_warnings,
        excluded_paths,
        excluded_count: scanned.excluded_count,
        active_write_blocked: ws.active_write_run_id.is_some() || ws.input_pinned,
        git_head,
        git_remote,
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadBlobsParams {
    pub workspace_copy_id: WorkspaceCopyId,
    pub repo_id: RepoId,
    pub paths: Vec<String>,
    #[serde(default)]
    pub snapshot_id: Option<SnapshotId>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadBlobItem {
    pub rel_path: String,
    pub content_base64: Option<String>,
    pub sha256: Option<String>,
    pub executable: bool,
    pub exists: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadBlobsResponse {
    pub blobs: Vec<ReadBlobItem>,
}

pub fn sync_read_blobs(
    store: &HostStore,
    params: ReadBlobsParams,
) -> Result<ReadBlobsResponse, CoreError> {
    let (_, repo_dir, _, _) =
        resolve_repo_target(store, &params.workspace_copy_id, Some(&params.repo_id))?;

    let mut blobs = Vec::with_capacity(params.paths.len());
    if let Some(ref sid) = params.snapshot_id {
        let ledger =
            helm_sync::snapshot::FileSnapshotLedger::open(store.state_dir().join("snapshots"))?;
        let snap = ledger.load_snapshot(sid)?;
        for rel in params.paths {
            let entry = snap.as_ref().and_then(|s| s.entries.get(&rel));
            if let Some(e) = entry {
                let bytes = e
                    .sha256
                    .as_deref()
                    .and_then(|h| ledger.read_blob(h).ok().flatten());
                blobs.push(ReadBlobItem {
                    rel_path: rel,
                    content_base64: bytes
                        .as_ref()
                        .map(|b| base64::engine::general_purpose::STANDARD.encode(b)),
                    sha256: e.sha256.clone(),
                    executable: e.executable,
                    exists: bytes.is_some(),
                });
            } else {
                blobs.push(ReadBlobItem {
                    rel_path: rel,
                    content_base64: None,
                    sha256: None,
                    executable: false,
                    exists: false,
                });
            }
        }
        return Ok(ReadBlobsResponse { blobs });
    }

    for rel in params.paths {
        let target = safe_join_rel(&repo_dir, &rel)?;
        if target.is_file() {
            let bytes = fs::read(&target)
                .map_err(|e| CoreError::io(format!("读取文件 {rel} 失败：{e}")))?;
            let hash = sha256_hex(&bytes);
            #[cfg(unix)]
            let executable = {
                use std::os::unix::fs::PermissionsExt;
                fs::metadata(&target)
                    .map(|m| m.permissions().mode() & 0o111 != 0)
                    .unwrap_or(false)
            };
            #[cfg(not(unix))]
            let executable = false;
            blobs.push(ReadBlobItem {
                rel_path: rel,
                content_base64: Some(base64::engine::general_purpose::STANDARD.encode(&bytes)),
                sha256: Some(hash),
                executable,
                exists: true,
            });
        } else {
            blobs.push(ReadBlobItem {
                rel_path: rel,
                content_base64: None,
                sha256: None,
                executable: false,
                exists: false,
            });
        }
    }

    Ok(ReadBlobsResponse { blobs })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StageWriteItem {
    pub rel_path: String,
    pub content_base64: String,
    pub sha256: String,
    #[serde(default)]
    pub executable: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StageApplyParams {
    pub request_id: RequestId,
    pub workspace_copy_id: WorkspaceCopyId,
    pub repo_id: RepoId,
    pub expected_remote_revision: String,
    #[serde(default)]
    pub writes: Vec<StageWriteItem>,
    #[serde(default)]
    pub deletes: Vec<String>,
    #[serde(default = "default_true")]
    pub create_restore_point: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StageApplyResponse {
    pub receipt: RequestReceipt,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restore_point: Option<SyncRestorePoint>,
    pub applied_paths: Vec<String>,
    pub deleted_paths: Vec<String>,
    pub new_remote_revision: String,
    pub stale_detected: bool,
}

pub fn sync_stage_apply(
    store: &HostStore,
    params: StageApplyParams,
) -> Result<StageApplyResponse, CoreError> {
    if let Some((_, Some(cached), _)) = store.get_idempotent_request(&params.request_id)? {
        if let Ok(resp) = serde_json::from_value::<Value>(cached) {
            if let (Some(receipt), Some(rev)) = (
                resp.get("receipt")
                    .and_then(|v| serde_json::from_value::<RequestReceipt>(v.clone()).ok()),
                resp.get("newRemoteRevision").and_then(Value::as_str),
            ) {
                return Ok(StageApplyResponse {
                    receipt,
                    restore_point: resp
                        .get("restorePoint")
                        .and_then(|v| serde_json::from_value(v.clone()).ok()),
                    applied_paths: resp
                        .get("appliedPaths")
                        .and_then(|v| serde_json::from_value(v.clone()).ok())
                        .unwrap_or_default(),
                    deleted_paths: resp
                        .get("deletedPaths")
                        .and_then(|v| serde_json::from_value(v.clone()).ok())
                        .unwrap_or_default(),
                    new_remote_revision: rev.to_owned(),
                    stale_detected: resp
                        .get("staleDetected")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                });
            }
        }
    }

    let (ws, repo_dir, _, _) =
        resolve_repo_target(store, &params.workspace_copy_id, Some(&params.repo_id))?;

    if ws.active_write_run_id.is_some() || ws.input_pinned {
        return Err(CoreError::forbidden(
            "该工作副本存在活动写入任务，输入已固定，禁止后台注入文件",
        ));
    }

    let mut payloads = Vec::new();
    for w in &params.writes {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&w.content_base64)
            .map_err(|e| CoreError::bad_request(format!("无效的 base64 文件内容：{e}")))?;
        let actual_sha = sha256_hex(&bytes);
        if !w.sha256.is_empty() && actual_sha != w.sha256 {
            return Err(CoreError::bad_request(format!(
                "文件 {} SHA-256 校验失败",
                w.rel_path
            )));
        }
        payloads.push(helm_sync::apply::StagedFilePayload {
            repo_id: params.repo_id.clone(),
            rel_path: w.rel_path.clone(),
            content: Some(bytes),
            sha256: Some(actual_sha),
            executable: w.executable,
            is_delete: false,
            save_copy_rel_path: None,
        });
    }
    for d in &params.deletes {
        payloads.push(helm_sync::apply::StagedFilePayload {
            repo_id: params.repo_id.clone(),
            rel_path: d.clone(),
            content: None,
            sha256: None,
            executable: false,
            is_delete: true,
            save_copy_rel_path: None,
        });
    }

    let scan_opts = helm_sync::manifest::ScanOptions::default();
    let now = now_ms();
    if !params.expected_remote_revision.is_empty() {
        let current_scan = helm_sync::manifest::scan_directory(&repo_dir, &scan_opts)?;
        if current_scan.revision != params.expected_remote_revision {
            let receipt = RequestReceipt {
                request_id: params.request_id.clone(),
                status: RequestReceiptStatus::Failed,
                action: "sync.stage_apply".to_owned(),
                updated_at_ms: now,
                detail: Some("预览后远端目录已发生变化，已中止写入；请刷新预览重新确认".to_owned()),
            };
            return Ok(StageApplyResponse {
                receipt,
                restore_point: None,
                applied_paths: Vec::new(),
                deleted_paths: Vec::new(),
                new_remote_revision: current_scan.revision,
                stale_detected: true,
            });
        }
    }

    let mut target_roots = HashMap::new();
    target_roots.insert(params.repo_id.clone(), repo_dir.clone());
    let combined_rev =
        helm_sync::apply::ApplyEngine::compute_combined_revision(&target_roots, &scan_opts)?;

    let apply_engine = helm_sync::apply::ApplyEngine::open(store.state_dir().join("sync_apply"))?;
    let outcome = apply_engine.apply_staged_batch(&helm_sync::apply::StagedBatchRequest {
        request_id: params.request_id.clone(),
        workspace_copy_id: params.workspace_copy_id.clone(),
        target_side: "remote".to_owned(),
        target_roots,
        expected_target_revision: Some(combined_rev),
        active_write_blocked: false,
        payloads,
        create_restore_point: params.create_restore_point,
        restore_label: format!("发送至服务器 · {}", ws.task_title),
        scan_options: scan_opts.clone(),
        fail_after_applied_files: None,
    });

    match outcome {
        Ok(batch) => {
            let new_rev = helm_sync::manifest::scan_directory(&repo_dir, &scan_opts)
                .map(|m| m.revision)
                .unwrap_or_default();
            let receipt = RequestReceipt {
                request_id: params.request_id.clone(),
                status: RequestReceiptStatus::Confirmed,
                action: "sync.stage_apply".to_owned(),
                updated_at_ms: now_ms(),
                detail: Some("已校验并应用所选变更".to_owned()),
            };
            let resp = StageApplyResponse {
                receipt: receipt.clone(),
                restore_point: batch.result.restore_point,
                applied_paths: batch.result.applied_paths,
                deleted_paths: batch.result.deleted_paths,
                new_remote_revision: new_rev,
                stale_detected: false,
            };
            let _ = store.save_idempotent_request(
                &receipt,
                Some(&serde_json::to_value(&resp).unwrap_or_default()),
                None,
            );
            Ok(resp)
        }
        Err(err) if err.code == "stalePreview" => {
            let current_rev = helm_sync::manifest::scan_directory(&repo_dir, &scan_opts)
                .map(|m| m.revision)
                .unwrap_or_default();
            let receipt = RequestReceipt {
                request_id: params.request_id.clone(),
                status: RequestReceiptStatus::Failed,
                action: "sync.stage_apply".to_owned(),
                updated_at_ms: now_ms(),
                detail: Some(err.message),
            };
            Ok(StageApplyResponse {
                receipt,
                restore_point: None,
                applied_paths: Vec::new(),
                deleted_paths: Vec::new(),
                new_remote_revision: current_rev,
                stale_detected: true,
            })
        }
        Err(err) => Err(err),
    }
}

pub fn sync_get_baseline(
    store: &HostStore,
    workspace_copy_id: &WorkspaceCopyId,
    repo_id: &RepoId,
) -> Result<Option<SyncBaseline>, CoreError> {
    let ledger =
        helm_sync::snapshot::FileSnapshotLedger::open(store.state_dir().join("snapshots"))?;
    ledger.load_baseline(workspace_copy_id, repo_id)
}

pub fn sync_save_baseline(store: &HostStore, baseline: &SyncBaseline) -> Result<(), CoreError> {
    let ledger =
        helm_sync::snapshot::FileSnapshotLedger::open(store.state_dir().join("snapshots"))?;
    ledger.save_baseline(baseline)?;

    // Also store a matching snapshot manifest & content blobs from the remote task directory
    // so subsequent `sync.read_blobs(..., snapshotId)` calls can reconstruct baseline `B`
    // even if the desktop cache is cleared or another client connects.
    if let Ok((mut ws, repo_dir, _, _)) =
        resolve_repo_target(store, &baseline.workspace_copy_id, Some(&baseline.repo_id))
    {
        let mut snap_entries = BTreeMap::new();
        for entry in &baseline.entries {
            if entry.kind == helm_core::protocol::ManifestEntryKind::File {
                if let Some(expected_sha) = entry.sha256.as_deref() {
                    if ledger.read_blob(expected_sha).ok().flatten().is_none() {
                        if let Ok(abs) = safe_join_rel(&repo_dir, &entry.rel_path) {
                            if let Ok(bytes) = fs::read(&abs) {
                                if sha256_hex(&bytes) == expected_sha {
                                    let _ = ledger.put_blob(&bytes);
                                }
                            }
                        }
                    }
                }
            }
            snap_entries.insert(entry.rel_path.clone(), entry.clone());
        }
        let canon_root = fs::canonicalize(&repo_dir).unwrap_or(repo_dir);
        let _ = ledger.save_snapshot(&helm_sync::snapshot::StoredSnapshot {
            snapshot_id: baseline.snapshot_id.clone(),
            label: format!("baseline-{}", baseline.repo_id.as_str()),
            created_at_ms: baseline.captured_at_ms,
            source_root: canon_root.to_string_lossy().into_owned(),
            entries: snap_entries,
        });

        let now = now_ms();
        if let Some(repo) = ws.repos.iter_mut().find(|r| r.repo_id == baseline.repo_id) {
            repo.baseline_snapshot_id = Some(baseline.snapshot_id.clone());
            if repo.sync_state == "uninitialized" {
                repo.sync_state = "synced".to_owned();
            }
        }
        ws.last_synced_at_ms = Some(now);
        ws.updated_at_ms = now;
        let _ = store.save_workspace(&ws);
        let _ = store.append_event(CloudEventPayload::WorkspaceUpdated { workspace: ws });
    }
    Ok(())
}

pub fn sync_list_restore_points(
    store: &HostStore,
    workspace_copy_id: &WorkspaceCopyId,
) -> Result<Vec<SyncRestorePoint>, CoreError> {
    let engine = helm_sync::apply::ApplyEngine::open(store.state_dir().join("sync_apply"))?;
    engine.list_restore_points(workspace_copy_id)
}

pub fn sync_restore_point(
    store: &HostStore,
    request_id: &RequestId,
    workspace_copy_id: &WorkspaceCopyId,
    restore_point_id: &RestorePointId,
    preview_only: bool,
) -> Result<SyncApplyResult, CoreError> {
    let Some(ws) = store.get_workspace(workspace_copy_id)? else {
        return Err(CoreError::bad_request("未找到指定工作副本"));
    };
    let mut target_roots = HashMap::new();
    for repo in &ws.repos {
        let dir = repo
            .task_abs_path
            .as_deref()
            .unwrap_or(&repo.remote_abs_path);
        target_roots.insert(repo.repo_id.clone(), PathBuf::from(dir));
    }
    let engine = helm_sync::apply::ApplyEngine::open(store.state_dir().join("sync_apply"))?;
    if preview_only {
        let (restore_paths, remove_paths) = engine.preview_restore_point(restore_point_id)?;
        let rp = engine
            .list_restore_points(workspace_copy_id)?
            .into_iter()
            .find(|p| &p.restore_point_id == restore_point_id);
        return Ok(SyncApplyResult {
            receipt: RequestReceipt {
                request_id: request_id.clone(),
                status: RequestReceiptStatus::Confirmed,
                action: "sync.restore_preview".to_owned(),
                updated_at_ms: now_ms(),
                detail: Some("恢复点预览".to_owned()),
            },
            restore_point: rp,
            applied_paths: restore_paths,
            deleted_paths: remove_paths,
            skipped_paths: Vec::new(),
            new_worktree_path: None,
            new_baseline_snapshot_id: None,
            stale_detected: Some(false),
            warnings: Vec::new(),
        });
    }
    engine.restore_from_point(request_id, workspace_copy_id, restore_point_id, &target_roots)
}

pub async fn sync_export_bundle(
    store: &HostStore,
    workspace_copy_id: &WorkspaceCopyId,
    repo_id: &RepoId,
    rev_range: &str,
) -> Result<Value, CoreError> {
    let (_, repo_dir, is_git, _) = resolve_repo_target(store, workspace_copy_id, Some(repo_id))?;
    if !is_git {
        return Err(CoreError::bad_request("普通文件夹不支持 Git bundle"));
    }
    let git_bin = resolve_git_bin(Some(&effective_service_path()));
    let tmp_bundle = store
        .state_dir()
        .join("tmp_bundles")
        .join(format!("{}.bundle", generate_id("bnd")));
    let _ = export_git_bundle(&git_bin, &repo_dir, rev_range, &tmp_bundle).await?;
    let bytes = fs::read(&tmp_bundle).map_err(|e| CoreError::io(e.to_string()))?;
    let _ = fs::remove_file(&tmp_bundle);
    let digest = sha256_hex(&bytes);
    let head_oid = verify_exact_oid(&git_bin, &repo_dir, "HEAD").await?;
    Ok(json!({
        "bundleBase64": base64::engine::general_purpose::STANDARD.encode(&bytes),
        "sha256": digest,
        "commitCount": 1,
        "headOid": head_oid,
    }))
}

pub async fn sync_import_bundle(
    store: &HostStore,
    workspace_copy_id: &WorkspaceCopyId,
    repo_id: &RepoId,
    task_id: &str,
    src_ref: &str,
    bundle_base64: &str,
    expected_sha256: &str,
) -> Result<Value, CoreError> {
    let (_, repo_dir, is_git, _) = resolve_repo_target(store, workspace_copy_id, Some(repo_id))?;
    if !is_git {
        return Err(CoreError::bad_request("普通文件夹不支持 Git bundle 导入"));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(bundle_base64)
        .map_err(|e| CoreError::bad_request(format!("无效的 bundle base64：{e}")))?;
    let actual_sha = sha256_hex(&bytes);
    if !expected_sha256.is_empty() && actual_sha != expected_sha256 {
        return Err(CoreError::bad_request("Git bundle SHA-256 校验失败"));
    }
    let tmp_bundle = store
        .state_dir()
        .join("tmp_bundles")
        .join(format!("{}.bundle", generate_id("imp")));
    if let Some(p) = tmp_bundle.parent() {
        fs::create_dir_all(p).map_err(|e| CoreError::io(e.to_string()))?;
    }
    fs::write(&tmp_bundle, &bytes).map_err(|e| CoreError::io(e.to_string()))?;

    let git_bin = resolve_git_bin(Some(&effective_service_path()));
    let res = import_git_bundle_to_task_ref(&git_bin, &repo_dir, &tmp_bundle, src_ref, task_id).await;
    let _ = fs::remove_file(&tmp_bundle);
    let imported_oid = res?;
    Ok(json!({
        "importedOid": imported_oid,
        "targetRef": format!("refs/helm/tasks/{task_id}/base"),
    }))
}

pub fn sync_capture_snapshot(
    store: &HostStore,
    workspace_copy_id: &WorkspaceCopyId,
    label: &str,
) -> Result<Value, CoreError> {
    let Some(mut ws) = store.get_workspace(workspace_copy_id)? else {
        return Err(CoreError::bad_request("未找到指定工作副本"));
    };
    let ledger =
        helm_sync::snapshot::FileSnapshotLedger::open(store.state_dir().join("snapshots"))?;
    let snap = ledger.capture_snapshot(
        Path::new(&ws.remote_task_path),
        label,
        &helm_sync::manifest::ScanOptions::default(),
    )?;
    if ws.origin_snapshot_id.is_none() {
        ws.origin_snapshot_id = Some(snap.snapshot_id.clone());
        if ws.repos.len() == 1 && ws.repos[0].baseline_snapshot_id.is_none() {
            ws.repos[0].baseline_snapshot_id = Some(snap.snapshot_id.clone());
            if ws.repos[0].sync_state == "uninitialized" {
                ws.repos[0].sync_state = "synced".to_owned();
            }
        }
        ws.updated_at_ms = now_ms();
        ws.last_synced_at_ms = Some(ws.updated_at_ms);
        store.save_workspace(&ws)?;
        store.append_event(CloudEventPayload::WorkspaceUpdated { workspace: ws })?;
    }
    Ok(json!({
        "snapshotId": snap.snapshot_id,
        "entriesCount": snap.entries.len(),
        "createdAtMs": snap.created_at_ms,
    }))
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn resolve_repo_target(
    store: &HostStore,
    workspace_copy_id: &WorkspaceCopyId,
    repo_id: Option<&RepoId>,
) -> Result<(WorkspaceCopy, PathBuf, bool, Option<String>), CoreError> {
    let Some(ws) = store.get_workspace(workspace_copy_id)? else {
        return Err(CoreError::bad_request(format!(
            "未找到工作副本 {workspace_copy_id}"
        )));
    };
    let repo = match repo_id {
        Some(rid) => ws
            .repos
            .iter()
            .find(|r| &r.repo_id == rid)
            .ok_or_else(|| CoreError::bad_request(format!("未找到仓库 {rid}")))?,
        None => ws
            .repos
            .first()
            .ok_or_else(|| CoreError::bad_request("工作副本中未配置任何目录映射"))?,
    };
    let dir = PathBuf::from(
        repo.task_abs_path
            .as_deref()
            .unwrap_or(&repo.remote_abs_path),
    );
    Ok((ws.clone(), dir, repo.is_git, repo.git_remote_url.clone()))
}

fn safe_join_rel(root: &Path, rel: &str) -> Result<PathBuf, CoreError> {
    let p = Path::new(rel);
    if p.is_absolute()
        || rel.contains('\0')
        || p.components()
            .any(|c| matches!(c, std::path::Component::ParentDir | std::path::Component::RootDir))
    {
        return Err(CoreError::bad_request(format!("非法相对路径：{rel}")));
    }
    Ok(root.join(p))
}

fn sanitize_seg(raw: &str) -> String {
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
    if s.is_empty() {
        "project".to_owned()
    } else {
        s
    }
}

/// Ensures sync baselines also support explicit per-file selective advance.
pub fn advance_sync_baseline_entries(
    store: &HostStore,
    workspace_copy_id: &WorkspaceCopyId,
    repo_id: &RepoId,
    confirmed_entries: &BTreeMap<String, Option<ManifestEntry>>,
) -> Result<SyncBaseline, CoreError> {
    let ledger =
        helm_sync::snapshot::FileSnapshotLedger::open(store.state_dir().join("snapshots"))?;
    let snap_id = SnapshotId::from(generate_id("snap"));
    ledger.advance_baseline_entries(
        workspace_copy_id,
        repo_id,
        confirmed_entries,
        snap_id,
        None,
        now_ms(),
    )
}
