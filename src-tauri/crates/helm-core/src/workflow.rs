//! Workflow Graph IR templates, static pre-flight validator, plain-language
//! clickable summary generator, and pure-Rust Cron/Schedule + IANA timezone
//! (TZif v1/v2/v3) evaluator.
//!
//! Enforces:
//! - V4 §4.3 rules (start/reachability, bounded rework loops, no commit/push in
//!   rework loops, parallel write conflict detection, non-bypassable test/commit
//!   gates before auto-push).
//! - AGENTS.md §4.7 (Antigravity banned in background workflows & commit-msg).
//! - Decision #10 (overnight template defaults to `commitAwaitReview`;
//!   single-user hosts disable `autoPushNewBranch` unless explicitly opted in).

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs;
use std::path::Path;

use chrono::{Datelike, NaiveDate, NaiveDateTime, NaiveTime, TimeZone, Timelike, Utc};

use crate::protocol::{
    CloudHost, CoreError, EdgeId, HostId, IsolationMode, MisfirePolicy, NodeId, OverlapPolicy,
    PreflightDiagnostic, PreflightQuickFix, ProjectId, PublishAuthScope, PublishMode,
    RemotePermissionMode, RepoId, WorkflowDraft, WorkflowEdge, WorkflowEdgeCondition, WorkflowId,
    WorkflowNode, WorkflowNodeConfig, WorkflowNodeKind, WorkflowPosition, WorkflowSummarySegment,
    WorkflowTemplateId, WorkflowTriggerConfig, WorkflowValidationResult, WorkspaceCopyId,
};

// ---------------------------------------------------------------------------
// 1. Built-in Workflow Templates (4 templates + No-Git adaptation)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct TemplateOptions {
    pub workflow_id: WorkflowId,
    pub host_id: HostId,
    pub project_id: Option<ProjectId>,
    pub workspace_copy_id: Option<WorkspaceCopyId>,
    pub no_git_mode: bool,
    pub name: Option<String>,
    pub timezone: Option<String>,
    pub repo_ids: Vec<RepoId>,
    pub now_ms: u64,
}

pub fn build_template(template_id: WorkflowTemplateId, opts: TemplateOptions) -> WorkflowDraft {
    let no_git = opts.no_git_mode || template_id == WorkflowTemplateId::FolderProcess;
    let tz = opts.timezone.unwrap_or_else(|| "Asia/Shanghai".to_owned());
    let default_name = match template_id {
        WorkflowTemplateId::OvernightDev => {
            if no_git {
                "夜间目录开发"
            } else {
                "夜间开发"
            }
        }
        WorkflowTemplateId::ScheduledCheck => "定时检查",
        WorkflowTemplateId::FolderProcess => "目录处理",
        WorkflowTemplateId::Blank => "新建工作流",
    };
    let name = opts
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(default_name)
        .to_owned();

    let trigger = match template_id {
        WorkflowTemplateId::OvernightDev => WorkflowTriggerConfig {
            mode: "daily".to_owned(),
            time: Some("01:00".to_owned()),
            timezone: tz,
            misfire_policy: MisfirePolicy::CatchUpOnce,
            misfire_window_minutes: 60,
            overlap_policy: OverlapPolicy::Skip,
            ..Default::default()
        },
        WorkflowTemplateId::ScheduledCheck => WorkflowTriggerConfig {
            mode: "weekly".to_owned(),
            time: Some("02:00".to_owned()),
            weekdays: Some(vec![1, 2, 3, 4, 5]),
            timezone: tz,
            misfire_policy: MisfirePolicy::Skip,
            misfire_window_minutes: 60,
            overlap_policy: OverlapPolicy::Skip,
            ..Default::default()
        },
        WorkflowTemplateId::FolderProcess | WorkflowTemplateId::Blank => WorkflowTriggerConfig {
            mode: "manual".to_owned(),
            timezone: tz,
            ..Default::default()
        },
    };

    // Decision #10: overnight dev defaults to commitAwaitReview (commit-only, never auto-push
    // until host policy & user explicitly allow autoPushNewBranch).
    let publish_mode = match (template_id, no_git) {
        (WorkflowTemplateId::OvernightDev, false) => PublishMode::CommitAwaitReview,
        _ => PublishMode::KeepChanges,
    };

    let (nodes, edges) = match template_id {
        WorkflowTemplateId::OvernightDev if !no_git => {
            build_overnight_git_graph(&trigger, &opts.repo_ids, publish_mode)
        }
        WorkflowTemplateId::OvernightDev => build_folder_graph(&trigger, &opts.repo_ids),
        WorkflowTemplateId::ScheduledCheck => {
            build_scheduled_check_graph(&trigger, &opts.repo_ids, no_git)
        }
        WorkflowTemplateId::FolderProcess => build_folder_graph(&trigger, &opts.repo_ids),
        WorkflowTemplateId::Blank => build_blank_graph(&trigger, &opts.repo_ids, no_git),
    };

    let publish_scope = PublishAuthScope {
        publish_mode,
        allowed_repo_ids: opts.repo_ids,
        ..Default::default()
    };

    WorkflowDraft {
        workflow_id: opts.workflow_id,
        name,
        description: String::new(),
        host_id: opts.host_id,
        project_id: opts.project_id,
        workspace_copy_id: opts.workspace_copy_id,
        template_id: Some(template_id),
        no_git_mode: no_git,
        trigger,
        publish_mode,
        publish_scope,
        nodes,
        edges,
        draft_revision: 1,
        published_version_id: None,
        updated_at_ms: opts.now_ms,
    }
}

fn node(
    id: &str,
    kind: WorkflowNodeKind,
    title: &str,
    x: f64,
    y: f64,
    config: WorkflowNodeConfig,
) -> WorkflowNode {
    WorkflowNode {
        id: NodeId::from(id),
        kind,
        title: title.to_owned(),
        position: WorkflowPosition { x, y },
        manual_position: Some(false),
        config,
    }
}

fn edge(
    id: &str,
    from: &str,
    to: &str,
    condition: WorkflowEdgeCondition,
    label: Option<&str>,
    max_rework: Option<u32>,
) -> WorkflowEdge {
    WorkflowEdge {
        id: EdgeId::from(id),
        from: NodeId::from(from),
        to: NodeId::from(to),
        condition,
        label: label.map(str::to_owned),
        max_rework,
    }
}

fn build_overnight_git_graph(
    trigger: &WorkflowTriggerConfig,
    repo_ids: &[RepoId],
    publish_mode: PublishMode,
) -> (Vec<WorkflowNode>, Vec<WorkflowEdge>) {
    let nodes = vec![
        node(
            "n_trigger",
            WorkflowNodeKind::Trigger,
            "定时或手动触发",
            280.0,
            40.0,
            WorkflowNodeConfig::Trigger {
                trigger: trigger.clone(),
            },
        ),
        node(
            "n_workspace",
            WorkflowNodeKind::Workspace,
            "创建独立任务空间",
            280.0,
            170.0,
            WorkflowNodeConfig::Workspace {
                source_mode: "gitBranch".to_owned(),
                base_branch: Some("origin/main".to_owned()),
                pinned_commit: None,
                snapshot_id: None,
                branch_prefix: "helm/".to_owned(),
                repo_ids: repo_ids.to_vec(),
                create_isolated_worktree: true,
            },
        ),
        node(
            "n_agent",
            WorkflowNodeKind::Agent,
            "Codex 开发实现",
            280.0,
            300.0,
            WorkflowNodeConfig::Agent {
                agent: "codex".to_owned(),
                prompt: "根据任务需求完成代码修改并补充回归测试".to_owned(),
                model: None,
                effort: Some("high".to_owned()),
                permission_mode: RemotePermissionMode::AcceptEdits,
                timeout_minutes: 45,
                wait_for_subagents: true,
                write_repo_ids: Some(repo_ids.to_vec()),
                isolated_copy_key: None,
            },
        ),
        node(
            "n_test",
            WorkflowNodeKind::Test,
            "运行已信任测试脚本",
            280.0,
            430.0,
            WorkflowNodeConfig::Test {
                automation_id: None,
                script_name: "项目测试".to_owned(),
                command: String::new(),
                script_digest: None,
                trusted: false,
                params: None,
                timeout_minutes: 20,
                retries: 0,
                write_repo_ids: None,
                isolated_copy_key: None,
            },
        ),
        node(
            "n_change_check",
            WorkflowNodeKind::ChangeCheck,
            "检查变更与敏感文件",
            280.0,
            560.0,
            WorkflowNodeConfig::ChangeCheck {
                skip_publish_on_no_changes: true,
                scan_secrets: true,
                allowed_path_globs: Vec::new(),
                blocked_path_globs: Vec::new(),
            },
        ),
        node(
            "n_commit",
            WorkflowNodeKind::Commit,
            "生成提交说明并提交",
            280.0,
            690.0,
            WorkflowNodeConfig::Commit {
                generate_message: true,
                commit_agent: "codex".to_owned(),
                commit_language: "auto".to_owned(),
                commit_custom_language: None,
                commit_instructions: None,
                per_repo: true,
                freeze_tested_tree: true,
            },
        ),
        node(
            "n_push",
            WorkflowNodeKind::Push,
            "发布成果",
            280.0,
            820.0,
            WorkflowNodeConfig::Push {
                publish_mode,
                branch_prefix: "helm/".to_owned(),
                create_new_branch_only: true,
                repo_ids: repo_ids.to_vec(),
                trusted_remote_urls: BTreeMap::new(),
                require_tested_tree_match: true,
                allow_local_draft_publish: false,
            },
        ),
        node(
            "n_report",
            WorkflowNodeKind::Report,
            "生成运行报告",
            280.0,
            950.0,
            WorkflowNodeConfig::Report {
                include_session_link: true,
                include_diff_summary: true,
                preserve_copy_when_unbrought: true,
            },
        ),
    ];

    let edges = vec![
        edge("e_1", "n_trigger", "n_workspace", WorkflowEdgeCondition::Always, None, None),
        edge("e_2", "n_workspace", "n_agent", WorkflowEdgeCondition::OnSuccess, None, None),
        edge("e_3", "n_agent", "n_test", WorkflowEdgeCondition::OnSuccess, None, None),
        edge(
            "e_rework",
            "n_test",
            "n_agent",
            WorkflowEdgeCondition::OnRework,
            Some("测试未通过 → 返回修改（最多 2 次）"),
            Some(2),
        ),
        edge(
            "e_test_fail",
            "n_test",
            "n_report",
            WorkflowEdgeCondition::OnFailure,
            Some("耗尽返工 → 保留现场并报告"),
            None,
        ),
        edge("e_4", "n_test", "n_change_check", WorkflowEdgeCondition::OnSuccess, Some("测试通过"), None),
        edge(
            "e_no_changes",
            "n_change_check",
            "n_report",
            WorkflowEdgeCondition::OnNoChanges,
            Some("无变更 → 跳过提交"),
            None,
        ),
        edge("e_5", "n_change_check", "n_commit", WorkflowEdgeCondition::OnChanges, Some("有变更"), None),
        edge("e_6", "n_commit", "n_push", WorkflowEdgeCondition::OnSuccess, None, None),
        edge("e_7", "n_push", "n_report", WorkflowEdgeCondition::Always, None, None),
    ];

    (nodes, edges)
}

fn build_scheduled_check_graph(
    trigger: &WorkflowTriggerConfig,
    repo_ids: &[RepoId],
    no_git: bool,
) -> (Vec<WorkflowNode>, Vec<WorkflowEdge>) {
    let nodes = vec![
        node(
            "n_trigger",
            WorkflowNodeKind::Trigger,
            "定时检查触发",
            280.0,
            40.0,
            WorkflowNodeConfig::Trigger {
                trigger: trigger.clone(),
            },
        ),
        node(
            "n_workspace",
            WorkflowNodeKind::Workspace,
            if no_git { "准备目录快照" } else { "拉取最新代码空间" },
            280.0,
            170.0,
            WorkflowNodeConfig::Workspace {
                source_mode: if no_git { "remoteDir" } else { "gitBranch" }.to_owned(),
                base_branch: if no_git { None } else { Some("origin/main".to_owned()) },
                pinned_commit: None,
                snapshot_id: None,
                branch_prefix: "helm/check-".to_owned(),
                repo_ids: repo_ids.to_vec(),
                create_isolated_worktree: !no_git,
            },
        ),
        node(
            "n_test",
            WorkflowNodeKind::Test,
            "运行巡检脚本",
            280.0,
            300.0,
            WorkflowNodeConfig::Test {
                automation_id: None,
                script_name: "健康检查".to_owned(),
                command: String::new(),
                script_digest: None,
                trusted: false,
                params: None,
                timeout_minutes: 20,
                retries: 0,
                write_repo_ids: None,
                isolated_copy_key: None,
            },
        ),
        node(
            "n_agent",
            WorkflowNodeKind::Agent,
            "Codex 只读分析",
            280.0,
            430.0,
            WorkflowNodeConfig::Agent {
                agent: "codex".to_owned(),
                prompt: "总结本次巡检与测试结果，列出风险点与建议".to_owned(),
                model: None,
                effort: Some("medium".to_owned()),
                permission_mode: RemotePermissionMode::ReadOnly,
                timeout_minutes: 20,
                wait_for_subagents: true,
                write_repo_ids: Some(Vec::new()),
                isolated_copy_key: None,
            },
        ),
        node(
            "n_report",
            WorkflowNodeKind::Report,
            "生成巡检报告",
            280.0,
            560.0,
            WorkflowNodeConfig::Report {
                include_session_link: true,
                include_diff_summary: true,
                preserve_copy_when_unbrought: false,
            },
        ),
    ];

    let edges = vec![
        edge("e_1", "n_trigger", "n_workspace", WorkflowEdgeCondition::Always, None, None),
        edge("e_2", "n_workspace", "n_test", WorkflowEdgeCondition::OnSuccess, None, None),
        edge("e_3", "n_test", "n_agent", WorkflowEdgeCondition::Always, None, None),
        edge("e_4", "n_agent", "n_report", WorkflowEdgeCondition::Always, None, None),
    ];

    (nodes, edges)
}

fn build_folder_graph(
    trigger: &WorkflowTriggerConfig,
    repo_ids: &[RepoId],
) -> (Vec<WorkflowNode>, Vec<WorkflowEdge>) {
    let nodes = vec![
        node(
            "n_trigger",
            WorkflowNodeKind::Trigger,
            "触发目录处理",
            280.0,
            40.0,
            WorkflowNodeConfig::Trigger {
                trigger: trigger.clone(),
            },
        ),
        node(
            "n_workspace",
            WorkflowNodeKind::Workspace,
            "从文件快照创建任务目录",
            280.0,
            170.0,
            WorkflowNodeConfig::Workspace {
                source_mode: "uploadedSnapshot".to_owned(),
                base_branch: None,
                pinned_commit: None,
                snapshot_id: None,
                branch_prefix: String::new(),
                repo_ids: repo_ids.to_vec(),
                create_isolated_worktree: false,
            },
        ),
        node(
            "n_agent",
            WorkflowNodeKind::Agent,
            "Codex 处理目录内容",
            280.0,
            300.0,
            WorkflowNodeConfig::Agent {
                agent: "codex".to_owned(),
                prompt: "处理选中的文件夹内容并保持输出整洁".to_owned(),
                model: None,
                effort: Some("medium".to_owned()),
                permission_mode: RemotePermissionMode::AcceptEdits,
                timeout_minutes: 30,
                wait_for_subagents: true,
                write_repo_ids: Some(repo_ids.to_vec()),
                isolated_copy_key: None,
            },
        ),
        node(
            "n_change_check",
            WorkflowNodeKind::ChangeCheck,
            "对比文件变更",
            280.0,
            430.0,
            WorkflowNodeConfig::ChangeCheck {
                skip_publish_on_no_changes: false,
                scan_secrets: true,
                allowed_path_globs: Vec::new(),
                blocked_path_globs: Vec::new(),
            },
        ),
        node(
            "n_save_snapshot",
            WorkflowNodeKind::SaveSnapshot,
            "保存结果快照",
            280.0,
            560.0,
            WorkflowNodeConfig::SaveSnapshot {
                label_template: "snapshot-{runId}".to_owned(),
                retain_previous_snapshot: true,
            },
        ),
        node(
            "n_report",
            WorkflowNodeKind::Report,
            "生成运行报告",
            280.0,
            690.0,
            WorkflowNodeConfig::Report {
                include_session_link: true,
                include_diff_summary: true,
                preserve_copy_when_unbrought: true,
            },
        ),
    ];

    let edges = vec![
        edge("e_1", "n_trigger", "n_workspace", WorkflowEdgeCondition::Always, None, None),
        edge("e_2", "n_workspace", "n_agent", WorkflowEdgeCondition::OnSuccess, None, None),
        edge("e_3", "n_agent", "n_change_check", WorkflowEdgeCondition::OnSuccess, None, None),
        edge("e_4", "n_change_check", "n_save_snapshot", WorkflowEdgeCondition::Always, None, None),
        edge("e_5", "n_save_snapshot", "n_report", WorkflowEdgeCondition::Always, None, None),
    ];

    (nodes, edges)
}

fn build_blank_graph(
    trigger: &WorkflowTriggerConfig,
    repo_ids: &[RepoId],
    no_git: bool,
) -> (Vec<WorkflowNode>, Vec<WorkflowEdge>) {
    let nodes = vec![
        node(
            "n_trigger",
            WorkflowNodeKind::Trigger,
            "开始触发",
            280.0,
            40.0,
            WorkflowNodeConfig::Trigger {
                trigger: trigger.clone(),
            },
        ),
        node(
            "n_workspace",
            WorkflowNodeKind::Workspace,
            if no_git { "准备目录快照" } else { "准备任务空间" },
            280.0,
            170.0,
            WorkflowNodeConfig::Workspace {
                source_mode: if no_git { "uploadedSnapshot" } else { "gitBranch" }.to_owned(),
                base_branch: if no_git { None } else { Some("origin/main".to_owned()) },
                pinned_commit: None,
                snapshot_id: None,
                branch_prefix: if no_git { String::new() } else { "helm/".to_owned() },
                repo_ids: repo_ids.to_vec(),
                create_isolated_worktree: !no_git,
            },
        ),
        node(
            "n_report",
            WorkflowNodeKind::Report,
            "运行报告",
            280.0,
            300.0,
            WorkflowNodeConfig::Report {
                include_session_link: true,
                include_diff_summary: true,
                preserve_copy_when_unbrought: true,
            },
        ),
    ];
    let edges = vec![
        edge("e_1", "n_trigger", "n_workspace", WorkflowEdgeCondition::Always, None, None),
        edge("e_2", "n_workspace", "n_report", WorkflowEdgeCondition::Always, None, None),
    ];
    (nodes, edges)
}

// ---------------------------------------------------------------------------
// 2. Static Pre-flight Validator
// ---------------------------------------------------------------------------

pub fn validate_workflow(
    draft: &WorkflowDraft,
    host: Option<&CloudHost>,
) -> WorkflowValidationResult {
    let mut diagnostics: Vec<PreflightDiagnostic> = Vec::new();
    let mut diag_seq = 0usize;
    let mut push_diag = |severity: &str,
                         code: &str,
                         node_id: Option<&NodeId>,
                         edge_id: Option<&EdgeId>,
                         message: String,
                         quick_fix: Option<PreflightQuickFix>| {
        diag_seq += 1;
        diagnostics.push(PreflightDiagnostic {
            id: format!("diag-{diag_seq}"),
            severity: severity.to_owned(),
            code: code.to_owned(),
            node_id: node_id.cloned(),
            edge_id: edge_id.cloned(),
            message,
            quick_fix,
        });
    };

    let node_map: HashMap<&str, &WorkflowNode> =
        draft.nodes.iter().map(|n| (n.id.as_str(), n)).collect();

    // 1. Trigger / start node checks.
    let triggers: Vec<&WorkflowNode> = draft
        .nodes
        .iter()
        .filter(|n| n.kind == WorkflowNodeKind::Trigger)
        .collect();
    if triggers.is_empty() {
        push_diag(
            "error",
            "missing_trigger",
            None,
            None,
            "缺少起点触发节点，工作流无法启动".to_owned(),
            None,
        );
    } else if triggers.len() > 1 {
        for extra in &triggers[1..] {
            push_diag(
                "error",
                "multiple_triggers",
                Some(&extra.id),
                None,
                "一个工作流只能包含一个触发起点节点".to_owned(),
                Some(PreflightQuickFix {
                    label: "定位多余起点".to_owned(),
                    action: "focusNode".to_owned(),
                    node_id: Some(extra.id.clone()),
                    edge_id: None,
                }),
            );
        }
    }

    // Validate trigger schedule configuration.
    if let Err(err) = validate_trigger(&draft.trigger) {
        push_diag(
            "error",
            "invalid_trigger_schedule",
            triggers.first().map(|n| &n.id),
            None,
            err.message,
            None,
        );
    }

    // 2. Dangling edges & adjacency maps.
    let mut adj: HashMap<&str, Vec<&WorkflowEdge>> = HashMap::new();
    let mut forward_adj: HashMap<&str, Vec<&WorkflowEdge>> = HashMap::new();
    for e in &draft.edges {
        if !node_map.contains_key(e.from.as_str()) || !node_map.contains_key(e.to.as_str()) {
            push_diag(
                "error",
                "dangling_edge",
                None,
                Some(&e.id),
                format!("连线 {} 指向不存在的节点", e.id),
                None,
            );
            continue;
        }
        adj.entry(e.from.as_str()).or_default().push(e);
        if e.condition != WorkflowEdgeCondition::OnRework {
            forward_adj.entry(e.from.as_str()).or_default().push(e);
        }
    }

    // 3. Reachability from trigger.
    let mut reachable: HashSet<&str> = HashSet::new();
    if let Some(start) = triggers.first() {
        let mut queue = VecDeque::new();
        reachable.insert(start.id.as_str());
        queue.push_back(start.id.as_str());
        while let Some(curr) = queue.pop_front() {
            if let Some(edges) = adj.get(curr) {
                for e in edges {
                    if reachable.insert(e.to.as_str()) {
                        queue.push_back(e.to.as_str());
                    }
                }
            }
        }
        for n in &draft.nodes {
            if !reachable.contains(n.id.as_str()) {
                push_diag(
                    "error",
                    "unreachable_node",
                    Some(&n.id),
                    None,
                    format!("步骤「{}」无法从起点到达", n.title),
                    Some(PreflightQuickFix {
                        label: "定位不可达步骤".to_owned(),
                        action: "focusNode".to_owned(),
                        node_id: Some(n.id.clone()),
                        edge_id: None,
                    }),
                );
            }
        }
    }

    // 4. Per-node validation (missing inputs, Antigravity ban, no-Git mode, trust).
    let mut uses_local_snapshot = false;
    let mut effective_auto_push = draft.publish_mode == PublishMode::AutoPushNewBranch;
    let mut has_push_node = false;

    for n in &draft.nodes {
        if draft.no_git_mode && n.kind.is_git_only() {
            push_diag(
                "error",
                "git_node_in_no_git_mode",
                Some(&n.id),
                None,
                format!("无 Git 目录工作流不能包含「{}」步骤，请改用保存结果快照", n.title),
                Some(PreflightQuickFix {
                    label: "定位节点".to_owned(),
                    action: "focusNode".to_owned(),
                    node_id: Some(n.id.clone()),
                    edge_id: None,
                }),
            );
        }

        match &n.config {
            WorkflowNodeConfig::Workspace {
                source_mode,
                base_branch,
                pinned_commit,
                snapshot_id,
                ..
            } => {
                if source_mode == "uploadedSnapshot" {
                    uses_local_snapshot = true;
                    if snapshot_id.as_ref().is_none_or(crate::protocol::SnapshotId::is_empty) {
                        push_diag(
                            "error",
                            "missing_input_snapshot",
                            Some(&n.id),
                            None,
                            "已选择快照起点，但尚未上传并确认服务器快照版本".to_owned(),
                            Some(PreflightQuickFix {
                                label: "补充输入快照".to_owned(),
                                action: "focusNode".to_owned(),
                                node_id: Some(n.id.clone()),
                                edge_id: None,
                            }),
                        );
                    }
                } else if source_mode == "gitBranch"
                    && !draft.no_git_mode
                    && base_branch.as_deref().map(str::trim).unwrap_or("").is_empty()
                {
                    push_diag(
                        "error",
                        "missing_base_branch",
                        Some(&n.id),
                        None,
                        "请指定起始 Git 分支".to_owned(),
                        None,
                    );
                } else if source_mode == "gitCommit"
                    && !draft.no_git_mode
                    && pinned_commit.as_deref().map(str::trim).unwrap_or("").is_empty()
                {
                    push_diag(
                        "error",
                        "missing_pinned_commit",
                        Some(&n.id),
                        None,
                        "请指定起始提交标识".to_owned(),
                        None,
                    );
                }
            }
            WorkflowNodeConfig::Agent { agent, prompt, .. } => {
                if agent.eq_ignore_ascii_case("antigravity") {
                    push_diag(
                        "error",
                        "antigravity_disallowed",
                        Some(&n.id),
                        None,
                        "Antigravity 仅用于用户显式交互会话，禁止在后台工作流中使用".to_owned(),
                        Some(PreflightQuickFix {
                            label: "改用 Codex".to_owned(),
                            action: "replaceAntigravityWithCodex".to_owned(),
                            node_id: Some(n.id.clone()),
                            edge_id: None,
                        }),
                    );
                }
                if prompt.trim().is_empty() {
                    push_diag(
                        "error",
                        "missing_agent_prompt",
                        Some(&n.id),
                        None,
                        format!("步骤「{}」缺少任务提示词", n.title),
                        Some(PreflightQuickFix {
                            label: "填写提示词".to_owned(),
                            action: "focusNode".to_owned(),
                            node_id: Some(n.id.clone()),
                            edge_id: None,
                        }),
                    );
                }
            }
            WorkflowNodeConfig::Review { reviewer, agent, .. } => {
                if reviewer == "agent"
                    && agent
                        .as_deref()
                        .is_some_and(|a| a.eq_ignore_ascii_case("antigravity"))
                {
                    push_diag(
                        "error",
                        "antigravity_disallowed",
                        Some(&n.id),
                        None,
                        "后台审阅步骤禁止使用 Antigravity".to_owned(),
                        Some(PreflightQuickFix {
                            label: "改用 Codex".to_owned(),
                            action: "replaceAntigravityWithCodex".to_owned(),
                            node_id: Some(n.id.clone()),
                            edge_id: None,
                        }),
                    );
                }
            }
            WorkflowNodeConfig::Test {
                command,
                trusted,
                script_digest,
                ..
            } => {
                if command.trim().is_empty() {
                    push_diag(
                        "error",
                        "missing_test_command",
                        Some(&n.id),
                        None,
                        format!("测试步骤「{}」未绑定测试脚本或命令", n.title),
                        Some(PreflightQuickFix {
                            label: "选择已信任测试脚本".to_owned(),
                            action: "focusNode".to_owned(),
                            node_id: Some(n.id.clone()),
                            edge_id: None,
                        }),
                    );
                } else if !*trusted || script_digest.as_deref().unwrap_or("").trim().is_empty()
                    || script_digest.as_deref().and_then(|d| d.strip_prefix("sha256:"))
                        .is_some_and(|hash| hash != crate::headless_ops::sha256_hex(command.as_bytes()))
                {
                    push_diag(
                        "error",
                        "untrusted_test_script",
                        Some(&n.id),
                        None,
                        format!("测试步骤「{}」的脚本尚未信任或内容已变更，需重新审阅并信任", n.title),
                        Some(PreflightQuickFix {
                            label: "审阅并信任脚本".to_owned(),
                            action: "focusNode".to_owned(),
                            node_id: Some(n.id.clone()),
                            edge_id: None,
                        }),
                    );
                }
            }
            WorkflowNodeConfig::Commit {
                generate_message,
                commit_agent,
                ..
            } => {
                if *generate_message && commit_agent.eq_ignore_ascii_case("antigravity") {
                    push_diag(
                        "error",
                        "antigravity_disallowed",
                        Some(&n.id),
                        None,
                        "自动生成提交说明禁止使用 Antigravity，请使用 Codex".to_owned(),
                        Some(PreflightQuickFix {
                            label: "改用 Codex".to_owned(),
                            action: "replaceAntigravityWithCodex".to_owned(),
                            node_id: Some(n.id.clone()),
                            edge_id: None,
                        }),
                    );
                }
            }
            WorkflowNodeConfig::Push {
                publish_mode,
                create_new_branch_only,
                ..
            } => {
                has_push_node = true;
                if *publish_mode == PublishMode::AutoPushNewBranch {
                    effective_auto_push = true;
                }
                if !*create_new_branch_only {
                    push_diag(
                        "error",
                        "push_must_create_new_branch",
                        Some(&n.id),
                        None,
                        "无人值守发布只允许新建任务分支，禁止更新已有分支或主干".to_owned(),
                        None,
                    );
                }
            }
            _ => {}
        }
    }

    // 5. Cycle detection & bounded rework checks (§4.3).
    // 5a. Any cycle formed purely by non-OnRework edges is an unbounded cycle.
    let non_rework_cycles = find_cycles(&draft.nodes, &forward_adj);
    for (edge_id, node_id) in non_rework_cycles {
        push_diag(
            "error",
            "unbounded_loop",
            Some(&node_id),
            Some(&edge_id),
            "检测到未设置次数上限的循环连线，请改为有限返工并设置最多返工次数".to_owned(),
            Some(PreflightQuickFix {
                label: "设为最多返工 2 次".to_owned(),
                action: "setBoundedRework".to_owned(),
                node_id: Some(node_id.clone()),
                edge_id: Some(edge_id.clone()),
            }),
        );
    }

    // 5b. Validate every OnRework edge has a positive upper bound and never loops over Commit/Push.
    for e in &draft.edges {
        if e.condition == WorkflowEdgeCondition::OnRework {
            match e.max_rework {
                None | Some(0) => {
                    push_diag(
                        "error",
                        "unbounded_rework",
                        Some(&e.from),
                        Some(&e.id),
                        "返工连线必须设置大于 0 的最大返工次数（建议 2 次）".to_owned(),
                        Some(PreflightQuickFix {
                            label: "设为最多返工 2 次".to_owned(),
                            action: "setBoundedRework".to_owned(),
                            node_id: Some(e.from.clone()),
                            edge_id: Some(e.id.clone()),
                        }),
                    );
                }
                Some(n) if n > 10 => {
                    push_diag(
                        "warning",
                        "high_rework_limit",
                        Some(&e.from),
                        Some(&e.id),
                        format!("最大返工次数为 {n}，建议控制在 1–5 次以内以防夜间耗尽预算"),
                        None,
                    );
                }
                _ => {}
            }

            // Check if any Commit or Push node sits on a path from e.to to e.from.
            let loop_nodes = nodes_on_paths_between(e.to.as_str(), e.from.as_str(), &forward_adj);
            for nid in loop_nodes {
                if let Some(node) = node_map.get(nid) {
                    if matches!(node.kind, WorkflowNodeKind::Commit | WorkflowNodeKind::Push) {
                        push_diag(
                            "error",
                            "publish_in_rework_loop",
                            Some(&node.id),
                            Some(&e.id),
                            format!("提交与推送步骤「{}」不能纳入自动返工循环", node.title),
                            Some(PreflightQuickFix {
                                label: "定位步骤".to_owned(),
                                action: "focusNode".to_owned(),
                                node_id: Some(node.id.clone()),
                                edge_id: Some(e.id.clone()),
                            }),
                        );
                    }
                }
            }
        }
    }

    // 6. Parallel write conflict detection (§4.3).
    detect_parallel_write_conflicts(draft, &node_map, &forward_adj, &mut push_diag);

    // 7. Non-bypassable Commit & Test gates before Push (§4.3 & #10).
    let mut can_auto_push = effective_auto_push && !draft.no_git_mode && has_push_node;
    if draft.no_git_mode && effective_auto_push {
        can_auto_push = false;
        push_diag(
            "error",
            "auto_push_in_no_git_mode",
            None,
            None,
            "无 Git 目录工作流不支持自动推送到 Git 分支".to_owned(),
            None,
        );
    }

    for n in draft
        .nodes
        .iter()
        .filter(|n| n.kind == WorkflowNodeKind::Push && reachable.contains(n.id.as_str()))
    {
        if let Some(start) = triggers.first() {
            // 7a. Every path reaching Push must pass through Commit first.
            if exists_path_avoiding(
                start.id.as_str(),
                n.id.as_str(),
                &forward_adj,
                |nid| node_map.get(nid).is_some_and(|node| node.kind == WorkflowNodeKind::Commit),
            ) {
                can_auto_push = false;
                push_diag(
                    "error",
                    "push_without_commit",
                    Some(&n.id),
                    None,
                    "存在未经过「提交」直接到达「推送」的路径，请先添加提交步骤".to_owned(),
                    Some(PreflightQuickFix {
                        label: "在推送前添加提交步骤".to_owned(),
                        action: "insertCommitBeforePush".to_owned(),
                        node_id: Some(n.id.clone()),
                        edge_id: None,
                    }),
                );
            }

            let node_wants_auto_push = match &n.config {
                WorkflowNodeConfig::Push {
                    publish_mode,
                    allow_local_draft_publish,
                    ..
                } => {
                    let wants = *publish_mode == PublishMode::AutoPushNewBranch
                        || draft.publish_mode == PublishMode::AutoPushNewBranch;
                    if wants && uses_local_snapshot && !*allow_local_draft_publish {
                        can_auto_push = false;
                        push_diag(
                            "error",
                            "local_draft_autopush_unconfirmed",
                            Some(&n.id),
                            None,
                            "携带本机草稿快照的任务默认停在待审阅，如需自动推送请明确确认并锁定该快照发布范围".to_owned(),
                            Some(PreflightQuickFix {
                                label: "改为提交后待确认".to_owned(),
                                action: "switchToCommitAwaitReview".to_owned(),
                                node_id: Some(n.id.clone()),
                                edge_id: None,
                            }),
                        );
                    }
                    wants
                }
                _ => false,
            };

            if node_wants_auto_push {
                // 7b. Every path reaching auto-push must pass through a trusted Test node via OnSuccess.
                let bypasses_trusted_test = exists_path_without_trusted_test_pass(
                    start.id.as_str(),
                    n.id.as_str(),
                    &forward_adj,
                    &node_map,
                );
                if bypasses_trusted_test {
                    can_auto_push = false;
                    push_diag(
                        "error",
                        "auto_push_requires_trusted_test",
                        Some(&n.id),
                        None,
                        "开启自动推送到新任务分支前，所有可达路径必须经过已信任测试脚本并通过（OnSuccess）".to_owned(),
                        Some(PreflightQuickFix {
                            label: "添加已信任测试检查".to_owned(),
                            action: "insertTestBeforePush".to_owned(),
                            node_id: Some(n.id.clone()),
                            edge_id: None,
                        }),
                    );
                }

                // 7c. Decision #10: Host isolation & explicit single-user opt-in gate.
                if let Some(h) = host {
                    if h.max_permission_ceiling == RemotePermissionMode::ReadOnly {
                        can_auto_push = false;
                        push_diag(
                            "error",
                            "host_read_only_ceiling",
                            Some(&n.id),
                            None,
                            format!("主机「{}」当前权限上限为只读，禁止自动推送", h.label),
                            Some(PreflightQuickFix {
                                label: "打开主机策略".to_owned(),
                                action: "openHostPolicy".to_owned(),
                                node_id: Some(n.id.clone()),
                                edge_id: None,
                            }),
                        );
                    } else if !h.allows_unattended_auto_push() {
                        can_auto_push = false;
                        push_diag(
                            "error",
                            "single_user_auto_push_disabled",
                            Some(&n.id),
                            None,
                            format!(
                                "主机「{}」未具备 OS 级隔离且默认关闭单用户自动推送；请保持「提交后待确认」，或先在主机设置中确认单用户边界后显式开启",
                                h.label
                            ),
                            Some(PreflightQuickFix {
                                label: "改为提交后待确认".to_owned(),
                                action: "switchToCommitAwaitReview".to_owned(),
                                node_id: Some(n.id.clone()),
                                edge_id: None,
                            }),
                        );
                    } else if h.effective_isolation_mode() == IsolationMode::SingleUserScrubbed {
                        push_diag(
                            "warning",
                            "single_user_isolation_notice",
                            Some(&n.id),
                            None,
                            "当前主机以单用户清洗环境模式（singleUserScrubbed）运行：智能体与测试子进程已剥离推送凭据与 Git 钩子，但仍共享同一系统用户 UID".to_owned(),
                            None,
                        );
                    }
                }
            }
        }
    }

    let has_errors = diagnostics.iter().any(|d| d.severity == "error");
    let summary_segments = build_summary_segments(draft, host);

    WorkflowValidationResult {
        valid: !has_errors,
        can_publish: !has_errors,
        can_auto_push: can_auto_push && !has_errors,
        diagnostics,
        summary_segments,
    }
}

fn find_cycles<'a>(
    nodes: &'a [WorkflowNode],
    forward_adj: &HashMap<&'a str, Vec<&'a WorkflowEdge>>,
) -> Vec<(EdgeId, NodeId)> {
    // 0 = unvisited, 1 = visiting (on stack), 2 = done
    let mut state: HashMap<&str, u8> = HashMap::new();
    let mut cycles = Vec::new();

    fn dfs<'a>(
        curr: &'a str,
        forward_adj: &HashMap<&'a str, Vec<&'a WorkflowEdge>>,
        state: &mut HashMap<&'a str, u8>,
        cycles: &mut Vec<(EdgeId, NodeId)>,
    ) {
        state.insert(curr, 1);
        if let Some(edges) = forward_adj.get(curr) {
            for e in edges {
                match state.get(e.to.as_str()).copied().unwrap_or(0) {
                    0 => dfs(e.to.as_str(), forward_adj, state, cycles),
                    1 => cycles.push((e.id.clone(), e.from.clone())),
                    _ => {}
                }
            }
        }
        state.insert(curr, 2);
    }

    for n in nodes {
        if state.get(n.id.as_str()).copied().unwrap_or(0) == 0 {
            dfs(n.id.as_str(), forward_adj, &mut state, &mut cycles);
        }
    }
    cycles
}

fn nodes_on_paths_between<'a>(
    start: &'a str,
    target: &'a str,
    forward_adj: &HashMap<&'a str, Vec<&'a WorkflowEdge>>,
) -> HashSet<&'a str> {
    // Forward reachable from `start`
    let mut from_start = HashSet::new();
    let mut q = VecDeque::new();
    from_start.insert(start);
    q.push_back(start);
    while let Some(u) = q.pop_front() {
        if let Some(edges) = forward_adj.get(u) {
            for e in edges {
                if from_start.insert(e.to.as_str()) {
                    q.push_back(e.to.as_str());
                }
            }
        }
    }
    if !from_start.contains(target) {
        return HashSet::new();
    }
    // Reverse adjacency restricted to `from_start`
    let mut rev: HashMap<&str, Vec<&str>> = HashMap::new();
    for (&u, edges) in forward_adj {
        if !from_start.contains(u) {
            continue;
        }
        for e in edges {
            if from_start.contains(e.to.as_str()) {
                rev.entry(e.to.as_str()).or_default().push(u);
            }
        }
    }
    let mut on_path = HashSet::new();
    on_path.insert(target);
    q.push_back(target);
    while let Some(v) = q.pop_front() {
        if let Some(prevs) = rev.get(v) {
            for &p in prevs {
                if on_path.insert(p) {
                    q.push_back(p);
                }
            }
        }
    }
    on_path
}

fn exists_path_avoiding<'a>(
    start: &'a str,
    target: &'a str,
    forward_adj: &HashMap<&'a str, Vec<&'a WorkflowEdge>>,
    avoid: impl Fn(&str) -> bool,
) -> bool {
    if avoid(start) {
        return false;
    }
    let mut visited = HashSet::new();
    let mut q = VecDeque::new();
    visited.insert(start);
    q.push_back(start);
    while let Some(u) = q.pop_front() {
        if u == target {
            return true;
        }
        if let Some(edges) = forward_adj.get(u) {
            for e in edges {
                let next = e.to.as_str();
                if next == target {
                    return true;
                }
                if !avoid(next) && visited.insert(next) {
                    q.push_back(next);
                }
            }
        }
    }
    false
}

/// Returns `true` if there is any forward path from `start` to `target` that never
/// traverses an `OnSuccess` (or `Always`) edge leaving a trusted `Test` node.
fn exists_path_without_trusted_test_pass<'a>(
    start: &'a str,
    target: &'a str,
    forward_adj: &HashMap<&'a str, Vec<&'a WorkflowEdge>>,
    node_map: &HashMap<&'a str, &'a WorkflowNode>,
) -> bool {
    let is_trusted_test = |nid: &str| {
        node_map.get(nid).is_some_and(|n| match &n.config {
            WorkflowNodeConfig::Test {
                command,
                trusted,
                script_digest,
                ..
            } => {
                *trusted
                    && !command.trim().is_empty()
                    && !script_digest.as_deref().unwrap_or("").trim().is_empty()
            }
            _ => false,
        })
    };

    // Walk forward ONLY along edges that do NOT constitute passing a trusted test.
    let mut visited = HashSet::new();
    let mut q = VecDeque::new();
    visited.insert(start);
    q.push_back(start);
    while let Some(u) = q.pop_front() {
        if u == target {
            return true;
        }
        let u_is_trusted_test = is_trusted_test(u);
        if let Some(edges) = forward_adj.get(u) {
            for e in edges {
                let passes_test = u_is_trusted_test
                    && matches!(e.condition, WorkflowEdgeCondition::OnSuccess);
                if passes_test {
                    continue;
                }
                let next = e.to.as_str();
                if next == target {
                    return true;
                }
                if visited.insert(next) {
                    q.push_back(next);
                }
            }
        }
    }
    false
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum WriteTarget {
    DefaultSharedWorkspace,
    Repo(String),
}

fn node_write_targets(node: &WorkflowNode) -> Option<(Option<&str>, Vec<WriteTarget>)> {
    match &node.config {
        WorkflowNodeConfig::Agent {
            permission_mode,
            write_repo_ids,
            isolated_copy_key,
            ..
        } => {
            if *permission_mode == RemotePermissionMode::ReadOnly {
                return None;
            }
            let targets = match write_repo_ids {
                Some(repos) if repos.is_empty() => return None,
                Some(repos) => repos
                    .iter()
                    .map(|r| WriteTarget::Repo(r.as_str().to_owned()))
                    .collect(),
                None => vec![WriteTarget::DefaultSharedWorkspace],
            };
            Some((
                isolated_copy_key
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty()),
                targets,
            ))
        }
        WorkflowNodeConfig::Test {
            write_repo_ids,
            isolated_copy_key,
            ..
        } => {
            let repos = write_repo_ids.as_ref()?;
            if repos.is_empty() {
                return None;
            }
            let targets = repos
                .iter()
                .map(|r| WriteTarget::Repo(r.as_str().to_owned()))
                .collect();
            Some((
                isolated_copy_key
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty()),
                targets,
            ))
        }
        _ => None,
    }
}

fn detect_parallel_write_conflicts<'a, F>(
    draft: &'a WorkflowDraft,
    node_map: &HashMap<&'a str, &'a WorkflowNode>,
    forward_adj: &HashMap<&'a str, Vec<&'a WorkflowEdge>>,
    push_diag: &mut F,
) where
    F: FnMut(
        &str,
        &str,
        Option<&NodeId>,
        Option<&EdgeId>,
        String,
        Option<PreflightQuickFix>,
    ),
{
    for pnode in draft.nodes.iter().filter(|n| n.kind == WorkflowNodeKind::Parallel) {
        let Some(outgoing) = forward_adj.get(pnode.id.as_str()) else {
            continue;
        };
        if outgoing.len() < 2 {
            continue;
        }
        // For each outgoing branch, collect nodes until hitting a `Join` node.
        let mut branch_writers: Vec<Vec<&WorkflowNode>> = Vec::new();
        let mut join_allows_merge = false;

        for start_edge in outgoing {
            let mut visited = HashSet::new();
            let mut q = VecDeque::new();
            let mut writers = Vec::new();
            visited.insert(start_edge.to.as_str());
            q.push_back(start_edge.to.as_str());
            while let Some(u) = q.pop_front() {
                let Some(&node) = node_map.get(u) else {
                    continue;
                };
                if node.kind == WorkflowNodeKind::Join {
                    if let WorkflowNodeConfig::Join { merge_strategy, .. } = &node.config {
                        if merge_strategy == "mergeAndRetest" {
                            join_allows_merge = true;
                        }
                    }
                    continue;
                }
                if node_write_targets(node).is_some() {
                    writers.push(node);
                }
                if let Some(nexts) = forward_adj.get(u) {
                    for e in nexts {
                        if visited.insert(e.to.as_str()) {
                            q.push_back(e.to.as_str());
                        }
                    }
                }
            }
            branch_writers.push(writers);
        }

        if join_allows_merge {
            continue;
        }

        let mut reported: HashSet<&str> = HashSet::new();
        for i in 0..branch_writers.len() {
            for j in (i + 1)..branch_writers.len() {
                for a in &branch_writers[i] {
                    for b in &branch_writers[j] {
                        if a.id == b.id {
                            continue;
                        }
                        let (Some((slot_a, targets_a)), Some((slot_b, targets_b))) =
                            (node_write_targets(a), node_write_targets(b))
                        else {
                            continue;
                        };
                        if slot_a.is_some() && slot_b.is_some() && slot_a != slot_b {
                            continue;
                        }
                        let overlaps = targets_a.iter().any(|ta| {
                            targets_b.iter().any(|tb| {
                                ta == tb
                                    || *ta == WriteTarget::DefaultSharedWorkspace
                                    || *tb == WriteTarget::DefaultSharedWorkspace
                            })
                        });
                        if overlaps && reported.insert(b.id.as_str()) {
                            push_diag(
                                "error",
                                "parallel_write_conflict",
                                Some(&b.id),
                                None,
                                format!(
                                    "并行步骤「{}」与「{}」可能同时写入同一仓库或副本，请分配不同仓库、独立副本，或在汇合节点启用合并复测",
                                    a.title, b.title
                                ),
                                Some(PreflightQuickFix {
                                    label: "为并行写入分配独立仓库或副本".to_owned(),
                                    action: "isolateParallelRepos".to_owned(),
                                    node_id: Some(b.id.clone()),
                                    edge_id: None,
                                }),
                            );
                        }
                    }
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 3. Plain-language Clickable Pre-Run Summary (§4.1 #4)
// ---------------------------------------------------------------------------

pub fn build_summary_segments(
    draft: &WorkflowDraft,
    host: Option<&CloudHost>,
) -> Vec<WorkflowSummarySegment> {
    let mut segs: Vec<WorkflowSummarySegment> = Vec::new();
    let mut seq = 0usize;
    let mut push_seg = |text: String, node_id: Option<&NodeId>, tone: Option<&str>| {
        seq += 1;
        segs.push(WorkflowSummarySegment {
            id: format!("sum-{seq}"),
            text,
            node_id: node_id.cloned(),
            tone: tone.map(str::to_owned),
        });
    };

    let trigger_node = draft
        .nodes
        .iter()
        .find(|n| n.kind == WorkflowNodeKind::Trigger);
    let schedule_text = describe_trigger(&draft.trigger);
    let host_label = host
        .map(|h| h.label.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(draft.host_id.as_str());
    push_seg(
        format!("{schedule_text}在 {host_label}"),
        trigger_node.map(|n| &n.id),
        Some("accent"),
    );

    if let Some(ws) = draft
        .nodes
        .iter()
        .find(|n| n.kind == WorkflowNodeKind::Workspace)
    {
        let ws_text = match &ws.config {
            WorkflowNodeConfig::Workspace {
                source_mode,
                base_branch,
                pinned_commit,
                ..
            } => match source_mode.as_str() {
                "gitBranch" => format!(
                    "从 {} 新建任务空间，",
                    base_branch.as_deref().unwrap_or("默认分支")
                ),
                "gitCommit" => format!(
                    "基于提交 {} 新建任务空间，",
                    pinned_commit.as_deref().unwrap_or("指定提交")
                ),
                "uploadedSnapshot" => "基于已上传的文件快照新建任务目录，".to_owned(),
                _ => "打开远端目录，".to_owned(),
            },
            _ => "准备任务空间，".to_owned(),
        };
        push_seg(ws_text, Some(&ws.id), Some("default"));
    }

    if let Some(agent) = draft.nodes.iter().find(|n| n.kind == WorkflowNodeKind::Agent) {
        let agent_name = match &agent.config {
            WorkflowNodeConfig::Agent { agent, .. } => agent.as_str(),
            _ => "智能体",
        };
        push_seg(
            format!("交给 {agent_name} 执行「{}」。", agent.title),
            Some(&agent.id),
            Some("accent"),
        );
    }

    if let Some(test) = draft.nodes.iter().find(|n| n.kind == WorkflowNodeKind::Test) {
        let rework_limit = draft
            .edges
            .iter()
            .find(|e| e.from == test.id && e.condition == WorkflowEdgeCondition::OnRework)
            .and_then(|e| e.max_rework);
        let text = match rework_limit {
            Some(n) if n > 0 => format!("测试失败最多返工 {n} 次，仍失败则保留现场。"),
            _ => "测试失败即停止并保留现场。".to_owned(),
        };
        push_seg(text, Some(&test.id), Some("default"));
    }

    if draft.no_git_mode {
        if let Some(snap) = draft
            .nodes
            .iter()
            .find(|n| n.kind == WorkflowNodeKind::SaveSnapshot)
        {
            push_seg(
                "完成后保存结果快照，等你回来确认带回。".to_owned(),
                Some(&snap.id),
                Some("accent"),
            );
        }
    } else if let Some(push) = draft.nodes.iter().find(|n| n.kind == WorkflowNodeKind::Push) {
        let effective_mode = match &push.config {
            WorkflowNodeConfig::Push { publish_mode, .. } => *publish_mode,
            _ => draft.publish_mode,
        };
        match effective_mode {
            PublishMode::KeepChanges => push_seg(
                "完成后保留改动在任务目录中，不自动提交或推送。".to_owned(),
                Some(&push.id),
                Some("default"),
            ),
            PublishMode::CommitAwaitReview => push_seg(
                "全部通过后逐仓创建提交并停在待确认，不自动推送。".to_owned(),
                Some(&push.id),
                Some("accent"),
            ),
            PublishMode::AutoPushNewBranch => push_seg(
                "全部通过后推送到预先授权的新任务分支，不合并到主干。".to_owned(),
                Some(&push.id),
                Some("warn"),
            ),
        }
    } else if let Some(commit) = draft
        .nodes
        .iter()
        .find(|n| n.kind == WorkflowNodeKind::Commit)
    {
        push_seg(
            "全部通过后创建本地提交并等待审阅。".to_owned(),
            Some(&commit.id),
            Some("accent"),
        );
    }

    segs
}

fn describe_trigger(trigger: &WorkflowTriggerConfig) -> String {
    let time = trigger.time.as_deref().unwrap_or("01:00");
    match trigger.mode.as_str() {
        "manual" => "手动触发时，".to_owned(),
        "once" => format!("定时执行一次（{}），", trigger.timezone),
        "daily" => format!("每天 {time}（{}）", trigger.timezone),
        "weekly" => format!("按周 {time}（{}）", trigger.timezone),
        "monthly" => format!(
            "每月 {} 日 {time}（{}）",
            trigger.day_of_month.unwrap_or(1),
            trigger.timezone
        ),
        "cron" => format!(
            "按计划「{}」（{}）",
            trigger.cron_expr.as_deref().unwrap_or("* * * * *"),
            trigger.timezone
        ),
        _ => "按计划".to_owned(),
    }
}

// ---------------------------------------------------------------------------
// 4. Pure-Rust Cron/Schedule & IANA Timezone (TZif) Evaluator
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MisfireAction {
    None,
    RunNow { scheduled_at_ms: u64 },
    SkipOverlap,
    QueueRun { scheduled_at_ms: u64 },
    CancelPreviousAndRun { scheduled_at_ms: u64 },
}

pub fn validate_trigger(trigger: &WorkflowTriggerConfig) -> Result<(), CoreError> {
    resolve_timezone(&trigger.timezone)?;
    match trigger.mode.as_str() {
        "manual" => Ok(()),
        "once" => {
            if trigger.at_ms.is_none() {
                return Err(CoreError::bad_request("单次计划必须设置执行时间"));
            }
            Ok(())
        }
        "daily" => {
            parse_hhmm(trigger.time.as_deref().unwrap_or(""))?;
            Ok(())
        }
        "weekly" => {
            parse_hhmm(trigger.time.as_deref().unwrap_or(""))?;
            let days = trigger.weekdays.as_deref().unwrap_or(&[]);
            if days.is_empty() || days.iter().any(|&d| d > 7) {
                return Err(CoreError::bad_request("按周计划必须至少选择一个有效星期"));
            }
            Ok(())
        }
        "monthly" => {
            parse_hhmm(trigger.time.as_deref().unwrap_or(""))?;
            let dom = trigger.day_of_month.unwrap_or(0);
            if !(1..=31).contains(&dom) {
                return Err(CoreError::bad_request("按月计划的日期必须在 1 到 31 之间"));
            }
            Ok(())
        }
        "cron" => {
            let expr = trigger.cron_expr.as_deref().unwrap_or("").trim();
            CronSchedule::parse(expr)?;
            Ok(())
        }
        other => Err(CoreError::bad_request(format!("不支持的触发模式：{other}"))),
    }
}

/// Computes the next fire timestamp (epoch ms) strictly after `after_ms`.
pub fn next_fire_at_ms(
    trigger: &WorkflowTriggerConfig,
    after_ms: u64,
) -> Result<Option<u64>, CoreError> {
    validate_trigger(trigger)?;
    if trigger.mode == "manual" {
        return Ok(None);
    }
    if trigger.mode == "once" {
        let target = trigger.at_ms.unwrap_or(0);
        return Ok((target > after_ms).then_some(target));
    }

    let tz = resolve_timezone(&trigger.timezone)?;
    let cron = trigger_to_cron(trigger)?;

    // Align to the next whole minute strictly after `after_ms`.
    let start_sec = (after_ms / 1000) + 1;
    let aligned_sec = if start_sec % 60 == 0 {
        start_sec
    } else {
        start_sec + (60 - (start_sec % 60))
    };

    // Search up to 4 years + 1 day (covers leap-day Feb 29 schedules).
    let max_minutes: u64 = 4 * 366 * 24 * 60;
    let mut ts = aligned_sec as i64;
    let mut steps = 0u64;
    while steps < max_minutes {
        let offset = tz.offset_secs_at(ts);
        let local_sec = ts + i64::from(offset);
        let dt = Utc
            .timestamp_opt(local_sec, 0)
            .single()
            .ok_or_else(|| CoreError::bad_request("时间戳超出范围"))?;
        if cron.matches_local(&dt.naive_utc()) {
            return Ok(Some((ts as u64) * 1000));
        }
        // Fast-forward whole hours/days when month/day/hour don't match.
        if !cron.months.contains(&(dt.month() as u8))
            || !cron.matches_day(dt.day() as u8, dt.weekday().num_days_from_sunday() as u8)
        {
            // Advance at most 60 minutes safely (preserves DST transitions).
            let rem = 60 - i64::from(dt.minute());
            ts += rem * 60;
            steps += rem as u64;
        } else if !cron.hours.contains(&(dt.hour() as u8)) {
            let rem = 60 - i64::from(dt.minute());
            ts += rem * 60;
            steps += rem as u64;
        } else {
            ts += 60;
            steps += 1;
        }
    }
    Ok(None)
}

/// Evaluates whether a missed scheduled trigger should fire once, skip, queue,
/// or cancel an existing active run.
pub fn evaluate_misfire(
    trigger: &WorkflowTriggerConfig,
    last_checked_ms: u64,
    now_ms: u64,
    has_active_run: bool,
) -> Result<MisfireAction, CoreError> {
    if trigger.mode == "manual" || now_ms <= last_checked_ms {
        return Ok(MisfireAction::None);
    }
    // Find all scheduled slots in (last_checked_ms, now_ms]; keep the latest one.
    let mut cursor = last_checked_ms;
    let mut latest_due: Option<u64> = None;
    for _ in 0..10_000 {
        let Some(next) = next_fire_at_ms(trigger, cursor)? else {
            break;
        };
        if next > now_ms {
            break;
        }
        latest_due = Some(next);
        cursor = next;
    }
    let Some(due_ms) = latest_due else {
        return Ok(MisfireAction::None);
    };

    let age_ms = now_ms.saturating_sub(due_ms);
    let window_ms = u64::from(trigger.misfire_window_minutes) * 60_000;
    // Allow 90s grace for normal on-time delivery; older delays obey misfire policy.
    if age_ms > 90_000 {
        if trigger.misfire_policy == MisfirePolicy::Skip || age_ms > window_ms {
            return Ok(MisfireAction::None);
        }
    }

    if has_active_run {
        return Ok(match trigger.overlap_policy {
            OverlapPolicy::Skip => MisfireAction::SkipOverlap,
            OverlapPolicy::Queue => MisfireAction::QueueRun {
                scheduled_at_ms: due_ms,
            },
            OverlapPolicy::CancelPrevious => MisfireAction::CancelPreviousAndRun {
                scheduled_at_ms: due_ms,
            },
        });
    }

    Ok(MisfireAction::RunNow {
        scheduled_at_ms: due_ms,
    })
}

fn parse_hhmm(raw: &str) -> Result<(u8, u8), CoreError> {
    let (h, m) = raw
        .trim()
        .split_once(':')
        .ok_or_else(|| CoreError::bad_request("时间格式须为 HH:MM"))?;
    let hour: u8 = h
        .parse()
        .map_err(|_| CoreError::bad_request("时间格式须为 HH:MM"))?;
    let minute: u8 = m
        .parse()
        .map_err(|_| CoreError::bad_request("时间格式须为 HH:MM"))?;
    if hour > 23 || minute > 59 {
        return Err(CoreError::bad_request("时间超出有效范围（00:00–23:59）"));
    }
    Ok((hour, minute))
}

fn trigger_to_cron(trigger: &WorkflowTriggerConfig) -> Result<CronSchedule, CoreError> {
    match trigger.mode.as_str() {
        "cron" => CronSchedule::parse(trigger.cron_expr.as_deref().unwrap_or("")),
        "daily" => {
            let (h, m) = parse_hhmm(trigger.time.as_deref().unwrap_or(""))?;
            CronSchedule::parse(&format!("{m} {h} * * *"))
        }
        "weekly" => {
            let (h, m) = parse_hhmm(trigger.time.as_deref().unwrap_or(""))?;
            let days = trigger.weekdays.as_deref().unwrap_or(&[]);
            // Accept both ISO (1..=7 where 7=Sun) and JS/cron (0..=6 where 0=Sun).
            let list = days
                .iter()
                .map(|&d| (d % 7).to_string())
                .collect::<Vec<_>>()
                .join(",");
            CronSchedule::parse(&format!("{m} {h} * * {list}"))
        }
        "monthly" => {
            let (h, m) = parse_hhmm(trigger.time.as_deref().unwrap_or(""))?;
            let dom = trigger.day_of_month.unwrap_or(1);
            CronSchedule::parse(&format!("{m} {h} {dom} * *"))
        }
        other => Err(CoreError::bad_request(format!("无法将模式 {other} 转为计划表达式"))),
    }
}

#[derive(Debug, Clone)]
pub struct CronSchedule {
    pub minutes: HashSet<u8>,
    pub hours: HashSet<u8>,
    pub doms: HashSet<u8>,
    pub months: HashSet<u8>,
    pub dows: HashSet<u8>, // 0 = Sun ..= 6 = Sat
    pub dom_wildcard: bool,
    pub dow_wildcard: bool,
}

impl CronSchedule {
    pub fn parse(expr: &str) -> Result<Self, CoreError> {
        let fields: Vec<&str> = expr.split_whitespace().collect();
        if fields.len() != 5 {
            return Err(CoreError::bad_request(
                "Cron 表达式必须包含 5 个字段（分 时 日 月 周）",
            ));
        }
        let minutes = parse_cron_field(fields[0], 0, 59, false)?;
        let hours = parse_cron_field(fields[1], 0, 23, false)?;
        let dom_wildcard = fields[2] == "*";
        let doms = parse_cron_field(fields[2], 1, 31, false)?;
        let months = parse_cron_field(fields[3], 1, 12, false)?;
        let dow_wildcard = fields[4] == "*";
        let dows = parse_cron_field(fields[4], 0, 7, true)?;
        Ok(Self {
            minutes,
            hours,
            doms,
            months,
            dows,
            dom_wildcard,
            dow_wildcard,
        })
    }

    fn matches_day(&self, dom: u8, dow: u8) -> bool {
        let dom_ok = self.doms.contains(&dom);
        let dow_ok = self.dows.contains(&dow);
        if self.dom_wildcard && self.dow_wildcard {
            true
        } else if self.dom_wildcard {
            dow_ok
        } else if self.dow_wildcard {
            dom_ok
        } else {
            // Standard Vixie cron: if both DOM and DOW are restricted, either matches.
            dom_ok || dow_ok
        }
    }

    pub fn matches_local(&self, dt: &NaiveDateTime) -> bool {
        self.minutes.contains(&(dt.minute() as u8))
            && self.hours.contains(&(dt.hour() as u8))
            && self.months.contains(&(dt.month() as u8))
            && self.matches_day(dt.day() as u8, dt.weekday().num_days_from_sunday() as u8)
    }
}

fn parse_cron_field(
    field: &str,
    min: u8,
    max: u8,
    is_dow: bool,
) -> Result<HashSet<u8>, CoreError> {
    let mut set = HashSet::new();
    for part in field.split(',') {
        let part = part.trim();
        if part.is_empty() {
            return Err(CoreError::bad_request(format!("无效的 Cron 字段：{field}")));
        }
        let (range_part, step) = match part.split_once('/') {
            Some((lhs, rhs)) => {
                let s: u8 = rhs
                    .parse()
                    .ok()
                    .filter(|&v| v > 0)
                    .ok_or_else(|| CoreError::bad_request(format!("无效的 Cron 步长：{part}")))?;
                (lhs, s)
            }
            None => (part, 1),
        };
        let (start, end) = if range_part == "*" {
            (min, if is_dow { 6 } else { max })
        } else if let Some((a, b)) = range_part.split_once('-') {
            let start = parse_cron_atom(a, min, max, is_dow)?;
            let end = parse_cron_atom(b, min, max, is_dow)?;
            if start > end {
                return Err(CoreError::bad_request(format!("无效的 Cron 范围：{part}")));
            }
            (start, end)
        } else {
            let v = parse_cron_atom(range_part, min, max, is_dow)?;
            if part.contains('/') {
                (v, if is_dow { 6 } else { max })
            } else {
                (v, v)
            }
        };
        let mut cur = start;
        while cur <= end {
            set.insert(if is_dow { cur % 7 } else { cur });
            match cur.checked_add(step) {
                Some(next) => cur = next,
                None => break,
            }
        }
    }
    if set.is_empty() {
        return Err(CoreError::bad_request(format!("空的 Cron 字段：{field}")));
    }
    Ok(set)
}

fn parse_cron_atom(raw: &str, min: u8, max: u8, is_dow: bool) -> Result<u8, CoreError> {
    if is_dow {
        match raw.to_ascii_uppercase().as_str() {
            "SUN" => return Ok(0),
            "MON" => return Ok(1),
            "TUE" => return Ok(2),
            "WED" => return Ok(3),
            "THU" => return Ok(4),
            "FRI" => return Ok(5),
            "SAT" => return Ok(6),
            _ => {}
        }
    }
    let val: u8 = raw
        .parse()
        .map_err(|_| CoreError::bad_request(format!("无效的 Cron 数值：{raw}")))?;
    if val < min || val > max {
        return Err(CoreError::bad_request(format!(
            "Cron 数值 {val} 超出范围 {min}..={max}"
        )));
    }
    Ok(val)
}

// ---------------------------------------------------------------------------
// Minimal pure-Rust TZif v1/v2/v3 parser (zero new crates, no TZ env mutation)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
enum TimezoneRule {
    FixedOffset(i32),
    Tzif {
        transitions: Vec<i64>,
        type_indices: Vec<u8>,
        offsets: Vec<i32>,
        footer_posix: Option<PosixTz>,
    },
}

#[derive(Debug, Clone)]
struct PosixTz {
    std_offset_secs: i32,
    dst_offset_secs: Option<i32>,
    dst_rule: Option<(PosixRule, PosixRule)>,
}

#[derive(Debug, Clone)]
struct PosixRule {
    month: u8,
    week: u8, // 1..=5 (5 = last)
    dow: u8,  // 0 = Sun..=6 = Sat
    time_secs: i32,
}

impl TimezoneRule {
    fn offset_secs_at(&self, unix_sec: i64) -> i32 {
        match self {
            Self::FixedOffset(off) => *off,
            Self::Tzif {
                transitions,
                type_indices,
                offsets,
                footer_posix,
            } => {
                if offsets.is_empty() {
                    return 0;
                }
                if transitions.is_empty() {
                    if let Some(posix) = footer_posix {
                        return posix.offset_secs_at(unix_sec);
                    }
                    return offsets[0];
                }
                if let Some(&last_tr) = transitions.last() {
                    if unix_sec >= last_tr {
                        if let Some(posix) = footer_posix {
                            return posix.offset_secs_at(unix_sec);
                        }
                    }
                }
                let idx = transitions.partition_point(|&t| t <= unix_sec);
                if idx == 0 {
                    offsets[0]
                } else {
                    let ti = usize::from(type_indices[idx - 1]);
                    offsets.get(ti).copied().unwrap_or(offsets[0])
                }
            }
        }
    }
}

impl PosixTz {
    fn offset_secs_at(&self, unix_sec: i64) -> i32 {
        let (Some(dst_off), Some((start, end))) = (self.dst_offset_secs, &self.dst_rule) else {
            return self.std_offset_secs;
        };
        let Some(approx) = Utc.timestamp_opt(unix_sec, 0).single() else {
            return self.std_offset_secs;
        };
        let year = approx.year();
        let start_utc = rule_to_utc(year, start, self.std_offset_secs);
        let end_utc = rule_to_utc(year, end, dst_off);
        let in_dst = if start_utc < end_utc {
            unix_sec >= start_utc && unix_sec < end_utc
        } else {
            unix_sec >= start_utc || unix_sec < end_utc
        };
        if in_dst {
            dst_off
        } else {
            self.std_offset_secs
        }
    }
}

fn rule_to_utc(year: i32, rule: &PosixRule, local_offset_secs: i32) -> i64 {
    let first = NaiveDate::from_ymd_opt(year, u32::from(rule.month), 1).unwrap();
    let first_dow = first.weekday().num_days_from_sunday() as i32;
    let target_dow = i32::from(rule.dow);
    let delta = (target_dow - first_dow).rem_euclid(7);
    let mut day = 1 + delta + (i32::from(rule.week) - 1) * 7;
    while NaiveDate::from_ymd_opt(year, u32::from(rule.month), day as u32).is_none() {
        day -= 7;
    }
    let date = NaiveDate::from_ymd_opt(year, u32::from(rule.month), day as u32).unwrap();
    let midnight = NaiveDateTime::new(date, NaiveTime::from_hms_opt(0, 0, 0).unwrap());
    midnight.and_utc().timestamp() + i64::from(rule.time_secs) - i64::from(local_offset_secs)
}

fn resolve_timezone(name: &str) -> Result<TimezoneRule, CoreError> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(CoreError::bad_request("时区不能为空"));
    }
    if matches!(trimmed, "UTC" | "GMT" | "Etc/UTC" | "Etc/GMT" | "Z") {
        return Ok(TimezoneRule::FixedOffset(0));
    }
    if let Some(off) = parse_fixed_offset(trimmed) {
        return Ok(TimezoneRule::FixedOffset(off));
    }
    // Validate safe IANA zone path (no traversal).
    if trimmed.starts_with('/')
        || trimmed.contains("..")
        || trimmed.contains('\0')
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'_' | b'-' | b'+'))
    {
        return Err(CoreError::bad_request(format!("无效的时区名称：{trimmed}")));
    }
    for root in ["/usr/share/zoneinfo", "/var/db/timezone/zoneinfo"] {
        let candidate = Path::new(root).join(trimmed);
        if let Ok(bytes) = fs::read(&candidate) {
            if let Some(rule) = parse_tzif(&bytes) {
                return Ok(rule);
            }
        }
    }
    // Built-in fallback for common offsets when zoneinfo files aren't mounted.
    match trimmed {
        "Asia/Shanghai" | "Asia/Singapore" | "Asia/Hong_Kong" | "Asia/Taipei" => {
            Ok(TimezoneRule::FixedOffset(8 * 3600))
        }
        "Asia/Tokyo" | "Asia/Seoul" => Ok(TimezoneRule::FixedOffset(9 * 3600)),
        _ => Err(CoreError::bad_request(format!("无法识别时区：{trimmed}"))),
    }
}

fn parse_fixed_offset(raw: &str) -> Option<i32> {
    let rest = raw.strip_prefix("UTC").or_else(|| raw.strip_prefix("GMT")).unwrap_or(raw);
    let (sign, digits) = if let Some(r) = rest.strip_prefix('+') {
        (1, r)
    } else if let Some(r) = rest.strip_prefix('-') {
        (-1, r)
    } else {
        return None;
    };
    let (h_str, m_str) = match digits.split_once(':') {
        Some((h, m)) => (h, m),
        None => (digits, "0"),
    };
    let h: i32 = h_str.parse().ok()?;
    let m: i32 = m_str.parse().ok()?;
    if !(0..=14).contains(&h) || !(0..=59).contains(&m) {
        return None;
    }
    Some(sign * (h * 3600 + m * 60))
}

fn parse_tzif(bytes: &[u8]) -> Option<TimezoneRule> {
    if bytes.len() < 44 || &bytes[0..4] != b"TZif" {
        return None;
    }
    let version = bytes[4];
    let read_u32 = |pos: usize| -> Option<usize> {
        Some(u32::from_be_bytes(bytes.get(pos..pos + 4)?.try_into().ok()?) as usize)
    };
    let isutcnt = read_u32(20)?;
    let isstdcnt = read_u32(24)?;
    let leapcnt = read_u32(28)?;
    let timecnt = read_u32(32)?;
    let typecnt = read_u32(36)?;
    let charcnt = read_u32(40)?;

    let v1_data_len =
        timecnt * 4 + timecnt + typecnt * 6 + charcnt + leapcnt * 8 + isstdcnt + isutcnt;
    let v2_start = 44 + v1_data_len;

    if matches!(version, b'2' | b'3') && bytes.get(v2_start..v2_start + 4) == Some(b"TZif") {
        let h = v2_start;
        let isutcnt = read_u32(h + 20)?;
        let isstdcnt = read_u32(h + 24)?;
        let leapcnt = read_u32(h + 28)?;
        let timecnt = read_u32(h + 32)?;
        let typecnt = read_u32(h + 36)?;
        let charcnt = read_u32(h + 40)?;
        let mut pos = h + 44;
        let mut transitions = Vec::with_capacity(timecnt);
        for _ in 0..timecnt {
            let t = i64::from_be_bytes(bytes.get(pos..pos + 8)?.try_into().ok()?);
            transitions.push(t);
            pos += 8;
        }
        let type_indices = bytes.get(pos..pos + timecnt)?.to_vec();
        pos += timecnt;
        let mut offsets = Vec::with_capacity(typecnt);
        for _ in 0..typecnt {
            let utoff = i32::from_be_bytes(bytes.get(pos..pos + 4)?.try_into().ok()?);
            offsets.push(utoff);
            pos += 6;
        }
        pos += charcnt + leapcnt * 12 + isstdcnt + isutcnt;
        let footer_posix = bytes
            .get(pos..)
            .and_then(|s| std::str::from_utf8(s).ok())
            .map(str::trim)
            .and_then(parse_posix_tz);
        return Some(TimezoneRule::Tzif {
            transitions,
            type_indices,
            offsets,
            footer_posix,
        });
    }

    // Fallback to v1 32-bit block.
    let mut pos = 44;
    let mut transitions = Vec::with_capacity(timecnt);
    for _ in 0..timecnt {
        let t = i32::from_be_bytes(bytes.get(pos..pos + 4)?.try_into().ok()?);
        transitions.push(i64::from(t));
        pos += 4;
    }
    let type_indices = bytes.get(pos..pos + timecnt)?.to_vec();
    pos += timecnt;
    let mut offsets = Vec::with_capacity(typecnt);
    for _ in 0..typecnt {
        let utoff = i32::from_be_bytes(bytes.get(pos..pos + 4)?.try_into().ok()?);
        offsets.push(utoff);
        pos += 6;
    }
    Some(TimezoneRule::Tzif {
        transitions,
        type_indices,
        offsets,
        footer_posix: None,
    })
}

fn parse_posix_tz(raw: &str) -> Option<PosixTz> {
    if raw.is_empty() {
        return None;
    }
    let (main, rules) = match raw.split_once(',') {
        Some((m, r)) => (m, Some(r)),
        None => (raw, None),
    };
    let (rest, std_off) = parse_posix_zone_and_offset(main)?;
    let dst_offset_secs = if rest.is_empty() {
        None
    } else if let Some((_, dst_off)) = parse_posix_zone_and_offset(rest) {
        Some(dst_off)
    } else {
        Some(std_off + 3600)
    };
    let dst_rule = rules.and_then(|r| {
        let (s, e) = r.split_once(',')?;
        Some((parse_posix_m_rule(s)?, parse_posix_m_rule(e)?))
    });
    Some(PosixTz {
        std_offset_secs: std_off,
        dst_offset_secs,
        dst_rule,
    })
}

fn parse_posix_zone_and_offset(s: &str) -> Option<(&str, i32)> {
    let bytes = s.as_bytes();
    let mut i = 0;
    if bytes.first() == Some(&b'<') {
        let close = s.find('>')?;
        i = close + 1;
    } else {
        while i < bytes.len() && bytes[i].is_ascii_alphabetic() {
            i += 1;
        }
    }
    if i == 0 {
        return None;
    }
    let rest = &s[i..];
    if rest.is_empty() {
        return None;
    }
    let mut j = 0;
    let rbytes = rest.as_bytes();
    let sign = if rbytes[0] == b'-' {
        j = 1;
        1 // POSIX sign is inverted relative to ISO UTC offset!
    } else if rbytes[0] == b'+' {
        j = 1;
        -1
    } else {
        -1
    };
    let start = j;
    while j < rbytes.len() && (rbytes[j].is_ascii_digit() || rbytes[j] == b':') {
        j += 1;
    }
    if j == start {
        return None;
    }
    let off_str = &rest[start..j];
    let mut parts = off_str.split(':');
    let h: i32 = parts.next()?.parse().ok()?;
    let m: i32 = parts.next().map(|v| v.parse().ok()).unwrap_or(Some(0))?;
    let sec: i32 = parts.next().map(|v| v.parse().ok()).unwrap_or(Some(0))?;
    Some((&rest[j..], sign * (h * 3600 + m * 60 + sec)))
}

fn parse_posix_m_rule(s: &str) -> Option<PosixRule> {
    let rest = s.strip_prefix('M')?;
    let (mwd, time) = match rest.split_once('/') {
        Some((a, b)) => (a, Some(b)),
        None => (rest, None),
    };
    let mut parts = mwd.split('.');
    let month: u8 = parts.next()?.parse().ok()?;
    let week: u8 = parts.next()?.parse().ok()?;
    let dow: u8 = parts.next()?.parse().ok()?;
    let time_secs = match time {
        None => 2 * 3600,
        Some(t) => {
            let mut tp = t.split(':');
            let h: i32 = tp.next()?.parse().ok()?;
            let m: i32 = tp.next().map(|v| v.parse().ok()).unwrap_or(Some(0))?;
            let sec: i32 = tp.next().map(|v| v.parse().ok()).unwrap_or(Some(0))?;
            h * 3600 + m * 60 + sec
        }
    };
    Some(PosixRule {
        month,
        week,
        dow,
        time_secs,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{
        CloudHost, HostCapabilities, HostConnectionState, HostSshConfig, RemoteAgentId,
        CLOUD_PROTOCOL_VERSION,
    };

    fn make_host(isolation: IsolationMode, allow_single: bool) -> CloudHost {
        CloudHost {
            host_id: HostId::from("host-a"),
            label: "开发机 A".into(),
            ssh: HostSshConfig {
                ssh_target: "dev-a.example.com".into(),
                ..Default::default()
            },
            connection_state: HostConnectionState::Connected,
            allow_single_user_auto_push: allow_single,
            max_permission_ceiling: RemotePermissionMode::Default,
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
                git_version: Some("2.44.0".into()),
                disk_free_bytes: Some(10_000_000_000),
                isolation_mode: isolation,
                isolation_detail: None,
                supported_agents: vec![RemoteAgentId::Codex],
                guard_available: false,
                system_user: Some("dev".into()),
                service_path: None,
            }),
            last_error: None,
            last_connected_at_ms: Some(1),
            last_event_seq: 0,
            created_at_ms: 1,
            updated_at_ms: 1,
        }
    }

    fn base_opts(no_git: bool) -> TemplateOptions {
        TemplateOptions {
            workflow_id: WorkflowId::from("wf-1"),
            host_id: HostId::from("host-a"),
            project_id: Some(ProjectId::from("proj-1")),
            workspace_copy_id: None,
            no_git_mode: no_git,
            name: None,
            timezone: Some("Asia/Shanghai".into()),
            repo_ids: vec![RepoId::from("orders")],
            now_ms: 1000,
        }
    }

    fn trust_template_test(draft: &mut WorkflowDraft) {
        for n in &mut draft.nodes {
            if let WorkflowNodeConfig::Test {
                command,
                script_digest,
                trusted,
                ..
            } = &mut n.config
            {
                *command = "pnpm test".into();
                *script_digest = Some(format!("sha256:{}", crate::headless_ops::sha256_hex(command.as_bytes())));
                *trusted = true;
            }
        }
    }

    #[test]
    fn overnight_template_defaults_to_commit_await_review_and_passes_when_test_trusted() {
        let mut draft = build_template(WorkflowTemplateId::OvernightDev, base_opts(false));
        assert_eq!(draft.publish_mode, PublishMode::CommitAwaitReview);
        let host = make_host(IsolationMode::SingleUserScrubbed, false);

        // Before trusting test script -> fails preflight pinned to n_test.
        let before = validate_workflow(&draft, Some(&host));
        assert!(!before.valid);
        assert!(before
            .diagnostics
            .iter()
            .any(|d| d.code == "missing_test_command" && d.node_id.as_ref().map(NodeId::as_str) == Some("n_test")));

        trust_template_test(&mut draft);
        let after = validate_workflow(&draft, Some(&host));
        assert!(after.valid, "{:?}", after.diagnostics);
        assert!(!after.can_auto_push);
        assert!(after.summary_segments.iter().any(|s| s.text.contains("提交后待确认") || s.text.contains("停在待确认")));
    }

    #[test]
    fn single_user_auto_push_blocked_by_default_and_allowed_after_opt_in_with_notice() {
        let mut draft = build_template(WorkflowTemplateId::OvernightDev, base_opts(false));
        trust_template_test(&mut draft);
        draft.publish_mode = PublishMode::AutoPushNewBranch;
        for n in &mut draft.nodes {
            if let WorkflowNodeConfig::Push { publish_mode, .. } = &mut n.config {
                *publish_mode = PublishMode::AutoPushNewBranch;
            }
        }

        let default_host = make_host(IsolationMode::SingleUserScrubbed, false);
        let res = validate_workflow(&draft, Some(&default_host));
        assert!(!res.valid);
        assert!(!res.can_auto_push);
        assert!(res
            .diagnostics
            .iter()
            .any(|d| d.code == "single_user_auto_push_disabled"));

        let opt_in_host = make_host(IsolationMode::SingleUserScrubbed, true);
        let res = validate_workflow(&draft, Some(&opt_in_host));
        assert!(res.valid, "{:?}", res.diagnostics);
        assert!(res.can_auto_push);
        assert!(res
            .diagnostics
            .iter()
            .any(|d| d.code == "single_user_isolation_notice" && d.severity == "warning"));
    }

    #[test]
    fn validator_blocks_antigravity_in_agent_and_commit_nodes() {
        let mut draft = build_template(WorkflowTemplateId::OvernightDev, base_opts(false));
        trust_template_test(&mut draft);
        for n in &mut draft.nodes {
            if let WorkflowNodeConfig::Agent { agent, .. } = &mut n.config {
                *agent = "antigravity".into();
            }
            if let WorkflowNodeConfig::Commit { commit_agent, .. } = &mut n.config {
                *commit_agent = "antigravity".into();
            }
        }
        let res = validate_workflow(&draft, None);
        assert!(!res.valid);
        let agy_diags: Vec<_> = res
            .diagnostics
            .iter()
            .filter(|d| d.code == "antigravity_disallowed")
            .collect();
        assert_eq!(agy_diags.len(), 2);
    }

    #[test]
    fn validator_detects_unbounded_loops_publish_in_rework_and_parallel_write_conflicts() {
        let mut draft = build_template(WorkflowTemplateId::OvernightDev, base_opts(false));
        trust_template_test(&mut draft);
        // Remove max_rework on rework edge + add loop from commit back to agent.
        for e in &mut draft.edges {
            if e.condition == WorkflowEdgeCondition::OnRework {
                e.max_rework = None;
            }
        }
        draft.edges.push(edge(
            "e_bad_loop",
            "n_commit",
            "n_agent",
            WorkflowEdgeCondition::OnRework,
            None,
            Some(2),
        ));
        let res = validate_workflow(&draft, None);
        assert!(res.diagnostics.iter().any(|d| d.code == "unbounded_rework"));
        assert!(res
            .diagnostics
            .iter()
            .any(|d| d.code == "publish_in_rework_loop"));

        // Parallel write conflict on the same repo without mergeAndRetest.
        let mut par = build_template(WorkflowTemplateId::Blank, base_opts(false));
        par.nodes.push(node(
            "n_par",
            WorkflowNodeKind::Parallel,
            "并行",
            200.0,
            250.0,
            WorkflowNodeConfig::Parallel {
                branch_labels: vec!["A".into(), "B".into()],
                on_sibling_failure: "letFinish".into(),
            },
        ));
        par.nodes.push(node(
            "n_a1",
            WorkflowNodeKind::Agent,
            "分支 A",
            100.0,
            350.0,
            WorkflowNodeConfig::Agent {
                agent: "codex".into(),
                prompt: "edit A".into(),
                model: None,
                effort: None,
                permission_mode: RemotePermissionMode::AcceptEdits,
                timeout_minutes: 10,
                wait_for_subagents: true,
                write_repo_ids: Some(vec![RepoId::from("orders")]),
                isolated_copy_key: None,
            },
        ));
        par.nodes.push(node(
            "n_a2",
            WorkflowNodeKind::Agent,
            "分支 B",
            300.0,
            350.0,
            WorkflowNodeConfig::Agent {
                agent: "codex".into(),
                prompt: "edit B".into(),
                model: None,
                effort: None,
                permission_mode: RemotePermissionMode::AcceptEdits,
                timeout_minutes: 10,
                wait_for_subagents: true,
                write_repo_ids: Some(vec![RepoId::from("orders")]),
                isolated_copy_key: None,
            },
        ));
        par.nodes.push(node(
            "n_join",
            WorkflowNodeKind::Join,
            "汇合",
            200.0,
            450.0,
            WorkflowNodeConfig::Join {
                wait_mode: "allRequired".into(),
                merge_strategy: "distinctRepos".into(),
            },
        ));
        par.edges = vec![
            edge("e1", "n_trigger", "n_workspace", WorkflowEdgeCondition::Always, None, None),
            edge("e2", "n_workspace", "n_par", WorkflowEdgeCondition::Always, None, None),
            edge("e3", "n_par", "n_a1", WorkflowEdgeCondition::Always, None, None),
            edge("e4", "n_par", "n_a2", WorkflowEdgeCondition::Always, None, None),
            edge("e5", "n_a1", "n_join", WorkflowEdgeCondition::Always, None, None),
            edge("e6", "n_a2", "n_join", WorkflowEdgeCondition::Always, None, None),
            edge("e7", "n_join", "n_report", WorkflowEdgeCondition::Always, None, None),
        ];
        let res = validate_workflow(&par, None);
        assert!(res
            .diagnostics
            .iter()
            .any(|d| d.code == "parallel_write_conflict"));
    }

    #[test]
    fn no_git_template_omits_git_nodes_and_ends_in_save_snapshot() {
        let draft = build_template(WorkflowTemplateId::FolderProcess, base_opts(true));
        assert!(draft.no_git_mode);
        assert!(!draft.nodes.iter().any(|n| n.kind.is_git_only()));
        assert!(draft
            .nodes
            .iter()
            .any(|n| n.kind == WorkflowNodeKind::SaveSnapshot));
    }

    #[test]
    fn schedule_evaluator_handles_iana_timezones_and_misfire_overlap() {
        // 2027-01-01 00:30 Asia/Shanghai == 2026-12-31 16:30 UTC
        let trigger = WorkflowTriggerConfig {
            mode: "daily".into(),
            time: Some("01:00".into()),
            timezone: "Asia/Shanghai".into(),
            misfire_policy: MisfirePolicy::CatchUpOnce,
            misfire_window_minutes: 60,
            overlap_policy: OverlapPolicy::Skip,
            ..Default::default()
        };
        let after = Utc.with_ymd_and_hms(2026, 12, 31, 16, 30, 0).unwrap().timestamp_millis() as u64;
        let expected = Utc.with_ymd_and_hms(2026, 12, 31, 17, 0, 0).unwrap().timestamp_millis() as u64;
        assert_eq!(next_fire_at_ms(&trigger, after).unwrap(), Some(expected));

        // Missed by 30 minutes (within 60m window) -> catchUpOnce fires once.
        let now_30m = expected + 30 * 60_000;
        assert_eq!(
            evaluate_misfire(&trigger, after, now_30m, false).unwrap(),
            MisfireAction::RunNow {
                scheduled_at_ms: expected
            }
        );
        // Active run present -> OverlapPolicy::Skip skips.
        assert_eq!(
            evaluate_misfire(&trigger, after, now_30m, true).unwrap(),
            MisfireAction::SkipOverlap
        );
        // Missed by 90 minutes (> 60m window) -> skipped.
        let now_90m = expected + 90 * 60_000;
        assert_eq!(
            evaluate_misfire(&trigger, after, now_90m, false).unwrap(),
            MisfireAction::None
        );

        // Cron expression every 15 minutes on UTC.
        let cron_trigger = WorkflowTriggerConfig {
            mode: "cron".into(),
            cron_expr: Some("*/15 * * * *".into()),
            timezone: "UTC".into(),
            ..Default::default()
        };
        let t0 = Utc.with_ymd_and_hms(2027, 1, 1, 0, 2, 0).unwrap().timestamp_millis() as u64;
        let t15 = Utc.with_ymd_and_hms(2027, 1, 1, 0, 15, 0).unwrap().timestamp_millis() as u64;
        assert_eq!(next_fire_at_ms(&cron_trigger, t0).unwrap(), Some(t15));
    }
}
