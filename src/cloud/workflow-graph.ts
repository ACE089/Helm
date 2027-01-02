import { msg } from "../locale";
import type {
  AgentConfigStatus,
  CloudHost,
  EdgeId,
  HostId,
  NodeId,
  PreflightDiagnostic,
  PreflightQuickFix,
  ProjectId,
  PublishMode,
  WorkflowDraft,
  WorkflowEdge,
  WorkflowEdgeCondition,
  WorkflowNode,
  WorkflowNodeConfig,
  WorkflowNodeKind,
  WorkflowSummarySegment,
  WorkflowTemplateId,
  WorkflowValidationResult,
  WorkspaceCopyId,
} from "./types";

export const NODE_WIDTH = 264;
export const NODE_HEIGHT = 84;
export const LAYER_GAP_Y = 128;
export const COLUMN_GAP_X = 308;
export const CANVAS_ORIGIN_X = 180;
export const CANVAS_ORIGIN_Y = 64;

const BRANCH_PREFIX_RE = /^[a-z0-9][a-z0-9/_-]*\/?[a-z0-9._-]*$/;

export interface WorkflowNodeMeta {
  kind: WorkflowNodeKind;
  label: () => string;
  description: () => string;
  gitOnly?: boolean;
  noGitOnly?: boolean;
  singleton?: boolean;
  canDelete?: boolean;
  supportedOutcomes: WorkflowEdgeCondition[];
}

export const WORKFLOW_NODE_META: Record<WorkflowNodeKind, WorkflowNodeMeta> = {
  trigger: {
    kind: "trigger",
    label: () => msg("触发条件"),
    description: () => msg("手动运行、单次定时或按周期在目标主机自动启动"),
    singleton: true,
    canDelete: false,
    supportedOutcomes: ["always"],
  },
  workspace: {
    kind: "workspace",
    label: () => msg("任务空间"),
    description: () => msg("准备独立的远端 Worktree 或文件快照副本"),
    supportedOutcomes: ["always"],
  },
  agent: {
    kind: "agent",
    label: () => msg("智能体开发"),
    description: () => msg("在任务副本中运行 Codex、Claude Code 或其他受支持 CLI"),
    supportedOutcomes: ["onSuccess", "onFailure"],
  },
  test: {
    kind: "test",
    label: () => msg("运行测试"),
    description: () => msg("执行已信任的测试或检查脚本，以真实退出码判定结果"),
    supportedOutcomes: ["onSuccess", "onFailure", "onRework"],
  },
  review: {
    kind: "review",
    label: () => msg("审阅与确认"),
    description: () => msg("人工确认或智能体交叉审阅，支持带意见退回返工"),
    supportedOutcomes: ["onApproved", "onRework"],
  },
  parallel: {
    kind: "parallel",
    label: () => msg("同时执行"),
    description: () => msg("并行执行多个检查或独立仓库任务"),
    supportedOutcomes: ["always"],
  },
  join: {
    kind: "join",
    label: () => msg("汇合等待"),
    description: () => msg("等待所有必需并行分支通过后再继续"),
    supportedOutcomes: ["onSuccess", "onFailure"],
  },
  changeCheck: {
    kind: "changeCheck",
    label: () => msg("变更检查"),
    description: () => msg("检查变更范围、敏感文件以及是否有实际改动"),
    supportedOutcomes: ["onChanges", "onNoChanges"],
  },
  commit: {
    kind: "commit",
    label: () => msg("生成说明并提交"),
    description: () => msg("逐仓冻结已测试内容，生成提交说明并创建提交"),
    gitOnly: true,
    supportedOutcomes: ["onSuccess", "onFailure"],
  },
  push: {
    kind: "push",
    label: () => msg("发布新分支"),
    description: () => msg("仅推送至预授权的新任务分支，不修改主干或已有分支"),
    gitOnly: true,
    supportedOutcomes: ["onSuccess", "onFailure"],
  },
  saveSnapshot: {
    kind: "saveSnapshot",
    label: () => msg("保存结果快照"),
    description: () => msg("为无 Git 目录保存结果快照，等待在 Mac 对比并带回"),
    noGitOnly: true,
    supportedOutcomes: ["always"],
  },
  report: {
    kind: "report",
    label: () => msg("运行报告"),
    description: () => msg("汇总起点、变更、测试、提交与待审批记录"),
    singleton: true,
    canDelete: false,
    supportedOutcomes: [],
  },
};

export function availableNodeKinds(noGitMode: boolean): WorkflowNodeKind[] {
  const ordered: WorkflowNodeKind[] = [
    "workspace",
    "agent",
    "test",
    "review",
    "parallel",
    "join",
    "changeCheck",
    "commit",
    "push",
    "saveSnapshot",
  ];
  return ordered.filter((kind) => {
    const meta = WORKFLOW_NODE_META[kind];
    if (noGitMode && meta.gitOnly) return false;
    if (!noGitMode && meta.noGitOnly) return false;
    return true;
  });
}

let idCounter = 1;
function nextLocalId(prefix: string, existingIds: Set<string>): string {
  while (true) {
    const candidate = `${prefix}-${idCounter++}`;
    if (!existingIds.has(candidate)) {
      existingIds.add(candidate);
      return candidate;
    }
  }
}

export function defaultNodeConfig(kind: WorkflowNodeKind, noGitMode: boolean): WorkflowNodeConfig {
  switch (kind) {
    case "trigger":
      return {
        kind: "trigger",
        trigger: {
          mode: "daily",
          time: "01:00",
          timezone: "Asia/Shanghai",
          misfirePolicy: "catchUpOnce",
          misfireWindowMinutes: 120,
          overlapPolicy: "skip",
        },
      };
    case "workspace":
      return {
        kind: "workspace",
        sourceMode: noGitMode ? "uploadedSnapshot" : "gitBranch",
        baseBranch: noGitMode ? null : "origin/main",
        pinnedCommit: null,
        snapshotId: null,
        branchPrefix: "helm/task-",
        repoIds: [],
        createIsolatedWorktree: !noGitMode,
      };
    case "agent":
      return {
        kind: "agent",
        agent: "codex",
        prompt: "",
        model: null,
        effort: null,
        permissionMode: "review",
        timeoutMinutes: 45,
        waitForSubagents: true,
        writeRepoIds: [],
        isolatedCopyKey: null,
      };
    case "test":
      return {
        kind: "test",
        automationId: null,
        scriptName: msg("测试脚本"),
        command: "",
        scriptDigest: null,
        trusted: false,
        params: {},
        timeoutMinutes: 20,
        retries: 0,
        writeRepoIds: [],
        isolatedCopyKey: null,
      };
    case "review":
      return {
        kind: "review",
        reviewer: "human",
        agent: null,
        instructions: msg("检查关键逻辑、边界条件与回归测试覆盖"),
        passFeedbackOnRework: true,
        maxRework: 2,
        onReworkExhausted: "preserveAndStop",
      };
    case "parallel":
      return {
        kind: "parallel",
        branchLabels: [msg("分支 A"), msg("分支 B")],
        onSiblingFailure: "cancelOthers",
      };
    case "join":
      return {
        kind: "join",
        waitMode: "allRequired",
        mergeStrategy: "distinctRepos",
      };
    case "changeCheck":
      return {
        kind: "changeCheck",
        skipPublishOnNoChanges: true,
        scanSecrets: true,
        allowedPathGlobs: [],
        blockedPathGlobs: [".env*", "**/*.pem", "**/*.key"],
      };
    case "commit":
      return {
        kind: "commit",
        generateMessage: true,
        commitAgent: "codex",
        commitLanguage: "auto",
        commitCustomLanguage: null,
        commitInstructions: null,
        perRepo: true,
        freezeTestedTree: true,
      };
    case "push":
      return {
        kind: "push",
        publishMode: "commitAwaitReview",
        branchPrefix: "helm/task-",
        createNewBranchOnly: true,
        repoIds: [],
        trustedRemoteUrls: {},
        requireTestedTreeMatch: true,
        allowLocalDraftPublish: false,
      };
    case "saveSnapshot":
      return {
        kind: "saveSnapshot",
        labelTemplate: "result-{runId}",
        retainPreviousSnapshot: true,
      };
    case "report":
      return {
        kind: "report",
        includeSessionLink: true,
        includeDiffSummary: true,
        preserveCopyWhenUnbrought: true,
      };
  }
}

export function createNode(
  kind: WorkflowNodeKind,
  existingIds: Set<string>,
  opts?: {
    id?: NodeId;
    title?: string;
    noGitMode?: boolean;
    config?: WorkflowNodeConfig;
    position?: { x: number; y: number };
  },
): WorkflowNode {
  const id = opts?.id ?? nextLocalId(kind, existingIds);
  existingIds.add(id);
  return {
    id,
    kind,
    title: opts?.title ?? WORKFLOW_NODE_META[kind].label(),
    position: opts?.position ?? { x: CANVAS_ORIGIN_X, y: CANVAS_ORIGIN_Y },
    manualPosition: false,
    config: opts?.config ?? defaultNodeConfig(kind, Boolean(opts?.noGitMode)),
  };
}

export function createEdge(
  from: NodeId,
  to: NodeId,
  condition: WorkflowEdgeCondition,
  existingIds: Set<string>,
  opts?: { id?: EdgeId; label?: string | null; maxRework?: number | null },
): WorkflowEdge {
  const id = opts?.id ?? nextLocalId("edge", existingIds);
  existingIds.add(id);
  return {
    id,
    from,
    to,
    condition,
    label: opts?.label ?? defaultEdgeLabel(condition, opts?.maxRework),
    ...(opts?.maxRework !== undefined ? { maxRework: opts.maxRework } : {}),
  };
}

export function defaultEdgeLabel(condition: WorkflowEdgeCondition, maxRework?: number | null): string {
  switch (condition) {
    case "always":
      return "";
    case "onSuccess":
      return msg("通过");
    case "onFailure":
      return maxRework != null && maxRework > 0
        ? msg("失败 → 返工（最多 {count} 次）", { count: maxRework })
        : msg("失败");
    case "onApproved":
      return msg("审阅通过");
    case "onRework":
      return maxRework != null && maxRework > 0
        ? msg("需要修改（最多 {count} 次）", { count: maxRework })
        : msg("需要修改");
    case "onChanges":
      return msg("有变更");
    case "onNoChanges":
      return msg("无变更");
  }
}

// ---------------------------------------------------------------------------
// Built-in Templates (4 templates + automatic no-Git adaptation)
// ---------------------------------------------------------------------------

export interface CreateTemplateDraftOptions {
  workflowId: string;
  templateId: WorkflowTemplateId;
  hostId: HostId;
  projectId?: ProjectId | null;
  workspaceCopyId?: WorkspaceCopyId | null;
  noGitMode?: boolean;
  name?: string;
  repoIds?: string[];
  trustedTestScript?: {
    automationId?: string;
    scriptName: string;
    command: string;
    scriptDigest: string;
  };
  nowMs?: number;
}

export function createWorkflowFromTemplate(opts: CreateTemplateDraftOptions): WorkflowDraft {
  const nowMs = opts.nowMs ?? Date.now();
  const noGitMode = opts.templateId === "folderProcess" ? true : Boolean(opts.noGitMode);
  const nodeIds = new Set<string>();
  const edgeIds = new Set<string>();
  const repoIds = opts.repoIds ?? [];

  const nodes: WorkflowNode[] = [];
  const edges: WorkflowEdge[] = [];

  const triggerConfig = defaultNodeConfig("trigger", noGitMode);
  if (triggerConfig.kind === "trigger") {
    if (opts.templateId === "scheduledCheck") {
      triggerConfig.trigger = {
        mode: "weekly",
        weekdays: [1, 2, 3, 4, 5],
        time: "08:30",
        timezone: "Asia/Shanghai",
        misfirePolicy: "catchUpOnce",
        misfireWindowMinutes: 120,
        overlapPolicy: "skip",
      };
    } else if (opts.templateId === "folderProcess" || opts.templateId === "blank") {
      triggerConfig.trigger = {
        mode: "manual",
        timezone: "Asia/Shanghai",
        misfirePolicy: "skip",
        misfireWindowMinutes: 60,
        overlapPolicy: "skip",
      };
    }
  }

  const triggerNode = createNode("trigger", nodeIds, {
    id: "n-trigger",
    title: msg("触发条件"),
    noGitMode,
    config: triggerConfig,
  });
  nodes.push(triggerNode);

  if (opts.templateId === "blank") {
    const reportNode = createNode("report", nodeIds, {
      id: "n-report",
      title: msg("运行报告"),
      noGitMode,
    });
    nodes.push(reportNode);
    edges.push(createEdge(triggerNode.id, reportNode.id, "always", edgeIds));
  } else if (opts.templateId === "scheduledCheck") {
    const wsNode = createNode("workspace", nodeIds, {
      id: "n-workspace",
      title: noGitMode ? msg("复制文件快照") : msg("拉取仓库并创建副本"),
      noGitMode,
      config: {
        kind: "workspace",
        sourceMode: noGitMode ? "uploadedSnapshot" : "gitBranch",
        baseBranch: noGitMode ? null : "origin/main",
        pinnedCommit: null,
        snapshotId: null,
        branchPrefix: "helm/check-",
        repoIds,
        createIsolatedWorktree: !noGitMode,
      },
    });
    const testNode = createNode("test", nodeIds, {
      id: "n-test",
      title: opts.trustedTestScript?.scriptName || msg("执行检查脚本"),
      noGitMode,
      config: {
        kind: "test",
        automationId: opts.trustedTestScript?.automationId ?? null,
        scriptName: opts.trustedTestScript?.scriptName ?? msg("类型检查与测试"),
        command: opts.trustedTestScript?.command ?? "pnpm typecheck && pnpm test",
        scriptDigest: opts.trustedTestScript?.scriptDigest ?? null,
        trusted: Boolean(opts.trustedTestScript?.scriptDigest),
        params: {},
        timeoutMinutes: 20,
        retries: 0,
      },
    });
    const reviewNode = createNode("agent", nodeIds, {
      id: "n-agent",
      title: msg("分析与汇总问题"),
      noGitMode,
      config: {
        kind: "agent",
        agent: "codex",
        prompt: msg("只读检查最近提交和检查日志，按风险排序列出问题与建议修复方案。"),
        model: null,
        effort: "medium",
        permissionMode: "readOnly",
        timeoutMinutes: 20,
        waitForSubagents: true,
      },
    });
    const reportNode = createNode("report", nodeIds, {
      id: "n-report",
      title: msg("生成检查报告"),
      noGitMode,
    });
    nodes.push(wsNode, testNode, reviewNode, reportNode);
    edges.push(
      createEdge(triggerNode.id, wsNode.id, "always", edgeIds),
      createEdge(wsNode.id, testNode.id, "always", edgeIds),
      createEdge(testNode.id, reviewNode.id, "onSuccess", edgeIds),
      createEdge(testNode.id, reviewNode.id, "onFailure", edgeIds, { label: msg("附带失败日志分析") }),
      createEdge(reviewNode.id, reportNode.id, "onSuccess", edgeIds),
    );
  } else if (opts.templateId === "folderProcess" || noGitMode) {
    // Plain folder (no-Git) workflow: copy snapshot -> agent -> test -> changeCheck -> saveSnapshot -> report
    const wsNode = createNode("workspace", nodeIds, {
      id: "n-workspace",
      title: msg("复制文件快照"),
      noGitMode: true,
      config: {
        kind: "workspace",
        sourceMode: "uploadedSnapshot",
        baseBranch: null,
        pinnedCommit: null,
        snapshotId: null,
        branchPrefix: "",
        repoIds,
        createIsolatedWorktree: false,
      },
    });
    const agentNode = createNode("agent", nodeIds, {
      id: "n-agent",
      title: msg("智能体处理目录"),
      noGitMode: true,
      config: {
        kind: "agent",
        agent: "codex",
        prompt: msg("按说明整理并更新目录文件，保持无关文件不变，完成后总结修改清单。"),
        model: null,
        effort: "medium",
        permissionMode: "acceptEdits",
        timeoutMinutes: 30,
        waitForSubagents: true,
      },
    });
    const testNode = createNode("test", nodeIds, {
      id: "n-test",
      title: opts.trustedTestScript?.scriptName || msg("校验输出"),
      noGitMode: true,
      config: {
        kind: "test",
        automationId: opts.trustedTestScript?.automationId ?? null,
        scriptName: opts.trustedTestScript?.scriptName ?? msg("校验目录结果"),
        command: opts.trustedTestScript?.command ?? "",
        scriptDigest: opts.trustedTestScript?.scriptDigest ?? null,
        trusted: Boolean(opts.trustedTestScript?.scriptDigest),
        params: {},
        timeoutMinutes: 15,
        retries: 0,
      },
    });
    const checkNode = createNode("changeCheck", nodeIds, {
      id: "n-change-check",
      title: msg("对比文件变更"),
      noGitMode: true,
    });
    const snapshotNode = createNode("saveSnapshot", nodeIds, {
      id: "n-save-snapshot",
      title: msg("保存结果快照"),
      noGitMode: true,
    });
    const reportNode = createNode("report", nodeIds, {
      id: "n-report",
      title: msg("生成运行报告"),
      noGitMode: true,
    });
    nodes.push(wsNode, agentNode, testNode, checkNode, snapshotNode, reportNode);
    edges.push(
      createEdge(triggerNode.id, wsNode.id, "always", edgeIds),
      createEdge(wsNode.id, agentNode.id, "always", edgeIds),
      createEdge(agentNode.id, testNode.id, "onSuccess", edgeIds),
      createEdge(testNode.id, checkNode.id, "onSuccess", edgeIds),
      createEdge(testNode.id, agentNode.id, "onRework", edgeIds, { maxRework: 2 }),
      createEdge(checkNode.id, snapshotNode.id, "onChanges", edgeIds),
      createEdge(checkNode.id, reportNode.id, "onNoChanges", edgeIds),
      createEdge(snapshotNode.id, reportNode.id, "always", edgeIds),
    );
  } else {
    // Overnight dev template (Git): defaults to commitAwaitReview per policy update #10!
    const wsNode = createNode("workspace", nodeIds, {
      id: "n-workspace",
      title: msg("拉取仓库并创建 Worktree"),
      noGitMode: false,
      config: {
        kind: "workspace",
        sourceMode: "gitBranch",
        baseBranch: "origin/main",
        pinnedCommit: null,
        snapshotId: null,
        branchPrefix: "helm/nightly-",
        repoIds,
        createIsolatedWorktree: true,
      },
    });
    const agentNode = createNode("agent", nodeIds, {
      id: "n-agent",
      title: msg("交给 Codex 开发"),
      noGitMode: false,
      config: {
        kind: "agent",
        agent: "codex",
        prompt: msg("完成本次任务并补充对应回归测试，确保变更范围聚焦。"),
        model: null,
        effort: "medium",
        permissionMode: "acceptEdits",
        timeoutMinutes: 60,
        waitForSubagents: true,
        writeRepoIds: repoIds,
      },
    });
    const testNode = createNode("test", nodeIds, {
      id: "n-test",
      title: opts.trustedTestScript?.scriptName || msg("运行受信任测试脚本"),
      noGitMode: false,
      config: {
        kind: "test",
        automationId: opts.trustedTestScript?.automationId ?? null,
        scriptName: opts.trustedTestScript?.scriptName ?? msg("回归测试"),
        command: opts.trustedTestScript?.command ?? "",
        scriptDigest: opts.trustedTestScript?.scriptDigest ?? null,
        trusted: Boolean(opts.trustedTestScript?.scriptDigest),
        params: {},
        timeoutMinutes: 30,
        retries: 0,
      },
    });
    const checkNode = createNode("changeCheck", nodeIds, {
      id: "n-change-check",
      title: msg("检查变更范围"),
      noGitMode: false,
    });
    const commitNode = createNode("commit", nodeIds, {
      id: "n-commit",
      title: msg("生成提交说明并提交"),
      noGitMode: false,
    });
    const pushNode = createNode("push", nodeIds, {
      id: "n-push",
      title: msg("提交后待确认"),
      noGitMode: false,
      config: {
        kind: "push",
        publishMode: "commitAwaitReview",
        branchPrefix: "helm/nightly-",
        createNewBranchOnly: true,
        repoIds,
        trustedRemoteUrls: {},
        requireTestedTreeMatch: true,
        allowLocalDraftPublish: false,
      },
    });
    const reportNode = createNode("report", nodeIds, {
      id: "n-report",
      title: msg("生成运行报告"),
      noGitMode: false,
    });
    nodes.push(wsNode, agentNode, testNode, checkNode, commitNode, pushNode, reportNode);
    edges.push(
      createEdge(triggerNode.id, wsNode.id, "always", edgeIds),
      createEdge(wsNode.id, agentNode.id, "always", edgeIds),
      createEdge(agentNode.id, testNode.id, "onSuccess", edgeIds),
      createEdge(testNode.id, checkNode.id, "onSuccess", edgeIds),
      createEdge(testNode.id, agentNode.id, "onRework", edgeIds, { maxRework: 2 }),
      createEdge(testNode.id, reportNode.id, "onFailure", edgeIds, { label: msg("失败 → 保留现场") }),
      createEdge(checkNode.id, commitNode.id, "onChanges", edgeIds),
      createEdge(checkNode.id, reportNode.id, "onNoChanges", edgeIds, { label: msg("无变更 → 跳过提交") }),
      createEdge(commitNode.id, pushNode.id, "onSuccess", edgeIds),
      createEdge(pushNode.id, reportNode.id, "onSuccess", edgeIds),
    );
  }

  const defaultNames: Record<WorkflowTemplateId, string> = {
    overnightDev: msg("夜间开发"),
    scheduledCheck: msg("定时检查"),
    folderProcess: msg("目录处理"),
    blank: msg("空白工作流"),
  };

  const publishMode: PublishMode =
    noGitMode || opts.templateId === "scheduledCheck" || opts.templateId === "blank"
      ? "keepChanges"
      : "commitAwaitReview";

  const triggerNodeCfg = triggerNode.config.kind === "trigger" ? triggerNode.config.trigger : {
    mode: "manual" as const,
    timezone: "Asia/Shanghai",
    misfirePolicy: "skip" as const,
    misfireWindowMinutes: 60,
    overlapPolicy: "skip" as const,
  };

  const draft: WorkflowDraft = {
    workflowId: opts.workflowId,
    name: opts.name ?? defaultNames[opts.templateId],
    description: "",
    hostId: opts.hostId,
    projectId: opts.projectId ?? null,
    workspaceCopyId: opts.workspaceCopyId ?? null,
    templateId: opts.templateId,
    noGitMode,
    trigger: triggerNodeCfg,
    publishMode,
    publishScope: {
      publishMode,
      allowedRepoIds: repoIds,
      trustedRemoteUrls: {},
      baseBranches: {},
      branchPrefix: opts.templateId === "scheduledCheck" ? "helm/check-" : "helm/nightly-",
      allowedPathGlobs: [],
      blockedPathGlobs: [".env*", "**/*.pem", "**/*.key"],
      testScriptDigest: opts.trustedTestScript?.scriptDigest ?? null,
      maxDurationMinutes: 120,
      maxAgentTurns: 30,
      authorizedSnapshotId: null,
      acknowledgedSingleUserRisk: false,
    },
    nodes,
    edges,
    draftRevision: 1,
    publishedVersionId: null,
    updatedAtMs: nowMs,
  };

  return autoLayoutWorkflow(draft);
}

// ---------------------------------------------------------------------------
// Graph Editing Helpers (auto-rewire, parallel, bounded rework, delete impact)
// ---------------------------------------------------------------------------

function bumpDraft(draft: WorkflowDraft, patch: Partial<WorkflowDraft>, nowMs = Date.now()): WorkflowDraft {
  return {
    ...draft,
    ...patch,
    draftRevision: draft.draftRevision + 1,
    updatedAtMs: nowMs,
  };
}

function primaryConditionFor(kind: WorkflowNodeKind): WorkflowEdgeCondition {
  switch (kind) {
    case "trigger":
    case "workspace":
    case "parallel":
    case "saveSnapshot":
      return "always";
    case "review":
      return "onApproved";
    case "changeCheck":
      return "onChanges";
    default:
      return "onSuccess";
  }
}

export function isReworkEdge(edge: WorkflowEdge): boolean {
  return edge.condition === "onRework" || (edge.maxRework != null && edge.maxRework > 0);
}

export function insertNodeAfter(
  draft: WorkflowDraft,
  afterNodeId: NodeId,
  kind: WorkflowNodeKind,
  opts?: { title?: string; config?: WorkflowNodeConfig; nowMs?: number },
): { draft: WorkflowDraft; nodeId: NodeId } {
  const afterNode = draft.nodes.find((n) => n.id === afterNodeId);
  if (!afterNode) return { draft, nodeId: afterNodeId };

  const nodeIds = new Set(draft.nodes.map((n) => n.id));
  const edgeIds = new Set(draft.edges.map((e) => e.id));
  const newNode = createNode(kind, nodeIds, {
    title: opts?.title,
    noGitMode: draft.noGitMode,
    config: opts?.config,
    position: {
      x: afterNode.position.x,
      y: afterNode.position.y + LAYER_GAP_Y,
    },
  });

  // Rewire the primary outgoing forward edge of `afterNode` through `newNode`
  const forwardPrimary = draft.edges.find(
    (e) =>
      e.from === afterNodeId &&
      !isReworkEdge(e) &&
      (e.condition === primaryConditionFor(afterNode.kind) ||
        e.condition === "always" ||
        e.condition === "onSuccess" ||
        e.condition === "onApproved" ||
        e.condition === "onChanges"),
  );

  let nextEdges: WorkflowEdge[];
  if (forwardPrimary) {
    nextEdges = draft.edges.map((e) =>
      e.id === forwardPrimary.id ? { ...e, to: newNode.id } : e,
    );
    nextEdges.push(
      createEdge(newNode.id, forwardPrimary.to, primaryConditionFor(kind), edgeIds),
    );
  } else {
    nextEdges = [
      ...draft.edges,
      createEdge(afterNodeId, newNode.id, primaryConditionFor(afterNode.kind), edgeIds),
    ];
  }

  const nextNodes = [...draft.nodes, newNode];
  const updated = bumpDraft(draft, { nodes: nextNodes, edges: nextEdges }, opts?.nowMs);
  return { draft: relayoutAutoPositionedNodes(updated), nodeId: newNode.id };
}

export function insertNodeBetween(
  draft: WorkflowDraft,
  edgeId: EdgeId,
  kind: WorkflowNodeKind,
  opts?: { title?: string; config?: WorkflowNodeConfig; nowMs?: number },
): { draft: WorkflowDraft; nodeId: NodeId | null } {
  const edge = draft.edges.find((e) => e.id === edgeId);
  if (!edge) return { draft, nodeId: null };
  const fromNode = draft.nodes.find((n) => n.id === edge.from);
  const toNode = draft.nodes.find((n) => n.id === edge.to);
  const nodeIds = new Set(draft.nodes.map((n) => n.id));
  const edgeIds = new Set(draft.edges.map((e) => e.id));
  const newNode = createNode(kind, nodeIds, {
    title: opts?.title,
    noGitMode: draft.noGitMode,
    config: opts?.config,
    position: {
      x: fromNode && toNode ? Math.round((fromNode.position.x + toNode.position.x) / 2) : CANVAS_ORIGIN_X,
      y: fromNode && toNode ? Math.round((fromNode.position.y + toNode.position.y) / 2) : CANVAS_ORIGIN_Y,
    },
  });

  const nextEdges = draft.edges.map((e) => (e.id === edgeId ? { ...e, to: newNode.id } : e));
  nextEdges.push(createEdge(newNode.id, edge.to, primaryConditionFor(kind), edgeIds));
  const updated = bumpDraft(draft, { nodes: [...draft.nodes, newNode], edges: nextEdges }, opts?.nowMs);
  return { draft: relayoutAutoPositionedNodes(updated), nodeId: newNode.id };
}

export function addParallelBranches(
  draft: WorkflowDraft,
  afterNodeId: NodeId,
  branches: Array<{ kind: WorkflowNodeKind; title?: string; config?: WorkflowNodeConfig }>,
  nowMs?: number,
): { draft: WorkflowDraft; parallelNodeId: NodeId; joinNodeId: NodeId; branchNodeIds: NodeId[] } {
  const effectiveBranches =
    branches.length >= 2
      ? branches
      : [
          { kind: "test" as const, title: msg("并行检查 A") },
          { kind: "test" as const, title: msg("并行检查 B") },
        ];
  const nodeIds = new Set(draft.nodes.map((n) => n.id));
  const edgeIds = new Set(draft.edges.map((e) => e.id));
  const afterNode = draft.nodes.find((n) => n.id === afterNodeId);
  const baseX = afterNode?.position.x ?? CANVAS_ORIGIN_X;
  const baseY = (afterNode?.position.y ?? CANVAS_ORIGIN_Y) + LAYER_GAP_Y;

  const parallelNode = createNode("parallel", nodeIds, {
    title: msg("同时执行"),
    noGitMode: draft.noGitMode,
    config: {
      kind: "parallel",
      branchLabels: effectiveBranches.map((b, i) => b.title ?? msg("分支 {index}", { index: i + 1 })),
      onSiblingFailure: "cancelOthers",
    },
    position: { x: baseX, y: baseY },
  });

  const branchNodes = effectiveBranches.map((b, idx) =>
    createNode(b.kind, nodeIds, {
      title: b.title,
      noGitMode: draft.noGitMode,
      config: b.config,
      position: {
        x: baseX + (idx - (effectiveBranches.length - 1) / 2) * COLUMN_GAP_X,
        y: baseY + LAYER_GAP_Y,
      },
    }),
  );

  const joinNode = createNode("join", nodeIds, {
    title: msg("等待全部完成"),
    noGitMode: draft.noGitMode,
    position: { x: baseX, y: baseY + LAYER_GAP_Y * 2 },
  });

  const forwardPrimary = draft.edges.find(
    (e) =>
      e.from === afterNodeId &&
      !isReworkEdge(e) &&
      (afterNode ? e.condition === primaryConditionFor(afterNode.kind) : true),
  );

  let nextEdges: WorkflowEdge[];
  if (forwardPrimary) {
    nextEdges = draft.edges.map((e) =>
      e.id === forwardPrimary.id ? { ...e, to: parallelNode.id } : e,
    );
    nextEdges.push(createEdge(joinNode.id, forwardPrimary.to, "onSuccess", edgeIds));
  } else {
    nextEdges = [
      ...draft.edges,
      createEdge(
        afterNodeId,
        parallelNode.id,
        afterNode ? primaryConditionFor(afterNode.kind) : "always",
        edgeIds,
      ),
    ];
  }

  for (const bn of branchNodes) {
    nextEdges.push(createEdge(parallelNode.id, bn.id, "always", edgeIds));
    nextEdges.push(createEdge(bn.id, joinNode.id, primaryConditionFor(bn.kind), edgeIds));
  }

  const nextNodes = [...draft.nodes, parallelNode, ...branchNodes, joinNode];
  const updated = bumpDraft(draft, { nodes: nextNodes, edges: nextEdges }, nowMs);
  return {
    draft: relayoutAutoPositionedNodes(updated),
    parallelNodeId: parallelNode.id,
    joinNodeId: joinNode.id,
    branchNodeIds: branchNodes.map((b) => b.id),
  };
}

export interface EdgeConnectionCheck {
  valid: boolean;
  reason?: string;
  quickFix?: PreflightQuickFix;
}

export function validateEdgeConnection(
  draft: WorkflowDraft,
  fromId: NodeId,
  toId: NodeId,
  condition: WorkflowEdgeCondition,
): EdgeConnectionCheck {
  if (fromId === toId) {
    return { valid: false, reason: msg("步骤不能直接连向自己") };
  }
  const from = draft.nodes.find((n) => n.id === fromId);
  const to = draft.nodes.find((n) => n.id === toId);
  if (!from || !to) {
    return { valid: false, reason: msg("找不到连线对应的步骤卡片") };
  }
  if (to.kind === "trigger") {
    return { valid: false, reason: msg("不能将流向连回触发条件起点") };
  }
  if (from.kind === "report") {
    return { valid: false, reason: msg("运行报告是流程终点，不能继续连向后续步骤") };
  }
  if (draft.noGitMode && (to.kind === "commit" || to.kind === "push")) {
    return { valid: false, reason: msg("无 Git 目录不支持提交或推送节点，请改用保存结果快照") };
  }
  if (condition === "onRework" && (from.kind === "commit" || from.kind === "push" || to.kind === "commit" || to.kind === "push")) {
    return { valid: false, reason: msg("提交与推送不能纳入自动返工循环") };
  }
  if (to.kind === "push" && from.kind !== "commit") {
    const hasUpstreamCommit = hasAncestorOfKind(draft, fromId, "commit");
    if (!hasUpstreamCommit) {
      return {
        valid: false,
        reason: msg("推送前还没有提交，请先添加提交步骤"),
        quickFix: {
          label: msg("添加提交步骤"),
          action: "insertCommitBeforePush",
          nodeId: toId,
        },
      };
    }
  }
  return { valid: true };
}

export function connectEdge(
  draft: WorkflowDraft,
  fromId: NodeId,
  toId: NodeId,
  condition: WorkflowEdgeCondition,
  opts?: { maxRework?: number | null; label?: string | null; nowMs?: number },
): { draft: WorkflowDraft; error?: string; quickFix?: PreflightQuickFix; edgeId?: EdgeId } {
  const check = validateEdgeConnection(draft, fromId, toId, condition);
  if (!check.valid) {
    return { draft, error: check.reason, quickFix: check.quickFix };
  }
  const edgeIds = new Set(draft.edges.map((e) => e.id));
  const maxRework =
    condition === "onRework" ? (opts?.maxRework ?? 2) : opts?.maxRework ?? undefined;

  // Replace existing edge with same (from, condition) except for parallel fan-out
  const fromNode = draft.nodes.find((n) => n.id === fromId);
  const allowMultipleSameCondition = fromNode?.kind === "parallel";
  const existing = draft.edges.find(
    (e) =>
      e.from === fromId &&
      ((allowMultipleSameCondition && e.to === toId && e.condition === condition) ||
        (!allowMultipleSameCondition && e.condition === condition)),
  );

  if (existing) {
    const nextEdges = draft.edges.map((e) =>
      e.id === existing.id
        ? {
            ...e,
            to: toId,
            label: opts?.label ?? defaultEdgeLabel(condition, maxRework),
            ...(maxRework !== undefined ? { maxRework } : {}),
          }
        : e,
    );
    return { draft: bumpDraft(draft, { edges: nextEdges }, opts?.nowMs), edgeId: existing.id };
  }

  const edge = createEdge(fromId, toId, condition, edgeIds, {
    label: opts?.label,
    maxRework,
  });
  return {
    draft: bumpDraft(draft, { edges: [...draft.edges, edge] }, opts?.nowMs),
    edgeId: edge.id,
  };
}

export function addBoundedRework(
  draft: WorkflowDraft,
  fromNodeId: NodeId,
  toNodeId: NodeId,
  maxRework = 2,
  nowMs?: number,
): { draft: WorkflowDraft; error?: string; edgeId?: EdgeId } {
  const bounded = Math.max(0, Math.floor(maxRework));
  return connectEdge(draft, fromNodeId, toNodeId, "onRework", {
    maxRework: bounded,
    nowMs,
  });
}

export function removeEdge(draft: WorkflowDraft, edgeId: EdgeId, nowMs?: number): WorkflowDraft {
  const nextEdges = draft.edges.filter((e) => e.id !== edgeId);
  if (nextEdges.length === draft.edges.length) return draft;
  return bumpDraft(draft, { edges: nextEdges }, nowMs);
}

export interface DeleteNodeImpact {
  canDelete: boolean;
  reason?: string;
  removedEdgeCount: number;
  willAutoReconnect: boolean;
  reconnectedFrom?: NodeId;
  reconnectedTo?: NodeId;
  breaksBranches: boolean;
  warnings: string[];
}

export function analyzeDeleteNodeImpact(draft: WorkflowDraft, nodeId: NodeId): DeleteNodeImpact {
  const node = draft.nodes.find((n) => n.id === nodeId);
  if (!node) {
    return {
      canDelete: false,
      reason: msg("未找到该步骤"),
      removedEdgeCount: 0,
      willAutoReconnect: false,
      breaksBranches: false,
      warnings: [],
    };
  }
  const meta = WORKFLOW_NODE_META[node.kind];
  if (meta.canDelete === false) {
    return {
      canDelete: false,
      reason: msg("「{title}」是固定端点步骤，不能删除", { title: node.title }),
      removedEdgeCount: 0,
      willAutoReconnect: false,
      breaksBranches: false,
      warnings: [],
    };
  }

  const incoming = draft.edges.filter((e) => e.to === nodeId);
  const outgoing = draft.edges.filter((e) => e.from === nodeId);
  const forwardIn = incoming.filter((e) => !isReworkEdge(e));
  const forwardOut = outgoing.filter((e) => !isReworkEdge(e));
  const reworkEdges = [...incoming, ...outgoing].filter(isReworkEdge);
  const warnings: string[] = [];

  if (reworkEdges.length > 0) {
    warnings.push(msg("将一并移除 {count} 条关联的返工回退路径", { count: reworkEdges.length }));
  }
  if (forwardIn.length > 1 || forwardOut.length > 1) {
    warnings.push(msg("删除该步骤会改变分支汇合或条件去向，请确认下游连线"));
  }
  if (node.kind === "commit" && draft.nodes.some((n) => n.kind === "push")) {
    warnings.push(msg("删除提交步骤后，下游推送节点将无法通过预检"));
  }
  if (node.kind === "test" && draft.publishMode === "autoPushNewBranch") {
    warnings.push(msg("删除测试步骤后，自动推送将被预检阻止"));
  }

  const canLinearBridge = forwardIn.length === 1 && forwardOut.length === 1;
  return {
    canDelete: true,
    removedEdgeCount: incoming.length + outgoing.length,
    willAutoReconnect: canLinearBridge,
    reconnectedFrom: canLinearBridge ? forwardIn[0].from : undefined,
    reconnectedTo: canLinearBridge ? forwardOut[0].to : undefined,
    breaksBranches: forwardIn.length > 1 || forwardOut.length > 1 || reworkEdges.length > 0,
    warnings,
  };
}

export function deleteNode(
  draft: WorkflowDraft,
  nodeId: NodeId,
  opts?: { autoReconnect?: boolean; nowMs?: number },
): WorkflowDraft {
  const impact = analyzeDeleteNodeImpact(draft, nodeId);
  if (!impact.canDelete) return draft;
  const edgeIds = new Set(draft.edges.map((e) => e.id));
  const incoming = draft.edges.filter((e) => e.to === nodeId && !isReworkEdge(e));
  const outgoing = draft.edges.filter((e) => e.from === nodeId && !isReworkEdge(e));
  const nextNodes = draft.nodes.filter((n) => n.id !== nodeId);
  const nextEdges = draft.edges.filter((e) => e.from !== nodeId && e.to !== nodeId);

  if (
    (opts?.autoReconnect ?? true) &&
    incoming.length === 1 &&
    outgoing.length === 1 &&
    incoming[0].from !== outgoing[0].to
  ) {
    const alreadyConnected = nextEdges.some(
      (e) => e.from === incoming[0].from && e.to === outgoing[0].to,
    );
    if (!alreadyConnected) {
      nextEdges.push(
        createEdge(incoming[0].from, outgoing[0].to, incoming[0].condition, edgeIds, {
          label: incoming[0].label,
        }),
      );
    }
  }

  return bumpDraft(draft, { nodes: nextNodes, edges: nextEdges }, opts?.nowMs);
}

/**
 * Updates node title/config WITHOUT touching manual or auto positions (§4.2).
 */
/** Matches the daemon's digest of the exact UTF-8 command, including whitespace. */
export async function workflowScriptDigest(command: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(command));
  return "sha256:" + Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function updateNode(
  draft: WorkflowDraft,
  nodeId: NodeId,
  patch: { title?: string; config?: WorkflowNodeConfig },
  nowMs?: number,
): WorkflowDraft {
  let changed = false;
  let nextTrigger = draft.trigger;
  let nextPublishMode = draft.publishMode;
  let nextPublishScope = draft.publishScope;
  let syncedBranchPrefix: string | null = null;

  const updatedNodes = draft.nodes.map((node) => {
    if (node.id !== nodeId) return node;
    changed = true;
    const config = patch.config ?? node.config;
    if (config.kind === "trigger") {
      nextTrigger = config.trigger;
    }
    if (config.kind === "workspace") {
      if (config.branchPrefix !== (node.config.kind === "workspace" ? node.config.branchPrefix : undefined)) {
        syncedBranchPrefix = config.branchPrefix;
        nextPublishScope = { ...nextPublishScope, branchPrefix: config.branchPrefix };
      }
    }
    if (config.kind === "test") {
      nextPublishScope = {
        ...nextPublishScope,
        testScriptDigest: config.trusted ? (config.scriptDigest ?? null) : null,
      };
    }
    if (config.kind === "push") {
      nextPublishMode = config.publishMode;
      if (config.branchPrefix !== (node.config.kind === "push" ? node.config.branchPrefix : undefined)) {
        syncedBranchPrefix = config.branchPrefix;
      }
      nextPublishScope = {
        ...nextPublishScope,
        publishMode: config.publishMode,
        branchPrefix: config.branchPrefix,
        allowedRepoIds: config.repoIds,
        trustedRemoteUrls: config.trustedRemoteUrls,
      };
    }
    return {
      ...node,
      title: patch.title ?? node.title,
      config,
    };
  });

  if (!changed) return draft;
  const nextNodes =
    syncedBranchPrefix !== null
      ? (() => {
          const prefix = syncedBranchPrefix;
          return updatedNodes.map((node) => {
            if (node.config.kind === "workspace" && node.config.branchPrefix !== prefix) {
              return { ...node, config: { ...node.config, branchPrefix: prefix } };
            }
            if (node.config.kind === "push" && node.config.branchPrefix !== prefix) {
              return { ...node, config: { ...node.config, branchPrefix: prefix } };
            }
            return node;
          });
        })()
      : updatedNodes;

  return bumpDraft(
    draft,
    {
      nodes: nextNodes,
      trigger: nextTrigger,
      publishMode: nextPublishMode,
      publishScope: nextPublishScope,
    },
    nowMs,
  );
}

/**
 * Moves one or more nodes (e.g. single drag or marquee drag). Never alters execution order (§4).
 */
export function moveNodes(
  draft: WorkflowDraft,
  positions: Record<NodeId, { x: number; y: number }>,
  nowMs?: number,
): WorkflowDraft {
  let changed = false;
  const nextNodes = draft.nodes.map((node) => {
    const pos = positions[node.id];
    if (!pos) return node;
    const x = Math.round(pos.x);
    const y = Math.round(pos.y);
    if (x === node.position.x && y === node.position.y && node.manualPosition) return node;
    changed = true;
    return { ...node, position: { x, y }, manualPosition: true };
  });
  if (!changed) return draft;
  return bumpDraft(draft, { nodes: nextNodes }, nowMs);
}

// ---------------------------------------------------------------------------
// Deterministic Layered Auto-Layout (pure TS, never mutates execution order)
// ---------------------------------------------------------------------------

export function autoLayoutWorkflow(draft: WorkflowDraft): WorkflowDraft {
  const layout = computeLayeredPositions(draft);
  return {
    ...draft,
    nodes: draft.nodes.map((node) => ({
      ...node,
      position: layout.get(node.id) ?? node.position,
      manualPosition: false,
    })),
  };
}

function relayoutAutoPositionedNodes(draft: WorkflowDraft): WorkflowDraft {
  const layout = computeLayeredPositions(draft);
  return {
    ...draft,
    nodes: draft.nodes.map((node) =>
      node.manualPosition ? node : { ...node, position: layout.get(node.id) ?? node.position },
    ),
  };
}

function computeLayeredPositions(draft: WorkflowDraft): Map<NodeId, { x: number; y: number }> {
  const forwardEdges = draft.edges.filter((e) => !isReworkEdge(e));
  const byId = new Map(draft.nodes.map((n) => [n.id, n]));
  const inDegree = new Map<NodeId, number>();
  const adj = new Map<NodeId, NodeId[]>();

  for (const node of draft.nodes) {
    inDegree.set(node.id, 0);
    adj.set(node.id, []);
  }
  for (const edge of forwardEdges) {
    if (!byId.has(edge.from) || !byId.has(edge.to)) continue;
    adj.get(edge.from)!.push(edge.to);
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  }

  // Kahn topological longest-path layer assignment (cycle-safe fallback)
  const layer = new Map<NodeId, number>();
  const queue: NodeId[] = [];
  for (const node of draft.nodes) {
    if ((inDegree.get(node.id) ?? 0) === 0) {
      queue.push(node.id);
      layer.set(node.id, 0);
    }
  }
  const visited = new Set<NodeId>();
  let head = 0;
  while (head < queue.length) {
    const u = queue[head++];
    visited.add(u);
    const uLayer = layer.get(u) ?? 0;
    for (const v of adj.get(u) ?? []) {
      layer.set(v, Math.max(layer.get(v) ?? 0, uLayer + 1));
      const nextIn = (inDegree.get(v) ?? 1) - 1;
      inDegree.set(v, nextIn);
      if (nextIn === 0) queue.push(v);
    }
  }
  // Place any unvisited cycle/orphan nodes sequentially below existing layers
  let maxLayer = 0;
  for (const l of layer.values()) if (l > maxLayer) maxLayer = l;
  for (const node of draft.nodes) {
    if (!visited.has(node.id)) {
      maxLayer += 1;
      layer.set(node.id, maxLayer);
    }
  }
  // Keep terminal report node on the final layer
  const reportNode = draft.nodes.find((n) => n.kind === "report");
  if (reportNode) {
    let highestNonReport = 0;
    for (const node of draft.nodes) {
      if (node.id !== reportNode.id) {
        highestNonReport = Math.max(highestNonReport, layer.get(node.id) ?? 0);
      }
    }
    const reportLayer = layer.get(reportNode.id) ?? 0;
    if (reportLayer <= highestNonReport) {
      layer.set(reportNode.id, highestNonReport + 1);
    }
  }

  const buckets = new Map<number, NodeId[]>();
  for (const node of draft.nodes) {
    const l = layer.get(node.id) ?? 0;
    const list = buckets.get(l) ?? [];
    list.push(node.id);
    buckets.set(l, list);
  }

  const positions = new Map<NodeId, { x: number; y: number }>();
  for (const [l, ids] of buckets.entries()) {
    const span = (ids.length - 1) * COLUMN_GAP_X;
    const startX = CANVAS_ORIGIN_X - span / 2;
    ids.forEach((id, idx) => {
      positions.set(id, {
        x: Math.round(startX + idx * COLUMN_GAP_X),
        y: Math.round(CANVAS_ORIGIN_Y + l * LAYER_GAP_Y),
      });
    });
  }
  return positions;
}

// ---------------------------------------------------------------------------
// Static Pre-Flight Validation (pinned to nodeId / edgeId, enforces #10 & §4.3)
// ---------------------------------------------------------------------------

function hasAncestorOfKind(draft: WorkflowDraft, targetId: NodeId, kind: WorkflowNodeKind): boolean {
  const byId = new Map(draft.nodes.map((n) => [n.id, n]));
  const revAdj = new Map<NodeId, NodeId[]>();
  for (const e of draft.edges) {
    if (isReworkEdge(e)) continue;
    const list = revAdj.get(e.to) ?? [];
    list.push(e.from);
    revAdj.set(e.to, list);
  }
  const seen = new Set<NodeId>([targetId]);
  const stack = [...(revAdj.get(targetId) ?? [])];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    if (byId.get(cur)?.kind === kind) return true;
    for (const prev of revAdj.get(cur) ?? []) stack.push(prev);
  }
  return false;
}

function canReachTargetWithoutKind(
  draft: WorkflowDraft,
  startId: NodeId,
  targetId: NodeId,
  requiredPredicate: (node: WorkflowNode) => boolean,
): boolean {
  const byId = new Map(draft.nodes.map((n) => [n.id, n]));
  const adj = new Map<NodeId, NodeId[]>();
  for (const e of draft.edges) {
    if (isReworkEdge(e)) continue;
    const list = adj.get(e.from) ?? [];
    list.push(e.to);
    adj.set(e.from, list);
  }
  const visited = new Set<NodeId>();
  const stack = [startId];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === targetId) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const node = byId.get(cur);
    if (!node) continue;
    if (cur !== startId && requiredPredicate(node)) continue;
    for (const nxt of adj.get(cur) ?? []) stack.push(nxt);
  }
  return false;
}

function canReachTargetWithoutTrustedTestPass(
  draft: WorkflowDraft,
  startId: NodeId,
  targetId: NodeId,
): boolean {
  const byId = new Map(draft.nodes.map((n) => [n.id, n]));
  const adj = new Map<NodeId, WorkflowEdge[]>();
  for (const e of draft.edges) {
    if (isReworkEdge(e)) continue;
    const list = adj.get(e.from) ?? [];
    list.push(e);
    adj.set(e.from, list);
  }
  const isTrustedTest = (node: WorkflowNode | undefined): boolean =>
    Boolean(
      node &&
        node.kind === "test" &&
        node.config.kind === "test" &&
        node.config.trusted &&
        node.config.scriptDigest &&
        node.config.command.trim(),
    );

  const visited = new Set<NodeId>();
  const stack = [startId];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === targetId) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const curIsTrustedTest = isTrustedTest(byId.get(cur));
    for (const edge of adj.get(cur) ?? []) {
      if (curIsTrustedTest && edge.condition === "onSuccess") continue;
      if (edge.to === targetId) return true;
      stack.push(edge.to);
    }
  }
  return false;
}

function findDirectedCycles(draft: WorkflowDraft): WorkflowEdge[][] {
  const adj = new Map<NodeId, WorkflowEdge[]>();
  for (const e of draft.edges) {
    const list = adj.get(e.from) ?? [];
    list.push(e);
    adj.set(e.from, list);
  }
  const cycles: WorkflowEdge[][] = [];
  const state = new Map<NodeId, 0 | 1 | 2>(); // 0 unvisited, 1 visiting, 2 done
  const edgeStack: WorkflowEdge[] = [];
  const nodeStack: NodeId[] = [];

  const dfs = (u: NodeId) => {
    state.set(u, 1);
    nodeStack.push(u);
    for (const edge of adj.get(u) ?? []) {
      const v = edge.to;
      const st = state.get(v) ?? 0;
      if (st === 1) {
        const idx = nodeStack.indexOf(v);
        if (idx >= 0) {
          cycles.push([...edgeStack.slice(idx), edge]);
        }
      } else if (st === 0) {
        edgeStack.push(edge);
        dfs(v);
        edgeStack.pop();
      }
    }
    nodeStack.pop();
    state.set(u, 2);
  };

  for (const node of draft.nodes) {
    if ((state.get(node.id) ?? 0) === 0) dfs(node.id);
  }
  return cycles;
}

export interface ValidationContext {
  host?: CloudHost | null;
  agentStatuses?: AgentConfigStatus[];
}

export function validateWorkflowDraft(
  draft: WorkflowDraft,
  context?: ValidationContext,
): WorkflowValidationResult {
  const diagnostics: PreflightDiagnostic[] = [];
  let diagSeq = 1;
  const pushDiag = (
    severity: "error" | "warning",
    code: string,
    message: string,
    opts?: { nodeId?: NodeId | null; edgeId?: EdgeId | null; quickFix?: PreflightQuickFix | null },
  ) => {
    diagnostics.push({
      id: `diag-${diagSeq++}`,
      severity,
      code,
      message,
      nodeId: opts?.nodeId ?? null,
      edgeId: opts?.edgeId ?? null,
      quickFix: opts?.quickFix ?? null,
    });
  };

  const triggers = draft.nodes.filter((n) => n.kind === "trigger");
  if (triggers.length === 0) {
    pushDiag("error", "MISSING_TRIGGER", msg("工作流缺少触发条件起点"));
  } else if (triggers.length > 1) {
    for (const t of triggers.slice(1)) {
      pushDiag("error", "MULTIPLE_TRIGGERS", msg("每个工作流只能有一个触发起点"), { nodeId: t.id });
    }
  }

  const startNode = triggers[0];
  const byId = new Map(draft.nodes.map((n) => [n.id, n]));

  if (draft.trigger.mode === "once" && (draft.trigger.atMs == null || !Number.isFinite(draft.trigger.atMs))) {
    pushDiag("error", "MISSING_ONCE_TIME", msg("单次计划必须设置执行时间"), {
      nodeId: startNode?.id ?? null,
    });
  }

  // Reachability from trigger
  const reachable = new Set<NodeId>();
  if (startNode) {
    const adj = new Map<NodeId, NodeId[]>();
    for (const e of draft.edges) {
      const list = adj.get(e.from) ?? [];
      list.push(e.to);
      adj.set(e.from, list);
    }
    const queue = [startNode.id];
    reachable.add(startNode.id);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const nxt of adj.get(cur) ?? []) {
        if (!reachable.has(nxt) && byId.has(nxt)) {
          reachable.add(nxt);
          queue.push(nxt);
        }
      }
    }
    for (const node of draft.nodes) {
      if (!reachable.has(node.id)) {
        pushDiag(
          "error",
          "UNREACHABLE_NODE",
          msg("步骤「{title}」无法从起点到达，请建立连线或移除", { title: node.title }),
          { nodeId: node.id },
        );
      }
    }
  }

  // Per-node checks
  for (const node of draft.nodes) {
    const cfg = node.config;
    if (draft.noGitMode && (node.kind === "commit" || node.kind === "push")) {
      pushDiag(
        "error",
        "GIT_NODE_IN_NOGIT_WORKFLOW",
        msg("无 Git 目录不能包含提交或推送步骤「{title}」", { title: node.title }),
        { nodeId: node.id },
      );
    }

    if (cfg.kind === "agent") {
      if (cfg.agent === "antigravity") {
        pushDiag(
          "error",
          "ANTIGRAVITY_FORBIDDEN_IN_WORKFLOW",
          msg("Antigravity 禁止参加后台工作流，请改用 Codex 或其他受支持智能体"),
          {
            nodeId: node.id,
            quickFix: {
              label: msg("改用 Codex"),
              action: "replaceAntigravityWithCodex",
              nodeId: node.id,
            },
          },
        );
      }
      if (!cfg.prompt.trim()) {
        pushDiag("error", "MISSING_AGENT_PROMPT", msg("请填写步骤「{title}」的任务提示词", { title: node.title }), {
          nodeId: node.id,
        });
      }
      const status = context?.agentStatuses?.find((s) => s.agent === cfg.agent);
      if (status && status.readiness !== "ready") {
        pushDiag(
          status.readiness === "unsupported" ? "error" : "warning",
          "AGENT_NOT_READY",
          msg("主机上的 {agent} 当前状态为「{state}」，运行前请先检查登录或配置", {
            agent: cfg.agent,
            state: status.readiness === "needsLogin" ? msg("需登录") : status.readiness,
          }),
          { nodeId: node.id },
        );
      }
    }

    if (cfg.kind === "test") {
      if (!cfg.command.trim()) {
        pushDiag("error", "MISSING_TEST_COMMAND", msg("请为「{title}」选择或填写测试脚本", { title: node.title }), {
          nodeId: node.id,
        });
      } else if (!cfg.trusted || !cfg.scriptDigest) {
        pushDiag(
          "error",
          "UNTRUSTED_TEST_SCRIPT",
          msg("测试脚本「{title}」尚未信任，启用前需核对脚本内容并信任", { title: node.title }),
          { nodeId: node.id },
        );
      }
    }

    if (cfg.kind === "commit") {
      if (cfg.commitAgent === ("antigravity" as unknown)) {
        pushDiag(
          "error",
          "ANTIGRAVITY_FORBIDDEN_IN_COMMIT",
          msg("Antigravity 禁止用于自动生成提交说明，请改用 Codex"),
          {
            nodeId: node.id,
            quickFix: {
              label: msg("改用 Codex"),
              action: "replaceAntigravityWithCodex",
              nodeId: node.id,
            },
          },
        );
      }
    }

    if (cfg.kind === "review") {
      if (cfg.reviewer === "agent" && cfg.agent === ("antigravity" as unknown)) {
        pushDiag(
          "error",
          "ANTIGRAVITY_FORBIDDEN_IN_REVIEW",
          msg("后台审阅步骤禁止使用 Antigravity，请改用 Codex"),
          {
            nodeId: node.id,
            quickFix: {
              label: msg("改用 Codex"),
              action: "replaceAntigravityWithCodex",
              nodeId: node.id,
            },
          },
        );
      }
    }

    if (cfg.kind === "workspace") {
      if (cfg.sourceMode === "uploadedSnapshot" && !cfg.snapshotId) {
        pushDiag(
          "error",
          "SNAPSHOT_NOT_UPLOADED",
          msg("尚未上传本机快照到主机，启用夜间计划前请先上传并确认"),
          { nodeId: node.id },
        );
      } else if (!draft.noGitMode && cfg.sourceMode === "gitBranch" && !cfg.baseBranch?.trim()) {
        pushDiag("error", "MISSING_BASE_BRANCH", msg("请指定起始 Git 分支"), { nodeId: node.id });
      } else if (!draft.noGitMode && cfg.sourceMode === "gitCommit" && !cfg.pinnedCommit?.trim()) {
        pushDiag("error", "MISSING_PINNED_COMMIT", msg("请指定起始提交标识"), { nodeId: node.id });
      } else if (
        cfg.sourceMode === "remoteDir" &&
        draft.nodes.some((n) => (n.kind === "commit" || n.kind === "push") && reachable.has(n.id))
      ) {
        pushDiag(
          "error",
          "REMOTE_DIR_NO_GIT_PUBLISH",
          msg("远端目录起点不支持提交或推送，请改用 Git 分支或提交起点"),
          { nodeId: node.id },
        );
      }
    }

    if (cfg.kind === "push") {
      if (!BRANCH_PREFIX_RE.test(cfg.branchPrefix.trim())) {
        pushDiag(
          "error",
          "INVALID_BRANCH_PREFIX",
          msg("任务分支前缀格式无效，建议使用 helm/task-"),
          { nodeId: node.id },
        );
      }
      if (startNode && canReachTargetWithoutKind(draft, startNode.id, node.id, (n) => n.kind === "commit")) {
        pushDiag(
          "error",
          "PUSH_WITHOUT_COMMIT",
          msg("存在绕过提交步骤直接推送的路径，请在推送前添加提交步骤"),
          {
            nodeId: node.id,
            quickFix: {
              label: msg("添加提交步骤"),
              action: "insertCommitBeforePush",
              nodeId: node.id,
            },
          },
        );
      }
      const wantsAutoPush = cfg.publishMode === "autoPushNewBranch" || draft.publishMode === "autoPushNewBranch";
      if (wantsAutoPush) {
        const usesLocalSnapshot = draft.nodes.some(
          (n) => n.config.kind === "workspace" && n.config.sourceMode === "uploadedSnapshot",
        );
        if (usesLocalSnapshot && !cfg.allowLocalDraftPublish) {
          pushDiag(
            "error",
            "LOCAL_DRAFT_AUTOPUSH_UNCONFIRMED",
            msg("携带本机草稿快照的任务默认停在待审阅，如需自动推送请明确确认并锁定该快照发布范围"),
            {
              nodeId: node.id,
              quickFix: {
                label: msg("改用提交后待确认"),
                action: "switchToCommitAwaitReview",
                nodeId: node.id,
              },
            },
          );
        }
        if (startNode && canReachTargetWithoutTrustedTestPass(draft, startNode.id, node.id)) {
          pushDiag(
            "error",
            "AUTOPUSH_WITHOUT_TRUSTED_TEST",
            msg("自动推送到新任务分支前必须经过已信任的测试脚本并通过"),
            {
              nodeId: node.id,
              quickFix: {
                label: msg("切换为提交后待确认"),
                action: "switchToCommitAwaitReview",
                nodeId: node.id,
              },
            },
          );
        }
        const host = context?.host;
        if (host?.maxPermissionCeiling === "readOnly") {
          pushDiag(
            "error",
            "HOST_READ_ONLY_CEILING",
            msg("目标主机权限上限为只读，禁止自动推送"),
            {
              nodeId: node.id,
              quickFix: {
                label: msg("打开主机策略"),
                action: "openHostPolicy",
                nodeId: node.id,
              },
            },
          );
        } else {
          const isolation = host?.capabilities?.isolationMode ?? "singleUserScrubbed";
          if (isolation !== "osSandbox" && !host?.allowSingleUserAutoPush) {
            pushDiag(
              "error",
              "SINGLE_USER_AUTOPUSH_DISABLED",
              msg("当前主机未开启单用户自动推送许可，默认仅允许提交后待确认。请改用「提交后待确认」，或在主机设置中明确开启单用户自动推送"),
              {
                nodeId: node.id,
                quickFix: {
                  label: msg("改用提交后待确认"),
                  action: "switchToCommitAwaitReview",
                  nodeId: node.id,
                },
              },
            );
          }
        }
      }
    }
  }

  // Directed cycles: must have bounded maxRework and must never include commit/push
  const cycles = findDirectedCycles(draft);
  for (const cycle of cycles) {
    const cycleNodes = new Set<NodeId>();
    for (const e of cycle) {
      cycleNodes.add(e.from);
      cycleNodes.add(e.to);
    }
    const includesPublish = [...cycleNodes].some((id) => {
      const k = byId.get(id)?.kind;
      return k === "commit" || k === "push";
    });
    if (includesPublish) {
      const backEdge = cycle[cycle.length - 1];
      pushDiag(
        "error",
        "PUBLISH_IN_REWORK_LOOP",
        msg("提交与推送步骤不能纳入自动返工循环"),
        { nodeId: backEdge.from, edgeId: backEdge.id },
      );
      continue;
    }
    const boundedEdge = cycle.find((e) => e.maxRework != null && e.maxRework > 0);
    if (!boundedEdge) {
      const backEdge = cycle[cycle.length - 1];
      pushDiag(
        "error",
        "UNBOUNDED_LOOP",
        msg("检测到没有次数上限的回退循环，请设置最大返工次数（建议 2 次）"),
        {
          nodeId: backEdge.from,
          edgeId: backEdge.id,
          quickFix: {
            label: msg("设为最多返工 2 次"),
            action: "setBoundedRework",
            edgeId: backEdge.id,
          },
        },
      );
    }
  }

  // Parallel write conflicts: sibling nodes fanning out from a parallel node writing same repo without distinct copy
  for (const pNode of draft.nodes.filter((n) => n.kind === "parallel")) {
    const branchTargets = draft.edges
      .filter((e) => e.from === pNode.id && !isReworkEdge(e))
      .map((e) => byId.get(e.to))
      .filter((n): n is WorkflowNode => Boolean(n));

    const writersByRepo = new Map<string, WorkflowNode[]>();
    for (const bn of branchTargets) {
      if (bn.config.kind === "agent" && bn.config.permissionMode !== "readOnly") {
        const repos = bn.config.writeRepoIds?.length ? bn.config.writeRepoIds : ["__default__"];
        for (const repo of repos) {
          const scopeKey = bn.config.isolatedCopyKey ? `${repo}::${bn.config.isolatedCopyKey}` : repo;
          const list = writersByRepo.get(scopeKey) ?? [];
          list.push(bn);
          writersByRepo.set(scopeKey, list);
        }
      }
    }
    for (const [, writers] of writersByRepo.entries()) {
      if (writers.length > 1) {
        pushDiag(
          "error",
          "PARALLEL_WRITE_CONFLICT",
          msg("并行步骤「{names}」同时写入同一仓库副本，请分配不同仓库或使用独立工作副本", {
            names: writers.map((w) => w.title).join(" / "),
          }),
          { nodeId: pNode.id },
        );
      }
    }
  }

  // Host health warnings
  if (context?.host) {
    if (context.host.connectionState !== "connected") {
      pushDiag("warning", "HOST_OFFLINE", msg("目标主机当前未连接，启用后需重连同步计划"));
    }
    if (context.host.capabilities && context.host.capabilities.lingerEnabled === false) {
      pushDiag(
        "warning",
        "LINGER_DISABLED",
        msg("主机未启用 systemd linger，登出后定时任务可能被系统停止"),
      );
    }
  }

  const hasErrors = diagnostics.some((d) => d.severity === "error");
  const canAutoPush =
    !draft.noGitMode &&
    !diagnostics.some(
      (d) =>
        d.code === "SINGLE_USER_AUTOPUSH_DISABLED" ||
        d.code === "HOST_READ_ONLY_CEILING" ||
        d.code === "LOCAL_DRAFT_AUTOPUSH_UNCONFIRMED" ||
        d.code === "AUTOPUSH_WITHOUT_TRUSTED_TEST" ||
        d.code === "PUSH_WITHOUT_COMMIT",
    );

  return {
    valid: !hasErrors,
    canPublish: !hasErrors,
    canAutoPush,
    diagnostics,
    summarySegments: buildWorkflowSummary(draft, context),
  };
}

export function applyPreflightQuickFix(
  draft: WorkflowDraft,
  fix: PreflightQuickFix,
  nowMs?: number,
): WorkflowDraft {
  switch (fix.action) {
    case "insertCommitBeforePush": {
      if (!fix.nodeId) return draft;
      const incoming = draft.edges.find((e) => e.to === fix.nodeId && !isReworkEdge(e));
      if (!incoming) return draft;
      return insertNodeBetween(draft, incoming.id, "commit", { nowMs }).draft;
    }
    case "insertTestBeforePush": {
      if (!fix.nodeId) return draft;
      const incoming = draft.edges.find((e) => e.to === fix.nodeId && !isReworkEdge(e));
      if (!incoming) return draft;
      return insertNodeBetween(draft, incoming.id, "test", { nowMs }).draft;
    }
    case "setBoundedRework": {
      if (!fix.edgeId) return draft;
      const nextEdges = draft.edges.map((e) =>
        e.id === fix.edgeId
          ? { ...e, condition: "onRework" as const, maxRework: 2, label: defaultEdgeLabel("onRework", 2) }
          : e,
      );
      return bumpDraft(draft, { edges: nextEdges }, nowMs);
    }
    case "switchToCommitAwaitReview": {
      const nextNodes = draft.nodes.map((n) =>
        n.config.kind === "push"
          ? { ...n, title: msg("提交后待确认"), config: { ...n.config, publishMode: "commitAwaitReview" as const } }
          : n,
      );
      return bumpDraft(
        draft,
        {
          nodes: nextNodes,
          publishMode: "commitAwaitReview",
          publishScope: { ...draft.publishScope, publishMode: "commitAwaitReview" },
        },
        nowMs,
      );
    }
    case "replaceAntigravityWithCodex": {
      if (!fix.nodeId) return draft;
      const target = draft.nodes.find((n) => n.id === fix.nodeId);
      if (!target) return draft;
      if (target.config.kind === "agent") {
        return updateNode(draft, target.id, { config: { ...target.config, agent: "codex" } }, nowMs);
      }
      if (target.config.kind === "commit") {
        return updateNode(draft, target.id, { config: { ...target.config, commitAgent: "codex" } }, nowMs);
      }
      if (target.config.kind === "review") {
        return updateNode(draft, target.id, { config: { ...target.config, agent: "codex" } }, nowMs);
      }
      return draft;
    }
    default:
      return draft;
  }
}

// ---------------------------------------------------------------------------
// Clickable Plain-Language Pre-Run Summary (§4.1 #4)
// ---------------------------------------------------------------------------

export function buildWorkflowSummary(
  draft: WorkflowDraft,
  context?: ValidationContext,
): WorkflowSummarySegment[] {
  const segments: WorkflowSummarySegment[] = [];
  const hostName = context?.host?.label || draft.hostId;
  const triggerNode = draft.nodes.find((n) => n.kind === "trigger");
  const wsNode = draft.nodes.find((n) => n.kind === "workspace");
  const agentNode = draft.nodes.find((n) => n.kind === "agent");
  const testNode = draft.nodes.find((n) => n.kind === "test");
  const pushNode = draft.nodes.find((n) => n.kind === "push");
  const commitNode = draft.nodes.find((n) => n.kind === "commit");
  const snapshotNode = draft.nodes.find((n) => n.kind === "saveSnapshot");

  const trig = triggerNode?.config.kind === "trigger" ? triggerNode.config.trigger : draft.trigger;
  const whenText =
    trig.mode === "manual"
      ? msg("手动启动时")
      : trig.mode === "once"
        ? trig.atMs != null
          ? msg("单次定时 {time}（{tz}）", {
              time: new Date(trig.atMs).toLocaleString(undefined, {
                month: "2-digit",
                day: "2-digit",
                hour: "2-digit",
                minute: "2-digit",
                hour12: false,
              }),
              tz: trig.timezone,
            })
          : msg("单次定时（未设置时间）")
        : trig.mode === "daily"
          ? msg("每天 {time}（{tz}）", { time: trig.time ?? "01:00", tz: trig.timezone })
          : trig.mode === "weekly"
            ? msg("按周计划 {time}（{tz}）", { time: trig.time ?? "01:00", tz: trig.timezone })
            : trig.mode === "monthly"
              ? msg("每月 {day} 日 {time}", { day: trig.dayOfMonth ?? 1, time: trig.time ?? "01:00" })
              : msg("按定时计划");

  segments.push({
    id: "sum-trigger",
    text: whenText,
    nodeId: triggerNode?.id ?? null,
    tone: "accent",
  });

  if (wsNode && wsNode.config.kind === "workspace") {
    const src =
      wsNode.config.sourceMode === "uploadedSnapshot"
        ? msg("在 {host} 基于已上传文件快照创建任务副本", { host: hostName })
        : wsNode.config.sourceMode === "remoteDir"
          ? msg("在 {host} 直接打开服务器目录", { host: hostName })
          : msg("在 {host} 从 {branch} 创建独立任务副本", {
              host: hostName,
              branch: wsNode.config.baseBranch || "origin/main",
            });
    segments.push({ id: "sum-workspace", text: `，${src}`, nodeId: wsNode.id });
  } else {
    segments.push({ id: "sum-host", text: msg("，在 {host} 执行", { host: hostName }), nodeId: null });
  }

  if (agentNode && agentNode.config.kind === "agent") {
    segments.push({
      id: "sum-agent",
      text: msg("，交给 {agent} 执行", { agent: agentNode.config.agent }),
      nodeId: agentNode.id,
      tone: "accent",
    });
  }

  if (testNode) {
    const reworkEdge = draft.edges.find((e) => e.from === testNode.id && isReworkEdge(e));
    const maxRework = reworkEdge?.maxRework ?? 0;
    const testText =
      maxRework > 0
        ? msg("。测试失败最多返工 {count} 次，仍失败则保留现场", { count: maxRework })
        : msg("。运行测试脚本，失败则保留现场并报告");
    segments.push({ id: "sum-test", text: testText, nodeId: testNode.id });
  }

  if (draft.noGitMode) {
    segments.push({
      id: "sum-snapshot",
      text: msg("。完成后保存结果快照，等待在 Mac 对比并带回。"),
      nodeId: snapshotNode?.id ?? null,
    });
  } else if (pushNode && pushNode.config.kind === "push") {
    const pMode = pushNode.config.publishMode;
    const pubText =
      pMode === "autoPushNewBranch"
        ? msg("。全部通过后自动推送到新任务分支 {prefix}{runId}，不合并主干。", {
            prefix: pushNode.config.branchPrefix,
            runId: "{runId}",
          })
        : pMode === "commitAwaitReview"
          ? msg("。全部通过后逐仓创建提交并停在待确认，不自动推送。")
          : msg("。完成后仅保留改动现场，不提交也不推送。");
    segments.push({
      id: "sum-publish",
      text: pubText,
      nodeId: pushNode.id,
      tone: pMode === "autoPushNewBranch" ? "warn" : "default",
    });
  } else if (commitNode) {
    segments.push({
      id: "sum-commit",
      text: msg("。全部通过后逐仓提交并等待本人确认。"),
      nodeId: commitNode.id,
    });
  } else {
    segments.push({ id: "sum-end", text: msg("。完成后保留改动并生成运行报告。"), nodeId: null });
  }

  return segments;
}

// ---------------------------------------------------------------------------
// Immutable Undo / Redo Command History
// ---------------------------------------------------------------------------

export interface WorkflowHistoryState {
  past: WorkflowDraft[];
  present: WorkflowDraft;
  future: WorkflowDraft[];
  maxDepth: number;
}

export function createWorkflowHistory(initial: WorkflowDraft, maxDepth = 100): WorkflowHistoryState {
  return { past: [], present: initial, future: [], maxDepth };
}

export function pushWorkflowHistory(
  history: WorkflowHistoryState,
  next: WorkflowDraft,
): WorkflowHistoryState {
  if (next === history.present) return history;
  const past = [...history.past, history.present];
  if (past.length > history.maxDepth) past.shift();
  return { ...history, past, present: next, future: [] };
}

export function undoWorkflowHistory(history: WorkflowHistoryState): WorkflowHistoryState {
  if (history.past.length === 0) return history;
  const previous = history.past[history.past.length - 1];
  return {
    ...history,
    past: history.past.slice(0, -1),
    present: previous,
    future: [history.present, ...history.future],
  };
}

export function redoWorkflowHistory(history: WorkflowHistoryState): WorkflowHistoryState {
  if (history.future.length === 0) return history;
  const [next, ...rest] = history.future;
  return {
    ...history,
    past: [...history.past, history.present],
    present: next,
    future: rest,
  };
}

export function canUndoWorkflow(history: WorkflowHistoryState): boolean {
  return history.past.length > 0;
}

export function canRedoWorkflow(history: WorkflowHistoryState): boolean {
  return history.future.length > 0;
}
