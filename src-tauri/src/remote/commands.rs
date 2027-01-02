//! Tauri `#[tauri::command]` bindings for all 42 `cloud_*` RPCs, matching
//! `src/bridge/tauri.ts` parameter names and return shapes 1:1.

use std::sync::Arc;

use serde::Serialize;
use tauri::State;

use helm_core::protocol::{
    AgentConfigApplyRequest, AgentConfigPreview, AgentConfigScope, AgentConfigStatus,
    AgentLoginStartResult, ApprovalRequest, ApprovalResponseRequest, ApprovalResponseResult,
    ApprovalStatus, CloudHost, CloudHostInput, CloudHostPatch, CoreError, DiscoveredRemoteRepo,
    HostDoctorReport, HostId, PollEventsResult, ProjectId, RemoteAgentId, RequestId,
    RequestReceipt, RestorePointId, RetryPartialPushRequest, RunId, RunReport, RunSummary,
    RunWorkflowRequest, SyncApplyRequest, SyncApplyResult, SyncComparison, SyncDirection,
    SyncDiffItem, SyncOpenWorktreeRequest, SyncOpenWorktreeResult, SyncPreviewRequest,
    SyncPreviewResult, SyncResolveConflictRequest, SyncRestorePoint, WorkflowDraft, WorkflowId,
    WorkflowRecord, WorkflowTemplateId, WorkflowValidationResult, WorkspaceCopy, WorkspaceCopyId,
    WorkspaceCreateRequest, WorkspaceMappingPatch,
};

use crate::commands::CommandError;

use super::client::CloudManager;

fn map_err(err: CoreError) -> CommandError {
    CommandError::new(&err.code, err.message)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceCreateResponse {
    pub workspace: WorkspaceCopy,
    pub receipt: RequestReceipt,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunWorkflowResponse {
    pub run: RunSummary,
    pub receipt: RequestReceipt,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryPartialPushResponse {
    pub report: RunReport,
    pub receipt: RequestReceipt,
}

// ---------------------------------------------------------------------------
// Hosts (7)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn cloud_list_hosts(
    cloud: State<'_, Arc<CloudManager>>,
) -> Result<Vec<CloudHost>, CommandError> {
    Ok(cloud.list_hosts())
}

#[tauri::command]
pub async fn cloud_add_host(
    cloud: State<'_, Arc<CloudManager>>,
    input: CloudHostInput,
) -> Result<CloudHost, CommandError> {
    cloud.add_host(input).map_err(map_err)
}

#[tauri::command]
pub async fn cloud_update_host(
    cloud: State<'_, Arc<CloudManager>>,
    patch: CloudHostPatch,
) -> Result<CloudHost, CommandError> {
    cloud.update_host(patch).await.map_err(map_err)
}

#[tauri::command]
pub async fn cloud_remove_host(
    cloud: State<'_, Arc<CloudManager>>,
    host_id: HostId,
) -> Result<(), CommandError> {
    cloud.remove_host(&host_id).map_err(map_err)
}

#[tauri::command]
pub async fn cloud_connect_host(
    cloud: State<'_, Arc<CloudManager>>,
    host_id: HostId,
) -> Result<CloudHost, CommandError> {
    cloud.connect_host(&host_id).await.map_err(map_err)
}

#[tauri::command]
pub async fn cloud_disconnect_host(
    cloud: State<'_, Arc<CloudManager>>,
    host_id: HostId,
) -> Result<CloudHost, CommandError> {
    cloud.disconnect_host(&host_id).map_err(map_err)
}

#[tauri::command]
pub async fn cloud_doctor_host(
    cloud: State<'_, Arc<CloudManager>>,
    host_id: HostId,
) -> Result<HostDoctorReport, CommandError> {
    cloud.doctor_host(&host_id).await.map_err(map_err)
}

// ---------------------------------------------------------------------------
// Remote Agent Config (5)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn cloud_agent_config_status(
    cloud: State<'_, Arc<CloudManager>>,
    host_id: HostId,
    scope: Option<AgentConfigScope>,
    project_id: Option<ProjectId>,
) -> Result<Vec<AgentConfigStatus>, CommandError> {
    cloud
        .agent_config_status(&host_id, scope.unwrap_or(AgentConfigScope::Host), project_id)
        .await
        .map_err(map_err)
}

#[tauri::command]
pub async fn cloud_agent_config_preview(
    cloud: State<'_, Arc<CloudManager>>,
    request: AgentConfigApplyRequest,
) -> Result<AgentConfigPreview, CommandError> {
    cloud.agent_config_preview(request).await.map_err(map_err)
}

#[tauri::command]
pub async fn cloud_agent_config_apply(
    cloud: State<'_, Arc<CloudManager>>,
    request: AgentConfigApplyRequest,
) -> Result<AgentConfigStatus, CommandError> {
    cloud.agent_config_apply(request).await.map_err(map_err)
}

#[tauri::command]
pub async fn cloud_agent_redetect(
    cloud: State<'_, Arc<CloudManager>>,
    host_id: HostId,
) -> Result<Vec<AgentConfigStatus>, CommandError> {
    cloud.agent_redetect(&host_id).await.map_err(map_err)
}

#[tauri::command]
pub async fn cloud_agent_login_start(
    cloud: State<'_, Arc<CloudManager>>,
    host_id: HostId,
    agent: RemoteAgentId,
) -> Result<AgentLoginStartResult, CommandError> {
    cloud.agent_login_start(&host_id, agent).await.map_err(map_err)
}

// ---------------------------------------------------------------------------
// Workspaces (6)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn cloud_list_workspaces(
    cloud: State<'_, Arc<CloudManager>>,
    host_id: Option<HostId>,
) -> Result<Vec<WorkspaceCopy>, CommandError> {
    cloud.list_workspaces(host_id.as_ref()).await.map_err(map_err)
}

#[tauri::command]
pub async fn cloud_get_workspace(
    cloud: State<'_, Arc<CloudManager>>,
    workspace_copy_id: WorkspaceCopyId,
) -> Result<Option<WorkspaceCopy>, CommandError> {
    cloud.get_workspace(&workspace_copy_id).await.map_err(map_err)
}

#[tauri::command]
pub async fn cloud_create_workspace(
    cloud: State<'_, Arc<CloudManager>>,
    request: WorkspaceCreateRequest,
) -> Result<WorkspaceCreateResponse, CommandError> {
    let (workspace, receipt) = cloud.create_workspace(request).await.map_err(map_err)?;
    Ok(WorkspaceCreateResponse { workspace, receipt })
}

#[tauri::command]
pub async fn cloud_update_workspace_mappings(
    cloud: State<'_, Arc<CloudManager>>,
    patch: WorkspaceMappingPatch,
) -> Result<WorkspaceCopy, CommandError> {
    cloud.update_workspace_mappings(patch).await.map_err(map_err)
}

#[tauri::command]
pub async fn cloud_delete_workspace(
    cloud: State<'_, Arc<CloudManager>>,
    workspace_copy_id: WorkspaceCopyId,
    force: Option<bool>,
) -> Result<(), CommandError> {
    cloud
        .delete_workspace(&workspace_copy_id, force.unwrap_or(false))
        .await
        .map_err(map_err)
}

#[tauri::command]
pub async fn cloud_discover_remote_repos(
    cloud: State<'_, Arc<CloudManager>>,
    host_id: HostId,
    remote_path: String,
    max_depth: Option<u32>,
) -> Result<Vec<DiscoveredRemoteRepo>, CommandError> {
    cloud
        .discover_remote_repos(&host_id, &remote_path, max_depth.unwrap_or(2))
        .await
        .map_err(map_err)
}

// ---------------------------------------------------------------------------
// On-Demand Bidirectional Sync (7)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn cloud_sync_compare(
    cloud: State<'_, Arc<CloudManager>>,
    workspace_copy_id: WorkspaceCopyId,
    direction: SyncDirection,
) -> Result<SyncComparison, CommandError> {
    cloud
        .sync_compare(&workspace_copy_id, direction)
        .await
        .map_err(map_err)
}

#[tauri::command]
pub async fn cloud_sync_preview(
    cloud: State<'_, Arc<CloudManager>>,
    request: SyncPreviewRequest,
) -> Result<SyncPreviewResult, CommandError> {
    cloud.sync_preview(request).await.map_err(map_err)
}

#[tauri::command]
pub async fn cloud_sync_apply(
    cloud: State<'_, Arc<CloudManager>>,
    request: SyncApplyRequest,
) -> Result<SyncApplyResult, CommandError> {
    cloud.sync_apply(request).await.map_err(map_err)
}

#[tauri::command]
pub async fn cloud_sync_resolve_conflict(
    cloud: State<'_, Arc<CloudManager>>,
    request: SyncResolveConflictRequest,
) -> Result<SyncDiffItem, CommandError> {
    cloud.sync_resolve_conflict(request).await.map_err(map_err)
}

#[tauri::command]
pub async fn cloud_sync_list_restore_points(
    cloud: State<'_, Arc<CloudManager>>,
    workspace_copy_id: WorkspaceCopyId,
) -> Result<Vec<SyncRestorePoint>, CommandError> {
    cloud
        .sync_list_restore_points(&workspace_copy_id)
        .await
        .map_err(map_err)
}

#[tauri::command]
pub async fn cloud_sync_restore_point(
    cloud: State<'_, Arc<CloudManager>>,
    request_id: RequestId,
    workspace_copy_id: WorkspaceCopyId,
    restore_point_id: RestorePointId,
) -> Result<SyncApplyResult, CommandError> {
    cloud
        .sync_restore_point(request_id, &workspace_copy_id, &restore_point_id)
        .await
        .map_err(map_err)
}

#[tauri::command]
pub async fn cloud_sync_open_in_local_worktree(
    cloud: State<'_, Arc<CloudManager>>,
    request: SyncOpenWorktreeRequest,
) -> Result<SyncOpenWorktreeResult, CommandError> {
    cloud
        .sync_open_in_local_worktree(request)
        .await
        .map_err(map_err)
}

// ---------------------------------------------------------------------------
// Workflows (8)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn cloud_list_workflows(
    cloud: State<'_, Arc<CloudManager>>,
    host_id: Option<HostId>,
) -> Result<Vec<WorkflowRecord>, CommandError> {
    cloud.list_workflows(host_id.as_ref()).await.map_err(map_err)
}

#[tauri::command]
pub async fn cloud_get_workflow(
    cloud: State<'_, Arc<CloudManager>>,
    workflow_id: WorkflowId,
) -> Result<Option<WorkflowRecord>, CommandError> {
    cloud.get_workflow(&workflow_id).await.map_err(map_err)
}

#[tauri::command]
pub async fn cloud_create_workflow_from_template(
    cloud: State<'_, Arc<CloudManager>>,
    template_id: WorkflowTemplateId,
    host_id: HostId,
    project_id: Option<ProjectId>,
    workspace_copy_id: Option<WorkspaceCopyId>,
    no_git_mode: Option<bool>,
    name: Option<String>,
) -> Result<WorkflowRecord, CommandError> {
    cloud
        .create_workflow_from_template(
            template_id,
            host_id,
            project_id,
            workspace_copy_id,
            no_git_mode.unwrap_or(false),
            name,
        )
        .await
        .map_err(map_err)
}

#[tauri::command]
pub async fn cloud_save_workflow_draft(
    cloud: State<'_, Arc<CloudManager>>,
    draft: WorkflowDraft,
) -> Result<WorkflowRecord, CommandError> {
    cloud.save_workflow_draft(draft).await.map_err(map_err)
}

#[tauri::command]
pub async fn cloud_validate_workflow(
    cloud: State<'_, Arc<CloudManager>>,
    draft: WorkflowDraft,
) -> Result<WorkflowValidationResult, CommandError> {
    cloud.validate_workflow(draft).await.map_err(map_err)
}

#[tauri::command]
pub async fn cloud_publish_workflow(
    cloud: State<'_, Arc<CloudManager>>,
    workflow_id: WorkflowId,
    draft_revision: u64,
) -> Result<WorkflowRecord, CommandError> {
    cloud
        .publish_workflow(&workflow_id, draft_revision)
        .await
        .map_err(map_err)
}

#[tauri::command]
pub async fn cloud_toggle_workflow_enabled(
    cloud: State<'_, Arc<CloudManager>>,
    workflow_id: WorkflowId,
    enabled: bool,
) -> Result<WorkflowRecord, CommandError> {
    cloud
        .toggle_workflow_enabled(&workflow_id, enabled)
        .await
        .map_err(map_err)
}

#[tauri::command]
pub async fn cloud_delete_workflow(
    cloud: State<'_, Arc<CloudManager>>,
    workflow_id: WorkflowId,
) -> Result<(), CommandError> {
    cloud.delete_workflow(&workflow_id).await.map_err(map_err)
}

// ---------------------------------------------------------------------------
// Runs & Receipts (6)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn cloud_run_workflow(
    cloud: State<'_, Arc<CloudManager>>,
    request: RunWorkflowRequest,
) -> Result<RunWorkflowResponse, CommandError> {
    let (run, receipt) = cloud.run_workflow(request).await.map_err(map_err)?;
    Ok(RunWorkflowResponse { run, receipt })
}

#[tauri::command]
pub async fn cloud_cancel_run(
    cloud: State<'_, Arc<CloudManager>>,
    request_id: RequestId,
    run_id: RunId,
) -> Result<RequestReceipt, CommandError> {
    cloud.cancel_run(request_id, &run_id).await.map_err(map_err)
}

#[tauri::command]
pub async fn cloud_list_runs(
    cloud: State<'_, Arc<CloudManager>>,
    host_id: Option<HostId>,
    workflow_id: Option<WorkflowId>,
) -> Result<Vec<RunSummary>, CommandError> {
    cloud
        .list_runs(host_id.as_ref(), workflow_id.as_ref())
        .await
        .map_err(map_err)
}

#[tauri::command]
pub async fn cloud_get_run_report(
    cloud: State<'_, Arc<CloudManager>>,
    run_id: RunId,
) -> Result<Option<RunReport>, CommandError> {
    cloud.get_run_report(&run_id).await.map_err(map_err)
}

#[tauri::command]
pub async fn cloud_retry_partial_push(
    cloud: State<'_, Arc<CloudManager>>,
    request: RetryPartialPushRequest,
) -> Result<RetryPartialPushResponse, CommandError> {
    let (report, receipt) = cloud.retry_partial_push(request).await.map_err(map_err)?;
    Ok(RetryPartialPushResponse { report, receipt })
}

#[tauri::command]
pub async fn cloud_reconcile_request(
    cloud: State<'_, Arc<CloudManager>>,
    host_id: HostId,
    request_id: RequestId,
) -> Result<RequestReceipt, CommandError> {
    cloud
        .reconcile_request(&host_id, &request_id)
        .await
        .map_err(map_err)
}

// ---------------------------------------------------------------------------
// Approvals & Event Catch-up (3)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn cloud_list_approvals(
    cloud: State<'_, Arc<CloudManager>>,
    host_id: Option<HostId>,
    status: Option<ApprovalStatus>,
) -> Result<Vec<ApprovalRequest>, CommandError> {
    cloud
        .list_approvals(host_id.as_ref(), status)
        .await
        .map_err(map_err)
}

#[tauri::command]
pub async fn cloud_respond_approval(
    cloud: State<'_, Arc<CloudManager>>,
    request: ApprovalResponseRequest,
) -> Result<ApprovalResponseResult, CommandError> {
    cloud.respond_approval(request).await.map_err(map_err)
}

#[tauri::command]
pub async fn cloud_poll_events(
    cloud: State<'_, Arc<CloudManager>>,
    host_id: HostId,
    since_seq: u64,
    limit: Option<u32>,
) -> Result<PollEventsResult, CommandError> {
    cloud
        .poll_events(&host_id, since_seq, limit.unwrap_or(100))
        .await
        .map_err(map_err)
}
