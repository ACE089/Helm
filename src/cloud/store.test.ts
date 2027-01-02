import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bridge } from "../bridge/types";
import { createMockBridge } from "../bridge/mock";

let activeBridge: Bridge = createMockBridge("cloud");

vi.mock("../bridge", () => ({
  bridge: new Proxy({} as Bridge, {
    get(_target, prop) {
      return activeBridge[prop as keyof Bridge];
    },
  }),
}));

import { countPendingCloudApprovals, useCloudStore } from "./store";
import { useWorkflowStore } from "./workflow-store";
import { syncDeletesTarget, syncWritesTarget } from "./sync-actions";

describe("cloud & workflow stores across mock scenarios", () => {
  beforeEach(() => {
    useCloudStore.getState().resetForTest();
    useWorkflowStore.getState().resetForTest();
  });

  it("loads default cloud scenario with single-user auto-push disabled by default", async () => {
    activeBridge = createMockBridge("cloud");
    await useCloudStore.getState().refreshAll();
    await useWorkflowStore.getState().refreshWorkflows();

    const cloud = useCloudStore.getState();
    expect(cloud.hosts.length).toBeGreaterThanOrEqual(2);
    expect(cloud.hosts[0].allowSingleUserAutoPush).toBe(false);
    expect(cloud.hosts[0].capabilities?.isolationMode).toBe("singleUserScrubbed");
    expect(cloud.workspaces[0].repos).toHaveLength(3);

    const wf = useWorkflowStore.getState();
    expect(wf.activeDraft()?.publishMode).toBe("commitAwaitReview");
    expect(wf.activeValidation()?.valid).toBe(true);

    // Undo / redo through workflow store
    const beforeCount = wf.activeDraft()!.nodes.length;
    wf.insertAfter("n-agent", "review");
    expect(useWorkflowStore.getState().activeDraft()!.nodes.length).toBe(beforeCount + 1);
    expect(useWorkflowStore.getState().canUndo()).toBe(true);
    useWorkflowStore.getState().undo();
    expect(useWorkflowStore.getState().activeDraft()!.nodes.length).toBe(beforeCount);
    useWorkflowStore.getState().redo();
    expect(useWorkflowStore.getState().activeDraft()!.nodes.length).toBe(beforeCount + 1);
  });

  it("binds trust to exact command bytes, and preserves edits during signing and saving", async () => {
    activeBridge = createMockBridge("cloud");
    await useCloudStore.getState().refreshAll();
    const wf = useWorkflowStore.getState();
    await wf.refreshWorkflows();
    const node = wf.activeDraft()!.nodes.find((n) => n.config.kind === "test")!;
    if (node.config.kind !== "test") throw new Error("missing test node");
    const config = { ...node.config, command: "echo ok\n", trusted: false, scriptDigest: null };
    wf.updateNodeProps(node.id, { config });
    const inFlight = wf.toggleScriptTrust(node.id);
    wf.updateNodeProps(node.id, { config: { ...config, command: "echo no\n" } });
    await inFlight;
    const test = () => wf.activeDraft()!.nodes.find((n) => n.id === node.id)!.config;
    expect(test()).toMatchObject({ trusted: false, scriptDigest: null, command: "echo no\n" });
    expect(wf.activeValidation()?.canPublish).toBe(false);
    const saved = wf.saveDraft();
    wf.updateDraftMeta({ name: "New local draft" });
    await saved;
    expect(wf.activeDraft()?.name).toBe("New local draft");
    const id = wf.activeDraft()!.workflowId;
    expect(useWorkflowStore.getState().dirtyWorkflowIds[id]).toBe(true);
    expect((await wf.runWorkflowNow(id, true)).status).toBe("failed");
    wf.updateNodeProps(node.id, { config });
    await wf.toggleScriptTrust(node.id);
    expect(test()).toMatchObject({
      trusted: true,
      scriptDigest: "sha256:4726de74e6ad02ddb5decee701960c06c6fd91a871f95238350941eed7dbb22a",
    });
    await wf.saveDraft();
    expect((await wf.runWorkflowNow(id, true)).status).toBe("succeeded");
  });

  it("pins selected push targets and drops prior approvals when switching hosts", async () => {
    activeBridge = createMockBridge("cloud");
    await useCloudStore.getState().refreshAll();
    const wf = useWorkflowStore.getState();
    await wf.refreshWorkflows();
    wf.setPublishMode("autoPushNewBranch");
    const scope = wf.activeDraft()!.publishScope;
    expect(Object.keys(scope.trustedRemoteUrls).sort()).toEqual(["repo-orders", "repo-payments"]);
    wf.updateDraftMeta({ hostId: "host-other" });
    const updated = wf.activeDraft()!;
    expect(updated.workspaceCopyId).toBeNull();
    expect(updated.projectId).toBeNull();
    expect(updated.publishMode).toBe("keepChanges");
    expect(updated.publishScope.trustedRemoteUrls).toEqual({});
    expect(updated.nodes.find((node) => node.kind === "test")?.config).toMatchObject({ trusted: false });

    // Switching to a plain-folder workspace updates noGitMode, and updating branchPrefix syncs nodes
    const plainWs = {
      ...useCloudStore.getState().workspaces[0],
      workspaceCopyId: "copy-plain-test",
      isGit: false,
      kind: "plainFolder" as const,
      repos: [{ ...useCloudStore.getState().workspaces[0].repos[0], repoId: "folder-1", isGit: false }],
    };
    useCloudStore.setState((s) => ({ workspaces: [...s.workspaces, plainWs] }));
    wf.updateDraftMeta({ hostId: plainWs.hostId, workspaceCopyId: plainWs.workspaceCopyId });
    expect(wf.activeDraft()?.noGitMode).toBe(true);
    wf.updateDraftMeta({
      publishScope: { ...wf.activeDraft()!.publishScope, branchPrefix: "custom/" },
    });
    const wsNode = wf.activeDraft()!.nodes.find((n) => n.kind === "workspace")!;
    const pushNode = wf.activeDraft()!.nodes.find((n) => n.kind === "push")!;
    expect(wsNode.config.kind === "workspace" && wsNode.config.branchPrefix).toBe("custom/");
    expect(pushNode.config.kind === "push" && pushNode.config.branchPrefix).toBe("custom/");
  });

  it("keeps the latest sync direction and requires explicit deletion in either direction", async () => {
    activeBridge = createMockBridge("cloud-conflict");
    const cloud = useCloudStore.getState();
    await cloud.refreshAll();
    const id = useCloudStore.getState().workspaces[0].workspaceCopyId;
    const original = activeBridge.cloudSyncCompare;
    let resume!: () => void;
    const wait = new Promise<void>((resolve) => { resume = resolve; });
    activeBridge.cloudSyncCompare = async (copy, dir) => {
      if (dir === "toLocal") await wait;
      return original(copy, dir);
    };
    const first = cloud.compareSync(id, "toLocal");
    const last = await cloud.compareSync(id, "toRemote");
    resume();
    await first;
    expect(useCloudStore.getState().syncComparisonByCopy[id].direction).toBe("toRemote");
    expect(syncWritesTarget("keepLocal", "toRemote")).toBe(true);
    expect(syncWritesTarget("keepLocal", "toLocal")).toBe(false);
    expect(syncDeletesTarget({ ...last.items[0], localExists: false, remoteExists: true }, "toRemote", "keepLocal")).toBe(true);
    expect(syncDeletesTarget({ ...last.items[0], localExists: true, remoteExists: false }, "toLocal", "keepRemote")).toBe(true);
  });

  it("creates a usable folder snapshot only after a confirmed upload", async () => {
    activeBridge = createMockBridge("cloud-nogit");
    const cloud = useCloudStore.getState();
    await cloud.refreshAll();
    const { workspace } = await cloud.createWorkspace({
      hostId: "host-dev-a", entryMode: "createFromFolder", projectName: "Docs",
      taskTitle: "Review", localRootPath: "/path/to/workspace",
    });
    expect(workspace.originSnapshotId).toBeNull();
    expect(workspace.lastSyncedAtMs).toBeNull();
    expect(workspace.repos[0].syncState).toBe("uninitialized");
    const workspaceCopyId = workspace.workspaceCopyId;
    const cmp = await cloud.compareSync(workspaceCopyId, "toRemote");
    const result = await cloud.applySync({
      workspaceCopyId, direction: "toRemote",
      expectedLocalRevision: cmp.localRevision, expectedRemoteRevision: cmp.remoteRevision,
      selections: [{ itemId: cmp.items[0].itemId, action: "keepLocal" }],
    });
    expect(result.appliedPaths).toContain("notes.md");
    await cloud.refreshWorkspaces();
    const updated = useCloudStore.getState().workspaces.find((ws) => ws.workspaceCopyId === workspaceCopyId)!;
    expect(updated.originSnapshotId).toBeTruthy();
    expect(updated.repos[0].baselineSnapshotId).toEqual(updated.originSnapshotId);
  });

  it("drains replay pages and invalidates a report after a newer run event", async () => {
    activeBridge = createMockBridge("cloud-approval");
    const cloud = useCloudStore.getState();
    await cloud.refreshAll();
    const report = (await cloud.loadRunReport("run-042"))!;
    const cursors: number[] = [];
    activeBridge.cloudPollEvents = async (hostId, sinceSeq) => {
      const seq = (sinceSeq ?? 0) + 1;
      cursors.push(seq - 1);
      return {
        hostId, lastSeq: seq, hasMore: cursors.length < 2,
        events: [{ hostId, seq, timestampMs: Date.now(), payload: { kind: "runUpdated", run: { ...report, summary: String(seq) } } }],
      };
    };
    const events = await cloud.pollHostEvents(report.hostId);
    expect(events).toHaveLength(2);
    expect(cursors[1]).toBe(cursors[0] + 1);
    expect(useCloudStore.getState().runReportsById[report.runId]).toBeUndefined();
  });

  it("supports no-Git plain-folder scenario without Git nodes", async () => {
    activeBridge = createMockBridge("cloud-nogit");
    await useCloudStore.getState().refreshAll();
    await useWorkflowStore.getState().refreshWorkflows();

    const ws = useCloudStore.getState().workspaces[0];
    expect(ws.isGit).toBe(false);
    expect(ws.kind).toBe("plainFolder");

    const draft = useWorkflowStore.getState().activeDraft()!;
    expect(draft.noGitMode).toBe(true);
    expect(draft.nodes.some((n) => n.kind === "commit" || n.kind === "push")).toBe(false);
    expect(draft.nodes.some((n) => n.kind === "saveSnapshot")).toBe(true);

    const cmp = await useCloudStore.getState().compareSync(ws.workspaceCopyId, "toLocal");
    expect(cmp.items.some((i) => i.kind === "textConflict")).toBe(true);
    expect(cmp.items.some((i) => i.isDelete)).toBe(true);
  });

  it("handles bidirectional conflicts, 3-way resolution, and restore points in cloud-conflict", async () => {
    activeBridge = createMockBridge("cloud-conflict");
    await useCloudStore.getState().refreshAll();
    const copyId = useCloudStore.getState().workspaces[0].workspaceCopyId;

    const cmp = await useCloudStore.getState().compareSync(copyId, "toLocal");
    expect(cmp.items.some((i) => i.kind === "textConflict")).toBe(true);
    expect(cmp.items.some((i) => i.kind === "deleteModifyConflict")).toBe(true);
    expect(cmp.items.some((i) => i.kind === "binaryConflict")).toBe(true);
    expect(cmp.items.some((i) => i.kind === "autoMergeable")).toBe(true);

    // Resolve text conflict
    const resolved = await useCloudStore.getState().resolveSyncConflict({
      workspaceCopyId: copyId,
      itemId: "diff-refund-retry",
      expectedLocalRevision: cmp.localRevision,
      expectedRemoteRevision: cmp.remoteRevision,
      resolution: { kind: "mergedText", text: "export const MAX_REFUND_RETRIES = 4;\n" },
    });
    expect(resolved.kind).toBe("autoMergeable");

    // Apply partial non-conflict selection and verify restore point created
    const applied = await useCloudStore.getState().applySync({
      workspaceCopyId: copyId,
      direction: "toLocal",
      expectedLocalRevision: cmp.localRevision,
      expectedRemoteRevision: cmp.remoteRevision,
      selections: [
        { itemId: "diff-payments-guard", action: "apply" },
        { itemId: "diff-local-notes", action: "keepLocal" },
      ],
    });
    expect(applied.receipt.status).toBe("confirmed");
    expect(applied.restorePoint).toBeTruthy();
    expect(applied.appliedPaths).toContain("payments/src/idempotency.ts");

    const points = await useCloudStore.getState().loadRestorePoints(copyId);
    expect(points.length).toBeGreaterThanOrEqual(2);
    const restored = await useCloudStore.getState().restoreSyncPoint(copyId, points[0].restorePointId);
    expect(restored.receipt.status).toBe("confirmed");
  });

  it("enforces approval staleness, dedup, receipt reconciliation, and partial push retry in cloud-approval", async () => {
    activeBridge = createMockBridge("cloud-approval");
    await useCloudStore.getState().refreshAll();

    const approvals = useCloudStore.getState().approvals;
    expect(countPendingCloudApprovals(approvals)).toBe(2);

    const permCard = approvals.find((a) => a.approvalId === "appr-perm-01")!;
    expect(permCard.dedupCount).toBe(3);

    // Stale approval must be rejected when workspace drifted
    const staleCard = approvals.find((a) => a.approvalId === "appr-stale-02")!;
    expect(staleCard.workspaceDrifted).toBe(true);
    const staleRes = await useCloudStore.getState().respondApproval({
      approvalId: staleCard.approvalId,
      decision: "approveOnce",
      expectedStaleness: staleCard.staleness,
    });
    expect(staleRes.rejectedReason).toBe("stale");
    expect(staleRes.approval.status).toBe("stale");

    // Partial push report + single-repo retry
    const report = await useCloudStore.getState().loadRunReport("run-042");
    expect(report?.status).toBe("partialSuccess");
    expect(report?.receipt?.status).toBe("pendingVerification");

    const reconciled = await useCloudStore.getState().reconcileReceipt("host-dev-a", report!.receipt!.requestId);
    expect(reconciled.status).toBe("confirmed");

    const retried = await useCloudStore.getState().retryPartialPush("run-042", ["repo-payments"]);
    expect(retried.report.status).toBe("succeeded");
    expect(retried.report.repos.every((r) => r.pushStatus === "pushed")).toBe(true);
  });

  it("catches up missed sequenced events when reconnecting in cloud-offline", async () => {
    activeBridge = createMockBridge("cloud-offline");
    await useCloudStore.getState().refreshAll();

    const host = useCloudStore.getState().hosts[0];
    expect(host.connectionState).toBe("disconnected");
    expect(useCloudStore.getState().lastEventSeqByHost[host.hostId]).toBe(10);

    await useCloudStore.getState().connectHost(host.hostId);
    const updatedHost = useCloudStore.getState().hosts[0];
    expect(updatedHost.connectionState).toBe("connected");
    expect(useCloudStore.getState().lastEventSeqByHost[host.hostId]).toBe(12);
  });

  it("keeps agent secrets write-only and prevents duplicate remote repo path mappings", async () => {
    activeBridge = createMockBridge("cloud");
    await useCloudStore.getState().refreshAll();

    const statuses = await useCloudStore.getState().loadAgentStatuses("host-dev-a");
    const claude = statuses.find((s) => s.agent === "claude")!;
    expect(claude.managedProvider?.keyTail).toBe("cdef");

    const preview = await useCloudStore.getState().previewAgentConfig({
      hostId: "host-dev-a",
      scope: "host",
      agent: "opencode",
      expectedRevision: statuses.find((s) => s.agent === "opencode")!.configRevision,
      apiKey: "sk-example-fake-secret-value",
    });
    expect(JSON.stringify(preview)).not.toContain("sk-example-fake-secret-value");

    await expect(
      useCloudStore.getState().updateWorkspaceMappings({
        workspaceCopyId: "copy-shop-042",
        mappings: [
          { repoId: "repo-orders", remoteAbsPath: "/srv/projects/shop/shared" },
          { repoId: "repo-payments", remoteAbsPath: "/srv/projects/shop/shared/" },
        ],
      }),
    ).rejects.toBeTruthy();
  });

  it("ignores stale out-of-order loadAgentStatuses responses", async () => {
    const baseBridge = createMockBridge("cloud");
    const first = await baseBridge.cloudAgentConfigStatus("host-dev-a", "host");
    const second = first.map((item) => ({ ...item, scope: "project" as const, configRevision: "rev-project-latest" }));
    let resolveSlow!: (value: typeof first) => void;
    let calls = 0;
    activeBridge = {
      ...baseBridge,
      cloudAgentConfigStatus: () => {
        calls += 1;
        if (calls === 1) {
          return new Promise((resolve) => {
            resolveSlow = resolve;
          });
        }
        return Promise.resolve(second);
      },
    };

    const slowReq = useCloudStore.getState().loadAgentStatuses("host-dev-a", "host");
    const fastReq = useCloudStore.getState().loadAgentStatuses("host-dev-a", "project");
    await fastReq;
    resolveSlow(first);
    await slowReq;

    const current = useCloudStore.getState().agentStatusesByHost["host-dev-a"] ?? [];
    expect(current[0]?.scope).toBe("project");
    expect(current[0]?.configRevision).toBe("rev-project-latest");
  });
});
