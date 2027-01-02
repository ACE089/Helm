//! SQLite WAL persistence store for `helm-host`.
//!
//! Stores host identity/policy, workspaces, repo mappings, workflows,
//! immutable published workflow versions, deduplicated schedule slots,
//! runs, step attempts, approvals (with dedup + staleness), monotonically
//! sequenced events, idempotent request receipts, publish receipts, and
//! host-local agent settings/secrets (never returned in API responses).

use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use helm_core::protocol::{
    ApprovalId, ApprovalRequest, ApprovalStatus, CloudEventPayload, CoreError, HostId,
    IsolationMode, PollEventsResult, RemotePermissionMode, RepoId, RequestId, RequestReceipt,
    RequestReceiptStatus, RunId, RunReport, RunStatus, RunSummary, SequencedCloudEvent, StepId,
    WorkflowDraft, WorkflowId, WorkflowNodeConfig, WorkflowRecord, WorkflowVersion,
    WorkflowVersionId, WorkspaceCopy, WorkspaceCopyId,
};

pub const STATE_DB_FILENAME: &str = "helm_host_state.db";
pub const LOCK_FILENAME: &str = "helm_host.lock";
pub const SOCKET_FILENAME: &str = "helm_host.ipc";

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn generate_id(prefix: &str) -> String {
    let mut bytes = [0u8; 16];
    let mut filled = false;
    if let Ok(mut f) = fs::File::open("/dev/urandom") {
        use std::io::Read;
        if f.read_exact(&mut bytes).is_ok() {
            filled = true;
        }
    }
    if !filled {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let pid = u128::from(std::process::id());
        let mixed = nanos ^ (pid << 64);
        bytes = mixed.to_le_bytes();
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex = format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0], bytes[1], bytes[2], bytes[3],
        bytes[4], bytes[5],
        bytes[6], bytes[7],
        bytes[8], bytes[9],
        bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]
    );
    if prefix.is_empty() {
        hex
    } else {
        format!("{prefix}-{hex}")
    }
}

pub fn ensure_private_dir(path: &Path) -> Result<(), CoreError> {
    if !path.exists() {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true).mode(0o700);
        builder
            .create(path)
            .map_err(|e| CoreError::io(format!("无法创建状态目录 {}：{e}", path.display())))?;
    }
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredHostMeta {
    pub host_id: HostId,
    pub label: String,
    pub allow_single_user_auto_push: bool,
    pub max_permission_ceiling: RemotePermissionMode,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredPublishReceipt {
    pub run_id: RunId,
    pub repo_id: RepoId,
    pub repo_dir: String,
    pub remote_name: String,
    pub expected_remote_url: String,
    pub local_branch: String,
    pub target_branch: String,
    pub required_branch_prefix: String,
    pub base_commit_oid: String,
    pub expected_tested_tree_oid: String,
    pub commit_oid: String,
    pub allowed_path_globs: Vec<String>,
    pub blocked_path_globs: Vec<String>,
    pub status: String,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredAgentPreference {
    pub scope_key: String, // e.g. "host", "project:<id>", "workflow:<id>"
    pub agent: String,
    pub bin_path: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub permission_mode: RemotePermissionMode,
    pub commit_gen_model: Option<String>,
    pub commit_gen_effort: Option<String>,
    pub guard_required: bool,
    pub revision: String,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone)]
pub struct StoredRunContext {
    pub run_id: RunId,
    pub workflow_id: WorkflowId,
    pub workflow_version_id: WorkflowVersionId,
    pub status: RunStatus,
    pub rework_counts: BTreeMap<String, u32>,
    pub active_pid: Option<u32>,
    pub report: RunReport,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueuedScheduleSlot {
    pub workflow_id: WorkflowId,
    pub version_id: WorkflowVersionId,
    pub scheduled_at_ms: u64,
}

#[derive(Clone)]
pub struct HostStore {
    conn: Arc<Mutex<Connection>>,
    state_dir: PathBuf,
    event_tx: tokio::sync::broadcast::Sender<SequencedCloudEvent>,
}

impl HostStore {
    pub fn open(state_dir: &Path) -> Result<Self, CoreError> {
        ensure_private_dir(state_dir)?;
        let db_path = state_dir.join(STATE_DB_FILENAME);
        if !db_path.exists() {
            // Pre-create with 0600 permissions before SQLite opens it.
            let _ = OpenOptions::new()
                .create(true)
                .write(true)
                .mode(0o600)
                .open(&db_path);
        }
        let conn = Connection::open(&db_path)
            .map_err(|e| CoreError::io(format!("无法打开 SQLite 数据库：{e}")))?;
        let _ = fs::set_permissions(&db_path, fs::Permissions::from_mode(0o600));

        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;
             PRAGMA busy_timeout = 5000;",
        )
        .map_err(|e| CoreError::io(format!("初始化 SQLite WAL 失败：{e}")))?;

        migrate(&conn)?;

        let (event_tx, _) = tokio::sync::broadcast::channel(512);
        let store = Self {
            conn: Arc::new(Mutex::new(conn)),
            state_dir: state_dir.to_path_buf(),
            event_tx,
        };
        store.ensure_host_meta()?;
        Ok(store)
    }

    pub fn state_dir(&self) -> &Path {
        &self.state_dir
    }

    pub fn subscribe_events(&self) -> tokio::sync::broadcast::Receiver<SequencedCloudEvent> {
        self.event_tx.subscribe()
    }

    fn ensure_host_meta(&self) -> Result<StoredHostMeta, CoreError> {
        let conn = self.conn.lock().unwrap();
        let existing: Option<String> = conn
            .query_row(
                "SELECT value_json FROM host_meta WHERE key = 'host'",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(sql_err)?;
        if let Some(json_str) = existing {
            if let Ok(meta) = serde_json::from_str::<StoredHostMeta>(&json_str) {
                return Ok(meta);
            }
        }
        let now = now_ms();
        let meta = StoredHostMeta {
            host_id: HostId::from(generate_id("host")),
            label: default_hostname(),
            // Decision #10: single-user auto-push disabled by default.
            allow_single_user_auto_push: false,
            max_permission_ceiling: RemotePermissionMode::Default,
            created_at_ms: now,
            updated_at_ms: now,
        };
        let encoded = serde_json::to_string(&meta).map_err(json_err)?;
        conn.execute(
            "INSERT OR REPLACE INTO host_meta (key, value_json, updated_at_ms) VALUES ('host', ?1, ?2)",
            params![encoded, now as i64],
        )
        .map_err(sql_err)?;
        Ok(meta)
    }

    pub fn host_meta(&self) -> Result<StoredHostMeta, CoreError> {
        self.ensure_host_meta()
    }

    pub fn update_host_policy(
        &self,
        label: Option<String>,
        allow_single_user_auto_push: Option<bool>,
        max_permission_ceiling: Option<RemotePermissionMode>,
    ) -> Result<StoredHostMeta, CoreError> {
        let mut meta = self.host_meta()?;
        if let Some(lbl) = label.filter(|s| !s.trim().is_empty()) {
            meta.label = lbl.trim().to_owned();
        }
        if let Some(allow) = allow_single_user_auto_push {
            meta.allow_single_user_auto_push = allow;
        }
        if let Some(ceil) = max_permission_ceiling {
            meta.max_permission_ceiling = ceil;
        }
        meta.updated_at_ms = now_ms();
        let encoded = serde_json::to_string(&meta).map_err(json_err)?;
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO host_meta (key, value_json, updated_at_ms) VALUES ('host', ?1, ?2)",
            params![encoded, meta.updated_at_ms as i64],
        )
        .map_err(sql_err)?;
        Ok(meta)
    }

    pub fn allows_unattended_auto_push(&self, isolation: IsolationMode) -> Result<bool, CoreError> {
        let meta = self.host_meta()?;
        if meta.max_permission_ceiling == RemotePermissionMode::ReadOnly {
            return Ok(false);
        }
        Ok(match isolation {
            IsolationMode::OsSandbox => true,
            IsolationMode::SingleUserScrubbed => meta.allow_single_user_auto_push,
        })
    }

    // -----------------------------------------------------------------------
    // Events (monotonic seq + incremental reconnect replay)
    // -----------------------------------------------------------------------

    pub fn append_event(
        &self,
        payload: CloudEventPayload,
    ) -> Result<SequencedCloudEvent, CoreError> {
        let host_id = self.host_meta()?.host_id;
        let ts = now_ms();
        let payload_json = serde_json::to_string(&payload).map_err(json_err)?;
        let seq = {
            let conn = self.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO events (host_id, timestamp_ms, payload_json) VALUES (?1, ?2, ?3)",
                params![host_id.as_str(), ts as i64, payload_json],
            )
            .map_err(sql_err)?;
            conn.last_insert_rowid() as u64
        };
        let event = SequencedCloudEvent {
            host_id,
            seq,
            timestamp_ms: ts,
            payload,
        };
        let _ = self.event_tx.send(event.clone());
        Ok(event)
    }

    pub fn latest_event_seq(&self) -> Result<u64, CoreError> {
        let conn = self.conn.lock().unwrap();
        let seq: i64 = conn
            .query_row("SELECT COALESCE(MAX(seq), 0) FROM events", [], |r| r.get(0))
            .map_err(sql_err)?;
        Ok(seq.max(0) as u64)
    }

    pub fn poll_events(&self, since_seq: u64, limit: usize) -> Result<PollEventsResult, CoreError> {
        let host_id = self.host_meta()?.host_id;
        let cap = limit.clamp(1, 500);
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT seq, host_id, timestamp_ms, payload_json
                 FROM events
                 WHERE seq > ?1
                 ORDER BY seq ASC
                 LIMIT ?2",
            )
            .map_err(sql_err)?;
        let rows = stmt
            .query_map(params![since_seq as i64, (cap + 1) as i64], |r| {
                Ok((
                    r.get::<_, i64>(0)? as u64,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)? as u64,
                    r.get::<_, String>(3)?,
                ))
            })
            .map_err(sql_err)?;

        let mut events = Vec::new();
        for row in rows {
            let (seq, hid, ts, pjson) = row.map_err(sql_err)?;
            if let Ok(payload) = serde_json::from_str::<CloudEventPayload>(&pjson) {
                events.push(SequencedCloudEvent {
                    host_id: HostId::from(hid),
                    seq,
                    timestamp_ms: ts,
                    payload,
                });
            }
        }
        let has_more = events.len() > cap;
        if has_more {
            events.truncate(cap);
        }
        let last_seq = events.last().map(|e| e.seq).unwrap_or(since_seq);
        Ok(PollEventsResult {
            host_id,
            last_seq,
            events,
            has_more,
        })
    }

    // -----------------------------------------------------------------------
    // Workspaces & Repo Mappings
    // -----------------------------------------------------------------------

    pub fn list_workspaces(&self) -> Result<Vec<WorkspaceCopy>, CoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT workspace_json FROM workspaces ORDER BY updated_at_ms DESC")
            .map_err(sql_err)?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(sql_err)?;
        let mut out = Vec::new();
        for row in rows {
            let raw = row.map_err(sql_err)?;
            let ws: WorkspaceCopy = serde_json::from_str(&raw).map_err(json_err)?;
            out.push(ws);
        }
        Ok(out)
    }

    pub fn get_workspace(
        &self,
        workspace_copy_id: &WorkspaceCopyId,
    ) -> Result<Option<WorkspaceCopy>, CoreError> {
        let conn = self.conn.lock().unwrap();
        let raw: Option<String> = conn
            .query_row(
                "SELECT workspace_json FROM workspaces WHERE workspace_copy_id = ?1",
                params![workspace_copy_id.as_str()],
                |r| r.get(0),
            )
            .optional()
            .map_err(sql_err)?;
        raw.map(|s| serde_json::from_str(&s).map_err(json_err))
            .transpose()
    }

    pub fn save_workspace(&self, ws: &WorkspaceCopy) -> Result<(), CoreError> {
        let encoded = serde_json::to_string(ws).map_err(json_err)?;
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO workspaces (workspace_copy_id, project_id, updated_at_ms, workspace_json)
             VALUES (?1, ?2, ?3, ?4)",
            params![
                ws.workspace_copy_id.as_str(),
                ws.project_id.as_str(),
                ws.updated_at_ms as i64,
                encoded
            ],
        )
        .map_err(sql_err)?;

        conn.execute(
            "DELETE FROM repo_mappings WHERE workspace_copy_id = ?1",
            params![ws.workspace_copy_id.as_str()],
        )
        .map_err(sql_err)?;
        for repo in &ws.repos {
            let rjson = serde_json::to_string(repo).map_err(json_err)?;
            conn.execute(
                "INSERT INTO repo_mappings (workspace_copy_id, repo_id, rel_path, remote_abs_path, mapping_json)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    ws.workspace_copy_id.as_str(),
                    repo.repo_id.as_str(),
                    &repo.rel_path,
                    &repo.remote_abs_path,
                    rjson
                ],
            )
            .map_err(sql_err)?;
        }
        Ok(())
    }

    pub fn delete_workspace(&self, workspace_copy_id: &WorkspaceCopyId) -> Result<bool, CoreError> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM repo_mappings WHERE workspace_copy_id = ?1",
            params![workspace_copy_id.as_str()],
        )
        .map_err(sql_err)?;
        let n = conn
            .execute(
                "DELETE FROM workspaces WHERE workspace_copy_id = ?1",
                params![workspace_copy_id.as_str()],
            )
            .map_err(sql_err)?;
        Ok(n > 0)
    }

    pub fn set_workspace_active_run(
        &self,
        workspace_copy_id: &WorkspaceCopyId,
        run_id: Option<RunId>,
    ) -> Result<(), CoreError> {
        let Some(mut ws) = self.get_workspace(workspace_copy_id)? else {
            return Ok(());
        };
        ws.active_write_run_id = run_id.clone();
        ws.input_pinned = run_id.is_some();
        ws.updated_at_ms = now_ms();
        self.save_workspace(&ws)?;
        let _ = self.append_event(CloudEventPayload::WorkspaceUpdated { workspace: ws });
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Workflows & Immutable Published Versions
    // -----------------------------------------------------------------------

    pub fn list_workflows(&self) -> Result<Vec<WorkflowRecord>, CoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT workflow_id FROM workflows ORDER BY updated_at_ms DESC")
            .map_err(sql_err)?;
        let ids: Vec<String> = stmt
            .query_map([], |r| r.get(0))
            .map_err(sql_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(sql_err)?;
        drop(stmt);
        drop(conn);

        let mut out = Vec::with_capacity(ids.len());
        for id in ids {
            if let Some(rec) = self.get_workflow(&WorkflowId::from(id))? {
                out.push(rec);
            }
        }
        Ok(out)
    }

    pub fn get_workflow(
        &self,
        workflow_id: &WorkflowId,
    ) -> Result<Option<WorkflowRecord>, CoreError> {
        let (draft_json, published_vid): (String, Option<String>) = {
            let conn = self.conn.lock().unwrap();
            let row: Option<(String, Option<String>)> = conn
                .query_row(
                    "SELECT draft_json, published_version_id FROM workflows WHERE workflow_id = ?1",
                    params![workflow_id.as_str()],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .map_err(sql_err)?;
            let Some(pair) = row else {
                return Ok(None);
            };
            pair
        };

        let mut draft: WorkflowDraft = serde_json::from_str(&draft_json).map_err(json_err)?;
        let published = match published_vid {
            Some(ref vid) => self.get_workflow_version(&WorkflowVersionId::from(vid.as_str()))?,
            None => None,
        };
        draft.published_version_id = published.as_ref().map(|v| v.version_id.clone());

        let last_run = self.latest_run_summary_for_workflow(workflow_id)?;
        Ok(Some(WorkflowRecord {
            workflow_id: workflow_id.clone(),
            draft,
            published,
            last_run,
        }))
    }

    pub fn save_workflow_draft(
        &self,
        mut draft: WorkflowDraft,
    ) -> Result<WorkflowRecord, CoreError> {
        let now = now_ms();
        let existing_published: Option<String> = {
            let conn = self.conn.lock().unwrap();
            let row: Option<(i64, Option<String>)> = conn
                .query_row(
                    "SELECT draft_revision, published_version_id FROM workflows WHERE workflow_id = ?1",
                    params![draft.workflow_id.as_str()],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .map_err(sql_err)?;
            if let Some((prev_rev, pub_vid)) = row {
                draft.draft_revision = (prev_rev as u64).max(draft.draft_revision) + 1;
                pub_vid
            } else {
                if draft.draft_revision == 0 {
                    draft.draft_revision = 1;
                }
                None
            }
        };

        draft.published_version_id = existing_published.as_deref().map(WorkflowVersionId::from);
        draft.updated_at_ms = now;
        let encoded = serde_json::to_string(&draft).map_err(json_err)?;

        {
            let conn = self.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO workflows (workflow_id, name, draft_revision, published_version_id, updated_at_ms, draft_json)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(workflow_id) DO UPDATE SET
                   name = excluded.name,
                   draft_revision = excluded.draft_revision,
                   updated_at_ms = excluded.updated_at_ms,
                   draft_json = excluded.draft_json",
                params![
                    draft.workflow_id.as_str(),
                    &draft.name,
                    draft.draft_revision as i64,
                    existing_published.as_deref(),
                    now as i64,
                    encoded
                ],
            )
            .map_err(sql_err)?;
        }

        let rec = self
            .get_workflow(&draft.workflow_id)?
            .ok_or_else(|| CoreError::io("保存工作流草稿后无法读回"))?;
        let _ = self.append_event(CloudEventPayload::WorkflowUpdated {
            workflow: rec.clone(),
        });
        Ok(rec)
    }

    pub fn publish_workflow_version(
        &self,
        workflow_id: &WorkflowId,
        expected_draft_revision: u64,
        next_fire_at_ms: Option<u64>,
        input_ready: bool,
    ) -> Result<WorkflowRecord, CoreError> {
        let Some(rec) = self.get_workflow(workflow_id)? else {
            return Err(CoreError::bad_request(format!(
                "工作流 {workflow_id} 不存在"
            )));
        };
        if expected_draft_revision > 0 && rec.draft.draft_revision != expected_draft_revision {
            return Err(CoreError::new(
                "stale_draft",
                format!(
                    "工作流草稿已更新（期望版本 {}，当前版本 {}），请刷新后再启用",
                    expected_draft_revision, rec.draft.draft_revision
                ),
            ));
        }

        let next_num: u32 = {
            let conn = self.conn.lock().unwrap();
            let max_v: i64 = conn
                .query_row(
                    "SELECT COALESCE(MAX(version_number), 0) FROM workflow_versions WHERE workflow_id = ?1",
                    params![workflow_id.as_str()],
                    |r| r.get(0),
                )
                .map_err(sql_err)?;
            (max_v as u32) + 1
        };

        let now = now_ms();
        let version_id =
            WorkflowVersionId::from(format!("wfv-{}-v{next_num}", workflow_id.as_str()));
        let mut frozen_draft = rec.draft.clone();
        frozen_draft.published_version_id = Some(version_id.clone());
        let input_snapshot_id = frozen_draft
            .nodes
            .iter()
            .find_map(|node| match &node.config {
                WorkflowNodeConfig::Workspace {
                    source_mode,
                    snapshot_id,
                    ..
                } if source_mode == "uploadedSnapshot" => snapshot_id.clone(),
                _ => None,
            });

        let version = WorkflowVersion {
            version_id: version_id.clone(),
            workflow_id: workflow_id.clone(),
            version_number: next_num,
            published_at_ms: now,
            enabled: true,
            next_fire_at_ms,
            input_ready,
            input_snapshot_id,
            draft_snapshot: frozen_draft,
        };
        let vjson = serde_json::to_string(&version).map_err(json_err)?;

        {
            let conn = self.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO workflow_versions (version_id, workflow_id, version_number, enabled, published_at_ms, next_fire_at_ms, version_json)
                 VALUES (?1, ?2, ?3, 1, ?4, ?5, ?6)",
                params![
                    version_id.as_str(),
                    workflow_id.as_str(),
                    i64::from(next_num),
                    now as i64,
                    next_fire_at_ms.map(|v| v as i64),
                    vjson
                ],
            )
            .map_err(sql_err)?;
            conn.execute(
                "UPDATE workflows SET published_version_id = ?1, updated_at_ms = ?2 WHERE workflow_id = ?3",
                params![version_id.as_str(), now as i64, workflow_id.as_str()],
            )
            .map_err(sql_err)?;
            conn.execute(
                "INSERT INTO schedules (workflow_id, version_id, enabled, last_checked_ms, next_fire_at_ms)
                 VALUES (?1, ?2, 1, ?3, ?4)
                 ON CONFLICT(workflow_id) DO UPDATE SET
                   version_id = excluded.version_id,
                   enabled = 1,
                   last_checked_ms = excluded.last_checked_ms,
                   next_fire_at_ms = excluded.next_fire_at_ms",
                params![
                    workflow_id.as_str(),
                    version_id.as_str(),
                    now as i64,
                    next_fire_at_ms.map(|v| v as i64),
                ],
            )
            .map_err(sql_err)?;
        }

        let updated = self
            .get_workflow(workflow_id)?
            .ok_or_else(|| CoreError::io("启用工作流版本后无法读回"))?;
        let _ = self.append_event(CloudEventPayload::WorkflowUpdated {
            workflow: updated.clone(),
        });
        Ok(updated)
    }

    pub fn get_workflow_version(
        &self,
        version_id: &WorkflowVersionId,
    ) -> Result<Option<WorkflowVersion>, CoreError> {
        let conn = self.conn.lock().unwrap();
        let raw: Option<String> = conn
            .query_row(
                "SELECT version_json FROM workflow_versions WHERE version_id = ?1",
                params![version_id.as_str()],
                |r| r.get(0),
            )
            .optional()
            .map_err(sql_err)?;
        raw.map(|s| serde_json::from_str(&s).map_err(json_err))
            .transpose()
    }

    pub fn set_workflow_enabled(
        &self,
        workflow_id: &WorkflowId,
        enabled: bool,
        next_fire_at_ms: Option<u64>,
    ) -> Result<WorkflowRecord, CoreError> {
        let Some(rec) = self.get_workflow(workflow_id)? else {
            return Err(CoreError::bad_request(format!(
                "工作流 {workflow_id} 不存在"
            )));
        };
        let Some(mut version) = rec.published else {
            return Err(CoreError::bad_request("工作流尚未启用发布版本，请先发布"));
        };
        version.enabled = enabled;
        version.next_fire_at_ms = if enabled { next_fire_at_ms } else { None };
        let vjson = serde_json::to_string(&version).map_err(json_err)?;
        let now = now_ms();
        {
            let mut conn = self.conn.lock().unwrap();
            let tx = conn.transaction().map_err(sql_err)?;
            tx.execute(
                "UPDATE workflow_versions SET enabled = ?1, next_fire_at_ms = ?2, version_json = ?3 WHERE version_id = ?4",
                params![
                    i64::from(enabled),
                    version.next_fire_at_ms.map(|v| v as i64),
                    vjson,
                    version.version_id.as_str()
                ],
            )
            .map_err(sql_err)?;
            tx.execute(
                "INSERT INTO schedules (workflow_id, version_id, enabled, last_checked_ms, next_fire_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(workflow_id) DO UPDATE SET
                   version_id = excluded.version_id,
                   enabled = excluded.enabled,
                   last_checked_ms = excluded.last_checked_ms,
                   next_fire_at_ms = excluded.next_fire_at_ms",
                params![
                    workflow_id.as_str(),
                    version.version_id.as_str(),
                    i64::from(enabled),
                    now as i64,
                    version.next_fire_at_ms.map(|v| v as i64),
                ],
            )
            .map_err(sql_err)?;
            if !enabled {
                tx.execute(
                    "DELETE FROM schedule_queue WHERE workflow_id = ?1",
                    params![workflow_id.as_str()],
                )
                .map_err(sql_err)?;
            }
            tx.commit().map_err(sql_err)?;
        }
        let updated = self
            .get_workflow(workflow_id)?
            .ok_or_else(|| CoreError::io("更新工作流状态后无法读回"))?;
        let _ = self.append_event(CloudEventPayload::WorkflowUpdated {
            workflow: updated.clone(),
        });
        Ok(updated)
    }

    pub fn delete_workflow(&self, workflow_id: &WorkflowId) -> Result<bool, CoreError> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM schedules WHERE workflow_id = ?1",
            params![workflow_id.as_str()],
        )
        .map_err(sql_err)?;
        conn.execute(
            "DELETE FROM schedule_slots WHERE workflow_id = ?1",
            params![workflow_id.as_str()],
        )
        .map_err(sql_err)?;
        conn.execute(
            "DELETE FROM workflow_versions WHERE workflow_id = ?1",
            params![workflow_id.as_str()],
        )
        .map_err(sql_err)?;
        let n = conn
            .execute(
                "DELETE FROM workflows WHERE workflow_id = ?1",
                params![workflow_id.as_str()],
            )
            .map_err(sql_err)?;
        Ok(n > 0)
    }

    // -----------------------------------------------------------------------
    // Schedule Slots (strict single-dispatch deduplication)
    // -----------------------------------------------------------------------

    pub fn list_enabled_schedules(
        &self,
    ) -> Result<Vec<(WorkflowId, WorkflowVersionId, u64)>, CoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT workflow_id, version_id, last_checked_ms FROM schedules WHERE enabled = 1",
            )
            .map_err(sql_err)?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    WorkflowId::from(r.get::<_, String>(0)?),
                    WorkflowVersionId::from(r.get::<_, String>(1)?),
                    r.get::<_, i64>(2)? as u64,
                ))
            })
            .map_err(sql_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(sql_err)
    }

    pub fn update_schedule_cursor(
        &self,
        workflow_id: &WorkflowId,
        last_checked_ms: u64,
        next_fire_at_ms: Option<u64>,
    ) -> Result<(), CoreError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction().map_err(sql_err)?;
        let version_id: Option<String> = tx
            .query_row(
                "SELECT version_id FROM schedules WHERE workflow_id = ?1 AND enabled = 1",
                params![workflow_id.as_str()],
                |r| r.get(0),
            )
            .optional()
            .map_err(sql_err)?;
        let Some(version_id) = version_id else {
            tx.commit().map_err(sql_err)?;
            return Ok(());
        };
        tx.execute(
            "UPDATE schedules SET last_checked_ms = ?1, next_fire_at_ms = ?2 WHERE workflow_id = ?3",
            params![
                last_checked_ms as i64,
                next_fire_at_ms.map(|v| v as i64),
                workflow_id.as_str()
            ],
        )
        .map_err(sql_err)?;
        sync_version_next_fire(&tx, &WorkflowVersionId::from(version_id), next_fire_at_ms)?;
        tx.commit().map_err(sql_err)?;
        Ok(())
    }

    /// Atomically records a scheduled slot for later dispatch and advances the
    /// cursor. The immutable version is pinned so edits cannot change a queued run.
    pub fn queue_schedule_slot(
        &self,
        workflow_id: &WorkflowId,
        version_id: &WorkflowVersionId,
        scheduled_at_ms: u64,
        last_checked_ms: u64,
        next_fire_at_ms: Option<u64>,
        replace_pending: bool,
    ) -> Result<bool, CoreError> {
        let slot_key = format!("{}:{}", workflow_id.as_str(), scheduled_at_ms);
        let marker = format!("queued:{}", scheduled_at_ms);
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction().map_err(sql_err)?;
        let current: Option<String> = tx
            .query_row(
                "SELECT version_id FROM schedules WHERE workflow_id = ?1 AND enabled = 1",
                params![workflow_id.as_str()],
                |r| r.get(0),
            )
            .optional()
            .map_err(sql_err)?;
        if current.as_deref() != Some(version_id.as_str()) {
            tx.commit().map_err(sql_err)?;
            return Ok(false);
        }
        let inserted = tx
            .execute(
                "INSERT OR IGNORE INTO schedule_slots (slot_key, workflow_id, scheduled_at_ms, run_id, created_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    slot_key,
                    workflow_id.as_str(),
                    scheduled_at_ms as i64,
                    marker,
                    now_ms() as i64
                ],
            )
            .map_err(sql_err)?;
        if inserted == 0 {
            tx.commit().map_err(sql_err)?;
            return Ok(false);
        }
        if replace_pending {
            tx.execute(
                "DELETE FROM schedule_queue WHERE workflow_id = ?1",
                params![workflow_id.as_str()],
            )
            .map_err(sql_err)?;
        }
        tx.execute(
            "INSERT INTO schedule_queue (workflow_id, scheduled_at_ms, version_id, created_at_ms)
             VALUES (?1, ?2, ?3, ?4)",
            params![
                workflow_id.as_str(),
                scheduled_at_ms as i64,
                version_id.as_str(),
                now_ms() as i64
            ],
        )
        .map_err(sql_err)?;
        tx.execute(
            "UPDATE schedules SET last_checked_ms = ?1, next_fire_at_ms = ?2
             WHERE workflow_id = ?3 AND version_id = ?4 AND enabled = 1",
            params![
                last_checked_ms as i64,
                next_fire_at_ms.map(|v| v as i64),
                workflow_id.as_str(),
                version_id.as_str()
            ],
        )
        .map_err(sql_err)?;
        sync_version_next_fire(&tx, version_id, next_fire_at_ms)?;
        tx.commit().map_err(sql_err)?;
        Ok(true)
    }

    /// Records an intentionally skipped overlap slot and advances the cursor
    /// in the same SQLite transaction.
    pub fn skip_schedule_slot(
        &self,
        workflow_id: &WorkflowId,
        version_id: &WorkflowVersionId,
        scheduled_at_ms: u64,
        last_checked_ms: u64,
        next_fire_at_ms: Option<u64>,
    ) -> Result<bool, CoreError> {
        let slot_key = format!("{}:{}", workflow_id.as_str(), scheduled_at_ms);
        let marker = format!("skipped:{}", scheduled_at_ms);
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction().map_err(sql_err)?;
        let current: Option<String> = tx
            .query_row(
                "SELECT version_id FROM schedules WHERE workflow_id = ?1 AND enabled = 1",
                params![workflow_id.as_str()],
                |r| r.get(0),
            )
            .optional()
            .map_err(sql_err)?;
        if current.as_deref() != Some(version_id.as_str()) {
            tx.commit().map_err(sql_err)?;
            return Ok(false);
        }
        let inserted = tx
            .execute(
                "INSERT OR IGNORE INTO schedule_slots (slot_key, workflow_id, scheduled_at_ms, run_id, created_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    slot_key,
                    workflow_id.as_str(),
                    scheduled_at_ms as i64,
                    marker,
                    now_ms() as i64
                ],
            )
            .map_err(sql_err)?;
        tx.execute(
            "UPDATE schedules SET last_checked_ms = ?1, next_fire_at_ms = ?2
             WHERE workflow_id = ?3 AND version_id = ?4 AND enabled = 1",
            params![
                last_checked_ms as i64,
                next_fire_at_ms.map(|v| v as i64),
                workflow_id.as_str(),
                version_id.as_str()
            ],
        )
        .map_err(sql_err)?;
        sync_version_next_fire(&tx, version_id, next_fire_at_ms)?;
        tx.commit().map_err(sql_err)?;
        Ok(inserted == 1)
    }

    pub fn update_schedule_cursor_for_version(
        &self,
        workflow_id: &WorkflowId,
        version_id: &WorkflowVersionId,
        last_checked_ms: u64,
        next_fire_at_ms: Option<u64>,
    ) -> Result<bool, CoreError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction().map_err(sql_err)?;
        let updated = tx
            .execute(
                "UPDATE schedules SET last_checked_ms = ?1, next_fire_at_ms = ?2
                 WHERE workflow_id = ?3 AND version_id = ?4 AND enabled = 1",
                params![
                    last_checked_ms as i64,
                    next_fire_at_ms.map(|v| v as i64),
                    workflow_id.as_str(),
                    version_id.as_str()
                ],
            )
            .map_err(sql_err)?;
        if updated > 0 {
            sync_version_next_fire(&tx, version_id, next_fire_at_ms)?;
        }
        tx.commit().map_err(sql_err)?;
        Ok(updated > 0)
    }

    pub fn next_queued_schedule_slot(
        &self,
        workflow_id: &WorkflowId,
    ) -> Result<Option<QueuedScheduleSlot>, CoreError> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT version_id, scheduled_at_ms FROM schedule_queue
             WHERE workflow_id = ?1 ORDER BY scheduled_at_ms LIMIT 1",
            params![workflow_id.as_str()],
            |r| {
                Ok(QueuedScheduleSlot {
                    workflow_id: workflow_id.clone(),
                    version_id: WorkflowVersionId::from(r.get::<_, String>(0)?),
                    scheduled_at_ms: r.get::<_, i64>(1)? as u64,
                })
            },
        )
        .optional()
        .map_err(sql_err)
    }

    pub fn complete_queued_schedule_slot(
        &self,
        workflow_id: &WorkflowId,
        scheduled_at_ms: u64,
        run_id: &RunId,
    ) -> Result<(), CoreError> {
        let slot_key = format!("{}:{}", workflow_id.as_str(), scheduled_at_ms);
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction().map_err(sql_err)?;
        tx.execute(
            "UPDATE schedule_slots SET run_id = ?1 WHERE slot_key = ?2",
            params![run_id.as_str(), slot_key],
        )
        .map_err(sql_err)?;
        tx.execute(
            "DELETE FROM schedule_queue WHERE workflow_id = ?1 AND scheduled_at_ms = ?2",
            params![workflow_id.as_str(), scheduled_at_ms as i64],
        )
        .map_err(sql_err)?;
        tx.commit().map_err(sql_err)
    }

    pub fn list_active_run_ids_for_workflow(
        &self,
        workflow_id: &WorkflowId,
    ) -> Result<Vec<RunId>, CoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT run_id FROM runs WHERE workflow_id = ?1
                 AND status IN ('queued', 'running', 'waitingApproval', 'pendingVerification')",
            )
            .map_err(sql_err)?;
        let rows = stmt
            .query_map(params![workflow_id.as_str()], |r| {
                Ok(RunId::from(r.get::<_, String>(0)?))
            })
            .map_err(sql_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(sql_err)
    }

    /// Atomically claims a `(workflow_id, scheduled_at_ms)` slot so identical
    /// trigger points dispatch at most once even across restarts or catch-ups.
    pub fn claim_schedule_slot(
        &self,
        workflow_id: &WorkflowId,
        scheduled_at_ms: u64,
        run_id: &RunId,
    ) -> Result<bool, CoreError> {
        let slot_key = format!("{}:{}", workflow_id.as_str(), scheduled_at_ms);
        let conn = self.conn.lock().unwrap();
        let inserted = conn
            .execute(
                "INSERT OR IGNORE INTO schedule_slots (slot_key, workflow_id, scheduled_at_ms, run_id, created_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    slot_key,
                    workflow_id.as_str(),
                    scheduled_at_ms as i64,
                    run_id.as_str(),
                    now_ms() as i64
                ],
            )
            .map_err(sql_err)?;
        Ok(inserted == 1)
    }

    // -----------------------------------------------------------------------
    // Runs, Step Attempts & Rework Counters
    // -----------------------------------------------------------------------

    pub fn save_run_report(
        &self,
        report: &RunReport,
        rework_counts: &BTreeMap<String, u32>,
        active_pid: Option<u32>,
    ) -> Result<(), CoreError> {
        let rjson = serde_json::to_string(report).map_err(json_err)?;
        let rwjson = serde_json::to_string(rework_counts).map_err(json_err)?;
        let status_str = serde_json::to_value(report.summary.status)
            .map_err(json_err)?
            .as_str()
            .unwrap_or("running")
            .to_owned();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO runs
             (run_id, workflow_id, workflow_version_id, status, started_at_ms, ended_at_ms, active_pid, rework_json, report_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                report.summary.run_id.as_str(),
                report.summary.workflow_id.as_str(),
                report.summary.workflow_version_id.as_str(),
                status_str,
                report.summary.started_at_ms as i64,
                report.summary.ended_at_ms.map(|v| v as i64),
                active_pid.map(i64::from),
                rwjson,
                rjson
            ],
        )
        .map_err(sql_err)?;

        conn.execute(
            "DELETE FROM step_attempts WHERE run_id = ?1",
            params![report.summary.run_id.as_str()],
        )
        .map_err(sql_err)?;
        for step in &report.step_attempts {
            let sjson = serde_json::to_string(step).map_err(json_err)?;
            conn.execute(
                "INSERT INTO step_attempts (step_id, run_id, node_id, attempt, status, step_json)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    step.step_id.as_str(),
                    report.summary.run_id.as_str(),
                    step.node_id.as_str(),
                    i64::from(step.attempt),
                    serde_json::to_value(step.status)
                        .ok()
                        .and_then(|v| v.as_str().map(str::to_owned))
                        .unwrap_or_else(|| "pending".to_owned()),
                    sjson
                ],
            )
            .map_err(sql_err)?;
        }
        Ok(())
    }

    pub fn get_run_context(&self, run_id: &RunId) -> Result<Option<StoredRunContext>, CoreError> {
        let conn = self.conn.lock().unwrap();
        let row: Option<(String, String, Option<i64>)> = conn
            .query_row(
                "SELECT report_json, rework_json, active_pid FROM runs WHERE run_id = ?1",
                params![run_id.as_str()],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(sql_err)?;
        let Some((rjson, rwjson, pid)) = row else {
            return Ok(None);
        };
        let report: RunReport = serde_json::from_str(&rjson).map_err(json_err)?;
        let rework_counts: BTreeMap<String, u32> =
            serde_json::from_str(&rwjson).unwrap_or_default();
        Ok(Some(StoredRunContext {
            run_id: report.summary.run_id.clone(),
            workflow_id: report.summary.workflow_id.clone(),
            workflow_version_id: report.summary.workflow_version_id.clone(),
            status: report.summary.status,
            rework_counts,
            active_pid: pid.and_then(|v| u32::try_from(v).ok()),
            report,
        }))
    }

    pub fn get_run_report(&self, run_id: &RunId) -> Result<Option<RunReport>, CoreError> {
        Ok(self.get_run_context(run_id)?.map(|ctx| ctx.report))
    }

    pub fn list_runs(
        &self,
        workflow_id: Option<&WorkflowId>,
    ) -> Result<Vec<RunSummary>, CoreError> {
        let conn = self.conn.lock().unwrap();
        let mut out = Vec::new();
        if let Some(wf_id) = workflow_id {
            let mut stmt = conn
                .prepare("SELECT report_json FROM runs WHERE workflow_id = ?1 ORDER BY started_at_ms DESC LIMIT 200")
                .map_err(sql_err)?;
            let rows = stmt
                .query_map(params![wf_id.as_str()], |r| r.get::<_, String>(0))
                .map_err(sql_err)?;
            for row in rows {
                let raw = row.map_err(sql_err)?;
                let report: RunReport = serde_json::from_str(&raw).map_err(json_err)?;
                out.push(report.summary);
            }
        } else {
            let mut stmt = conn
                .prepare("SELECT report_json FROM runs ORDER BY started_at_ms DESC LIMIT 200")
                .map_err(sql_err)?;
            let rows = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(sql_err)?;
            for row in rows {
                let raw = row.map_err(sql_err)?;
                let report: RunReport = serde_json::from_str(&raw).map_err(json_err)?;
                out.push(report.summary);
            }
        }
        Ok(out)
    }

    pub fn list_in_progress_runs(&self) -> Result<Vec<StoredRunContext>, CoreError> {
        let ids: Vec<String> = {
            let conn = self.conn.lock().unwrap();
            let mut stmt = conn
                .prepare(
                    "SELECT run_id FROM runs WHERE status IN ('queued', 'running', 'waitingApproval', 'pendingVerification')",
                )
                .map_err(sql_err)?;
            let rows = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(sql_err)?;
            rows.collect::<Result<Vec<_>, _>>().map_err(sql_err)?
        };
        let mut out = Vec::new();
        for id in ids {
            if let Some(ctx) = self.get_run_context(&RunId::from(id))? {
                out.push(ctx);
            }
        }
        Ok(out)
    }

    pub fn has_active_run_for_workflow(&self, workflow_id: &WorkflowId) -> Result<bool, CoreError> {
        let conn = self.conn.lock().unwrap();
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM runs WHERE workflow_id = ?1 AND status IN ('queued', 'running', 'waitingApproval', 'pendingVerification')",
                params![workflow_id.as_str()],
                |r| r.get(0),
            )
            .map_err(sql_err)?;
        Ok(count > 0)
    }

    fn latest_run_summary_for_workflow(
        &self,
        workflow_id: &WorkflowId,
    ) -> Result<Option<RunSummary>, CoreError> {
        let conn = self.conn.lock().unwrap();
        let raw: Option<String> = conn
            .query_row(
                "SELECT report_json FROM runs WHERE workflow_id = ?1 ORDER BY started_at_ms DESC LIMIT 1",
                params![workflow_id.as_str()],
                |r| r.get(0),
            )
            .optional()
            .map_err(sql_err)?;
        match raw {
            Some(s) => {
                let report: RunReport = serde_json::from_str(&s).map_err(json_err)?;
                Ok(Some(report.summary))
            }
            None => Ok(None),
        }
    }

    // -----------------------------------------------------------------------
    // Approvals (dedup + staleness + TTL)
    // -----------------------------------------------------------------------

    pub fn save_approval(
        &self,
        approval: &ApprovalRequest,
        dedup_key: &str,
    ) -> Result<(), CoreError> {
        let ajson = serde_json::to_string(approval).map_err(json_err)?;
        let status_str = serde_json::to_value(approval.status)
            .map_err(json_err)?
            .as_str()
            .unwrap_or("pending")
            .to_owned();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO approvals
             (approval_id, run_id, step_id, status, dedup_key, created_at_ms, expires_at_ms, approval_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                approval.approval_id.as_str(),
                approval.run_id.as_str(),
                approval.step_id.as_str(),
                status_str,
                dedup_key,
                approval.created_at_ms as i64,
                approval.expires_at_ms.map(|v| v as i64),
                ajson
            ],
        )
        .map_err(sql_err)?;
        Ok(())
    }

    pub fn get_approval(
        &self,
        approval_id: &ApprovalId,
    ) -> Result<Option<(ApprovalRequest, String)>, CoreError> {
        let conn = self.conn.lock().unwrap();
        let row: Option<(String, String)> = conn
            .query_row(
                "SELECT approval_json, dedup_key FROM approvals WHERE approval_id = ?1",
                params![approval_id.as_str()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(sql_err)?;
        match row {
            Some((raw, key)) => Ok(Some((serde_json::from_str(&raw).map_err(json_err)?, key))),
            None => Ok(None),
        }
    }

    pub fn find_pending_approval_by_dedup_key(
        &self,
        dedup_key: &str,
    ) -> Result<Option<ApprovalRequest>, CoreError> {
        let conn = self.conn.lock().unwrap();
        let raw: Option<String> = conn
            .query_row(
                "SELECT approval_json FROM approvals WHERE dedup_key = ?1 AND status = 'pending' LIMIT 1",
                params![dedup_key],
                |r| r.get(0),
            )
            .optional()
            .map_err(sql_err)?;
        raw.map(|s| serde_json::from_str(&s).map_err(json_err))
            .transpose()
    }

    pub fn list_approvals(
        &self,
        status_filter: Option<ApprovalStatus>,
    ) -> Result<Vec<ApprovalRequest>, CoreError> {
        let conn = self.conn.lock().unwrap();
        let mut out = Vec::new();
        if let Some(status) = status_filter {
            let status_str = serde_json::to_value(status)
                .map_err(json_err)?
                .as_str()
                .unwrap_or("pending")
                .to_owned();
            let mut stmt = conn
                .prepare("SELECT approval_json FROM approvals WHERE status = ?1 ORDER BY created_at_ms DESC")
                .map_err(sql_err)?;
            let rows = stmt
                .query_map(params![status_str], |r| r.get::<_, String>(0))
                .map_err(sql_err)?;
            for row in rows {
                let raw = row.map_err(sql_err)?;
                out.push(serde_json::from_str(&raw).map_err(json_err)?);
            }
        } else {
            let mut stmt = conn
                .prepare("SELECT approval_json FROM approvals ORDER BY created_at_ms DESC")
                .map_err(sql_err)?;
            let rows = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(sql_err)?;
            for row in rows {
                let raw = row.map_err(sql_err)?;
                out.push(serde_json::from_str(&raw).map_err(json_err)?);
            }
        }
        Ok(out)
    }

    pub fn invalidate_run_approvals_for_rework(
        &self,
        run_id: &RunId,
    ) -> Result<Vec<ApprovalRequest>, CoreError> {
        let pending = self.list_approvals(Some(ApprovalStatus::Pending))?;
        let mut updated = Vec::new();
        let now = now_ms();
        for mut req in pending {
            if req.run_id == *run_id {
                req.status = ApprovalStatus::Stale;
                req.workspace_drifted = true;
                req.resolved_at_ms = Some(now);
                let dedup_key = self
                    .get_approval(&req.approval_id)?
                    .map(|(_, k)| k)
                    .unwrap_or_default();
                self.save_approval(&req, &dedup_key)?;
                let _ = self.append_event(CloudEventPayload::ApprovalUpdated {
                    approval: req.clone(),
                });
                updated.push(req);
            }
        }
        Ok(updated)
    }

    // -----------------------------------------------------------------------
    // Idempotent Requests & Publish Receipts (M5)
    // -----------------------------------------------------------------------

    pub fn save_idempotent_request(
        &self,
        receipt: &RequestReceipt,
        response_payload: Option<&Value>,
        context_meta: Option<&Value>,
    ) -> Result<(), CoreError> {
        let rjson = serde_json::to_string(receipt).map_err(json_err)?;
        let resp_str = response_payload
            .map(serde_json::to_string)
            .transpose()
            .map_err(json_err)?;
        let meta_str = context_meta
            .map(serde_json::to_string)
            .transpose()
            .map_err(json_err)?;
        let status_str = serde_json::to_value(receipt.status)
            .map_err(json_err)?
            .as_str()
            .unwrap_or("pendingVerification")
            .to_owned();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO idempotent_requests
             (request_id, action, status, updated_at_ms, receipt_json, response_json, context_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                receipt.request_id.as_str(),
                &receipt.action,
                status_str,
                receipt.updated_at_ms as i64,
                rjson,
                resp_str,
                meta_str
            ],
        )
        .map_err(sql_err)?;
        Ok(())
    }

    pub fn get_idempotent_request(
        &self,
        request_id: &RequestId,
    ) -> Result<Option<(RequestReceipt, Option<Value>, Option<Value>)>, CoreError> {
        let conn = self.conn.lock().unwrap();
        let row: Option<(String, Option<String>, Option<String>)> = conn
            .query_row(
                "SELECT receipt_json, response_json, context_json FROM idempotent_requests WHERE request_id = ?1",
                params![request_id.as_str()],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(sql_err)?;
        let Some((rjson, resp_s, meta_s)) = row else {
            return Ok(None);
        };
        let receipt: RequestReceipt = serde_json::from_str(&rjson).map_err(json_err)?;
        let resp = resp_s
            .map(|s| serde_json::from_str(&s).map_err(json_err))
            .transpose()?;
        let meta = meta_s
            .map(|s| serde_json::from_str(&s).map_err(json_err))
            .transpose()?;
        Ok(Some((receipt, resp, meta)))
    }

    pub fn save_publish_receipt(&self, receipt: &StoredPublishReceipt) -> Result<(), CoreError> {
        let encoded = serde_json::to_string(receipt).map_err(json_err)?;
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO publish_receipts (run_id, repo_id, status, updated_at_ms, receipt_json)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                receipt.run_id.as_str(),
                receipt.repo_id.as_str(),
                &receipt.status,
                receipt.updated_at_ms as i64,
                encoded
            ],
        )
        .map_err(sql_err)?;
        Ok(())
    }

    pub fn get_publish_receipt(
        &self,
        run_id: &RunId,
        repo_id: &RepoId,
    ) -> Result<Option<StoredPublishReceipt>, CoreError> {
        let conn = self.conn.lock().unwrap();
        let raw: Option<String> = conn
            .query_row(
                "SELECT receipt_json FROM publish_receipts WHERE run_id = ?1 AND repo_id = ?2",
                params![run_id.as_str(), repo_id.as_str()],
                |r| r.get(0),
            )
            .optional()
            .map_err(sql_err)?;
        raw.map(|s| serde_json::from_str(&s).map_err(json_err))
            .transpose()
    }

    // -----------------------------------------------------------------------
    // Host-local Agent Preferences & Write-Only Secrets (never echoed)
    // -----------------------------------------------------------------------

    pub fn get_agent_pref(
        &self,
        scope_key: &str,
        agent: &str,
    ) -> Result<Option<StoredAgentPreference>, CoreError> {
        let conn = self.conn.lock().unwrap();
        let raw: Option<String> = conn
            .query_row(
                "SELECT pref_json FROM agent_prefs WHERE scope_key = ?1 AND agent = ?2",
                params![scope_key, agent],
                |r| r.get(0),
            )
            .optional()
            .map_err(sql_err)?;
        raw.map(|s| serde_json::from_str(&s).map_err(json_err))
            .transpose()
    }

    pub fn save_agent_pref(&self, pref: &StoredAgentPreference) -> Result<(), CoreError> {
        let encoded = serde_json::to_string(pref).map_err(json_err)?;
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO agent_prefs (scope_key, agent, updated_at_ms, pref_json)
             VALUES (?1, ?2, ?3, ?4)",
            params![
                &pref.scope_key,
                &pref.agent,
                pref.updated_at_ms as i64,
                encoded
            ],
        )
        .map_err(sql_err)?;
        Ok(())
    }

    pub fn set_agent_secret(
        &self,
        scope_key: &str,
        agent: &str,
        secret: Option<&str>,
    ) -> Result<(), CoreError> {
        let conn = self.conn.lock().unwrap();
        match secret.map(str::trim).filter(|s| !s.is_empty()) {
            Some(val) => {
                conn.execute(
                    "INSERT OR REPLACE INTO agent_secrets (scope_key, agent, secret_value, updated_at_ms)
                     VALUES (?1, ?2, ?3, ?4)",
                    params![scope_key, agent, val, now_ms() as i64],
                )
                .map_err(sql_err)?;
            }
            None => {
                conn.execute(
                    "DELETE FROM agent_secrets WHERE scope_key = ?1 AND agent = ?2",
                    params![scope_key, agent],
                )
                .map_err(sql_err)?;
            }
        }
        Ok(())
    }

    pub fn get_agent_secret(
        &self,
        scope_key: &str,
        agent: &str,
    ) -> Result<Option<String>, CoreError> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT secret_value FROM agent_secrets WHERE scope_key = ?1 AND agent = ?2",
            params![scope_key, agent],
            |r| r.get(0),
        )
        .optional()
        .map_err(sql_err)
    }

    // -----------------------------------------------------------------------
    // Helper for marking a request pendingVerification
    // -----------------------------------------------------------------------

    pub fn record_pending_verification(
        &self,
        request_id: &RequestId,
        action: &str,
        detail: impl Into<String>,
        context_meta: Option<&Value>,
    ) -> Result<RequestReceipt, CoreError> {
        let receipt = RequestReceipt {
            request_id: request_id.clone(),
            status: RequestReceiptStatus::PendingVerification,
            action: action.to_owned(),
            updated_at_ms: now_ms(),
            detail: Some(detail.into()),
        };
        self.save_idempotent_request(&receipt, None, context_meta)?;
        let _ = self.append_event(CloudEventPayload::ReceiptUpdated {
            receipt: receipt.clone(),
        });
        Ok(receipt)
    }

    pub fn record_step_attempt(
        &self,
        run_id: &RunId,
        step_id: &StepId,
        step_json: &str,
    ) -> Result<(), CoreError> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE step_attempts SET step_json = ?1 WHERE run_id = ?2 AND step_id = ?3",
            params![step_json, run_id.as_str(), step_id.as_str()],
        )
        .map_err(sql_err)?;
        Ok(())
    }
}

fn migrate(conn: &Connection) -> Result<(), CoreError> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS host_meta (
            key TEXT PRIMARY KEY,
            value_json TEXT NOT NULL,
            updated_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS workspaces (
            workspace_copy_id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            updated_at_ms INTEGER NOT NULL,
            workspace_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS repo_mappings (
            workspace_copy_id TEXT NOT NULL,
            repo_id TEXT NOT NULL,
            rel_path TEXT NOT NULL,
            remote_abs_path TEXT NOT NULL,
            mapping_json TEXT NOT NULL,
            PRIMARY KEY (workspace_copy_id, repo_id)
        );
        CREATE TABLE IF NOT EXISTS workflows (
            workflow_id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            draft_revision INTEGER NOT NULL,
            published_version_id TEXT,
            updated_at_ms INTEGER NOT NULL,
            draft_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS workflow_versions (
            version_id TEXT PRIMARY KEY,
            workflow_id TEXT NOT NULL,
            version_number INTEGER NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1,
            published_at_ms INTEGER NOT NULL,
            next_fire_at_ms INTEGER,
            version_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS schedules (
            workflow_id TEXT PRIMARY KEY,
            version_id TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1,
            last_checked_ms INTEGER NOT NULL,
            next_fire_at_ms INTEGER
        );
        CREATE TABLE IF NOT EXISTS schedule_slots (
            slot_key TEXT PRIMARY KEY,
            workflow_id TEXT NOT NULL,
            scheduled_at_ms INTEGER NOT NULL,
            run_id TEXT NOT NULL,
            created_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS schedule_queue (
            workflow_id TEXT NOT NULL,
            scheduled_at_ms INTEGER NOT NULL,
            version_id TEXT NOT NULL,
            created_at_ms INTEGER NOT NULL,
            PRIMARY KEY (workflow_id, scheduled_at_ms)
        );
        CREATE TABLE IF NOT EXISTS runs (
            run_id TEXT PRIMARY KEY,
            workflow_id TEXT NOT NULL,
            workflow_version_id TEXT NOT NULL,
            status TEXT NOT NULL,
            started_at_ms INTEGER NOT NULL,
            ended_at_ms INTEGER,
            active_pid INTEGER,
            rework_json TEXT NOT NULL,
            report_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS step_attempts (
            step_id TEXT PRIMARY KEY,
            run_id TEXT NOT NULL,
            node_id TEXT NOT NULL,
            attempt INTEGER NOT NULL,
            status TEXT NOT NULL,
            step_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_step_attempts_run ON step_attempts(run_id);
        CREATE TABLE IF NOT EXISTS approvals (
            approval_id TEXT PRIMARY KEY,
            run_id TEXT NOT NULL,
            step_id TEXT NOT NULL,
            status TEXT NOT NULL,
            dedup_key TEXT NOT NULL,
            created_at_ms INTEGER NOT NULL,
            expires_at_ms INTEGER,
            approval_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_approvals_dedup ON approvals(dedup_key, status);
        CREATE TABLE IF NOT EXISTS events (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            host_id TEXT NOT NULL,
            timestamp_ms INTEGER NOT NULL,
            payload_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS idempotent_requests (
            request_id TEXT PRIMARY KEY,
            action TEXT NOT NULL,
            status TEXT NOT NULL,
            updated_at_ms INTEGER NOT NULL,
            receipt_json TEXT NOT NULL,
            response_json TEXT,
            context_json TEXT
        );
        CREATE TABLE IF NOT EXISTS publish_receipts (
            run_id TEXT NOT NULL,
            repo_id TEXT NOT NULL,
            status TEXT NOT NULL,
            updated_at_ms INTEGER NOT NULL,
            receipt_json TEXT NOT NULL,
            PRIMARY KEY (run_id, repo_id)
        );
        CREATE TABLE IF NOT EXISTS agent_prefs (
            scope_key TEXT NOT NULL,
            agent TEXT NOT NULL,
            updated_at_ms INTEGER NOT NULL,
            pref_json TEXT NOT NULL,
            PRIMARY KEY (scope_key, agent)
        );
        CREATE TABLE IF NOT EXISTS agent_secrets (
            scope_key TEXT NOT NULL,
            agent TEXT NOT NULL,
            secret_value TEXT NOT NULL,
            updated_at_ms INTEGER NOT NULL,
            PRIMARY KEY (scope_key, agent)
        );",
    )
    .map_err(sql_err)
}

fn sync_version_next_fire(
    tx: &rusqlite::Transaction<'_>,
    version_id: &WorkflowVersionId,
    next_fire_at_ms: Option<u64>,
) -> Result<(), CoreError> {
    let raw: Option<String> = tx
        .query_row(
            "SELECT version_json FROM workflow_versions WHERE version_id = ?1",
            params![version_id.as_str()],
            |r| r.get(0),
        )
        .optional()
        .map_err(sql_err)?;
    if let Some(raw) = raw {
        let mut version: WorkflowVersion = serde_json::from_str(&raw).map_err(json_err)?;
        version.next_fire_at_ms = next_fire_at_ms;
        let encoded = serde_json::to_string(&version).map_err(json_err)?;
        tx.execute(
            "UPDATE workflow_versions SET next_fire_at_ms = ?1, version_json = ?2 WHERE version_id = ?3",
            params![
                next_fire_at_ms.map(|v| v as i64),
                encoded,
                version_id.as_str()
            ],
        )
        .map_err(sql_err)?;
    }
    Ok(())
}

fn default_hostname() -> String {
    let mut buf = [0u8; 256];
    let rc = unsafe { libc::gethostname(buf.as_mut_ptr() as *mut libc::c_char, buf.len()) };
    if rc == 0 {
        let len = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
        let name = String::from_utf8_lossy(&buf[..len]).trim().to_owned();
        if !name.is_empty() {
            return name;
        }
    }
    "helm-host".to_owned()
}

fn sql_err(e: rusqlite::Error) -> CoreError {
    CoreError::io(format!("SQLite 操作失败：{e}"))
}

fn json_err(e: serde_json::Error) -> CoreError {
    CoreError::io(format!("JSON 序列化失败：{e}"))
}

/// Acquires an exclusive non-blocking `flock` lock file so only one `helm-host`
/// daemon runs per user state directory.
pub struct InstanceLock {
    _file: fs::File,
    path: PathBuf,
}

impl InstanceLock {
    pub fn acquire(state_dir: &Path) -> Result<Self, CoreError> {
        ensure_private_dir(state_dir)?;
        let path = state_dir.join(LOCK_FILENAME);
        let mut file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .mode(0o600)
            .open(&path)
            .map_err(|e| CoreError::io(format!("无法打开实例锁文件：{e}")))?;

        use std::os::unix::io::AsRawFd;
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if rc != 0 {
            return Err(CoreError::new(
                "daemon_already_running",
                format!(
                    "状态目录 {} 已有 helm-host 常驻服务在运行",
                    state_dir.display()
                ),
            ));
        }
        use std::io::Write as _;
        let _ = file.set_len(0);
        let _ = writeln!(file, "{}", std::process::id());
        let _ = file.flush();
        Ok(Self { _file: file, path })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for InstanceLock {
    fn drop(&mut self) {
        use std::os::unix::io::AsRawFd;
        unsafe {
            let _ = libc::flock(self._file.as_raw_fd(), libc::LOCK_UN);
        }
    }
}
