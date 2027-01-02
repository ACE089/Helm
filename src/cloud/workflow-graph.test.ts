import { describe, expect, it } from "vitest";
import type { CloudHost } from "./types";
import {
  addBoundedRework,
  addParallelBranches,
  analyzeDeleteNodeImpact,
  applyPreflightQuickFix,
  autoLayoutWorkflow,
  availableNodeKinds,
  buildWorkflowSummary,
  canRedoWorkflow,
  canUndoWorkflow,
  connectEdge,
  createWorkflowFromTemplate,
  createWorkflowHistory,
  deleteNode,
  insertNodeAfter,
  insertNodeBetween,
  moveNodes,
  pushWorkflowHistory,
  redoWorkflowHistory,
  undoWorkflowHistory,
  updateNode,
  validateEdgeConnection,
  validateWorkflowDraft,
} from "./workflow-graph";

function makeHost(overrides: Partial<CloudHost> = {}): CloudHost {
  return {
    hostId: "host-a",
    label: "开发机 A",
    ssh: { sshTarget: "dev-a.example.com" },
    connectionState: "connected",
    allowSingleUserAutoPush: false,
    maxPermissionCeiling: "acceptEdits",
    capabilities: {
      os: "linux",
      arch: "x86_64",
      hostVersion: "0.3.0",
      protocolVersion: 1,
      systemdUserAvailable: true,
      lingerEnabled: true,
      serviceActive: true,
      gitAvailable: true,
      gitVersion: "2.45.2",
      isolationMode: "singleUserScrubbed",
      supportedAgents: ["codex", "claude"],
      guardAvailable: false,
    },
    lastEventSeq: 0,
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

describe("workflow templates & no-Git adaptation", () => {
  it("defaults overnightDev template to commitAwaitReview per single-user policy", () => {
    const draft = createWorkflowFromTemplate({
      workflowId: "wf-1",
      templateId: "overnightDev",
      hostId: "host-a",
      trustedTestScript: {
        scriptName: "回归测试",
        command: "pnpm test",
        scriptDigest: "sha256:abc",
      },
    });
    expect(draft.publishMode).toBe("commitAwaitReview");
    expect(draft.noGitMode).toBe(false);
    const pushNode = draft.nodes.find((n) => n.kind === "push");
    expect(pushNode?.config.kind).toBe("push");
    if (pushNode?.config.kind === "push") {
      expect(pushNode.config.publishMode).toBe("commitAwaitReview");
      expect(pushNode.config.createNewBranchOnly).toBe(true);
    }
    const validation = validateWorkflowDraft(draft, { host: makeHost() });
    expect(validation.valid).toBe(true);
    expect(validation.canPublish).toBe(true);
  });

  it("hides commit and push nodes and ends with saveSnapshot in folderProcess / no-Git mode", () => {
    const draft = createWorkflowFromTemplate({
      workflowId: "wf-nogit",
      templateId: "folderProcess",
      hostId: "host-a",
      trustedTestScript: {
        scriptName: "校验链接",
        command: "node check.mjs",
        scriptDigest: "sha256:123",
      },
    });
    expect(draft.noGitMode).toBe(true);
    expect(draft.nodes.some((n) => n.kind === "commit" || n.kind === "push")).toBe(false);
    expect(draft.nodes.some((n) => n.kind === "saveSnapshot")).toBe(true);
    expect(availableNodeKinds(true)).not.toContain("commit");
    expect(availableNodeKinds(true)).not.toContain("push");
    expect(availableNodeKinds(true)).toContain("saveSnapshot");
    expect(availableNodeKinds(false)).toContain("commit");
    expect(availableNodeKinds(false)).not.toContain("saveSnapshot");
  });

  it("supports all 4 templates (overnightDev, scheduledCheck, folderProcess, blank)", () => {
    for (const templateId of ["overnightDev", "scheduledCheck", "folderProcess", "blank"] as const) {
      const draft = createWorkflowFromTemplate({
        workflowId: `wf-${templateId}`,
        templateId,
        hostId: "host-a",
      });
      expect(draft.nodes.some((n) => n.kind === "trigger")).toBe(true);
      expect(draft.nodes.some((n) => n.kind === "report")).toBe(true);
    }
  });
});

describe("graph mutations: auto-rewire, parallel, bounded rework, delete impact, layout", () => {
  it("auto-rewires primary outgoing edge when inserting a step after a card", () => {
    const base = createWorkflowFromTemplate({
      workflowId: "wf-rewire",
      templateId: "blank",
      hostId: "host-a",
    });
    const { draft: d1, nodeId: agentId } = insertNodeAfter(base, "n-trigger", "agent");
    expect(d1.edges.some((e) => e.from === "n-trigger" && e.to === agentId)).toBe(true);
    expect(d1.edges.some((e) => e.from === agentId && e.to === "n-report")).toBe(true);

    const { draft: d2, nodeId: testId } = insertNodeAfter(d1, agentId, "test");
    expect(d2.edges.some((e) => e.from === agentId && e.to === testId)).toBe(true);
    expect(d2.edges.some((e) => e.from === testId && e.to === "n-report")).toBe(true);
    expect(d2.edges.some((e) => e.from === agentId && e.to === "n-report")).toBe(false);
  });

  it("inserts a node directly between an existing edge", () => {
    const base = createWorkflowFromTemplate({
      workflowId: "wf-between",
      templateId: "blank",
      hostId: "host-a",
    });
    const edgeId = base.edges[0].id;
    const { draft: next, nodeId } = insertNodeBetween(base, edgeId, "agent");
    expect(nodeId).toBeTruthy();
    expect(next.edges.some((e) => e.from === "n-trigger" && e.to === nodeId)).toBe(true);
    expect(next.edges.some((e) => e.from === nodeId && e.to === "n-report")).toBe(true);
  });

  it("adds parallel split/join branches and auto-layouts siblings side-by-side", () => {
    const base = createWorkflowFromTemplate({
      workflowId: "wf-par",
      templateId: "blank",
      hostId: "host-a",
    });
    const res = addParallelBranches(base, "n-trigger", [
      { kind: "test", title: "单测" },
      { kind: "test", title: "类型检查" },
    ]);
    expect(res.branchNodeIds).toHaveLength(2);
    const laidOut = autoLayoutWorkflow(res.draft);
    const b0 = laidOut.nodes.find((n) => n.id === res.branchNodeIds[0])!;
    const b1 = laidOut.nodes.find((n) => n.id === res.branchNodeIds[1])!;
    expect(b0.position.y).toBe(b1.position.y);
    expect(b0.position.x).not.toBe(b1.position.x);
  });

  it("preserves manual node coordinates when updating prompt/properties and never changes order on move", () => {
    const base = createWorkflowFromTemplate({
      workflowId: "wf-pos",
      templateId: "overnightDev",
      hostId: "host-a",
    });
    const moved = moveNodes(base, { "n-agent": { x: 520, y: 410 } });
    const agentMoved = moved.nodes.find((n) => n.id === "n-agent")!;
    expect(agentMoved.position).toEqual({ x: 520, y: 410 });
    expect(agentMoved.manualPosition).toBe(true);
    // Edge topology unchanged
    expect(moved.edges).toEqual(base.edges);

    const edited = updateNode(moved, "n-agent", {
      title: "修复并发退款",
      config:
        agentMoved.config.kind === "agent"
          ? { ...agentMoved.config, prompt: "补充并发退款回归测试" }
          : agentMoved.config,
    });
    const agentEdited = edited.nodes.find((n) => n.id === "n-agent")!;
    expect(agentEdited.position).toEqual({ x: 520, y: 410 });
    expect(agentEdited.manualPosition).toBe(true);
  });

  it("blocks invalid edges with actionable quick-fix and rejects commit/push rework loops", () => {
    let draft = createWorkflowFromTemplate({
      workflowId: "wf-edge-check",
      templateId: "blank",
      hostId: "host-a",
    });
    const { draft: d1, nodeId: agentId } = insertNodeAfter(draft, "n-trigger", "agent");
    const { draft: d2, nodeId: pushId } = insertNodeAfter(d1, agentId, "push");
    draft = d2;

    const directToPush = validateEdgeConnection(draft, agentId, pushId, "onSuccess");
    expect(directToPush.valid).toBe(false);
    expect(directToPush.quickFix?.action).toBe("insertCommitBeforePush");

    const reworkOnPush = addBoundedRework(draft, pushId, agentId, 2);
    expect(reworkOnPush.error).toBeTruthy();
  });

  it("analyzes delete impact and auto-bridges linear removals while protecting endpoints", () => {
    const draft = createWorkflowFromTemplate({
      workflowId: "wf-del",
      templateId: "overnightDev",
      hostId: "host-a",
    });
    expect(analyzeDeleteNodeImpact(draft, "n-trigger").canDelete).toBe(false);
    expect(analyzeDeleteNodeImpact(draft, "n-report").canDelete).toBe(false);

    const commitImpact = analyzeDeleteNodeImpact(draft, "n-commit");
    expect(commitImpact.canDelete).toBe(true);
    expect(commitImpact.willAutoReconnect).toBe(true);
    expect(commitImpact.warnings.length).toBeGreaterThan(0);

    const afterDelete = deleteNode(draft, "n-commit");
    expect(afterDelete.nodes.some((n) => n.id === "n-commit")).toBe(false);
    expect(afterDelete.edges.some((e) => e.from === "n-change-check" && e.to === "n-push")).toBe(true);
  });
});

describe("pre-flight validation, quick-fixes, clickable summary & undo/redo", () => {
  it("blocks autoPushNewBranch on single-user host until explicitly opted in or osSandbox", () => {
    let draft = createWorkflowFromTemplate({
      workflowId: "wf-autopush",
      templateId: "overnightDev",
      hostId: "host-a",
      trustedTestScript: {
        scriptName: "回归测试",
        command: "pnpm test",
        scriptDigest: "sha256:ok",
      },
    });
    const pushNode = draft.nodes.find((n) => n.kind === "push")!;
    if (pushNode.config.kind === "push") {
      draft = updateNode(draft, pushNode.id, {
        config: { ...pushNode.config, publishMode: "autoPushNewBranch" },
      });
    }

    // Blocked on default single-user host (allowSingleUserAutoPush: false)
    const blocked = validateWorkflowDraft(draft, { host: makeHost({ allowSingleUserAutoPush: false }) });
    const singleUserErr = blocked.diagnostics.find((d) => d.code === "SINGLE_USER_AUTOPUSH_DISABLED");
    expect(singleUserErr).toBeDefined();
    expect(singleUserErr?.nodeId).toBe(pushNode.id);
    expect(blocked.canPublish).toBe(false);
    expect(blocked.canAutoPush).toBe(false);

    // Quick-fix switches back to commitAwaitReview cleanly
    const fixed = applyPreflightQuickFix(draft, singleUserErr!.quickFix!);
    expect(validateWorkflowDraft(fixed, { host: makeHost({ allowSingleUserAutoPush: false }) }).valid).toBe(true);

    // Allowed when user explicitly opts in on single-user host
    const optedIn = validateWorkflowDraft(draft, { host: makeHost({ allowSingleUserAutoPush: true }) });
    expect(optedIn.valid).toBe(true);
    expect(optedIn.canAutoPush).toBe(true);

    // Allowed on osSandbox host without single-user toggle
    const sandboxHost = makeHost({
      allowSingleUserAutoPush: false,
      capabilities: {
        ...makeHost().capabilities!,
        isolationMode: "osSandbox",
      },
    });
    expect(validateWorkflowDraft(draft, { host: sandboxHost }).valid).toBe(true);
  });

  it("rejects Antigravity in background agent & commit nodes and supports quick-fix to Codex", () => {
    let draft = createWorkflowFromTemplate({
      workflowId: "wf-agy",
      templateId: "overnightDev",
      hostId: "host-a",
      trustedTestScript: { scriptName: "test", command: "pnpm test", scriptDigest: "sha256:1" },
    });
    const agent = draft.nodes.find((n) => n.kind === "agent")!;
    if (agent.config.kind === "agent") {
      draft = updateNode(draft, agent.id, { config: { ...agent.config, agent: "antigravity" } });
    }
    const res = validateWorkflowDraft(draft, { host: makeHost() });
    const agyDiag = res.diagnostics.find((d) => d.code === "ANTIGRAVITY_FORBIDDEN_IN_WORKFLOW");
    expect(agyDiag).toBeDefined();
    expect(agyDiag?.nodeId).toBe(agent.id);

    const fixed = applyPreflightQuickFix(draft, agyDiag!.quickFix!);
    expect(validateWorkflowDraft(fixed, { host: makeHost() }).diagnostics.some((d) => d.code === "ANTIGRAVITY_FORBIDDEN_IN_WORKFLOW")).toBe(false);
  });

  it("detects unbounded rework cycles and parallel write conflicts on the same repo", () => {
    let draft = createWorkflowFromTemplate({
      workflowId: "wf-cycle-par",
      templateId: "blank",
      hostId: "host-a",
    });
    const par = addParallelBranches(draft, "n-trigger", [
      {
        kind: "agent",
        title: "并行写 A",
        config: {
          kind: "agent",
          agent: "codex",
          prompt: "改订单",
          permissionMode: "acceptEdits",
          timeoutMinutes: 20,
          waitForSubagents: true,
          writeRepoIds: ["repo-orders"],
        },
      },
      {
        kind: "agent",
        title: "并行写 B",
        config: {
          kind: "agent",
          agent: "codex",
          prompt: "也改订单",
          permissionMode: "acceptEdits",
          timeoutMinutes: 20,
          waitForSubagents: true,
          writeRepoIds: ["repo-orders"],
        },
      },
    ]);
    draft = par.draft;
    // Inject an unbounded back-edge
    draft = connectEdge(draft, par.joinNodeId, par.parallelNodeId, "onFailure", { maxRework: null }).draft;

    const validation = validateWorkflowDraft(draft, { host: makeHost() });
    expect(validation.diagnostics.some((d) => d.code === "PARALLEL_WRITE_CONFLICT")).toBe(true);
    const loopDiag = validation.diagnostics.find((d) => d.code === "UNBOUNDED_LOOP");
    expect(loopDiag).toBeDefined();
    const fixedLoop = applyPreflightQuickFix(draft, loopDiag!.quickFix!);
    expect(validateWorkflowDraft(fixedLoop, { host: makeHost() }).diagnostics.some((d) => d.code === "UNBOUNDED_LOOP")).toBe(false);
  });

  it("generates clickable summary segments pinned to nodes and supports undo/redo", () => {
    const draft = createWorkflowFromTemplate({
      workflowId: "wf-sum",
      templateId: "overnightDev",
      hostId: "host-a",
    });
    const segments = buildWorkflowSummary(draft, { host: makeHost() });
    expect(segments.some((s) => s.nodeId === "n-trigger")).toBe(true);
    expect(segments.some((s) => s.nodeId === "n-agent")).toBe(true);
    expect(segments.some((s) => s.nodeId === "n-push")).toBe(true);

    let history = createWorkflowHistory(draft);
    expect(canUndoWorkflow(history)).toBe(false);
    const { draft: next } = insertNodeAfter(draft, "n-agent", "review");
    history = pushWorkflowHistory(history, next);
    expect(canUndoWorkflow(history)).toBe(true);
    expect(history.present.nodes.length).toBe(draft.nodes.length + 1);

    history = undoWorkflowHistory(history);
    expect(history.present.nodes.length).toBe(draft.nodes.length);
    expect(canRedoWorkflow(history)).toBe(true);

    history = redoWorkflowHistory(history);
    expect(history.present.nodes.length).toBe(draft.nodes.length + 1);
  });

  it("syncs branchPrefix across workspace/push/scope and aligns preflight rules with daemon", () => {
    let draft = createWorkflowFromTemplate({
      workflowId: "wf-parity",
      templateId: "overnightDev",
      hostId: "host-a",
      trustedTestScript: { scriptName: "test", command: "pnpm test", scriptDigest: "sha256:ok" },
    });

    // Updating branchPrefix on push node must sync to workspace node & publishScope
    const pushNode = draft.nodes.find((n) => n.kind === "push")!;
    if (pushNode.config.kind !== "push") throw new Error("missing push");
    draft = updateNode(draft, pushNode.id, {
      config: { ...pushNode.config, branchPrefix: "nightly/" },
    });
    const wsAfter = draft.nodes.find((n) => n.kind === "workspace")!;
    expect(wsAfter.config.kind === "workspace" && wsAfter.config.branchPrefix).toBe("nightly/");
    expect(draft.publishScope.branchPrefix).toBe("nightly/");

    // mode: "once" requires finite atMs
    const triggerNode = draft.nodes.find((n) => n.kind === "trigger")!;
    if (triggerNode.config.kind !== "trigger") throw new Error("missing trigger");
    const badOnce = updateNode(draft, triggerNode.id, {
      config: { kind: "trigger", trigger: { ...triggerNode.config.trigger, mode: "once", atMs: null } },
    });
    expect(
      validateWorkflowDraft(badOnce, { host: makeHost() }).diagnostics.some((d) => d.code === "MISSING_ONCE_TIME"),
    ).toBe(true);
    const goodOnce = updateNode(draft, triggerNode.id, {
      config: {
        kind: "trigger",
        trigger: { ...triggerNode.config.trigger, mode: "once", atMs: Date.now() + 3600_000 },
      },
    });
    expect(validateWorkflowDraft(goodOnce, { host: makeHost() }).valid).toBe(true);

    // Test --(onFailure)--> Commit --> Push must NOT satisfy trusted test pass for autoPushNewBranch
    const autoPushHost = makeHost({ allowSingleUserAutoPush: true });
    let bypassDraft = updateNode(draft, pushNode.id, {
      config: { ...pushNode.config, branchPrefix: "nightly/", publishMode: "autoPushNewBranch" },
    });
    bypassDraft = {
      ...bypassDraft,
      edges: bypassDraft.edges.map((e) =>
        e.from === "n-test" && e.to === "n-change-check" ? { ...e, condition: "onFailure" as const } : e,
      ),
    };
    expect(
      validateWorkflowDraft(bypassDraft, { host: autoPushHost }).diagnostics.some(
        (d) => d.code === "AUTOPUSH_WITHOUT_TRUSTED_TEST",
      ),
    ).toBe(true);

    // Rework edge with maxRework === 0 must be flagged as unbounded/invalid
    const zeroRework = {
      ...draft,
      edges: draft.edges.map((e) => (e.condition === "onRework" ? { ...e, maxRework: 0 } : e)),
    };
    expect(
      validateWorkflowDraft(zeroRework, { host: makeHost() }).diagnostics.some((d) => d.code === "UNBOUNDED_LOOP"),
    ).toBe(true);

    // remoteDir with commit/push must be blocked in preflight
    if (wsAfter.config.kind !== "workspace") throw new Error("missing ws");
    const remoteDirDraft = updateNode(draft, wsAfter.id, {
      config: { ...wsAfter.config, sourceMode: "remoteDir" },
    });
    expect(
      validateWorkflowDraft(remoteDirDraft, { host: makeHost() }).diagnostics.some(
        (d) => d.code === "REMOTE_DIR_NO_GIT_PUBLISH",
      ),
    ).toBe(true);

    // Read-only host ceiling must block autoPushNewBranch
    const roHost = makeHost({ allowSingleUserAutoPush: true, maxPermissionCeiling: "readOnly" });
    const autoPushDraft = updateNode(draft, pushNode.id, {
      config: { ...pushNode.config, branchPrefix: "nightly/", publishMode: "autoPushNewBranch" },
    });
    expect(
      validateWorkflowDraft(autoPushDraft, { host: roHost }).diagnostics.some(
        (d) => d.code === "HOST_READ_ONLY_CEILING",
      ),
    ).toBe(true);
  });
});
