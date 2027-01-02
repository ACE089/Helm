import { create } from "zustand";
import { bridge } from "../bridge";
import type {
  AgentConfigApplyRequest,
  AgentConfigPreview,
  AgentConfigScope,
  AgentConfigStatus,
  AgentLoginStartResult,
  ApprovalRequest,
  ApprovalResponseRequest,
  ApprovalResponseResult,
  CloudHost,
  CloudHostInput,
  CloudHostPatch,
  CloudSection,
  DiscoveredRemoteRepo,
  HostDoctorReport,
  HostId,
  ProjectId,
  RemoteAgentId,
  RepoId,
  RequestId,
  RequestReceipt,
  RestorePointId,
  RunId,
  RunReport,
  RunSummary,
  SequencedCloudEvent,
  SyncApplyRequest,
  SyncApplyResult,
  SyncComparison,
  SyncDirection,
  SyncDiffItem,
  SyncOpenWorktreeRequest,
  SyncOpenWorktreeResult,
  SyncPreviewRequest,
  SyncPreviewResult,
  SyncResolveConflictRequest,
  SyncRestorePoint,
  WorkspaceCopy,
  WorkspaceCopyId,
  WorkspaceCreateRequest,
  WorkspaceMappingPatch,
} from "./types";

function nextRequestId(prefix = "req"): RequestId {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function createCloudRequestId(prefix = "req"): RequestId {
  return nextRequestId(prefix);
}

export interface CloudStoreState {
  loaded: boolean;
  loading: boolean;
  activeSection: CloudSection;
  hosts: CloudHost[];
  selectedHostId: HostId | null;
  doctorByHost: Record<HostId, HostDoctorReport>;
  agentStatusesByHost: Record<HostId, AgentConfigStatus[]>;
  agentPreview: AgentConfigPreview | null;
  agentLoginFlow: AgentLoginStartResult | null;

  workspaces: WorkspaceCopy[];
  selectedWorkspaceId: WorkspaceCopyId | null;
  discoveredReposByKey: Record<string, DiscoveredRemoteRepo[]>;

  syncDirection: SyncDirection;
  syncComparisonByCopy: Record<WorkspaceCopyId, SyncComparison>;
  syncPreview: SyncPreviewResult | null;
  restorePointsByCopy: Record<WorkspaceCopyId, SyncRestorePoint[]>;
  lastSyncResult: SyncApplyResult | null;

  runs: RunSummary[];
  runReportsById: Record<RunId, RunReport>;
  selectedRunId: RunId | null;

  approvals: ApprovalRequest[];
  receiptsById: Record<RequestId, RequestReceipt>;
  lastEventSeqByHost: Record<HostId, number>;
  lastError: string | null;

  // Navigation & selection
  setActiveSection: (section: CloudSection) => void;
  selectHost: (hostId: HostId | null) => void;
  selectWorkspace: (workspaceCopyId: WorkspaceCopyId | null) => void;
  selectRun: (runId: RunId | null) => void;
  setSyncDirection: (direction: SyncDirection) => void;
  clearError: () => void;

  // Bootstrap & hosts
  refreshAll: () => Promise<void>;
  refreshHosts: () => Promise<CloudHost[]>;
  addHost: (input: CloudHostInput) => Promise<CloudHost>;
  updateHost: (patch: CloudHostPatch) => Promise<CloudHost>;
  removeHost: (hostId: HostId) => Promise<void>;
  connectHost: (hostId: HostId) => Promise<CloudHost>;
  disconnectHost: (hostId: HostId) => Promise<CloudHost>;
  doctorHost: (hostId: HostId) => Promise<HostDoctorReport>;

  // Remote agent configuration
  loadAgentStatuses: (hostId: HostId, scope?: AgentConfigScope, projectId?: ProjectId | null) => Promise<AgentConfigStatus[]>;
  previewAgentConfig: (request: AgentConfigApplyRequest) => Promise<AgentConfigPreview>;
  applyAgentConfig: (request: AgentConfigApplyRequest) => Promise<AgentConfigStatus>;
  redetectAgents: (hostId: HostId) => Promise<AgentConfigStatus[]>;
  startAgentLogin: (hostId: HostId, agent: RemoteAgentId) => Promise<AgentLoginStartResult>;
  clearAgentOverlays: () => void;

  // Workspaces
  refreshWorkspaces: (hostId?: HostId | null) => Promise<WorkspaceCopy[]>;
  createWorkspace: (request: Omit<WorkspaceCreateRequest, "requestId"> & { requestId?: RequestId }) => Promise<{ workspace: WorkspaceCopy; receipt: RequestReceipt }>;
  updateWorkspaceMappings: (patch: WorkspaceMappingPatch) => Promise<WorkspaceCopy>;
  deleteWorkspace: (workspaceCopyId: WorkspaceCopyId, force?: boolean) => Promise<void>;
  discoverRemoteRepos: (hostId: HostId, remotePath: string, maxDepth?: number) => Promise<DiscoveredRemoteRepo[]>;

  // On-demand bidirectional sync
  compareSync: (workspaceCopyId: WorkspaceCopyId, direction?: SyncDirection) => Promise<SyncComparison>;
  previewSync: (request: SyncPreviewRequest) => Promise<SyncPreviewResult>;
  applySync: (request: Omit<SyncApplyRequest, "requestId"> & { requestId?: RequestId }) => Promise<SyncApplyResult>;
  resolveSyncConflict: (request: SyncResolveConflictRequest) => Promise<SyncDiffItem>;
  loadRestorePoints: (workspaceCopyId: WorkspaceCopyId) => Promise<SyncRestorePoint[]>;
  restoreSyncPoint: (workspaceCopyId: WorkspaceCopyId, restorePointId: RestorePointId) => Promise<SyncApplyResult>;
  openInLocalWorktree: (request: Omit<SyncOpenWorktreeRequest, "requestId"> & { requestId?: RequestId }) => Promise<SyncOpenWorktreeResult>;

  // Runs, reports, approvals & receipts
  refreshRuns: (filter?: { hostId?: HostId | null; workflowId?: string | null }) => Promise<RunSummary[]>;
  loadRunReport: (runId: RunId) => Promise<RunReport | null>;
  retryPartialPush: (runId: RunId, repoIds: RepoId[]) => Promise<{ report: RunReport; receipt: RequestReceipt }>;
  cancelRun: (runId: RunId) => Promise<RequestReceipt>;
  reconcileReceipt: (hostId: HostId, requestId: RequestId) => Promise<RequestReceipt>;

  refreshApprovals: (hostId?: HostId | null) => Promise<ApprovalRequest[]>;
  respondApproval: (
    request: Omit<ApprovalResponseRequest, "requestId"> & { requestId?: RequestId },
  ) => Promise<ApprovalResponseResult>;

  // Event catch-up & live event ingestion
  pollHostEvents: (hostId: HostId) => Promise<SequencedCloudEvent[]>;
  applyEvent: (event: SequencedCloudEvent) => void;
  resetForTest: () => void;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object" && "message" in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}

function upsertById<T>(list: readonly T[], item: T, getId: (v: T) => string, prepend = false): T[] {
  const id = getId(item);
  const idx = list.findIndex((entry) => getId(entry) === id);
  if (idx >= 0) return list.map((entry, i) => (i === idx ? item : entry));
  return prepend ? [item, ...list] : [...list, item];
}

const INITIAL_STATE = {
  loaded: false,
  loading: false,
  activeSection: "workspaces" as CloudSection,
  hosts: [] as CloudHost[],
  selectedHostId: null as HostId | null,
  doctorByHost: {} as Record<HostId, HostDoctorReport>,
  agentStatusesByHost: {} as Record<HostId, AgentConfigStatus[]>,
  agentPreview: null as AgentConfigPreview | null,
  agentLoginFlow: null as AgentLoginStartResult | null,
  workspaces: [] as WorkspaceCopy[],
  selectedWorkspaceId: null as WorkspaceCopyId | null,
  discoveredReposByKey: {} as Record<string, DiscoveredRemoteRepo[]>,
  syncDirection: "toLocal" as SyncDirection,
  syncComparisonByCopy: {} as Record<WorkspaceCopyId, SyncComparison>,
  syncPreview: null as SyncPreviewResult | null,
  restorePointsByCopy: {} as Record<WorkspaceCopyId, SyncRestorePoint[]>,
  lastSyncResult: null as SyncApplyResult | null,
  runs: [] as RunSummary[],
  runReportsById: {} as Record<RunId, RunReport>,
  selectedRunId: null as RunId | null,
  approvals: [] as ApprovalRequest[],
  receiptsById: {} as Record<RequestId, RequestReceipt>,
  lastEventSeqByHost: {} as Record<HostId, number>,
  lastError: null as string | null,
};

const pendingComparisons = new Map<WorkspaceCopyId, symbol>();
const pendingAgentLoads = new Map<HostId, symbol>();

export const useCloudStore = create<CloudStoreState>((set, get) => ({
  ...INITIAL_STATE,

  setActiveSection: (activeSection) => set({ activeSection }),
  selectHost: (selectedHostId) => set({ selectedHostId, agentPreview: null, agentLoginFlow: null }),
  selectWorkspace: (selectedWorkspaceId) => set({ selectedWorkspaceId, syncPreview: null }),
  selectRun: (selectedRunId) => set({ selectedRunId }),
  setSyncDirection: (syncDirection) => set({ syncDirection, syncPreview: null }),
  clearError: () => set({ lastError: null }),

  refreshAll: async () => {
    set({ loading: true, lastError: null });
    try {
      const [hosts, workspaces, runs, approvals] = await Promise.all([
        bridge.cloudListHosts(),
        bridge.cloudListWorkspaces(),
        bridge.cloudListRuns(),
        bridge.cloudListApprovals(),
      ]);
      const seqMap: Record<HostId, number> = { ...get().lastEventSeqByHost };
      for (const h of hosts) {
        seqMap[h.hostId] = Math.max(seqMap[h.hostId] ?? 0, h.lastEventSeq);
      }
      set((state) => ({
        loaded: true,
        loading: false,
        hosts,
        selectedHostId:
          state.selectedHostId && hosts.some((h) => h.hostId === state.selectedHostId)
            ? state.selectedHostId
            : hosts[0]?.hostId ?? null,
        workspaces,
        selectedWorkspaceId:
          state.selectedWorkspaceId && workspaces.some((w) => w.workspaceCopyId === state.selectedWorkspaceId)
            ? state.selectedWorkspaceId
            : workspaces[0]?.workspaceCopyId ?? null,
        runs,
        selectedRunId:
          state.selectedRunId && runs.some((r) => r.runId === state.selectedRunId)
            ? state.selectedRunId
            : runs[0]?.runId ?? null,
        approvals,
        lastEventSeqByHost: seqMap,
      }));
    } catch (err) {
      set({ loading: false, lastError: errorMessage(err) });
    }
  },

  refreshHosts: async () => {
    const hosts = await bridge.cloudListHosts();
    set((state) => ({
      hosts,
      selectedHostId:
        state.selectedHostId && hosts.some((h) => h.hostId === state.selectedHostId)
          ? state.selectedHostId
          : hosts[0]?.hostId ?? null,
    }));
    return hosts;
  },

  addHost: async (input) => {
    const host = await bridge.cloudAddHost(input);
    set((state) => ({
      hosts: upsertById(state.hosts, host, (h) => h.hostId),
      selectedHostId: host.hostId,
    }));
    return host;
  },

  updateHost: async (patch) => {
    const host = await bridge.cloudUpdateHost(patch);
    set((state) => ({
      hosts: upsertById(state.hosts, host, (h) => h.hostId),
    }));
    return host;
  },

  removeHost: async (hostId) => {
    await bridge.cloudRemoveHost(hostId);
    set((state) => {
      const hosts = state.hosts.filter((h) => h.hostId !== hostId);
      return {
        hosts,
        selectedHostId: state.selectedHostId === hostId ? hosts[0]?.hostId ?? null : state.selectedHostId,
      };
    });
  },

  connectHost: async (hostId) => {
    const host = await bridge.cloudConnectHost(hostId);
    set((state) => ({
      hosts: upsertById(state.hosts, host, (h) => h.hostId),
    }));
    // Catch up any events emitted while disconnected
    await get().pollHostEvents(hostId);
    // There may be no new events after a cold start with empty offline lists.
    await get().refreshAll();
    return host;
  },

  disconnectHost: async (hostId) => {
    const host = await bridge.cloudDisconnectHost(hostId);
    set((state) => ({
      hosts: upsertById(state.hosts, host, (h) => h.hostId),
    }));
    return host;
  },

  doctorHost: async (hostId) => {
    const report = await bridge.cloudDoctorHost(hostId);
    set((state) => ({
      doctorByHost: { ...state.doctorByHost, [hostId]: report },
      hosts: state.hosts.map((h) =>
        h.hostId === hostId ? { ...h, capabilities: report.capabilities } : h,
      ),
    }));
    return report;
  },

  loadAgentStatuses: async (hostId, scope = "host", projectId = null) => {
    const token = Symbol();
    pendingAgentLoads.set(hostId, token);
    try {
      const statuses = await bridge.cloudAgentConfigStatus(hostId, scope, projectId);
      if (pendingAgentLoads.get(hostId) === token) {
        set((state) => ({
          agentStatusesByHost: { ...state.agentStatusesByHost, [hostId]: statuses },
        }));
      }
      return statuses;
    } finally {
      if (pendingAgentLoads.get(hostId) === token) pendingAgentLoads.delete(hostId);
    }
  },

  previewAgentConfig: async (request) => {
    const preview = await bridge.cloudAgentConfigPreview(request);
    set({ agentPreview: preview });
    return preview;
  },

  applyAgentConfig: async (request) => {
    const updated = await bridge.cloudAgentConfigApply(request);
    set((state) => {
      const list = state.agentStatusesByHost[request.hostId] ?? [];
      return {
        agentPreview: null,
        agentStatusesByHost: {
          ...state.agentStatusesByHost,
          [request.hostId]: upsertById(list, updated, (s) => `${s.scope}:${s.projectId ?? ""}:${s.agent}`),
        },
      };
    });
    return updated;
  },

  redetectAgents: async (hostId) => {
    const statuses = await bridge.cloudAgentRedetect(hostId);
    set((state) => ({
      agentStatusesByHost: { ...state.agentStatusesByHost, [hostId]: statuses },
    }));
    return statuses;
  },

  startAgentLogin: async (hostId, agent) => {
    const flow = await bridge.cloudAgentLoginStart(hostId, agent);
    set({ agentLoginFlow: flow });
    return flow;
  },

  clearAgentOverlays: () => set({ agentPreview: null, agentLoginFlow: null }),

  refreshWorkspaces: async (hostId) => {
    const workspaces = await bridge.cloudListWorkspaces(hostId);
    set((state) => ({
      workspaces,
      selectedWorkspaceId:
        state.selectedWorkspaceId && workspaces.some((w) => w.workspaceCopyId === state.selectedWorkspaceId)
          ? state.selectedWorkspaceId
          : workspaces[0]?.workspaceCopyId ?? null,
    }));
    return workspaces;
  },

  createWorkspace: async (request) => {
    const req: WorkspaceCreateRequest = {
      ...request,
      requestId: request.requestId ?? nextRequestId("ws"),
    };
    const res = await bridge.cloudCreateWorkspace(req);
    set((state) => ({
      workspaces: upsertById(state.workspaces, res.workspace, (w) => w.workspaceCopyId, true),
      selectedWorkspaceId: res.workspace.workspaceCopyId,
      receiptsById: { ...state.receiptsById, [res.receipt.requestId]: res.receipt },
    }));
    return res;
  },

  updateWorkspaceMappings: async (patch) => {
    const workspace = await bridge.cloudUpdateWorkspaceMappings(patch);
    set((state) => ({
      workspaces: upsertById(state.workspaces, workspace, (w) => w.workspaceCopyId),
    }));
    return workspace;
  },

  deleteWorkspace: async (workspaceCopyId, force = false) => {
    await bridge.cloudDeleteWorkspace(workspaceCopyId, force);
    set((state) => {
      const workspaces = state.workspaces.filter((w) => w.workspaceCopyId !== workspaceCopyId);
      return {
        workspaces,
        selectedWorkspaceId:
          state.selectedWorkspaceId === workspaceCopyId
            ? workspaces[0]?.workspaceCopyId ?? null
            : state.selectedWorkspaceId,
      };
    });
  },

  discoverRemoteRepos: async (hostId, remotePath, maxDepth = 2) => {
    const repos = await bridge.cloudDiscoverRemoteRepos(hostId, remotePath, maxDepth);
    const key = `${hostId}::${remotePath}`;
    set((state) => ({
      discoveredReposByKey: { ...state.discoveredReposByKey, [key]: repos },
    }));
    return repos;
  },

  compareSync: async (workspaceCopyId, direction) => {
    const dir = direction ?? get().syncDirection;
    const token = Symbol();
    pendingComparisons.set(workspaceCopyId, token);
    set({ syncDirection: dir, syncPreview: null });
    try {
      const comparison = await bridge.cloudSyncCompare(workspaceCopyId, dir);
      if (pendingComparisons.get(workspaceCopyId) === token) {
        set((state) => ({
          syncComparisonByCopy: { ...state.syncComparisonByCopy, [workspaceCopyId]: comparison },
        }));
      }
      return comparison;
    } finally {
      if (pendingComparisons.get(workspaceCopyId) === token) pendingComparisons.delete(workspaceCopyId);
    }
  },

  previewSync: async (request) => {
    const preview = await bridge.cloudSyncPreview(request);
    set({ syncPreview: preview });
    return preview;
  },

  applySync: async (request) => {
    const req: SyncApplyRequest = {
      ...request,
      requestId: request.requestId ?? nextRequestId("sync"),
    };
    const result = await bridge.cloudSyncApply(req);
    set((state) => {
      const restorePoints = result.restorePoint
        ? upsertById(
            state.restorePointsByCopy[req.workspaceCopyId] ?? [],
            result.restorePoint,
            (rp) => rp.restorePointId,
            true,
          )
        : state.restorePointsByCopy[req.workspaceCopyId] ?? [];
      return {
        lastSyncResult: result,
        syncPreview: null,
        receiptsById: { ...state.receiptsById, [result.receipt.requestId]: result.receipt },
        restorePointsByCopy: {
          ...state.restorePointsByCopy,
          [req.workspaceCopyId]: restorePoints,
        },
      };
    });
    return result;
  },

  resolveSyncConflict: async (request) => {
    const updatedItem = await bridge.cloudSyncResolveConflict(request);
    set((state) => {
      const existing = state.syncComparisonByCopy[request.workspaceCopyId];
      if (!existing || existing.localRevision !== request.expectedLocalRevision ||
          existing.remoteRevision !== request.expectedRemoteRevision) return state;
      return {
        syncComparisonByCopy: {
          ...state.syncComparisonByCopy,
          [request.workspaceCopyId]: {
            ...existing,
            items: existing.items.map((item) =>
              item.itemId === updatedItem.itemId ? updatedItem : item,
            ),
          },
        },
      };
    });
    return updatedItem;
  },

  loadRestorePoints: async (workspaceCopyId) => {
    const points = await bridge.cloudSyncListRestorePoints(workspaceCopyId);
    set((state) => ({
      restorePointsByCopy: { ...state.restorePointsByCopy, [workspaceCopyId]: points },
    }));
    return points;
  },

  restoreSyncPoint: async (workspaceCopyId, restorePointId) => {
    const requestId = nextRequestId("restore");
    const result = await bridge.cloudSyncRestorePoint(requestId, workspaceCopyId, restorePointId);
    set((state) => ({
      lastSyncResult: result,
      receiptsById: { ...state.receiptsById, [result.receipt.requestId]: result.receipt },
    }));
    await get().loadRestorePoints(workspaceCopyId);
    return result;
  },

  openInLocalWorktree: async (request) => {
    const req: SyncOpenWorktreeRequest = {
      ...request,
      requestId: request.requestId ?? nextRequestId("wt"),
    };
    const res = await bridge.cloudSyncOpenInLocalWorktree(req);
    set((state) => ({
      receiptsById: { ...state.receiptsById, [res.receipt.requestId]: res.receipt },
    }));
    return res;
  },

  refreshRuns: async (filter) => {
    const runs = await bridge.cloudListRuns(filter);
    set((state) => ({
      runs,
      selectedRunId:
        state.selectedRunId && runs.some((r) => r.runId === state.selectedRunId)
          ? state.selectedRunId
          : runs[0]?.runId ?? null,
    }));
    return runs;
  },

  loadRunReport: async (runId) => {
    const summary = get().runs.find((r) => r.runId === runId);
    const report = await bridge.cloudGetRunReport(runId);
    if (report && get().runs.find((r) => r.runId === runId) === summary) {
      set((state) => ({
        runReportsById: { ...state.runReportsById, [runId]: report },
        runs: upsertById(state.runs, report, (r) => r.runId, true),
      }));
    }
    return report;
  },

  retryPartialPush: async (runId, repoIds) => {
    const res = await bridge.cloudRetryPartialPush({
      requestId: nextRequestId("push-retry"),
      runId,
      repoIds,
    });
    set((state) => ({
      runReportsById: { ...state.runReportsById, [runId]: res.report },
      runs: upsertById(state.runs, res.report, (r) => r.runId, true),
      receiptsById: { ...state.receiptsById, [res.receipt.requestId]: res.receipt },
    }));
    return res;
  },

  cancelRun: async (runId) => {
    const receipt = await bridge.cloudCancelRun(nextRequestId("cancel"), runId);
    set((state) => ({
      receiptsById: { ...state.receiptsById, [receipt.requestId]: receipt },
    }));
    return receipt;
  },

  reconcileReceipt: async (hostId, requestId) => {
    const receipt = await bridge.cloudReconcileRequest(hostId, requestId);
    set((state) => ({
      receiptsById: { ...state.receiptsById, [receipt.requestId]: receipt },
    }));
    return receipt;
  },

  refreshApprovals: async (hostId) => {
    const approvals = await bridge.cloudListApprovals(hostId ? { hostId } : undefined);
    set({ approvals });
    return approvals;
  },

  respondApproval: async (request) => {
    const req: ApprovalResponseRequest = {
      ...request,
      requestId: request.requestId ?? nextRequestId("appr"),
    };
    const res = await bridge.cloudRespondApproval(req);
    set((state) => ({
      approvals: upsertById(state.approvals, res.approval, (a) => a.approvalId),
      receiptsById: { ...state.receiptsById, [res.receipt.requestId]: res.receipt },
    }));
    return res;
  },

  pollHostEvents: async (hostId) => {
    let cursor = get().lastEventSeqByHost[hostId] ?? 0;
    const events: SequencedCloudEvent[] = [];
    while (true) {
      const page = await bridge.cloudPollEvents(hostId, cursor, 200);
      for (const ev of page.events) {
        get().applyEvent(ev);
        events.push(ev);
      }
      const next = page.events.at(-1)?.seq ?? cursor;
      if (!page.hasMore || next <= cursor) return events;
      cursor = next;
    }
  },

  applyEvent: (event) => {
    const lastSeen = get().lastEventSeqByHost[event.hostId] ?? 0;
    if (event.seq <= lastSeen) return;
    set((state) => {
      const nextSeq = { ...state.lastEventSeqByHost, [event.hostId]: event.seq };
      const { payload } = event;
      switch (payload.kind) {
        case "hostStatus":
          return {
            lastEventSeqByHost: nextSeq,
            hosts: state.hosts.map((h) =>
              h.hostId === payload.status.hostId
                ? {
                    ...h,
                    connectionState: payload.status.connectionState,
                    lastError: payload.status.lastError ?? h.lastError,
                    lastConnectedAtMs: payload.status.lastConnectedAtMs ?? h.lastConnectedAtMs,
                    capabilities: payload.status.capabilities ?? h.capabilities,
                  }
                : h,
            ),
          };
        case "workspaceUpdated":
          return {
            lastEventSeqByHost: nextSeq,
            workspaces: upsertById(state.workspaces, payload.workspace, (w) => w.workspaceCopyId, true),
          };
        case "runUpdated": {
          // Summary events omit repository results and snapshots. Reload open details.
          const runReportsById = { ...state.runReportsById };
          delete runReportsById[payload.run.runId];
          return {
            lastEventSeqByHost: nextSeq,
            runs: upsertById(state.runs, payload.run, (r) => r.runId, true),
            runReportsById,
          };
        }
        case "stepUpdated": {
          const existing = state.runReportsById[payload.runId];
          if (!existing) return { lastEventSeqByHost: nextSeq };
          return {
            lastEventSeqByHost: nextSeq,
            runReportsById: {
              ...state.runReportsById,
              [payload.runId]: {
                ...existing,
                stepAttempts: upsertById(existing.stepAttempts, payload.step, (s) => s.stepId),
              },
            },
          };
        }
        case "approvalCreated":
        case "approvalUpdated":
          return {
            lastEventSeqByHost: nextSeq,
            approvals: upsertById(state.approvals, payload.approval, (a) => a.approvalId, true),
          };
        case "receiptUpdated":
          return {
            lastEventSeqByHost: nextSeq,
            receiptsById: { ...state.receiptsById, [payload.receipt.requestId]: payload.receipt },
          };
        default:
          return { lastEventSeqByHost: nextSeq };
      }
    });
  },

  resetForTest: () => {
    pendingComparisons.clear();
    pendingAgentLoads.clear();
    set({ ...INITIAL_STATE });
  },
}));

export function countPendingCloudApprovals(approvals: readonly ApprovalRequest[]): number {
  return approvals.filter((a) => a.status === "pending").length;
}

export function countActiveCloudRuns(runs: readonly RunSummary[]): number {
  return runs.filter((r) => r.status === "running" || r.status === "queued" || r.status === "waitingApproval").length;
}

export function installCloudListeners(): () => void {
  const offs: Array<() => void> = [];
  let disposed = false;

  if (bridge.onCloudHostStatus) {
    void bridge.onCloudHostStatus((status) => {
      useCloudStore.setState((state) => ({
        hosts: state.hosts.map((h) =>
          h.hostId === status.hostId
            ? {
                ...h,
                connectionState: status.connectionState,
                lastError: status.lastError ?? h.lastError,
                lastConnectedAtMs: status.lastConnectedAtMs ?? h.lastConnectedAtMs,
                capabilities: status.capabilities ?? h.capabilities,
              }
            : h,
        ),
      }));
    }).then((off) => {
      if (disposed) off();
      else offs.push(off);
    });
  }

  if (bridge.onCloudEvent) {
    void bridge.onCloudEvent((event) => {
      useCloudStore.getState().applyEvent(event);
    }).then((off) => {
      if (disposed) off();
      else offs.push(off);
    });
  }

  return () => {
    disposed = true;
    for (const off of offs) off();
  };
}
