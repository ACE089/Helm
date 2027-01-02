use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use helm_core::protocol::{
    EdgeId, HostId, MisfirePolicy, OverlapPolicy, PublishAuthScope, PublishMode, RunId, RunReport,
    RunStatus, RunSummary, SnapshotId, WorkflowDraft, WorkflowEdge, WorkflowEdgeCondition,
    WorkflowId, WorkflowNode, WorkflowNodeConfig, WorkflowNodeKind, WorkflowPosition,
    WorkflowTriggerConfig,
};
use helm_core::workflow::next_fire_at_ms;
use helm_host::approvals::ApprovalWaiters;
use helm_host::executor::{RunControls, WorkflowExecutor};
use helm_host::scheduler::HostScheduler;
use helm_host::store::{now_ms, HostStore};

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        let serial = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "helm-schedule-regression-{}-{stamp}-{serial}",
            std::process::id()
        ));
        fs::create_dir_all(&path).expect("create isolated test directory");
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct Harness {
    _temp: TempDir,
    store: HostStore,
    scheduler: HostScheduler,
    workflow_id: WorkflowId,
    version_id: helm_core::protocol::WorkflowVersionId,
    first_fire_at_ms: u64,
}

fn make_draft(workflow_id: WorkflowId, overlap: OverlapPolicy, now: u64) -> WorkflowDraft {
    let trigger = WorkflowTriggerConfig {
        mode: "cron".to_owned(),
        cron_expr: Some("* * * * *".to_owned()),
        timezone: "UTC".to_owned(),
        misfire_policy: MisfirePolicy::CatchUpOnce,
        misfire_window_minutes: 10,
        overlap_policy: overlap,
        ..Default::default()
    };
    WorkflowDraft {
        workflow_id: workflow_id.clone(),
        name: "Schedule regression".to_owned(),
        description: String::new(),
        host_id: HostId::from("host-test"),
        project_id: None,
        workspace_copy_id: None,
        template_id: None,
        no_git_mode: true,
        trigger: trigger.clone(),
        publish_mode: PublishMode::KeepChanges,
        publish_scope: PublishAuthScope {
            authorized_snapshot_id: Some(SnapshotId::from("authorization-record")),
            ..Default::default()
        },
        nodes: vec![
            WorkflowNode {
                id: "trigger".into(),
                kind: WorkflowNodeKind::Trigger,
                title: "Trigger".to_owned(),
                position: WorkflowPosition { x: 0.0, y: 0.0 },
                manual_position: Some(false),
                config: WorkflowNodeConfig::Trigger {
                    trigger: trigger.clone(),
                },
            },
            WorkflowNode {
                id: "workspace".into(),
                kind: WorkflowNodeKind::Workspace,
                title: "Workspace".to_owned(),
                position: WorkflowPosition { x: 0.0, y: 100.0 },
                manual_position: Some(false),
                config: WorkflowNodeConfig::Workspace {
                    source_mode: "uploadedSnapshot".to_owned(),
                    base_branch: None,
                    pinned_commit: None,
                    snapshot_id: Some(SnapshotId::from("actual-input-snapshot")),
                    branch_prefix: String::new(),
                    repo_ids: Vec::new(),
                    create_isolated_worktree: false,
                },
            },
            WorkflowNode {
                id: "report".into(),
                kind: WorkflowNodeKind::Report,
                title: "Report".to_owned(),
                position: WorkflowPosition { x: 0.0, y: 200.0 },
                manual_position: Some(false),
                config: WorkflowNodeConfig::Report {
                    include_session_link: false,
                    include_diff_summary: false,
                    preserve_copy_when_unbrought: true,
                },
            },
        ],
        edges: vec![
            WorkflowEdge {
                id: EdgeId::from("edge-trigger-workspace"),
                from: "trigger".into(),
                to: "workspace".into(),
                condition: WorkflowEdgeCondition::Always,
                label: None,
                max_rework: None,
            },
            WorkflowEdge {
                id: EdgeId::from("edge-workspace-report"),
                from: "workspace".into(),
                to: "report".into(),
                condition: WorkflowEdgeCondition::Always,
                label: None,
                max_rework: None,
            },
        ],
        draft_revision: 1,
        published_version_id: None,
        updated_at_ms: now,
    }
}

fn harness(overlap: OverlapPolicy) -> Harness {
    let temp = TempDir::new();
    let store = HostStore::open(temp.path()).expect("open test store");
    let workflow_id =
        WorkflowId::from(format!("workflow-{}", TEMP_COUNTER.load(Ordering::Relaxed)));
    let now = now_ms();
    let draft = make_draft(workflow_id.clone(), overlap, now);
    let saved = store.save_workflow_draft(draft).expect("save workflow");
    let first_fire_at_ms = next_fire_at_ms(&saved.draft.trigger, now)
        .expect("valid schedule")
        .expect("cron has a next time");
    let published = store
        .publish_workflow_version(
            &workflow_id,
            saved.draft.draft_revision,
            Some(first_fire_at_ms),
            true,
        )
        .expect("publish workflow");
    let version = published.published.expect("published version");
    let executor = WorkflowExecutor::new(
        store.clone(),
        ApprovalWaiters::default(),
        RunControls::default(),
    );
    let scheduler = HostScheduler::new(store.clone(), executor);
    Harness {
        _temp: temp,
        store,
        scheduler,
        workflow_id,
        version_id: version.version_id,
        first_fire_at_ms,
    }
}

fn save_active_run(h: &Harness, status: RunStatus) -> RunId {
    let run_id = RunId::from(format!("existing-{}", status as u8));
    let meta = h.store.host_meta().expect("host metadata");
    let report = RunReport {
        summary: RunSummary {
            run_id: run_id.clone(),
            workflow_id: h.workflow_id.clone(),
            workflow_version_id: h.version_id.clone(),
            workflow_name: "Schedule regression".to_owned(),
            host_id: meta.host_id,
            host_label: meta.label,
            workspace_copy_id: None,
            status,
            trigger_kind: "manual".to_owned(),
            started_at_ms: now_ms(),
            ended_at_ms: None,
            pending_approval_count: u32::from(status == RunStatus::WaitingApproval),
            summary: "test active run".to_owned(),
        },
        duration_ms: None,
        start_snapshot_id: None,
        end_snapshot_id: None,
        session_id: None,
        repos: Vec::new(),
        step_attempts: Vec::new(),
        pending_approval_ids: Vec::new(),
        unfinished_step_ids: Vec::new(),
        cleanup_blocked_reason: None,
        receipt: None,
    };
    h.store
        .save_run_report(&report, &Default::default(), None)
        .expect("seed active run");
    run_id
}

fn mark_terminal(h: &Harness, run_id: &RunId) {
    let mut report = h.store.get_run_report(run_id).unwrap().unwrap();
    report.summary.status = RunStatus::Cancelled;
    report.summary.ended_at_ms = Some(now_ms());
    h.store
        .save_run_report(&report, &Default::default(), None)
        .expect("finish active run");
}

#[tokio::test]
async fn queue_policy_waits_for_active_run_and_dispatches_exactly_once() {
    let h = harness(OverlapPolicy::Queue);
    let active = save_active_run(&h, RunStatus::Running);
    assert!(h.store.has_active_run_for_workflow(&h.workflow_id).unwrap());

    let at_ms = h.first_fire_at_ms + 5_000;
    assert!(h.scheduler.tick_at(at_ms).await.unwrap().is_empty());
    assert!(h
        .store
        .next_queued_schedule_slot(&h.workflow_id)
        .unwrap()
        .is_some());
    mark_terminal(&h, &active);

    // Reopen the SQLite store to exercise a daemon restart while the slot is
    // queued. The deterministic request ID and queue row must still dispatch it
    // once, even when two test ticks race after the restart.
    let resumed_store = HostStore::open(h._temp.path()).unwrap();
    let executor = WorkflowExecutor::new(
        resumed_store.clone(),
        ApprovalWaiters::default(),
        RunControls::default(),
    );
    let resumed_scheduler = HostScheduler::new(resumed_store.clone(), executor);
    let (first, second) = tokio::join!(
        resumed_scheduler.tick_at(at_ms + 1),
        resumed_scheduler.tick_at(at_ms + 1)
    );
    let first = first.unwrap();
    let second = second.unwrap();
    assert_eq!(
        first.len() + second.len(),
        1,
        "one queued slot starts one run"
    );
    assert!(resumed_store
        .next_queued_schedule_slot(&h.workflow_id)
        .unwrap()
        .is_none());

    let record = resumed_store.get_workflow(&h.workflow_id).unwrap().unwrap();
    assert_eq!(
        record.published.unwrap().next_fire_at_ms,
        next_fire_at_ms(&record.draft.trigger, at_ms + 1).unwrap(),
        "published version exposes the scheduler's current next fire time"
    );
}

#[tokio::test]
async fn cancel_previous_waits_until_waiting_approval_run_is_terminal() {
    let h = harness(OverlapPolicy::CancelPrevious);
    let active = save_active_run(&h, RunStatus::WaitingApproval);
    let at_ms = h.first_fire_at_ms + 5_000;

    assert!(h.scheduler.tick_at(at_ms).await.unwrap().is_empty());
    assert!(h.store.has_active_run_for_workflow(&h.workflow_id).unwrap());
    assert!(h
        .store
        .next_queued_schedule_slot(&h.workflow_id)
        .unwrap()
        .is_some());

    mark_terminal(&h, &active);
    let started = h.scheduler.tick_at(at_ms + 1).await.unwrap();
    assert_eq!(
        started.len(),
        1,
        "replacement starts only after old run ended"
    );
}

#[test]
fn publish_pins_uploaded_snapshot_input_and_toggle_updates_schedule_state() {
    let h = harness(OverlapPolicy::Skip);
    let record = h.store.get_workflow(&h.workflow_id).unwrap().unwrap();
    let version = record.published.unwrap();
    assert_eq!(
        version.input_snapshot_id,
        Some(SnapshotId::from("actual-input-snapshot")),
        "published input comes from the actual workspace node"
    );
    assert_ne!(
        version.input_snapshot_id, record.draft.publish_scope.authorized_snapshot_id,
        "authorization metadata is not the actual input reference"
    );
    assert_eq!(version.next_fire_at_ms, Some(h.first_fire_at_ms));

    let disabled = h
        .store
        .set_workflow_enabled(&h.workflow_id, false, None)
        .unwrap();
    assert!(!disabled.published.unwrap().enabled);
    assert!(h.store.list_enabled_schedules().unwrap().is_empty());

    let reenabled_at = now_ms();
    let next = next_fire_at_ms(&record.draft.trigger, reenabled_at).unwrap();
    let enabled = h
        .store
        .set_workflow_enabled(&h.workflow_id, true, next)
        .unwrap();
    assert!(enabled.published.unwrap().enabled);
    assert_eq!(
        h.store.list_enabled_schedules().unwrap().len(),
        1,
        "re-enabling restores an active scheduler row"
    );
}

#[test]
fn pending_verification_runs_are_still_active_for_overlap_checks() {
    let h = harness(OverlapPolicy::Queue);
    save_active_run(&h, RunStatus::PendingVerification);
    assert!(h.store.has_active_run_for_workflow(&h.workflow_id).unwrap());
    assert_eq!(
        h.store
            .list_active_run_ids_for_workflow(&h.workflow_id)
            .unwrap()
            .len(),
        1
    );
}
