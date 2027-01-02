//! Workflow DAG Execution Engine (M1, M2, M5) for `helm-host`.
//!
//! Supports all 12 `WorkflowNodeKind` variants:
//! - `trigger`, `workspace`, `agent`, `test`, `review`, `parallel`, `join`,
//!   `changeCheck`, `commit`, `push`, `saveSnapshot`, `report`.
//!
//! Key guarantees:
//! - Runs against immutable published `WorkflowVersion` (draft edits never mutate running jobs).
//! - Scrubs push credentials & Git hooks from agent and test child processes (`scrub_untrusted_child_env`).
//! - Never treats "prompt sent" as success; requires clean turn exit + subagent drain.
//! - Never uses `--dangerously-skip-permissions` or bypass mode in background runs.
//! - Decides test pass/fail strictly by process exit code (`run_trusted_script`), never by model text.
//! - Persists bounded rework counters in SQLite; invalidates prior test & approval results after rework;
//!   strictly excludes `commit` and `push` from rework loops.
//! - Executes `parallel` branches concurrently and blocks commit/push if any required branch fails.
//! - Captures start/end Git tree OIDs (`capture_repo_tree_oid`) or no-Git snapshots (`FileSnapshotLedger`).
//! - Generates commit messages via `helm-core::commit_prompt` + Codex/Claude (Antigravity strictly banned),
//!   retrying ONLY message generation on failure without altering scope.
//! - Commits all repos BEFORE pushing; enforces Decision #10 (`allowSingleUserAutoPush` defaults OFF on
//!   `singleUserScrubbed` hosts); reports `partialSuccess` when repo A pushes and repo B fails, preserving
//!   commits and allowing single-repo `retry_partial_push`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::watch;
use tokio::task::JoinSet;

use helm_core::commit_prompt::{
    build_commit_message_prompt, normalize_generated_commit_message, BuildCommitPromptInput,
    CommitContextInput, CommitFileContext,
};
use helm_core::headless_ops::{
    capture_repo_tree_oid, compute_script_trust_fingerprint, create_task_worktree,
    discover_repositories, resolve_git_bin, run_trusted_script, sha256_hex, strict_fetch,
    verify_exact_oid, HeadlessCliEnv, LoopbackGuardClient, TrustedScriptRunRequest,
};
use helm_core::protocol::{
    ApprovalCategory, ApprovalId, CloudEventPayload, CoreError, IsolationMode, NodeId, PublishMode,
    RemoteAgentId, RepoId, RepoPushStatus, RepoRunOutcome, RequestId, RequestReceipt,
    RequestReceiptStatus, RetryPartialPushRequest, RunId, RunReport, RunStatus, RunSummary,
    RunWorkflowRequest, SnapshotId, StepAttemptRecord, StepAttemptStatus, StepId, WorkflowEdge,
    WorkflowEdgeCondition, WorkflowNode, WorkflowNodeConfig, WorkflowNodeKind, WorkflowVersion,
    WorkflowVersionId, WorkspaceCopy,
};
use helm_core::publish::{
    publish_new_task_branch, scrub_untrusted_child_env, NewBranchPublishRequest, PublishPolicyCheck,
};
use helm_core::workflow::validate_workflow;

use crate::agents::resolve_agent_bin;
use crate::approvals::{
    create_or_dedup_approval, matches_exact_preauth, ApprovalWaiters, CreateApprovalInput,
};
use crate::doctor::{detect_isolation_mode, effective_service_path};
use crate::store::{generate_id, now_ms, HostStore, StoredPublishReceipt};

const DEFAULT_AGENT_TIMEOUT_SECS: u64 = 45 * 60;
const COMMIT_MSG_MAX_RETRIES: u32 = 2;

/// Pluggable runner trait so tests can exercise real subprocesses, mock Codex scripts,
/// or custom fault-injected runners without touching real model APIs.
#[derive(Clone)]
pub struct RunControls {
    cancels: Arc<Mutex<HashMap<RunId, watch::Sender<bool>>>>,
}

impl Default for RunControls {
    fn default() -> Self {
        Self {
            cancels: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

impl RunControls {
    pub fn register(&self, run_id: &RunId) -> watch::Receiver<bool> {
        let (tx, rx) = watch::channel(false);
        self.cancels.lock().unwrap().insert(run_id.clone(), tx);
        rx
    }

    pub fn cancel(&self, run_id: &RunId) -> bool {
        if let Some(tx) = self.cancels.lock().unwrap().get(run_id) {
            let _ = tx.send(true);
            return true;
        }
        false
    }

    pub fn unregister(&self, run_id: &RunId) {
        self.cancels.lock().unwrap().remove(run_id);
    }

    pub fn cancel_all(&self) {
        for tx in self.cancels.lock().unwrap().values() {
            let _ = tx.send(true);
        }
    }
}

#[derive(Debug, Clone)]
struct PreparedRepo {
    repo_id: RepoId,
    repo_name: String,
    #[allow(dead_code)]
    rel_path: String,
    #[allow(dead_code)]
    source_abs: PathBuf,
    task_abs: PathBuf,
    is_git: bool,
    base_commit_oid: Option<String>,
    task_branch: Option<String>,
    remote_name: String,
    remote_url: Option<String>,
    start_tree_oid: Option<String>,
    tested_tree_oid: Option<String>,
    commit_oid: Option<String>,
    commit_message: Option<String>,
    changed_files: Vec<String>,
}

struct ExecRuntime {
    store: HostStore,
    waiters: ApprovalWaiters,
    controls: RunControls,
    cancel_rx: watch::Receiver<bool>,
    run_id: RunId,
    version: WorkflowVersion,
    isolation_mode: IsolationMode,
    git_bin: PathBuf,
    service_path: String,
    task_root: PathBuf,
    repos: Vec<PreparedRepo>,
    rework_counts: BTreeMap<String, u32>,
    last_feedback: Option<String>,
    tested_tree_valid: bool,
    step_seq: u32,
    report: RunReport,
}

#[derive(Clone)]
struct CancellationSignal {
    run_rx: watch::Receiver<bool>,
    sibling_rx: Option<watch::Receiver<bool>>,
}

impl CancellationSignal {
    fn run(run_rx: watch::Receiver<bool>) -> Self {
        Self {
            run_rx,
            sibling_rx: None,
        }
    }

    fn with_sibling_cancel(
        run_rx: watch::Receiver<bool>,
        sibling_rx: watch::Receiver<bool>,
    ) -> Self {
        Self {
            run_rx,
            sibling_rx: Some(sibling_rx),
        }
    }

    fn is_cancelled(&self) -> bool {
        *self.run_rx.borrow() || self.sibling_rx.as_ref().is_some_and(|rx| *rx.borrow())
    }
}

async fn wait_for_cancellation(mut signal: CancellationSignal) {
    loop {
        if signal.is_cancelled() {
            return;
        }
        if let Some(ref mut sibling_rx) = signal.sibling_rx {
            tokio::select! {
                result = signal.run_rx.changed() => {
                    if result.is_err() {
                        std::future::pending::<()>().await;
                    }
                }
                result = sibling_rx.changed() => {
                    if result.is_err() {
                        std::future::pending::<()>().await;
                    }
                }
            }
        } else if signal.run_rx.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

impl ExecRuntime {
    fn is_cancelled(&self) -> bool {
        *self.cancel_rx.borrow()
    }

    fn next_step_id(&mut self, node_id: &NodeId) -> StepId {
        self.step_seq += 1;
        StepId::from(format!(
            "step-{}-{}-{}",
            self.run_id.as_str(),
            node_id.as_str(),
            self.step_seq
        ))
    }

    fn persist_and_emit_run(&self, active_pid: Option<u32>) {
        let _ = self
            .store
            .save_run_report(&self.report, &self.rework_counts, active_pid);
        let _ = self.store.append_event(CloudEventPayload::RunUpdated {
            run: self.report.summary.clone(),
        });
    }

    fn record_step(&mut self, step: StepAttemptRecord) {
        if let Some(slot) = self
            .report
            .step_attempts
            .iter_mut()
            .find(|s| s.step_id == step.step_id)
        {
            *slot = step.clone();
        } else {
            self.report.step_attempts.push(step.clone());
        }
        let _ = self
            .store
            .save_run_report(&self.report, &self.rework_counts, None);
        let _ = self.store.append_event(CloudEventPayload::StepUpdated {
            run_id: self.run_id.clone(),
            step,
        });
    }

    fn upsert_repo_outcome(&mut self, outcome: RepoRunOutcome) {
        if let Some(slot) = self
            .report
            .repos
            .iter_mut()
            .find(|r| r.repo_id == outcome.repo_id)
        {
            *slot = outcome;
        } else {
            self.report.repos.push(outcome);
        }
    }
}

/// Use the same task files when issuing and answering a request, including
/// repositories nested below a multi-repository task root.
pub(crate) fn approval_content_version(
    store: &HostStore,
    run_id: &RunId,
) -> Result<String, CoreError> {
    let root = store
        .state_dir()
        .join("tasks")
        .join(sanitize_path_segment(run_id.as_str()));
    let opts = helm_sync::manifest::ScanOptions {
        skip_nested_git_repos: false,
        ..Default::default()
    };
    let manifest = helm_sync::manifest::scan_directory(&root, &opts)?;
    Ok(format!("manifest:{}", manifest.revision))
}

#[derive(Clone)]
pub struct WorkflowExecutor {
    pub store: HostStore,
    pub waiters: ApprovalWaiters,
    pub controls: RunControls,
}

impl WorkflowExecutor {
    pub fn new(store: HostStore, waiters: ApprovalWaiters, controls: RunControls) -> Self {
        Self {
            store,
            waiters,
            controls,
        }
    }

    /// Starts a workflow run (manual, dry-run preflight, or scheduled) against an
    /// immutable published `WorkflowVersion` (or draft for dry-run / unpublished manual test).
    /// Idempotent by `request.request_id`.
    pub async fn start_run(
        &self,
        req: &RunWorkflowRequest,
        trigger_kind: &str,
        pinned_version: Option<WorkflowVersion>,
    ) -> Result<(RunSummary, RequestReceipt), CoreError> {
        if let Some((receipt, Some(cached), _)) =
            self.store.get_idempotent_request(&req.request_id)?
        {
            if let Ok(summary) = serde_json::from_value::<RunSummary>(cached) {
                return Ok((summary, receipt));
            }
        }

        let Some(rec) = self.store.get_workflow(&req.workflow_id)? else {
            return Err(CoreError::bad_request(format!(
                "未找到工作流 {}",
                req.workflow_id
            )));
        };

        let meta = self.store.host_meta()?;
        let (isolation_mode, _) = detect_isolation_mode();
        let host_snapshot = build_virtual_host_for_validation(&meta, isolation_mode);

        // Dry-run previews the current draft. Scheduled/manual execution remains pinned
        // to an explicit scheduler version or the immutable published version.
        let version = if let Some(version) = pinned_version {
            version
        } else if req.dry_run == Some(true) {
            WorkflowVersion {
                version_id: WorkflowVersionId::from(format!("draft-r{}", rec.draft.draft_revision)),
                workflow_id: rec.workflow_id.clone(),
                version_number: 0,
                published_at_ms: now_ms(),
                enabled: false,
                next_fire_at_ms: None,
                input_ready: true,
                input_snapshot_id: rec.draft.publish_scope.authorized_snapshot_id.clone(),
                draft_snapshot: rec.draft.clone(),
            }
        } else if let Some(version) = rec.published {
            version
        } else {
            return Err(CoreError::bad_request("请先启用并发布工作流版本后再运行"));
        };

        let validation = validate_workflow(&version.draft_snapshot, Some(&host_snapshot));
        let now = now_ms();
        let run_id = RunId::from(generate_id("run"));

        // Dry-run executes ONLY preflight without launching any CLI or touching workspaces (§4.3).
        if req.dry_run == Some(true) {
            let status = if validation.valid {
                RunStatus::Succeeded
            } else {
                RunStatus::Failed
            };
            let diag_summary = if validation.valid {
                "预检通过（试跑未启动 CLI 或修改工作区）".to_owned()
            } else {
                validation
                    .diagnostics
                    .iter()
                    .filter(|d| d.severity == "error")
                    .map(|d| d.message.as_str())
                    .collect::<Vec<_>>()
                    .join("；")
            };
            let summary = RunSummary {
                run_id: run_id.clone(),
                workflow_id: version.workflow_id.clone(),
                workflow_version_id: version.version_id.clone(),
                workflow_name: version.draft_snapshot.name.clone(),
                host_id: meta.host_id.clone(),
                host_label: meta.label.clone(),
                workspace_copy_id: version.draft_snapshot.workspace_copy_id.clone(),
                status,
                trigger_kind: "dryRun".to_owned(),
                started_at_ms: now,
                ended_at_ms: Some(now),
                pending_approval_count: 0,
                summary: diag_summary,
            };
            let receipt = RequestReceipt {
                request_id: req.request_id.clone(),
                status: RequestReceiptStatus::Confirmed,
                action: "run.start".to_owned(),
                updated_at_ms: now,
                detail: Some("已完成预检试跑".to_owned()),
            };
            let report = RunReport {
                summary: summary.clone(),
                duration_ms: Some(0),
                start_snapshot_id: None,
                end_snapshot_id: None,
                session_id: None,
                repos: Vec::new(),
                step_attempts: Vec::new(),
                pending_approval_ids: Vec::new(),
                unfinished_step_ids: Vec::new(),
                cleanup_blocked_reason: None,
                receipt: Some(receipt.clone()),
            };
            self.store
                .save_run_report(&report, &BTreeMap::new(), None)?;
            self.store.save_idempotent_request(
                &receipt,
                Some(&serde_json::to_value(&summary).unwrap_or_default()),
                Some(&serde_json::json!({ "kind": "run", "runId": run_id.as_str() })),
            )?;
            let _ = self.store.append_event(CloudEventPayload::RunUpdated {
                run: summary.clone(),
            });
            return Ok((summary, receipt));
        }

        if !validation.valid {
            let errs = validation
                .diagnostics
                .iter()
                .filter(|d| d.severity == "error")
                .map(|d| d.message.as_str())
                .collect::<Vec<_>>()
                .join("；");
            return Err(CoreError::bad_request(format!("工作流预检未通过：{errs}")));
        }

        let summary = RunSummary {
            run_id: run_id.clone(),
            workflow_id: version.workflow_id.clone(),
            workflow_version_id: version.version_id.clone(),
            workflow_name: version.draft_snapshot.name.clone(),
            host_id: meta.host_id.clone(),
            host_label: meta.label.clone(),
            workspace_copy_id: version.draft_snapshot.workspace_copy_id.clone(),
            status: RunStatus::Running,
            trigger_kind: trigger_kind.to_owned(),
            started_at_ms: now,
            ended_at_ms: None,
            pending_approval_count: 0,
            summary: "任务已启动".to_owned(),
        };
        let receipt = RequestReceipt {
            request_id: req.request_id.clone(),
            status: RequestReceiptStatus::Confirmed,
            action: "run.start".to_owned(),
            updated_at_ms: now,
            detail: Some(format!("已启动运行 {}", run_id.as_str())),
        };
        let report = RunReport {
            summary: summary.clone(),
            duration_ms: None,
            start_snapshot_id: version.input_snapshot_id.clone(),
            end_snapshot_id: None,
            session_id: None,
            repos: Vec::new(),
            step_attempts: Vec::new(),
            pending_approval_ids: Vec::new(),
            unfinished_step_ids: Vec::new(),
            cleanup_blocked_reason: None,
            receipt: Some(receipt.clone()),
        };

        self.store
            .save_run_report(&report, &BTreeMap::new(), None)?;
        self.store.save_idempotent_request(
            &receipt,
            Some(&serde_json::to_value(&summary).unwrap_or_default()),
            Some(&serde_json::json!({ "kind": "run", "runId": run_id.as_str() })),
        )?;
        let _ = self.store.append_event(CloudEventPayload::RunUpdated {
            run: summary.clone(),
        });

        // Pin workspace copy during active write run (§2.2).
        if let Some(ref ws_id) = version.draft_snapshot.workspace_copy_id {
            let _ = self
                .store
                .set_workspace_active_run(ws_id, Some(run_id.clone()));
        }

        let cancel_rx = self.controls.register(&run_id);
        let service_path = effective_service_path();
        let git_bin = resolve_git_bin(Some(&service_path));
        let task_root = self
            .store
            .state_dir()
            .join("tasks")
            .join(sanitize_path_segment(run_id.as_str()));

        let rt = ExecRuntime {
            store: self.store.clone(),
            waiters: self.waiters.clone(),
            controls: self.controls.clone(),
            cancel_rx,
            run_id: run_id.clone(),
            version,
            isolation_mode,
            git_bin,
            service_path,
            task_root,
            repos: Vec::new(),
            rework_counts: BTreeMap::new(),
            last_feedback: None,
            tested_tree_valid: false,
            step_seq: 0,
            report,
        };

        tokio::spawn(async move {
            execute_run_graph(rt).await;
        });

        Ok((summary, receipt))
    }

    pub fn cancel_run(
        &self,
        request_id: &RequestId,
        run_id: &RunId,
    ) -> Result<RequestReceipt, CoreError> {
        if let Some((receipt, _, _)) = self.store.get_idempotent_request(request_id)? {
            return Ok(receipt);
        }
        let now = now_ms();
        let signaled = self.controls.cancel(run_id);
        let status = if let Some(report) = self.store.get_run_report(run_id)? {
            if matches!(
                report.summary.status,
                RunStatus::Succeeded | RunStatus::Failed | RunStatus::PartialSuccess
            ) {
                RequestReceiptStatus::Failed
            } else if signaled {
                RequestReceiptStatus::Confirmed
            } else {
                RequestReceiptStatus::PendingVerification
            }
        } else {
            return Err(CoreError::bad_request(format!("未找到运行 {run_id}")));
        };
        let receipt = RequestReceipt {
            request_id: request_id.clone(),
            status,
            action: "run.cancel".to_owned(),
            updated_at_ms: now,
            detail: Some(match status {
                RequestReceiptStatus::Confirmed => "已发送取消信号".to_owned(),
                RequestReceiptStatus::PendingVerification => {
                    "取消指令待核实，请刷新任务状态".to_owned()
                }
                RequestReceiptStatus::Failed => "任务已结束，无法取消".to_owned(),
            }),
        };
        self.store.save_idempotent_request(
            &receipt,
            None,
            Some(&serde_json::json!({ "kind": "cancel", "runId": run_id.as_str() })),
        )?;
        let _ = self.store.append_event(CloudEventPayload::ReceiptUpdated {
            receipt: receipt.clone(),
        });
        Ok(receipt)
    }

    /// Retries ONLY the failed/retryable repositories from a `partialSuccess` run,
    /// leaving already-pushed repositories completely untouched (§4.3 #5).
    pub async fn retry_partial_push(
        &self,
        req: &RetryPartialPushRequest,
    ) -> Result<(RunReport, RequestReceipt), CoreError> {
        if let Some((receipt, Some(cached), _)) =
            self.store.get_idempotent_request(&req.request_id)?
        {
            if let Ok(report) = serde_json::from_value::<RunReport>(cached) {
                return Ok((report, receipt));
            }
        }

        let Some(mut ctx) = self.store.get_run_context(&req.run_id)? else {
            return Err(CoreError::bad_request(format!("未找到运行 {}", req.run_id)));
        };
        let meta = self.store.host_meta()?;
        let (isolation_mode, _) = detect_isolation_mode();
        let service_path = effective_service_path();
        let git_bin = resolve_git_bin(Some(&service_path));

        let targets: HashSet<&str> = req.repo_ids.iter().map(RepoId::as_str).collect();
        let mut any_attempted = false;

        for repo_out in &mut ctx.report.repos {
            if !targets.is_empty() && !targets.contains(repo_out.repo_id.as_str()) {
                continue;
            }
            if repo_out.push_status == RepoPushStatus::Pushed || !repo_out.retryable {
                continue;
            }
            let Some(pr) = self
                .store
                .get_publish_receipt(&req.run_id, &repo_out.repo_id)?
            else {
                repo_out.error = Some("缺少推送收据记录，无法补推".to_owned());
                continue;
            };
            any_attempted = true;
            let publish_env = HashMap::new();
            let outcome = publish_new_task_branch(&NewBranchPublishRequest {
                git_bin: &git_bin,
                repo_dir: Path::new(&pr.repo_dir),
                remote_name: &pr.remote_name,
                expected_remote_url: &pr.expected_remote_url,
                local_branch: &pr.local_branch,
                target_branch: &pr.target_branch,
                required_branch_prefix: &pr.required_branch_prefix,
                base_commit_oid: &pr.base_commit_oid,
                expected_tested_tree_oid: &pr.expected_tested_tree_oid,
                allowed_path_globs: &pr.allowed_path_globs,
                blocked_path_globs: &pr.blocked_path_globs,
                policy: PublishPolicyCheck {
                    isolation_mode,
                    allow_single_user_auto_push: meta.allow_single_user_auto_push,
                    max_permission_ceiling: meta.max_permission_ceiling,
                },
                publish_env: &publish_env,
            })
            .await;

            match outcome {
                Ok(out) => {
                    repo_out.push_status = out.status;
                    repo_out.retryable = out.retryable;
                    repo_out.error = (out.status != RepoPushStatus::Pushed).then_some(out.detail);
                    let mut updated_pr = pr.clone();
                    updated_pr.status = format!("{:?}", out.status);
                    updated_pr.updated_at_ms = now_ms();
                    let _ = self.store.save_publish_receipt(&updated_pr);
                }
                Err(err) => {
                    repo_out.push_status = RepoPushStatus::Failed;
                    repo_out.retryable = false;
                    repo_out.error = Some(err.message);
                }
            }
        }

        // Recompute overall run status from per-repo outcomes.
        let all_ok = ctx.report.repos.iter().all(|r| {
            matches!(
                r.push_status,
                RepoPushStatus::Pushed
                    | RepoPushStatus::SkippedNoChanges
                    | RepoPushStatus::NotRequested
                    | RepoPushStatus::AwaitingReview
            )
        });
        let some_pushed = ctx
            .report
            .repos
            .iter()
            .any(|r| r.push_status == RepoPushStatus::Pushed);

        ctx.report.summary.status = if all_ok {
            RunStatus::Succeeded
        } else if some_pushed {
            RunStatus::PartialSuccess
        } else {
            RunStatus::Failed
        };
        if all_ok {
            ctx.report.summary.summary = "所有仓库均已补推成功".to_owned();
            ctx.report.cleanup_blocked_reason = None;
        }

        let now = now_ms();
        let receipt = RequestReceipt {
            request_id: req.request_id.clone(),
            status: if !any_attempted || !all_ok {
                RequestReceiptStatus::Failed
            } else {
                RequestReceiptStatus::Confirmed
            },
            action: "run.retry_partial_push".to_owned(),
            updated_at_ms: now,
            detail: Some(if all_ok {
                "失败仓库已成功补推".to_owned()
            } else {
                "部分仓库补推仍未成功，原提交已保留".to_owned()
            }),
        };
        ctx.report.receipt = Some(receipt.clone());

        self.store
            .save_run_report(&ctx.report, &ctx.rework_counts, None)?;
        self.store.save_idempotent_request(
            &receipt,
            Some(&serde_json::to_value(&ctx.report).unwrap_or_default()),
            None,
        )?;
        let _ = self.store.append_event(CloudEventPayload::RunUpdated {
            run: ctx.report.summary.clone(),
        });
        let _ = self.store.append_event(CloudEventPayload::ReceiptUpdated {
            receipt: receipt.clone(),
        });
        Ok((ctx.report, receipt))
    }
}

pub fn build_virtual_host_for_validation(
    meta: &crate::store::StoredHostMeta,
    isolation_mode: IsolationMode,
) -> helm_core::protocol::CloudHost {
    use helm_core::protocol::{
        CloudHost, HostCapabilities, HostConnectionState, HostSshConfig, CLOUD_PROTOCOL_VERSION,
    };
    CloudHost {
        host_id: meta.host_id.clone(),
        label: meta.label.clone(),
        ssh: HostSshConfig::default(),
        connection_state: HostConnectionState::Connected,
        allow_single_user_auto_push: meta.allow_single_user_auto_push,
        max_permission_ceiling: meta.max_permission_ceiling,
        capabilities: Some(HostCapabilities {
            os: std::env::consts::OS.to_owned(),
            arch: std::env::consts::ARCH.to_owned(),
            host_version: env!("CARGO_PKG_VERSION").to_owned(),
            protocol_version: CLOUD_PROTOCOL_VERSION,
            systemd_user_available: false,
            linger_enabled: None,
            linger_detail: None,
            service_active: true,
            git_available: true,
            git_version: None,
            disk_free_bytes: None,
            isolation_mode,
            isolation_detail: None,
            supported_agents: vec![RemoteAgentId::Codex, RemoteAgentId::Claude],
            guard_available: false,
            system_user: None,
            service_path: None,
        }),
        last_error: None,
        last_connected_at_ms: Some(now_ms()),
        last_event_seq: 0,
        created_at_ms: meta.created_at_ms,
        updated_at_ms: meta.updated_at_ms,
    }
}

// ---------------------------------------------------------------------------
// Core DAG / Parallel / Bounded-Rework Execution Loop
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NodeOutcome {
    Success,
    Failure,
    Approved,
    ChangesRequested,
    Changes,
    NoChanges,
    Cancelled,
}

async fn execute_run_graph(mut rt: ExecRuntime) {
    let draft = rt.version.draft_snapshot.clone();
    let node_map: HashMap<String, WorkflowNode> = draft
        .nodes
        .iter()
        .map(|n| (n.id.as_str().to_owned(), n.clone()))
        .collect();
    let mut adj: HashMap<String, Vec<WorkflowEdge>> = HashMap::new();
    for e in &draft.edges {
        adj.entry(e.from.as_str().to_owned())
            .or_default()
            .push(e.clone());
    }

    let Some(trigger_node) = draft
        .nodes
        .iter()
        .find(|n| n.kind == WorkflowNodeKind::Trigger)
    else {
        finish_run(&mut rt, RunStatus::Failed, "工作流缺少触发起点节点");
        return;
    };

    let mut current_id: Option<String> = Some(trigger_node.id.as_str().to_owned());
    let mut final_status = RunStatus::Succeeded;
    let mut final_summary = "工作流执行完成".to_owned();
    let mut publish_blocked = false;
    let mut step_guard = 0u32;

    while let Some(nid) = current_id {
        step_guard += 1;
        if step_guard > 200 {
            final_status = RunStatus::Failed;
            final_summary = "工作流步数超出安全上限，已中止".to_owned();
            break;
        }
        if rt.is_cancelled() {
            final_status = RunStatus::Cancelled;
            final_summary = "任务已由用户取消".to_owned();
            break;
        }
        let Some(node) = node_map.get(&nid).cloned() else {
            final_status = RunStatus::Failed;
            final_summary = format!("未找到节点 {nid}");
            break;
        };

        // A failure route may pass through reporting or cleanup nodes before reaching a
        // publish node. Keep the failure latched for the whole remainder of the run.
        if publish_blocked && matches!(node.kind, WorkflowNodeKind::Commit | WorkflowNodeKind::Push)
        {
            final_status = RunStatus::Failed;
            final_summary = "此前步骤失败，已阻止提交和推送".to_owned();
            break;
        }

        // Special handling for `Parallel` fan-out → concurrent execution → `Join` convergence.
        if node.kind == WorkflowNodeKind::Parallel {
            let (outcome, join_node_id, err_msg) =
                execute_parallel_block(&mut rt, &node, &node_map, &adj).await;
            if outcome == NodeOutcome::Cancelled {
                final_status = RunStatus::Cancelled;
                final_summary = "并行步骤被取消".to_owned();
                break;
            }
            if let Some(join_id) = join_node_id {
                if outcome == NodeOutcome::Failure {
                    publish_blocked = true;
                    final_status = RunStatus::Failed;
                    final_summary =
                        err_msg.unwrap_or_else(|| "并行必需分支失败，已阻止提交和推送".to_owned());
                    // Route along Join's OnFailure edge (e.g. Report) if present, else stop.
                    let join_edges = adj.get(&join_id).cloned().unwrap_or_default();
                    current_id = select_next_node(&mut rt, &join_edges, NodeOutcome::Failure)
                        .filter(|next| {
                            node_map.get(next).is_some_and(|n| {
                                !matches!(n.kind, WorkflowNodeKind::Commit | WorkflowNodeKind::Push)
                            })
                        });
                    continue;
                }
                let join_edges = adj.get(&join_id).cloned().unwrap_or_default();
                current_id = select_next_node(&mut rt, &join_edges, NodeOutcome::Success);
                continue;
            } else {
                final_status = if outcome == NodeOutcome::Failure {
                    RunStatus::Failed
                } else {
                    RunStatus::Succeeded
                };
                if let Some(msg) = err_msg {
                    final_summary = msg;
                }
                break;
            }
        }

        let (outcome, detail_msg) = execute_single_node(&mut rt, &node).await;
        match outcome {
            NodeOutcome::Cancelled => {
                final_status = RunStatus::Cancelled;
                final_summary = detail_msg.unwrap_or_else(|| "任务已取消".to_owned());
                break;
            }
            NodeOutcome::Failure => {
                if let Some(msg) = detail_msg.clone() {
                    rt.last_feedback = Some(msg.clone());
                    final_summary = msg;
                }
                // Check for a bounded OnRework edge first!
                let out_edges = adj.get(&nid).cloned().unwrap_or_default();
                if let Some((rework_target, max_rework)) = find_rework_edge(&out_edges) {
                    let count_key = format!("{}->{}", nid, rework_target);
                    let used = rt.rework_counts.get(&count_key).copied().unwrap_or(0);
                    if used < max_rework {
                        rt.rework_counts.insert(count_key, used + 1);
                        // Invalidate prior test & approval conclusions after rework (§4.3).
                        rt.tested_tree_valid = false;
                        for r in &mut rt.repos {
                            r.tested_tree_oid = None;
                        }
                        let _ = rt.store.invalidate_run_approvals_for_rework(&rt.run_id);
                        let step_id = rt.next_step_id(&node.id);
                        rt.record_step(StepAttemptRecord {
                            step_id,
                            node_id: node.id.clone(),
                            node_title: format!(
                                "{}（触发返工 {}/{}）",
                                node.title,
                                used + 1,
                                max_rework
                            ),
                            node_kind: node.kind,
                            attempt: used + 1,
                            status: StepAttemptStatus::ReworkTriggered,
                            started_at_ms: Some(now_ms()),
                            ended_at_ms: Some(now_ms()),
                            exit_code: None,
                            summary: Some(format!(
                                "测试/审阅未通过，返回修改（第 {}/{} 次）",
                                used + 1,
                                max_rework
                            )),
                            log_tail: rt.last_feedback.clone(),
                            approval_id: None,
                        });
                        current_id = Some(rework_target);
                        continue;
                    }
                }
                final_status = RunStatus::Failed;
                publish_blocked = true;
                if let Some(next) = select_next_node(&mut rt, &out_edges, NodeOutcome::Failure) {
                    // Never allow failure path to enter Commit/Push.
                    if node_map.get(&next).is_some_and(|n| {
                        !matches!(n.kind, WorkflowNodeKind::Commit | WorkflowNodeKind::Push)
                    }) {
                        current_id = Some(next);
                        continue;
                    }
                }
                break;
            }
            NodeOutcome::ChangesRequested => {
                let (pass_feedback, await_approval_on_exhaust) = match &node.config {
                    WorkflowNodeConfig::Review {
                        pass_feedback_on_rework,
                        on_rework_exhausted,
                        ..
                    } => (*pass_feedback_on_rework, on_rework_exhausted == "awaitApproval"),
                    _ => (true, false),
                };
                if pass_feedback {
                    if let Some(msg) = detail_msg.clone() {
                        rt.last_feedback = Some(msg);
                    }
                } else {
                    rt.last_feedback = None;
                }
                let out_edges = adj.get(&nid).cloned().unwrap_or_default();
                if let Some((rework_target, max_rework)) = find_rework_edge(&out_edges) {
                    let count_key = format!("{}->{}", nid, rework_target);
                    let used = rt.rework_counts.get(&count_key).copied().unwrap_or(0);
                    if used < max_rework {
                        rt.rework_counts.insert(count_key, used + 1);
                        rt.tested_tree_valid = false;
                        for r in &mut rt.repos {
                            r.tested_tree_oid = None;
                        }
                        let _ = rt.store.invalidate_run_approvals_for_rework(&rt.run_id);
                        current_id = Some(rework_target);
                        continue;
                    }
                }
                if await_approval_on_exhaust {
                    let apr_step_id = rt.next_step_id(&node.id);
                    let apr_started = now_ms();
                    let (apr_outcome, apr_id, apr_msg) = suspend_for_approval(
                        &mut rt,
                        &apr_step_id,
                        &node,
                        ApprovalCategory::BusinessQuestion,
                        format!(
                            "审阅步骤「{}」返工次数已耗尽，请决定继续执行或停止：{}",
                            node.title,
                            detail_msg.as_deref().unwrap_or("审阅要求修改")
                        ),
                    )
                    .await;
                    rt.record_step(StepAttemptRecord {
                        step_id: apr_step_id,
                        node_id: node.id.clone(),
                        node_title: format!("{}（返工耗尽审批）", node.title),
                        node_kind: node.kind,
                        attempt: 1,
                        status: match apr_outcome {
                            NodeOutcome::Success => StepAttemptStatus::Succeeded,
                            NodeOutcome::Cancelled => StepAttemptStatus::Cancelled,
                            _ => StepAttemptStatus::Failed,
                        },
                        started_at_ms: Some(apr_started),
                        ended_at_ms: Some(now_ms()),
                        exit_code: None,
                        summary: Some(apr_msg.clone()),
                        log_tail: None,
                        approval_id: Some(apr_id),
                    });
                    if apr_outcome == NodeOutcome::Success {
                        current_id = select_next_node(&mut rt, &out_edges, NodeOutcome::Approved);
                        continue;
                    }
                    final_status = if apr_outcome == NodeOutcome::Cancelled {
                        RunStatus::Cancelled
                    } else {
                        RunStatus::Failed
                    };
                    final_summary = apr_msg;
                    break;
                }
                final_status = RunStatus::Failed;
                final_summary = "返工次数已用尽，已保留现场等待人工处理".to_owned();
                break;
            }
            other => {
                if final_status == RunStatus::Succeeded {
                    if let Some(msg) = detail_msg {
                        final_summary = msg;
                    }
                }
                // After Push, reflect partialSuccess / Failed from repo outcomes.
                if node.kind == WorkflowNodeKind::Push && !rt.report.repos.is_empty() {
                    let any_failed = rt.report.repos.iter().any(|r| {
                        matches!(
                            r.push_status,
                            RepoPushStatus::Failed
                                | RepoPushStatus::BranchAlreadyExists
                                | RepoPushStatus::PendingVerification
                        )
                    });
                    let any_pushed = rt
                        .report
                        .repos
                        .iter()
                        .any(|r| r.push_status == RepoPushStatus::Pushed);
                    if any_failed {
                        final_status = if any_pushed {
                            RunStatus::PartialSuccess
                        } else {
                            RunStatus::Failed
                        };
                    }
                }
                let out_edges = adj.get(&nid).cloned().unwrap_or_default();
                current_id = select_next_node(&mut rt, &out_edges, other);
            }
        }
    }

    // Preserve workspace cleanup protection whenever unbrought/unpushed/dirty changes remain (§6).
    let has_unpushed = rt.report.repos.iter().any(|r| {
        matches!(
            r.push_status,
            RepoPushStatus::AwaitingReview
                | RepoPushStatus::Failed
                | RepoPushStatus::BranchAlreadyExists
                | RepoPushStatus::PendingVerification
                | RepoPushStatus::NotRequested
        ) && r.changed_files > 0
    });
    if has_unpushed || final_status != RunStatus::Succeeded {
        rt.report.cleanup_blocked_reason =
            Some("副本包含未推送、未带回或待处理的改动，自动清理已跳过".to_owned());
    }

    finish_run(&mut rt, final_status, &final_summary);
}

mod result_workspace;

fn finish_run(rt: &mut ExecRuntime, status: RunStatus, summary: &str) {
    let end = now_ms();
    rt.report.summary.status = status;
    rt.report.summary.ended_at_ms = Some(end);
    rt.report.duration_ms = Some(end.saturating_sub(rt.report.summary.started_at_ms));
    rt.report.summary.summary = summary.to_owned();
    match result_workspace::register(rt) {
        Ok(Some(id)) => rt.report.summary.workspace_copy_id = Some(id),
        Ok(None) => {}
        Err(err) => {
            rt.report
                .summary
                .summary
                .push_str(&format!(" · 无法登记结果副本：{}", err.message));
            rt.report.cleanup_blocked_reason = Some(err.message);
        }
    }
    rt.persist_and_emit_run(None);

    if let Some(ref ws_id) = rt.version.draft_snapshot.workspace_copy_id {
        let _ = rt.store.set_workspace_active_run(ws_id, None);
    }
    rt.controls.unregister(&rt.run_id);
}

fn find_rework_edge(edges: &[WorkflowEdge]) -> Option<(String, u32)> {
    edges.iter().find_map(|e| {
        (e.condition == WorkflowEdgeCondition::OnRework)
            .then(|| (e.to.as_str().to_owned(), e.max_rework.unwrap_or(2)))
    })
}

fn select_next_node(
    _rt: &mut ExecRuntime,
    edges: &[WorkflowEdge],
    outcome: NodeOutcome,
) -> Option<String> {
    select_next_edge(edges, outcome)
}

fn select_next_edge(edges: &[WorkflowEdge], outcome: NodeOutcome) -> Option<String> {
    let preferred: &[WorkflowEdgeCondition] = match outcome {
        NodeOutcome::Success => &[
            WorkflowEdgeCondition::OnSuccess,
            WorkflowEdgeCondition::Always,
        ],
        NodeOutcome::Failure => &[
            WorkflowEdgeCondition::OnFailure,
            WorkflowEdgeCondition::Always,
        ],
        NodeOutcome::Approved => &[
            WorkflowEdgeCondition::OnApproved,
            WorkflowEdgeCondition::OnSuccess,
            WorkflowEdgeCondition::Always,
        ],
        NodeOutcome::ChangesRequested => &[
            WorkflowEdgeCondition::OnRework,
            WorkflowEdgeCondition::OnFailure,
        ],
        NodeOutcome::Changes => &[
            WorkflowEdgeCondition::OnChanges,
            WorkflowEdgeCondition::OnSuccess,
            WorkflowEdgeCondition::Always,
        ],
        NodeOutcome::NoChanges => &[
            WorkflowEdgeCondition::OnNoChanges,
            WorkflowEdgeCondition::Always,
        ],
        NodeOutcome::Cancelled => &[],
    };
    for cond in preferred {
        if let Some(e) = edges.iter().find(|e| e.condition == *cond) {
            return Some(e.to.as_str().to_owned());
        }
    }
    None
}

async fn execute_parallel_block(
    rt: &mut ExecRuntime,
    parallel_node: &WorkflowNode,
    node_map: &HashMap<String, WorkflowNode>,
    adj: &HashMap<String, Vec<WorkflowEdge>>,
) -> (NodeOutcome, Option<String>, Option<String>) {
    let step_id = rt.next_step_id(&parallel_node.id);
    let started = now_ms();
    rt.record_step(StepAttemptRecord {
        step_id: step_id.clone(),
        node_id: parallel_node.id.clone(),
        node_title: parallel_node.title.clone(),
        node_kind: WorkflowNodeKind::Parallel,
        attempt: 1,
        status: StepAttemptStatus::Running,
        started_at_ms: Some(started),
        ended_at_ms: None,
        exit_code: None,
        summary: Some("并行执行分支".to_owned()),
        log_tail: None,
        approval_id: None,
    });

    let outgoing = adj
        .get(parallel_node.id.as_str())
        .cloned()
        .unwrap_or_default();

    let join_node_id = match find_parallel_join(&outgoing, node_map, adj) {
        Ok(join_id) => join_id,
        Err(reason) => {
            rt.record_step(StepAttemptRecord {
                step_id,
                node_id: parallel_node.id.clone(),
                node_title: parallel_node.title.clone(),
                node_kind: WorkflowNodeKind::Parallel,
                attempt: 1,
                status: StepAttemptStatus::Failed,
                started_at_ms: Some(started),
                ended_at_ms: Some(now_ms()),
                exit_code: None,
                summary: Some(reason.clone()),
                log_tail: None,
                approval_id: None,
            });
            return (NodeOutcome::Failure, None, Some(reason));
        }
    };

    let sibling_failure_policy = match &parallel_node.config {
        WorkflowNodeConfig::Parallel {
            on_sibling_failure, ..
        } => on_sibling_failure.as_str(),
        _ => "letFinish",
    };
    let (sibling_cancel_tx, sibling_cancel_rx) = watch::channel(false);
    let mut set = JoinSet::new();
    for (branch_idx, edge) in outgoing.iter().enumerate() {
        let branch_root = rt.task_root.clone();
        let branch_repos = rt.repos.clone();
        let service_path = rt.service_path.clone();
        let store = rt.store.clone();
        let run_id = rt.run_id.clone();
        let node_map = node_map.clone();
        let adj = adj.clone();
        let start_id = edge.to.as_str().to_owned();
        let join_id = join_node_id.clone();
        let cancellation = CancellationSignal::with_sibling_cancel(
            rt.cancel_rx.clone(),
            sibling_cancel_rx.clone(),
        );

        set.spawn(async move {
            run_parallel_branch(
                branch_idx,
                start_id,
                join_id,
                &store,
                &node_map,
                &adj,
                &branch_root,
                &branch_repos,
                &service_path,
                &run_id,
                cancellation,
            )
            .await
        });
    }

    let mut any_failed = false;
    let mut any_cancelled = false;
    let mut first_err: Option<String> = None;

    while let Some(joined) = set.join_next().await {
        match joined {
            Ok((outcome, msg, steps)) => {
                for step in steps {
                    rt.record_step(step);
                }
                if outcome == NodeOutcome::Cancelled {
                    any_cancelled = true;
                } else if outcome == NodeOutcome::Failure {
                    any_failed = true;
                    if first_err.is_none() {
                        first_err = msg;
                    }
                    if matches!(sibling_failure_policy, "cancelOthers" | "cancelSiblings") {
                        let _ = sibling_cancel_tx.send(true);
                    }
                }
            }
            Err(err) => {
                any_failed = true;
                if first_err.is_none() {
                    first_err = Some(format!("并行分支异常退出：{err}"));
                }
                if matches!(sibling_failure_policy, "cancelOthers" | "cancelSiblings") {
                    let _ = sibling_cancel_tx.send(true);
                }
            }
        }
    }

    let final_outcome = if rt.is_cancelled() {
        NodeOutcome::Cancelled
    } else if any_failed {
        NodeOutcome::Failure
    } else if any_cancelled {
        NodeOutcome::Cancelled
    } else {
        NodeOutcome::Success
    };

    rt.record_step(StepAttemptRecord {
        step_id,
        node_id: parallel_node.id.clone(),
        node_title: parallel_node.title.clone(),
        node_kind: WorkflowNodeKind::Parallel,
        attempt: 1,
        status: if final_outcome == NodeOutcome::Success {
            StepAttemptStatus::Succeeded
        } else if final_outcome == NodeOutcome::Cancelled {
            StepAttemptStatus::Cancelled
        } else {
            StepAttemptStatus::Failed
        },
        started_at_ms: Some(started),
        ended_at_ms: Some(now_ms()),
        exit_code: None,
        summary: Some(if final_outcome == NodeOutcome::Success {
            "所有并行分支通过".to_owned()
        } else {
            first_err
                .clone()
                .unwrap_or_else(|| "存在必需并行分支失败".to_owned())
        }),
        log_tail: None,
        approval_id: None,
    });

    if let Some(jnode) = node_map.get(&join_node_id) {
        let jstep_id = rt.next_step_id(&jnode.id);
        rt.record_step(StepAttemptRecord {
            step_id: jstep_id,
            node_id: jnode.id.clone(),
            node_title: jnode.title.clone(),
            node_kind: WorkflowNodeKind::Join,
            attempt: 1,
            status: if final_outcome == NodeOutcome::Success {
                StepAttemptStatus::Succeeded
            } else {
                StepAttemptStatus::Failed
            },
            started_at_ms: Some(now_ms()),
            ended_at_ms: Some(now_ms()),
            exit_code: None,
            summary: Some(if final_outcome == NodeOutcome::Success {
                "并行汇合完成，允许继续下游步骤".to_owned()
            } else {
                "并行必需分支失败，已阻止下游提交与推送".to_owned()
            }),
            log_tail: None,
            approval_id: None,
        });
    }

    (final_outcome, Some(join_node_id), first_err)
}

fn find_parallel_join(
    outgoing: &[WorkflowEdge],
    node_map: &HashMap<String, WorkflowNode>,
    adj: &HashMap<String, Vec<WorkflowEdge>>,
) -> Result<String, String> {
    if outgoing.is_empty() {
        return Err("并行节点没有分支，已阻止将空操作记录为成功".to_owned());
    }

    let mut common_join: Option<String> = None;
    for edge in outgoing {
        let mut queue = vec![edge.to.as_str().to_owned()];
        let mut seen = HashSet::new();
        let mut joins = HashSet::new();
        while let Some(id) = queue.pop() {
            if !seen.insert(id.clone()) {
                continue;
            }
            let Some(node) = node_map.get(&id) else {
                continue;
            };
            if node.kind == WorkflowNodeKind::Join {
                joins.insert(id);
                continue;
            }
            if let Some(edges) = adj.get(&id) {
                for next in edges {
                    if next.condition != WorkflowEdgeCondition::OnRework {
                        queue.push(next.to.as_str().to_owned());
                    }
                }
            }
        }
        if joins.len() != 1 {
            return Err(if joins.is_empty() {
                "并行分支没有汇合节点，已阻止报告成功".to_owned()
            } else {
                "并行分支可能进入多个汇合节点，无法确定必需分支边界".to_owned()
            });
        }
        let branch_join = joins.into_iter().next().unwrap();
        if common_join
            .as_ref()
            .is_some_and(|existing| existing != &branch_join)
        {
            return Err("并行分支没有汇合到同一节点".to_owned());
        }
        common_join = Some(branch_join);
    }

    common_join.ok_or_else(|| "并行节点没有可执行分支".to_owned())
}

#[allow(clippy::too_many_arguments)]
async fn run_parallel_branch(
    branch_idx: usize,
    start_id: String,
    join_id: String,
    store: &HostStore,
    node_map: &HashMap<String, WorkflowNode>,
    adj: &HashMap<String, Vec<WorkflowEdge>>,
    task_root: &Path,
    repos: &[PreparedRepo],
    service_path: &str,
    run_id: &RunId,
    cancellation: CancellationSignal,
) -> (NodeOutcome, Option<String>, Vec<StepAttemptRecord>) {
    let mut results = Vec::new();
    let mut current = Some(start_id);
    let mut visited = HashSet::new();
    let mut branch_failed = false;
    let mut failure_msg = None;
    let mut branch_seq = 0u32;

    while let Some(id) = current {
        if cancellation.is_cancelled() {
            return (
                NodeOutcome::Cancelled,
                Some("并行分支已取消".to_owned()),
                results,
            );
        }
        if id == join_id {
            return (
                if branch_failed {
                    NodeOutcome::Failure
                } else {
                    NodeOutcome::Success
                },
                failure_msg,
                results,
            );
        }
        if !visited.insert(id.clone()) || visited.len() > 200 {
            return (
                NodeOutcome::Failure,
                Some("并行分支出现循环或超出步数上限".to_owned()),
                results,
            );
        }
        let Some(node) = node_map.get(&id) else {
            return (
                NodeOutcome::Failure,
                Some(format!("并行分支找不到节点 {id}")),
                results,
            );
        };
        if matches!(node.kind, WorkflowNodeKind::Commit | WorkflowNodeKind::Push) {
            return (
                NodeOutcome::Failure,
                Some("并行分支不能执行提交或推送步骤".to_owned()),
                results,
            );
        }
        if matches!(
            node.kind,
            WorkflowNodeKind::Parallel | WorkflowNodeKind::Join
        ) {
            return (
                NodeOutcome::Failure,
                Some("不支持嵌套并行或非目标汇合节点".to_owned()),
                results,
            );
        }

        branch_seq += 1;
        let step_id = StepId::from(format!(
            "step-{}-p{}-{}-{}",
            run_id.as_str(),
            branch_idx,
            node.id.as_str(),
            branch_seq
        ));
        let started = now_ms();
        let (outcome, exit_code, message, log_tail) = run_branch_step(
            store,
            node,
            task_root,
            repos,
            service_path,
            cancellation.clone(),
        )
        .await;
        results.push(StepAttemptRecord {
            step_id,
            node_id: node.id.clone(),
            node_title: node.title.clone(),
            node_kind: node.kind,
            attempt: 1,
            status: match outcome {
                NodeOutcome::Success
                | NodeOutcome::Approved
                | NodeOutcome::Changes
                | NodeOutcome::NoChanges => StepAttemptStatus::Succeeded,
                NodeOutcome::Cancelled => StepAttemptStatus::Cancelled,
                _ => StepAttemptStatus::Failed,
            },
            started_at_ms: Some(started),
            ended_at_ms: Some(now_ms()),
            exit_code,
            summary: message.clone(),
            log_tail,
            approval_id: None,
        });
        if outcome == NodeOutcome::Cancelled {
            return (NodeOutcome::Cancelled, message, results);
        }
        if outcome == NodeOutcome::Failure {
            branch_failed = true;
            if failure_msg.is_none() {
                failure_msg = message;
            }
        }
        current = adj
            .get(&id)
            .and_then(|edges| select_next_edge(edges, outcome));
        if current.is_none() {
            return (
                NodeOutcome::Failure,
                failure_msg.or_else(|| Some("并行分支未到达汇合节点".to_owned())),
                results,
            );
        }
    }

    (
        NodeOutcome::Failure,
        failure_msg.or_else(|| Some("并行分支未到达汇合节点".to_owned())),
        results,
    )
}

async fn run_branch_step(
    store: &HostStore,
    node: &WorkflowNode,
    task_root: &Path,
    repos: &[PreparedRepo],
    service_path: &str,
    cancellation: CancellationSignal,
) -> (NodeOutcome, Option<i32>, Option<String>, Option<String>) {
    let cwd = repos
        .first()
        .map(|r| r.task_abs.clone())
        .unwrap_or_else(|| task_root.to_path_buf());
    match &node.config {
        WorkflowNodeConfig::Test {
            command,
            script_digest,
            trusted,
            params,
            timeout_minutes,
            retries,
            ..
        } => {
            if !*trusted || command.trim().is_empty() {
                return (
                    NodeOutcome::Failure,
                    None,
                    Some("测试脚本未信任或命令为空".to_owned()),
                    None,
                );
            }
            let expected_fp = script_digest.clone().unwrap_or_default();
            let actual_fp = compute_script_trust_fingerprint_compat(command, &expected_fp);
            let mut env: HashMap<String, String> = std::env::vars().collect();
            env.insert("PATH".to_owned(), service_path.to_owned());
            let script_request = TrustedScriptRunRequest {
                command: command.clone(),
                exec_cwd: cwd,
                actual_fingerprint: actual_fp,
                expected_fingerprint: expected_fp,
                env,
                params: params.clone().unwrap_or_default(),
                timeout: Duration::from_secs(u64::from((*timeout_minutes).max(1)) * 60),
                scrub_push_credentials: true,
            };
            let max_attempts = (*retries).min(5).saturating_add(1);
            let mut last_failure = (
                NodeOutcome::Failure,
                None,
                Some("测试失败".to_owned()),
                None,
            );
            for _ in 0..max_attempts {
                let run_script = run_trusted_script(&script_request);
                let result = tokio::select! {
                    result = run_script => Some(result),
                    _ = wait_for_cancellation(cancellation.clone()) => None,
                };
                match result {
                    None => {
                        return (
                            NodeOutcome::Cancelled,
                            None,
                            Some("并行测试步骤已取消".to_owned()),
                            None,
                        );
                    }
                    Some(Ok(out)) if out.succeeded => {
                        return (
                            NodeOutcome::Success,
                            out.exit_code,
                            Some("测试通过".to_owned()),
                            Some(tail_str(&out.output, 2000)),
                        );
                    }
                    Some(Ok(out)) => {
                        last_failure = (
                            NodeOutcome::Failure,
                            out.exit_code,
                            Some(format!("测试失败（exit={:?}）", out.exit_code)),
                            Some(tail_str(&out.output, 2000)),
                        );
                    }
                    Some(Err(err)) => {
                        return (NodeOutcome::Failure, None, Some(err.message), None);
                    }
                }
            }
            last_failure
        }
        WorkflowNodeConfig::Agent {
            agent,
            prompt,
            model,
            effort,
            timeout_minutes,
            ..
        } => {
            match run_agent_step_process(
                store,
                agent,
                prompt,
                model.as_deref(),
                effort.as_deref(),
                &cwd,
                service_path,
                Duration::from_secs(u64::from((*timeout_minutes).max(1)) * 60),
                None,
                Some(cancellation),
            )
            .await
            {
                Ok(out) => (
                    NodeOutcome::Success,
                    Some(0),
                    Some(format!("{agent} 执行完成")),
                    Some(tail_str(&out, 2000)),
                ),
                Err(err) if err.code == "cancelled" => {
                    (NodeOutcome::Cancelled, None, Some(err.message), None)
                }
                Err(err) => (NodeOutcome::Failure, None, Some(err.message), None),
            }
        }
        _ => (
            NodeOutcome::Failure,
            None,
            Some(format!("并行分支不支持 {:?} 步骤", node.kind)),
            None,
        ),
    }
}

async fn execute_single_node(
    rt: &mut ExecRuntime,
    node: &WorkflowNode,
) -> (NodeOutcome, Option<String>) {
    let step_id = rt.next_step_id(&node.id);
    let started = now_ms();
    let attempt = rt
        .report
        .step_attempts
        .iter()
        .filter(|s| s.node_id == node.id)
        .count() as u32
        + 1;

    rt.record_step(StepAttemptRecord {
        step_id: step_id.clone(),
        node_id: node.id.clone(),
        node_title: node.title.clone(),
        node_kind: node.kind,
        attempt,
        status: StepAttemptStatus::Running,
        started_at_ms: Some(started),
        ended_at_ms: None,
        exit_code: None,
        summary: None,
        log_tail: None,
        approval_id: None,
    });

    let (outcome, exit_code, summary, log_tail, approval_id) = match &node.config {
        WorkflowNodeConfig::Trigger { .. } => (
            NodeOutcome::Success,
            Some(0),
            Some("触发条件满足".to_owned()),
            None,
            None,
        ),

        WorkflowNodeConfig::Workspace {
            source_mode,
            base_branch,
            pinned_commit,
            snapshot_id,
            branch_prefix,
            repo_ids,
            create_isolated_worktree,
        } => match prepare_workspace_step(
            rt,
            source_mode,
            base_branch.as_deref(),
            pinned_commit.as_deref(),
            snapshot_id.as_ref(),
            branch_prefix,
            repo_ids,
            *create_isolated_worktree,
        )
        .await
        {
            Ok(msg) => (NodeOutcome::Success, Some(0), Some(msg), None, None),
            Err(err) => (NodeOutcome::Failure, None, Some(err.message), None, None),
        },

        WorkflowNodeConfig::Agent {
            agent,
            prompt,
            model,
            effort,
            timeout_minutes,
            ..
        } => {
            if agent.eq_ignore_ascii_case("antigravity") {
                (
                    NodeOutcome::Failure,
                    None,
                    Some("安全策略禁止在后台工作流中使用 Antigravity".to_owned()),
                    None,
                    None,
                )
            } else {
                let mut full_prompt = prompt.clone();
                if let Some(ref fb) = rt.last_feedback {
                    full_prompt.push_str("\n\n[Previous test/review feedback]\n");
                    full_prompt.push_str(fb);
                }
                let exec_dir = if rt.repos.len() == 1 {
                    rt.repos[0].task_abs.clone()
                } else {
                    rt.task_root.clone()
                };
                let timeout = Duration::from_secs(
                    u64::from((*timeout_minutes).max(1))
                        .saturating_mul(60)
                        .min(DEFAULT_AGENT_TIMEOUT_SECS),
                );
                match run_agent_step_process(
                    &rt.store,
                    agent,
                    &full_prompt,
                    model.as_deref(),
                    effort.as_deref(),
                    &exec_dir,
                    &rt.service_path,
                    timeout,
                    Some(&rt.task_root),
                    Some(CancellationSignal::run(rt.cancel_rx.clone())),
                )
                .await
                {
                    Ok(output) => {
                        // Agent mutated workspace -> any previous tested tree is invalidated.
                        rt.tested_tree_valid = false;
                        for r in &mut rt.repos {
                            r.tested_tree_oid = None;
                        }
                        // Check if agent emitted a structured permission / question / auth-expired marker
                        // (e.g. `HELM_NEEDS_APPROVAL:<category>:<raw_request>`).
                        if let Some((cat, raw_req)) = parse_approval_marker(&output) {
                            let preauth: Vec<String> = Vec::new();
                            if !matches_exact_preauth(&preauth, &raw_req) {
                                let (apr_outcome, apr_id, apr_msg) =
                                    suspend_for_approval(rt, &step_id, node, cat, raw_req).await;
                                (
                                    apr_outcome,
                                    Some(0),
                                    Some(apr_msg),
                                    Some(tail_str(&output, 2000)),
                                    Some(apr_id),
                                )
                            } else {
                                (
                                    NodeOutcome::Success,
                                    Some(0),
                                    Some(format!("{agent} 本轮执行完成")),
                                    Some(tail_str(&output, 2000)),
                                    None,
                                )
                            }
                        } else {
                            (
                                NodeOutcome::Success,
                                Some(0),
                                Some(format!("{agent} 本轮执行完成")),
                                Some(tail_str(&output, 2000)),
                                None,
                            )
                        }
                    }
                    Err(err) => {
                        // Credential expiry suspends into CredentialExpired approval (never silently switches account).
                        if err.code == "credential_expired" {
                            let (apr_outcome, apr_id, apr_msg) = suspend_for_approval(
                                rt,
                                &step_id,
                                node,
                                ApprovalCategory::CredentialExpired,
                                err.message.clone(),
                            )
                            .await;
                            (apr_outcome, None, Some(apr_msg), None, Some(apr_id))
                        } else if err.code == "cancelled" {
                            (NodeOutcome::Cancelled, None, Some(err.message), None, None)
                        } else {
                            (NodeOutcome::Failure, None, Some(err.message), None, None)
                        }
                    }
                }
            }
        }

        WorkflowNodeConfig::Test {
            command,
            script_digest,
            trusted,
            params,
            timeout_minutes,
            retries,
            ..
        } => {
            if !*trusted || command.trim().is_empty() {
                (
                    NodeOutcome::Failure,
                    None,
                    Some("测试脚本未信任或命令为空，已阻止执行".to_owned()),
                    None,
                    None,
                )
            } else {
                let expected_fp = script_digest.clone().unwrap_or_default();
                let actual_fp = compute_script_trust_fingerprint_compat(command, &expected_fp);
                let exec_cwd = if rt.repos.len() == 1 {
                    rt.repos[0].task_abs.clone()
                } else {
                    rt.task_root.clone()
                };
                let mut env: HashMap<String, String> = std::env::vars().collect();
                env.insert("PATH".to_owned(), rt.service_path.clone());
                let timeout = Duration::from_secs(u64::from((*timeout_minutes).max(1)) * 60);
                let script_request = TrustedScriptRunRequest {
                    command: command.clone(),
                    exec_cwd,
                    actual_fingerprint: actual_fp,
                    expected_fingerprint: expected_fp,
                    env,
                    params: params.clone().unwrap_or_default(),
                    timeout,
                    scrub_push_credentials: true,
                };
                let max_attempts = (*retries).min(5).saturating_add(1);
                let mut final_res = (
                    NodeOutcome::Failure,
                    None,
                    Some("测试脚本失败".to_owned()),
                    None,
                    None,
                );
                for _ in 0..max_attempts {
                    let run_script = run_trusted_script(&script_request);
                    let result = tokio::select! {
                        result = run_script => Some(result),
                        _ = wait_for_cancellation(CancellationSignal::run(rt.cancel_rx.clone())) => None,
                    };
                    match result {
                        None => {
                            final_res = (
                                NodeOutcome::Cancelled,
                                None,
                                Some("测试步骤已取消".to_owned()),
                                None,
                                None,
                            );
                            break;
                        }
                        Some(Ok(out)) if out.succeeded => {
                            // Freeze tested candidate tree OIDs immediately upon test pass (§4.3 #4)!
                            for repo in &mut rt.repos {
                                if repo.is_git {
                                    if let Ok(oid) =
                                        capture_repo_tree_oid(&rt.git_bin, &repo.task_abs).await
                                    {
                                        repo.tested_tree_oid = Some(oid);
                                    }
                                }
                            }
                            rt.tested_tree_valid = true;
                            final_res = (
                                NodeOutcome::Success,
                                out.exit_code,
                                Some("已信任测试脚本通过（exit=0），已冻结候选树版本".to_owned()),
                                Some(tail_str(&out.output, 2000)),
                                None,
                            );
                            break;
                        }
                        Some(Ok(out)) => {
                            rt.tested_tree_valid = false;
                            for r in &mut rt.repos {
                                r.tested_tree_oid = None;
                            }
                            let msg = if out.timed_out {
                                "测试脚本执行超时".to_owned()
                            } else {
                                format!("测试脚本失败（退出码 {:?}）", out.exit_code)
                            };
                            final_res = (
                                NodeOutcome::Failure,
                                out.exit_code,
                                Some(msg),
                                Some(tail_str(&out.output, 2000)),
                                None,
                            );
                        }
                        Some(Err(err)) => {
                            rt.tested_tree_valid = false;
                            final_res = (NodeOutcome::Failure, None, Some(err.message), None, None);
                            break;
                        }
                    }
                }
                final_res
            }
        }

        WorkflowNodeConfig::Review {
            reviewer,
            agent,
            instructions,
            ..
        } => {
            if reviewer == "human" {
                let (apr_outcome, apr_id, apr_msg) = suspend_for_approval(
                    rt,
                    &step_id,
                    node,
                    ApprovalCategory::BusinessQuestion,
                    if instructions.trim().is_empty() {
                        "请审阅当前工作区改动并确认是否通过".to_owned()
                    } else {
                        instructions.clone()
                    },
                )
                .await;
                let mapped = match apr_outcome {
                    NodeOutcome::Success => NodeOutcome::Approved,
                    NodeOutcome::Failure => NodeOutcome::ChangesRequested,
                    other => other,
                };
                (mapped, None, Some(apr_msg), None, Some(apr_id))
            } else {
                let chosen = agent.as_deref().unwrap_or("codex");
                if chosen.eq_ignore_ascii_case("antigravity") {
                    (
                        NodeOutcome::Failure,
                        None,
                        Some("后台审阅禁止使用 Antigravity".to_owned()),
                        None,
                        None,
                    )
                } else {
                    let cwd = rt
                        .repos
                        .first()
                        .map(|r| r.task_abs.clone())
                        .unwrap_or_else(|| rt.task_root.clone());
                    match run_agent_step_process(
                        &rt.store,
                        chosen,
                        instructions,
                        None,
                        None,
                        &cwd,
                        &rt.service_path,
                        Duration::from_secs(15 * 60),
                        Some(&rt.task_root),
                        Some(CancellationSignal::run(rt.cancel_rx.clone())),
                    )
                    .await
                    {
                        Ok(out) => {
                            if out.to_ascii_uppercase().contains("CHANGES_REQUESTED") {
                                (
                                    NodeOutcome::ChangesRequested,
                                    Some(0),
                                    Some("审阅要求修改".to_owned()),
                                    Some(tail_str(&out, 2000)),
                                    None,
                                )
                            } else {
                                (
                                    NodeOutcome::Approved,
                                    Some(0),
                                    Some("审阅通过".to_owned()),
                                    Some(tail_str(&out, 2000)),
                                    None,
                                )
                            }
                        }
                        Err(err) if err.code == "cancelled" => {
                            (NodeOutcome::Cancelled, None, Some(err.message), None, None)
                        }
                        Err(err) => (NodeOutcome::Failure, None, Some(err.message), None, None),
                    }
                }
            }
        }

        WorkflowNodeConfig::ChangeCheck {
            skip_publish_on_no_changes,
            scan_secrets,
            allowed_path_globs,
            blocked_path_globs,
        } => match run_change_check_step(
            rt,
            *skip_publish_on_no_changes,
            *scan_secrets,
            allowed_path_globs,
            blocked_path_globs,
        )
        .await
        {
            Ok((has_changes, msg)) => (
                if has_changes {
                    NodeOutcome::Changes
                } else {
                    NodeOutcome::NoChanges
                },
                Some(0),
                Some(msg),
                None,
                None,
            ),
            Err(err) => (NodeOutcome::Failure, None, Some(err.message), None, None),
        },

        WorkflowNodeConfig::Commit {
            generate_message,
            commit_agent,
            commit_language,
            commit_custom_language,
            commit_instructions,
            freeze_tested_tree,
            ..
        } => match run_commit_step(
            rt,
            *generate_message,
            commit_agent,
            commit_language,
            commit_custom_language.as_deref(),
            commit_instructions.as_deref(),
            *freeze_tested_tree,
        )
        .await
        {
            Ok(msg) => (NodeOutcome::Success, Some(0), Some(msg), None, None),
            Err(err) if err.code == "cancelled" => {
                (NodeOutcome::Cancelled, None, Some(err.message), None, None)
            }
            Err(err) => (NodeOutcome::Failure, None, Some(err.message), None, None),
        },

        WorkflowNodeConfig::Push {
            publish_mode,
            branch_prefix,
            trusted_remote_urls,
            require_tested_tree_match,
            ..
        } => match run_push_step(
            rt,
            *publish_mode,
            branch_prefix,
            trusted_remote_urls,
            *require_tested_tree_match,
        )
        .await
        {
            Ok(msg) => (NodeOutcome::Success, Some(0), Some(msg), None, None),
            Err(err) => (NodeOutcome::Failure, None, Some(err.message), None, None),
        },

        WorkflowNodeConfig::SaveSnapshot { label_template, .. } => {
            match run_save_snapshot_step(rt, label_template) {
                Ok(msg) => (NodeOutcome::Success, Some(0), Some(msg), None, None),
                Err(err) => (NodeOutcome::Failure, None, Some(err.message), None, None),
            }
        }

        WorkflowNodeConfig::Report { .. } => {
            // Capture final end snapshot for Git repos if not yet set.
            if rt.report.end_snapshot_id.is_none() && !rt.repos.is_empty() {
                if let Some(first) = rt.repos.first() {
                    if first.is_git {
                        if let Ok(oid) = capture_repo_tree_oid(&rt.git_bin, &first.task_abs).await {
                            rt.report.end_snapshot_id =
                                Some(SnapshotId::from(format!("tree-{oid}")));
                        }
                    }
                }
            }
            (
                NodeOutcome::Success,
                Some(0),
                Some("已生成运行报告".to_owned()),
                None,
                None,
            )
        }

        WorkflowNodeConfig::Parallel { .. } | WorkflowNodeConfig::Join { .. } => (
            NodeOutcome::Success,
            Some(0),
            Some("控制节点完成".to_owned()),
            None,
            None,
        ),
    };

    let step_status = match outcome {
        NodeOutcome::Success
        | NodeOutcome::Approved
        | NodeOutcome::Changes
        | NodeOutcome::NoChanges => StepAttemptStatus::Succeeded,
        NodeOutcome::Cancelled => StepAttemptStatus::Cancelled,
        NodeOutcome::Failure | NodeOutcome::ChangesRequested => StepAttemptStatus::Failed,
    };

    rt.record_step(StepAttemptRecord {
        step_id,
        node_id: node.id.clone(),
        node_title: node.title.clone(),
        node_kind: node.kind,
        attempt,
        status: step_status,
        started_at_ms: Some(started),
        ended_at_ms: Some(now_ms()),
        exit_code,
        summary: summary.clone(),
        log_tail,
        approval_id,
    });

    (outcome, summary)
}

// ---------------------------------------------------------------------------
// Step Implementations
// ---------------------------------------------------------------------------

async fn prepare_workspace_step(
    rt: &mut ExecRuntime,
    source_mode: &str,
    base_branch: Option<&str>,
    pinned_commit: Option<&str>,
    snapshot_id: Option<&SnapshotId>,
    branch_prefix: &str,
    selected_repo_ids: &[RepoId],
    create_isolated_worktree: bool,
) -> Result<String, CoreError> {
    let draft = rt.version.draft_snapshot.clone();
    let ws: Option<WorkspaceCopy> = match &draft.workspace_copy_id {
        Some(ws_id) => rt.store.get_workspace(ws_id)?,
        None => None,
    };

    // `remoteDir` means the directory as it exists when this run starts. Capture its
    // current files into a fresh isolated task copy; `origin_snapshot_id` describes an
    // older handoff and must not replace the current server contents. File snapshots
    // intentionally omit Git history, so this source mode cannot commit or push.
    if source_mode == "remoteDir" {
        if draft
            .nodes
            .iter()
            .any(|node| matches!(node.kind, WorkflowNodeKind::Commit | WorkflowNodeKind::Push))
        {
            return Err(CoreError::bad_request(
                "远端目录起点会按当前文件内容创建隔离快照；此运行不支持提交或推送，请改用 Git 分支/提交起点",
            ));
        }
        let Some(ref ws) = ws else {
            return Err(CoreError::bad_request("远端目录起点未绑定工作副本"));
        };
        let source_root = Path::new(&ws.remote_task_path);
        if !source_root.is_dir() {
            return Err(CoreError::bad_request("远端目录起点不存在或不是目录"));
        }
        let ledger =
            helm_sync::snapshot::FileSnapshotLedger::open(rt.store.state_dir().join("snapshots"))?;
        let captured = ledger.capture_snapshot(
            source_root,
            &format!("remote-start-{}", rt.run_id.as_str()),
            &helm_sync::manifest::ScanOptions::default(),
        )?;
        ledger.materialize_snapshot(&captured.snapshot_id, &rt.task_root)?;
        rt.report.start_snapshot_id = Some(captured.snapshot_id);
        rt.repos = vec![PreparedRepo {
            repo_id: RepoId::from("folder"),
            repo_name: ws.project_name.clone(),
            rel_path: ".".to_owned(),
            source_abs: source_root.to_path_buf(),
            task_abs: rt.task_root.clone(),
            is_git: false,
            base_commit_oid: None,
            task_branch: None,
            remote_name: String::new(),
            remote_url: None,
            start_tree_oid: None,
            tested_tree_oid: None,
            commit_oid: None,
            commit_message: None,
            changed_files: Vec::new(),
        }];
        return Ok(format!(
            "已从远端目录当前内容创建独立任务快照 {}",
            rt.task_root.display()
        ));
    }

    // No-Git / plain-folder snapshot mode (M4): NEVER runs git or creates `.git`.
    if draft.no_git_mode || source_mode == "uploadedSnapshot" {
        let ledger =
            helm_sync::snapshot::FileSnapshotLedger::open(rt.store.state_dir().join("snapshots"))?;
        fs::create_dir_all(&rt.task_root)
            .map_err(|e| CoreError::io(format!("无法创建任务目录：{e}")))?;

        let snap_id = snapshot_id
            .cloned()
            .or_else(|| ws.as_ref().and_then(|w| w.origin_snapshot_id.clone()));

        if let Some(sid) = snap_id {
            ledger.materialize_snapshot(&sid, &rt.task_root)?;
            rt.report.start_snapshot_id = Some(sid);
        } else if let Some(ref w) = ws {
            let src = Path::new(&w.remote_task_path);
            if src.is_dir() {
                let captured = ledger.capture_snapshot(
                    src,
                    &format!("start-{}", rt.run_id.as_str()),
                    &helm_sync::manifest::ScanOptions::default(),
                )?;
                ledger.materialize_snapshot(&captured.snapshot_id, &rt.task_root)?;
                rt.report.start_snapshot_id = Some(captured.snapshot_id);
            } else {
                return Err(CoreError::bad_request(
                    "缺少输入快照且远端目录不存在，已暂停运行",
                ));
            }
        } else {
            return Err(CoreError::bad_request("缺少已确认的输入快照，已暂停运行"));
        }

        rt.repos = vec![PreparedRepo {
            repo_id: RepoId::from("folder"),
            repo_name: ws
                .as_ref()
                .map(|w| w.project_name.clone())
                .unwrap_or_else(|| "folder".to_owned()),
            rel_path: ".".to_owned(),
            source_abs: rt.task_root.clone(),
            task_abs: rt.task_root.clone(),
            is_git: false,
            base_commit_oid: None,
            task_branch: None,
            remote_name: String::new(),
            remote_url: None,
            start_tree_oid: None,
            tested_tree_oid: None,
            commit_oid: None,
            commit_message: None,
            changed_files: Vec::new(),
        }];
        return Ok(format!(
            "已从文件快照创建独立任务目录 {}",
            rt.task_root.display()
        ));
    }

    // Git workspace mode: locate repos from WorkspaceCopy (or discover under remoteProjectRoot).
    let Some(ws) = ws else {
        return Err(CoreError::bad_request("工作流未绑定远端工作副本"));
    };

    let mut targets: Vec<(RepoId, String, String, PathBuf, String, Option<String>)> = Vec::new();
    let filter_set: HashSet<&str> = selected_repo_ids.iter().map(RepoId::as_str).collect();

    if !ws.repos.is_empty() {
        for r in &ws.repos {
            if !filter_set.is_empty() && !filter_set.contains(r.repo_id.as_str()) {
                continue;
            }
            targets.push((
                r.repo_id.clone(),
                r.name.clone(),
                r.rel_path.clone(),
                PathBuf::from(&r.remote_abs_path),
                r.git_remote_name
                    .clone()
                    .unwrap_or_else(|| "origin".to_owned()),
                r.git_remote_url.clone(),
            ));
        }
    } else {
        let discovered = discover_repositories(Path::new(&ws.remote_project_root), Some(2))?;
        for d in discovered {
            let rid = RepoId::from(if d.rel_path == "." {
                d.name.clone()
            } else {
                d.rel_path.clone()
            });
            targets.push((
                rid,
                d.name,
                d.rel_path,
                d.abs_path,
                "origin".to_owned(),
                None,
            ));
        }
    }

    if targets.is_empty() {
        return Err(CoreError::bad_request("未找到可执行的 Git 仓库"));
    }

    let slug = sanitize_branch_slug(&draft.name);
    let short_run = &sanitize_path_segment(rt.run_id.as_str())[..12.min(rt.run_id.as_str().len())];
    let prefix = if branch_prefix.trim().is_empty() {
        "helm/"
    } else {
        branch_prefix.trim()
    };
    let task_branch = format!("{prefix}{slug}-{short_run}");

    fs::create_dir_all(&rt.task_root)
        .map_err(|e| CoreError::io(format!("无法创建任务空间目录：{e}")))?;

    let mut prepared = Vec::new();
    for (repo_id, repo_name, rel_path, source_abs, remote_name, mut remote_url) in targets {
        if source_mode == "gitBranch" {
            // Strict fetch: NEVER fall back to stale local cache on fetch failure (§2.1).
            strict_fetch(&rt.git_bin, &source_abs, &remote_name).await?;
        }
        let ref_spec = if source_mode == "gitCommit" {
            pinned_commit
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| CoreError::bad_request("缺少起始提交标识"))?
                .to_owned()
        } else {
            base_branch
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("origin/main")
                .to_owned()
        };
        let base_oid = verify_exact_oid(&rt.git_bin, &source_abs, &ref_spec).await?;

        if remote_url.is_none() {
            if let Ok(out) = Command::new(&rt.git_bin)
                .args(["remote", "get-url", &remote_name])
                .current_dir(&source_abs)
                .output()
                .await
            {
                if out.status.success() {
                    let u = String::from_utf8_lossy(&out.stdout).trim().to_owned();
                    if !u.is_empty() {
                        remote_url = Some(u);
                    }
                }
            }
        }

        let task_abs = if rel_path == "." {
            rt.task_root.join(sanitize_path_segment(&repo_name))
        } else {
            rt.task_root.join(&rel_path)
        };

        if create_isolated_worktree {
            create_task_worktree(&rt.git_bin, &source_abs, &task_abs, &task_branch, &base_oid)
                .await?;
        }

        let start_tree = capture_repo_tree_oid(&rt.git_bin, &task_abs).await.ok();
        if rt.report.start_snapshot_id.is_none() {
            if let Some(ref st) = start_tree {
                rt.report.start_snapshot_id = Some(SnapshotId::from(format!("tree-{st}")));
            }
        }

        rt.upsert_repo_outcome(RepoRunOutcome {
            repo_id: repo_id.clone(),
            repo_name: repo_name.clone(),
            rel_path: rel_path.clone(),
            baseline_commit: Some(base_oid.clone()),
            tested_tree_oid: None,
            commit_hash: None,
            commit_message: None,
            target_branch: Some(task_branch.clone()),
            changed_files: 0,
            push_status: RepoPushStatus::NotRequested,
            error: None,
            retryable: false,
        });

        prepared.push(PreparedRepo {
            repo_id,
            repo_name,
            rel_path,
            source_abs,
            task_abs,
            is_git: true,
            base_commit_oid: Some(base_oid),
            task_branch: Some(task_branch.clone()),
            remote_name,
            remote_url,
            start_tree_oid: start_tree,
            tested_tree_oid: None,
            commit_oid: None,
            commit_message: None,
            changed_files: Vec::new(),
        });
    }

    rt.repos = prepared;
    Ok(format!(
        "已在 {} 创建 {} 个仓库的独立任务空间（分支 {}）",
        rt.task_root.display(),
        rt.repos.len(),
        task_branch
    ))
}

async fn run_agent_step_process(
    store: &HostStore,
    agent_name: &str,
    prompt: &str,
    model: Option<&str>,
    effort: Option<&str>,
    cwd: &Path,
    service_path: &str,
    timeout: Duration,
    task_root: Option<&Path>,
    cancellation: Option<CancellationSignal>,
) -> Result<String, CoreError> {
    if agent_name.eq_ignore_ascii_case("antigravity") {
        return Err(CoreError::forbidden(
            "Antigravity 禁止参与后台工作流和自动提交说明生成",
        ));
    }

    let remote_agent = match agent_name.to_ascii_lowercase().as_str() {
        "codex" => RemoteAgentId::Codex,
        "claude" => RemoteAgentId::Claude,
        "opencode" => RemoteAgentId::Opencode,
        "pi" => RemoteAgentId::Pi,
        "kimi" => RemoteAgentId::Kimi,
        other => {
            return Err(CoreError::bad_request(format!(
                "不支持的远端智能体：{other}"
            )))
        }
    };

    let pref = store.get_agent_pref("host", remote_agent.as_str())?;
    let bin = resolve_agent_bin(
        remote_agent,
        pref.as_ref().and_then(|p| p.bin_path.as_deref()),
        service_path,
    )
    .ok_or_else(|| {
        CoreError::new(
            "harness_missing",
            format!("执行主机未安装 {} CLI", remote_agent.as_str()),
        )
    })?;

    // Check explicit auth-expired test hook / missing credentials before spawn.
    if std::env::var("HELM_HOST_FORCE_AUTH_EXPIRED")
        .ok()
        .is_some_and(|v| v == "1")
    {
        return Err(CoreError::new(
            "credential_expired",
            format!("{} 凭据已过期，需重新登录后继续", remote_agent.as_str()),
        ));
    }

    // Build scrubbed child environment (§4.3 #3 & AGENTS.md §4.7).
    let mut env: HashMap<String, String> = std::env::vars().collect();
    env.insert("PATH".to_owned(), service_path.to_owned());
    scrub_untrusted_child_env(&mut env);
    env.insert("HELM_WORKFLOW_PROMPT".to_owned(), prompt.to_owned());
    env.insert(
        "HELM_WORKFLOW_AGENT".to_owned(),
        remote_agent.as_str().to_owned(),
    );
    if let Some(root) = task_root {
        env.insert(
            "HELM_TASK_ROOT".to_owned(),
            root.to_string_lossy().into_owned(),
        );
    }
    if let Some(m) = model.filter(|s| !s.trim().is_empty()) {
        env.insert("HELM_WORKFLOW_MODEL".to_owned(), m.to_owned());
    }
    if let Some(e) = effort.filter(|s| !s.trim().is_empty()) {
        env.insert("HELM_WORKFLOW_EFFORT".to_owned(), e.to_owned());
    }

    // Enforce AGENTS.md §4.7 for Claude vs ACP/Codex.
    let mut cmd = if remote_agent == RemoteAgentId::Claude {
        let guard_required = pref.as_ref().is_some_and(|p| p.guard_required);
        let args = build_claude_headless_args(prompt, model, effort);
        if guard_required {
            let payload = LoopbackGuardClient::from_env()
                .register_session("helm-host", &cwd.to_string_lossy(), None)
                .await?;
            if !payload.gate.open || payload.manual_paused {
                return Err(CoreError::new(
                    "gate_closed",
                    "执行主机 ClaudeGuard 闸门关闭，已阻止启动（禁止降级）",
                ));
            }
            let mut guarded_env = helm_core::headless_ops::build_guarded_claude_env(
                &env,
                Some(service_path),
                &payload.cli,
            );
            scrub_untrusted_child_env(&mut guarded_env);
            HeadlessCliEnv::Guarded(&guarded_env).command(&bin, &args, cwd)?
        } else {
            HeadlessCliEnv::Local(&env).command(&bin, &args, cwd)?
        }
    } else {
        // ACP / Codex runs in user login env without Guard proxy env; NEVER passes bypass flags.
        env.remove("HTTP_PROXY");
        env.remove("HTTPS_PROXY");
        let mut c = Command::new(&bin);
        c.args(["exec", prompt])
            .current_dir(cwd)
            .env_clear()
            .envs(&env)
            .kill_on_drop(true);
        c
    };

    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| CoreError::io(format!("无法启动 {} CLI：{e}", remote_agent.as_str())))?;
    let mut stdout = child.stdout.take();
    let mut stderr = child.stderr.take();

    let wait_fut = async {
        let mut out_buf = Vec::new();
        let mut err_buf = Vec::new();
        let (status, _, _) = tokio::try_join!(
            child.wait(),
            async {
                if let Some(ref mut r) = stdout {
                    let _ = r.read_to_end(&mut out_buf).await;
                }
                Ok::<(), std::io::Error>(())
            },
            async {
                if let Some(ref mut r) = stderr {
                    let _ = r.read_to_end(&mut err_buf).await;
                }
                Ok::<(), std::io::Error>(())
            },
        )
        .map_err(|e| CoreError::io(format!("等待 {} 退出失败：{e}", remote_agent.as_str())))?;
        Ok::<_, CoreError>((
            status,
            String::from_utf8_lossy(&out_buf).into_owned(),
            String::from_utf8_lossy(&err_buf).into_owned(),
        ))
    };

    let completion = if let Some(signal) = cancellation {
        tokio::select! {
            result = tokio::time::timeout(timeout, wait_fut) => Some(result),
            _ = wait_for_cancellation(signal) => None,
        }
    } else {
        Some(tokio::time::timeout(timeout, wait_fut).await)
    };
    let (status, out_text, err_text) = match completion {
        None => {
            let _ = child.start_kill();
            let _ = child.wait().await;
            return Err(CoreError::new(
                "cancelled",
                format!("{} 步骤已取消", remote_agent.as_str()),
            ));
        }
        Some(Err(_)) => {
            let _ = child.start_kill();
            let _ = child.wait().await;
            return Err(CoreError::io(format!("{} 执行超时", remote_agent.as_str())));
        }
        Some(Ok(Err(err))) => return Err(err),
        Some(Ok(Ok(result))) => result,
    };

    let combined = if err_text.trim().is_empty() {
        out_text
    } else if out_text.trim().is_empty() {
        err_text
    } else {
        format!("{out_text}\n{err_text}")
    };

    if !status.success() {
        let lower = combined.to_ascii_lowercase();
        if lower.contains("not logged in")
            || lower.contains("auth expired")
            || lower.contains("unauthorized")
            || lower.contains("token expired")
        {
            return Err(CoreError::new(
                "credential_expired",
                format!(
                    "{} 凭据失效：{}",
                    remote_agent.as_str(),
                    tail_str(&combined, 300)
                ),
            ));
        }
        return Err(CoreError::io(format!(
            "{} 执行失败（exit={:?}）：{}",
            remote_agent.as_str(),
            status.code(),
            tail_str(&combined, 500)
        )));
    }

    Ok(combined)
}

fn build_claude_headless_args(
    prompt: &str,
    model: Option<&str>,
    effort: Option<&str>,
) -> Vec<String> {
    let mut args = vec![
        "--permission-mode".to_owned(),
        "default".to_owned(),
        "-p".to_owned(),
        prompt.to_owned(),
    ];
    if let Some(m) = model.filter(|s| !s.trim().is_empty()) {
        args.extend(["--model".to_owned(), m.to_owned()]);
    }
    if let Some(e) = effort.filter(|s| !s.trim().is_empty()) {
        args.extend(["--effort".to_owned(), e.to_owned()]);
    }
    args
}

async fn run_change_check_step(
    rt: &mut ExecRuntime,
    _skip_publish_on_no_changes: bool,
    scan_secrets: bool,
    allowed_path_globs: &[String],
    blocked_path_globs: &[String],
) -> Result<(bool, String), CoreError> {
    let mut total_changed = 0usize;

    for repo in &mut rt.repos {
        if !repo.is_git {
            let manifest = helm_sync::manifest::scan_directory(
                &repo.task_abs,
                &helm_sync::manifest::ScanOptions::default(),
            )?;
            let mut changed = Vec::new();
            if let Some(ref start_sid) = rt.report.start_snapshot_id {
                let ledger = helm_sync::snapshot::FileSnapshotLedger::open(
                    rt.store.state_dir().join("snapshots"),
                )?;
                if let Some(start_snap) = ledger.load_snapshot(start_sid)? {
                    for (rel, entry) in &manifest.entries {
                        match start_snap.entries.get(rel) {
                            None => changed.push(rel.clone()),
                            Some(prev)
                                if prev.sha256 != entry.sha256
                                    || prev.executable != entry.executable
                                    || prev.symlink_target != entry.symlink_target =>
                            {
                                changed.push(rel.clone());
                            }
                            _ => {}
                        }
                    }
                    for rel in start_snap.entries.keys() {
                        if !manifest.entries.contains_key(rel) {
                            changed.push(rel.clone());
                        }
                    }
                } else {
                    changed = manifest.entries.keys().cloned().collect();
                }
            } else {
                changed = manifest.entries.keys().cloned().collect();
            }
            repo.changed_files = changed;
            total_changed += repo.changed_files.len();
            continue;
        }

        // Fast-path check against captured start tree OID if available.
        if let Some(ref start_tree) = repo.start_tree_oid {
            if let Ok(end_tree) = capture_repo_tree_oid(&rt.git_bin, &repo.task_abs).await {
                if &end_tree == start_tree {
                    repo.changed_files.clear();
                    continue;
                }
            }
        }

        let out = Command::new(&rt.git_bin)
            .args([
                "--no-optional-locks",
                "status",
                "--porcelain=v1",
                "-z",
                "--untracked-files=all",
            ])
            .current_dir(&repo.task_abs)
            .output()
            .await
            .map_err(|e| CoreError::io(format!("读取仓库变更状态失败：{e}")))?;

        let mut files = Vec::new();
        for entry in out.stdout.split(|&b| b == 0) {
            if entry.len() < 4 {
                continue;
            }
            let status_code = &entry[0..2];
            if status_code == b"UU" || status_code == b"AA" || status_code == b"DD" {
                return Err(CoreError::forbidden(
                    "工作区存在未解决的合并冲突，已阻止提交和推送",
                ));
            }
            let path = String::from_utf8_lossy(&entry[3..]).into_owned();
            if scan_secrets && helm_core::publish::is_sensitive_repo_path(&path) {
                return Err(CoreError::forbidden(format!(
                    "检测到敏感文件 {path}，已阻止提交和推送"
                )));
            }
            if blocked_path_globs
                .iter()
                .any(|g| helm_core::commit_prompt::glob_matches(g, &path))
            {
                return Err(CoreError::forbidden(format!(
                    "文件 {path} 命中禁止发布规则"
                )));
            }
            if !allowed_path_globs.is_empty()
                && !allowed_path_globs
                    .iter()
                    .any(|g| helm_core::commit_prompt::glob_matches(g, &path))
            {
                return Err(CoreError::forbidden(format!(
                    "文件 {path} 超出允许变更范围"
                )));
            }
            if scan_secrets {
                let abs = repo.task_abs.join(&path);
                if abs.is_file() {
                    if let Ok(bytes) = fs::read(&abs) {
                        if helm_core::publish::has_private_key_marker(&bytes) {
                            return Err(CoreError::forbidden(format!(
                                "文件 {path} 包含私钥内容，已阻止发布"
                            )));
                        }
                    }
                }
            }
            files.push(path);
        }

        // Also check if agent already created unpushed commits beyond base_commit_oid.
        if files.is_empty() {
            if let Some(ref base_oid) = repo.base_commit_oid {
                if let Ok(head_oid) = verify_exact_oid(&rt.git_bin, &repo.task_abs, "HEAD").await {
                    if head_oid != *base_oid {
                        let diff = Command::new(&rt.git_bin)
                            .args(["diff", "--name-only", &format!("{base_oid}..{head_oid}")])
                            .current_dir(&repo.task_abs)
                            .output()
                            .await
                            .ok();
                        if let Some(d) = diff {
                            files.extend(
                                String::from_utf8_lossy(&d.stdout)
                                    .lines()
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .map(str::to_owned),
                            );
                        }
                    }
                }
            }
        }

        total_changed += files.len();
        repo.changed_files = files;
    }

    for repo in &rt.repos.clone() {
        let count = repo.changed_files.len() as u32;
        if let Some(ro) = rt
            .report
            .repos
            .iter_mut()
            .find(|r| r.repo_id == repo.repo_id)
        {
            ro.changed_files = count;
            if count == 0 {
                ro.push_status = RepoPushStatus::SkippedNoChanges;
            }
        }
    }

    if total_changed == 0 {
        Ok((false, "工作区无有效变更，跳过提交与推送".to_owned()))
    } else {
        Ok((true, format!("变更检查通过，共 {total_changed} 个变更文件")))
    }
}

async fn run_commit_step(
    rt: &mut ExecRuntime,
    generate_message: bool,
    commit_agent: &str,
    commit_language: &str,
    commit_custom_language: Option<&str>,
    commit_instructions: Option<&str>,
    freeze_tested_tree: bool,
) -> Result<String, CoreError> {
    if rt.version.draft_snapshot.publish_mode == PublishMode::KeepChanges
        || rt.version.draft_snapshot.publish_scope.publish_mode == PublishMode::KeepChanges
    {
        return Ok("策略为仅保留改动，跳过提交".to_owned());
    }

    if generate_message && commit_agent.eq_ignore_ascii_case("antigravity") {
        return Err(CoreError::forbidden(
            "提交信息生成禁止使用 Antigravity（AGENTS.md §4.7）",
        ));
    }

    let mut committed_repos = 0usize;

    for idx in 0..rt.repos.len() {
        if !rt.repos[idx].is_git || rt.repos[idx].changed_files.is_empty() {
            continue;
        }

        let task_abs = rt.repos[idx].task_abs.clone();
        let expected_branch = rt.repos[idx]
            .task_branch
            .clone()
            .unwrap_or_else(|| "HEAD".to_owned());

        // Freeze / re-verify working tree matches the tested snapshot (§4.3 #4).
        let current_tree = capture_repo_tree_oid(&rt.git_bin, &task_abs).await?;
        if freeze_tested_tree {
            if let Some(ref tested_tree) = rt.repos[idx].tested_tree_oid {
                if *tested_tree != current_tree {
                    return Err(CoreError::forbidden(
                        "待提交内容在测试通过后发生变化，已阻止提交",
                    ));
                }
            } else {
                rt.repos[idx].tested_tree_oid = Some(current_tree.clone());
            }
        }

        // Verify current HEAD is still on the expected task branch.
        let br_out = Command::new(&rt.git_bin)
            .args(["symbolic-ref", "--quiet", "--short", "HEAD"])
            .current_dir(&task_abs)
            .output()
            .await
            .map_err(|e| CoreError::io(e.to_string()))?;
        let current_branch = String::from_utf8_lossy(&br_out.stdout).trim().to_owned();
        if !expected_branch.is_empty()
            && expected_branch != "HEAD"
            && current_branch != expected_branch
        {
            return Err(CoreError::forbidden(format!(
                "仓库分支已变化（期望 {expected_branch}，当前 {current_branch}），已阻止提交"
            )));
        }

        // Build commit-message prompt using helm-core::commit_prompt (identical to TS rules).
        let files_ctx: Vec<CommitFileContext> = rt.repos[idx]
            .changed_files
            .iter()
            .map(|p| CommitFileContext {
                path: p.clone(),
                old_path: None,
                status: "modified".to_owned(),
                has_staged: false,
                has_unstaged: true,
                additions: Some(1),
                deletions: Some(0),
                diff_snippet: None,
                is_binary: false,
                is_truncated: false,
                omit_reason: None,
            })
            .collect();

        let prompt_input = BuildCommitPromptInput {
            repo_name: rt.repos[idx].repo_name.clone(),
            repo_path: Some(task_abs.to_string_lossy().into_owned()),
            branch: current_branch.clone(),
            files: files_ctx,
            context: Some(CommitContextInput::default()),
            language: Some(commit_language.to_owned()),
            custom_language: commit_custom_language.map(str::to_owned),
            ui_language: Some("zh-CN".to_owned()),
            instructions: commit_instructions.map(str::to_owned),
            ..Default::default()
        };
        let prompt = build_commit_message_prompt(&prompt_input);

        let message = if generate_message {
            let agent_choice = if commit_agent == "auto" {
                "codex"
            } else {
                commit_agent
            };
            let mut last_err = None;
            let mut generated = None;
            // Retry ONLY message generation on failure without altering scope (§4.3 #4).
            for _ in 0..=COMMIT_MSG_MAX_RETRIES {
                match run_agent_step_process(
                    &rt.store,
                    agent_choice,
                    &prompt,
                    None,
                    Some("low"),
                    &task_abs,
                    &rt.service_path,
                    Duration::from_secs(90),
                    None,
                    Some(CancellationSignal::run(rt.cancel_rx.clone())),
                )
                .await
                {
                    Ok(raw) => {
                        let cleaned = normalize_generated_commit_message(&raw);
                        if !cleaned.is_empty() {
                            generated = Some(cleaned);
                            break;
                        }
                        last_err = Some(CoreError::io("模型未返回有效提交说明"));
                    }
                    Err(e) => last_err = Some(e),
                }
            }
            match generated {
                Some(m) => m,
                None => {
                    return Err(last_err.unwrap_or_else(|| {
                        CoreError::io("生成提交说明失败（仅重试文案生成，未改动提交范围）")
                    }));
                }
            }
        } else {
            format!("chore: {}", rt.version.draft_snapshot.name)
        };

        // Re-verify tree hasn't drifted while commit message was generated (§4.3 #4).
        let after_msg_tree = capture_repo_tree_oid(&rt.git_bin, &task_abs).await?;
        if after_msg_tree != current_tree {
            return Err(CoreError::forbidden(
                "生成提交说明期间工作区内容变化，已阻止提交",
            ));
        }

        // Stage ONLY the explicitly checked changed files and commit with hooks disabled.
        let mut add_cmd = Command::new(&rt.git_bin);
        add_cmd
            .args(["-c", "core.hooksPath=/dev/null", "add", "-A", "--"])
            .args(&rt.repos[idx].changed_files)
            .current_dir(&task_abs);
        let add_out = add_cmd
            .output()
            .await
            .map_err(|e| CoreError::io(format!("git add 失败：{e}")))?;
        if !add_out.status.success() {
            return Err(CoreError::io(format!(
                "git add 失败：{}",
                String::from_utf8_lossy(&add_out.stderr).trim()
            )));
        }

        let commit_out = Command::new(&rt.git_bin)
            .args([
                "-c",
                "core.hooksPath=/dev/null",
                "commit",
                "--no-verify",
                "-m",
                &message,
            ])
            .current_dir(&task_abs)
            .env("GIT_AUTHOR_NAME", "Helm Workflow")
            .env("GIT_AUTHOR_EMAIL", "helm-workflow@example.com")
            .env("GIT_COMMITTER_NAME", "Helm Workflow")
            .env("GIT_COMMITTER_EMAIL", "helm-workflow@example.com")
            .output()
            .await
            .map_err(|e| CoreError::io(format!("git commit 失败：{e}")))?;
        if !commit_out.status.success() {
            // If working tree was already committed by an earlier step, allow HEAD if tree matches.
            let stderr = String::from_utf8_lossy(&commit_out.stderr)
                .trim()
                .to_owned();
            if !stderr.contains("nothing to commit") {
                return Err(CoreError::io(format!("git commit 失败：{stderr}")));
            }
        }

        let commit_oid = verify_exact_oid(&rt.git_bin, &task_abs, "HEAD").await?;
        let head_tree = Command::new(&rt.git_bin)
            .args(["rev-parse", "HEAD^{tree}"])
            .current_dir(&task_abs)
            .output()
            .await
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
            .unwrap_or_default();

        rt.repos[idx].commit_oid = Some(commit_oid.clone());
        rt.repos[idx].commit_message = Some(message.clone());
        if rt.repos[idx].tested_tree_oid.is_none() {
            rt.repos[idx].tested_tree_oid = Some(head_tree.clone());
        }

        let repo_id = rt.repos[idx].repo_id.clone();
        if let Some(ro) = rt.report.repos.iter_mut().find(|r| r.repo_id == repo_id) {
            ro.commit_hash = Some(commit_oid);
            ro.commit_message = Some(message);
            ro.tested_tree_oid = rt.repos[idx].tested_tree_oid.clone();
            ro.push_status = RepoPushStatus::AwaitingReview;
        }
        committed_repos += 1;
    }

    Ok(format!("已完成 {committed_repos} 个仓库的提交"))
}

async fn run_push_step(
    rt: &mut ExecRuntime,
    node_publish_mode: PublishMode,
    branch_prefix: &str,
    trusted_remote_urls: &BTreeMap<RepoId, String>,
    require_tested_tree_match: bool,
) -> Result<String, CoreError> {
    let workflow_mode = rt.version.draft_snapshot.publish_mode;
    let authorized_scope_mode = rt.version.draft_snapshot.publish_scope.publish_mode;
    let effective_mode = if node_publish_mode == PublishMode::KeepChanges
        || workflow_mode == PublishMode::KeepChanges
        || authorized_scope_mode == PublishMode::KeepChanges
    {
        PublishMode::KeepChanges
    } else if node_publish_mode == PublishMode::AutoPushNewBranch
        && workflow_mode == PublishMode::AutoPushNewBranch
        && authorized_scope_mode == PublishMode::AutoPushNewBranch
    {
        PublishMode::AutoPushNewBranch
    } else {
        PublishMode::CommitAwaitReview
    };

    if effective_mode == PublishMode::KeepChanges {
        return Ok("策略为仅保留改动，不执行推送".to_owned());
    }

    if effective_mode == PublishMode::CommitAwaitReview {
        for ro in &mut rt.report.repos {
            if ro.commit_hash.is_some() {
                ro.push_status = RepoPushStatus::AwaitingReview;
            }
        }
        return Ok("已创建本地任务分支提交并停在待确认（按策略不自动推送）".to_owned());
    }

    // Decision #10: enforce host single-user auto-push opt-in policy at execution time!
    let meta = rt.store.host_meta()?;
    let policy = PublishPolicyCheck {
        isolation_mode: rt.isolation_mode,
        allow_single_user_auto_push: meta.allow_single_user_auto_push,
        max_permission_ceiling: meta.max_permission_ceiling,
    };
    if let Err(err) = policy.verify() {
        for ro in &mut rt.report.repos {
            if ro.commit_hash.is_some() {
                ro.push_status = RepoPushStatus::AwaitingReview;
                ro.error = Some(err.message.clone());
            }
        }
        return Ok(format!("{}；已保留提交等待人工确认", err.message));
    }

    let scope = &rt.version.draft_snapshot.publish_scope;
    // Check every target before the first push. Never infer authorisation
    // from a remote URL read at run time or a newly captured, untested tree.
    for repo in rt.repos.iter().filter(|r| r.is_git && r.commit_oid.is_some()) {
        let approved = scope.trusted_remote_urls.get(&repo.repo_id);
        if !scope.allowed_repo_ids.contains(&repo.repo_id)
            || approved.is_none_or(|url| url.trim().is_empty())
            || repo.remote_url.as_ref() != approved
            || trusted_remote_urls.get(&repo.repo_id).is_some_and(|url| Some(url) != approved)
        {
            return Err(CoreError::forbidden("推送目标与授权范围不符，请重新确认仓库和远端地址"));
        }
        if !require_tested_tree_match || repo.tested_tree_oid.is_none() {
            return Err(CoreError::forbidden("缺少已通过测试的冻结树版本，已阻止自动推送"));
        }
    }
    let publish_env = HashMap::new();
    let mut pushed_count = 0usize;
    let mut failed_count = 0usize;

    for repo in rt.repos.clone() {
        if !repo.is_git {
            continue;
        }
        let Some(ref commit_oid) = repo.commit_oid else {
            continue;
        };
        let Some(ref task_branch) = repo.task_branch else {
            continue;
        };

        let expected_url = scope.trusted_remote_urls[&repo.repo_id].clone();
        let expected_tree = repo.tested_tree_oid.clone()
            .ok_or_else(|| CoreError::forbidden("缺少已通过测试的冻结树版本，已阻止自动推送"))?;
        let base_oid = repo
            .base_commit_oid
            .clone()
            .unwrap_or_else(|| commit_oid.clone());

        let stored_receipt = StoredPublishReceipt {
            run_id: rt.run_id.clone(),
            repo_id: repo.repo_id.clone(),
            repo_dir: repo.task_abs.to_string_lossy().into_owned(),
            remote_name: repo.remote_name.clone(),
            expected_remote_url: expected_url.clone(),
            local_branch: task_branch.clone(),
            target_branch: task_branch.clone(),
            required_branch_prefix: branch_prefix.to_owned(),
            base_commit_oid: base_oid.clone(),
            expected_tested_tree_oid: expected_tree.clone(),
            commit_oid: commit_oid.clone(),
            allowed_path_globs: scope.allowed_path_globs.clone(),
            blocked_path_globs: scope.blocked_path_globs.clone(),
            status: "pending".to_owned(),
            updated_at_ms: now_ms(),
        };
        let _ = rt.store.save_publish_receipt(&stored_receipt);

        let res = publish_new_task_branch(&NewBranchPublishRequest {
            git_bin: &rt.git_bin,
            repo_dir: &repo.task_abs,
            remote_name: &repo.remote_name,
            expected_remote_url: &expected_url,
            local_branch: task_branch,
            target_branch: task_branch,
            required_branch_prefix: branch_prefix,
            base_commit_oid: &base_oid,
            expected_tested_tree_oid: &expected_tree,
            allowed_path_globs: &scope.allowed_path_globs,
            blocked_path_globs: &scope.blocked_path_globs,
            policy: policy.clone(),
            publish_env: &publish_env,
        })
        .await;

        match res {
            Ok(outcome) => {
                let mut pr = stored_receipt;
                pr.status = format!("{:?}", outcome.status);
                pr.updated_at_ms = now_ms();
                let _ = rt.store.save_publish_receipt(&pr);

                if outcome.status == RepoPushStatus::Pushed {
                    pushed_count += 1;
                } else if outcome.status != RepoPushStatus::SkippedNoChanges {
                    failed_count += 1;
                }
                if let Some(ro) = rt
                    .report
                    .repos
                    .iter_mut()
                    .find(|r| r.repo_id == repo.repo_id)
                {
                    ro.push_status = outcome.status;
                    ro.retryable = outcome.retryable;
                    ro.error = (outcome.status != RepoPushStatus::Pushed).then_some(outcome.detail);
                }
            }
            Err(err) => {
                failed_count += 1;
                if let Some(ro) = rt
                    .report
                    .repos
                    .iter_mut()
                    .find(|r| r.repo_id == repo.repo_id)
                {
                    ro.push_status = RepoPushStatus::Failed;
                    ro.retryable = true;
                    ro.error = Some(err.message);
                }
            }
        }
    }

    if failed_count == 0 {
        Ok(format!("已推送 {pushed_count} 个仓库的新任务分支"))
    } else if pushed_count > 0 {
        Ok(format!(
            "部分推送成功（成功 {pushed_count} 个，失败 {failed_count} 个），已保留提交供逐仓补推"
        ))
    } else {
        Ok(format!(
            "推送未成功（{failed_count} 个仓库失败或遇到同名分支冲突），已保留本地提交"
        ))
    }
}

fn run_save_snapshot_step(rt: &mut ExecRuntime, label_template: &str) -> Result<String, CoreError> {
    let ledger =
        helm_sync::snapshot::FileSnapshotLedger::open(rt.store.state_dir().join("snapshots"))?;
    let label = label_template.replace("{runId}", rt.run_id.as_str());
    let snap = ledger.capture_snapshot(
        &rt.task_root,
        &label,
        &helm_sync::manifest::ScanOptions::default(),
    )?;
    rt.report.end_snapshot_id = Some(snap.snapshot_id.clone());
    Ok(format!(
        "已保存无 Git 结果快照 {}（{} 个文件）",
        snap.snapshot_id.as_str(),
        snap.entries.len()
    ))
}

async fn suspend_for_approval(
    rt: &mut ExecRuntime,
    step_id: &StepId,
    node: &WorkflowNode,
    category: ApprovalCategory,
    raw_request: String,
) -> (NodeOutcome, ApprovalId, String) {
    let repo_names: Vec<String> = rt.repos.iter().map(|r| r.repo_name.clone()).collect();
    let content_version = match approval_content_version(&rt.store, &rt.run_id) {
        Ok(version) => version,
        Err(_) => {
            return (
                NodeOutcome::Failure,
                ApprovalId::from(""),
                "无法核对审批时的工作区内容".to_owned(),
            )
        }
    };
    let allowed_actions = match category {
        ApprovalCategory::Permission => vec!["approveOnce".to_owned(), "deny".to_owned()],
        ApprovalCategory::BusinessQuestion => {
            vec![
                "approveOnce".to_owned(),
                "submitParams".to_owned(),
                "deny".to_owned(),
            ]
        }
        ApprovalCategory::CredentialExpired => vec!["reauth".to_owned(), "deny".to_owned()],
        ApprovalCategory::PublishScope => vec!["approveOnce".to_owned(), "deny".to_owned()],
    };

    let created = create_or_dedup_approval(
        &rt.store,
        CreateApprovalInput {
            workflow_id: Some(rt.version.workflow_id.clone()),
            workflow_name: Some(rt.version.draft_snapshot.name.clone()),
            run_id: rt.run_id.clone(),
            step_id: step_id.clone(),
            step_title: node.title.clone(),
            repo_names,
            category,
            summary: format!("步骤「{}」需要人工确认", node.title),
            raw_request,
            impact: "仅阻塞依赖本步骤的后续流程，不自动放行或降级".to_owned(),
            target: node.id.as_str().to_owned(),
            content_version,
            ttl_ms: None,
            allowed_actions,
            param_schema: None,
        },
    );

    let Ok((apr, _)) = created else {
        return (
            NodeOutcome::Failure,
            ApprovalId::from(""),
            "创建待审批记录失败".to_owned(),
        );
    };

    if !rt.report.pending_approval_ids.contains(&apr.approval_id) {
        rt.report.pending_approval_ids.push(apr.approval_id.clone());
    }
    rt.report.summary.status = RunStatus::WaitingApproval;
    rt.report.summary.pending_approval_count = rt.report.pending_approval_ids.len() as u32;
    rt.persist_and_emit_run(None);

    let mut rx = rt.waiters.register(&apr.approval_id);
    let mut cancel_rx = rt.cancel_rx.clone();
    // The approval event can reach a client before the waiter is installed.
    // Recheck the durable status, and never wait indefinitely past the TTL.
    use helm_core::protocol::ApprovalStatus;
    let current = rt.store.get_approval(&apr.approval_id).ok().flatten();
    match current.map(|(a, _)| a.status) {
        Some(ApprovalStatus::Pending) => {}
        Some(ApprovalStatus::Approved) => rt.waiters.resolve_status(&apr.approval_id, true),
        _ => rt.waiters.resolve_status(&apr.approval_id, false),
    }
    let ttl = apr
        .expires_at_ms
        .unwrap_or_else(now_ms)
        .saturating_sub(now_ms());
    let decision = tokio::select! {
        res = &mut rx => res.ok(),
        _ = cancel_rx.changed() => None,
        _ = tokio::time::sleep(Duration::from_millis(ttl)) => {
            let _ = crate::approvals::expire_overdue_approvals(&rt.store);
            rt.waiters.resolve_status(&apr.approval_id, false);
            rx.await.ok()
        },
    };

    rt.report
        .pending_approval_ids
        .retain(|id| id != &apr.approval_id);
    rt.report.summary.pending_approval_count = rt.report.pending_approval_ids.len() as u32;
    rt.report.summary.status = RunStatus::Running;
    rt.persist_and_emit_run(None);

    match decision {
        Some(outcome) if outcome.decision != "deny" => (
            NodeOutcome::Success,
            apr.approval_id,
            format!("审批已通过（{}）", outcome.decision),
        ),
        Some(_) => (
            NodeOutcome::Failure,
            apr.approval_id,
            "审批已拒绝".to_owned(),
        ),
        None => (
            NodeOutcome::Cancelled,
            apr.approval_id,
            "等待审批期间任务已取消".to_owned(),
        ),
    }
}

fn parse_approval_marker(output: &str) -> Option<(ApprovalCategory, String)> {
    for line in output.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("HELM_NEEDS_APPROVAL:") {
            let (cat_str, body) = rest.split_once(':').unwrap_or(("permission", rest));
            let cat = match cat_str.trim() {
                "businessQuestion" => ApprovalCategory::BusinessQuestion,
                "credentialExpired" => ApprovalCategory::CredentialExpired,
                "publishScope" => ApprovalCategory::PublishScope,
                _ => ApprovalCategory::Permission,
            };
            return Some((cat, body.trim().to_owned()));
        }
    }
    None
}

fn compute_script_trust_fingerprint_compat(command: &str, expected_digest: &str) -> String {
    if expected_digest.starts_with("sha256:") {
        format!("sha256:{}", sha256_hex(command.as_bytes()))
    } else if expected_digest.len() == 64 && expected_digest.bytes().all(|b| b.is_ascii_hexdigit())
    {
        // Either raw command SHA-256 or full automation trust_fingerprint.
        let direct = sha256_hex(command.as_bytes());
        if direct == expected_digest {
            return direct;
        }
        compute_script_trust_fingerprint(
            "project-local",
            None,
            command,
            ".",
            &serde_json::json!([]),
            &BTreeMap::new(),
        )
    } else {
        // Opaque non-empty digest token stored by UI/template -> verify exact sha256 of command or pass through only if identical.
        sha256_hex(command.as_bytes())
    }
}

fn sanitize_path_segment(raw: &str) -> String {
    let out: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
                c
            } else {
                '-'
            }
        })
        .collect();
    if out.is_empty() {
        "task".to_owned()
    } else {
        out
    }
}

fn sanitize_branch_slug(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = true;
    for c in raw.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
            prev_dash = false;
            if out.len() >= 24 {
                break;
            }
        } else if !prev_dash {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "task".to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn tail_str(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_owned();
    }
    let mut start = s.len() - max_bytes;
    while !s.is_char_boundary(start) {
        start += 1;
    }
    s[start..].to_owned()
}
