import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bridge, MergeConflict, RepoSummary } from "../../bridge/types";
import { createMockBridge } from "../../bridge/mock";

let activeBridge: Bridge = createMockBridge("cloud");

vi.mock("../../bridge", () => ({
  bridge: new Proxy({} as Bridge, {
    get(_target, prop) {
      return activeBridge[prop as keyof Bridge];
    },
  }),
}));

import { useApp, type TabState } from "../../app-store";
import { createChatState } from "../../chat/reducer";
import * as cloudStoreMod from "../../cloud/store";
import * as workflowStoreMod from "../../cloud/workflow-store";
import { Header } from "../Header";
import { MergeEditor } from "../MergeEditor";
import { Sidebar } from "../Sidebar";
import { SidebarRail } from "../SidebarRail";
import { CloudEntry } from "../TaskEntry";
import { CloudPage } from "./CloudPage";
import { HostsSection } from "./hosts/HostsSection";
import { RunsApprovalsSection } from "./runs/RunsApprovalsSection";
import { SyncDrawer } from "./sync/SyncDrawer";
import { WorkspaceCreateDialog } from "./workspaces/WorkspaceEntryDialogs";
import { WorkspacesSection } from "./workspaces/WorkspacesSection";

function makeTab(overrides: Partial<TabState> = {}): TabState {
  const base = useApp.getState().welcomeTab;
  const cwd = overrides.cwd ?? "/path/to/workspace/shop";
  return {
    ...base,
    id: "tab-test-1",
    cwd,
    projectName: "shop",
    harness: "codex",
    chat: createChatState({ cwd, harness: "codex" }),
    ...overrides,
  };
}

const useCloudStore = cloudStoreMod.useCloudStore;
const useWorkflowStore = workflowStoreMod.useWorkflowStore;

describe("Cloud Workbench UI (Workspaces, Sync, Hosts, Runs/Approvals, Shell)", () => {
  beforeEach(() => {
    useCloudStore.getState().resetForTest();
    useWorkflowStore.getState().resetForTest();
    // Zustand v5 uses getInitialState() as React's SSR getServerSnapshot; route hook reads to live state for renderToStaticMarkup.
    const cloudSpy = vi.spyOn(cloudStoreMod, "useCloudStore").mockImplementation(((selector?: (s: ReturnType<typeof useCloudStore.getState>) => unknown) => {
      const state = useCloudStore.getState();
      return selector ? selector(state) : state;
    }) as typeof useCloudStore);
    Object.assign(cloudSpy, useCloudStore);
    const wfSpy = vi.spyOn(workflowStoreMod, "useWorkflowStore").mockImplementation(((selector?: (s: ReturnType<typeof useWorkflowStore.getState>) => unknown) => {
      const state = useWorkflowStore.getState();
      return selector ? selector(state) : state;
    }) as typeof useWorkflowStore);
    Object.assign(wfSpy, useWorkflowStore);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders Workspace Detail matching V4 §1 (paths, dev server vs Git remote, pure-remote & no-Git)", async () => {
    activeBridge = createMockBridge("cloud");
    await useCloudStore.getState().refreshAll();

    const html = renderToStaticMarkup(
      React.createElement(WorkspacesSection, {
        active: true,
        onOpenWorkflowForWorkspace: () => {},
        onOpenRuns: () => {},
      }),
    );
    expect(html).toContain("商城 / 修复重复退款");
    expect(html).toContain("/path/to/workspace/shop");
    expect(html).toContain("/srv/projects/shop");
    expect(html).toContain("/srv/tasks/refund-042");
    expect(html).toContain("开发服务器");
    expect(html).toContain("代码托管仓库");
    expect(html).toContain("git@example.com:acme/orders.git");
    expect(html).toContain("对比两端");
    expect(html).toContain("发送到服务器");
    expect(html).toContain("带回本机");
    expect(html).toContain("查看运行记录");
    expect(html).toContain('aria-label="新建云端工作副本"');
    expect(html).not.toContain("从 Git 开始");
    expect(html).toContain("本机变更");
    expect(html).toContain("服务器变更");
    expect(html).toContain("冲突 1");
    expect(html).toMatch(/<details[^>]*><summary[^>]*>.*?orders.*?<\/summary>.*?git@example.com:acme\/orders.git.*?<\/details>/s);

    // Pure remote workspace displays 未关联本机
    const remoteOnly = useCloudStore.getState().workspaces.find((w) => w.localRootPath === null)!;
    useCloudStore.getState().selectWorkspace(remoteOnly.workspaceCopyId);
    const remoteHtml = renderToStaticMarkup(
      React.createElement(WorkspacesSection, {
        active: true,
        onOpenWorkflowForWorkspace: () => {},
        onOpenRuns: () => {},
      }),
    );
    expect(remoteHtml).toContain("未关联本机");

    // No-Git plain folder workspace hides Git branches and labels snapshot sync
    activeBridge = createMockBridge("cloud-nogit");
    useCloudStore.getState().resetForTest();
    await useCloudStore.getState().refreshAll();
    const noGitHtml = renderToStaticMarkup(
      React.createElement(WorkspacesSection, {
        active: true,
        onOpenWorkflowForWorkspace: () => {},
        onOpenRuns: () => {},
      }),
    );
    expect(noGitHtml).toContain("普通文件夹 · 无 Git");
    expect(noGitHtml).toContain("无 Git（仅快照同步）");
  });

  it("renders all 4 workspace entry modes with mode-specific safeguards", async () => {
    activeBridge = createMockBridge("cloud");
    await useCloudStore.getState().refreshAll();

    const continueHtml = renderToStaticMarkup(
      React.createElement(WorkspaceCreateDialog, {
        initialMode: "continueInCloud",
        initialLocalCwd: "/path/to/workspace/shop",
        onClose: () => {},
      }),
    );
    expect(continueHtml).toContain("在云端继续");
    expect(continueHtml).toContain("从 Git 开始");
    expect(continueHtml).toContain("打开服务器目录");
    expect(continueHtml).toContain("从文件夹创建");
    expect(continueHtml).toContain("创建副本并预览文件");
    expect(continueHtml).toContain("Git bundle");

    const folderHtml = renderToStaticMarkup(
      React.createElement(WorkspaceCreateDialog, {
        initialMode: "createFromFolder",
        initialLocalCwd: "/path/to/workspace/handbook",
        onClose: () => {},
      }),
    );
    expect(folderHtml).toContain("创建副本并预览文件");
    expect(folderHtml).toContain(".git");
  });

  it("renders bidirectional SyncDrawer with conflicts, accounting tabs, Worktree option, and generalized MergeEditor", async () => {
    activeBridge = createMockBridge("cloud-conflict");
    await useCloudStore.getState().refreshAll();
    const ws = useCloudStore.getState().workspaces[0];
    await useCloudStore.getState().compareSync(ws.workspaceCopyId, "toLocal");
    await useCloudStore.getState().loadRestorePoints(ws.workspaceCopyId);

    const syncHtml = renderToStaticMarkup(
      React.createElement(SyncDrawer, {
        workspace: ws,
        initialDirection: "toLocal",
        onClose: () => {},
      }),
    );
    expect(syncHtml).toContain("本次任务改动");
    expect(syncHtml).toContain("拟提交范围");
    expect(syncHtml).toContain("准备推送范围");
    expect(syncHtml).toContain("在新 Worktree 打开");
    expect(syncHtml).toContain("将所选改动带回当前目录");
    expect(syncHtml).toContain("文本冲突");
    expect(syncHtml).toContain("删改冲突");
    expect(syncHtml).toContain("二进制冲突");
    expect(syncHtml).toContain("三方合并");
    expect(syncHtml).toContain("恢复点");

    // Generalized MergeEditor works via custom conflictSource without Git merge calls
    const syntheticRepo: RepoSummary = {
      relPath: ".",
      name: "handbook",
      absPath: "copy-handbook:.",
      branch: "snapshot",
      detached: false,
      upstream: null,
      ahead: 0,
      behind: 0,
      unpushedCommits: 0,
      hasHead: false,
      staged: [],
      unstaged: [],
      totalChanged: 1,
      additions: 1,
      deletions: 1,
      error: null,
    };
    const mergeHtml = renderToStaticMarkup(
      React.createElement(MergeEditor, {
        cwd: "/path/to/workspace/handbook",
        repo: syntheticRepo,
        path: "guide/intro.md",
        open: () => {},
        close: () => {},
        ask: () => {},
        refresh: async () => {},
        busy: false,
        setBusy: () => {},
        conflictSource: {
          pendingPaths: ["guide/intro.md"],
          backLabel: "返回两端对比",
          hideAskAi: true,
          read: async (): Promise<MergeConflict> => ({
            version: "v1",
            base: "# 快速开始\n",
            ours: "# 快速上手指南\n",
            theirs: "# 安装与快速开始\n",
            hasOurs: true,
            hasTheirs: true,
            working: "<<<<<<< 本机\n# 快速上手指南\n=======\n# 安装与快速开始\n>>>>>>> 服务器\n",
            binary: false,
          }),
          resolve: async () => {},
        },
      }),
    );
    expect(mergeHtml).toContain("返回两端对比");
    expect(mergeHtml).toContain("intro.md");
    expect(mergeHtml).not.toContain("AI 解决此文件");
  });

  it("renders HostsSection with single-user auto-push OFF by default and write-only remote agent config", async () => {
    activeBridge = createMockBridge("cloud");
    await useCloudStore.getState().refreshAll();
    const hostId = useCloudStore.getState().hosts[0].hostId;
    await useCloudStore.getState().loadAgentStatuses(hostId, "host");

    const html = renderToStaticMarkup(React.createElement(HostsSection, { active: true }));
    expect(html).toContain("开发机 A");
    expect(html).toContain("单用户清理模式");
    expect(html).toContain("单用户自动推送许可");
    // Single-user auto-push switch defaults OFF per #10
    expect(html).toContain('aria-checked="false"');
    expect(html).toContain("远端智能体配置");
    expect(html).toContain('name="cloud-agent"');
    expect(html).not.toContain("<details open");
    expect(html).toContain("远端密钥（仅写入，不回显）");
    expect(html).toContain('type="password"');
    expect(html).toContain("主机默认");
    expect(html).toContain("项目覆盖");
  });

  it("renders Approvals queue (dedup, staleness, pendingVerification receipt) and partial-push retry in RunsApprovalsSection", async () => {
    activeBridge = createMockBridge("cloud-approval");
    await useCloudStore.getState().refreshAll();
    await useCloudStore.getState().loadRunReport("run-042");

    const html = renderToStaticMarkup(
      React.createElement(RunsApprovalsSection, {
        active: true,
        onOpenHost: () => {},
        onOpenWorkspace: () => {},
      }),
    );
    expect(html).toContain("待审批");
    expect(html).toContain("合并 3 次相同请求");
    expect(html).toContain("工作区内容已变化");
    expect(html).toContain("待核实");
    expect(html).toContain("核实结果");
    expect(html).toContain("部分成功");
    expect(html).toContain("仅补推失败仓库");
    expect(html).toContain("orders");
    expect(html).toContain("payments");

    // Reconciling receipt clears the pendingVerification banner immediately
    await useCloudStore.getState().reconcileReceipt("host-dev-a", "req-push-payments-042");
    await useCloudStore.getState().loadRunReport("run-042");
    const reconciledHtml = renderToStaticMarkup(
      React.createElement(RunsApprovalsSection, {
        active: true,
        onOpenHost: () => {},
        onOpenWorkspace: () => {},
      }),
    );
    expect(reconciledHtml).not.toContain("待核实");
    expect(reconciledHtml).not.toContain("核实结果");
  });

  it("keeps resolved approvals in history without repeating the pending queue or decision controls", async () => {
    activeBridge = createMockBridge("cloud-approval");
    await useCloudStore.getState().refreshAll();
    const [first, second] = useCloudStore.getState().approvals;
    const render = () => renderToStaticMarkup(
      React.createElement(RunsApprovalsSection, {
        active: true,
        onOpenHost: () => {},
        onOpenWorkspace: () => {},
      }),
    );

    useCloudStore.setState({ approvals: [{ ...first, status: "denied" }, second] });
    const [queue, history] = render().split("审批历史");
    expect(queue).toContain("待审批 (1)");
    expect(queue).toContain("拒绝并停止");
    expect(history).toContain("已拒绝");
    expect(history).not.toContain("拒绝并停止");

    useCloudStore.setState({ approvals: [{ ...first, status: "denied" }] });
    expect(render()).not.toContain("待审批 (0)");
  });

  it("renders CloudEntry badges, CloudPage navigation, and remote vs local Header controls", async () => {
    activeBridge = createMockBridge("cloud-approval");
    await useCloudStore.getState().refreshAll();

    const expandedEntry = renderToStaticMarkup(React.createElement(CloudEntry, {}));
    expect(expandedEntry).toContain("云端");
    expect(expandedEntry).toContain("2"); // 2 pending approvals badge

    const railEntry = renderToStaticMarkup(React.createElement(CloudEntry, { rail: true }));
    expect(railEntry).toContain("aria-label=\"云端 · 待审批 2\"");

    const pageHtml = renderToStaticMarkup(React.createElement(CloudPage, {}));
    expect(pageHtml).toContain("工作区");
    expect(pageHtml).toContain("工作流");
    expect(pageHtml).toContain("审批与运行");
    expect(pageHtml).toContain("主机");

    // Local Header offers 在云端继续
    const localHeader = renderToStaticMarkup(React.createElement(Header, { tab: makeTab() }));
    expect(localHeader).toContain("在云端继续");

    // Remote Header displays explicit server pill and Compare trigger
    const remoteHeader = renderToStaticMarkup(
      React.createElement(Header, {
        tab: makeTab({
          remote: {
            hostId: "host-dev-a",
            workspaceCopyId: "copy-shop-042",
            hostLabel: "开发机 A",
            remotePath: "/srv/tasks/refund-042",
          },
        }),
      }),
    );
    expect(remoteHeader).toContain("开发机 A");
    expect(remoteHeader).toContain("对比两端");

    // SidebarRail and expanded Sidebar both mount CloudEntry with badge count
    const railHtml = renderToStaticMarkup(React.createElement(SidebarRail));
    expect(railHtml).toContain("云端 · 待审批 2");
    vi.stubGlobal("window", { innerWidth: 1280, addEventListener: () => {}, removeEventListener: () => {} });
    const sidebarHtml = renderToStaticMarkup(React.createElement(Sidebar));
    expect(sidebarHtml).toContain("云端");
  });

  it("enforces explicit delete confirmation in no-Git SyncDrawer, shows pinned-input banner, and toggles single-user auto-push opt-in", async () => {
    // 1. No-Git SyncDrawer delete confirmation + restore point + pinned-input banner
    activeBridge = createMockBridge("cloud-nogit");
    await useCloudStore.getState().refreshAll();
    const noGitWs = useCloudStore.getState().workspaces[0];
    await useCloudStore.getState().compareSync(noGitWs.workspaceCopyId, "toLocal");
    await useCloudStore.getState().loadRestorePoints(noGitWs.workspaceCopyId);

    const noGitSyncHtml = renderToStaticMarkup(
      React.createElement(SyncDrawer, {
        workspace: { ...noGitWs, inputPinned: true },
        initialDirection: "toLocal",
        onClose: () => {},
      }),
    );
    expect(noGitSyncHtml).toContain("确认删除");
    expect(noGitSyncHtml).toContain("输入已固定");
    expect(noGitSyncHtml).toContain("恢复点");
    expect(noGitSyncHtml).toContain("本次任务改动");
    expect(noGitSyncHtml).toContain("不创建 .git");
    expect(noGitSyncHtml).not.toContain("在新 Worktree 打开");
    expect(noGitSyncHtml).not.toContain("拟提交范围");
    expect(noGitSyncHtml).not.toContain("准备推送范围");
    expect(noGitSyncHtml).not.toContain("原暂存区");

    // 2. Single-user auto-push opt-in toggle state reflected in HostsSection
    activeBridge = createMockBridge("cloud");
    useCloudStore.getState().resetForTest();
    await useCloudStore.getState().refreshAll();
    const hostId = useCloudStore.getState().hosts[0].hostId;
    await useCloudStore.getState().updateHost({ hostId, allowSingleUserAutoPush: true });
    const toggledHostHtml = renderToStaticMarkup(React.createElement(HostsSection, { active: true }));
    expect(toggledHostHtml).toContain('aria-checked="true"');

    // 3. Offline scenario shows disconnected host + reconnect advances displayed event seq
    activeBridge = createMockBridge("cloud-offline");
    useCloudStore.getState().resetForTest();
    await useCloudStore.getState().refreshAll();
    const offlineHostHtml = renderToStaticMarkup(React.createElement(HostsSection, { active: true }));
    expect(offlineHostHtml).toContain("重连并补读事件");
    expect(offlineHostHtml).toContain("#10");

    const offlineHostId = useCloudStore.getState().hosts[0].hostId;
    await useCloudStore.getState().connectHost(offlineHostId);
    const reconnectedHostHtml = renderToStaticMarkup(React.createElement(HostsSection, { active: true }));
    expect(reconnectedHostHtml).toContain("#12");
  });

  it("renders SyncDrawer safely before restorePoints are loaded (stable empty-array snapshot)", async () => {
    activeBridge = createMockBridge("cloud-conflict");
    await useCloudStore.getState().refreshAll();
    const ws = useCloudStore.getState().workspaces[0];
    // Explicitly do NOT call loadRestorePoints(ws.workspaceCopyId) yet
    expect(useCloudStore.getState().restorePointsByCopy[ws.workspaceCopyId]).toBeUndefined();
    const html = renderToStaticMarkup(
      React.createElement(SyncDrawer, {
        workspace: ws,
        initialDirection: "toLocal",
        onClose: () => {},
      }),
    );
    expect(html).toContain("对比两端");
  });

  it("renders vertical single-column config forms, bounded popovers, empty-host CTA, and unclipped SyncDrawer list", async () => {
    activeBridge = createMockBridge("cloud-conflict");
    await useCloudStore.getState().refreshAll();
    const ws = useCloudStore.getState().workspaces[0];
    await useCloudStore.getState().compareSync(ws.workspaceCopyId, "toLocal");

    // SyncDrawer diff list container must not clip dropdown menus with overflow-hidden
    const syncHtml = renderToStaticMarkup(
      React.createElement(SyncDrawer, {
        workspace: ws,
        initialDirection: "toLocal",
        onClose: () => {},
      }),
    );
    expect(syncHtml).toContain("helm-modal-backdrop");
    expect(syncHtml).not.toContain('divide-y divide-line overflow-hidden rounded-2xl border border-line bg-surface');

    // WorkspaceCreateDialog uses bounded popover container and disables empty host select cleanly
    useCloudStore.setState({ hosts: [] });
    const createEmptyHostHtml = renderToStaticMarkup(
      React.createElement(WorkspaceCreateDialog, {
        initialMode: "startFromGit",
        onClose: () => {},
      }),
    );
    expect(createEmptyHostHtml).toContain("data-popover-bounds");
    expect(createEmptyHostHtml).toContain("请先添加一台主机");
    expect(createEmptyHostHtml).not.toContain("sm:grid-cols-2");

    // Empty HostsSection renders a direct Add Host CTA in the detail pane
    const emptyHostsHtml = renderToStaticMarkup(React.createElement(HostsSection, { active: true }));
    expect(emptyHostsHtml).toContain("选择或添加一台主机以管理常驻服务与智能体配置");
    expect(emptyHostsHtml).toContain(">添加主机<");
  });
});
