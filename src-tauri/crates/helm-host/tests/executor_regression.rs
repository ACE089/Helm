use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use helm_core::headless_ops::sha256_hex;
use helm_core::protocol::{
    EdgeId, HostId, NodeId, ProjectId, PublishMode, RunStatus, SnapshotId, StepAttemptStatus,
    WorkflowDraft, WorkflowEdge, WorkflowEdgeCondition, WorkflowId, WorkflowNode,
    WorkflowNodeConfig, WorkflowNodeKind, WorkflowPosition, WorkflowTemplateId,
    WorkflowTriggerConfig, WorkspaceCopy, WorkspaceCopyId, WorkspaceEntryMode, WorkspaceKind,
};
use helm_host::approvals::ApprovalWaiters;
use helm_host::executor::{RunControls, WorkflowExecutor};
use helm_host::store::{now_ms, HostStore};
use helm_sync::manifest::ScanOptions;
use helm_sync::snapshot::FileSnapshotLedger;

static TMP_COUNTER: AtomicU64 = AtomicU64::new(1);

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
            % 1_000_000;
        let id = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "helm-exec-{}-{}-{ts}-{id}",
            &tag[..tag.len().min(8)],
            std::process::id()
        ));
        fs::create_dir_all(&path).expect("create test temp directory");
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

fn node(id: &str, kind: WorkflowNodeKind, config: WorkflowNodeConfig) -> WorkflowNode {
    WorkflowNode {
        id: NodeId::from(id),
        kind,
        title: id.to_owned(),
        position: WorkflowPosition { x: 0.0, y: 0.0 },
        manual_position: Some(false),
        config,
    }
}

fn edge(id: &str, from: &str, to: &str, condition: WorkflowEdgeCondition) -> WorkflowEdge {
    WorkflowEdge {
        id: EdgeId::from(id),
        from: NodeId::from(from),
        to: NodeId::from(to),
        condition,
        max_rework: None,
        label: None,
    }
}

fn trigger() -> WorkflowNode {
    node(
        "trigger",
        WorkflowNodeKind::Trigger,
        WorkflowNodeConfig::Trigger {
            trigger: WorkflowTriggerConfig::default(),
        },
    )
}

fn report(id: &str) -> WorkflowNode {
    node(
        id,
        WorkflowNodeKind::Report,
        WorkflowNodeConfig::Report {
            include_session_link: true,
            include_diff_summary: true,
            preserve_copy_when_unbrought: true,
        },
    )
}

fn workspace_node(source_mode: &str, snapshot_id: Option<SnapshotId>) -> WorkflowNode {
    node(
        "workspace",
        WorkflowNodeKind::Workspace,
        WorkflowNodeConfig::Workspace {
            source_mode: source_mode.to_owned(),
            base_branch: None,
            pinned_commit: None,
            snapshot_id,
            branch_prefix: "helm/".to_owned(),
            repo_ids: Vec::new(),
            create_isolated_worktree: false,
        },
    )
}

fn test_node(id: &str, command: &str) -> WorkflowNode {
    node(
        id,
        WorkflowNodeKind::Test,
        WorkflowNodeConfig::Test {
            automation_id: None,
            script_name: format!("{id} test"),
            command: command.to_owned(),
            script_digest: Some(format!("sha256:{}", sha256_hex(command.as_bytes()))),
            trusted: true,
            params: None,
            timeout_minutes: 1,
            retries: 0,
            write_repo_ids: Some(Vec::new()),
            isolated_copy_key: None,
        },
    )
}

fn draft(
    workflow_id: &str,
    host_id: HostId,
    workspace_copy_id: Option<WorkspaceCopyId>,
    no_git_mode: bool,
    nodes: Vec<WorkflowNode>,
    edges: Vec<WorkflowEdge>,
) -> WorkflowDraft {
    WorkflowDraft {
        workflow_id: WorkflowId::from(workflow_id),
        name: workflow_id.to_owned(),
        description: String::new(),
        host_id,
        project_id: None,
        workspace_copy_id,
        template_id: Some(WorkflowTemplateId::Blank),
        no_git_mode,
        trigger: WorkflowTriggerConfig::default(),
        publish_mode: PublishMode::KeepChanges,
        publish_scope: Default::default(),
        nodes,
        edges,
        draft_revision: 1,
        published_version_id: None,
        updated_at_ms: now_ms(),
    }
}

fn store_at(tmp: &TempDir) -> HostStore {
    HostStore::open(&tmp.path().join("state")).expect("open host store")
}

fn save_and_publish(store: &HostStore, draft: WorkflowDraft) -> WorkflowDraft {
    let workflow_id = draft.workflow_id.clone();
    let saved = store.save_workflow_draft(draft).expect("save draft");
    store
        .publish_workflow_version(&workflow_id, saved.draft.draft_revision, None, true)
        .expect("publish workflow");
    saved.draft
}

fn executor(store: HostStore) -> WorkflowExecutor {
    WorkflowExecutor::new(store, ApprovalWaiters::default(), RunControls::default())
}

async fn start_and_wait(
    store: &HostStore,
    executor: &WorkflowExecutor,
    workflow_id: WorkflowId,
    request_id: &str,
    dry_run: bool,
) -> helm_core::protocol::RunReport {
    let (summary, _) = executor
        .start_run(
            &helm_core::protocol::RunWorkflowRequest {
                request_id: helm_core::protocol::RequestId::from(request_id),
                workflow_id,
                dry_run: Some(dry_run),
            },
            "manual",
            None,
        )
        .await
        .expect("start workflow run");
    for _ in 0..300 {
        if let Some(report) = store.get_run_report(&summary.run_id).unwrap() {
            if matches!(
                report.summary.status,
                RunStatus::Succeeded
                    | RunStatus::Failed
                    | RunStatus::PartialSuccess
                    | RunStatus::Cancelled
            ) {
                return report;
            }
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("workflow run did not reach a terminal status");
}

#[tokio::test]
async fn dry_run_uses_the_current_draft_when_a_published_version_exists() {
    let tmp = TempDir::new("dryrun");
    let store = store_at(&tmp);
    let host_id = store.host_meta().unwrap().host_id;
    let workflow_id = WorkflowId::from("wf-draft-preflight");
    let published = draft(
        workflow_id.as_str(),
        host_id.clone(),
        None,
        false,
        vec![trigger(), report("report")],
        vec![edge(
            "start-report",
            "trigger",
            "report",
            WorkflowEdgeCondition::OnSuccess,
        )],
    );
    save_and_publish(&store, published);

    let mut current_draft = store.get_workflow(&workflow_id).unwrap().unwrap().draft;
    current_draft
        .nodes
        .retain(|node| node.kind != WorkflowNodeKind::Trigger);
    store.save_workflow_draft(current_draft).unwrap();

    let executor = executor(store.clone());
    let report = start_and_wait(&store, &executor, workflow_id, "dryrun-current-draft", true).await;
    assert_eq!(report.summary.status, RunStatus::Failed);
    assert!(report
        .summary
        .workflow_version_id
        .as_str()
        .starts_with("draft-r"));
    assert!(report.summary.summary.contains("起点触发"));
}

#[tokio::test]
async fn failure_route_cannot_reach_commit_after_a_report_step() {
    let tmp = TempDir::new("fail-route");
    let store = store_at(&tmp);
    let host_id = store.host_meta().unwrap().host_id;
    let source = tmp.path().join("source");
    fs::create_dir_all(&source).unwrap();
    fs::write(source.join("input.txt"), "seed\n").unwrap();
    let ledger = FileSnapshotLedger::open(store.state_dir().join("snapshots")).unwrap();
    let snapshot = ledger
        .capture_snapshot(&source, "seed", &ScanOptions::default())
        .unwrap()
        .snapshot_id;
    let workspace = workspace_node("uploadedSnapshot", Some(snapshot));
    let mut failed_test = test_node("test", "exit 7");
    if let WorkflowNodeConfig::Test { script_digest, .. } = &mut failed_test.config {
        *script_digest = Some(format!("sha256:{}", sha256_hex(b"exit 7")));
    }
    let commit = node(
        "commit",
        WorkflowNodeKind::Commit,
        WorkflowNodeConfig::Commit {
            generate_message: false,
            commit_agent: "codex".to_owned(),
            commit_language: "en".to_owned(),
            commit_custom_language: None,
            commit_instructions: None,
            per_repo: true,
            freeze_tested_tree: false,
        },
    );
    let draft = draft(
        "wf-failure-route",
        host_id,
        None,
        false,
        vec![
            trigger(),
            workspace,
            failed_test,
            report("failure-report"),
            commit,
        ],
        vec![
            edge(
                "e1",
                "trigger",
                "workspace",
                WorkflowEdgeCondition::OnSuccess,
            ),
            edge("e2", "workspace", "test", WorkflowEdgeCondition::OnSuccess),
            edge(
                "e3",
                "test",
                "failure-report",
                WorkflowEdgeCondition::OnFailure,
            ),
            edge(
                "e4",
                "failure-report",
                "commit",
                WorkflowEdgeCondition::OnSuccess,
            ),
        ],
    );
    save_and_publish(&store, draft);

    let executor = executor(store.clone());
    let report = start_and_wait(
        &store,
        &executor,
        WorkflowId::from("wf-failure-route"),
        "failure-route-run",
        false,
    )
    .await;
    assert_eq!(report.summary.status, RunStatus::Failed);
    assert!(report.step_attempts.iter().any(|step| {
        step.node_id.as_str() == "failure-report" && step.status == StepAttemptStatus::Succeeded
    }));
    assert!(!report
        .step_attempts
        .iter()
        .any(|step| step.node_id.as_str() == "commit"));
}

#[tokio::test]
async fn keep_changes_policy_skips_commit_without_failing_the_run() {
    let tmp = TempDir::new("keep-changes");
    let store = store_at(&tmp);
    let host_id = store.host_meta().unwrap().host_id;
    let source = tmp.path().join("source");
    fs::create_dir_all(&source).unwrap();
    fs::write(source.join("input.txt"), "seed\n").unwrap();
    let ledger = FileSnapshotLedger::open(store.state_dir().join("snapshots")).unwrap();
    let snapshot = ledger
        .capture_snapshot(&source, "keep-changes-seed", &ScanOptions::default())
        .unwrap()
        .snapshot_id;
    let commit = node(
        "commit",
        WorkflowNodeKind::Commit,
        WorkflowNodeConfig::Commit {
            generate_message: false,
            commit_agent: "codex".to_owned(),
            commit_language: "en".to_owned(),
            commit_custom_language: None,
            commit_instructions: None,
            per_repo: true,
            freeze_tested_tree: false,
        },
    );
    let draft = draft(
        "wf-keep-changes",
        host_id,
        None,
        false,
        vec![
            trigger(),
            workspace_node("uploadedSnapshot", Some(snapshot)),
            commit,
        ],
        vec![
            edge(
                "e1",
                "trigger",
                "workspace",
                WorkflowEdgeCondition::OnSuccess,
            ),
            edge(
                "e2",
                "workspace",
                "commit",
                WorkflowEdgeCondition::OnSuccess,
            ),
        ],
    );
    save_and_publish(&store, draft);

    let executor = executor(store.clone());
    let report = start_and_wait(
        &store,
        &executor,
        WorkflowId::from("wf-keep-changes"),
        "keep-changes-run",
        false,
    )
    .await;
    assert_eq!(report.summary.status, RunStatus::Succeeded);
    let commit_step = report
        .step_attempts
        .iter()
        .find(|step| step.node_id.as_str() == "commit")
        .expect("commit step was attempted");
    assert_eq!(commit_step.status, StepAttemptStatus::Succeeded);
    assert!(commit_step
        .summary
        .as_deref()
        .is_some_and(|summary| summary.contains("保留改动")));
    assert!(report.repos.iter().all(|repo| repo.commit_hash.is_none()));
}

#[tokio::test]
async fn parallel_routes_by_step_result_and_waits_for_one_join() {
    let tmp = TempDir::new("parallel-route");
    let store = store_at(&tmp);
    let host_id = store.host_meta().unwrap().host_id;
    let source = tmp.path().join("source");
    fs::create_dir_all(&source).unwrap();
    fs::write(source.join("input.txt"), "seed\n").unwrap();
    let ledger = FileSnapshotLedger::open(store.state_dir().join("snapshots")).unwrap();
    let snapshot = ledger
        .capture_snapshot(&source, "parallel-seed", &ScanOptions::default())
        .unwrap()
        .snapshot_id;
    let draft = draft(
        "wf-parallel-route",
        host_id,
        None,
        false,
        vec![
            trigger(),
            workspace_node("uploadedSnapshot", Some(snapshot)),
            node(
                "parallel",
                WorkflowNodeKind::Parallel,
                WorkflowNodeConfig::Parallel {
                    branch_labels: vec!["first".to_owned(), "second".to_owned()],
                    on_sibling_failure: "letFinish".to_owned(),
                },
            ),
            test_node("first-test", "true"),
            report("wrong-first-edge-report"),
            test_node("second-test", "true"),
            node(
                "join",
                WorkflowNodeKind::Join,
                WorkflowNodeConfig::Join {
                    wait_mode: "allRequired".to_owned(),
                    merge_strategy: "readOnly".to_owned(),
                },
            ),
            report("final-report"),
        ],
        vec![
            edge(
                "e1",
                "trigger",
                "workspace",
                WorkflowEdgeCondition::OnSuccess,
            ),
            edge(
                "e2",
                "workspace",
                "parallel",
                WorkflowEdgeCondition::OnSuccess,
            ),
            edge(
                "e3",
                "parallel",
                "first-test",
                WorkflowEdgeCondition::Always,
            ),
            edge(
                "e4",
                "parallel",
                "second-test",
                WorkflowEdgeCondition::Always,
            ),
            // Deliberately put the failure edge first. A passing test must take OnSuccess.
            edge(
                "e5",
                "first-test",
                "wrong-first-edge-report",
                WorkflowEdgeCondition::OnFailure,
            ),
            edge("e6", "first-test", "join", WorkflowEdgeCondition::OnSuccess),
            edge("e7", "second-test", "join", WorkflowEdgeCondition::Always),
            edge(
                "e8",
                "join",
                "final-report",
                WorkflowEdgeCondition::OnSuccess,
            ),
        ],
    );
    save_and_publish(&store, draft);

    let executor = executor(store.clone());
    let report = start_and_wait(
        &store,
        &executor,
        WorkflowId::from("wf-parallel-route"),
        "parallel-route-run",
        false,
    )
    .await;
    assert_eq!(report.summary.status, RunStatus::Succeeded, "{report:?}");
    assert!(report
        .step_attempts
        .iter()
        .any(|step| step.node_id.as_str() == "first-test"));
    assert!(report
        .step_attempts
        .iter()
        .any(|step| step.node_id.as_str() == "second-test"));
    assert!(!report
        .step_attempts
        .iter()
        .any(|step| step.node_id.as_str() == "wrong-first-edge-report"));
    assert!(report.step_attempts.iter().any(|step| {
        step.node_id.as_str() == "join" && step.status == StepAttemptStatus::Succeeded
    }));
}

#[tokio::test]
async fn remote_directory_run_uses_fresh_current_contents_in_an_isolated_copy() {
    let tmp = TempDir::new("remote-dir");
    let store = store_at(&tmp);
    let meta = store.host_meta().unwrap();
    let old_source = tmp.path().join("old-source");
    fs::create_dir_all(&old_source).unwrap();
    fs::write(old_source.join("marker.txt"), "old snapshot\n").unwrap();
    let ledger = FileSnapshotLedger::open(store.state_dir().join("snapshots")).unwrap();
    let old_snapshot = ledger
        .capture_snapshot(&old_source, "old-source", &ScanOptions::default())
        .unwrap()
        .snapshot_id;

    let remote_source = tmp.path().join("remote-source");
    fs::create_dir_all(&remote_source).unwrap();
    fs::write(
        remote_source.join("marker.txt"),
        "current server contents\n",
    )
    .unwrap();
    let now = now_ms();
    let workspace_id = WorkspaceCopyId::from("ws-remote-dir");
    store
        .save_workspace(&WorkspaceCopy {
            workspace_copy_id: workspace_id.clone(),
            project_id: ProjectId::from("project-remote-dir"),
            project_name: "Remote directory fixture".to_owned(),
            task_title: "Current directory snapshot".to_owned(),
            host_id: meta.host_id.clone(),
            host_label: meta.label,
            entry_mode: WorkspaceEntryMode::OpenRemoteDir,
            kind: WorkspaceKind::PlainFolder,
            is_git: false,
            local_root_path: None,
            remote_project_root: remote_source.to_string_lossy().into_owned(),
            remote_task_path: remote_source.to_string_lossy().into_owned(),
            origin_label: "remote folder".to_owned(),
            origin_snapshot_id: Some(old_snapshot.clone()),
            origin_timestamp_ms: now,
            repos: Vec::new(),
            active_write_run_id: None,
            input_pinned: false,
            has_unbrought_changes: false,
            last_synced_at_ms: None,
            created_at_ms: now,
            updated_at_ms: now,
        })
        .unwrap();
    let draft = draft(
        "wf-remote-current",
        meta.host_id,
        Some(workspace_id),
        true,
        vec![
            trigger(),
            workspace_node("remoteDir", None),
            report("report"),
        ],
        vec![
            edge(
                "e1",
                "trigger",
                "workspace",
                WorkflowEdgeCondition::OnSuccess,
            ),
            edge(
                "e2",
                "workspace",
                "report",
                WorkflowEdgeCondition::OnSuccess,
            ),
        ],
    );
    save_and_publish(&store, draft);

    let executor = executor(store.clone());
    let report = start_and_wait(
        &store,
        &executor,
        WorkflowId::from("wf-remote-current"),
        "remote-current-run",
        false,
    )
    .await;
    assert_eq!(report.summary.status, RunStatus::Succeeded, "{report:?}");
    assert_ne!(report.start_snapshot_id, Some(old_snapshot));
    let task_copy = store
        .state_dir()
        .join("tasks")
        .join(report.summary.run_id.as_str())
        .join("marker.txt");
    assert_eq!(
        fs::read_to_string(task_copy).unwrap(),
        "current server contents\n"
    );
    assert_eq!(
        fs::read_to_string(remote_source.join("marker.txt")).unwrap(),
        "current server contents\n"
    );
}

#[tokio::test]
async fn parallel_without_a_join_is_failed_instead_of_empty_success() {
    let tmp = TempDir::new("empty-parallel");
    let store = store_at(&tmp);
    let host_id = store.host_meta().unwrap().host_id;
    let draft = draft(
        "wf-empty-parallel",
        host_id,
        None,
        false,
        vec![
            trigger(),
            node(
                "parallel",
                WorkflowNodeKind::Parallel,
                WorkflowNodeConfig::Parallel {
                    branch_labels: Vec::new(),
                    on_sibling_failure: "letFinish".to_owned(),
                },
            ),
        ],
        vec![edge(
            "e1",
            "trigger",
            "parallel",
            WorkflowEdgeCondition::OnSuccess,
        )],
    );
    save_and_publish(&store, draft);

    let executor = executor(store.clone());
    let report = start_and_wait(
        &store,
        &executor,
        WorkflowId::from("wf-empty-parallel"),
        "empty-parallel-run",
        false,
    )
    .await;
    assert_eq!(report.summary.status, RunStatus::Failed);
    assert!(report.summary.summary.contains("空操作"));
}

#[tokio::test]
async fn required_parallel_failure_cancels_running_sibling_and_routes_to_failure() {
    let tmp = TempDir::new("parallel-cancel");
    let store = store_at(&tmp);
    let host_id = store.host_meta().unwrap().host_id;
    let source = tmp.path().join("source");
    fs::create_dir_all(&source).unwrap();
    fs::write(source.join("input.txt"), "seed\n").unwrap();
    let ledger = FileSnapshotLedger::open(store.state_dir().join("snapshots")).unwrap();
    let snapshot = ledger
        .capture_snapshot(&source, "parallel-cancel-seed", &ScanOptions::default())
        .unwrap()
        .snapshot_id;
    let mut failing_test = test_node("failing-test", "sleep 0.2; exit 3");
    let mut slow_test = test_node("slow-test", "echo started > slow-started.txt; sleep 10");
    if let WorkflowNodeConfig::Test { script_digest, .. } = &mut failing_test.config {
        *script_digest = Some(format!("sha256:{}", sha256_hex(b"sleep 0.2; exit 3")));
    }
    if let WorkflowNodeConfig::Test { script_digest, .. } = &mut slow_test.config {
        *script_digest = Some(format!(
            "sha256:{}",
            sha256_hex(b"echo started > slow-started.txt; sleep 10")
        ));
    }
    let draft = draft(
        "wf-parallel-cancel",
        host_id,
        None,
        false,
        vec![
            trigger(),
            workspace_node("uploadedSnapshot", Some(snapshot)),
            node(
                "parallel",
                WorkflowNodeKind::Parallel,
                WorkflowNodeConfig::Parallel {
                    branch_labels: vec!["fails".to_owned(), "slow".to_owned()],
                    on_sibling_failure: "cancelSiblings".to_owned(),
                },
            ),
            failing_test,
            slow_test,
            node(
                "join",
                WorkflowNodeKind::Join,
                WorkflowNodeConfig::Join {
                    wait_mode: "allRequired".to_owned(),
                    merge_strategy: "readOnly".to_owned(),
                },
            ),
            report("failure-report"),
            report("success-report"),
        ],
        vec![
            edge(
                "e1",
                "trigger",
                "workspace",
                WorkflowEdgeCondition::OnSuccess,
            ),
            edge(
                "e2",
                "workspace",
                "parallel",
                WorkflowEdgeCondition::OnSuccess,
            ),
            edge(
                "e3",
                "parallel",
                "failing-test",
                WorkflowEdgeCondition::Always,
            ),
            edge("e4", "parallel", "slow-test", WorkflowEdgeCondition::Always),
            edge(
                "e5",
                "failing-test",
                "join",
                WorkflowEdgeCondition::OnFailure,
            ),
            edge("e6", "slow-test", "join", WorkflowEdgeCondition::OnSuccess),
            edge(
                "e7",
                "join",
                "failure-report",
                WorkflowEdgeCondition::OnFailure,
            ),
            edge(
                "e8",
                "join",
                "success-report",
                WorkflowEdgeCondition::OnSuccess,
            ),
        ],
    );
    save_and_publish(&store, draft);

    let executor = executor(store.clone());
    let started_at = std::time::Instant::now();
    let report = start_and_wait(
        &store,
        &executor,
        WorkflowId::from("wf-parallel-cancel"),
        "parallel-cancel-run",
        false,
    )
    .await;
    assert_eq!(report.summary.status, RunStatus::Failed, "{report:?}");
    assert!(started_at.elapsed() < Duration::from_secs(4));
    assert!(report.step_attempts.iter().any(|step| {
        step.node_id.as_str() == "slow-test" && step.status == StepAttemptStatus::Cancelled
    }));
    assert!(report
        .step_attempts
        .iter()
        .any(|step| step.node_id.as_str() == "failure-report"));
    assert!(!report
        .step_attempts
        .iter()
        .any(|step| step.node_id.as_str() == "success-report"));
}

#[tokio::test]
async fn user_cancel_interrupts_a_running_parallel_test() {
    let tmp = TempDir::new("parallel-user-cancel");
    let store = store_at(&tmp);
    let host_id = store.host_meta().unwrap().host_id;
    let source = tmp.path().join("source");
    fs::create_dir_all(&source).unwrap();
    fs::write(source.join("input.txt"), "seed\n").unwrap();
    let ledger = FileSnapshotLedger::open(store.state_dir().join("snapshots")).unwrap();
    let snapshot = ledger
        .capture_snapshot(
            &source,
            "parallel-user-cancel-seed",
            &ScanOptions::default(),
        )
        .unwrap()
        .snapshot_id;
    let mut slow_test = test_node("slow-test", "echo started > slow-started.txt; sleep 10");
    if let WorkflowNodeConfig::Test { script_digest, .. } = &mut slow_test.config {
        *script_digest = Some(format!(
            "sha256:{}",
            sha256_hex(b"echo started > slow-started.txt; sleep 10")
        ));
    }
    let draft = draft(
        "wf-parallel-user-cancel",
        host_id,
        None,
        false,
        vec![
            trigger(),
            workspace_node("uploadedSnapshot", Some(snapshot)),
            node(
                "parallel",
                WorkflowNodeKind::Parallel,
                WorkflowNodeConfig::Parallel {
                    branch_labels: vec!["slow".to_owned()],
                    on_sibling_failure: "letFinish".to_owned(),
                },
            ),
            slow_test,
            node(
                "join",
                WorkflowNodeKind::Join,
                WorkflowNodeConfig::Join {
                    wait_mode: "allRequired".to_owned(),
                    merge_strategy: "readOnly".to_owned(),
                },
            ),
            report("report"),
        ],
        vec![
            edge(
                "e1",
                "trigger",
                "workspace",
                WorkflowEdgeCondition::OnSuccess,
            ),
            edge(
                "e2",
                "workspace",
                "parallel",
                WorkflowEdgeCondition::OnSuccess,
            ),
            edge("e3", "parallel", "slow-test", WorkflowEdgeCondition::Always),
            edge("e4", "slow-test", "join", WorkflowEdgeCondition::OnSuccess),
            edge("e5", "join", "report", WorkflowEdgeCondition::OnSuccess),
        ],
    );
    save_and_publish(&store, draft);

    let executor = executor(store.clone());
    let (summary, _) = executor
        .start_run(
            &helm_core::protocol::RunWorkflowRequest {
                request_id: helm_core::protocol::RequestId::from("parallel-user-cancel-start"),
                workflow_id: WorkflowId::from("wf-parallel-user-cancel"),
                dry_run: Some(false),
            },
            "manual",
            None,
        )
        .await
        .expect("start cancellable parallel run");
    let started_marker = store
        .state_dir()
        .join("tasks")
        .join(summary.run_id.as_str())
        .join("slow-started.txt");
    for _ in 0..200 {
        if started_marker.is_file() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(started_marker.is_file(), "parallel test did not start");

    let receipt = executor
        .cancel_run(
            &helm_core::protocol::RequestId::from("parallel-user-cancel-request"),
            &summary.run_id,
        )
        .unwrap();
    assert_eq!(
        receipt.status,
        helm_core::protocol::RequestReceiptStatus::Confirmed
    );
    let mut final_report = None;
    for _ in 0..300 {
        if let Some(report) = store.get_run_report(&summary.run_id).unwrap() {
            if matches!(
                report.summary.status,
                RunStatus::Succeeded
                    | RunStatus::Failed
                    | RunStatus::PartialSuccess
                    | RunStatus::Cancelled
            ) {
                final_report = Some(report);
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let report = final_report.expect("cancelled run did not reach a terminal status");
    assert_eq!(report.summary.status, RunStatus::Cancelled, "{report:?}");
    assert!(report.step_attempts.iter().any(|step| {
        step.node_id.as_str() == "slow-test" && step.status == StepAttemptStatus::Cancelled
    }));
}

#[tokio::test]
async fn parallel_cancel_others_policy_cancels_running_sibling() {
    let tmp = TempDir::new("cancel-others");
    let store = store_at(&tmp);
    let host_id = store.host_meta().unwrap().host_id;
    let source = tmp.path().join("source");
    fs::create_dir_all(&source).unwrap();
    fs::write(source.join("README.md"), "seed\n").unwrap();
    let snapshot = FileSnapshotLedger::open(store.state_dir().join("snapshots"))
        .unwrap()
        .capture_snapshot(&source, "cancel-others-seed", &ScanOptions::default())
        .unwrap()
        .snapshot_id;

    let draft = draft(
        "wf-cancel-others",
        host_id,
        None,
        false,
        vec![
            trigger(),
            workspace_node("uploadedSnapshot", Some(snapshot)),
            node(
                "parallel",
                WorkflowNodeKind::Parallel,
                WorkflowNodeConfig::Parallel {
                    branch_labels: vec!["fail".to_owned(), "slow".to_owned()],
                    on_sibling_failure: "cancelOthers".to_owned(),
                },
            ),
            test_node("fail-fast", "sleep 0.1; exit 1"),
            test_node("slow-sibling", "sleep 10"),
            node(
                "join",
                WorkflowNodeKind::Join,
                WorkflowNodeConfig::Join {
                    wait_mode: "allRequired".to_owned(),
                    merge_strategy: "readOnly".to_owned(),
                },
            ),
            report("report"),
        ],
        vec![
            edge("e1", "trigger", "workspace", WorkflowEdgeCondition::OnSuccess),
            edge("e2", "workspace", "parallel", WorkflowEdgeCondition::OnSuccess),
            edge("e3", "parallel", "fail-fast", WorkflowEdgeCondition::Always),
            edge("e4", "parallel", "slow-sibling", WorkflowEdgeCondition::Always),
            edge("e5", "fail-fast", "join", WorkflowEdgeCondition::OnSuccess),
            edge("e6", "fail-fast", "join", WorkflowEdgeCondition::OnFailure),
            edge("e7", "slow-sibling", "join", WorkflowEdgeCondition::OnSuccess),
            edge("e8", "join", "report", WorkflowEdgeCondition::OnFailure),
        ],
    );
    save_and_publish(&store, draft);

    let started = std::time::Instant::now();
    let report = start_and_wait(
        &store,
        &executor(store.clone()),
        WorkflowId::from("wf-cancel-others"),
        "req-cancel-others",
        false,
    )
    .await;
    assert!(started.elapsed() < Duration::from_secs(4), "slow sibling was not cancelled promptly");
    assert_eq!(report.summary.status, RunStatus::Failed);
    assert!(report.step_attempts.iter().any(|s| {
        s.node_id.as_str() == "slow-sibling" && s.status == StepAttemptStatus::Cancelled
    }));
}

#[tokio::test]
async fn test_node_retries_flaky_command_before_failing() {
    let tmp = TempDir::new("test-retries");
    let store = store_at(&tmp);
    let host_id = store.host_meta().unwrap().host_id;
    let source = tmp.path().join("source");
    fs::create_dir_all(&source).unwrap();
    fs::write(source.join("README.md"), "seed\n").unwrap();
    let snapshot = FileSnapshotLedger::open(store.state_dir().join("snapshots"))
        .unwrap()
        .capture_snapshot(&source, "retry-seed", &ScanOptions::default())
        .unwrap()
        .snapshot_id;

    let cmd = "if [ -f .attempt1 ]; then exit 0; else touch .attempt1; exit 1; fi";
    let mut flaky = test_node("flaky-test", cmd);
    if let WorkflowNodeConfig::Test { retries, .. } = &mut flaky.config {
        *retries = 1;
    }

    let draft = draft(
        "wf-test-retries",
        host_id,
        None,
        true,
        vec![
            trigger(),
            workspace_node("uploadedSnapshot", Some(snapshot)),
            flaky,
            report("report"),
        ],
        vec![
            edge("e1", "trigger", "workspace", WorkflowEdgeCondition::Always),
            edge("e2", "workspace", "flaky-test", WorkflowEdgeCondition::OnSuccess),
            edge("e3", "flaky-test", "report", WorkflowEdgeCondition::OnSuccess),
        ],
    );
    save_and_publish(&store, draft);

    let report = start_and_wait(
        &store,
        &executor(store.clone()),
        WorkflowId::from("wf-test-retries"),
        "req-test-retries",
        false,
    )
    .await;
    assert_eq!(report.summary.status, RunStatus::Succeeded, "{report:?}");
}

#[tokio::test]
async fn review_rework_exhausted_can_await_approval_and_continue() {
    let tmp = TempDir::new("review-await");
    let store = store_at(&tmp);
    let host_id = store.host_meta().unwrap().host_id;
    let source = tmp.path().join("source");
    fs::create_dir_all(&source).unwrap();
    fs::write(source.join("README.md"), "seed\n").unwrap();
    let snapshot = FileSnapshotLedger::open(store.state_dir().join("snapshots"))
        .unwrap()
        .capture_snapshot(&source, "review-await-seed", &ScanOptions::default())
        .unwrap()
        .snapshot_id;

    let fake_codex = tmp.path().join("fake-codex.sh");
    fs::write(&fake_codex, "#!/bin/sh\necho 'CHANGES_REQUESTED: need manual override'\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&fake_codex, fs::Permissions::from_mode(0o755)).unwrap();
    }
    store
        .save_agent_pref(&helm_host::store::StoredAgentPreference {
            scope_key: "host".to_owned(),
            agent: "codex".to_owned(),
            bin_path: Some(fake_codex.to_string_lossy().into_owned()),
            model: None,
            effort: None,
            permission_mode: helm_core::protocol::RemotePermissionMode::AcceptEdits,
            commit_gen_model: None,
            commit_gen_effort: None,
            guard_required: false,
            revision: String::new(),
            updated_at_ms: now_ms(),
        })
        .unwrap();

    let review = node(
        "review",
        WorkflowNodeKind::Review,
        WorkflowNodeConfig::Review {
            reviewer: "agent".to_owned(),
            agent: Some("codex".to_owned()),
            instructions: "check code".to_owned(),
            pass_feedback_on_rework: false,
            max_rework: 0,
            on_rework_exhausted: "awaitApproval".to_owned(),
        },
    );
    let draft = draft(
        "wf-review-await",
        host_id,
        None,
        true,
        vec![
            trigger(),
            workspace_node("uploadedSnapshot", Some(snapshot)),
            review,
            report("report"),
        ],
        vec![
            edge("e1", "trigger", "workspace", WorkflowEdgeCondition::Always),
            edge("e2", "workspace", "review", WorkflowEdgeCondition::OnSuccess),
            edge("e3", "review", "report", WorkflowEdgeCondition::OnApproved),
        ],
    );
    save_and_publish(&store, draft);

    let waiters = ApprovalWaiters::default();
    let exec = WorkflowExecutor::new(store.clone(), waiters.clone(), RunControls::default());
    let (summary, _) = exec
        .start_run(
            &helm_core::protocol::RunWorkflowRequest {
                request_id: helm_core::protocol::RequestId::from("req-review-await"),
                workflow_id: WorkflowId::from("wf-review-await"),
                dry_run: Some(false),
            },
            "manual",
            None,
        )
        .await
        .unwrap();

    // Wait for pending approval created upon rework exhaustion.
    let mut pending = None;
    for _ in 0..200 {
        let list = store
            .list_approvals(Some(helm_core::protocol::ApprovalStatus::Pending))
            .unwrap();
        if let Some(a) = list.into_iter().find(|a| a.run_id == summary.run_id) {
            pending = Some(a);
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    let approval = pending.expect("review exhaustion should create pending approval");

    let res = helm_host::approvals::respond_to_approval(
        &store,
        &waiters,
        &helm_core::protocol::ApprovalResponseRequest {
            request_id: helm_core::protocol::RequestId::from("req-review-approve"),
            approval_id: approval.approval_id.clone(),
            decision: "approveOnce".to_owned(),
            expected_staleness: approval.staleness.clone(),
            params: None,
            note: None,
        },
        None,
    )
    .unwrap();
    assert!(res.rejected_reason.is_none());

    let mut final_report = None;
    for _ in 0..200 {
        if let Some(rep) = store.get_run_report(&summary.run_id).unwrap() {
            if matches!(rep.summary.status, RunStatus::Succeeded | RunStatus::Failed) {
                final_report = Some(rep);
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    let final_report = final_report.expect("run should finish after approval");
    assert_eq!(final_report.summary.status, RunStatus::Succeeded, "{final_report:?}");
}
