//! Central Mac-side `CloudManager` orchestrating host connections, RPC routing,
//! event emission (`"cloud-host-status"` & `"cloud-event"`), incremental `sinceSeq`
//! catch-up on reconnect, and graceful shutdown (closing ONLY local SSH bridges).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::de::DeserializeOwned;
use serde_json::{json, Value};

use helm_core::protocol::{
    AgentConfigApplyRequest, AgentConfigPreview, AgentConfigScope, AgentConfigStatus,
    AgentLoginStartResult, ApprovalRequest, ApprovalResponseRequest, ApprovalResponseResult,
    ApprovalStatus, CloudHost, CloudHostInput, CloudHostPatch, CloudHostStatusEvent, CoreError,
    DiscoveredRemoteRepo, HostConnectionState, HostDoctorReport, HostId, PollEventsResult,
    ProjectId, RemoteAgentId, RequestId, RequestReceipt, RequestReceiptStatus, RestorePointId,
    RetryPartialPushRequest, RunId, RunReport, RunSummary, RunWorkflowRequest,
    SequencedCloudEvent, SyncApplyRequest, SyncApplyResult, SyncComparison, SyncDirection,
    SyncDiffItem, SyncOpenWorktreeRequest, SyncOpenWorktreeResult, SyncPreviewRequest,
    SyncPreviewResult, SyncResolveConflictRequest, SyncRestorePoint, WorkflowDraft, WorkflowId,
    WorkflowRecord, WorkflowTemplateId, WorkflowValidationResult, WorkspaceCopy, WorkspaceCopyId,
    WorkspaceCreateRequest, WorkspaceEntryMode, WorkspaceMappingPatch,
};

use super::registry::{now_ms, HostRegistry};
use super::ssh_transport::{SshBridgeConnection, TransportConfig};
use super::sync_orchestrator::SyncOrchestrator;

pub type HostStatusSink = Arc<dyn Fn(CloudHostStatusEvent) + Send + Sync>;
pub type CloudEventSink = Arc<dyn Fn(SequencedCloudEvent) + Send + Sync>;

// Event envelopes and nested records must use the same desktop registry identity.
// Otherwise a replay can overwrite a correctly routed list response with the daemon's own ID.
fn map_event_host(event: &mut SequencedCloudEvent, id: &HostId, label: &str) {
    use helm_core::protocol::CloudEventPayload::*;
    event.host_id = id.clone();
    match &mut event.payload {
        HostStatus { status } => status.host_id = id.clone(),
        WorkspaceUpdated { workspace } => {
            workspace.host_id = id.clone();
            workspace.host_label = label.to_owned();
        }
        WorkflowUpdated { workflow } => {
            workflow.draft.host_id = id.clone();
            if let Some(version) = &mut workflow.published {
                version.draft_snapshot.host_id = id.clone();
            }
            if let Some(run) = &mut workflow.last_run {
                run.host_id = id.clone();
                run.host_label = label.to_owned();
            }
        }
        RunUpdated { run } => {
            run.host_id = id.clone();
            run.host_label = label.to_owned();
        }
        ApprovalCreated { approval } | ApprovalUpdated { approval } => {
            approval.host_id = id.clone();
            approval.host_label = label.to_owned();
        }
        StepUpdated { .. } | ReceiptUpdated { .. } => {}
    }
}

pub struct CloudManager {
    pub(crate) registry: Arc<HostRegistry>,
    connections: Arc<Mutex<HashMap<String, Arc<SshBridgeConnection>>>>,
    /// Cache mapping `workspaceCopyId` / `workflowId` / `runId` / `approvalId` -> `hostId`
    /// so single-ID commands route directly to the owning host without scanning when known.
    workspace_hosts: Arc<Mutex<HashMap<String, HostId>>>,
    workflow_hosts: Arc<Mutex<HashMap<String, HostId>>>,
    run_hosts: Arc<Mutex<HashMap<String, HostId>>>,
    approval_hosts: Arc<Mutex<HashMap<String, HostId>>>,
    /// Local record of requests whose transport dropped mid-flight (`pendingVerification`).
    pending_receipts: Arc<Mutex<HashMap<String, RequestReceipt>>>,
    pub(crate) sync_state_dir: PathBuf,
    transport_config: Mutex<TransportConfig>,
    status_sink: HostStatusSink,
    event_sink: CloudEventSink,
}

impl CloudManager {
    pub fn new(
        app_data_dir: &Path,
        status_sink: HostStatusSink,
        event_sink: CloudEventSink,
    ) -> Arc<Self> {
        Self::with_transport(app_data_dir, TransportConfig::default(), status_sink, event_sink)
    }

    pub fn with_transport(
        app_data_dir: &Path,
        transport_config: TransportConfig,
        status_sink: HostStatusSink,
        event_sink: CloudEventSink,
    ) -> Arc<Self> {
        let sync_state_dir = app_data_dir.join("cloud_sync_state");
        let _ = std::fs::create_dir_all(&sync_state_dir);
        Arc::new(Self {
            registry: Arc::new(HostRegistry::open(app_data_dir)),
            connections: Arc::new(Mutex::new(HashMap::new())),
            workspace_hosts: Arc::new(Mutex::new(HashMap::new())),
            workflow_hosts: Arc::new(Mutex::new(HashMap::new())),
            run_hosts: Arc::new(Mutex::new(HashMap::new())),
            approval_hosts: Arc::new(Mutex::new(HashMap::new())),
            pending_receipts: Arc::new(Mutex::new(HashMap::new())),
            sync_state_dir,
            transport_config: Mutex::new(transport_config),
            status_sink,
            event_sink,
        })
    }

    pub fn set_transport_config(&self, config: TransportConfig) {
        *self.transport_config.lock().unwrap() = config;
    }

    fn emit_host_status(&self, host: &CloudHost) {
        (self.status_sink)(CloudHostStatusEvent {
            host_id: host.host_id.clone(),
            connection_state: host.connection_state,
            last_error: host.last_error.clone(),
            last_connected_at_ms: host.last_connected_at_ms,
            capabilities: host.capabilities.clone(),
        });
    }

    /// Gracefully disconnects ALL local SSH bridge processes on Helm app exit.
    /// Remote `helm-host` daemons, sessions, and scheduled workflows stay alive!
    pub fn disconnect_all_local_bridges(&self) {
        let conns: Vec<(String, Arc<SshBridgeConnection>)> =
            self.connections.lock().unwrap().drain().collect();
        for (host_id, conn) in conns {
            conn.close_local_bridge();
            self.registry.set_connection_state(
                &HostId::from(host_id),
                HostConnectionState::Disconnected,
                None,
                None,
                None,
            );
        }
    }

    // -----------------------------------------------------------------------
    // Hosts (7 commands)
    // -----------------------------------------------------------------------

    pub fn list_hosts(&self) -> Vec<CloudHost> {
        self.registry.list()
    }

    pub fn add_host(&self, input: CloudHostInput) -> Result<CloudHost, CoreError> {
        let host = self.registry.add(input)?;
        self.emit_host_status(&host);
        Ok(host)
    }

    pub async fn update_host(&self, patch: CloudHostPatch) -> Result<CloudHost, CoreError> {
        let policy_changed =
            patch.allow_single_user_auto_push.is_some() || patch.max_permission_ceiling.is_some();
        let host = self.registry.update(patch)?;
        // Push updated policy to connected daemon immediately so Decision #10 stays synced.
        if policy_changed {
            if let Some(conn) = self.live_connection(&host.host_id) {
                let _ = conn
                    .request(
                        "host.policy_update",
                        json!({
                            "allowSingleUserAutoPush": host.allow_single_user_auto_push,
                            "maxPermissionCeiling": host.max_permission_ceiling,
                        }),
                    )
                    .await;
            }
        }
        self.emit_host_status(&host);
        Ok(host)
    }

    pub fn remove_host(&self, host_id: &HostId) -> Result<(), CoreError> {
        if let Some(conn) = self.connections.lock().unwrap().remove(host_id.as_str()) {
            conn.close_local_bridge();
        }
        self.registry.remove(host_id)
    }

    pub async fn connect_host(&self, host_id: &HostId) -> Result<CloudHost, CoreError> {
        let host = self
            .registry
            .get(host_id)
            .ok_or_else(|| CoreError::new("host_not_found", "未找到指定主机"))?;

        // Close any stale bridge before reconnecting.
        if let Some(old) = self.connections.lock().unwrap().remove(host_id.as_str()) {
            old.close_local_bridge();
        }

        if let Some(connecting) = self.registry.set_connection_state(
            host_id,
            HostConnectionState::Connecting,
            None,
            None,
            None,
        ) {
            self.emit_host_status(&connecting);
        }

        let cfg = self.transport_config.lock().unwrap().clone();
        let since_seq = (host.last_event_seq > 0).then_some(host.last_event_seq);

        let reg_for_event = Arc::clone(&self.registry);
        let sink_for_event = Arc::clone(&self.event_sink);
        let ws_map_for_event = Arc::clone(&self.workspace_hosts);
        let wf_map_for_event = Arc::clone(&self.workflow_hosts);
        let run_map_for_event = Arc::clone(&self.run_hosts);
        let appr_map_for_event = Arc::clone(&self.approval_hosts);
        let on_event = Arc::new(move |mut ev: SequencedCloudEvent| {
            let Some(host) = reg_for_event.get(&ev.host_id) else { return };
            map_event_host(&mut ev, &host.host_id, &host.label);
            reg_for_event.advance_event_seq(&ev.host_id, ev.seq);
            match &ev.payload {
                helm_core::protocol::CloudEventPayload::WorkspaceUpdated { workspace } => {
                    ws_map_for_event
                        .lock()
                        .unwrap()
                        .insert(workspace.workspace_copy_id.0.clone(), ev.host_id.clone());
                }
                helm_core::protocol::CloudEventPayload::WorkflowUpdated { workflow } => {
                    wf_map_for_event
                        .lock()
                        .unwrap()
                        .insert(workflow.workflow_id.0.clone(), ev.host_id.clone());
                }
                helm_core::protocol::CloudEventPayload::RunUpdated { run } => {
                    run_map_for_event
                        .lock()
                        .unwrap()
                        .insert(run.run_id.0.clone(), ev.host_id.clone());
                }
                helm_core::protocol::CloudEventPayload::ApprovalCreated { approval }
                | helm_core::protocol::CloudEventPayload::ApprovalUpdated { approval } => {
                    appr_map_for_event
                        .lock()
                        .unwrap()
                        .insert(approval.approval_id.0.clone(), ev.host_id.clone());
                }
                _ => {}
            }
            (sink_for_event)(ev);
        });

        let reg_for_disc = Arc::clone(&self.registry);
        let conns_for_disc = Arc::clone(&self.connections);
        let status_sink_for_disc = Arc::clone(&self.status_sink);
        let on_disconnect = Arc::new(move |hid: HostId, reason: Option<String>| {
            conns_for_disc.lock().unwrap().remove(hid.as_str());
            let new_state = if reason.is_some() {
                HostConnectionState::Degraded
            } else {
                HostConnectionState::Disconnected
            };
            if let Some(updated) =
                reg_for_disc.set_connection_state(&hid, new_state, reason, None, None)
            {
                (status_sink_for_disc)(CloudHostStatusEvent {
                    host_id: updated.host_id,
                    connection_state: updated.connection_state,
                    last_error: updated.last_error,
                    last_connected_at_ms: updated.last_connected_at_ms,
                    capabilities: updated.capabilities,
                });
            }
        });

        let conn = match SshBridgeConnection::connect(
            host_id.clone(),
            &host.ssh,
            since_seq,
            &cfg,
            on_event,
            on_disconnect,
        )
        .await
        {
            Ok(c) => c,
            Err(err) => {
                if let Some(failed) = self.registry.set_connection_state(
                    host_id,
                    HostConnectionState::Error,
                    Some(err.message.clone()),
                    None,
                    None,
                ) {
                    self.emit_host_status(&failed);
                }
                return Err(err);
            }
        };

        self.connections
            .lock()
            .unwrap()
            .insert(host_id.0.clone(), Arc::clone(&conn));

        // Sync host policy (Decision #10) and probe capabilities via `host.doctor`.
        let _ = conn
            .request(
                "host.policy_update",
                json!({
                    "allowSingleUserAutoPush": host.allow_single_user_auto_push,
                    "maxPermissionCeiling": host.max_permission_ceiling,
                }),
            )
            .await;

        let caps = match self.rpc_typed::<HostDoctorReport>(&conn, "host.doctor", json!({})).await {
            Ok(report) => Some(report.capabilities),
            Err(_) => None,
        };

        // Explicit event catch-up if daemon has newer events than registry last_event_seq.
        let mut cursor = self
            .registry
            .get(host_id)
            .map(|h| h.last_event_seq)
            .unwrap_or(0);
        if conn.latest_seq() > cursor {
            for _ in 0..10 {
                let Ok(polled) = self
                    .rpc_typed::<PollEventsResult>(
                        &conn,
                        "events.poll",
                        json!({ "sinceSeq": cursor, "limit": 200 }),
                    )
                    .await
                else {
                    break;
                };
                if polled.events.is_empty() {
                    break;
                }
                let mut advanced = false;
                for mut ev in polled.events {
                    map_event_host(&mut ev, host_id, &host.label);
                    let cur = self
                        .registry
                        .get(host_id)
                        .map(|h| h.last_event_seq)
                        .unwrap_or(0);
                    if ev.seq > cur {
                        cursor = ev.seq;
                        advanced = true;
                        self.index_event_routing(&ev);
                        self.registry.advance_event_seq(host_id, ev.seq);
                        (self.event_sink)(ev);
                    }
                }
                if !polled.has_more || !advanced {
                    break;
                }
            }
        }

        let updated = self
            .registry
            .set_connection_state(
                host_id,
                HostConnectionState::Connected,
                None,
                caps,
                Some(now_ms()),
            )
            .ok_or_else(|| CoreError::new("host_not_found", "主机已被移除"))?;
        self.emit_host_status(&updated);
        Ok(updated)
    }

    pub fn disconnect_host(&self, host_id: &HostId) -> Result<CloudHost, CoreError> {
        if let Some(conn) = self.connections.lock().unwrap().remove(host_id.as_str()) {
            conn.close_local_bridge();
        }
        let updated = self
            .registry
            .set_connection_state(
                host_id,
                HostConnectionState::Disconnected,
                None,
                None,
                None,
            )
            .ok_or_else(|| CoreError::new("host_not_found", "未找到指定主机"))?;
        self.emit_host_status(&updated);
        Ok(updated)
    }

    pub async fn doctor_host(&self, host_id: &HostId) -> Result<HostDoctorReport, CoreError> {
        let conn = self.require_connection(host_id)?;
        let mut report: HostDoctorReport = self.rpc_typed(&conn, "host.doctor", json!({})).await?;
        report.host_id = host_id.clone();
        if let Some(updated) = self.registry.set_connection_state(
            host_id,
            HostConnectionState::Connected,
            None,
            Some(report.capabilities.clone()),
            None,
        ) {
            self.emit_host_status(&updated);
        }
        Ok(report)
    }

    // -----------------------------------------------------------------------
    // Remote Agent Config (5 commands)
    // -----------------------------------------------------------------------

    pub async fn agent_config_status(
        &self,
        host_id: &HostId,
        scope: AgentConfigScope,
        project_id: Option<ProjectId>,
    ) -> Result<Vec<AgentConfigStatus>, CoreError> {
        let conn = self.require_connection(host_id)?;
        let mut rows: Vec<AgentConfigStatus> = self
            .rpc_typed(
                &conn,
                "agent.config_status",
                json!({ "scope": scope, "projectId": project_id }),
            )
            .await?;
        for r in &mut rows {
            r.host_id = host_id.clone();
        }
        Ok(rows)
    }

    pub async fn agent_config_preview(
        &self,
        request: AgentConfigApplyRequest,
    ) -> Result<AgentConfigPreview, CoreError> {
        let host_id = request.host_id.clone();
        let conn = self.require_connection(&host_id)?;
        let params = serde_json::to_value(&request).map_err(|e| CoreError::io(e.to_string()))?;
        let mut preview: AgentConfigPreview =
            self.rpc_typed(&conn, "agent.config_preview", params).await?;
        preview.host_id = host_id;
        Ok(preview)
    }

    pub async fn agent_config_apply(
        &self,
        request: AgentConfigApplyRequest,
    ) -> Result<AgentConfigStatus, CoreError> {
        let host_id = request.host_id.clone();
        let conn = self.require_connection(&host_id)?;
        let params = serde_json::to_value(&request).map_err(|e| CoreError::io(e.to_string()))?;
        let mut status: AgentConfigStatus =
            self.rpc_typed(&conn, "agent.config_apply", params).await?;
        status.host_id = host_id;
        Ok(status)
    }

    pub async fn agent_redetect(&self, host_id: &HostId) -> Result<Vec<AgentConfigStatus>, CoreError> {
        let conn = self.require_connection(host_id)?;
        let mut rows: Vec<AgentConfigStatus> =
            self.rpc_typed(&conn, "agent.redetect", json!({})).await?;
        for r in &mut rows {
            r.host_id = host_id.clone();
        }
        Ok(rows)
    }

    pub async fn agent_login_start(
        &self,
        host_id: &HostId,
        agent: RemoteAgentId,
    ) -> Result<AgentLoginStartResult, CoreError> {
        let conn = self.require_connection(host_id)?;
        let mut res: AgentLoginStartResult = self
            .rpc_typed(&conn, "agent.login_start", json!({ "agent": agent }))
            .await?;
        res.host_id = host_id.clone();
        Ok(res)
    }

    // -----------------------------------------------------------------------
    // Workspaces (6 commands)
    // -----------------------------------------------------------------------

    pub async fn list_workspaces(
        &self,
        host_id: Option<&HostId>,
    ) -> Result<Vec<WorkspaceCopy>, CoreError> {
        let targets = self.target_connections(host_id)?;
        let mut out = Vec::new();
        for (hid, conn) in targets {
            let label = self.host_label(&hid);
            if let Ok(mut list) = self
                .rpc_typed::<Vec<WorkspaceCopy>>(&conn, "workspace.list", json!({}))
                .await
            {
                for ws in &mut list {
                    ws.host_id = hid.clone();
                    ws.host_label = label.clone();
                    self.workspace_hosts
                        .lock()
                        .unwrap()
                        .insert(ws.workspace_copy_id.0.clone(), hid.clone());
                }
                out.extend(list);
            }
        }
        out.sort_by(|a, b| b.updated_at_ms.cmp(&a.updated_at_ms));
        Ok(out)
    }

    pub async fn get_workspace(
        &self,
        workspace_copy_id: &WorkspaceCopyId,
    ) -> Result<Option<WorkspaceCopy>, CoreError> {
        if let Some((hid, conn)) = self.find_workspace_host(workspace_copy_id).await {
            let label = self.host_label(&hid);
            if let Some(mut ws) = self
                .rpc_typed::<Option<WorkspaceCopy>>(
                    &conn,
                    "workspace.get",
                    json!({ "workspaceCopyId": workspace_copy_id }),
                )
                .await?
            {
                ws.host_id = hid;
                ws.host_label = label;
                return Ok(Some(ws));
            }
        }
        Ok(None)
    }

    pub async fn create_workspace(
        &self,
        request: WorkspaceCreateRequest,
    ) -> Result<(WorkspaceCopy, RequestReceipt), CoreError> {
        let host_id = request.host_id.clone();
        let req_id = request.request_id.clone();
        let conn = self.require_connection(&host_id)?;
        let params = serde_json::to_value(&request).map_err(|e| CoreError::io(e.to_string()))?;
        let val = match conn.request_with_id(Some(req_id.clone()), "workspace.create", params).await
        {
            Ok(v) => v,
            Err(err) => {
                if is_transport_ambiguous(&err) {
                    self.record_pending_receipt(req_id, "workspace.create", &err.message);
                }
                return Err(err);
            }
        };
        let mut ws: WorkspaceCopy = serde_json::from_value(val["workspace"].clone())
            .map_err(|e| CoreError::io(format!("解析工作区响应失败：{e}")))?;
        let receipt: RequestReceipt = serde_json::from_value(val["receipt"].clone())
            .map_err(|e| CoreError::io(format!("解析回执失败：{e}")))?;
        ws.host_id = host_id.clone();
        ws.host_label = self.host_label(&host_id);
        self.workspace_hosts
            .lock()
            .unwrap()
            .insert(ws.workspace_copy_id.0.clone(), host_id);
        Ok((ws, receipt))
    }

    pub async fn update_workspace_mappings(
        &self,
        patch: WorkspaceMappingPatch,
    ) -> Result<WorkspaceCopy, CoreError> {
        let (hid, conn) = self
            .find_workspace_host(&patch.workspace_copy_id)
            .await
            .ok_or_else(|| CoreError::new("workspace_not_found", "未找到对应的云端工作区"))?;
        let mut local_mappings = Vec::new();
        let mut current = self.get_workspace(&patch.workspace_copy_id).await?
            .ok_or_else(|| CoreError::bad_request("未找到指定工作副本"))?;
        for row in &patch.mappings {
            if let Some(repo) = current.repos.iter_mut().find(|r| r.repo_id == row.repo_id) {
                repo.local_abs_path = row.local_abs_path.clone();
            }
        }
        for repo in current.repos {
            if let Some(local) = repo.local_abs_path {
                if !Path::new(&local).is_absolute() {
                    return Err(CoreError::bad_request("本机映射必须使用绝对路径"));
                }
                local_mappings.push((repo.repo_id, PathBuf::from(local)));
            }
        }
        helm_sync::manifest::validate_repo_mappings(&local_mappings)?;
        let params = serde_json::to_value(&patch).map_err(|e| CoreError::io(e.to_string()))?;
        let mut ws: WorkspaceCopy =
            self.rpc_typed(&conn, "workspace.update_mappings", params).await?;
        ws.host_id = hid.clone();
        ws.host_label = self.host_label(&hid);
        Ok(ws)
    }

    pub async fn delete_workspace(
        &self,
        workspace_copy_id: &WorkspaceCopyId,
        force: bool,
    ) -> Result<(), CoreError> {
        let (_, conn) = self
            .find_workspace_host(workspace_copy_id)
            .await
            .ok_or_else(|| CoreError::new("workspace_not_found", "未找到对应的云端工作区"))?;
        let _ = conn
            .request(
                "workspace.delete",
                json!({ "workspaceCopyId": workspace_copy_id, "force": force }),
            )
            .await?;
        self.workspace_hosts
            .lock()
            .unwrap()
            .remove(workspace_copy_id.as_str());
        Ok(())
    }

    pub async fn discover_remote_repos(
        &self,
        host_id: &HostId,
        remote_path: &str,
        max_depth: u32,
    ) -> Result<Vec<DiscoveredRemoteRepo>, CoreError> {
        let conn = self.require_connection(host_id)?;
        self.rpc_typed(
            &conn,
            "workspace.discover_repos",
            json!({ "remotePath": remote_path, "maxDepth": max_depth }),
        )
        .await
    }

    // -----------------------------------------------------------------------
    // Bidirectional On-Demand Sync (7 commands -> SyncOrchestrator)
    // -----------------------------------------------------------------------

    fn orchestrator(&self) -> SyncOrchestrator {
        SyncOrchestrator::new(self.sync_state_dir.clone())
    }

    pub async fn sync_compare(
        &self,
        workspace_copy_id: &WorkspaceCopyId,
        direction: SyncDirection,
    ) -> Result<SyncComparison, CoreError> {
        let (_, conn) = self
            .find_workspace_host(workspace_copy_id)
            .await
            .ok_or_else(|| CoreError::new("workspace_not_found", "未找到对应的云端工作区"))?;
        let ws = self
            .get_workspace(workspace_copy_id)
            .await?
            .ok_or_else(|| CoreError::new("workspace_not_found", "未找到对应的云端工作区"))?;
        self.orchestrator().compare(&conn, &ws, direction).await
    }

    pub async fn sync_preview(
        &self,
        request: SyncPreviewRequest,
    ) -> Result<SyncPreviewResult, CoreError> {
        let (_, conn) = self
            .find_workspace_host(&request.workspace_copy_id)
            .await
            .ok_or_else(|| CoreError::new("workspace_not_found", "未找到对应的云端工作区"))?;
        let ws = self
            .get_workspace(&request.workspace_copy_id)
            .await?
            .ok_or_else(|| CoreError::new("workspace_not_found", "未找到对应的云端工作区"))?;
        self.orchestrator().preview(&conn, &ws, &request).await
    }

    pub async fn sync_apply(
        &self,
        request: SyncApplyRequest,
    ) -> Result<SyncApplyResult, CoreError> {
        let (_, conn) = self
            .find_workspace_host(&request.workspace_copy_id)
            .await
            .ok_or_else(|| CoreError::new("workspace_not_found", "未找到对应的云端工作区"))?;
        let ws = self
            .get_workspace(&request.workspace_copy_id)
            .await?
            .ok_or_else(|| CoreError::new("workspace_not_found", "未找到对应的云端工作区"))?;
        let req_id = request.request_id.clone();
        match self.orchestrator().apply(&conn, &ws, &request).await {
            Ok(mut res) => {
                // Only a confirmed transfer can supply a workflow's immutable input.
                if request.direction == SyncDirection::ToRemote
                    && matches!(ws.entry_mode, WorkspaceEntryMode::ContinueInCloud | WorkspaceEntryMode::CreateFromFolder)
                    && ws.origin_snapshot_id.is_none()
                    && res.receipt.status == RequestReceiptStatus::Confirmed
                    && !res.applied_paths.is_empty()
                {
                    if let Err(err) = conn.request("sync.capture_snapshot", json!({
                        "workspaceCopyId": ws.workspace_copy_id,
                        "label": ws.task_title,
                    })).await {
                        res.warnings.push(format!("文件已发送，但未确认工作流输入快照：{}", err.message));
                    }
                }
                Ok(res)
            }
            Err(err) => {
                if is_transport_ambiguous(&err) {
                    self.record_pending_receipt(req_id, "sync.apply", &err.message);
                }
                Err(err)
            }
        }
    }

    pub async fn sync_resolve_conflict(
        &self,
        request: SyncResolveConflictRequest,
    ) -> Result<SyncDiffItem, CoreError> {
        let (_, conn) = self
            .find_workspace_host(&request.workspace_copy_id)
            .await
            .ok_or_else(|| CoreError::new("workspace_not_found", "未找到对应的云端工作区"))?;
        let ws = self
            .get_workspace(&request.workspace_copy_id)
            .await?
            .ok_or_else(|| CoreError::new("workspace_not_found", "未找到对应的云端工作区"))?;
        self.orchestrator()
            .resolve_conflict(&conn, &ws, &request)
            .await
    }

    pub async fn sync_list_restore_points(
        &self,
        workspace_copy_id: &WorkspaceCopyId,
    ) -> Result<Vec<SyncRestorePoint>, CoreError> {
        let conn = self
            .find_workspace_host(workspace_copy_id)
            .await
            .map(|(_, c)| c);
        self.orchestrator()
            .list_restore_points(conn.as_deref(), workspace_copy_id)
            .await
    }

    pub async fn sync_restore_point(
        &self,
        request_id: RequestId,
        workspace_copy_id: &WorkspaceCopyId,
        restore_point_id: &RestorePointId,
    ) -> Result<SyncApplyResult, CoreError> {
        let (_, conn) = self
            .find_workspace_host(workspace_copy_id)
            .await
            .ok_or_else(|| CoreError::new("workspace_not_found", "未找到对应的云端工作区"))?;
        let ws = self
            .get_workspace(workspace_copy_id)
            .await?
            .ok_or_else(|| CoreError::new("workspace_not_found", "未找到对应的云端工作区"))?;
        self.orchestrator()
            .restore_point(&conn, &ws, request_id, restore_point_id)
            .await
    }

    pub async fn sync_open_in_local_worktree(
        &self,
        request: SyncOpenWorktreeRequest,
    ) -> Result<SyncOpenWorktreeResult, CoreError> {
        let (_, conn) = self
            .find_workspace_host(&request.workspace_copy_id)
            .await
            .ok_or_else(|| CoreError::new("workspace_not_found", "未找到对应的云端工作区"))?;
        let ws = self
            .get_workspace(&request.workspace_copy_id)
            .await?
            .ok_or_else(|| CoreError::new("workspace_not_found", "未找到对应的云端工作区"))?;
        self.orchestrator()
            .open_in_local_worktree(&conn, &ws, &request)
            .await
    }

    // -----------------------------------------------------------------------
    // Workflows (8 commands)
    // -----------------------------------------------------------------------

    pub async fn list_workflows(
        &self,
        host_id: Option<&HostId>,
    ) -> Result<Vec<WorkflowRecord>, CoreError> {
        let targets = self.target_connections(host_id)?;
        let mut out = Vec::new();
        for (hid, conn) in targets {
            if let Ok(mut list) = self
                .rpc_typed::<Vec<WorkflowRecord>>(&conn, "workflow.list", json!({}))
                .await
            {
                for wf in &mut list {
                    wf.draft.host_id = hid.clone();
                    self.workflow_hosts
                        .lock()
                        .unwrap()
                        .insert(wf.workflow_id.0.clone(), hid.clone());
                }
                out.extend(list);
            }
        }
        out.sort_by(|a, b| b.draft.updated_at_ms.cmp(&a.draft.updated_at_ms));
        Ok(out)
    }

    pub async fn get_workflow(
        &self,
        workflow_id: &WorkflowId,
    ) -> Result<Option<WorkflowRecord>, CoreError> {
        if let Some((hid, conn)) = self.find_workflow_host(workflow_id).await {
            if let Some(mut wf) = self
                .rpc_typed::<Option<WorkflowRecord>>(
                    &conn,
                    "workflow.get",
                    json!({ "workflowId": workflow_id }),
                )
                .await?
            {
                wf.draft.host_id = hid;
                return Ok(Some(wf));
            }
        }
        Ok(None)
    }

    pub async fn create_workflow_from_template(
        &self,
        template_id: WorkflowTemplateId,
        host_id: HostId,
        project_id: Option<ProjectId>,
        workspace_copy_id: Option<WorkspaceCopyId>,
        no_git_mode: bool,
        name: Option<String>,
    ) -> Result<WorkflowRecord, CoreError> {
        let conn = self.require_connection(&host_id)?;
        let mut wf: WorkflowRecord = self
            .rpc_typed(
                &conn,
                "workflow.create_from_template",
                json!({
                    "templateId": template_id,
                    "hostId": host_id,
                    "projectId": project_id,
                    "workspaceCopyId": workspace_copy_id,
                    "noGitMode": no_git_mode,
                    "name": name,
                }),
            )
            .await?;
        wf.draft.host_id = host_id.clone();
        self.workflow_hosts
            .lock()
            .unwrap()
            .insert(wf.workflow_id.0.clone(), host_id);
        Ok(wf)
    }

    pub async fn save_workflow_draft(
        &self,
        draft: WorkflowDraft,
    ) -> Result<WorkflowRecord, CoreError> {
        let host_id = draft.host_id.clone();
        let conn = self.require_connection(&host_id)?;
        let params = serde_json::to_value(&draft).map_err(|e| CoreError::io(e.to_string()))?;
        let mut wf: WorkflowRecord = self.rpc_typed(&conn, "workflow.save_draft", params).await?;
        wf.draft.host_id = host_id.clone();
        self.workflow_hosts
            .lock()
            .unwrap()
            .insert(wf.workflow_id.0.clone(), host_id);
        Ok(wf)
    }

    pub async fn validate_workflow(
        &self,
        draft: WorkflowDraft,
    ) -> Result<WorkflowValidationResult, CoreError> {
        // If connected, delegate to daemon so it checks live host capabilities;
        // if offline, fall back cleanly to `helm_core::workflow::validate_workflow`.
        if let Some(conn) = self.live_connection(&draft.host_id) {
            let params = serde_json::to_value(&draft).map_err(|e| CoreError::io(e.to_string()))?;
            if let Ok(res) = self
                .rpc_typed::<WorkflowValidationResult>(&conn, "workflow.validate", params)
                .await
            {
                return Ok(res);
            }
        }
        let host = self.registry.get(&draft.host_id);
        Ok(helm_core::workflow::validate_workflow(&draft, host.as_ref()))
    }

    pub async fn publish_workflow(
        &self,
        workflow_id: &WorkflowId,
        draft_revision: u64,
    ) -> Result<WorkflowRecord, CoreError> {
        let (hid, conn) = self
            .find_workflow_host(workflow_id)
            .await
            .ok_or_else(|| CoreError::new("workflow_not_found", "未找到指定工作流"))?;
        let mut wf: WorkflowRecord = self
            .rpc_typed(
                &conn,
                "workflow.publish",
                json!({ "workflowId": workflow_id, "draftRevision": draft_revision }),
            )
            .await?;
        wf.draft.host_id = hid;
        Ok(wf)
    }

    pub async fn toggle_workflow_enabled(
        &self,
        workflow_id: &WorkflowId,
        enabled: bool,
    ) -> Result<WorkflowRecord, CoreError> {
        let (hid, conn) = self
            .find_workflow_host(workflow_id)
            .await
            .ok_or_else(|| CoreError::new("workflow_not_found", "未找到指定工作流"))?;
        let mut wf: WorkflowRecord = self
            .rpc_typed(
                &conn,
                "workflow.toggle_enabled",
                json!({ "workflowId": workflow_id, "enabled": enabled }),
            )
            .await?;
        wf.draft.host_id = hid;
        Ok(wf)
    }

    pub async fn delete_workflow(&self, workflow_id: &WorkflowId) -> Result<(), CoreError> {
        let (_, conn) = self
            .find_workflow_host(workflow_id)
            .await
            .ok_or_else(|| CoreError::new("workflow_not_found", "未找到指定工作流"))?;
        let _ = conn
            .request("workflow.delete", json!({ "workflowId": workflow_id }))
            .await?;
        self.workflow_hosts
            .lock()
            .unwrap()
            .remove(workflow_id.as_str());
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Runs & Receipts (6 commands)
    // -----------------------------------------------------------------------

    pub async fn run_workflow(
        &self,
        request: RunWorkflowRequest,
    ) -> Result<(RunSummary, RequestReceipt), CoreError> {
        let (hid, conn) = self
            .find_workflow_host(&request.workflow_id)
            .await
            .ok_or_else(|| CoreError::new("workflow_not_found", "未找到指定工作流"))?;
        let req_id = request.request_id.clone();
        let params = serde_json::to_value(&request).map_err(|e| CoreError::io(e.to_string()))?;
        let val = match conn.request_with_id(Some(req_id.clone()), "run.start", params).await {
            Ok(v) => v,
            Err(err) => {
                if is_transport_ambiguous(&err) {
                    self.record_pending_receipt(req_id, "run.start", &err.message);
                }
                return Err(err);
            }
        };
        let mut run: RunSummary = serde_json::from_value(val["run"].clone())
            .map_err(|e| CoreError::io(format!("解析运行摘要失败：{e}")))?;
        let receipt: RequestReceipt = serde_json::from_value(val["receipt"].clone())
            .map_err(|e| CoreError::io(format!("解析回执失败：{e}")))?;
        run.host_id = hid.clone();
        run.host_label = self.host_label(&hid);
        self.run_hosts
            .lock()
            .unwrap()
            .insert(run.run_id.0.clone(), hid);
        Ok((run, receipt))
    }

    pub async fn cancel_run(
        &self,
        request_id: RequestId,
        run_id: &RunId,
    ) -> Result<RequestReceipt, CoreError> {
        let (_, conn) = self
            .find_run_host(run_id)
            .await
            .ok_or_else(|| CoreError::new("run_not_found", "未找到指定运行记录"))?;
        match conn
            .request_with_id(
                Some(request_id.clone()),
                "run.cancel",
                json!({ "requestId": request_id, "runId": run_id }),
            )
            .await
        {
            Ok(v) => serde_json::from_value(v).map_err(|e| CoreError::io(e.to_string())),
            Err(err) => {
                if is_transport_ambiguous(&err) {
                    let pending = self.record_pending_receipt(request_id, "run.cancel", &err.message);
                    return Ok(pending);
                }
                Err(err)
            }
        }
    }

    pub async fn list_runs(
        &self,
        host_id: Option<&HostId>,
        workflow_id: Option<&WorkflowId>,
    ) -> Result<Vec<RunSummary>, CoreError> {
        let targets = self.target_connections(host_id)?;
        let mut out = Vec::new();
        for (hid, conn) in targets {
            let label = self.host_label(&hid);
            if let Ok(mut list) = self
                .rpc_typed::<Vec<RunSummary>>(
                    &conn,
                    "run.list",
                    json!({ "workflowId": workflow_id }),
                )
                .await
            {
                for r in &mut list {
                    r.host_id = hid.clone();
                    r.host_label = label.clone();
                    self.run_hosts
                        .lock()
                        .unwrap()
                        .insert(r.run_id.0.clone(), hid.clone());
                }
                out.extend(list);
            }
        }
        out.sort_by(|a, b| b.started_at_ms.cmp(&a.started_at_ms));
        Ok(out)
    }

    pub async fn get_run_report(&self, run_id: &RunId) -> Result<Option<RunReport>, CoreError> {
        if let Some((hid, conn)) = self.find_run_host(run_id).await {
            let label = self.host_label(&hid);
            if let Some(mut rep) = self
                .rpc_typed::<Option<RunReport>>(
                    &conn,
                    "run.get_report",
                    json!({ "runId": run_id }),
                )
                .await?
            {
                rep.summary.host_id = hid;
                rep.summary.host_label = label;
                return Ok(Some(rep));
            }
        }
        Ok(None)
    }

    pub async fn retry_partial_push(
        &self,
        request: RetryPartialPushRequest,
    ) -> Result<(RunReport, RequestReceipt), CoreError> {
        let (hid, conn) = self
            .find_run_host(&request.run_id)
            .await
            .ok_or_else(|| CoreError::new("run_not_found", "未找到指定运行记录"))?;
        let req_id = request.request_id.clone();
        let params = serde_json::to_value(&request).map_err(|e| CoreError::io(e.to_string()))?;
        let val = match conn
            .request_with_id(Some(req_id.clone()), "run.retry_partial_push", params)
            .await
        {
            Ok(v) => v,
            Err(err) => {
                if is_transport_ambiguous(&err) {
                    self.record_pending_receipt(req_id, "run.retry_partial_push", &err.message);
                }
                return Err(err);
            }
        };
        let mut report: RunReport = serde_json::from_value(val["report"].clone())
            .map_err(|e| CoreError::io(format!("解析运行报告失败：{e}")))?;
        let receipt: RequestReceipt = serde_json::from_value(val["receipt"].clone())
            .map_err(|e| CoreError::io(format!("解析回执失败：{e}")))?;
        report.summary.host_id = hid.clone();
        report.summary.host_label = self.host_label(&hid);
        Ok((report, receipt))
    }

    pub async fn reconcile_request(
        &self,
        host_id: &HostId,
        request_id: &RequestId,
    ) -> Result<RequestReceipt, CoreError> {
        let conn = self.require_connection(host_id)?;
        let receipt: RequestReceipt = self
            .rpc_typed(
                &conn,
                "request.reconcile",
                json!({ "requestId": request_id }),
            )
            .await?;
        if receipt.status != RequestReceiptStatus::PendingVerification {
            self.pending_receipts.lock().unwrap().remove(request_id.as_str());
        }
        Ok(receipt)
    }

    // -----------------------------------------------------------------------
    // Approvals & Sequenced Event Catch-up (3 commands)
    // -----------------------------------------------------------------------

    pub async fn list_approvals(
        &self,
        host_id: Option<&HostId>,
        status: Option<ApprovalStatus>,
    ) -> Result<Vec<ApprovalRequest>, CoreError> {
        let targets = self.target_connections(host_id)?;
        let mut out = Vec::new();
        for (hid, conn) in targets {
            let label = self.host_label(&hid);
            if let Ok(mut list) = self
                .rpc_typed::<Vec<ApprovalRequest>>(
                    &conn,
                    "approval.list",
                    json!({ "status": status }),
                )
                .await
            {
                for ap in &mut list {
                    ap.host_id = hid.clone();
                    ap.host_label = label.clone();
                    self.approval_hosts
                        .lock()
                        .unwrap()
                        .insert(ap.approval_id.0.clone(), hid.clone());
                }
                out.extend(list);
            }
        }
        out.sort_by(|a, b| b.created_at_ms.cmp(&a.created_at_ms));
        Ok(out)
    }

    pub async fn respond_approval(
        &self,
        request: ApprovalResponseRequest,
    ) -> Result<ApprovalResponseResult, CoreError> {
        let (hid, conn) = self
            .find_approval_host(&request.approval_id)
            .await
            .ok_or_else(|| CoreError::new("approval_not_found", "未找到指定审批项"))?;
        let req_id = request.request_id.clone();
        let params = serde_json::to_value(&request).map_err(|e| CoreError::io(e.to_string()))?;
        let val = match conn
            .request_with_id(Some(req_id.clone()), "approval.respond", params)
            .await
        {
            Ok(v) => v,
            Err(err) => {
                if is_transport_ambiguous(&err) {
                    self.record_pending_receipt(req_id, "approval.respond", &err.message);
                }
                return Err(err);
            }
        };
        let mut res: ApprovalResponseResult =
            serde_json::from_value(val).map_err(|e| CoreError::io(e.to_string()))?;
        res.approval.host_id = hid.clone();
        res.approval.host_label = self.host_label(&hid);
        Ok(res)
    }

    pub async fn poll_events(
        &self,
        host_id: &HostId,
        since_seq: u64,
        limit: u32,
    ) -> Result<PollEventsResult, CoreError> {
        let conn = self.require_connection(host_id)?;
        let mut res: PollEventsResult = self
            .rpc_typed(
                &conn,
                "events.poll",
                json!({ "sinceSeq": since_seq, "limit": limit }),
            )
            .await?;
        res.host_id = host_id.clone();
        let label = self.host_label(host_id);
        for ev in &mut res.events {
            map_event_host(ev, host_id, &label);
            self.index_event_routing(ev);
            self.registry.advance_event_seq(host_id, ev.seq);
        }
        Ok(res)
    }

    // -----------------------------------------------------------------------
    // Internal Routing Helpers
    // -----------------------------------------------------------------------

    fn host_label(&self, host_id: &HostId) -> String {
        self.registry
            .get(host_id)
            .map(|h| h.label)
            .unwrap_or_else(|| host_id.0.clone())
    }

    fn live_connection(&self, host_id: &HostId) -> Option<Arc<SshBridgeConnection>> {
        self.connections
            .lock()
            .unwrap()
            .get(host_id.as_str())
            .filter(|c| c.is_alive())
            .cloned()
    }

    fn require_connection(&self, host_id: &HostId) -> Result<Arc<SshBridgeConnection>, CoreError> {
        self.live_connection(host_id)
            .ok_or_else(|| CoreError::new("host_disconnected", "目标主机尚未连接，请先连接主机"))
    }

    fn target_connections(
        &self,
        host_id: Option<&HostId>,
    ) -> Result<Vec<(HostId, Arc<SshBridgeConnection>)>, CoreError> {
        if let Some(hid) = host_id {
            return Ok(vec![(hid.clone(), self.require_connection(hid)?)]);
        }
        let guard = self.connections.lock().unwrap();
        Ok(guard
            .iter()
            .filter(|(_, c)| c.is_alive())
            .map(|(k, c)| (HostId::from(k.as_str()), Arc::clone(c)))
            .collect())
    }

    async fn find_workspace_host(
        &self,
        ws_id: &WorkspaceCopyId,
    ) -> Option<(HostId, Arc<SshBridgeConnection>)> {
        if let Some(hid) = self.workspace_hosts.lock().unwrap().get(ws_id.as_str()).cloned() {
            if let Some(conn) = self.live_connection(&hid) {
                return Some((hid, conn));
            }
        }
        for (hid, conn) in self.target_connections(None).ok()? {
            if let Ok(Some(_)) = self
                .rpc_typed::<Option<WorkspaceCopy>>(
                    &conn,
                    "workspace.get",
                    json!({ "workspaceCopyId": ws_id }),
                )
                .await
            {
                self.workspace_hosts
                    .lock()
                    .unwrap()
                    .insert(ws_id.0.clone(), hid.clone());
                return Some((hid, conn));
            }
        }
        None
    }

    async fn find_workflow_host(
        &self,
        wf_id: &WorkflowId,
    ) -> Option<(HostId, Arc<SshBridgeConnection>)> {
        if let Some(hid) = self.workflow_hosts.lock().unwrap().get(wf_id.as_str()).cloned() {
            if let Some(conn) = self.live_connection(&hid) {
                return Some((hid, conn));
            }
        }
        for (hid, conn) in self.target_connections(None).ok()? {
            if let Ok(Some(_)) = self
                .rpc_typed::<Option<WorkflowRecord>>(
                    &conn,
                    "workflow.get",
                    json!({ "workflowId": wf_id }),
                )
                .await
            {
                self.workflow_hosts
                    .lock()
                    .unwrap()
                    .insert(wf_id.0.clone(), hid.clone());
                return Some((hid, conn));
            }
        }
        None
    }

    async fn find_run_host(&self, run_id: &RunId) -> Option<(HostId, Arc<SshBridgeConnection>)> {
        if let Some(hid) = self.run_hosts.lock().unwrap().get(run_id.as_str()).cloned() {
            if let Some(conn) = self.live_connection(&hid) {
                return Some((hid, conn));
            }
        }
        for (hid, conn) in self.target_connections(None).ok()? {
            if let Ok(Some(_)) = self
                .rpc_typed::<Option<RunReport>>(
                    &conn,
                    "run.get_report",
                    json!({ "runId": run_id }),
                )
                .await
            {
                self.run_hosts
                    .lock()
                    .unwrap()
                    .insert(run_id.0.clone(), hid.clone());
                return Some((hid, conn));
            }
        }
        None
    }

    async fn find_approval_host(
        &self,
        approval_id: &helm_core::protocol::ApprovalId,
    ) -> Option<(HostId, Arc<SshBridgeConnection>)> {
        if let Some(hid) = self
            .approval_hosts
            .lock()
            .unwrap()
            .get(approval_id.as_str())
            .cloned()
        {
            if let Some(conn) = self.live_connection(&hid) {
                return Some((hid, conn));
            }
        }
        for (hid, conn) in self.target_connections(None).ok()? {
            if let Ok(list) = self
                .rpc_typed::<Vec<ApprovalRequest>>(&conn, "approval.list", json!({}))
                .await
            {
                if list.iter().any(|a| &a.approval_id == approval_id) {
                    self.approval_hosts
                        .lock()
                        .unwrap()
                        .insert(approval_id.0.clone(), hid.clone());
                    return Some((hid, conn));
                }
            }
        }
        None
    }

    async fn rpc_typed<T: DeserializeOwned>(
        &self,
        conn: &SshBridgeConnection,
        method: &str,
        params: Value,
    ) -> Result<T, CoreError> {
        let val = conn.request(method, params).await?;
        serde_json::from_value(val)
            .map_err(|e| CoreError::io(format!("解析远端 {method} 响应失败：{e}")))
    }

    pub fn pending_receipt(&self, request_id: &RequestId) -> Option<RequestReceipt> {
        self.pending_receipts
            .lock()
            .unwrap()
            .get(request_id.as_str())
            .cloned()
    }

    fn index_event_routing(&self, ev: &SequencedCloudEvent) {
        match &ev.payload {
            helm_core::protocol::CloudEventPayload::WorkspaceUpdated { workspace } => {
                self.workspace_hosts
                    .lock()
                    .unwrap()
                    .insert(workspace.workspace_copy_id.0.clone(), ev.host_id.clone());
            }
            helm_core::protocol::CloudEventPayload::WorkflowUpdated { workflow } => {
                self.workflow_hosts
                    .lock()
                    .unwrap()
                    .insert(workflow.workflow_id.0.clone(), ev.host_id.clone());
            }
            helm_core::protocol::CloudEventPayload::RunUpdated { run } => {
                self.run_hosts
                    .lock()
                    .unwrap()
                    .insert(run.run_id.0.clone(), ev.host_id.clone());
            }
            helm_core::protocol::CloudEventPayload::ApprovalCreated { approval }
            | helm_core::protocol::CloudEventPayload::ApprovalUpdated { approval } => {
                self.approval_hosts
                    .lock()
                    .unwrap()
                    .insert(approval.approval_id.0.clone(), ev.host_id.clone());
            }
            _ => {}
        }
    }

    fn record_pending_receipt(
        &self,
        request_id: RequestId,
        action: &str,
        detail: &str,
    ) -> RequestReceipt {
        let receipt = RequestReceipt {
            request_id: request_id.clone(),
            status: RequestReceiptStatus::PendingVerification,
            action: action.to_owned(),
            updated_at_ms: now_ms(),
            detail: Some(detail.to_owned()),
        };
        self.pending_receipts
            .lock()
            .unwrap()
            .insert(request_id.0, receipt.clone());
        receipt
    }
}

fn is_transport_ambiguous(err: &CoreError) -> bool {
    matches!(
        err.code.as_str(),
        "transport_disconnected" | "rpc_timeout" | "ssh_closed"
    )
}
