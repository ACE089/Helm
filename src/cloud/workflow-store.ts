import { create } from "zustand";
import { bridge } from "../bridge";
import { createCloudRequestId, useCloudStore } from "./store";
import type {
  EdgeId,
  HostId,
  NodeId,
  PreflightQuickFix,
  ProjectId,
  PublishMode,
  RunSummary,
  WorkflowDraft,
  WorkflowEdgeCondition,
  WorkflowId,
  WorkflowNodeConfig,
  WorkflowNodeKind,
  WorkflowRecord,
  WorkflowTemplateId,
  WorkflowValidationResult,
  WorkspaceCopyId,
} from "./types";
import {
  addBoundedRework,
  addParallelBranches,
  analyzeDeleteNodeImpact,
  applyPreflightQuickFix,
  autoLayoutWorkflow,
  canRedoWorkflow,
  canUndoWorkflow,
  connectEdge,
  createWorkflowHistory,
  deleteNode,
  insertNodeAfter,
  insertNodeBetween,
  moveNodes,
  pushWorkflowHistory,
  redoWorkflowHistory,
  removeEdge,
  undoWorkflowHistory,
  updateNode,
  validateWorkflowDraft,
  workflowScriptDigest,
  type DeleteNodeImpact,
  type WorkflowHistoryState,
} from "./workflow-graph";

export interface CanvasViewport {
  x: number;
  y: number;
  zoom: number;
}

export interface WorkflowStoreState {
  workflows: WorkflowRecord[];
  loaded: boolean;
  loading: boolean;
  saving: boolean;
  selectedWorkflowId: WorkflowId | null;
  historyByWorkflow: Record<WorkflowId, WorkflowHistoryState>;
  dirtyWorkflowIds: Record<WorkflowId, boolean>;
  validationByWorkflow: Record<WorkflowId, WorkflowValidationResult>;
  viewportByWorkflow: Record<WorkflowId, CanvasViewport>;

  selectedNodeIds: NodeId[];
  selectedEdgeId: EdgeId | null;
  pendingDeleteImpact: { nodeId: NodeId; impact: DeleteNodeImpact } | null;
  connectionError: { message: string; quickFix?: PreflightQuickFix } | null;
  inspectorOpen: boolean;

  // Queries
  activeDraft: () => WorkflowDraft | null;
  activeValidation: () => WorkflowValidationResult | null;
  canUndo: () => boolean;
  canRedo: () => boolean;

  // CRUD & Lifecycle
  refreshWorkflows: (hostId?: HostId | null) => Promise<WorkflowRecord[]>;
  selectWorkflow: (workflowId: WorkflowId | null) => void;
  createFromTemplate: (args: {
    templateId: WorkflowTemplateId;
    hostId: HostId;
    projectId?: ProjectId | null;
    workspaceCopyId?: WorkspaceCopyId | null;
    noGitMode?: boolean;
    name?: string;
  }) => Promise<WorkflowRecord>;
  toggleScriptTrust: (nodeId: NodeId) => Promise<void>;
  saveDraft: (workflowId?: WorkflowId) => Promise<WorkflowRecord | null>;
  publishDraft: (workflowId?: WorkflowId) => Promise<WorkflowRecord | null>;
  toggleEnabled: (workflowId: WorkflowId, enabled: boolean) => Promise<WorkflowRecord>;
  deleteWorkflow: (workflowId: WorkflowId) => Promise<void>;
  runWorkflowNow: (workflowId: WorkflowId, dryRun?: boolean) => Promise<RunSummary>;

  // Selection & Canvas UI State
  selectNode: (nodeId: NodeId | null, multi?: boolean) => void;
  setSelectedNodes: (nodeIds: NodeId[]) => void;
  selectEdge: (edgeId: EdgeId | null) => void;
  setViewport: (workflowId: WorkflowId, viewport: CanvasViewport) => void;
  setInspectorOpen: (open: boolean) => void;
  clearConnectionError: () => void;

  // Graph Mutations (all undoable)
  updateDraftMeta: (patch: Partial<Pick<WorkflowDraft, "name" | "description" | "hostId" | "projectId" | "workspaceCopyId" | "publishMode" | "publishScope" | "trigger">>) => void;
  insertAfter: (afterNodeId: NodeId, kind: WorkflowNodeKind, opts?: { title?: string; config?: WorkflowNodeConfig }) => NodeId | null;
  insertBetween: (edgeId: EdgeId, kind: WorkflowNodeKind) => NodeId | null;
  addParallel: (afterNodeId: NodeId, branches: Array<{ kind: WorkflowNodeKind; title?: string; config?: WorkflowNodeConfig }>) => void;
  connectNodes: (fromId: NodeId, toId: NodeId, condition: WorkflowEdgeCondition, maxRework?: number | null) => boolean;
  addRework: (fromId: NodeId, toId: NodeId, maxRework?: number) => boolean;
  deleteEdge: (edgeId: EdgeId) => void;
  requestDeleteNode: (nodeId: NodeId) => DeleteNodeImpact | null;
  confirmDeleteNode: (nodeId?: NodeId) => void;
  cancelDeleteNode: () => void;
  updateNodeProps: (nodeId: NodeId, patch: { title?: string; config?: WorkflowNodeConfig }) => void;
  moveSelectedNodes: (positions: Record<NodeId, { x: number; y: number }>) => void;
  autoLayout: () => void;
  applyQuickFix: (fix: PreflightQuickFix) => void;
  setPublishMode: (mode: PublishMode) => void;
  undo: () => void;
  redo: () => void;
  revalidate: (workflowId?: WorkflowId) => WorkflowValidationResult | null;
  resetForTest: () => void;
}

function validateWithCloudContext(draft: WorkflowDraft): WorkflowValidationResult {
  const cloud = useCloudStore.getState();
  const host = cloud.hosts.find((h) => h.hostId === draft.hostId) ?? null;
  const agentStatuses = cloud.agentStatusesByHost[draft.hostId];
  return validateWorkflowDraft(draft, { host, agentStatuses });
}

function upsertWorkflow(list: readonly WorkflowRecord[], rec: WorkflowRecord): WorkflowRecord[] {
  const idx = list.findIndex((item) => item.workflowId === rec.workflowId);
  if (idx >= 0) return list.map((item, i) => (i === idx ? rec : item));
  return [rec, ...list];
}

const INITIAL_STATE = {
  workflows: [] as WorkflowRecord[],
  loaded: false,
  loading: false,
  saving: false,
  selectedWorkflowId: null as WorkflowId | null,
  historyByWorkflow: {} as Record<WorkflowId, WorkflowHistoryState>,
  dirtyWorkflowIds: {} as Record<WorkflowId, boolean>,
  validationByWorkflow: {} as Record<WorkflowId, WorkflowValidationResult>,
  viewportByWorkflow: {} as Record<WorkflowId, CanvasViewport>,
  selectedNodeIds: [] as NodeId[],
  selectedEdgeId: null as EdgeId | null,
  pendingDeleteImpact: null as { nodeId: NodeId; impact: DeleteNodeImpact } | null,
  connectionError: null as { message: string; quickFix?: PreflightQuickFix } | null,
  inspectorOpen: true,
};

export const useWorkflowStore = create<WorkflowStoreState>((set, get) => {
  const commitDraft = (workflowId: WorkflowId, nextDraft: WorkflowDraft) => {
    const history = get().historyByWorkflow[workflowId] ?? createWorkflowHistory(nextDraft);
    const nextHistory = pushWorkflowHistory(history, nextDraft);
    const validation = validateWithCloudContext(nextDraft);
    set((state) => ({
      historyByWorkflow: { ...state.historyByWorkflow, [workflowId]: nextHistory },
      dirtyWorkflowIds: { ...state.dirtyWorkflowIds, [workflowId]: true },
      validationByWorkflow: { ...state.validationByWorkflow, [workflowId]: validation },
      connectionError: null,
    }));
  };

  return {
    ...INITIAL_STATE,

    activeDraft: () => {
      const id = get().selectedWorkflowId;
      if (!id) return null;
      return (
        get().historyByWorkflow[id]?.present ??
        get().workflows.find((w) => w.workflowId === id)?.draft ??
        null
      );
    },

    activeValidation: () => {
      const id = get().selectedWorkflowId;
      if (!id) return null;
      return get().validationByWorkflow[id] ?? null;
    },

    canUndo: () => {
      const id = get().selectedWorkflowId;
      if (!id) return false;
      const hist = get().historyByWorkflow[id];
      return Boolean(hist && canUndoWorkflow(hist));
    },

    canRedo: () => {
      const id = get().selectedWorkflowId;
      if (!id) return false;
      const hist = get().historyByWorkflow[id];
      return Boolean(hist && canRedoWorkflow(hist));
    },

    refreshWorkflows: async (hostId) => {
      set({ loading: true });
      try {
        const workflows = await bridge.cloudListWorkflows(hostId);
        set((state) => {
          const historyByWorkflow = { ...state.historyByWorkflow };
          const validationByWorkflow = { ...state.validationByWorkflow };
          for (const rec of workflows) {
            if (!state.dirtyWorkflowIds[rec.workflowId]) {
              historyByWorkflow[rec.workflowId] = createWorkflowHistory(rec.draft);
              validationByWorkflow[rec.workflowId] = validateWithCloudContext(rec.draft);
            }
          }
          const selectedWorkflowId =
            state.selectedWorkflowId && workflows.some((w) => w.workflowId === state.selectedWorkflowId)
              ? state.selectedWorkflowId
              : workflows[0]?.workflowId ?? null;
          return {
            workflows,
            loaded: true,
            loading: false,
            selectedWorkflowId,
            historyByWorkflow,
            validationByWorkflow,
          };
        });
        return workflows;
      } catch (err) {
        set({ loading: false });
        throw err;
      }
    },

    selectWorkflow: (workflowId) => {
      const rec = workflowId ? get().workflows.find((w) => w.workflowId === workflowId) : null;
      set((state) => {
        if (!workflowId || !rec) {
          return {
            selectedWorkflowId: null,
            selectedNodeIds: [],
            selectedEdgeId: null,
            pendingDeleteImpact: null,
            connectionError: null,
          };
        }
        const hist = state.historyByWorkflow[workflowId] ?? createWorkflowHistory(rec.draft);
        const validation = validateWithCloudContext(hist.present);
        return {
          selectedWorkflowId: workflowId,
          selectedNodeIds: [],
          selectedEdgeId: null,
          pendingDeleteImpact: null,
          connectionError: null,
          historyByWorkflow: { ...state.historyByWorkflow, [workflowId]: hist },
          validationByWorkflow: { ...state.validationByWorkflow, [workflowId]: validation },
        };
      });
    },

    createFromTemplate: async (args) => {
      const rec = await bridge.cloudCreateWorkflowFromTemplate(args);
      const validation = validateWithCloudContext(rec.draft);
      set((state) => ({
        workflows: upsertWorkflow(state.workflows, rec),
        selectedWorkflowId: rec.workflowId,
        selectedNodeIds: [],
        selectedEdgeId: null,
        historyByWorkflow: {
          ...state.historyByWorkflow,
          [rec.workflowId]: createWorkflowHistory(rec.draft),
        },
        dirtyWorkflowIds: { ...state.dirtyWorkflowIds, [rec.workflowId]: false },
        validationByWorkflow: { ...state.validationByWorkflow, [rec.workflowId]: validation },
      }));
      return rec;
    },

    toggleScriptTrust: async (nodeId) => {
      const draft = get().activeDraft();
      const config = draft?.nodes.find((node) => node.id === nodeId)?.config;
      if (!draft || config?.kind !== "test" || !config.command.trim()) return;
      const scriptDigest = config.trusted ? null : await workflowScriptDigest(config.command);
      // Edits and workflow switches while Web Crypto is running invalidate this decision.
      const current = get().activeDraft();
      if (current?.workflowId !== draft.workflowId ||
          current.nodes.find((node) => node.id === nodeId)?.config !== config) return;
      get().updateNodeProps(nodeId, { config: { ...config, trusted: !config.trusted, scriptDigest } });
    },

    saveDraft: async (workflowId) => {
      const id = workflowId ?? get().selectedWorkflowId;
      if (!id) return null;
      const draft = get().historyByWorkflow[id]?.present;
      if (!draft) return null;
      set({ saving: true });
      try {
        const saved = await bridge.cloudSaveWorkflowDraft(draft);
        set((state) => {
          const history = state.historyByWorkflow[id];
          const editedSinceSave = history?.present !== draft;
          return {
            saving: false,
            workflows: upsertWorkflow(state.workflows, saved),
            ...(editedSinceSave ? {} : {
              dirtyWorkflowIds: { ...state.dirtyWorkflowIds, [id]: false },
              historyByWorkflow: { ...state.historyByWorkflow, [id]: { ...history, present: saved.draft } },
              validationByWorkflow: { ...state.validationByWorkflow, [id]: validateWithCloudContext(saved.draft) },
            }),
          };
        });
        return saved;
      } catch (err) {
        set({ saving: false });
        throw err;
      }
    },

    publishDraft: async (workflowId) => {
      const id = workflowId ?? get().selectedWorkflowId;
      if (!id) return null;
      const saved = get().dirtyWorkflowIds[id] ? await get().saveDraft(id) : get().workflows.find((w) => w.workflowId === id) ?? null;
      if (!saved || get().dirtyWorkflowIds[id]) return null;
      const validation = await bridge.cloudValidateWorkflow(saved.draft);
      if (get().dirtyWorkflowIds[id] || get().workflows.find((w) => w.workflowId === id)?.draft !== saved.draft) return null;
      set((state) => ({
        validationByWorkflow: { ...state.validationByWorkflow, [id]: validation },
      }));
      if (!validation.canPublish) {
        return null;
      }
      const published = await bridge.cloudPublishWorkflow(id, saved.draft.draftRevision);
      set((state) => ({
        workflows: upsertWorkflow(state.workflows, published),
      }));
      return published;
    },

    toggleEnabled: async (workflowId, enabled) => {
      const updated = await bridge.cloudToggleWorkflowEnabled(workflowId, enabled);
      set((state) => ({
        workflows: upsertWorkflow(state.workflows, updated),
      }));
      return updated;
    },

    deleteWorkflow: async (workflowId) => {
      await bridge.cloudDeleteWorkflow(workflowId);
      set((state) => {
        const workflows = state.workflows.filter((w) => w.workflowId !== workflowId);
        return {
          workflows,
          selectedWorkflowId:
            state.selectedWorkflowId === workflowId
              ? workflows[0]?.workflowId ?? null
              : state.selectedWorkflowId,
          selectedNodeIds: state.selectedWorkflowId === workflowId ? [] : state.selectedNodeIds,
          selectedEdgeId: state.selectedWorkflowId === workflowId ? null : state.selectedEdgeId,
        };
      });
    },

    runWorkflowNow: async (workflowId, dryRun = false) => {
      const res = await bridge.cloudRunWorkflow({
        requestId: createCloudRequestId("run"),
        workflowId,
        dryRun,
      });
      useCloudStore.setState((state) => ({
        runs: [res.run, ...state.runs.filter((r) => r.runId !== res.run.runId)],
        selectedRunId: res.run.runId,
        receiptsById: { ...state.receiptsById, [res.receipt.requestId]: res.receipt },
      }));
      return res.run;
    },

    selectNode: (nodeId, multi = false) =>
      set((state) => {
        if (!nodeId) return { selectedNodeIds: [], selectedEdgeId: null };
        if (!multi) return { selectedNodeIds: [nodeId], selectedEdgeId: null };
        const exists = state.selectedNodeIds.includes(nodeId);
        return {
          selectedNodeIds: exists
            ? state.selectedNodeIds.filter((id) => id !== nodeId)
            : [...state.selectedNodeIds, nodeId],
          selectedEdgeId: null,
        };
      }),

    setSelectedNodes: (nodeIds) => set({ selectedNodeIds: nodeIds, selectedEdgeId: null }),
    selectEdge: (edgeId) => set({ selectedEdgeId: edgeId, selectedNodeIds: [] }),
    setViewport: (workflowId, viewport) =>
      set((state) => ({
        viewportByWorkflow: { ...state.viewportByWorkflow, [workflowId]: viewport },
      })),
    setInspectorOpen: (inspectorOpen) => set({ inspectorOpen }),
    clearConnectionError: () => set({ connectionError: null }),

    updateDraftMeta: (patch) => {
      const draft = get().activeDraft();
      if (!draft) return;
      const next: WorkflowDraft = {
        ...draft,
        ...patch,
        draftRevision: draft.draftRevision + 1,
        updatedAtMs: Date.now(),
      };
      if (patch.trigger) {
        next.nodes = next.nodes.map((node) =>
          node.config.kind === "trigger" ? { ...node, config: { kind: "trigger", trigger: patch.trigger! } } : node,
        );
      }
      if (patch.publishScope && patch.publishScope.branchPrefix !== draft.publishScope.branchPrefix) {
        const prefix = patch.publishScope.branchPrefix;
        next.nodes = next.nodes.map((node) => {
          if (node.config.kind === "workspace") return { ...node, config: { ...node.config, branchPrefix: prefix } };
          if (node.config.kind === "push") return { ...node, config: { ...node.config, branchPrefix: prefix } };
          return node;
        });
      }
      if (next.hostId !== draft.hostId || next.workspaceCopyId !== draft.workspaceCopyId) {
        const workspace = useCloudStore.getState().workspaces.find(
          (ws) => ws.hostId === next.hostId && ws.workspaceCopyId === next.workspaceCopyId,
        );
        const repoIds = workspace?.repos.map((repo) => repo.repoId) ?? [];
        next.workspaceCopyId = workspace?.workspaceCopyId ?? null;
        next.projectId = workspace?.projectId ?? null;
        if (workspace) {
          next.noGitMode = !workspace.isGit;
        }
        next.publishMode = "keepChanges";
        next.publishScope = {
          ...next.publishScope, publishMode: "keepChanges", allowedRepoIds: repoIds,
          trustedRemoteUrls: {}, baseBranches: {}, authorizedSnapshotId: null,
          acknowledgedSingleUserRisk: false, testScriptDigest: null,
        };
        next.nodes = next.nodes.map((node) => {
          const config = node.config;
          switch (config.kind) {
            case "workspace":
              return { ...node, config: { ...config, repoIds, pinnedCommit: null,
                snapshotId: config.sourceMode === "uploadedSnapshot" ? workspace?.originSnapshotId : null } };
            case "push":
              return { ...node, config: { ...config, repoIds, publishMode: "keepChanges", trustedRemoteUrls: {} } };
            case "agent":
              return {
                ...node,
                config: {
                  ...config,
                  writeRepoIds: config.permissionMode === "readOnly" ? [] : repoIds,
                },
              };
            case "test":
              return { ...node, config: { ...config, trusted: false, scriptDigest: null, automationId: null } };
            default:
              return node;
          }
        });
      }
      commitDraft(draft.workflowId, next);
    },

    insertAfter: (afterNodeId, kind, opts) => {
      const draft = get().activeDraft();
      if (!draft) return null;
      const { draft: next, nodeId } = insertNodeAfter(draft, afterNodeId, kind, opts);
      commitDraft(draft.workflowId, next);
      set({ selectedNodeIds: [nodeId], selectedEdgeId: null });
      return nodeId;
    },

    insertBetween: (edgeId, kind) => {
      const draft = get().activeDraft();
      if (!draft) return null;
      const { draft: next, nodeId } = insertNodeBetween(draft, edgeId, kind);
      if (!nodeId) return null;
      commitDraft(draft.workflowId, next);
      set({ selectedNodeIds: [nodeId], selectedEdgeId: null });
      return nodeId;
    },

    addParallel: (afterNodeId, branches) => {
      const draft = get().activeDraft();
      if (!draft) return;
      const { draft: next, parallelNodeId } = addParallelBranches(draft, afterNodeId, branches);
      commitDraft(draft.workflowId, next);
      set({ selectedNodeIds: [parallelNodeId], selectedEdgeId: null });
    },

    connectNodes: (fromId, toId, condition, maxRework) => {
      const draft = get().activeDraft();
      if (!draft) return false;
      const res = connectEdge(draft, fromId, toId, condition, { maxRework });
      if (res.error) {
        set({ connectionError: { message: res.error, quickFix: res.quickFix } });
        return false;
      }
      commitDraft(draft.workflowId, res.draft);
      if (res.edgeId) set({ selectedEdgeId: res.edgeId, selectedNodeIds: [] });
      return true;
    },

    addRework: (fromId, toId, maxRework = 2) => {
      const draft = get().activeDraft();
      if (!draft) return false;
      const res = addBoundedRework(draft, fromId, toId, maxRework);
      if (res.error) {
        set({ connectionError: { message: res.error } });
        return false;
      }
      commitDraft(draft.workflowId, res.draft);
      return true;
    },

    deleteEdge: (edgeId) => {
      const draft = get().activeDraft();
      if (!draft) return;
      const next = removeEdge(draft, edgeId);
      if (next !== draft) {
        commitDraft(draft.workflowId, next);
        set({ selectedEdgeId: null });
      }
    },

    requestDeleteNode: (nodeId) => {
      const draft = get().activeDraft();
      if (!draft) return null;
      const impact = analyzeDeleteNodeImpact(draft, nodeId);
      if (!impact.canDelete) return impact;
      if (impact.breaksBranches || impact.warnings.length > 0) {
        set({ pendingDeleteImpact: { nodeId, impact } });
        return impact;
      }
      const next = deleteNode(draft, nodeId);
      commitDraft(draft.workflowId, next);
      set({ selectedNodeIds: [], selectedEdgeId: null, pendingDeleteImpact: null });
      return impact;
    },

    confirmDeleteNode: (nodeId) => {
      const draft = get().activeDraft();
      const targetId = nodeId ?? get().pendingDeleteImpact?.nodeId;
      if (!draft || !targetId) return;
      const next = deleteNode(draft, targetId);
      commitDraft(draft.workflowId, next);
      set({ selectedNodeIds: [], selectedEdgeId: null, pendingDeleteImpact: null });
    },

    cancelDeleteNode: () => set({ pendingDeleteImpact: null }),

    updateNodeProps: (nodeId, patch) => {
      const draft = get().activeDraft();
      if (!draft) return;
      const next = updateNode(draft, nodeId, patch);
      if (next !== draft) commitDraft(draft.workflowId, next);
    },

    moveSelectedNodes: (positions) => {
      const draft = get().activeDraft();
      if (!draft) return;
      const next = moveNodes(draft, positions);
      if (next !== draft) commitDraft(draft.workflowId, next);
    },

    autoLayout: () => {
      const draft = get().activeDraft();
      if (!draft) return;
      const next = autoLayoutWorkflow(draft);
      commitDraft(draft.workflowId, next);
    },

    applyQuickFix: (fix) => {
      const draft = get().activeDraft();
      if (!draft) return;
      if (fix.action === "focusNode" && fix.nodeId) {
        set({ selectedNodeIds: [fix.nodeId], selectedEdgeId: null });
        return;
      }
      if (fix.action === "openHostPolicy") {
        useCloudStore.getState().selectHost(draft.hostId);
        useCloudStore.getState().setActiveSection("hosts");
        return;
      }
      const next = applyPreflightQuickFix(draft, fix);
      if (next !== draft) {
        commitDraft(draft.workflowId, next);
      }
    },

    setPublishMode: (mode) => {
      const draft = get().activeDraft();
      if (!draft) return;
      const workspace = useCloudStore.getState().workspaces.find(
        (ws) => ws.hostId === draft.hostId && ws.workspaceCopyId === draft.workspaceCopyId,
      );
      const allowedRepoIds = draft.publishScope.allowedRepoIds;
      const trustedRemoteUrls = Object.fromEntries(
        (workspace?.repos ?? []).flatMap((repo) =>
          mode === "autoPushNewBranch" && allowedRepoIds.includes(repo.repoId) && repo.gitRemoteUrl
            ? [[repo.repoId, repo.gitRemoteUrl]] : []),
      );
      const nextNodes = draft.nodes.map((node) =>
        node.config.kind === "push"
          ? { ...node, config: { ...node.config, publishMode: mode, trustedRemoteUrls } }
          : node,
      );
      const next: WorkflowDraft = {
        ...draft,
        publishMode: mode,
        publishScope: { ...draft.publishScope, publishMode: mode, trustedRemoteUrls },
        nodes: nextNodes,
        draftRevision: draft.draftRevision + 1,
        updatedAtMs: Date.now(),
      };
      commitDraft(draft.workflowId, next);
    },

    undo: () => {
      const id = get().selectedWorkflowId;
      if (!id) return;
      const hist = get().historyByWorkflow[id];
      if (!hist || !canUndoWorkflow(hist)) return;
      const prev = undoWorkflowHistory(hist);
      const validation = validateWithCloudContext(prev.present);
      set((state) => ({
        historyByWorkflow: { ...state.historyByWorkflow, [id]: prev },
        dirtyWorkflowIds: { ...state.dirtyWorkflowIds, [id]: true },
        validationByWorkflow: { ...state.validationByWorkflow, [id]: validation },
      }));
    },

    redo: () => {
      const id = get().selectedWorkflowId;
      if (!id) return;
      const hist = get().historyByWorkflow[id];
      if (!hist || !canRedoWorkflow(hist)) return;
      const next = redoWorkflowHistory(hist);
      const validation = validateWithCloudContext(next.present);
      set((state) => ({
        historyByWorkflow: { ...state.historyByWorkflow, [id]: next },
        dirtyWorkflowIds: { ...state.dirtyWorkflowIds, [id]: true },
        validationByWorkflow: { ...state.validationByWorkflow, [id]: validation },
      }));
    },

    revalidate: (workflowId) => {
      const id = workflowId ?? get().selectedWorkflowId;
      if (!id) return null;
      const draft =
        get().historyByWorkflow[id]?.present ??
        get().workflows.find((w) => w.workflowId === id)?.draft;
      if (!draft) return null;
      const validation = validateWithCloudContext(draft);
      set((state) => ({
        validationByWorkflow: { ...state.validationByWorkflow, [id]: validation },
      }));
      return validation;
    },

    resetForTest: () => set({ ...INITIAL_STATE }),
  };
});
