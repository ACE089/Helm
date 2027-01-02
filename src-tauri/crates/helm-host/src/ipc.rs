//! Unix Domain Socket NDJSON IPC server (`daemon`) + SSH stdio bridge (`bridge`).
//!
//! Security & Lifecycle invariants:
//! - Socket file is created with mode `0600` inside a `0700` state directory only AFTER
//!   acquiring the exclusive single-instance `flock` lock.
//! - Every connecting peer is verified to have the same effective UID as the daemon
//!   (`SO_PEERCRED` on Linux, `getpeereid` on macOS).
//! - Client disconnects / SSH EOF cleanly close ONLY that connection without interrupting
//!   daemon runs, agent processes, or scheduled triggers.
//! - Implements the frozen #30 / #33 NDJSON `BridgeFrame` RPC contract 1:1.

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::io::AsRawFd;
use std::path::Path;
use std::sync::Arc;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{mpsc, watch};

use helm_core::protocol::{
    AgentConfigApplyRequest, AgentConfigScope, ApprovalResponseRequest, ApprovalStatus,
    BridgeFrame, CloudEventPayload, CloudHost, CoreError, HostConnectionState, HostId,
    HostSshConfig, ProjectId, RemoteAgentId, RemotePermissionMode, RepoId, RequestId,
    RestorePointId, RetryPartialPushRequest, RunId, RunWorkflowRequest, SyncBaseline,
    WorkflowDraft, WorkflowId, WorkflowNodeConfig, WorkflowTemplateId, WorkspaceCopyId, WorkspaceCreateRequest,
    WorkspaceMappingPatch, CLOUD_PROTOCOL_VERSION,
};
use helm_core::workflow::{build_template, next_fire_at_ms, validate_workflow, TemplateOptions};

use crate::agents::{
    apply_agent_config, get_agent_config_status, preview_agent_config, start_agent_login,
};
use crate::approvals::{
    expire_overdue_approvals_with_waiters, respond_to_approval, ApprovalWaiters,
};
use crate::doctor::{detect_isolation_mode, probe_capabilities, run_doctor};
use crate::executor::{RunControls, WorkflowExecutor};
use crate::recovery::reconcile_request;
use crate::store::{generate_id, now_ms, HostStore};
use crate::sync_rpc::{
    create_workspace, discover_remote_repos, sync_capture_snapshot, sync_export_bundle,
    sync_get_baseline, sync_import_bundle, sync_list_restore_points, sync_read_blobs,
    sync_restore_point, sync_save_baseline, sync_scan_manifest, sync_stage_apply,
    update_workspace_mappings, ReadBlobsParams, ScanManifestParams, StageApplyParams,
};

pub const HOST_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Central RPC dispatcher shared across all connected bridge clients.
#[derive(Clone)]
pub struct DaemonServer {
    pub store: HostStore,
    pub executor: WorkflowExecutor,
    pub waiters: ApprovalWaiters,
    pub controls: RunControls,
}

impl DaemonServer {
    pub fn new(
        store: HostStore,
        executor: WorkflowExecutor,
        waiters: ApprovalWaiters,
        controls: RunControls,
    ) -> Self {
        Self {
            store,
            executor,
            waiters,
            controls,
        }
    }

    pub async fn dispatch_request(
        &self,
        method: &str,
        params: Value,
    ) -> Result<Value, CoreError> {
        match method {
            // ---------------------------------------------------------------
            // Host
            // ---------------------------------------------------------------
            "host.doctor" => {
                let report = run_doctor(&self.store).await?;
                to_val(report)
            }
            "host.policy_update" => {
                let allow_push = params
                    .get("allowSingleUserAutoPush")
                    .and_then(Value::as_bool);
                let ceiling: Option<RemotePermissionMode> = params
                    .get("maxPermissionCeiling")
                    .filter(|v| !v.is_null())
                    .map(|v| serde_json::from_value(v.clone()).map_err(param_err))
                    .transpose()?;
                let label = params
                    .get("label")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let meta = self
                    .store
                    .update_host_policy(label, allow_push, ceiling)?;
                Ok(json!({
                    "ok": true,
                    "hostId": meta.host_id,
                    "allowSingleUserAutoPush": meta.allow_single_user_auto_push,
                    "maxPermissionCeiling": meta.max_permission_ceiling,
                }))
            }

            // ---------------------------------------------------------------
            // Remote Agent Config
            // ---------------------------------------------------------------
            "agent.config_status" => {
                let scope: AgentConfigScope = params
                    .get("scope")
                    .filter(|v| !v.is_null())
                    .map(|v| serde_json::from_value(v.clone()).map_err(param_err))
                    .transpose()?
                    .unwrap_or(AgentConfigScope::Host);
                let project_id: Option<ProjectId> = params
                    .get("projectId")
                    .filter(|v| !v.is_null())
                    .map(|v| serde_json::from_value(v.clone()).map_err(param_err))
                    .transpose()?;
                let list =
                    get_agent_config_status(&self.store, scope, project_id.as_ref()).await?;
                to_val(list)
            }
            "agent.config_preview" => {
                let req: AgentConfigApplyRequest = decode_direct_or_nested(&params, "request")?;
                let preview = preview_agent_config(&self.store, &req).await?;
                to_val(preview)
            }
            "agent.config_apply" => {
                let req: AgentConfigApplyRequest = decode_direct_or_nested(&params, "request")?;
                let status = apply_agent_config(&self.store, &req).await?;
                to_val(status)
            }
            "agent.redetect" => {
                let list =
                    get_agent_config_status(&self.store, AgentConfigScope::Host, None).await?;
                to_val(list)
            }
            "agent.login_start" => {
                let agent: RemoteAgentId = required_field(&params, "agent")?;
                let res = start_agent_login(&self.store, agent).await?;
                to_val(res)
            }

            // ---------------------------------------------------------------
            // Workspaces
            // ---------------------------------------------------------------
            "workspace.list" => to_val(self.store.list_workspaces()?),
            "workspace.get" => {
                let id: WorkspaceCopyId = required_field(&params, "workspaceCopyId")?;
                to_val(self.store.get_workspace(&id)?)
            }
            "workspace.create" => {
                let req: WorkspaceCreateRequest = decode_direct_or_nested(&params, "request")?;
                let (workspace, receipt) = create_workspace(&self.store, &req).await?;
                Ok(json!({
                    "workspace": workspace,
                    "receipt": receipt,
                }))
            }
            "workspace.update_mappings" => {
                let patch: WorkspaceMappingPatch = decode_direct_or_nested(&params, "patch")?;
                let ws = update_workspace_mappings(&self.store, &patch)?;
                to_val(ws)
            }
            "workspace.delete" => {
                let id: WorkspaceCopyId = required_field(&params, "workspaceCopyId")?;
                let force = params
                    .get("force")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if let Some(ws) = self.store.get_workspace(&id)? {
                    if ws.active_write_run_id.is_some() {
                        return Err(CoreError::forbidden(
                            "该工作副本有正在运行的任务，无法删除",
                        ));
                    }
                    if ws.has_unbrought_changes && !force {
                        return Err(CoreError::forbidden(
                            "该工作副本存在尚未带回或推送的变更；确认强制清理请传入 force=true",
                        ));
                    }
                }
                let deleted = self.store.delete_workspace(&id)?;
                Ok(json!({ "ok": deleted }))
            }
            "workspace.discover_repos" => {
                let remote_path: String = required_field(&params, "remotePath")?;
                let max_depth = params
                    .get("maxDepth")
                    .and_then(Value::as_u64)
                    .map(|v| v as u32);
                let list = discover_remote_repos(&remote_path, max_depth).await?;
                to_val(list)
            }

            // ---------------------------------------------------------------
            // Sync Primitives
            // ---------------------------------------------------------------
            "sync.scan_manifest" => {
                let req: ScanManifestParams = serde_json::from_value(params).map_err(param_err)?;
                to_val(sync_scan_manifest(&self.store, req).await?)
            }
            "sync.read_blobs" => {
                let req: ReadBlobsParams = serde_json::from_value(params).map_err(param_err)?;
                to_val(sync_read_blobs(&self.store, req)?)
            }
            "sync.stage_apply" => {
                let req: StageApplyParams = serde_json::from_value(params).map_err(param_err)?;
                to_val(sync_stage_apply(&self.store, req)?)
            }
            "sync.get_baseline" => {
                let ws_id: WorkspaceCopyId = required_field(&params, "workspaceCopyId")?;
                let repo_id: RepoId = required_field(&params, "repoId")?;
                to_val(sync_get_baseline(&self.store, &ws_id, &repo_id)?)
            }
            "sync.save_baseline" => {
                let baseline: SyncBaseline = decode_direct_or_nested(&params, "baseline")?;
                sync_save_baseline(&self.store, &baseline)?;
                Ok(json!({ "ok": true }))
            }
            "sync.list_restore_points" => {
                let ws_id: WorkspaceCopyId = required_field(&params, "workspaceCopyId")?;
                to_val(sync_list_restore_points(&self.store, &ws_id)?)
            }
            "sync.restore_point" => {
                let req_id: RequestId = params
                    .get("requestId")
                    .filter(|v| !v.is_null())
                    .map(|v| serde_json::from_value(v.clone()).map_err(param_err))
                    .transpose()?
                    .unwrap_or_else(|| RequestId::from(generate_id("restore")));
                let ws_id: WorkspaceCopyId = required_field(&params, "workspaceCopyId")?;
                let rp_id: RestorePointId = required_field(&params, "restorePointId")?;
                let preview_only = params
                    .get("previewOnly")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                to_val(sync_restore_point(
                    &self.store,
                    &req_id,
                    &ws_id,
                    &rp_id,
                    preview_only,
                )?)
            }
            "sync.export_bundle" => {
                let ws_id: WorkspaceCopyId = required_field(&params, "workspaceCopyId")?;
                let repo_id: RepoId = required_field(&params, "repoId")?;
                let rev_range = params
                    .get("revRange")
                    .and_then(Value::as_str)
                    .unwrap_or("HEAD");
                sync_export_bundle(&self.store, &ws_id, &repo_id, rev_range).await
            }
            "sync.import_bundle" => {
                let ws_id: WorkspaceCopyId = required_field(&params, "workspaceCopyId")?;
                let repo_id: RepoId = required_field(&params, "repoId")?;
                let task_id: String = required_field(&params, "taskId")?;
                let src_ref: String = required_field(&params, "srcRef")?;
                let bundle_base64: String = required_field(&params, "bundleBase64")?;
                let expected_sha = params
                    .get("sha256")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                sync_import_bundle(
                    &self.store,
                    &ws_id,
                    &repo_id,
                    &task_id,
                    &src_ref,
                    &bundle_base64,
                    expected_sha,
                )
                .await
            }
            "sync.capture_snapshot" => {
                let ws_id: WorkspaceCopyId = required_field(&params, "workspaceCopyId")?;
                let label = params
                    .get("label")
                    .and_then(Value::as_str)
                    .unwrap_or("远端快照");
                sync_capture_snapshot(&self.store, &ws_id, label)
            }

            // ---------------------------------------------------------------
            // Workflows
            // ---------------------------------------------------------------
            "workflow.list" => to_val(self.store.list_workflows()?),
            "workflow.get" => {
                let wf_id: WorkflowId = required_field(&params, "workflowId")?;
                to_val(self.store.get_workflow(&wf_id)?)
            }
            "workflow.create_from_template" => {
                let template_id: WorkflowTemplateId = required_field(&params, "templateId")?;
                let meta = self.store.host_meta()?;
                let host_id: HostId = params
                    .get("hostId")
                    .filter(|v| !v.is_null())
                    .map(|v| serde_json::from_value(v.clone()).map_err(param_err))
                    .transpose()?
                    .unwrap_or(meta.host_id);
                let project_id: Option<ProjectId> = params
                    .get("projectId")
                    .filter(|v| !v.is_null())
                    .map(|v| serde_json::from_value(v.clone()).map_err(param_err))
                    .transpose()?;
                let workspace_copy_id: Option<WorkspaceCopyId> = params
                    .get("workspaceCopyId")
                    .filter(|v| !v.is_null())
                    .map(|v| serde_json::from_value(v.clone()).map_err(param_err))
                    .transpose()?;
                let no_git_mode = params
                    .get("noGitMode")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let name = params
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let workspace = match &workspace_copy_id {
                    Some(id) => Some(self.store.get_workspace(id)?
                        .ok_or_else(|| CoreError::bad_request("未找到指定工作副本"))?),
                    None => None,
                };
                let repo_ids: Vec<RepoId> = workspace.iter()
                    .flat_map(|ws| &ws.repos).map(|r| r.repo_id.clone()).collect();
                let mut draft = build_template(
                    template_id,
                    TemplateOptions {
                        workflow_id: WorkflowId::from(generate_id("wf")),
                        host_id,
                        project_id: workspace.as_ref().map(|ws| ws.project_id.clone()).or(project_id),
                        workspace_copy_id,
                        no_git_mode: no_git_mode || workspace.as_ref().is_some_and(|ws| !ws.is_git),
                        name,
                        timezone: None,
                        repo_ids,
                        now_ms: now_ms(),
                    },
                );
                if let Some(ws) = workspace {
                    for node in &mut draft.nodes {
                        if let WorkflowNodeConfig::Workspace { source_mode, snapshot_id, .. } = &mut node.config {
                            if source_mode == "uploadedSnapshot" {
                                *snapshot_id = ws.origin_snapshot_id.clone();
                            }
                        }
                    }
                }
                let rec = self.store.save_workflow_draft(draft)?;
                to_val(rec)
            }
            "workflow.save_draft" => {
                let draft: WorkflowDraft = decode_direct_or_nested(&params, "draft")?;
                let rec = self.store.save_workflow_draft(draft)?;
                to_val(rec)
            }
            "workflow.validate" => {
                let draft: WorkflowDraft = decode_direct_or_nested(&params, "draft")?;
                let host = self.virtual_cloud_host().await?;
                let res = validate_workflow(&draft, Some(&host));
                to_val(res)
            }
            "workflow.publish" => {
                let wf_id: WorkflowId = required_field(&params, "workflowId")?;
                let draft_rev = params
                    .get("draftRevision")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let Some(rec) = self.store.get_workflow(&wf_id)? else {
                    return Err(CoreError::bad_request(format!("未找到工作流 {wf_id}")));
                };
                let host = self.virtual_cloud_host().await?;
                let validation = validate_workflow(&rec.draft, Some(&host));
                if !validation.valid {
                    let msg = validation
                        .diagnostics
                        .iter()
                        .filter(|d| d.severity == "error")
                        .map(|d| d.message.as_str())
                        .collect::<Vec<_>>()
                        .join("；");
                    return Err(CoreError::bad_request(format!(
                        "工作流预检未通过，无法启用：{msg}"
                    )));
                }
                let next_fire = next_fire_at_ms(&rec.draft.trigger, now_ms())
                    .ok()
                    .flatten();
                let workspace = match &rec.draft.workspace_copy_id {
                    Some(id) => Some(self.store.get_workspace(id)?
                        .ok_or_else(|| CoreError::bad_request("未找到指定工作副本"))?),
                    None => None,
                };
                for node in &rec.draft.nodes {
                    if let WorkflowNodeConfig::Workspace { source_mode, snapshot_id, .. } = &node.config {
                        let ws = workspace.as_ref().ok_or_else(|| CoreError::bad_request("请先关联工作副本"))?;
                        if source_mode == "uploadedSnapshot" {
                            let ledger = helm_sync::snapshot::FileSnapshotLedger::open(self.store.state_dir().join("snapshots"))?;
                            let snapshot = snapshot_id.as_ref().map(|id| ledger.load_snapshot(id)).transpose()?.flatten();
                            if snapshot.is_none_or(|snap| {
                                fs::canonicalize(&ws.remote_task_path).ok().as_deref() != Some(Path::new(&snap.source_root))
                            }) {
                                return Err(CoreError::bad_request("输入快照不存在或与当前工作副本不匹配，请重新确认"));
                            }
                        }
                    }
                }
                let input_ready = true;
                let updated = self.store.publish_workflow_version(
                    &wf_id,
                    draft_rev,
                    next_fire,
                    input_ready,
                )?;
                to_val(updated)
            }
            "workflow.toggle_enabled" => {
                let wf_id: WorkflowId = required_field(&params, "workflowId")?;
                let enabled: bool = required_field(&params, "enabled")?;
                let next_fire = if enabled {
                    self.store
                        .get_workflow(&wf_id)?
                        .and_then(|r| r.published)
                        .and_then(|v| {
                            next_fire_at_ms(&v.draft_snapshot.trigger, now_ms())
                                .ok()
                                .flatten()
                        })
                } else {
                    None
                };
                let updated = self
                    .store
                    .set_workflow_enabled(&wf_id, enabled, next_fire)?;
                to_val(updated)
            }
            "workflow.delete" => {
                let wf_id: WorkflowId = required_field(&params, "workflowId")?;
                let deleted = self.store.delete_workflow(&wf_id)?;
                Ok(json!({ "ok": deleted }))
            }

            // ---------------------------------------------------------------
            // Runs & Receipts
            // ---------------------------------------------------------------
            "run.start" => {
                let req: RunWorkflowRequest = decode_direct_or_nested(&params, "request")?;
                let (run, receipt) = self.executor.start_run(&req, "manual", None).await?;
                Ok(json!({
                    "run": run,
                    "receipt": receipt,
                }))
            }
            "run.cancel" => {
                let req_id: RequestId = required_field(&params, "requestId")?;
                let run_id: RunId = required_field(&params, "runId")?;
                let receipt = self.executor.cancel_run(&req_id, &run_id)?;
                to_val(receipt)
            }
            "run.list" => {
                let wf_id: Option<WorkflowId> = params
                    .get("workflowId")
                    .filter(|v| !v.is_null())
                    .map(|v| serde_json::from_value(v.clone()).map_err(param_err))
                    .transpose()?;
                to_val(self.store.list_runs(wf_id.as_ref())?)
            }
            "run.get_report" => {
                let run_id: RunId = required_field(&params, "runId")?;
                to_val(self.store.get_run_report(&run_id)?)
            }
            "run.retry_partial_push" => {
                let req: RetryPartialPushRequest = decode_direct_or_nested(&params, "request")?;
                let (report, receipt) = self.executor.retry_partial_push(&req).await?;
                Ok(json!({
                    "report": report,
                    "receipt": receipt,
                }))
            }
            "request.reconcile" => {
                let req_id: RequestId = required_field(&params, "requestId")?;
                let receipt = reconcile_request(&self.store, &req_id).await?;
                to_val(receipt)
            }

            // ---------------------------------------------------------------
            // Approvals & Events
            // ---------------------------------------------------------------
            "approval.list" => {
                let _ = expire_overdue_approvals_with_waiters(&self.store, Some(&self.waiters));
                let status: Option<ApprovalStatus> = params
                    .get("status")
                    .filter(|v| !v.is_null())
                    .map(|v| serde_json::from_value(v.clone()).map_err(param_err))
                    .transpose()?;
                to_val(self.store.list_approvals(status)?)
            }
            "approval.respond" => {
                let req: ApprovalResponseRequest = decode_direct_or_nested(&params, "request")?;
                let res = respond_to_approval(&self.store, &self.waiters, &req, None)?;
                to_val(res)
            }
            "events.poll" => {
                let since_seq = params
                    .get("sinceSeq")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let limit = params
                    .get("limit")
                    .and_then(Value::as_u64)
                    .map(|v| v.clamp(1, 500) as usize)
                    .unwrap_or(200);
                to_val(self.store.poll_events(since_seq, limit)?)
            }

            other => Err(CoreError::new(
                "method_not_found",
                format!("不支持的 RPC 方法：{other}"),
            )),
        }
    }

    async fn virtual_cloud_host(&self) -> Result<CloudHost, CoreError> {
        let meta = self.store.host_meta()?;
        let caps = probe_capabilities(self.store.state_dir()).await;
        let (_iso, _) = detect_isolation_mode();
        Ok(CloudHost {
            host_id: meta.host_id,
            label: meta.label,
            ssh: HostSshConfig {
                ssh_target: "localhost".to_owned(),
                user: None,
                port: None,
                identity_file: None,
                jump_host: None,
                remote_bin_path: None,
                state_dir: Some(self.store.state_dir().to_string_lossy().into_owned()),
            },
            connection_state: HostConnectionState::Connected,
            last_error: None,
            last_connected_at_ms: Some(now_ms()),
            last_event_seq: self.store.latest_event_seq().unwrap_or(0),
            capabilities: Some(caps),
            allow_single_user_auto_push: meta.allow_single_user_auto_push,
            max_permission_ceiling: meta.max_permission_ceiling,
            created_at_ms: meta.created_at_ms,
            updated_at_ms: meta.updated_at_ms,
        })
    }
}

// ---------------------------------------------------------------------------
// Unix Socket Daemon Server
// ---------------------------------------------------------------------------

/// Binds and secures the Unix domain socket (`0600`) before starting the accept loop.
pub fn bind_unix_socket(socket_path: &Path) -> Result<UnixListener, CoreError> {
    if let Some(parent) = socket_path.parent() {
        fs::create_dir_all(parent).map_err(|e| CoreError::io(e.to_string()))?;
        let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
    }

    // Safe to remove stale socket path because caller already holds the exclusive `InstanceLock`.
    if socket_path.exists() {
        let _ = fs::remove_file(socket_path);
    }

    let listener = UnixListener::bind(socket_path).map_err(|e| {
        CoreError::io(format!(
            "绑定 Unix Socket 失败（{}）：{e}",
            socket_path.display()
        ))
    })?;
    fs::set_permissions(socket_path, fs::Permissions::from_mode(0o600)).map_err(|e| {
        CoreError::io(format!(
            "设置 Unix Socket 权限 0600 失败（{}）：{e}",
            socket_path.display()
        ))
    })?;
    Ok(listener)
}

/// Serves NDJSON `BridgeFrame` traffic on an already-bound `UnixListener` until `shutdown_rx` signals `true`.
pub async fn serve_unix_listener(
    listener: UnixListener,
    socket_path: &Path,
    server: Arc<DaemonServer>,
    mut shutdown_rx: watch::Receiver<bool>,
) -> Result<(), CoreError> {
    loop {
        tokio::select! {
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    break;
                }
            }
            accept_res = listener.accept() => {
                match accept_res {
                    Ok((stream, _addr)) => {
                        if let Err(err) = verify_peer_uid(&stream) {
                            eprintln!("helm-host: rejected socket peer: {}", err.message);
                            continue;
                        }
                        let srv = Arc::clone(&server);
                        tokio::spawn(async move {
                            handle_client_stream(stream, srv).await;
                        });
                    }
                    Err(err) => {
                        eprintln!("helm-host: accept error: {err}");
                        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    }
                }
            }
        }
    }

    let _ = fs::remove_file(socket_path);
    Ok(())
}

/// Convenience helper binding + serving a Unix domain socket.
pub async fn serve_unix_socket(
    socket_path: &Path,
    server: Arc<DaemonServer>,
    shutdown_rx: watch::Receiver<bool>,
) -> Result<(), CoreError> {
    let listener = bind_unix_socket(socket_path)?;
    serve_unix_listener(listener, socket_path, server, shutdown_rx).await
}

/// Verifies connecting Unix socket peer matches the daemon's effective UID.
pub fn verify_peer_uid(stream: &UnixStream) -> Result<(), CoreError> {
    let my_uid = unsafe { libc::geteuid() };
    let fd = stream.as_raw_fd();

    #[cfg(any(target_os = "macos", target_os = "freebsd", target_os = "openbsd", target_os = "netbsd"))]
    {
        let mut euid: libc::uid_t = 0;
        let mut egid: libc::gid_t = 0;
        let rc = unsafe { libc::getpeereid(fd, &mut euid, &mut egid) };
        if rc != 0 {
            return Err(CoreError::forbidden("无法验证本地 Socket 对端 UID"));
        }
        if euid != my_uid {
            return Err(CoreError::forbidden(format!(
                "拒绝非当前用户进程访问（peer uid={euid}, daemon uid={my_uid}）"
            )));
        }
        Ok(())
    }

    #[cfg(target_os = "linux")]
    {
        let mut cred = libc::ucred {
            pid: 0,
            uid: 0,
            gid: 0,
        };
        let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
        let rc = unsafe {
            libc::getsockopt(
                fd,
                libc::SOL_SOCKET,
                libc::SO_PEERCRED,
                (&mut cred as *mut libc::ucred).cast(),
                &mut len,
            )
        };
        if rc != 0 {
            return Err(CoreError::forbidden("无法验证本地 Socket 对端凭据"));
        }
        if cred.uid != my_uid {
            return Err(CoreError::forbidden(format!(
                "拒绝非当前用户进程访问（peer uid={}, daemon uid={my_uid}）",
                cred.uid
            )));
        }
        Ok(())
    }
}

async fn handle_client_stream(stream: UnixStream, server: Arc<DaemonServer>) {
    let (read_half, mut write_half) = stream.into_split();
    let mut reader = BufReader::new(read_half);
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<BridgeFrame>();

    let writer_task = tokio::spawn(async move {
        while let Some(frame) = out_rx.recv().await {
            let Ok(mut line) = serde_json::to_string(&frame) else {
                continue;
            };
            line.push('\n');
            if write_half.write_all(line.as_bytes()).await.is_err() {
                break;
            }
            if write_half.flush().await.is_err() {
                break;
            }
        }
    });

    let mut event_sub_task: Option<tokio::task::JoinHandle<()>> = None;
    let mut line = String::new();

    loop {
        line.clear();
        let n = match reader.read_line(&mut line).await {
            Ok(n) => n,
            Err(_) => break,
        };
        if n == 0 {
            // Client disconnected (e.g., SSH bridge EOF): exit ONLY this connection task.
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let frame: BridgeFrame = match serde_json::from_str(trimmed) {
            Ok(f) => f,
            Err(err) => {
                let _ = out_tx.send(BridgeFrame::Response {
                    id: RequestId::from(""),
                    result: None,
                    error: Some(CoreError::bad_request(format!("无效的协议帧：{err}"))),
                });
                continue;
            }
        };

        match frame {
            BridgeFrame::Hello { since_seq, .. } => {
                let meta = match server.store.host_meta() {
                    Ok(m) => m,
                    Err(_) => break,
                };
                // Subscribe BEFORE querying backlog so no events slip in the gap.
                let mut broadcast_rx = server.store.subscribe_events();
                let latest_seq = server.store.latest_event_seq().unwrap_or(0);
                let _ = out_tx.send(BridgeFrame::Welcome {
                    protocol_version: CLOUD_PROTOCOL_VERSION,
                    host_id: meta.host_id,
                    host_version: HOST_VERSION.to_owned(),
                    latest_seq,
                });

                // Replay missed events strictly > since_seq (M5 catch-up).
                let mut last_sent_seq = since_seq.unwrap_or(latest_seq);
                if let Some(after) = since_seq {
                    let mut cursor = after;
                    loop {
                        let Ok(polled) = server.store.poll_events(cursor, 200) else {
                            break;
                        };
                        for ev in polled.events {
                            if ev.seq > last_sent_seq {
                                last_sent_seq = ev.seq;
                            }
                            if out_tx.send(BridgeFrame::Event { event: ev }).is_err() {
                                break;
                            }
                        }
                        if !polled.has_more || polled.last_seq <= cursor {
                            break;
                        }
                        cursor = last_sent_seq;
                    }
                }

                // Forward live broadcast events strictly after `last_sent_seq`.
                if let Some(prev) = event_sub_task.take() {
                    prev.abort();
                }
                let ev_tx = out_tx.clone();
                event_sub_task = Some(tokio::spawn(async move {
                    let mut high_water = last_sent_seq;
                    loop {
                        match broadcast_rx.recv().await {
                            Ok(ev) => {
                                if ev.seq <= high_water {
                                    continue;
                                }
                                high_water = ev.seq;
                                if ev_tx.send(BridgeFrame::Event { event: ev }).is_err() {
                                    break;
                                }
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                                // Client can always catch up deterministically via `events.poll`.
                                continue;
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                        }
                    }
                }));
            }
            BridgeFrame::Ping { ts_ms } => {
                let _ = out_tx.send(BridgeFrame::Pong { ts_ms });
            }
            BridgeFrame::Request {
                id,
                method,
                params,
                ..
            } => {
                let srv = Arc::clone(&server);
                let tx = out_tx.clone();
                tokio::spawn(async move {
                    let resp = match srv.dispatch_request(&method, params).await {
                        Ok(result) => BridgeFrame::Response {
                            id,
                            result: Some(result),
                            error: None,
                        },
                        Err(err) => BridgeFrame::Response {
                            id,
                            result: None,
                            error: Some(err),
                        },
                    };
                    let _ = tx.send(resp);
                });
            }
            BridgeFrame::Welcome { .. }
            | BridgeFrame::Response { .. }
            | BridgeFrame::Event { .. }
            | BridgeFrame::Pong { .. } => {}
        }
    }

    if let Some(t) = event_sub_task {
        t.abort();
    }
    drop(out_tx);
    let _ = writer_task.await;
}

// ---------------------------------------------------------------------------
// Stdio <-> Unix Socket Bridge (`helm-host bridge`)
// ---------------------------------------------------------------------------

/// Lightweight NDJSON stdio <-> Unix socket proxy invoked over `ssh -T ... -- helm-host bridge`.
/// Exits cleanly with code 0 when stdin closes (SSH disconnect), leaving the daemon untouched.
pub async fn run_bridge(socket_path: &Path) -> Result<(), CoreError> {
    let stream = UnixStream::connect(socket_path).await.map_err(|e| {
        CoreError::new(
            "daemon_unreachable",
            format!(
                "无法连接本地 helm-host 守护进程（{}）：{e}。请先启动 `helm-host daemon`",
                socket_path.display()
            ),
        )
    })?;

    let (mut sock_read, mut sock_write) = stream.into_split();
    let (in_tx, mut in_rx) = mpsc::channel::<Vec<u8>>(64);
    let (out_tx, mut out_rx) = mpsc::channel::<Vec<u8>>(64);

    // Blocking stdin reader thread -> async channel -> Unix socket writer
    let _stdin_reader = tokio::task::spawn_blocking(move || {
        use std::io::Read as _;
        let mut stdin = std::io::stdin().lock();
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            match stdin.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if in_tx.blocking_send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });

    // Blocking stdout writer thread <- async channel <- Unix socket reader
    let stdout_writer = tokio::task::spawn_blocking(move || {
        use std::io::Write as _;
        let mut stdout = std::io::stdout().lock();
        while let Some(chunk) = out_rx.blocking_recv() {
            if stdout.write_all(&chunk).is_err() {
                break;
            }
            if stdout.flush().is_err() {
                break;
            }
        }
    });

    let to_sock = tokio::spawn(async move {
        while let Some(chunk) = in_rx.recv().await {
            if sock_write.write_all(&chunk).await.is_err() {
                break;
            }
            if sock_write.flush().await.is_err() {
                break;
            }
        }
        let _ = sock_write.shutdown().await;
    });

    let to_stdout = tokio::spawn(async move {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            match tokio::io::AsyncReadExt::read(&mut sock_read, &mut buf).await {
                Ok(0) => break,
                Ok(n) => {
                    if out_tx.send(buf[..n].to_vec()).await.is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });

    tokio::select! {
        _ = to_sock => {}
        _ = to_stdout => {}
    }
    drop(stdout_writer);
    Ok(())
}

// ---------------------------------------------------------------------------
// JSON Helpers
// ---------------------------------------------------------------------------

fn to_val<T: serde::Serialize>(v: T) -> Result<Value, CoreError> {
    serde_json::to_value(v).map_err(|e| CoreError::io(format!("序列化 RPC 响应失败：{e}")))
}

fn param_err(err: serde_json::Error) -> CoreError {
    CoreError::bad_request(format!("无效的 RPC 参数：{err}"))
}

fn required_field<T: serde::de::DeserializeOwned>(
    params: &Value,
    key: &str,
) -> Result<T, CoreError> {
    let val = params
        .get(key)
        .ok_or_else(|| CoreError::bad_request(format!("缺少必要参数：{key}")))?;
    serde_json::from_value(val.clone()).map_err(param_err)
}

fn decode_direct_or_nested<T: serde::de::DeserializeOwned>(
    params: &Value,
    nested_key: &str,
) -> Result<T, CoreError> {
    if let Some(inner) = params.get(nested_key) {
        if let Ok(parsed) = serde_json::from_value::<T>(inner.clone()) {
            return Ok(parsed);
        }
    }
    serde_json::from_value::<T>(params.clone()).map_err(param_err)
}

#[allow(dead_code)]
fn _assert_event_type(_: CloudEventPayload) {}
