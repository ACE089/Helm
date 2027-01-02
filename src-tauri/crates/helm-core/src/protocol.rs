//! Canonical M1–M5 wire protocol, domain models, and RPC command constants for
//! Helm Cloud Workspaces & Workflows.
//!
//! All serialized JSON uses `camelCase` keys and aligns 1:1 with `src/cloud/types.ts`
//! (frozen single source of truth). Secret fields are write-only and redacted in `Debug`.

use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Current wire protocol major version between Helm desktop and `helm-host`.
pub const CLOUD_PROTOCOL_VERSION: u32 = 1;

/// Canonical Tauri command names (37 commands) and event channel names (2 events).
pub mod commands {
    pub const CLOUD_HOST_STATUS_EVENT: &str = "cloud-host-status";
    pub const CLOUD_EVENT_CHANNEL: &str = "cloud-event";

    // Hosts (7)
    pub const CLOUD_LIST_HOSTS: &str = "cloud_list_hosts";
    pub const CLOUD_ADD_HOST: &str = "cloud_add_host";
    pub const CLOUD_UPDATE_HOST: &str = "cloud_update_host";
    pub const CLOUD_REMOVE_HOST: &str = "cloud_remove_host";
    pub const CLOUD_CONNECT_HOST: &str = "cloud_connect_host";
    pub const CLOUD_DISCONNECT_HOST: &str = "cloud_disconnect_host";
    pub const CLOUD_DOCTOR_HOST: &str = "cloud_doctor_host";

    // Remote Agent Config (5)
    pub const CLOUD_AGENT_CONFIG_STATUS: &str = "cloud_agent_config_status";
    pub const CLOUD_AGENT_CONFIG_PREVIEW: &str = "cloud_agent_config_preview";
    pub const CLOUD_AGENT_CONFIG_APPLY: &str = "cloud_agent_config_apply";
    pub const CLOUD_AGENT_REDETECT: &str = "cloud_agent_redetect";
    pub const CLOUD_AGENT_LOGIN_START: &str = "cloud_agent_login_start";

    // Workspaces (6)
    pub const CLOUD_LIST_WORKSPACES: &str = "cloud_list_workspaces";
    pub const CLOUD_GET_WORKSPACE: &str = "cloud_get_workspace";
    pub const CLOUD_CREATE_WORKSPACE: &str = "cloud_create_workspace";
    pub const CLOUD_UPDATE_WORKSPACE_MAPPINGS: &str = "cloud_update_workspace_mappings";
    pub const CLOUD_DELETE_WORKSPACE: &str = "cloud_delete_workspace";
    pub const CLOUD_DISCOVER_REMOTE_REPOS: &str = "cloud_discover_remote_repos";

    // On-Demand Sync (7)
    pub const CLOUD_SYNC_COMPARE: &str = "cloud_sync_compare";
    pub const CLOUD_SYNC_PREVIEW: &str = "cloud_sync_preview";
    pub const CLOUD_SYNC_APPLY: &str = "cloud_sync_apply";
    pub const CLOUD_SYNC_RESOLVE_CONFLICT: &str = "cloud_sync_resolve_conflict";
    pub const CLOUD_SYNC_LIST_RESTORE_POINTS: &str = "cloud_sync_list_restore_points";
    pub const CLOUD_SYNC_RESTORE_POINT: &str = "cloud_sync_restore_point";
    pub const CLOUD_SYNC_OPEN_IN_LOCAL_WORKTREE: &str = "cloud_sync_open_in_local_worktree";

    // Workflows (8)
    pub const CLOUD_LIST_WORKFLOWS: &str = "cloud_list_workflows";
    pub const CLOUD_GET_WORKFLOW: &str = "cloud_get_workflow";
    pub const CLOUD_CREATE_WORKFLOW_FROM_TEMPLATE: &str = "cloud_create_workflow_from_template";
    pub const CLOUD_SAVE_WORKFLOW_DRAFT: &str = "cloud_save_workflow_draft";
    pub const CLOUD_VALIDATE_WORKFLOW: &str = "cloud_validate_workflow";
    pub const CLOUD_PUBLISH_WORKFLOW: &str = "cloud_publish_workflow";
    pub const CLOUD_TOGGLE_WORKFLOW_ENABLED: &str = "cloud_toggle_workflow_enabled";
    pub const CLOUD_DELETE_WORKFLOW: &str = "cloud_delete_workflow";

    // Runs & Receipts (6)
    pub const CLOUD_RUN_WORKFLOW: &str = "cloud_run_workflow";
    pub const CLOUD_CANCEL_RUN: &str = "cloud_cancel_run";
    pub const CLOUD_LIST_RUNS: &str = "cloud_list_runs";
    pub const CLOUD_GET_RUN_REPORT: &str = "cloud_get_run_report";
    pub const CLOUD_RETRY_PARTIAL_PUSH: &str = "cloud_retry_partial_push";
    pub const CLOUD_RECONCILE_REQUEST: &str = "cloud_reconcile_request";

    // Approvals & Sequenced Event Catch-up (3)
    pub const CLOUD_LIST_APPROVALS: &str = "cloud_list_approvals";
    pub const CLOUD_RESPOND_APPROVAL: &str = "cloud_respond_approval";
    pub const CLOUD_POLL_EVENTS: &str = "cloud_poll_events";
}

// ---------------------------------------------------------------------------
// Stable transparent ID newtypes (14 IDs)
// ---------------------------------------------------------------------------

macro_rules! define_id {
    ($name:ident) => {
        #[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Default, Serialize, Deserialize)]
        #[serde(transparent)]
        pub struct $name(pub String);

        impl $name {
            pub fn new(value: impl Into<String>) -> Self {
                Self(value.into())
            }

            pub fn as_str(&self) -> &str {
                self.0.as_str()
            }

            pub fn is_empty(&self) -> bool {
                self.0.trim().is_empty()
            }
        }

        impl From<&str> for $name {
            fn from(value: &str) -> Self {
                Self(value.to_owned())
            }
        }

        impl From<String> for $name {
            fn from(value: String) -> Self {
                Self(value)
            }
        }

        impl AsRef<str> for $name {
            fn as_ref(&self) -> &str {
                self.0.as_str()
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(&self.0)
            }
        }
    };
}

define_id!(HostId);
define_id!(ProjectId);
define_id!(WorkspaceCopyId);
define_id!(RepoId);
define_id!(WorkflowId);
define_id!(WorkflowVersionId);
define_id!(RunId);
define_id!(StepId);
define_id!(NodeId);
define_id!(EdgeId);
define_id!(ApprovalId);
define_id!(RequestId);
define_id!(SnapshotId);
define_id!(RestorePointId);

// ---------------------------------------------------------------------------
// Shared error & SSH stdio bridge framing
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreError {
    pub code: String,
    pub message: String,
}

impl CoreError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    pub fn bad_request(message: impl Into<String>) -> Self {
        Self::new("bad_request", message)
    }

    pub fn io(message: impl Into<String>) -> Self {
        Self::new("io", message)
    }

    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::new("forbidden", message)
    }
}

impl fmt::Display for CoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{}] {}", self.code, self.message)
    }
}

impl std::error::Error for CoreError {}

/// JSON-RPC / NDJSON frames carried over SSH stdio <-> `helm-host` Unix socket.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "frame", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum BridgeFrame {
    Hello {
        protocol_version: u32,
        client_version: String,
        #[serde(default)]
        since_seq: Option<u64>,
    },
    Welcome {
        protocol_version: u32,
        host_id: HostId,
        host_version: String,
        latest_seq: u64,
    },
    Request {
        id: RequestId,
        method: String,
        #[serde(default)]
        params: Value,
    },
    Response {
        id: RequestId,
        #[serde(skip_serializing_if = "Option::is_none")]
        result: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<CoreError>,
    },
    Event {
        event: SequencedCloudEvent,
    },
    Ping {
        ts_ms: u64,
    },
    Pong {
        ts_ms: u64,
    },
}

// ---------------------------------------------------------------------------
// Canonical Enums (1:1 with src/cloud/types.ts)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum IsolationMode {
    OsSandbox,
    SingleUserScrubbed,
}

impl Default for IsolationMode {
    fn default() -> Self {
        Self::SingleUserScrubbed
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HostConnectionState {
    Disconnected,
    Connecting,
    Connected,
    Degraded,
    Error,
}

impl Default for HostConnectionState {
    fn default() -> Self {
        Self::Disconnected
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkspaceEntryMode {
    ContinueInCloud,
    StartFromGit,
    OpenRemoteDir,
    CreateFromFolder,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkspaceKind {
    GitSingle,
    GitMultiRepo,
    PlainFolder,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SyncDirection {
    ToRemote,
    ToLocal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SyncDiffKind {
    ServerOnly,
    LocalOnly,
    Identical,
    AutoMergeable,
    TextConflict,
    DeleteModifyConflict,
    BinaryConflict,
    CaseCollision,
    AmbiguousRename,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SyncResolutionAction {
    Apply,
    Skip,
    KeepLocal,
    KeepRemote,
    SaveCopy,
    UseMerged,
    ConfirmDelete,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkflowTemplateId {
    #[serde(alias = "overnight_dev")]
    OvernightDev,
    #[serde(alias = "scheduled_check")]
    ScheduledCheck,
    #[serde(alias = "folder_process")]
    FolderProcess,
    #[serde(alias = "blank")]
    Blank,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PublishMode {
    KeepChanges,
    CommitAwaitReview,
    AutoPushNewBranch,
}

impl Default for PublishMode {
    fn default() -> Self {
        Self::CommitAwaitReview
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkflowNodeKind {
    Trigger,
    Workspace,
    Agent,
    Test,
    Review,
    Parallel,
    Join,
    ChangeCheck,
    Commit,
    Push,
    SaveSnapshot,
    Report,
}

impl WorkflowNodeKind {
    pub fn is_git_only(self) -> bool {
        matches!(self, Self::Commit | Self::Push)
    }

    pub fn is_mutating_workspace(self) -> bool {
        matches!(self, Self::Agent | Self::Commit)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkflowEdgeCondition {
    Always,
    OnSuccess,
    OnFailure,
    OnApproved,
    OnRework,
    OnChanges,
    OnNoChanges,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MisfirePolicy {
    Skip,
    CatchUpOnce,
}

impl Default for MisfirePolicy {
    fn default() -> Self {
        Self::CatchUpOnce
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OverlapPolicy {
    Skip,
    Queue,
    CancelPrevious,
}

impl Default for OverlapPolicy {
    fn default() -> Self {
        Self::Skip
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ApprovalCategory {
    Permission,
    BusinessQuestion,
    CredentialExpired,
    PublishScope,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ApprovalStatus {
    Pending,
    Approved,
    Denied,
    Expired,
    Stale,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RunStatus {
    Queued,
    Running,
    WaitingApproval,
    Succeeded,
    PartialSuccess,
    Failed,
    Cancelled,
    PendingVerification,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StepAttemptStatus {
    Pending,
    Running,
    WaitingApproval,
    Succeeded,
    Skipped,
    Failed,
    Cancelled,
    ReworkTriggered,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RequestReceiptStatus {
    Confirmed,
    PendingVerification,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AgentReadiness {
    Ready,
    NeedsLogin,
    Uncheckable,
    Unsupported,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RemoteAgentId {
    Codex,
    Claude,
    Opencode,
    Pi,
    Kimi,
}

impl RemoteAgentId {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Claude => "claude",
            Self::Opencode => "opencode",
            Self::Pi => "pi",
            Self::Kimi => "kimi",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RemotePermissionMode {
    ReadOnly,
    Review,
    AcceptEdits,
    Default,
}

impl Default for RemotePermissionMode {
    fn default() -> Self {
        Self::Default
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AgentConfigScope {
    Host,
    Project,
    Workflow,
}

// ---------------------------------------------------------------------------
// Hosts & Capabilities
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostSshConfig {
    pub ssh_target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity_file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jump_host: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_bin_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state_dir: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostCapabilities {
    pub os: String, // "linux" | "macos" | "unknown"
    pub arch: String,
    pub host_version: String,
    pub protocol_version: u32,
    pub systemd_user_available: bool,
    #[serde(default)]
    pub linger_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub linger_detail: Option<String>,
    pub service_active: bool,
    pub git_available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disk_free_bytes: Option<u64>,
    pub isolation_mode: IsolationMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub isolation_detail: Option<String>,
    #[serde(default)]
    pub supported_agents: Vec<RemoteAgentId>,
    pub guard_available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_user: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_path: Option<String>,
}

/// Host record. Single-user hosts default `allow_single_user_auto_push = false`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudHost {
    pub host_id: HostId,
    pub label: String,
    pub ssh: HostSshConfig,
    #[serde(default)]
    pub connection_state: HostConnectionState,
    #[serde(default)]
    pub allow_single_user_auto_push: bool,
    #[serde(default)]
    pub max_permission_ceiling: RemotePermissionMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<HostCapabilities>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_connected_at_ms: Option<u64>,
    #[serde(default)]
    pub last_event_seq: u64,
    #[serde(default)]
    pub created_at_ms: u64,
    #[serde(default)]
    pub updated_at_ms: u64,
}

impl CloudHost {
    /// Fails closed to `SingleUserScrubbed` when capabilities have not yet been probed.
    pub fn effective_isolation_mode(&self) -> IsolationMode {
        self.capabilities
            .as_ref()
            .map(|c| c.isolation_mode)
            .unwrap_or(IsolationMode::SingleUserScrubbed)
    }

    /// Returns whether unattended auto-push to a new task branch is permitted on this host:
    /// - `OsSandbox`: allowed unless ceiling is `ReadOnly`.
    /// - `SingleUserScrubbed`: disabled by default; requires explicit `allow_single_user_auto_push == true`
    ///   and a non-`ReadOnly` ceiling.
    pub fn allows_unattended_auto_push(&self) -> bool {
        if self.max_permission_ceiling == RemotePermissionMode::ReadOnly {
            return false;
        }
        match self.effective_isolation_mode() {
            IsolationMode::OsSandbox => true,
            IsolationMode::SingleUserScrubbed => self.allow_single_user_auto_push,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudHostInput {
    pub label: String,
    pub ssh: HostSshConfig,
    #[serde(default)]
    pub allow_single_user_auto_push: Option<bool>,
    #[serde(default)]
    pub max_permission_ceiling: Option<RemotePermissionMode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudHostPatch {
    pub host_id: HostId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh: Option<HostSshConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_single_user_auto_push: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_permission_ceiling: Option<RemotePermissionMode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostDoctorCheck {
    pub id: String,
    pub label: String,
    pub status: String, // "ok" | "warn" | "error"
    pub detail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remediation: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostDoctorReport {
    pub host_id: HostId,
    pub checked_at_ms: u64,
    pub capabilities: HostCapabilities,
    #[serde(default)]
    pub checks: Vec<HostDoctorCheck>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub systemd_unit_snippet: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudHostStatusEvent {
    pub host_id: HostId,
    pub connection_state: HostConnectionState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_connected_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<HostCapabilities>,
}

// ---------------------------------------------------------------------------
// Remote Agent Configuration (§3: status / preview / apply / redetect / login)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteAgentModel {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub thought_levels: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactedProviderSummary {
    pub configured: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_tail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub route: Option<String>, // "residential" | "direct"
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentConfigStatus {
    pub host_id: HostId,
    pub system_user: String,
    pub scope: AgentConfigScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    pub agent: RemoteAgentId,
    pub readiness: AgentReadiness,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bin_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login_summary: Option<String>,
    #[serde(default)]
    pub available_models: Vec<RemoteAgentModel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_effort: Option<String>,
    pub permission_mode: RemotePermissionMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_gen_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_gen_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub managed_provider: Option<RedactedProviderSummary>,
    pub background_workflow_allowed: bool,
    pub commit_gen_allowed: bool,
    pub guard_required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guard_reachable: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guard_gate_open: Option<bool>,
    pub config_revision: String,
    #[serde(default)]
    pub externally_modified: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentConfigDiffLine {
    pub op: String, // "+" | "-" | "~"
    pub field: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
}

#[derive(Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedProviderMutation {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub route: Option<String>,
    /// Write-only secret; never echoed in status/logs/drafts/events.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    #[serde(default)]
    pub remove_api_key: Option<bool>,
}

impl fmt::Debug for ManagedProviderMutation {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ManagedProviderMutation")
            .field("base_url", &self.base_url)
            .field("model", &self.model)
            .field("route", &self.route)
            .field("api_key", &self.api_key.as_ref().map(|_| "<redacted>"))
            .field("remove_api_key", &self.remove_api_key)
            .finish()
    }
}

/// Write-only remote agent configuration mutation.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentConfigApplyRequest {
    pub host_id: HostId,
    pub scope: AgentConfigScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    pub agent: RemoteAgentId,
    pub expected_revision: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bin_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<RemotePermissionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_gen_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_gen_effort: Option<String>,
    /// Write-only secret; never echoed in status/logs/drafts/events.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    #[serde(default)]
    pub remove_api_key: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub managed_provider: Option<ManagedProviderMutation>,
}

impl fmt::Debug for AgentConfigApplyRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AgentConfigApplyRequest")
            .field("host_id", &self.host_id)
            .field("scope", &self.scope)
            .field("project_id", &self.project_id)
            .field("agent", &self.agent)
            .field("expected_revision", &self.expected_revision)
            .field("bin_path", &self.bin_path)
            .field("model", &self.model)
            .field("effort", &self.effort)
            .field("permission_mode", &self.permission_mode)
            .field("commit_gen_model", &self.commit_gen_model)
            .field("commit_gen_effort", &self.commit_gen_effort)
            .field("api_key", &self.api_key.as_ref().map(|_| "<redacted>"))
            .field("remove_api_key", &self.remove_api_key)
            .field("managed_provider", &self.managed_provider)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentConfigPreview {
    pub host_id: HostId,
    pub agent: RemoteAgentId,
    pub target_description: String,
    #[serde(default)]
    pub changes: Vec<AgentConfigDiffLine>,
    #[serde(default)]
    pub warnings: Vec<String>,
    pub requires_reauth: bool,
    pub applies_to_new_sessions_only: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentLoginStartResult {
    pub host_id: HostId,
    pub agent: RemoteAgentId,
    pub mode: String, // "deviceCode" | "interactiveTerminal" | "manualRemote"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verification_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<u64>,
    pub message: String,
}

// ---------------------------------------------------------------------------
// Remote Workspaces & Repo Mappings
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRepoMapping {
    pub repo_id: RepoId,
    pub name: String,
    pub rel_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_abs_path: Option<String>,
    pub remote_abs_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_abs_path: Option<String>,
    pub is_git: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_task_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_remote_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_remote_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub push_target_remote: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline_snapshot_id: Option<SnapshotId>,
    #[serde(default)]
    pub local_changed_count: u32,
    #[serde(default)]
    pub remote_changed_count: u32,
    #[serde(default)]
    pub conflict_count: u32,
    pub sync_state: String, // "synced" | "diverged" | "conflict" | "remoteOnly" | "uninitialized"
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceCopy {
    pub workspace_copy_id: WorkspaceCopyId,
    pub project_id: ProjectId,
    pub project_name: String,
    pub task_title: String,
    pub host_id: HostId,
    pub host_label: String,
    pub entry_mode: WorkspaceEntryMode,
    pub kind: WorkspaceKind,
    pub is_git: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_root_path: Option<String>,
    pub remote_project_root: String,
    pub remote_task_path: String,
    pub origin_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_snapshot_id: Option<SnapshotId>,
    pub origin_timestamp_ms: u64,
    #[serde(default)]
    pub repos: Vec<WorkspaceRepoMapping>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_write_run_id: Option<RunId>,
    #[serde(default)]
    pub input_pinned: bool,
    #[serde(default)]
    pub has_unbrought_changes: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_synced_at_ms: Option<u64>,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredRemoteRepo {
    pub name: String,
    pub rel_path: String,
    pub remote_abs_path: String,
    pub is_git: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_base_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_remote_url: Option<String>,
    #[serde(default)]
    pub dirty_files: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceCreateRequest {
    pub request_id: RequestId,
    pub host_id: HostId,
    pub entry_mode: WorkspaceEntryMode,
    pub project_name: String,
    pub task_title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_root_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_project_root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_task_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_base_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_repo_rel_paths: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_draft_paths: Option<Vec<String>>,
    #[serde(default)]
    pub include_unpushed_commits: Option<bool>,
    #[serde(default)]
    pub file_only_fallback: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoMappingPatchItem {
    pub repo_id: RepoId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_abs_path: Option<String>,
    pub remote_abs_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub push_target_remote: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceMappingPatch {
    pub workspace_copy_id: WorkspaceCopyId,
    pub mappings: Vec<RepoMappingPatchItem>,
}

// ---------------------------------------------------------------------------
// On-Demand Bidirectional Sync, 3-Way Merge, Snapshots & Restore Points
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ManifestEntryKind {
    File,
    Symlink,
    Submodule,
    Special,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestEntry {
    pub rel_path: String,
    pub kind: ManifestEntryKind,
    pub size: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default)]
    pub executable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub symlink_target: Option<String>,
    #[serde(default)]
    pub mtime_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncBaseline {
    pub snapshot_id: SnapshotId,
    pub workspace_copy_id: WorkspaceCopyId,
    pub repo_id: RepoId,
    pub captured_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_commit_oid: Option<String>,
    #[serde(default)]
    pub entries: Vec<ManifestEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncDiffItem {
    pub item_id: String,
    pub repo_id: RepoId,
    pub repo_name: String,
    pub repo_rel_path: String,
    pub rel_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    pub kind: SyncDiffKind,
    pub is_binary: bool,
    pub is_delete: bool,
    pub local_exists: bool,
    pub remote_exists: bool,
    pub base_exists: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_size_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_size_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub additions: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deletions: Option<u64>,
    pub recommended_action: SyncResolutionAction,
    #[serde(default)]
    pub available_actions: Vec<SyncResolutionAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merged_preview: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conflict_markers: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBundlePlan {
    pub repo_id: RepoId,
    pub repo_name: String,
    pub unpushed_commit_count: u32,
    pub commit_range: String,
    pub estimated_bytes: u64,
    pub lacks_common_history: bool,
    pub file_only_fallback_available: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncDiffBreakdown {
    pub changed_files: u32,
    pub additions: u64,
    pub deletions: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_count: Option<u32>,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncComparison {
    pub workspace_copy_id: WorkspaceCopyId,
    pub direction: SyncDirection,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline_snapshot_id: Option<SnapshotId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline_label: Option<String>,
    pub has_common_baseline: bool,
    pub compared_at_ms: u64,
    pub local_revision: String,
    pub remote_revision: String,
    #[serde(default)]
    pub items: Vec<SyncDiffItem>,
    pub task_diff: SyncDiffBreakdown,
    pub commit_diff: SyncDiffBreakdown,
    pub push_diff: SyncDiffBreakdown,
    #[serde(default)]
    pub bundle_plans: Vec<GitBundlePlan>,
    #[serde(default)]
    pub excluded_count: u32,
    #[serde(default)]
    pub excluded_categories: Vec<String>,
    #[serde(default)]
    pub excluded_warnings: Vec<String>,
    #[serde(default)]
    pub active_write_blocked: bool,
    #[serde(default)]
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncItemSelection {
    pub item_id: String,
    pub action: SyncResolutionAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merged_text: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPreviewRequest {
    pub workspace_copy_id: WorkspaceCopyId,
    pub direction: SyncDirection,
    pub selections: Vec<SyncItemSelection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub import_mode: Option<String>, // "newWorktree" | "applyFiles"
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPreviewResult {
    pub workspace_copy_id: WorkspaceCopyId,
    pub direction: SyncDirection,
    pub write_paths: Vec<String>,
    pub delete_paths: Vec<String>,
    pub save_copy_paths: Vec<String>,
    pub unresolved_conflicts: Vec<String>,
    pub estimated_bytes: u64,
    pub will_create_restore_point: bool,
    #[serde(default)]
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncApplyRequest {
    pub request_id: RequestId,
    pub workspace_copy_id: WorkspaceCopyId,
    pub direction: SyncDirection,
    pub expected_local_revision: String,
    pub expected_remote_revision: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub import_mode: Option<String>,
    pub selections: Vec<SyncItemSelection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_bundle_repo_ids: Option<Vec<RepoId>>,
    #[serde(default)]
    pub allow_unpushed_bundle: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SyncConflictResolution {
    KeepLocal,
    KeepRemote,
    SaveCopy,
    MergedText { text: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncResolveConflictRequest {
    pub workspace_copy_id: WorkspaceCopyId,
    pub item_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub direction: Option<SyncDirection>,
    pub expected_local_revision: String,
    pub expected_remote_revision: String,
    pub resolution: SyncConflictResolution,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncRestorePoint {
    pub restore_point_id: RestorePointId,
    pub workspace_copy_id: WorkspaceCopyId,
    pub side: String, // "local" | "remote"
    pub created_at_ms: u64,
    pub label: String,
    pub file_count: u32,
    pub batch_status: String, // "completed" | "interrupted" | "restored"
    #[serde(default)]
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestReceipt {
    pub request_id: RequestId,
    pub status: RequestReceiptStatus,
    pub action: String,
    pub updated_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncApplyResult {
    pub receipt: RequestReceipt,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restore_point: Option<SyncRestorePoint>,
    #[serde(default)]
    pub applied_paths: Vec<String>,
    #[serde(default)]
    pub deleted_paths: Vec<String>,
    #[serde(default)]
    pub skipped_paths: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_worktree_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_baseline_snapshot_id: Option<SnapshotId>,
    #[serde(default)]
    pub stale_detected: Option<bool>,
    #[serde(default)]
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncOpenWorktreeRequest {
    pub request_id: RequestId,
    pub workspace_copy_id: WorkspaceCopyId,
    pub repo_ids: Vec<RepoId>,
    pub worktree_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncOpenWorktreeResult {
    pub receipt: RequestReceipt,
    pub local_worktree_path: String,
    pub imported_commit_by_repo: BTreeMap<RepoId, String>,
    #[serde(default)]
    pub already_imported_repos: Vec<RepoId>,
    #[serde(default)]
    pub warnings: Vec<String>,
}

// ---------------------------------------------------------------------------
// Workflow Graph IR, Templates, Pre-Flight Validation & Versions
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowPosition {
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowTriggerConfig {
    pub mode: String, // "manual" | "once" | "daily" | "weekly" | "monthly" | "cron"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weekdays: Option<Vec<u8>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub day_of_month: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cron_expr: Option<String>,
    #[serde(default = "default_utc_tz")]
    pub timezone: String,
    #[serde(default)]
    pub misfire_policy: MisfirePolicy,
    #[serde(default = "default_misfire_window_minutes")]
    pub misfire_window_minutes: u32,
    #[serde(default)]
    pub overlap_policy: OverlapPolicy,
}

fn default_utc_tz() -> String {
    "UTC".to_owned()
}

fn default_misfire_window_minutes() -> u32 {
    60
}

impl Default for WorkflowTriggerConfig {
    fn default() -> Self {
        Self {
            mode: "manual".to_owned(),
            at_ms: None,
            time: None,
            weekdays: None,
            day_of_month: None,
            cron_expr: None,
            timezone: default_utc_tz(),
            misfire_policy: MisfirePolicy::CatchUpOnce,
            misfire_window_minutes: default_misfire_window_minutes(),
            overlap_policy: OverlapPolicy::Skip,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum WorkflowNodeConfig {
    Trigger {
        trigger: WorkflowTriggerConfig,
    },
    Workspace {
        source_mode: String, // "gitBranch" | "gitCommit" | "uploadedSnapshot" | "remoteDir"
        #[serde(default, skip_serializing_if = "Option::is_none")]
        base_branch: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pinned_commit: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        snapshot_id: Option<SnapshotId>,
        branch_prefix: String,
        #[serde(default)]
        repo_ids: Vec<RepoId>,
        #[serde(default = "default_true")]
        create_isolated_worktree: bool,
    },
    Agent {
        agent: String, // RemoteAgentId | HarnessId (validator rejects "antigravity")
        prompt: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        effort: Option<String>,
        #[serde(default)]
        permission_mode: RemotePermissionMode,
        #[serde(default = "default_agent_timeout_min")]
        timeout_minutes: u32,
        #[serde(default = "default_true")]
        wait_for_subagents: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        write_repo_ids: Option<Vec<RepoId>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        isolated_copy_key: Option<String>,
    },
    Test {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        automation_id: Option<String>,
        script_name: String,
        command: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        script_digest: Option<String>,
        #[serde(default)]
        trusted: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        params: Option<BTreeMap<String, String>>,
        #[serde(default = "default_test_timeout_min")]
        timeout_minutes: u32,
        #[serde(default)]
        retries: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        write_repo_ids: Option<Vec<RepoId>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        isolated_copy_key: Option<String>,
    },
    Review {
        reviewer: String, // "human" | "agent"
        #[serde(default, skip_serializing_if = "Option::is_none")]
        agent: Option<String>,
        instructions: String,
        #[serde(default = "default_true")]
        pass_feedback_on_rework: bool,
        #[serde(default = "default_max_rework")]
        max_rework: u32,
        #[serde(default = "default_rework_exhausted")]
        on_rework_exhausted: String, // "preserveAndStop" | "awaitApproval"
    },
    Parallel {
        #[serde(default)]
        branch_labels: Vec<String>,
        #[serde(default = "default_sibling_failure")]
        on_sibling_failure: String, // "cancelOthers" | "letFinish"
    },
    Join {
        #[serde(default = "default_wait_mode")]
        wait_mode: String, // "allRequired"
        #[serde(default = "default_merge_strategy")]
        merge_strategy: String, // "readOnly" | "distinctRepos" | "mergeAndRetest"
    },
    ChangeCheck {
        #[serde(default = "default_true")]
        skip_publish_on_no_changes: bool,
        #[serde(default = "default_true")]
        scan_secrets: bool,
        #[serde(default)]
        allowed_path_globs: Vec<String>,
        #[serde(default)]
        blocked_path_globs: Vec<String>,
    },
    Commit {
        #[serde(default = "default_true")]
        generate_message: bool,
        #[serde(default = "default_commit_agent")]
        commit_agent: String, // RemoteAgentId | "auto" (validator rejects "antigravity")
        #[serde(default = "default_commit_lang")]
        commit_language: String, // "auto" | "zh" | "en" | "custom"
        #[serde(default, skip_serializing_if = "Option::is_none")]
        commit_custom_language: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        commit_instructions: Option<String>,
        #[serde(default = "default_true")]
        per_repo: bool,
        #[serde(default = "default_true")]
        freeze_tested_tree: bool,
    },
    Push {
        #[serde(default)]
        publish_mode: PublishMode,
        #[serde(default = "default_branch_prefix")]
        branch_prefix: String,
        #[serde(default = "default_true")]
        create_new_branch_only: bool,
        #[serde(default)]
        repo_ids: Vec<RepoId>,
        #[serde(default)]
        trusted_remote_urls: BTreeMap<RepoId, String>,
        #[serde(default = "default_true")]
        require_tested_tree_match: bool,
        #[serde(default)]
        allow_local_draft_publish: bool,
    },
    SaveSnapshot {
        #[serde(default = "default_snapshot_label")]
        label_template: String,
        #[serde(default = "default_true")]
        retain_previous_snapshot: bool,
    },
    Report {
        #[serde(default = "default_true")]
        include_session_link: bool,
        #[serde(default = "default_true")]
        include_diff_summary: bool,
        #[serde(default = "default_true")]
        preserve_copy_when_unbrought: bool,
    },
}

fn default_true() -> bool {
    true
}
fn default_agent_timeout_min() -> u32 {
    45
}
fn default_test_timeout_min() -> u32 {
    20
}
fn default_max_rework() -> u32 {
    2
}
fn default_rework_exhausted() -> String {
    "preserveAndStop".to_owned()
}
fn default_sibling_failure() -> String {
    "letFinish".to_owned()
}
fn default_wait_mode() -> String {
    "allRequired".to_owned()
}
fn default_merge_strategy() -> String {
    "distinctRepos".to_owned()
}
fn default_commit_agent() -> String {
    "codex".to_owned()
}
fn default_commit_lang() -> String {
    "auto".to_owned()
}
fn default_branch_prefix() -> String {
    "helm/".to_owned()
}
fn default_snapshot_label() -> String {
    "run-{runId}".to_owned()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowNode {
    pub id: NodeId,
    pub kind: WorkflowNodeKind,
    pub title: String,
    #[serde(default)]
    pub position: WorkflowPosition,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manual_position: Option<bool>,
    pub config: WorkflowNodeConfig,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowEdge {
    pub id: EdgeId,
    pub from: NodeId,
    pub to: NodeId,
    pub condition: WorkflowEdgeCondition,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_rework: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishAuthScope {
    #[serde(default)]
    pub publish_mode: PublishMode,
    #[serde(default)]
    pub allowed_repo_ids: Vec<RepoId>,
    #[serde(default)]
    pub trusted_remote_urls: BTreeMap<RepoId, String>,
    #[serde(default)]
    pub base_branches: BTreeMap<RepoId, String>,
    #[serde(default = "default_branch_prefix")]
    pub branch_prefix: String,
    #[serde(default)]
    pub allowed_path_globs: Vec<String>,
    #[serde(default)]
    pub blocked_path_globs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub test_script_digest: Option<String>,
    #[serde(default = "default_max_duration_min")]
    pub max_duration_minutes: u32,
    #[serde(default = "default_max_agent_turns")]
    pub max_agent_turns: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub authorized_snapshot_id: Option<SnapshotId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acknowledged_single_user_risk: Option<bool>,
}

fn default_max_duration_min() -> u32 {
    120
}
fn default_max_agent_turns() -> u32 {
    30
}

impl Default for PublishAuthScope {
    fn default() -> Self {
        Self {
            publish_mode: PublishMode::CommitAwaitReview,
            allowed_repo_ids: Vec::new(),
            trusted_remote_urls: BTreeMap::new(),
            base_branches: BTreeMap::new(),
            branch_prefix: default_branch_prefix(),
            allowed_path_globs: Vec::new(),
            blocked_path_globs: Vec::new(),
            test_script_digest: None,
            max_duration_minutes: default_max_duration_min(),
            max_agent_turns: default_max_agent_turns(),
            authorized_snapshot_id: None,
            acknowledged_single_user_risk: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowDraft {
    pub workflow_id: WorkflowId,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub host_id: HostId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_copy_id: Option<WorkspaceCopyId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub template_id: Option<WorkflowTemplateId>,
    #[serde(default)]
    pub no_git_mode: bool,
    #[serde(default)]
    pub trigger: WorkflowTriggerConfig,
    #[serde(default)]
    pub publish_mode: PublishMode,
    #[serde(default)]
    pub publish_scope: PublishAuthScope,
    #[serde(default)]
    pub nodes: Vec<WorkflowNode>,
    #[serde(default)]
    pub edges: Vec<WorkflowEdge>,
    #[serde(default)]
    pub draft_revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub published_version_id: Option<WorkflowVersionId>,
    #[serde(default)]
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowVersion {
    pub version_id: WorkflowVersionId,
    pub workflow_id: WorkflowId,
    pub version_number: u32,
    pub published_at_ms: u64,
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_fire_at_ms: Option<u64>,
    pub input_ready: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_snapshot_id: Option<SnapshotId>,
    pub draft_snapshot: WorkflowDraft,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRecord {
    pub workflow_id: WorkflowId,
    pub draft: WorkflowDraft,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub published: Option<WorkflowVersion>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run: Option<RunSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreflightQuickFix {
    pub label: String,
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<NodeId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edge_id: Option<EdgeId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreflightDiagnostic {
    pub id: String,
    pub severity: String, // "error" | "warning"
    pub code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<NodeId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edge_id: Option<EdgeId>,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quick_fix: Option<PreflightQuickFix>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowSummarySegment {
    pub id: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<NodeId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tone: Option<String>, // "default" | "accent" | "warn"
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowValidationResult {
    pub valid: bool,
    pub can_publish: bool,
    pub can_auto_push: bool,
    #[serde(default)]
    pub diagnostics: Vec<PreflightDiagnostic>,
    #[serde(default)]
    pub summary_segments: Vec<WorkflowSummarySegment>,
}

// ---------------------------------------------------------------------------
// Runs, Step Attempts, Run Reports & Approvals
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StepAttemptRecord {
    pub step_id: StepId,
    pub node_id: NodeId,
    pub node_title: String,
    pub node_kind: WorkflowNodeKind,
    pub attempt: u32,
    pub status: StepAttemptStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log_tail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_id: Option<ApprovalId>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RepoPushStatus {
    NotRequested,
    SkippedNoChanges,
    AwaitingReview,
    Pushed,
    Failed,
    BranchAlreadyExists,
    PendingVerification,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoRunOutcome {
    pub repo_id: RepoId,
    pub repo_name: String,
    pub rel_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tested_tree_oid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_branch: Option<String>,
    #[serde(default)]
    pub changed_files: u32,
    pub push_status: RepoPushStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub retryable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunSummary {
    pub run_id: RunId,
    pub workflow_id: WorkflowId,
    pub workflow_version_id: WorkflowVersionId,
    pub workflow_name: String,
    pub host_id: HostId,
    pub host_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_copy_id: Option<WorkspaceCopyId>,
    pub status: RunStatus,
    pub trigger_kind: String, // "manual" | "scheduled" | "dryRun"
    pub started_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at_ms: Option<u64>,
    #[serde(default)]
    pub pending_approval_count: u32,
    pub summary: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunReport {
    #[serde(flatten)]
    pub summary: RunSummary,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_snapshot_id: Option<SnapshotId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_snapshot_id: Option<SnapshotId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default)]
    pub repos: Vec<RepoRunOutcome>,
    #[serde(default)]
    pub step_attempts: Vec<StepAttemptRecord>,
    #[serde(default)]
    pub pending_approval_ids: Vec<ApprovalId>,
    #[serde(default)]
    pub unfinished_step_ids: Vec<StepId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cleanup_blocked_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub receipt: Option<RequestReceipt>,
}

/// Staleness guard per design §5.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalStalenessToken {
    pub request_id: RequestId,
    pub run_id: RunId,
    pub step_id: StepId,
    pub target: String,
    pub content_version: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalParamField {
    pub key: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalRequest {
    pub approval_id: ApprovalId,
    pub host_id: HostId,
    pub host_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_id: Option<WorkflowId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_name: Option<String>,
    pub run_id: RunId,
    pub step_id: StepId,
    pub step_title: String,
    #[serde(default)]
    pub repo_names: Vec<String>,
    pub category: ApprovalCategory,
    pub status: ApprovalStatus,
    pub summary: String,
    pub raw_request: String,
    pub impact: String,
    pub dedup_count: u32,
    pub created_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<u64>,
    pub staleness: ApprovalStalenessToken,
    #[serde(default)]
    pub workspace_drifted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_at_ms: Option<u64>,
    #[serde(default)]
    pub allowed_actions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub param_schema: Option<Vec<ApprovalParamField>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalResponseRequest {
    pub request_id: RequestId,
    pub approval_id: ApprovalId,
    pub decision: String, // "approveOnce" | "deny" | "submitParams" | "reauth"
    pub expected_staleness: ApprovalStalenessToken,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalResponseResult {
    pub receipt: RequestReceipt,
    pub approval: ApprovalRequest,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rejected_reason: Option<String>, // "stale" | "expired" | "duplicate"
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunWorkflowRequest {
    pub request_id: RequestId,
    pub workflow_id: WorkflowId,
    #[serde(default)]
    pub dry_run: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryPartialPushRequest {
    pub request_id: RequestId,
    pub run_id: RunId,
    pub repo_ids: Vec<RepoId>,
}

// ---------------------------------------------------------------------------
// Sequenced Host Events
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum CloudEventPayload {
    HostStatus {
        status: CloudHostStatusEvent,
    },
    WorkspaceUpdated {
        workspace: WorkspaceCopy,
    },
    WorkflowUpdated {
        workflow: WorkflowRecord,
    },
    RunUpdated {
        run: RunSummary,
    },
    StepUpdated {
        run_id: RunId,
        step: StepAttemptRecord,
    },
    ApprovalCreated {
        approval: ApprovalRequest,
    },
    ApprovalUpdated {
        approval: ApprovalRequest,
    },
    ReceiptUpdated {
        receipt: RequestReceipt,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SequencedCloudEvent {
    pub host_id: HostId,
    pub seq: u64,
    pub timestamp_ms: u64,
    pub payload: CloudEventPayload,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PollEventsResult {
    pub host_id: HostId,
    pub last_seq: u64,
    #[serde(default)]
    pub events: Vec<SequencedCloudEvent>,
    pub has_more: bool,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_host(isolation: IsolationMode, opt_in: bool, ceiling: RemotePermissionMode) -> CloudHost {
        CloudHost {
            host_id: HostId::from("host-1"),
            label: "dev-a".into(),
            ssh: HostSshConfig {
                ssh_target: "dev-a.example.com".into(),
                ..Default::default()
            },
            connection_state: HostConnectionState::Connected,
            allow_single_user_auto_push: opt_in,
            max_permission_ceiling: ceiling,
            capabilities: Some(HostCapabilities {
                os: "linux".into(),
                arch: "x86_64".into(),
                host_version: "0.3.0".into(),
                protocol_version: CLOUD_PROTOCOL_VERSION,
                systemd_user_available: true,
                linger_enabled: Some(true),
                linger_detail: None,
                service_active: true,
                git_available: true,
                git_version: Some("2.45.0".into()),
                disk_free_bytes: Some(50_000_000_000),
                isolation_mode: isolation,
                isolation_detail: None,
                supported_agents: vec![RemoteAgentId::Codex, RemoteAgentId::Claude],
                guard_available: false,
                system_user: Some("dev".into()),
                service_path: Some("/usr/local/bin:/usr/bin:/bin".into()),
            }),
            last_error: None,
            last_connected_at_ms: Some(1),
            last_event_seq: 0,
            created_at_ms: 1,
            updated_at_ms: 1,
        }
    }

    #[test]
    fn single_user_host_disables_auto_push_by_default_and_honors_explicit_opt_in() {
        let default_single = sample_host(
            IsolationMode::SingleUserScrubbed,
            false,
            RemotePermissionMode::Default,
        );
        assert!(!default_single.allows_unattended_auto_push());

        let opted_in_single = sample_host(
            IsolationMode::SingleUserScrubbed,
            true,
            RemotePermissionMode::Default,
        );
        assert!(opted_in_single.allows_unattended_auto_push());

        // Read-only ceiling blocks auto-push even if opted in or sandboxed.
        let read_only = sample_host(
            IsolationMode::OsSandbox,
            true,
            RemotePermissionMode::ReadOnly,
        );
        assert!(!read_only.allows_unattended_auto_push());

        // OS sandbox allows auto-push without single-user opt-in.
        let sandbox = sample_host(
            IsolationMode::OsSandbox,
            false,
            RemotePermissionMode::Default,
        );
        assert!(sandbox.allows_unattended_auto_push());
    }

    #[test]
    fn agent_config_apply_redacts_secrets_in_debug() {
        let req = AgentConfigApplyRequest {
            host_id: HostId::from("host-1"),
            scope: AgentConfigScope::Host,
            project_id: None,
            agent: RemoteAgentId::Claude,
            expected_revision: "rev-1".into(),
            bin_path: None,
            model: None,
            effort: None,
            permission_mode: None,
            commit_gen_model: None,
            commit_gen_effort: None,
            api_key: Some("sk-secret-main-999".into()),
            remove_api_key: None,
            managed_provider: Some(ManagedProviderMutation {
                base_url: Some("https://api.example.com".into()),
                model: Some("sonnet".into()),
                route: Some("direct".into()),
                api_key: Some("sk-secret-provider-888".into()),
                remove_api_key: None,
            }),
        };
        let debug = format!("{req:?}");
        assert!(!debug.contains("sk-secret-main-999"));
        assert!(!debug.contains("sk-secret-provider-888"));
        assert!(debug.contains("<redacted>"));
    }

    #[test]
    fn enums_and_events_match_ts_types_verbatim() {
        assert_eq!(serde_json::to_value(IsolationMode::OsSandbox).unwrap(), "osSandbox");
        assert_eq!(serde_json::to_value(IsolationMode::SingleUserScrubbed).unwrap(), "singleUserScrubbed");
        assert_eq!(serde_json::to_value(PublishMode::CommitAwaitReview).unwrap(), "commitAwaitReview");
        assert_eq!(serde_json::to_value(PublishMode::AutoPushNewBranch).unwrap(), "autoPushNewBranch");
        assert_eq!(serde_json::to_value(WorkflowTemplateId::OvernightDev).unwrap(), "overnightDev");
        assert_eq!(
            serde_json::from_value::<WorkflowTemplateId>(json!("overnight_dev")).unwrap(),
            WorkflowTemplateId::OvernightDev
        );
        assert_eq!(serde_json::to_value(RunStatus::PendingVerification).unwrap(), "pendingVerification");
        assert_eq!(serde_json::to_value(WorkflowNodeKind::ChangeCheck).unwrap(), "changeCheck");
        assert_eq!(serde_json::to_value(WorkflowNodeKind::SaveSnapshot).unwrap(), "saveSnapshot");
        assert_eq!(serde_json::to_value(WorkflowEdgeCondition::OnRework).unwrap(), "onRework");
        assert_eq!(serde_json::to_value(SyncDiffKind::DeleteModifyConflict).unwrap(), "deleteModifyConflict");

        let ev = SequencedCloudEvent {
            host_id: HostId::from("h1"),
            seq: 7,
            timestamp_ms: 1234,
            payload: CloudEventPayload::ReceiptUpdated {
                receipt: RequestReceipt {
                    request_id: RequestId::from("req-1"),
                    status: RequestReceiptStatus::PendingVerification,
                    action: "push".into(),
                    updated_at_ms: 1234,
                    detail: Some("verifying remote branch".into()),
                },
            },
        };
        let encoded = serde_json::to_value(&ev).unwrap();
        assert_eq!(encoded["payload"]["kind"], "receiptUpdated");
        assert_eq!(encoded["payload"]["receipt"]["status"], "pendingVerification");
        let decoded: SequencedCloudEvent = serde_json::from_value(encoded).unwrap();
        assert_eq!(decoded, ev);
    }
}
