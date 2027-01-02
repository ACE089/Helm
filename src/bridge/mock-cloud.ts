import { syncDeletesTarget, syncWritesTarget } from "../cloud/sync-actions";
import type {
  AgentConfigApplyRequest,
  AgentConfigPreview,
  AgentConfigStatus,
  ApprovalRequest,
  CloudBridge,
  CloudHost,
  CloudHostStatusEvent,
  DiscoveredRemoteRepo,
  HostDoctorReport,
  HostId,
  RequestReceipt,
  RunReport,
  RunSummary,
  SequencedCloudEvent,
  SyncApplyResult,
  SyncComparison,
  SyncDiffItem,
  SyncDirection,
  SyncRestorePoint,
  WorkflowDraft,
  WorkflowRecord,
  WorkspaceCopy,
} from "../cloud/types";
import { createWorkflowFromTemplate, validateWorkflowDraft } from "../cloud/workflow-graph";

const HOUR_MS = 3_600_000;
const MIN_MS = 60_000;

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function createMockCloudBridge(scenario: string): CloudBridge {
  const now = Date.now();
  const isNoGit = scenario === "cloud-nogit";
  const isConflict = scenario === "cloud-conflict";
  const isApproval = scenario === "cloud-approval";
  const isOffline = scenario === "cloud-offline";

  let idSeq = 100;
  let eventSeq = 12;
  const hostStatusHandlers = new Set<(event: CloudHostStatusEvent) => void>();
  const cloudEventHandlers = new Set<(event: SequencedCloudEvent) => void>();
  const eventLogByHost = new Map<HostId, SequencedCloudEvent[]>();

  const emitCloudEvent = (hostId: HostId, payload: SequencedCloudEvent["payload"]): SequencedCloudEvent => {
    const ev: SequencedCloudEvent = {
      hostId,
      seq: ++eventSeq,
      timestampMs: Date.now(),
      payload,
    };
    const list = eventLogByHost.get(hostId) ?? [];
    list.push(ev);
    eventLogByHost.set(hostId, list);
    for (const h of cloudEventHandlers) h(ev);
    return ev;
  };

  // --- Seed Hosts ---
  const primaryHostId = "host-dev-a";
  const hosts: CloudHost[] = [
    {
      hostId: primaryHostId,
      label: isNoGit ? "文档处理机 B" : "开发机 A",
      ssh: {
        sshTarget: isNoGit ? "docs-box.example.com" : "dev-a.example.com",
        port: 22,
        user: "dev",
        remoteBinPath: "~/.local/bin/helm-host",
      },
      connectionState: isOffline ? "disconnected" : "connected",
      allowSingleUserAutoPush: false, // Default commit-only per #10
      maxPermissionCeiling: "acceptEdits",
      capabilities: {
        os: "linux",
        arch: "x86_64",
        hostVersion: "0.3.0",
        protocolVersion: 1,
        systemdUserAvailable: true,
        lingerEnabled: !isOffline,
        lingerDetail: isOffline ? "Linger=no（请运行 loginctl enable-linger dev）" : "Linger=yes",
        serviceActive: !isOffline,
        gitAvailable: !isNoGit,
        gitVersion: isNoGit ? null : "2.45.2",
        diskFreeBytes: 64 * 1024 * 1024 * 1024,
        isolationMode: "singleUserScrubbed",
        isolationDetail: "单用户主机：智能体已剥离推送凭据与 Git 钩子；默认停在提交后待确认。",
        supportedAgents: ["codex", "claude", "opencode"],
        guardAvailable: false,
        systemUser: "dev",
        servicePath: "/home/dev/.local/bin:/usr/local/bin:/usr/bin:/bin",
      },
      lastError: isOffline ? "SSH 连接已断开（合盖或网络切换），远端已授权任务继续运行" : null,
      lastConnectedAtMs: isOffline ? now - 4 * HOUR_MS : now - 2 * MIN_MS,
      lastEventSeq: isOffline ? 10 : eventSeq,
      createdAtMs: now - 14 * 24 * HOUR_MS,
      updatedAtMs: now - 2 * MIN_MS,
    },
    {
      hostId: "host-sandbox-b",
      label: "构建沙箱机 C",
      ssh: {
        sshTarget: "builder-c.example.com",
        port: 22,
        user: "helm-runner",
        remoteBinPath: "/usr/local/bin/helm-host",
      },
      connectionState: "connected",
      allowSingleUserAutoPush: false,
      maxPermissionCeiling: "acceptEdits",
      capabilities: {
        os: "linux",
        arch: "aarch64",
        hostVersion: "0.3.0",
        protocolVersion: 1,
        systemdUserAvailable: true,
        lingerEnabled: true,
        lingerDetail: "Linger=yes",
        serviceActive: true,
        gitAvailable: true,
        gitVersion: "2.47.1",
        diskFreeBytes: 120 * 1024 * 1024 * 1024,
        isolationMode: "osSandbox",
        isolationDetail: "独立发布用户与只读工作区挂载已就绪，支持预授权自动推送新分支。",
        supportedAgents: ["codex", "claude"],
        guardAvailable: false,
        systemUser: "helm-runner",
        servicePath: "/usr/local/bin:/usr/bin:/bin",
      },
      lastError: null,
      lastConnectedAtMs: now - 5 * MIN_MS,
      lastEventSeq: eventSeq,
      createdAtMs: now - 7 * 24 * HOUR_MS,
      updatedAtMs: now - 5 * MIN_MS,
    },
  ];

  // --- Seed Remote Agent Configs ---
  const agentStatusesByHost = new Map<HostId, AgentConfigStatus[]>([
    [
      primaryHostId,
      [
        {
          hostId: primaryHostId,
          systemUser: "dev",
          scope: "host",
          projectId: null,
          agent: "codex",
          readiness: "ready",
          version: "0.178.0",
          binPath: "/home/dev/.local/bin/codex",
          servicePath: "/home/dev/.local/bin:/usr/local/bin:/usr/bin:/bin",
          loginSummary: "已通过设备授权登录",
          availableModels: [
            { id: "gpt-5.3-codex", name: "GPT-5.3 Codex", thoughtLevels: ["low", "medium", "high"], defaultEffort: "medium" },
            { id: "gpt-5.3-codex-mini", name: "GPT-5.3 Codex Mini", thoughtLevels: ["low", "medium"], defaultEffort: "low" },
          ],
          selectedModel: "gpt-5.3-codex",
          selectedEffort: "medium",
          permissionMode: "review",
          commitGenModel: "gpt-5.3-codex-mini",
          commitGenEffort: "low",
          managedProvider: null,
          backgroundWorkflowAllowed: true,
          commitGenAllowed: true,
          guardRequired: false,
          configRevision: "rev-codex-1",
          externallyModified: false,
          message: null,
        },
        {
          hostId: primaryHostId,
          systemUser: "dev",
          scope: "host",
          projectId: null,
          agent: "claude",
          readiness: "needsLogin",
          version: "2.1.348",
          binPath: "/home/dev/.local/bin/claude",
          servicePath: "/home/dev/.local/bin:/usr/local/bin:/usr/bin:/bin",
          loginSummary: "尚未登录（本地模式）",
          availableModels: [
            { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", thoughtLevels: ["low", "medium", "high"], defaultEffort: "medium" },
          ],
          selectedModel: "claude-sonnet-4-6",
          selectedEffort: "medium",
          permissionMode: "default",
          commitGenModel: "claude-sonnet-4-6",
          commitGenEffort: "low",
          managedProvider: {
            configured: true,
            profileName: "DeepSeek",
            baseUrl: "https://api.example.com/anthropic",
            keyTail: "cdef",
            route: "direct",
          },
          backgroundWorkflowAllowed: true,
          commitGenAllowed: true,
          guardRequired: false,
          guardReachable: false,
          guardGateOpen: false,
          configRevision: "rev-claude-1",
          externallyModified: false,
          message: "此 Linux 主机未安装 ClaudeGuard，已明确禁用受保护模式（不会静默降级）。",
        },
        {
          hostId: primaryHostId,
          systemUser: "dev",
          scope: "host",
          projectId: null,
          agent: "opencode",
          readiness: "needsLogin",
          version: "1.0.0",
          binPath: "/home/dev/.local/bin/opencode",
          servicePath: "/home/dev/.local/bin:/usr/local/bin:/usr/bin:/bin",
          loginSummary: "未配置密钥",
          availableModels: [],
          selectedModel: null,
          selectedEffort: null,
          permissionMode: "readOnly",
          managedProvider: null,
          backgroundWorkflowAllowed: true,
          commitGenAllowed: false,
          guardRequired: false,
          configRevision: "rev-opencode-1",
          externallyModified: false,
          message: null,
        },
      ],
    ],
    [
      "host-sandbox-b",
      [
        {
          hostId: "host-sandbox-b",
          systemUser: "helm-runner",
          scope: "host",
          projectId: null,
          agent: "codex",
          readiness: "ready",
          version: "0.178.0",
          binPath: "/usr/local/bin/codex",
          servicePath: "/usr/local/bin:/usr/bin:/bin",
          loginSummary: "已就绪",
          availableModels: [
            { id: "gpt-5.3-codex", name: "GPT-5.3 Codex", thoughtLevels: ["low", "medium", "high"], defaultEffort: "medium" },
          ],
          selectedModel: "gpt-5.3-codex",
          selectedEffort: "medium",
          permissionMode: "acceptEdits",
          commitGenModel: "gpt-5.3-codex",
          commitGenEffort: "low",
          managedProvider: null,
          backgroundWorkflowAllowed: true,
          commitGenAllowed: true,
          guardRequired: false,
          configRevision: "rev-sb-codex-1",
          externallyModified: false,
          message: null,
        },
      ],
    ],
  ]);

  // --- Seed Workspaces ---
  const shopCopyId = "copy-shop-042";
  const handbookCopyId = "copy-handbook-019";

  const workspaces: WorkspaceCopy[] = isNoGit
    ? [
        {
          workspaceCopyId: handbookCopyId,
          projectId: "proj-handbook",
          projectName: "产品手册",
          taskTitle: "整理接口文档与失效链接",
          hostId: primaryHostId,
          hostLabel: "文档处理机 B",
          entryMode: "createFromFolder",
          kind: "plainFolder",
          isGit: false,
          localRootPath: "/path/to/workspace/handbook",
          remoteProjectRoot: "/srv/folders/handbook",
          remoteTaskPath: "/srv/tasks/handbook-019",
          originLabel: "昨晚 22:30 的文件快照 · S19",
          originSnapshotId: "snap-s19",
          originTimestampMs: now - 9 * HOUR_MS,
          repos: [
            {
              repoId: "folder-handbook",
              name: "handbook",
              relPath: ".",
              localAbsPath: "/path/to/workspace/handbook",
              remoteAbsPath: "/srv/folders/handbook",
              taskAbsPath: "/srv/tasks/handbook-019",
              isGit: false,
              localBranch: null,
              remoteTaskBranch: null,
              gitRemoteName: null,
              gitRemoteUrl: null,
              pushTargetRemote: null,
              baselineCommit: null,
              baselineSnapshotId: "snap-s19",
              localChangedCount: 1,
              remoteChangedCount: 2,
              conflictCount: 1,
              syncState: "conflict",
            },
          ],
          activeWriteRunId: null,
          inputPinned: false,
          hasUnbroughtChanges: true,
          lastSyncedAtMs: now - 9 * HOUR_MS,
          createdAtMs: now - 9 * HOUR_MS,
          updatedAtMs: now - 20 * MIN_MS,
        },
      ]
    : [
        {
          workspaceCopyId: shopCopyId,
          projectId: "proj-shop",
          projectName: "商城",
          taskTitle: "修复重复退款",
          hostId: primaryHostId,
          hostLabel: "开发机 A",
          entryMode: "continueInCloud",
          kind: "gitMultiRepo",
          isGit: true,
          localRootPath: "/path/to/workspace/shop",
          remoteProjectRoot: "/srv/projects/shop",
          remoteTaskPath: "/srv/tasks/refund-042",
          originLabel: "昨晚 22:30 的本机快照 · S42",
          originSnapshotId: "snap-s42",
          originTimestampMs: now - 10 * HOUR_MS,
          repos: [
            {
              repoId: "repo-orders",
              name: "orders",
              relPath: "orders",
              localAbsPath: "/path/to/workspace/shop/orders",
              remoteAbsPath: "/srv/projects/shop/orders",
              taskAbsPath: "/srv/tasks/refund-042/orders",
              isGit: true,
              localBranch: "feature/pay",
              remoteTaskBranch: "helm/refund-042",
              gitRemoteName: "origin",
              gitRemoteUrl: "git@example.com:acme/orders.git",
              pushTargetRemote: "origin",
              baselineCommit: "a1b2c3d",
              baselineSnapshotId: "snap-s42",
              localChangedCount: 1,
              remoteChangedCount: 3,
              conflictCount: isConflict ? 2 : 1,
              syncState: "conflict",
            },
            {
              repoId: "repo-payments",
              name: "payments",
              relPath: "payments",
              localAbsPath: "/path/to/workspace/shop/payments",
              remoteAbsPath: "/srv/projects/shop/payments",
              taskAbsPath: "/srv/tasks/refund-042/payments",
              isGit: true,
              localBranch: "main",
              remoteTaskBranch: "helm/refund-042",
              gitRemoteName: "origin",
              gitRemoteUrl: "git@example.com:acme/payments.git",
              pushTargetRemote: "origin",
              baselineCommit: "e4f5a6b",
              baselineSnapshotId: "snap-s42",
              localChangedCount: 0,
              remoteChangedCount: 2,
              conflictCount: 0,
              syncState: "diverged",
            },
            {
              repoId: "folder-docs",
              name: "docs",
              relPath: "docs",
              localAbsPath: "/path/to/workspace/shop/docs",
              remoteAbsPath: "/srv/projects/shop/docs",
              taskAbsPath: "/srv/tasks/refund-042/docs",
              isGit: false,
              localBranch: null,
              remoteTaskBranch: null,
              gitRemoteName: null,
              gitRemoteUrl: null,
              pushTargetRemote: null,
              baselineCommit: null,
              baselineSnapshotId: "snap-s42",
              localChangedCount: 0,
              remoteChangedCount: 0,
              conflictCount: 0,
              syncState: "synced",
            },
          ],
          activeWriteRunId: null,
          inputPinned: false,
          hasUnbroughtChanges: true,
          lastSyncedAtMs: now - 10 * HOUR_MS,
          createdAtMs: now - 10 * HOUR_MS,
          updatedAtMs: now - 15 * MIN_MS,
        },
        {
          workspaceCopyId: "copy-remote-only-007",
          projectId: "proj-infra",
          projectName: "监控脚本",
          taskTitle: "远端巡检目录",
          hostId: "host-sandbox-b",
          hostLabel: "构建沙箱机 C",
          entryMode: "openRemoteDir",
          kind: "gitSingle",
          isGit: true,
          localRootPath: null, // Pure remote workspace
          remoteProjectRoot: "/srv/ops/monitor",
          remoteTaskPath: "/srv/ops/monitor",
          originLabel: "直接打开服务器目录",
          originSnapshotId: null,
          originTimestampMs: now - 24 * HOUR_MS,
          repos: [
            {
              repoId: "repo-monitor",
              name: "monitor",
              relPath: ".",
              localAbsPath: null,
              remoteAbsPath: "/srv/ops/monitor",
              taskAbsPath: "/srv/ops/monitor",
              isGit: true,
              localBranch: null,
              remoteTaskBranch: "main",
              gitRemoteName: "origin",
              gitRemoteUrl: "git@example.com:acme/monitor.git",
              pushTargetRemote: "origin",
              baselineCommit: "77aa88b",
              baselineSnapshotId: null,
              localChangedCount: 0,
              remoteChangedCount: 1,
              conflictCount: 0,
              syncState: "remoteOnly",
            },
          ],
          activeWriteRunId: null,
          inputPinned: false,
          hasUnbroughtChanges: true,
          lastSyncedAtMs: null,
          createdAtMs: now - 24 * HOUR_MS,
          updatedAtMs: now - 2 * HOUR_MS,
        },
      ];

  // --- Seed Sync Items & Restore Points ---
  const syncItemsByCopy = new Map<string, SyncDiffItem[]>();
  const seedGitSyncItems = (): SyncDiffItem[] => [
    {
      itemId: "diff-refund-retry",
      repoId: "repo-orders",
      repoName: "orders",
      repoRelPath: "orders",
      relPath: "src/refund.ts",
      kind: "textConflict",
      isBinary: false,
      isDelete: false,
      localExists: true,
      remoteExists: true,
      baseExists: true,
      additions: 4,
      deletions: 2,
      recommendedAction: "keepRemote",
      availableActions: ["keepLocal", "keepRemote", "useMerged", "saveCopy", "skip"],
      baseContent: "export const MAX_REFUND_RETRIES = 2;\nexport const REFUND_TIP = \"退款处理中\";\n",
      localContent: "export const MAX_REFUND_RETRIES = 3;\nexport const REFUND_TIP = \"退款处理中，请稍候\";\n",
      remoteContent: "export const MAX_REFUND_RETRIES = 4;\nexport const REFUND_TIP = \"退款处理中\";\n",
      conflictMarkers:
        "<<<<<<< 本机\nexport const MAX_REFUND_RETRIES = 3;\n=======\nexport const MAX_REFUND_RETRIES = 4;\n>>>>>>> 开发机 A\nexport const REFUND_TIP = \"退款处理中，请稍候\";\n",
      warning: "发送时为 2，本机改为 3，开发机 A 改为 4",
    },
    {
      itemId: "diff-copy-mergeable",
      repoId: "repo-orders",
      repoName: "orders",
      repoRelPath: "orders",
      relPath: "src/messages.ts",
      kind: "autoMergeable",
      isBinary: false,
      isDelete: false,
      localExists: true,
      remoteExists: true,
      baseExists: true,
      additions: 3,
      deletions: 1,
      recommendedAction: "useMerged",
      availableActions: ["useMerged", "keepLocal", "keepRemote", "skip"],
      baseContent: "export const TITLE = \"退款\";\nexport const RETRY_DELAY_MS = 500;\n",
      localContent: "export const TITLE = \"订单退款\";\nexport const RETRY_DELAY_MS = 500;\n",
      remoteContent: "export const TITLE = \"退款\";\nexport const RETRY_DELAY_MS = 1200;\n",
      mergedPreview: "export const TITLE = \"订单退款\";\nexport const RETRY_DELAY_MS = 1200;\n",
    },
    {
      itemId: "diff-payments-guard",
      repoId: "repo-payments",
      repoName: "payments",
      repoRelPath: "payments",
      relPath: "src/idempotency.ts",
      kind: "serverOnly",
      isBinary: false,
      isDelete: false,
      localExists: true,
      remoteExists: true,
      baseExists: true,
      additions: 24,
      deletions: 3,
      recommendedAction: "apply",
      availableActions: ["apply", "skip"],
      baseContent: "export function dedupeKey(id: string) { return id; }\n",
      localContent: "export function dedupeKey(id: string) { return id; }\n",
      remoteContent: "export function dedupeKey(orderId: string, attempt: number) { return `${orderId}:${attempt}`; }\n",
    },
    {
      itemId: "diff-local-notes",
      repoId: "repo-orders",
      repoName: "orders",
      repoRelPath: "orders",
      relPath: "docs/refund-notes.md",
      kind: "localOnly",
      isBinary: false,
      isDelete: false,
      localExists: true,
      remoteExists: true,
      baseExists: true,
      additions: 6,
      deletions: 0,
      recommendedAction: "keepLocal",
      availableActions: ["keepLocal", "apply", "skip"],
      baseContent: "# 退款说明\n",
      localContent: "# 退款说明\n\n补充了财务对账时间窗口。\n",
      remoteContent: "# 退款说明\n",
    },
    ...(isConflict
      ? [
          {
            itemId: "diff-del-mod",
            repoId: "repo-orders",
            repoName: "orders",
            repoRelPath: "orders",
            relPath: "src/legacy-refund.ts",
            kind: "deleteModifyConflict" as const,
            isBinary: false,
            isDelete: true,
            localExists: true,
            remoteExists: false,
            baseExists: true,
            additions: 0,
            deletions: 18,
            recommendedAction: "keepLocal" as const,
            availableActions: ["keepLocal", "confirmDelete", "saveCopy"] as SyncDiffItem["availableActions"],
            baseContent: "export function oldRefund() { return false; }\n",
            localContent: "export function oldRefund() { /* keep for fallback */ return false; }\n",
            remoteContent: null,
            warning: "开发机 A 删除了此文件，但本机已修改它；请明确选择保留或删除",
          },
          {
            itemId: "diff-bin-conflict",
            repoId: "repo-payments",
            repoName: "payments",
            repoRelPath: "payments",
            relPath: "fixtures/receipt-sample.png",
            kind: "binaryConflict" as const,
            isBinary: true,
            isDelete: false,
            localExists: true,
            remoteExists: true,
            baseExists: true,
            localSizeBytes: 18_420,
            remoteSizeBytes: 19_104,
            recommendedAction: "saveCopy" as const,
            availableActions: ["keepLocal", "keepRemote", "saveCopy", "skip"] as SyncDiffItem["availableActions"],
            warning: "二进制文件在两端均有修改，无法自动合并",
          },
        ]
      : []),
  ];

  const seedNoGitSyncItems = (): SyncDiffItem[] => [
    {
      itemId: "ng-intro-conflict",
      repoId: "folder-handbook",
      repoName: "handbook",
      repoRelPath: ".",
      relPath: "guide/intro.md",
      kind: "textConflict",
      isBinary: false,
      isDelete: false,
      localExists: true,
      remoteExists: true,
      baseExists: true,
      additions: 3,
      deletions: 1,
      recommendedAction: "useMerged",
      availableActions: ["keepLocal", "keepRemote", "useMerged", "saveCopy", "skip"],
      baseContent: "# 快速开始\n\n介绍基本配置步骤。\n",
      localContent: "# 快速上手指南\n\n介绍基本配置步骤。\n",
      remoteContent: "# 安装与快速开始\n\n介绍基本配置步骤与常见问题。\n",
      conflictMarkers: "<<<<<<< 本机\n# 快速上手指南\n=======\n# 安装与快速开始\n>>>>>>> 文档处理机 B\n",
      warning: "两端都修改了标题行，无 Git 模式下仍支持三方合并",
    },
    {
      itemId: "ng-api-server",
      repoId: "folder-handbook",
      repoName: "handbook",
      repoRelPath: ".",
      relPath: "guide/api.md",
      kind: "serverOnly",
      isBinary: false,
      isDelete: false,
      localExists: true,
      remoteExists: true,
      baseExists: true,
      additions: 14,
      deletions: 2,
      recommendedAction: "apply",
      availableActions: ["apply", "skip"],
      baseContent: "## 接口列表\n",
      localContent: "## 接口列表\n",
      remoteContent: "## 接口列表\n\n- 修复了 3 处失效相对链接\n",
    },
    {
      itemId: "ng-old-draft-del",
      repoId: "folder-handbook",
      repoName: "handbook",
      repoRelPath: ".",
      relPath: "guide/obsolete.md",
      kind: "serverOnly",
      isBinary: false,
      isDelete: true,
      localExists: true,
      remoteExists: false,
      baseExists: true,
      additions: 0,
      deletions: 12,
      recommendedAction: "confirmDelete",
      availableActions: ["confirmDelete", "skip"],
      warning: "远端已删除此文件，带回时需单独确认删除",
    },
  ];

  syncItemsByCopy.set(shopCopyId, seedGitSyncItems());
  syncItemsByCopy.set(handbookCopyId, seedNoGitSyncItems());

  const restorePointsByCopy = new Map<string, SyncRestorePoint[]>([
    [
      isNoGit ? handbookCopyId : shopCopyId,
      [
        {
          restorePointId: "rp-001",
          workspaceCopyId: isNoGit ? handbookCopyId : shopCopyId,
          side: "local",
          createdAtMs: now - 3 * HOUR_MS,
          label: "上次带回前恢复点（2 个文件）",
          fileCount: 2,
          batchStatus: "completed",
          paths: isNoGit ? ["guide/api.md", "guide/intro.md"] : ["orders/src/messages.ts", "payments/src/idempotency.ts"],
        },
      ],
    ],
  ]);

  // --- Seed Workflows ---
  const primaryDraft = createWorkflowFromTemplate({
    workflowId: isNoGit ? "wf-handbook-clean" : "wf-nightly-refund",
    templateId: isNoGit ? "folderProcess" : "overnightDev",
    hostId: primaryHostId,
    projectId: isNoGit ? "proj-handbook" : "proj-shop",
    workspaceCopyId: isNoGit ? handbookCopyId : shopCopyId,
    noGitMode: isNoGit,
    name: isNoGit ? "夜间文档整理" : "商城夜间修复",
    repoIds: isNoGit ? ["folder-handbook"] : ["repo-orders", "repo-payments"],
    trustedTestScript: {
      automationId: "auto-regression",
      scriptName: isNoGit ? "检查文档链接" : "订单与支付回归测试",
      command: isNoGit ? "node scripts/check-links.mjs" : "pnpm test:refund",
      scriptDigest: isNoGit
        ? "sha256:6b03ad12dd6b9925ca068bdc1a799b1965bb065a96b70e20b7d1fccf907bbdf9"
        : "sha256:d620fe2ed57fd4d44b753b73a4e6cd82408f415e81368f251f8981c7cc12e234",
    },
    nowMs: now - 12 * HOUR_MS,
  });
  for (const node of primaryDraft.nodes) {
    if (node.config.kind === "workspace" && node.config.sourceMode === "uploadedSnapshot") {
      node.config.snapshotId = "snap-s19";
    }
  }

  const workflows: WorkflowRecord[] = [
    {
      workflowId: primaryDraft.workflowId,
      draft: primaryDraft,
      published: {
        versionId: "wfv-1",
        workflowId: primaryDraft.workflowId,
        versionNumber: 1,
        publishedAtMs: now - 11 * HOUR_MS,
        enabled: true,
        nextFireAtMs: now + 6 * HOUR_MS,
        inputReady: true,
        inputSnapshotId: isNoGit ? "snap-s19" : "snap-s42",
        draftSnapshot: clone(primaryDraft),
      },
      lastRun: null,
    },
  ];

  // --- Seed Runs & Approvals ---
  const runReports = new Map<string, RunReport>();
  const primaryRunId = "run-042";
  const primaryReport: RunReport = {
    runId: primaryRunId,
    workflowId: primaryDraft.workflowId,
    workflowVersionId: "wfv-1",
    workflowName: primaryDraft.name,
    hostId: primaryHostId,
    hostLabel: hosts[0].label,
    workspaceCopyId: isNoGit ? handbookCopyId : shopCopyId,
    status: isApproval ? "partialSuccess" : isOffline ? "succeeded" : "succeeded",
    triggerKind: "scheduled",
    startedAtMs: now - 7 * HOUR_MS,
    endedAtMs: now - 6.5 * HOUR_MS,
    durationMs: 30 * MIN_MS,
    pendingApprovalCount: isApproval ? 2 : 0,
    summary: isApproval
      ? "orders 已推送到 helm/refund-042；payments 推送被远端拒绝，需核实后补推。"
      : isNoGit
        ? "已完成文档整理并保存结果快照 snap-s19-res，等待带回本机。"
        : isOffline
          ? "Mac 离线期间按计划跑完，2 个仓库已生成提交，等待本机审阅。"
          : "测试通过，已逐仓生成提交（默认停在提交后待确认）。",
    startSnapshotId: isNoGit ? "snap-s19" : "snap-s42",
    endSnapshotId: isNoGit ? "snap-s19-res" : "snap-s42-res",
    sessionId: "remote-sess-042",
    repos: isNoGit
      ? [
          {
            repoId: "folder-handbook",
            repoName: "handbook",
            relPath: ".",
            changedFiles: 3,
            pushStatus: "notRequested",
            retryable: false,
          },
        ]
      : [
          {
            repoId: "repo-orders",
            repoName: "orders",
            relPath: "orders",
            baselineCommit: "a1b2c3d",
            testedTreeOid: "4e91f0ab",
            commitHash: "9f3d12c",
            commitMessage: "fix(refund): prevent duplicate refund under concurrent retries",
            targetBranch: "helm/refund-042",
            changedFiles: 3,
            pushStatus: isApproval ? "pushed" : "awaitingReview",
            retryable: false,
          },
          {
            repoId: "repo-payments",
            repoName: "payments",
            relPath: "payments",
            baselineCommit: "e4f5a6b",
            testedTreeOid: "8c210def",
            commitHash: "7a4e81d",
            commitMessage: "fix(payments): enforce idempotency key per refund attempt",
            targetBranch: "helm/refund-042",
            changedFiles: 2,
            pushStatus: isApproval ? "failed" : "awaitingReview",
            error: isApproval ? "远端仓库返回 pre-receive hook 校验超时，未确认目标分支是否已创建" : null,
            retryable: isApproval,
          },
        ],
    stepAttempts: [
      {
        stepId: "step-1",
        nodeId: "n-workspace",
        nodeTitle: isNoGit ? "复制文件快照" : "拉取仓库并创建 Worktree",
        nodeKind: "workspace",
        attempt: 1,
        status: "succeeded",
        startedAtMs: now - 7 * HOUR_MS,
        endedAtMs: now - 7 * HOUR_MS + 12_000,
        summary: isNoGit ? "已复制快照 S19" : "已固定 2 个仓库基线并创建独立 Worktree",
      },
      {
        stepId: "step-2",
        nodeId: "n-agent",
        nodeTitle: isNoGit ? "智能体处理目录" : "交给 Codex 开发",
        nodeKind: "agent",
        attempt: 1,
        status: "succeeded",
        startedAtMs: now - 7 * HOUR_MS + 12_000,
        endedAtMs: now - 6.7 * HOUR_MS,
        summary: "本轮成功结束，子任务已全部收尾",
      },
      {
        stepId: "step-3",
        nodeId: "n-test",
        nodeTitle: isNoGit ? "检查文档链接" : "订单与支付回归测试",
        nodeKind: "test",
        attempt: 1,
        status: "succeeded",
        exitCode: 0,
        startedAtMs: now - 6.7 * HOUR_MS,
        endedAtMs: now - 6.6 * HOUR_MS,
        summary: "退出码 0（全部通过）",
      },
    ],
    pendingApprovalIds: isApproval ? ["appr-perm-01", "appr-stale-02"] : [],
    unfinishedStepIds: isApproval ? ["n-push"] : [],
    cleanupBlockedReason: "仍有未带回或待确认改动，自动清理已跳过此副本",
    receipt: isApproval
      ? {
          requestId: "req-push-payments-042",
          status: "pendingVerification",
          action: "cloud_retry_partial_push",
          updatedAtMs: now - 10 * MIN_MS,
          detail: "推送回执未到达，正在等待核实远端 refs/heads/helm/refund-042",
        }
      : null,
  };
  runReports.set(primaryRunId, primaryReport);
  workflows[0].lastRun = primaryReport;

  const approvals: ApprovalRequest[] = isApproval
    ? [
        {
          approvalId: "appr-perm-01",
          hostId: primaryHostId,
          hostLabel: hosts[0].label,
          workflowId: primaryDraft.workflowId,
          workflowName: primaryDraft.name,
          runId: primaryRunId,
          stepId: "step-agent-2",
          stepTitle: "交给 Codex 开发",
          repoNames: ["orders", "payments"],
          category: "permission",
          status: "pending",
          summary: "Codex 请求读取额外的集成测试夹具目录 /srv/shared/fixtures",
          rawRequest: "Read /srv/shared/fixtures/refund-cases.json",
          impact: "只读访问任务空间外的夹具文件，仅限本次步骤有效，不会扩大主机权限",
          dedupCount: 3,
          createdAtMs: now - 25 * MIN_MS,
          expiresAtMs: now + 35 * MIN_MS,
          staleness: {
            requestId: "req-appr-01",
            runId: primaryRunId,
            stepId: "step-agent-2",
            target: "/srv/tasks/refund-042",
            contentVersion: "tree:4e91f0ab",
          },
          workspaceDrifted: false,
          allowedActions: ["approveOnce", "deny"],
        },
        {
          approvalId: "appr-stale-02",
          hostId: primaryHostId,
          hostLabel: hosts[0].label,
          workflowId: primaryDraft.workflowId,
          workflowName: primaryDraft.name,
          runId: "run-041",
          stepId: "step-push-1",
          stepTitle: "发布新分支",
          repoNames: ["orders"],
          category: "publishScope",
          status: "pending",
          summary: "昨晚请求的分支推送审批（工作区内容已变化）",
          rawRequest: "git push origin HEAD:refs/heads/helm/refund-041",
          impact: "请求时的内容版本与当前任务目录不一致，批准将被服务端拒绝",
          dedupCount: 1,
          createdAtMs: now - 8 * HOUR_MS,
          expiresAtMs: now + 10 * MIN_MS,
          staleness: {
            requestId: "req-appr-02",
            runId: "run-041",
            stepId: "step-push-1",
            target: "orders@helm/refund-041",
            contentVersion: "tree:old-0001",
          },
          workspaceDrifted: true,
          allowedActions: ["approveOnce", "deny"],
        },
      ]
    : [];

  const receipts = new Map<string, RequestReceipt>();
  if (primaryReport.receipt) {
    receipts.set(primaryReport.receipt.requestId, primaryReport.receipt);
  }

  // Offline scenario seeds missed events waiting for catch-up on reconnect
  if (isOffline) {
    eventLogByHost.set(primaryHostId, [
      {
        hostId: primaryHostId,
        seq: 11,
        timestampMs: now - 6.8 * HOUR_MS,
        payload: {
          kind: "stepUpdated",
          runId: primaryRunId,
          step: primaryReport.stepAttempts[1],
        },
      },
      {
        hostId: primaryHostId,
        seq: 12,
        timestampMs: now - 6.5 * HOUR_MS,
        payload: {
          kind: "runUpdated",
          run: primaryReport,
        },
      },
    ]);
  }

  function copyName(path: string, direction: SyncDirection) {
    const ext = path.lastIndexOf(".");
    const index = ext > path.lastIndexOf("/") ? ext : path.length;
    return path.slice(0, index) + (direction === "toRemote" ? ".local-copy" : ".remote-copy") + path.slice(index);
  }

  const buildComparison = (workspaceCopyId: string, direction: SyncDirection): SyncComparison => {
    const ws = workspaces.find((w) => w.workspaceCopyId === workspaceCopyId);
    const items = clone(syncItemsByCopy.get(workspaceCopyId) ?? []);
    for (const item of items) {
      if (item.kind === "localOnly" || item.kind === "serverOnly") {
        const incoming = direction === "toRemote" ? item.kind === "localOnly" : item.kind === "serverOnly";
        item.recommendedAction = incoming ? (item.isDelete ? "confirmDelete" : "apply") : "skip";
        item.availableActions = incoming ? [item.recommendedAction, "skip"] : ["skip"];
      }
    }
    return {
      workspaceCopyId,
      direction,
      baselineSnapshotId: ws?.originSnapshotId ?? null,
      baselineLabel: ws?.originLabel ?? "昨晚 22:30 的快照",
      hasCommonBaseline: Boolean(ws?.originSnapshotId),
      comparedAtMs: Date.now(),
      localRevision: "local-rev-42",
      remoteRevision: "remote-rev-42",
      items,
      taskDiff: {
        changedFiles: items.filter((i) => i.kind !== "localOnly" && i.kind !== "identical").length,
        additions: items.reduce((sum, i) => sum + (i.additions ?? 0), 0),
        deletions: items.reduce((sum, i) => sum + (i.deletions ?? 0), 0),
        label: "本次任务改动（相对发送快照 S）",
      },
      commitDiff: {
        changedFiles: items.length,
        additions: items.reduce((sum, i) => sum + (i.additions ?? 0), 0) + 5,
        deletions: items.reduce((sum, i) => sum + (i.deletions ?? 0), 0),
        label: "拟提交改动（相对基线提交 A，含本机草稿）",
      },
      pushDiff: {
        changedFiles: ws?.isGit ? 5 : 0,
        additions: ws?.isGit ? 31 : 0,
        deletions: ws?.isGit ? 6 : 0,
        commitCount: ws?.isGit ? 2 : 0,
        label: ws?.isGit ? "相对 origin/main 的未推送提交（2 个）" : "无 Git 目录，不发布到代码托管平台",
      },
      bundlePlans:
        ws?.isGit && direction === "toRemote"
          ? [
              {
                repoId: "repo-orders",
                repoName: "orders",
                unpushedCommitCount: 2,
                commitRange: "origin/main..HEAD",
                estimatedBytes: 42_600,
                lacksCommonHistory: false,
                fileOnlyFallbackAvailable: true,
              },
            ]
          : [],
      excludedCount: 148,
      excludedCategories: ["node_modules", ".env*", "dist"],
      excludedWarnings: isConflict
        ? ["检测到 1 个符号链接指向工作区外部，已自动跳过，未纳入传输"]
        : [],
      activeWriteBlocked: Boolean(ws?.activeWriteRunId),
      warnings: isConflict ? ["存在冲突文件，请先处理冲突项或仅选择无冲突文件带回"] : [],
    };
  };

  return {
    cloudListHosts: async () => clone(hosts),

    cloudAddHost: async (input) => {
      const host: CloudHost = {
        hostId: `host-${++idSeq}`,
        label: input.label.trim(),
        ssh: { ...input.ssh },
        connectionState: "connected",
        allowSingleUserAutoPush: Boolean(input.allowSingleUserAutoPush),
        maxPermissionCeiling: input.maxPermissionCeiling ?? "acceptEdits",
        capabilities: {
          os: "linux",
          arch: "x86_64",
          hostVersion: "0.3.0",
          protocolVersion: 1,
          systemdUserAvailable: true,
          lingerEnabled: true,
          lingerDetail: "Linger=yes",
          serviceActive: true,
          gitAvailable: true,
          gitVersion: "2.45.2",
          diskFreeBytes: 48 * 1024 * 1024 * 1024,
          isolationMode: "singleUserScrubbed",
          isolationDetail: "单用户主机：默认停在提交后待确认。",
          supportedAgents: ["codex", "claude"],
          guardAvailable: false,
          systemUser: input.ssh.user ?? "dev",
          servicePath: "/usr/local/bin:/usr/bin:/bin",
        },
        lastError: null,
        lastConnectedAtMs: Date.now(),
        lastEventSeq: eventSeq,
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
      };
      hosts.push(host);
      return clone(host);
    },

    cloudUpdateHost: async (patch) => {
      const idx = hosts.findIndex((h) => h.hostId === patch.hostId);
      if (idx < 0) throw { code: "not_found", message: "找不到目标主机" };
      hosts[idx] = {
        ...hosts[idx],
        ...(patch.label !== undefined ? { label: patch.label } : {}),
        ...(patch.ssh !== undefined ? { ssh: { ...patch.ssh } } : {}),
        ...(patch.allowSingleUserAutoPush !== undefined
          ? { allowSingleUserAutoPush: patch.allowSingleUserAutoPush }
          : {}),
        ...(patch.maxPermissionCeiling !== undefined
          ? { maxPermissionCeiling: patch.maxPermissionCeiling }
          : {}),
        updatedAtMs: Date.now(),
      };
      return clone(hosts[idx]);
    },

    cloudRemoveHost: async (hostId) => {
      const idx = hosts.findIndex((h) => h.hostId === hostId);
      if (idx >= 0) hosts.splice(idx, 1);
    },

    cloudConnectHost: async (hostId) => {
      const host = hosts.find((h) => h.hostId === hostId);
      if (!host) throw { code: "not_found", message: "找不到目标主机" };
      host.connectionState = "connected";
      host.lastError = null;
      host.lastConnectedAtMs = Date.now();
      host.updatedAtMs = Date.now();
      if (host.capabilities) host.capabilities.serviceActive = true;
      const ev: CloudHostStatusEvent = {
        hostId,
        connectionState: "connected",
        lastError: null,
        lastConnectedAtMs: host.lastConnectedAtMs,
        capabilities: host.capabilities,
      };
      for (const h of hostStatusHandlers) h(ev);
      return clone(host);
    },

    cloudDisconnectHost: async (hostId) => {
      const host = hosts.find((h) => h.hostId === hostId);
      if (!host) throw { code: "not_found", message: "找不到目标主机" };
      host.connectionState = "disconnected";
      host.updatedAtMs = Date.now();
      return clone(host);
    },

    cloudDoctorHost: async (hostId): Promise<HostDoctorReport> => {
      const host = hosts.find((h) => h.hostId === hostId);
      if (!host || !host.capabilities) throw { code: "not_found", message: "主机不可用" };
      return {
        hostId,
        checkedAtMs: Date.now(),
        capabilities: clone(host.capabilities),
        checks: [
          {
            id: "ssh",
            label: "OpenSSH 连接与常驻服务",
            status: host.connectionState === "connected" ? "ok" : "error",
            detail: host.connectionState === "connected" ? "helm-host 0.3.0 运行正常" : "SSH 连接未建立",
          },
          {
            id: "linger",
            label: "systemd 用户级 linger",
            status: host.capabilities.lingerEnabled ? "ok" : "warn",
            detail: host.capabilities.lingerDetail ?? "未知",
            remediation: host.capabilities.lingerEnabled ? null : "在服务器执行 loginctl enable-linger $USER",
          },
          {
            id: "isolation",
            label: "发布隔离级别",
            status: host.capabilities.isolationMode === "osSandbox" ? "ok" : "warn",
            detail: host.capabilities.isolationDetail ?? "",
          },
        ],
        systemdUnitSnippet:
          "[Unit]\nDescription=Helm Host Daemon\n\n[Service]\nExecStart=%h/.local/bin/helm-host daemon\nRestart=on-failure\n\n[Install]\nWantedBy=default.target",
      };
    },

    cloudAgentConfigStatus: async (hostId) => clone(agentStatusesByHost.get(hostId) ?? []),

    cloudAgentConfigPreview: async (request: AgentConfigApplyRequest): Promise<AgentConfigPreview> => {
      const list = agentStatusesByHost.get(request.hostId) ?? [];
      const cur = list.find((s) => s.agent === request.agent);
      const changes: AgentConfigPreview["changes"] = [];
      const norm = (val: string | null | undefined) => (val?.trim() ? val.trim() : null);
      if (request.binPath !== undefined && norm(request.binPath) !== (cur?.binPath ?? null)) {
        changes.push({ op: "~", field: "binPath", before: cur?.binPath ?? "默认", after: norm(request.binPath) ?? "默认" });
      }
      if (request.model !== undefined && norm(request.model) !== (cur?.selectedModel ?? null)) {
        changes.push({ op: "~", field: "model", before: cur?.selectedModel ?? "默认", after: norm(request.model) ?? "默认" });
      }
      if (request.effort !== undefined && norm(request.effort) !== (cur?.selectedEffort ?? null)) {
        changes.push({ op: "~", field: "effort", before: cur?.selectedEffort ?? "默认", after: norm(request.effort) ?? "默认" });
      }
      if (request.commitGenModel !== undefined && norm(request.commitGenModel) !== (cur?.commitGenModel ?? null)) {
        changes.push({ op: "~", field: "commitGenModel", before: cur?.commitGenModel ?? "默认", after: norm(request.commitGenModel) ?? "默认" });
      }
      if (request.commitGenEffort !== undefined && norm(request.commitGenEffort) !== (cur?.commitGenEffort ?? null)) {
        changes.push({ op: "~", field: "commitGenEffort", before: cur?.commitGenEffort ?? "默认", after: norm(request.commitGenEffort) ?? "默认" });
      }
      if (request.permissionMode && request.permissionMode !== cur?.permissionMode) {
        changes.push({ op: "~", field: "permissionMode", before: cur?.permissionMode, after: request.permissionMode });
      }
      if (request.apiKey) {
        changes.push({ op: "+", field: "apiKey", after: "••••（仅写入远端，不回显）" });
      }
      if (request.removeApiKey) {
        changes.push({ op: "-", field: "apiKey", before: "已配置密钥" });
      }
      return {
        hostId: request.hostId,
        agent: request.agent,
        targetDescription: `${request.hostId} · ${cur?.systemUser ?? "dev"} · ${request.scope}`,
        changes,
        warnings: [],
        requiresReauth: false,
        appliesToNewSessionsOnly: true,
      };
    },

    cloudAgentConfigApply: async (request: AgentConfigApplyRequest) => {
      const list = agentStatusesByHost.get(request.hostId) ?? [];
      const idx = list.findIndex((s) => s.agent === request.agent);
      if (idx < 0) throw { code: "not_found", message: "找不到该主机上的智能体配置" };
      const cur = list[idx];
      if (request.expectedRevision && request.expectedRevision !== cur.configRevision) {
        throw { code: "conflict", message: "远端配置已被外部修改，请重新读取后再保存" };
      }
      const norm = (val: string | null | undefined) => (val?.trim() ? val.trim() : null);
      const next: AgentConfigStatus = {
        ...cur,
        ...(request.binPath !== undefined ? { binPath: norm(request.binPath) } : {}),
        ...(request.model !== undefined ? { selectedModel: norm(request.model) } : {}),
        ...(request.effort !== undefined ? { selectedEffort: norm(request.effort) } : {}),
        ...(request.permissionMode !== undefined ? { permissionMode: request.permissionMode } : {}),
        ...(request.commitGenModel !== undefined ? { commitGenModel: norm(request.commitGenModel) } : {}),
        ...(request.commitGenEffort !== undefined ? { commitGenEffort: norm(request.commitGenEffort) } : {}),
        readiness: request.apiKey ? "ready" : cur.readiness,
        loginSummary: request.apiKey ? "已写入远端密钥" : request.removeApiKey ? "已移除远端密钥" : cur.loginSummary,
        configRevision: `rev-${request.agent}-${++idSeq}`,
      };
      list[idx] = next;
      agentStatusesByHost.set(request.hostId, list);
      return clone(next);
    },

    cloudAgentRedetect: async (hostId) => clone(agentStatusesByHost.get(hostId) ?? []),

    cloudAgentLoginStart: async (hostId, agent) => ({
      hostId,
      agent,
      mode: agent === "codex" ? "deviceCode" : "interactiveTerminal",
      verificationUrl: agent === "codex" ? "https://auth.example.com/device" : null,
      userCode: agent === "codex" ? "HELM-4291" : null,
      commandHint: agent === "codex" ? "codex login --device-auth" : `${agent} auth login`,
      expiresAtMs: Date.now() + 10 * MIN_MS,
      message: "请在远端主机完成登录，本机不会复制或读取 Mac 凭据。",
    }),

    cloudListWorkspaces: async (hostId) =>
      clone(hostId ? workspaces.filter((w) => w.hostId === hostId) : workspaces),

    cloudGetWorkspace: async (workspaceCopyId) =>
      clone(workspaces.find((w) => w.workspaceCopyId === workspaceCopyId) ?? null),

    cloudCreateWorkspace: async (request) => {
      const host = hosts.find((h) => h.hostId === request.hostId);
      const copyId = `copy-${++idSeq}`;
      const fromLocal = request.entryMode === "createFromFolder" || request.entryMode === "continueInCloud";
      const isGitWorkspace = request.entryMode !== "createFromFolder" && !request.fileOnlyFallback &&
        (!fromLocal || Boolean(request.remoteProjectRoot)) && Boolean(host?.capabilities?.gitAvailable ?? true);
      const ws: WorkspaceCopy = {
        workspaceCopyId: copyId,
        projectId: `proj-${copyId}`,
        projectName: request.projectName || "新项目",
        taskTitle: request.taskTitle || "云端任务",
        hostId: request.hostId,
        hostLabel: host?.label ?? request.hostId,
        entryMode: request.entryMode,
        kind: isGitWorkspace ? "gitSingle" : "plainFolder",
        isGit: isGitWorkspace,
        localRootPath: request.localRootPath ?? null,
        remoteProjectRoot: request.remoteProjectRoot ?? `/srv/projects/${request.projectName || "project"}`,
        remoteTaskPath: request.remoteTaskPath ?? `/srv/tasks/${copyId}`,
        originLabel:
          request.entryMode === "continueInCloud"
            ? `本机快照 · S${idSeq}`
            : request.entryMode === "createFromFolder"
              ? `文件快照 · S${idSeq}`
              : request.entryMode === "openRemoteDir"
                ? "直接打开服务器目录"
                : `Git ${request.gitBaseRef ?? "origin/main"}`,
        originSnapshotId: null,
        originTimestampMs: Date.now(),
        repos: [
          {
            repoId: `repo-${idSeq}`,
            name: request.projectName || "repo",
            relPath: ".",
            localAbsPath: request.localRootPath ?? null,
            remoteAbsPath: request.remoteProjectRoot ?? `/srv/projects/${request.projectName || "project"}`,
            taskAbsPath: request.remoteTaskPath ?? `/srv/tasks/${copyId}`,
            isGit: isGitWorkspace,
            localBranch: isGitWorkspace ? "main" : null,
            remoteTaskBranch: isGitWorkspace ? `helm/${copyId}` : null,
            gitRemoteName: isGitWorkspace ? "origin" : null,
            gitRemoteUrl: isGitWorkspace ? "git@example.com:acme/repo.git" : null,
            pushTargetRemote: isGitWorkspace ? "origin" : null,
            baselineCommit: isGitWorkspace ? "c0ffee1" : null,
            baselineSnapshotId: null,
            localChangedCount: 0,
            remoteChangedCount: 0,
            conflictCount: 0,
            syncState: fromLocal ? "uninitialized" : "remoteOnly",
          },
        ],
        activeWriteRunId: null,
        inputPinned: false,
        hasUnbroughtChanges: false,
        lastSyncedAtMs: null,
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
      };
      workspaces.unshift(ws);
      syncItemsByCopy.set(copyId, fromLocal ? [{
        itemId: "root:notes.md",
        repoId: ws.repos[0].repoId,
        repoName: ws.projectName,
        repoRelPath: ".",
        relPath: "notes.md",
        kind: "localOnly",
        isBinary: false,
        isDelete: false,
        localExists: true,
        remoteExists: false,
        baseExists: false,
        localContent: "# Notes",
        recommendedAction: "apply",
        availableActions: ["apply", "skip"],
      }] : []);
      const receipt: RequestReceipt = {
        requestId: request.requestId,
        status: "confirmed",
        action: "cloud_create_workspace",
        updatedAtMs: Date.now(),
        detail: `已在 ${ws.hostLabel} 创建独立任务副本 ${ws.remoteTaskPath}`,
      };
      receipts.set(receipt.requestId, receipt);
      emitCloudEvent(ws.hostId, { kind: "workspaceUpdated", workspace: ws });
      return { workspace: clone(ws), receipt };
    },

    cloudUpdateWorkspaceMappings: async (patch) => {
      const ws = workspaces.find((w) => w.workspaceCopyId === patch.workspaceCopyId);
      if (!ws) throw { code: "not_found", message: "找不到工作副本" };
      // Guard: forbid two repo mappings writing to the same real remote path
      const seenPaths = new Set<string>();
      for (const m of patch.mappings) {
        const norm = m.remoteAbsPath.replace(/\/+$/, "");
        if (seenPaths.has(norm)) {
          throw { code: "invalid_mapping", message: `两个仓库不能映射到同一远端目录：${norm}` };
        }
        seenPaths.add(norm);
      }
      ws.repos = ws.repos.map((r) => {
        const next = patch.mappings.find((m) => m.repoId === r.repoId);
        return next
          ? {
              ...r,
              localAbsPath: next.localAbsPath ?? r.localAbsPath,
              remoteAbsPath: next.remoteAbsPath,
              pushTargetRemote: next.pushTargetRemote ?? r.pushTargetRemote,
            }
          : r;
      });
      ws.updatedAtMs = Date.now();
      return clone(ws);
    },

    cloudDeleteWorkspace: async (workspaceCopyId, force) => {
      const idx = workspaces.findIndex((w) => w.workspaceCopyId === workspaceCopyId);
      if (idx < 0) return;
      if (workspaces[idx].hasUnbroughtChanges && !force) {
        throw { code: "unbrought_changes", message: "该副本仍有未带回改动，请确认后再移除" };
      }
      workspaces.splice(idx, 1);
    },

    cloudDiscoverRemoteRepos: async (_hostId, remotePath): Promise<DiscoveredRemoteRepo[]> => {
      if (isNoGit) {
        return [
          {
            name: remotePath.split("/").filter(Boolean).pop() || "folder",
            relPath: ".",
            remoteAbsPath: remotePath,
            isGit: false,
            dirtyFiles: 0,
          },
        ];
      }
      return [
        {
          name: "orders",
          relPath: "orders",
          remoteAbsPath: `${remotePath.replace(/\/+$/, "")}/orders`,
          isGit: true,
          currentBranch: "main",
          defaultBaseRef: "origin/main",
          gitRemoteUrl: "git@example.com:acme/orders.git",
          dirtyFiles: 0,
        },
        {
          name: "payments",
          relPath: "payments",
          remoteAbsPath: `${remotePath.replace(/\/+$/, "")}/payments`,
          isGit: true,
          currentBranch: "main",
          defaultBaseRef: "origin/main",
          gitRemoteUrl: "git@example.com:acme/payments.git",
          dirtyFiles: 1,
        },
      ];
    },

    cloudSyncCompare: async (workspaceCopyId, direction) => buildComparison(workspaceCopyId, direction),

    cloudSyncPreview: async (request) => {
      const items = syncItemsByCopy.get(request.workspaceCopyId) ?? [];
      const writePaths: string[] = [];
      const deletePaths: string[] = [];
      const saveCopyPaths: string[] = [];
      const unresolvedConflicts: string[] = [];

      for (const sel of request.selections) {
        const item = items.find((i) => i.itemId === sel.itemId);
        if (!item) continue;
        const full = item.repoRelPath === "." ? item.relPath : `${item.repoRelPath}/${item.relPath}`;
        if (!syncWritesTarget(sel.action, request.direction)) continue;
        if (syncDeletesTarget(item, request.direction, sel.action)) deletePaths.push(full);
        else if (sel.action === "saveCopy") saveCopyPaths.push(copyName(full, request.direction));
        else writePaths.push(full);
      }
      return {
        workspaceCopyId: request.workspaceCopyId,
        direction: request.direction,
        writePaths,
        deletePaths,
        saveCopyPaths,
        unresolvedConflicts,
        estimatedBytes: (writePaths.length + saveCopyPaths.length) * 4096,
        willCreateRestorePoint: writePaths.length + deletePaths.length + saveCopyPaths.length > 0,
        warnings:
          deletePaths.length > 0
            ? [`本次操作将删除 ${deletePaths.length} 个文件，写入前会自动创建恢复点`]
            : [],
      };
    },

    cloudSyncApply: async (request): Promise<SyncApplyResult> => {
      const items = syncItemsByCopy.get(request.workspaceCopyId) ?? [];
      const appliedPaths: string[] = [];
      const deletedPaths: string[] = [];
      const skippedPaths: string[] = [];
      const remaining: SyncDiffItem[] = [];

      for (const item of items) {
        const sel = request.selections.find((s) => s.itemId === item.itemId);
        const full = item.repoRelPath === "." ? item.relPath : `${item.repoRelPath}/${item.relPath}`;
        if (!sel || !syncWritesTarget(sel.action, request.direction)) {
          skippedPaths.push(full);
          remaining.push(item);
        } else if (syncDeletesTarget(item, request.direction, sel.action)) {
          deletedPaths.push(full);
        } else if (sel.action === "saveCopy") {
          appliedPaths.push(copyName(full, request.direction));
          remaining.push(item);
        } else {
          appliedPaths.push(full);
        }
      }
      syncItemsByCopy.set(request.workspaceCopyId, remaining);
      const ws = workspaces.find((w) => w.workspaceCopyId === request.workspaceCopyId);
      if (ws && !ws.originSnapshotId && request.direction === "toRemote" && appliedPaths.length) {
        ws.originSnapshotId = `snap-s${++idSeq}`;
        ws.lastSyncedAtMs = Date.now();
        ws.repos[0].baselineSnapshotId = ws.originSnapshotId;
        ws.repos[0].syncState = remaining.length ? "diverged" : "synced";
        emitCloudEvent(ws.hostId, { kind: "workspaceUpdated", workspace: ws });
      }

      const rp: SyncRestorePoint | null =
        appliedPaths.length + deletedPaths.length > 0
          ? {
              restorePointId: `rp-${++idSeq}`,
              workspaceCopyId: request.workspaceCopyId,
              side: request.direction === "toLocal" ? "local" : "remote",
              createdAtMs: Date.now(),
              label:
                request.direction === "toLocal"
                  ? `带回前恢复点（${appliedPaths.length + deletedPaths.length} 个文件）`
                  : `发送前恢复点（${appliedPaths.length + deletedPaths.length} 个文件）`,
              fileCount: appliedPaths.length + deletedPaths.length,
              batchStatus: "completed",
              paths: [...appliedPaths, ...deletedPaths],
            }
          : null;
      if (rp) {
        const list = restorePointsByCopy.get(request.workspaceCopyId) ?? [];
        list.unshift(rp);
        restorePointsByCopy.set(request.workspaceCopyId, list);
      }

      const receipt: RequestReceipt = {
        requestId: request.requestId,
        status: "confirmed",
        action: "cloud_sync_apply",
        updatedAtMs: Date.now(),
        detail: `已应用 ${appliedPaths.length} 个写入、${deletedPaths.length} 个删除，跳过 ${skippedPaths.length} 项`,
      };
      receipts.set(receipt.requestId, receipt);
      return {
        receipt,
        restorePoint: rp,
        appliedPaths,
        deletedPaths,
        skippedPaths,
        newBaselineSnapshotId: `snap-s${++idSeq}`,
        warnings: [],
      };
    },

    cloudSyncResolveConflict: async (request) => {
      const items = syncItemsByCopy.get(request.workspaceCopyId) ?? [];
      const idx = items.findIndex((i) => i.itemId === request.itemId);
      if (idx < 0) throw { code: "not_found", message: "找不到冲突文件" };
      const cur = items[idx];
      const resolved: SyncDiffItem = {
        ...cur,
        kind: "autoMergeable",
        mergedPreview:
          request.resolution.kind === "mergedText"
            ? request.resolution.text
            : request.resolution.kind === "keepLocal"
              ? cur.localContent
              : cur.remoteContent,
        recommendedAction:
          request.resolution.kind === "mergedText"
            ? "useMerged"
            : request.resolution.kind === "keepLocal"
              ? "keepLocal"
              : request.resolution.kind === "saveCopy"
                ? "saveCopy"
                : "keepRemote",
        warning: null,
      };
      return clone(resolved);
    },

    cloudSyncListRestorePoints: async (workspaceCopyId) =>
      clone(restorePointsByCopy.get(workspaceCopyId) ?? []),

    cloudSyncRestorePoint: async (requestId, workspaceCopyId, restorePointId) => {
      const list = restorePointsByCopy.get(workspaceCopyId) ?? [];
      const rp = list.find((p) => p.restorePointId === restorePointId);
      if (!rp) throw { code: "not_found", message: "找不到恢复点" };
      rp.batchStatus = "restored";
      const receipt: RequestReceipt = {
        requestId,
        status: "confirmed",
        action: "cloud_sync_restore_point",
        updatedAtMs: Date.now(),
        detail: `已从恢复点「${rp.label}」恢复 ${rp.fileCount} 个文件`,
      };
      receipts.set(receipt.requestId, receipt);
      return {
        receipt,
        restorePoint: clone(rp),
        appliedPaths: [...rp.paths],
        deletedPaths: [],
        skippedPaths: [],
        warnings: [],
      };
    },

    cloudSyncOpenInLocalWorktree: async (request) => {
      const receipt: RequestReceipt = {
        requestId: request.requestId,
        status: "confirmed",
        action: "cloud_sync_open_in_local_worktree",
        updatedAtMs: Date.now(),
        detail: `已在本机新建 Worktree：.worktree/${request.worktreeName}`,
      };
      receipts.set(receipt.requestId, receipt);
      return {
        receipt,
        localWorktreePath: `/path/to/workspace/shop/.worktree/${request.worktreeName}`,
        importedCommitByRepo: Object.fromEntries(request.repoIds.map((id) => [id, "9f3d12c"])),
        alreadyImportedRepos: [],
        warnings: [],
      };
    },

    cloudListWorkflows: async (hostId) =>
      clone(hostId ? workflows.filter((w) => w.draft.hostId === hostId) : workflows),

    cloudGetWorkflow: async (workflowId) =>
      clone(workflows.find((w) => w.workflowId === workflowId) ?? null),

    cloudCreateWorkflowFromTemplate: async (args) => {
      const draft = createWorkflowFromTemplate({
        workflowId: `wf-${++idSeq}`,
        templateId: args.templateId,
        hostId: args.hostId,
        projectId: args.projectId,
        workspaceCopyId: args.workspaceCopyId,
        noGitMode: args.noGitMode,
        name: args.name,
      });
      const workspace = workspaces.find((ws) => ws.workspaceCopyId === args.workspaceCopyId && ws.hostId === args.hostId);
      for (const node of draft.nodes) {
        if (node.config.kind === "workspace" && node.config.sourceMode === "uploadedSnapshot") {
          node.config.snapshotId = workspace?.originSnapshotId;
        }
      }
      const rec: WorkflowRecord = { workflowId: draft.workflowId, draft, published: null, lastRun: null };
      workflows.unshift(rec);
      return clone(rec);
    },

    cloudSaveWorkflowDraft: async (draft: WorkflowDraft) => {
      const idx = workflows.findIndex((w) => w.workflowId === draft.workflowId);
      const saved: WorkflowDraft = { ...clone(draft), updatedAtMs: Date.now() };
      if (idx >= 0) {
        workflows[idx] = { ...workflows[idx], draft: saved };
        return clone(workflows[idx]);
      }
      const rec: WorkflowRecord = { workflowId: saved.workflowId, draft: saved, published: null, lastRun: null };
      workflows.unshift(rec);
      return clone(rec);
    },

    cloudValidateWorkflow: async (draft: WorkflowDraft) => {
      const host = hosts.find((h) => h.hostId === draft.hostId) ?? null;
      const statuses = agentStatusesByHost.get(draft.hostId);
      return validateWorkflowDraft(draft, { host, agentStatuses: statuses });
    },

    cloudPublishWorkflow: async (workflowId, draftRevision) => {
      const idx = workflows.findIndex((w) => w.workflowId === workflowId);
      if (idx < 0) throw { code: "not_found", message: "找不到工作流" };
      const rec = workflows[idx];
      if (rec.draft.draftRevision !== draftRevision) {
        throw { code: "stale_draft", message: "草稿已更新，请先保存后再启用新版本" };
      }
      const host = hosts.find((h) => h.hostId === rec.draft.hostId) ?? null;
      const validation = validateWorkflowDraft(rec.draft, {
        host,
        agentStatuses: agentStatusesByHost.get(rec.draft.hostId),
      });
      if (!validation.canPublish) {
        throw { code: "validation_failed", message: validation.diagnostics.find((d) => d.severity === "error")?.message ?? "预检未通过" };
      }
      const nextNum = (rec.published?.versionNumber ?? 0) + 1;
      const versionId = `wfv-${++idSeq}`;
      rec.draft = { ...rec.draft, publishedVersionId: versionId };
      const input = rec.draft.nodes.find((node) => node.config.kind === "workspace")?.config;
      rec.published = {
        versionId,
        workflowId,
        versionNumber: nextNum,
        publishedAtMs: Date.now(),
        enabled: true,
        nextFireAtMs: rec.draft.trigger.mode === "manual" ? null : Date.now() + 8 * HOUR_MS,
        inputReady: true,
        inputSnapshotId: input?.kind === "workspace" && input.sourceMode === "uploadedSnapshot" ? input.snapshotId : null,
        draftSnapshot: clone(rec.draft),
      };
      return clone(rec);
    },

    cloudToggleWorkflowEnabled: async (workflowId, enabled) => {
      const rec = workflows.find((w) => w.workflowId === workflowId);
      if (!rec || !rec.published) throw { code: "not_published", message: "请先启用发布一个工作流版本" };
      rec.published = { ...rec.published, enabled };
      return clone(rec);
    },

    cloudDeleteWorkflow: async (workflowId) => {
      const idx = workflows.findIndex((w) => w.workflowId === workflowId);
      if (idx >= 0) workflows.splice(idx, 1);
    },

    cloudRunWorkflow: async (request) => {
      const rec = workflows.find((w) => w.workflowId === request.workflowId);
      if (!rec) throw { code: "not_found", message: "找不到工作流" };
      const draft = request.dryRun ? rec.draft : rec.published?.draftSnapshot;
      if (!draft) throw { code: "not_published", message: "请先启用并发布工作流版本后再运行" };
      const host = hosts.find((h) => h.hostId === draft.hostId);
      const validation = validateWorkflowDraft(draft, { host, agentStatuses: agentStatusesByHost.get(draft.hostId) });
      const error = validation.diagnostics.find((diag) => diag.severity === "error");
      if (error && !request.dryRun) throw { code: "validation_failed", message: error.message };
      const runId = `run-${++idSeq}`;
      const report: RunReport = {
        runId,
        workflowId: rec.workflowId,
        workflowVersionId: request.dryRun ? `draft-r${draft.draftRevision}` : rec.published!.versionId,
        workflowName: draft.name,
        hostId: draft.hostId,
        hostLabel: host?.label ?? draft.hostId,
        workspaceCopyId: draft.workspaceCopyId,
        status: request.dryRun ? (error ? "failed" : "succeeded") : "running",
        triggerKind: request.dryRun ? "dryRun" : "manual",
        startedAtMs: Date.now(),
        endedAtMs: request.dryRun ? Date.now() + 500 : null,
        durationMs: request.dryRun ? 500 : null,
        pendingApprovalCount: 0,
        summary: request.dryRun ? error?.message ?? "预检试跑通过，未启动真实 CLI" : "已在目标主机启动运行",
        repos: [],
        stepAttempts: request.dryRun ? [] : draft.nodes.map((n, idx) => ({
          stepId: `step-${runId}-${idx}`,
          nodeId: n.id,
          nodeTitle: n.title,
          nodeKind: n.kind,
          attempt: 1,
          status: request.dryRun ? "succeeded" : idx === 0 ? "succeeded" : idx === 1 ? "running" : "pending",
          startedAtMs: idx <= 1 ? Date.now() : null,
          endedAtMs: request.dryRun || idx === 0 ? Date.now() : null,
        })),
        pendingApprovalIds: [],
        unfinishedStepIds: request.dryRun ? [] : draft.nodes.slice(1).map((n) => n.id),
      };
      runReports.set(runId, report);
      rec.lastRun = report;
      const receipt: RequestReceipt = {
        requestId: request.requestId,
        status: "confirmed",
        action: "cloud_run_workflow",
        updatedAtMs: Date.now(),
        detail: request.dryRun ? "预检试跑完成" : `已派发运行 ${runId}`,
      };
      receipts.set(receipt.requestId, receipt);
      emitCloudEvent(report.hostId, { kind: "runUpdated", run: report });
      return { run: clone(report), receipt };
    },

    cloudCancelRun: async (requestId, runId) => {
      const report = runReports.get(runId);
      if (report) {
        report.status = "cancelled";
        report.endedAtMs = Date.now();
        report.summary = "已手动取消，保留任务现场";
      }
      const receipt: RequestReceipt = {
        requestId,
        status: "confirmed",
        action: "cloud_cancel_run",
        updatedAtMs: Date.now(),
        detail: `已取消运行 ${runId}`,
      };
      receipts.set(receipt.requestId, receipt);
      return receipt;
    },

    cloudListRuns: async (filter): Promise<RunSummary[]> => {
      const all = [...runReports.values()].sort((a, b) => b.startedAtMs - a.startedAtMs);
      return clone(
        all.filter(
          (r) =>
            (!filter?.hostId || r.hostId === filter.hostId) &&
            (!filter?.workflowId || r.workflowId === filter.workflowId),
        ),
      );
    },

    cloudGetRunReport: async (runId) => clone(runReports.get(runId) ?? null),

    cloudRetryPartialPush: async (request) => {
      const report = runReports.get(request.runId);
      if (!report) throw { code: "not_found", message: "找不到运行记录" };
      for (const repo of report.repos) {
        if (request.repoIds.includes(repo.repoId) && repo.retryable) {
          repo.pushStatus = "pushed";
          repo.error = null;
          repo.retryable = false;
        }
      }
      const stillFailed = report.repos.some((r) => r.pushStatus === "failed" || r.pushStatus === "branchAlreadyExists");
      report.status = stillFailed ? "partialSuccess" : "succeeded";
      report.summary = stillFailed ? report.summary : "所有仓库均已补推成功";
      report.receipt = {
        requestId: request.requestId,
        status: "confirmed",
        action: "cloud_retry_partial_push",
        updatedAtMs: Date.now(),
        detail: `已补推 ${request.repoIds.length} 个仓库`,
      };
      receipts.set(report.receipt.requestId, report.receipt);
      return { report: clone(report), receipt: clone(report.receipt) };
    },

    cloudReconcileRequest: async (_hostId, requestId) => {
      const existing = receipts.get(requestId);
      const confirmed: RequestReceipt = {
        requestId,
        status: "confirmed",
        action: existing?.action ?? "reconcile",
        updatedAtMs: Date.now(),
        detail: "已核实目标分支指向预期提交，结果确认完成",
      };
      receipts.set(requestId, confirmed);
      for (const report of runReports.values()) {
        if (report.receipt?.requestId === requestId) {
          report.receipt = clone(confirmed);
        }
      }
      return clone(confirmed);
    },

    cloudListApprovals: async (filter) =>
      clone(
        approvals.filter(
          (a) =>
            (!filter?.hostId || a.hostId === filter.hostId) &&
            (!filter?.status || a.status === filter.status),
        ),
      ),

    cloudRespondApproval: async (request) => {
      const idx = approvals.findIndex((a) => a.approvalId === request.approvalId);
      if (idx < 0) throw { code: "not_found", message: "找不到待审批项" };
      const cur = approvals[idx];
      if (cur.status !== "pending") {
        const receipt: RequestReceipt = {
          requestId: request.requestId,
          status: "failed",
          action: "cloud_respond_approval",
          updatedAtMs: Date.now(),
          detail: "该审批已处理，忽略重复答复",
        };
        return { receipt, approval: clone(cur), rejectedReason: "duplicate" };
      }
      if (cur.workspaceDrifted && request.decision === "approveOnce") {
        cur.status = "stale";
        cur.resolvedAtMs = Date.now();
        const receipt: RequestReceipt = {
          requestId: request.requestId,
          status: "failed",
          action: "cloud_respond_approval",
          updatedAtMs: Date.now(),
          detail: "审批对应内容版本已过期，拒绝将旧许可应用到新代码",
        };
        return { receipt, approval: clone(cur), rejectedReason: "stale" };
      }
      cur.status = request.decision === "deny" ? "denied" : "approved";
      cur.resolvedAtMs = Date.now();
      const receipt: RequestReceipt = {
        requestId: request.requestId,
        status: "confirmed",
        action: "cloud_respond_approval",
        updatedAtMs: Date.now(),
        detail: request.decision === "deny" ? "已拒绝并保留现场" : "已仅本次放行",
      };
      receipts.set(receipt.requestId, receipt);
      emitCloudEvent(cur.hostId, { kind: "approvalUpdated", approval: cur });
      return { receipt, approval: clone(cur), rejectedReason: null };
    },

    cloudPollEvents: async (hostId, sinceSeq, limit = 100) => {
      const list = (eventLogByHost.get(hostId) ?? []).filter((e) => e.seq > sinceSeq);
      const slice = list.slice(0, limit);
      const lastSeq = slice.length > 0 ? slice[slice.length - 1].seq : sinceSeq;
      return {
        hostId,
        lastSeq,
        events: clone(slice),
        hasMore: list.length > slice.length,
      };
    },

    onCloudHostStatus: async (handler) => {
      hostStatusHandlers.add(handler);
      return () => hostStatusHandlers.delete(handler);
    },

    onCloudEvent: async (handler) => {
      cloudEventHandlers.add(handler);
      return () => cloudEventHandlers.delete(handler);
    },
  };
}
