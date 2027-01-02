import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bridge } from "../../../bridge/types";
import { createMockBridge } from "../../../bridge/mock";

let activeBridge: Bridge = createMockBridge("cloud");

vi.mock("../../../bridge", () => ({
  bridge: new Proxy({} as Bridge, {
    get(_target, prop) {
      return activeBridge[prop as keyof Bridge];
    },
  }),
}));

import { useCloudStore } from "../../../cloud/store";
import { useWorkflowStore } from "../../../cloud/workflow-store";
import {
  buildEdgeGeometry,
  collectMarqueeNodes,
  computeConnectedSubgraph,
  computeFitViewport,
  computeFocusNodeViewport,
  resolveKeyboardNextNode,
  zoomViewportAtPoint,
} from "./canvas-geometry";
import { WorkflowCanvasView } from "./WorkflowCanvasView";
import { WorkflowInspector } from "./WorkflowInspector";
import { WorkflowTemplateDialog } from "./WorkflowTemplateDialog";

describe("WorkflowCanvasView & M2 freeform workflow canvas", () => {
  beforeEach(() => {
    useCloudStore.getState().resetForTest();
    useWorkflowStore.getState().resetForTest();
  });

  it("renders overnight Git template with clickable pre-run summary, cards, SVG edges, and default commitAwaitReview", async () => {
    activeBridge = createMockBridge("cloud");
    await useCloudStore.getState().refreshAll();
    await useWorkflowStore.getState().refreshWorkflows();

    const html = renderToStaticMarkup(createElement(WorkflowCanvasView, { visible: true }));
    expect(html).toContain('role="application"');
    expect(html).toContain("wf-edges-svg");
    const [toolbar, canvas] = html.split('role="application"');
    expect(toolbar).not.toContain("缩放至全图");
    expect(canvas).toContain('aria-label="画布工具"');
    expect(canvas).toContain("缩放至全图");
    expect(html).toContain("wf-summary-link");
    expect(html).toContain("提交后待确认");
    expect(html).toContain("启用新版本");
    expect(html).toContain("立即试跑（预检）");
    expect(html).toContain("wf-inspector");
    expect(html).toContain("流程设置");
  });

  it("adapts cleanly to no-Git plain folder mode, hiding commit/push nodes and showing saveSnapshot", async () => {
    activeBridge = createMockBridge("cloud-nogit");
    await useCloudStore.getState().refreshAll();
    await useWorkflowStore.getState().refreshWorkflows();

    const html = renderToStaticMarkup(createElement(WorkflowCanvasView, { visible: true }));
    expect(html).toContain("普通文件夹 · 无 Git");
    expect(html).toContain("保存结果快照");
    expect(html).not.toContain('data-node-kind="commit"');
    expect(html).not.toContain('data-node-kind="push"');

    // Template dialog auto-detects plain folder workspace
    const ws = useCloudStore.getState().workspaces[0];
    const dialogHtml = renderToStaticMarkup(
      createElement(WorkflowTemplateDialog, {
        open: true,
        hosts: useCloudStore.getState().hosts,
        workspaces: useCloudStore.getState().workspaces,
        defaultHostId: ws.hostId,
        defaultWorkspaceCopyId: ws.workspaceCopyId,
        onClose: () => {},
        onCreate: async () => {},
      }),
    );
    expect(dialogHtml).toContain("新建工作流");
    expect(dialogHtml).toContain("目录处理");
    expect(dialogHtml).toContain("空白画布");
  });

  it("supports + auto-rewire, right-form rework sync with edges, invalid-edge quick fix, move without order change, and undo/redo", async () => {
    activeBridge = createMockBridge("cloud");
    await useCloudStore.getState().refreshAll();
    await useWorkflowStore.getState().refreshWorkflows();

    // 1. Insert review step after agent -> auto-rewires between agent and test
    const beforeLen = useWorkflowStore.getState().activeDraft()!.nodes.length;
    const insertedId = useWorkflowStore.getState().insertAfter("n-agent", "review");
    expect(insertedId).toBeTruthy();
    const afterInsert = useWorkflowStore.getState().activeDraft()!;
    expect(afterInsert.nodes.length).toBe(beforeLen + 1);
    expect(afterInsert.edges.some((e) => e.from === "n-agent" && e.to === insertedId)).toBe(true);
    expect(afterInsert.edges.some((e) => e.from === insertedId && e.to === "n-test")).toBe(true);

    // 2. Add rework from right form -> reflected in SVG dashed edge + label
    expect(useWorkflowStore.getState().addRework(insertedId!, "n-agent", 3)).toBe(true);
    const withRework = useWorkflowStore.getState().activeDraft()!;
    expect(withRework.edges.some((e) => e.from === insertedId && e.to === "n-agent" && e.maxRework === 3)).toBe(true);
    const reworkHtml = renderToStaticMarkup(createElement(WorkflowCanvasView, { visible: true }));
    expect(reworkHtml).toContain('data-rework="true"');
    expect(reworkHtml).toContain("最多 3 次");

    // 3. Move node preserves execution edges; editing prompt preserves manual coordinates
    const edgesBeforeMove = useWorkflowStore.getState().activeDraft()!.edges;
    useWorkflowStore.getState().moveSelectedNodes({ "n-agent": { x: 460, y: 310 } });
    expect(useWorkflowStore.getState().activeDraft()!.edges).toEqual(edgesBeforeMove);
    const agentNode = useWorkflowStore.getState().activeDraft()!.nodes.find((n) => n.id === "n-agent")!;
    if (agentNode.config.kind === "agent") {
      useWorkflowStore.getState().updateNodeProps("n-agent", {
        config: { ...agentNode.config, prompt: "更新提示词不重置位置" },
      });
    }
    expect(useWorkflowStore.getState().activeDraft()!.nodes.find((n) => n.id === "n-agent")?.position).toEqual({
      x: 460,
      y: 310,
    });

    // 4. Undo/redo restores prior states cleanly
    expect(useWorkflowStore.getState().canUndo()).toBe(true);
    useWorkflowStore.getState().undo(); // undo prompt edit
    useWorkflowStore.getState().undo(); // undo move
    expect(useWorkflowStore.getState().canRedo()).toBe(true);
    useWorkflowStore.getState().redo();

    // 5. Invalid edge (connecting straight to push without commit) surfaces actionable quick fix
    const blank = await useWorkflowStore.getState().createFromTemplate({
      templateId: "blank",
      hostId: "host-dev-a",
    });
    const agId = useWorkflowStore.getState().insertAfter("n-trigger", "agent")!;
    const pushId = useWorkflowStore.getState().insertAfter(agId, "push")!;
    const ok = useWorkflowStore.getState().connectNodes(agId, pushId, "onSuccess");
    expect(ok).toBe(false);
    const err = useWorkflowStore.getState().connectionError;
    expect(err?.quickFix?.action).toBe("insertCommitBeforePush");

    const errHtml = renderToStaticMarkup(createElement(WorkflowCanvasView, { visible: true }));
    expect(errHtml).toContain("添加提交步骤");

    useWorkflowStore.getState().applyQuickFix(err!.quickFix!);
    expect(useWorkflowStore.getState().activeDraft()!.nodes.some((n) => n.kind === "commit")).toBe(true);
    expect(blank.workflowId).toBeTruthy();
  });

  it("enforces single-user Linux auto-push gate in inspector and excludes Antigravity in Agent runtime picker", async () => {
    activeBridge = createMockBridge("cloud");
    await useCloudStore.getState().refreshAll();
    await useCloudStore.getState().loadAgentStatuses("host-dev-a");
    await useWorkflowStore.getState().refreshWorkflows();

    // Switch to autoPushNewBranch on single-user host with allowSingleUserAutoPush === false
    useWorkflowStore.getState().setPublishMode("autoPushNewBranch");
    const validation = useWorkflowStore.getState().activeValidation()!;
    expect(validation.canPublish).toBe(false);
    expect(validation.diagnostics.some((d) => d.code === "SINGLE_USER_AUTOPUSH_DISABLED")).toBe(true);

    const flowInspectorHtml = renderToStaticMarkup(
      createElement(WorkflowInspector, {
        draft: useWorkflowStore.getState().activeDraft()!,
        validation,
        hosts: useCloudStore.getState().hosts,
        workspaces: useCloudStore.getState().workspaces,
        agentStatuses: useCloudStore.getState().agentStatusesByHost["host-dev-a"] ?? [],
        selectedNode: null,
        selectedEdge: null,
        onSelectNode: () => {},
        onFocusNode: () => {},
        onUpdateDraftMeta: () => {},
        onUpdateNode: () => {},
        onSetPublishMode: () => {},
        onConnectOutcome: () => {},
        onDeleteEdge: () => {},
        onRequestDeleteNode: () => {},
        onAddParallelAfter: () => {},
        onApplyQuickFix: () => {},
        onOpenHostSettings: () => {},
      }),
    );
    expect(flowInspectorHtml).toContain("前往主机设置开启单用户自动推送许可");
    expect(flowInspectorHtml).toContain("改用提交后待确认");

    // Agent step inspector renders decoupled ScheduleRuntimePicker with Antigravity policy notice
    const agentNode = useWorkflowStore.getState().activeDraft()!.nodes.find((n) => n.kind === "agent")!;
    const agentInspectorHtml = renderToStaticMarkup(
      createElement(WorkflowInspector, {
        draft: useWorkflowStore.getState().activeDraft()!,
        validation,
        hosts: useCloudStore.getState().hosts,
        workspaces: useCloudStore.getState().workspaces,
        agentStatuses: useCloudStore.getState().agentStatusesByHost["host-dev-a"] ?? [],
        selectedNode: agentNode,
        selectedEdge: null,
        onSelectNode: () => {},
        onFocusNode: () => {},
        onUpdateDraftMeta: () => {},
        onUpdateNode: () => {},
        onSetPublishMode: () => {},
        onConnectOutcome: () => {},
        onDeleteEdge: () => {},
        onRequestDeleteNode: () => {},
        onAddParallelAfter: () => {},
        onApplyQuickFix: () => {},
      }),
    );
    expect(agentInspectorHtml).toContain("后台工作流自动排除 Antigravity");
    expect(agentInspectorHtml).toContain("出口与流向");
    expect(agentInspectorHtml).not.toContain("Antigravity CLI");
  });

  it("supports narrow-screen inspector collapse while preserving viewport & selection, plus full keyboard navigation & canvas geometry", async () => {
    activeBridge = createMockBridge("cloud");
    await useCloudStore.getState().refreshAll();
    await useWorkflowStore.getState().refreshWorkflows();

    const wfId = useWorkflowStore.getState().selectedWorkflowId!;
    useWorkflowStore.getState().setViewport(wfId, { x: 120, y: -40, zoom: 0.85 });
    useWorkflowStore.getState().selectNode("n-agent");
    useWorkflowStore.getState().setInspectorOpen(false);

    const collapsedHtml = renderToStaticMarkup(createElement(WorkflowCanvasView, { visible: true }));
    expect(collapsedHtml).not.toContain('class="wf-inspector"');
    expect(collapsedHtml).toContain("85%");
    expect(useWorkflowStore.getState().viewportByWorkflow[wfId]).toEqual({ x: 120, y: -40, zoom: 0.85 });
    expect(useWorkflowStore.getState().selectedNodeIds).toEqual(["n-agent"]);

    // Canvas geometry & keyboard traversal checks
    const draft = useWorkflowStore.getState().activeDraft()!;
    const trigger = draft.nodes.find((n) => n.kind === "trigger")!;
    const nextDown = resolveKeyboardNextNode(draft.nodes, trigger.id, "ArrowDown");
    expect(nextDown).toBe("n-workspace");
    const backUp = resolveKeyboardNextNode(draft.nodes, nextDown, "ArrowUp");
    expect(backUp).toBe(trigger.id);

    const fit = computeFitViewport(draft.nodes, 1000, 700);
    expect(fit.zoom).toBeGreaterThanOrEqual(0.35);
    expect(fit.zoom).toBeLessThanOrEqual(1.05);

    const zoomed = zoomViewportAtPoint({ x: 0, y: 0, zoom: 1 }, 1.25, { x: 400, y: 300 });
    expect(zoomed.zoom).toBe(1.25);

    const focused = computeFocusNodeViewport(trigger, { x: 0, y: 0, zoom: 1 }, 1000, 700);
    expect(typeof focused.x).toBe("number");

    const marqueeHits = collectMarqueeNodes(draft.nodes, {
      x: trigger.position.x - 10,
      y: trigger.position.y - 10,
      width: 300,
      height: 120,
    });
    expect(marqueeHits).toContain(trigger.id);

    const subgraph = computeConnectedSubgraph(draft, ["n-test"], null);
    expect(subgraph.activeNodeIds.has("n-agent")).toBe(true);
    expect(subgraph.activeNodeIds.has("n-change-check")).toBe(true);

    const forwardEdge = draft.edges.find((e) => e.from === "n-agent" && e.to === "n-test")!;
    const reworkEdge = draft.edges.find((e) => e.from === "n-test" && e.to === "n-agent")!;
    const fg = buildEdgeGeometry(
      draft.nodes.find((n) => n.id === "n-agent")!,
      draft.nodes.find((n) => n.id === "n-test")!,
      forwardEdge,
    );
    const rg = buildEdgeGeometry(
      draft.nodes.find((n) => n.id === "n-test")!,
      draft.nodes.find((n) => n.id === "n-agent")!,
      reworkEdge,
    );
    expect(fg.isRework).toBe(false);
    expect(rg.isRework).toBe(true);
    expect(rg.labelPoint.x).toBeGreaterThan(fg.labelPoint.x);
  });

  it("renders delete-impact confirmation dialog, edge inspector, parallel branches, and all node-kind inspectors", async () => {
    activeBridge = createMockBridge("cloud");
    await useCloudStore.getState().refreshAll();
    await useWorkflowStore.getState().refreshWorkflows();

    // Parallel branches keyboard left/right traversal
    useWorkflowStore.getState().addParallel("n-agent", [
      { kind: "test", title: "并行单测" },
      { kind: "test", title: "并行构建" },
    ]);
    const draftWithPar = useWorkflowStore.getState().activeDraft()!;
    const parBranches = draftWithPar.nodes.filter((n) => n.title === "并行单测" || n.title === "并行构建");
    expect(parBranches).toHaveLength(2);
    const leftBranch = parBranches.reduce((a, b) => (a.position.x <= b.position.x ? a : b));
    const rightBranch = parBranches.find((n) => n.id !== leftBranch.id)!;
    expect(resolveKeyboardNextNode(draftWithPar.nodes, leftBranch.id, "ArrowRight")).toBe(rightBranch.id);
    expect(resolveKeyboardNextNode(draftWithPar.nodes, rightBranch.id, "ArrowLeft")).toBe(leftBranch.id);

    // Selecting an edge renders edge inspector with rework / delete controls
    const edge = draftWithPar.edges[0];
    useWorkflowStore.getState().selectEdge(edge.id);
    const edgeHtml = renderToStaticMarkup(createElement(WorkflowCanvasView, { visible: true }));
    expect(edgeHtml).toContain("连线去向");
    expect(edgeHtml).toContain("删除这条连线");

    // Requesting delete on commit node triggers branch/publish impact confirmation dialog
    const impact = useWorkflowStore.getState().requestDeleteNode("n-commit");
    expect(impact?.canDelete).toBe(true);
    expect(useWorkflowStore.getState().pendingDeleteImpact?.nodeId).toBe("n-commit");
    const confirmHtml = renderToStaticMarkup(createElement(WorkflowCanvasView, { visible: true }));
    expect(confirmHtml).toContain("删除该步骤将影响分支流向");
    expect(confirmHtml).toContain("确认移除");

    // Confirming delete removes commit and undo brings it back cleanly
    useWorkflowStore.getState().confirmDeleteNode();
    expect(useWorkflowStore.getState().activeDraft()!.nodes.some((n) => n.id === "n-commit")).toBe(false);
    useWorkflowStore.getState().undo();
    expect(useWorkflowStore.getState().activeDraft()!.nodes.some((n) => n.id === "n-commit")).toBe(true);

    // Render inspector across distinct node kinds (test, push, report)
    for (const kind of ["test", "push", "report", "commit", "changeCheck", "workspace"] as const) {
      const target = useWorkflowStore.getState().activeDraft()!.nodes.find((n) => n.kind === kind)!;
      const html = renderToStaticMarkup(
        createElement(WorkflowInspector, {
          draft: useWorkflowStore.getState().activeDraft()!,
          validation: useWorkflowStore.getState().activeValidation(),
          hosts: useCloudStore.getState().hosts,
          workspaces: useCloudStore.getState().workspaces,
          agentStatuses: [],
          selectedNode: target,
          selectedEdge: null,
          onSelectNode: () => {},
          onFocusNode: () => {},
          onUpdateDraftMeta: () => {},
          onUpdateNode: () => {},
          onSetPublishMode: () => {},
          onConnectOutcome: () => {},
          onDeleteEdge: () => {},
          onRequestDeleteNode: () => {},
          onAddParallelAfter: () => {},
          onApplyQuickFix: () => {},
        }),
      );
      expect(html).toContain("步骤名称");
    }
  });

  it("re-validates live against host policy changes, clamps unsupported outcome conditions, and uses no-Git copy on changeCheck", async () => {
    activeBridge = createMockBridge("cloud");
    // Simulate workflows loading BEFORE hosts populate (exact race from browser preview)
    await useWorkflowStore.getState().refreshWorkflows();
    await useCloudStore.getState().refreshAll();

    // Summary bar immediately renders human host label ("开发机 A"), never raw "host-dev-a"
    const initialHtml = renderToStaticMarkup(createElement(WorkflowCanvasView, { visible: true }));
    expect(initialHtml).toContain("开发机 A");
    expect(initialHtml).not.toContain("在 host-dev-a");

    // Switching to autoPushNewBranch is initially blocked on single-user host
    useWorkflowStore.getState().setPublishMode("autoPushNewBranch");
    const blockedHtml = renderToStaticMarkup(createElement(WorkflowCanvasView, { visible: true }));
    expect(blockedHtml).toContain("当前主机未开启单用户自动推送许可");

    // Enabling allowSingleUserAutoPush in useCloudStore immediately clears the blocking error on canvas render
    await useCloudStore.getState().updateHost({
      hostId: "host-dev-a",
      allowSingleUserAutoPush: true,
    });
    const unblockedHtml = renderToStaticMarkup(createElement(WorkflowCanvasView, { visible: true }));
    expect(unblockedHtml).not.toContain("当前主机未开启单用户自动推送许可");
    expect(unblockedHtml).toContain("静态预检通过");

    // Selecting a node whose supportedOutcomes excludes "onRework" (e.g. agent / workspace) must never render raw "onRework"
    for (const nodeId of ["n-workspace", "n-agent", "n-commit"]) {
      useWorkflowStore.getState().selectNode(nodeId);
      const html = renderToStaticMarkup(createElement(WorkflowCanvasView, { visible: true }));
      expect(html).not.toContain(">onRework<");
      expect(html).not.toContain("最多返工次数");
    }

    // No-Git changeCheck card & inspector use snapshot wording, not Git commit/publish wording
    useCloudStore.getState().resetForTest();
    useWorkflowStore.getState().resetForTest();
    activeBridge = createMockBridge("cloud-nogit");
    await useCloudStore.getState().refreshAll();
    await useWorkflowStore.getState().refreshWorkflows();
    const noGitHtml = renderToStaticMarkup(createElement(WorkflowCanvasView, { visible: true }));
    expect(noGitHtml).toContain("无改动时跳过保存快照");
    expect(noGitHtml).not.toContain("无改动时跳过提交与发布");
    expect(noGitHtml).toContain("文档处理机 B");
    expect(noGitHtml).not.toContain("在 host-dev-a");

    useWorkflowStore.getState().selectNode("n-change-check");
    const noGitCheckHtml = renderToStaticMarkup(createElement(WorkflowCanvasView, { visible: true }));
    expect(noGitCheckHtml).toContain("无实际改动时跳过保存快照");
  });

  it("maps Codex readOnly cleanly without raw value, bounds inspector popovers, and formats one-time trigger cards", async () => {
    activeBridge = createMockBridge("cloud");
    await useCloudStore.getState().refreshAll();
    await useCloudStore.getState().loadAgentStatuses("host-dev-a");
    await useWorkflowStore.getState().refreshWorkflows();

    const draft = useWorkflowStore.getState().activeDraft()!;
    const agentNode = draft.nodes.find((n) => n.kind === "agent")!;
    if (agentNode.config.kind === "agent") {
      useWorkflowStore.getState().updateNodeProps(agentNode.id, {
        config: { ...agentNode.config, agent: "codex", permissionMode: "readOnly" },
      });
    }
    const triggerNode = draft.nodes.find((n) => n.kind === "trigger")!;
    if (triggerNode.config.kind === "trigger") {
      useWorkflowStore.getState().updateNodeProps(triggerNode.id, {
        config: {
          kind: "trigger",
          trigger: { ...triggerNode.config.trigger, mode: "once", atMs: null },
        },
      });
    }

    const updatedDraft = useWorkflowStore.getState().activeDraft()!;
    const updatedAgent = updatedDraft.nodes.find((n) => n.id === agentNode.id)!;
    const inspectorHtml = renderToStaticMarkup(
      createElement(WorkflowInspector, {
        draft: updatedDraft,
        validation: useWorkflowStore.getState().activeValidation(),
        hosts: useCloudStore.getState().hosts,
        workspaces: useCloudStore.getState().workspaces,
        agentStatuses: useCloudStore.getState().agentStatusesByHost["host-dev-a"] ?? [],
        selectedNode: updatedAgent,
        selectedEdge: null,
        onSelectNode: () => {},
        onFocusNode: () => {},
        onUpdateDraftMeta: () => {},
        onUpdateNode: () => {},
        onSetPublishMode: () => {},
        onConnectOutcome: () => {},
        onDeleteEdge: () => {},
        onRequestDeleteNode: () => {},
        onAddParallelAfter: () => {},
        onApplyQuickFix: () => {},
      }),
    );
    expect(inspectorHtml).toContain("data-popover-bounds");
    expect(inspectorHtml).not.toContain(">readOnly<");
    expect(inspectorHtml).toContain("请求批准");

    const canvasHtml = renderToStaticMarkup(createElement(WorkflowCanvasView, { visible: true }));
    expect(canvasHtml).toContain("仅一次");

    const tplHtml = renderToStaticMarkup(
      createElement(WorkflowTemplateDialog, {
        open: true,
        hosts: [],
        workspaces: [],
        onClose: () => {},
        onCreate: async () => {},
      }),
    );
    expect(tplHtml).toContain("helm-modal-backdrop");
    expect(tplHtml).toContain("data-popover-bounds");
    expect(tplHtml).toContain("请先添加一台主机");
    expect(tplHtml).not.toContain("sm:grid-cols-2");
  });
});
