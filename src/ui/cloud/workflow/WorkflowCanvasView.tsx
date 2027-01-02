import "./workflow-canvas.css";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import type { StoreApi } from "zustand";
import { useApp } from "../../../app-store";
import { useCloudStore } from "../../../cloud/store";
import type {
  EdgeId,
  HostId,
  NodeId,
  RunId,
  WorkflowEdgeCondition,
  WorkflowId,
  WorkflowNode,
  WorkflowNodeKind,
  WorkspaceCopyId,
} from "../../../cloud/types";
import {
  availableNodeKinds,
  CANVAS_ORIGIN_X,
  isReworkEdge,
  NODE_HEIGHT,
  NODE_WIDTH,
  validateWorkflowDraft,
  WORKFLOW_NODE_META,
} from "../../../cloud/workflow-graph";
import { useWorkflowStore, type CanvasViewport } from "../../../cloud/workflow-store";
import { msg, useUiLanguage } from "../../../locale";
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconCheck,
  IconCheckCircle,
  IconGrid,
  IconMaximize,
  IconMinus,
  IconPanelRight,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconRotateCcw,
  IconSparkles,
  IconUndo,
  IconX,
} from "../../Icons";
import { isImeComposing } from "../../ime";
import { MenuPresence } from "../../MenuPresence";
import { HoverHighlight } from "../../SelectionMotion";
import { SettingSelect } from "../../SettingSelect";
import { CloudModalPortal } from "../CloudModal";
import {
  buildEdgeGeometry,
  buildPreviewWirePath,
  clampZoom,
  collectMarqueeNodes,
  computeConnectedSubgraph,
  computeFitViewport,
  computeFocusNodeViewport,
  getNodeOutputPort,
  normalizeRect,
  resolveKeyboardNextNode,
  screenToWorld,
  zoomViewportAtPoint,
  ZOOM_STEP,
  type Point,
  type Rect,
} from "./canvas-geometry";
import { WorkflowInspector } from "./WorkflowInspector";
import { WorkflowNodeCard, WorkflowNodeIcon } from "./WorkflowNodeCard";
import { WorkflowTemplateDialog } from "./WorkflowTemplateDialog";

export interface WorkflowCanvasViewProps {
  visible?: boolean;
  initialHostId?: HostId;
  initialWorkspaceCopyId?: WorkspaceCopyId;
  initialWorkflowId?: WorkflowId;
  initialOpenTemplate?: boolean;
  onConsumeWorkflowContext?: () => void;
  onOpenHostSettings?: (hostId: HostId) => void;
  onOpenRunReport?: (runId: RunId) => void;
  onOpenWorkspace?: (workspaceCopyId: WorkspaceCopyId) => void;
}

type DragSession =
  | {
      kind: "pan";
      pointerId: number;
      startClient: Point;
      originViewport: CanvasViewport;
    }
  | {
      kind: "nodes";
      pointerId: number;
      anchorNodeId: NodeId;
      startClient: Point;
      initialPositions: Record<NodeId, Point>;
      moved: boolean;
    }
  | {
      kind: "marquee";
      pointerId: number;
      startLocal: Point;
      currentLocal: Point;
    }
  | {
      kind: "wire";
      pointerId: number;
      fromNodeId: NodeId;
      startWorld: Point;
      cursorWorld: Point;
      hoverTargetId: NodeId | null;
    };

const DEFAULT_VIEWPORT: CanvasViewport = { x: 40, y: 24, zoom: 1 };

function useLiveStore<S, T>(store: StoreApi<S>, selector: (state: S) => T): T {
  const snap = () => selector(store.getState());
  return useSyncExternalStore(store.subscribe, snap, snap);
}

export function WorkflowCanvasView({
  visible = true,
  initialHostId,
  initialWorkspaceCopyId,
  initialWorkflowId,
  initialOpenTemplate = false,
  onConsumeWorkflowContext,
  onOpenHostSettings,
  onOpenRunReport,
  onOpenWorkspace,
}: WorkflowCanvasViewProps) {
  useUiLanguage();

  const hosts = useLiveStore(useCloudStore, (s) => s.hosts);
  const workspaces = useLiveStore(useCloudStore, (s) => s.workspaces);
  const cloudLoaded = useLiveStore(useCloudStore, (s) => s.loaded);
  const agentStatusesByHost = useLiveStore(useCloudStore, (s) => s.agentStatusesByHost);

  const workflows = useLiveStore(useWorkflowStore, (s) => s.workflows);
  const workflowsLoaded = useLiveStore(useWorkflowStore, (s) => s.loaded);
  const selectedWorkflowId = useLiveStore(useWorkflowStore, (s) => s.selectedWorkflowId);
  const historyByWorkflow = useLiveStore(useWorkflowStore, (s) => s.historyByWorkflow);
  const dirtyWorkflowIds = useLiveStore(useWorkflowStore, (s) => s.dirtyWorkflowIds);
  const validationByWorkflow = useLiveStore(useWorkflowStore, (s) => s.validationByWorkflow);
  const viewportByWorkflow = useLiveStore(useWorkflowStore, (s) => s.viewportByWorkflow);
  const selectedNodeIds = useLiveStore(useWorkflowStore, (s) => s.selectedNodeIds);
  const selectedEdgeId = useLiveStore(useWorkflowStore, (s) => s.selectedEdgeId);
  const pendingDeleteImpact = useLiveStore(useWorkflowStore, (s) => s.pendingDeleteImpact);
  const connectionError = useLiveStore(useWorkflowStore, (s) => s.connectionError);
  const dockedInspectorOpen = useLiveStore(useWorkflowStore, (s) => s.inspectorOpen);
  const saving = useLiveStore(useWorkflowStore, (s) => s.saving);

  const [templateDialogOpen, setTemplateDialogOpen] = useState(false);
  const [toolbarAddOpen, setToolbarAddOpen] = useState(false);
  const [openCardMenuNodeId, setOpenCardMenuNodeId] = useState<NodeId | null>(null);
  const [spacePressed, setSpacePressed] = useState(false);
  const [dragSession, setDragSession] = useState<DragSession | null>(null);
  const [liveNodeOffsets, setLiveNodeOffsets] = useState<Record<NodeId, Point> | null>(null);
  const [runningAction, setRunningAction] = useState<"dryRun" | "run" | "publish" | null>(null);

  // The compact overlay must not cover the canvas on entry or change the docked preference.
  const shellRef = useRef<HTMLDivElement>(null);
  const [shellWidth, setShellWidth] = useState(0);
  const compact = shellWidth > 0 && shellWidth <= 820;
  const [overlayOpen, setOverlayOpen] = useState(false);
  const inspectorOpen = compact ? overlayOpen : dockedInspectorOpen;
  const setInspectorOpen = compact ? setOverlayOpen : useWorkflowStore.getState().setInspectorOpen;

  useLayoutEffect(() => {
    const shell = shellRef.current;
    if (!visible || !shell) return;
    const measure = () => {
      setShellWidth(shell.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(shell);
    return () => observer.disconnect();
  }, [visible]);

  useEffect(() => {
    if (!compact) setOverlayOpen(false);
  }, [compact]);

  const stageRef = useRef<HTMLDivElement>(null);
  const toolbarAddRef = useRef<HTMLDivElement>(null);
  const nodeRefs = useRef<Map<NodeId, HTMLDivElement>>(new Map());

  const activeRecord = useMemo(
    () => workflows.find((w) => w.workflowId === selectedWorkflowId) ?? null,
    [workflows, selectedWorkflowId],
  );
  const draft = selectedWorkflowId
    ? historyByWorkflow[selectedWorkflowId]?.present ?? activeRecord?.draft ?? null
    : null;
  const storedValidation = selectedWorkflowId ? validationByWorkflow[selectedWorkflowId] ?? null : null;
  // Always derive fresh validation against current hosts & agentStatuses so host label and
  // single-user auto-push opt-in policy updates reflect immediately with zero staleness.
  const validation = useMemo(() => {
    if (!draft) return storedValidation;
    const host = hosts.find((h) => h.hostId === draft.hostId) ?? null;
    const agentStatuses = agentStatusesByHost[draft.hostId];
    return validateWorkflowDraft(draft, { host, agentStatuses });
  }, [draft, hosts, agentStatusesByHost, storedValidation]);
  // Center the default node column on small canvases until the user pans or zooms.
  const viewport = useMemo(() => {
    const saved = selectedWorkflowId && viewportByWorkflow[selectedWorkflowId];
    if (saved) return saved;
    if (!compact) return DEFAULT_VIEWPORT;
    const x = Math.round((shellWidth - NODE_WIDTH) / 2) - CANVAS_ORIGIN_X;
    return { ...DEFAULT_VIEWPORT, x: Math.min(x, DEFAULT_VIEWPORT.x) };
  }, [selectedWorkflowId, viewportByWorkflow, compact, shellWidth]);
  const isDirty = Boolean(selectedWorkflowId && dirtyWorkflowIds[selectedWorkflowId]);

  const canUndo = useLiveStore(useWorkflowStore, (s) => s.canUndo());
  const canRedo = useLiveStore(useWorkflowStore, (s) => s.canRedo());

  // Bootstrap stores when shown
  useEffect(() => {
    if (!visible) return;
    if (!cloudLoaded) {
      void useCloudStore.getState().refreshAll();
    }
    if (!workflowsLoaded) {
      void useWorkflowStore.getState().refreshWorkflows();
    }
  }, [visible, cloudLoaded, workflowsLoaded]);

  // Load agent statuses for the active draft's host so ScheduleRuntimePicker shows real models
  useEffect(() => {
    if (!visible || !draft?.hostId) return;
    if (!agentStatusesByHost[draft.hostId]) {
      void useCloudStore.getState().loadAgentStatuses(draft.hostId);
    }
  }, [visible, draft?.hostId, agentStatusesByHost]);

  // Re-sync stored workflow validation whenever host capabilities/policy or agent statuses update.
  useEffect(() => {
    if (!visible || !selectedWorkflowId) return;
    useWorkflowStore.getState().revalidate(selectedWorkflowId);
  }, [visible, selectedWorkflowId, hosts, agentStatusesByHost]);

  // Honor deep-link context from workspaces/menus once workflows have loaded
  useEffect(() => {
    if (!visible || !workflowsLoaded) return;
    if (initialWorkflowId) {
      if (workflows.some((w) => w.workflowId === initialWorkflowId)) {
        useWorkflowStore.getState().selectWorkflow(initialWorkflowId);
      }
      onConsumeWorkflowContext?.();
      return;
    }
    if (initialOpenTemplate) {
      setTemplateDialogOpen(true);
      onConsumeWorkflowContext?.();
      return;
    }
    if (initialWorkspaceCopyId) {
      const matching = workflows.find(
        (w) =>
          w.draft.workspaceCopyId === initialWorkspaceCopyId &&
          (!initialHostId || w.draft.hostId === initialHostId),
      );
      if (matching) {
        useWorkflowStore.getState().selectWorkflow(matching.workflowId);
      } else {
        setTemplateDialogOpen(true);
      }
      onConsumeWorkflowContext?.();
    }
  }, [
    visible,
    workflowsLoaded,
    initialWorkflowId,
    initialWorkspaceCopyId,
    initialHostId,
    initialOpenTemplate,
    workflows,
    onConsumeWorkflowContext,
  ]);

  // Tear down transient overlays & active drags when hidden inside <Activity mode="hidden">
  useEffect(() => {
    if (!visible) {
      setTemplateDialogOpen(false);
      setOverlayOpen(false);
      setToolbarAddOpen(false);
      setOpenCardMenuNodeId(null);
      setDragSession(null);
      setLiveNodeOffsets(null);
      setSpacePressed(false);
      useWorkflowStore.getState().cancelDeleteNode();
    }
  }, [visible]);

  useEffect(() => {
    if (!pendingDeleteImpact) return;
    const onKey = (e: KeyboardEvent) => {
      if (isImeComposing(e) || e.defaultPrevented) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        useWorkflowStore.getState().cancelDeleteNode();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [pendingDeleteImpact]);

  // Dismiss toolbar "+ step" menu on outside click / Escape
  useEffect(() => {
    if (!toolbarAddOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!toolbarAddRef.current?.contains(e.target as Node)) setToolbarAddOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isImeComposing(e)) {
        e.stopPropagation();
        setToolbarAddOpen(false);
        toolbarAddRef.current?.querySelector("button")?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [toolbarAddOpen]);

  // Space-to-pan tracking when visible
  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Space" && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) {
        setSpacePressed(true);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") setSpacePressed(false);
    };
    const onBlur = () => setSpacePressed(false);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [visible]);

  // Clear uncaptured node drag-pending state if pointerup/cancel occurs outside the stage.
  useEffect(() => {
    if (dragSession?.kind !== "nodes" || dragSession.moved) return;
    const clearPending = (e: PointerEvent) => {
      if (e.pointerId === dragSession.pointerId) {
        setDragSession(null);
      }
    };
    window.addEventListener("pointerup", clearPending);
    window.addEventListener("pointercancel", clearPending);
    return () => {
      window.removeEventListener("pointerup", clearPending);
      window.removeEventListener("pointercancel", clearPending);
    };
  }, [dragSession]);

  const effectiveNodes = useMemo(() => {
    if (!draft) return [];
    if (!liveNodeOffsets) return draft.nodes;
    return draft.nodes.map((node) => {
      const pos = liveNodeOffsets[node.id];
      return pos ? { ...node, position: pos } : node;
    });
  }, [draft, liveNodeOffsets]);

  const nodesById = useMemo(
    () => new Map<NodeId, WorkflowNode>(effectiveNodes.map((n) => [n.id, n])),
    [effectiveNodes],
  );

  const selectedNode = useMemo(
    () =>
      selectedNodeIds.length === 1 ? nodesById.get(selectedNodeIds[0]) ?? null : null,
    [selectedNodeIds, nodesById],
  );

  const selectedEdge = useMemo(
    () => (draft && selectedEdgeId ? draft.edges.find((e) => e.id === selectedEdgeId) ?? null : null),
    [draft, selectedEdgeId],
  );

  const connectedSubgraph = useMemo(() => {
    if (!draft) return { activeNodeIds: new Set<NodeId>(), activeEdgeIds: new Set<EdgeId>() };
    return computeConnectedSubgraph(draft, selectedNodeIds, selectedEdgeId);
  }, [draft, selectedNodeIds, selectedEdgeId]);

  const hasSelection = selectedNodeIds.length > 0 || selectedEdgeId !== null;

  const setViewport = useCallback(
    (next: CanvasViewport) => {
      if (!selectedWorkflowId) return;
      useWorkflowStore.getState().setViewport(selectedWorkflowId, next);
    },
    [selectedWorkflowId],
  );

  const handleFitToView = useCallback(() => {
    if (!draft || !stageRef.current) return;
    const rect = stageRef.current.getBoundingClientRect();
    setViewport(computeFitViewport(draft.nodes, rect.width, rect.height));
  }, [draft, setViewport]);

  const handleFocusNode = useCallback(
    (nodeId: NodeId) => {
      if (!draft) return;
      useWorkflowStore.getState().selectNode(nodeId, false);
      setInspectorOpen(true);
      const node = draft.nodes.find((n) => n.id === nodeId);
      if (node && stageRef.current) {
        const rect = stageRef.current.getBoundingClientRect();
        setViewport(computeFocusNodeViewport(node, viewport, rect.width, rect.height));
      }
      requestAnimationFrame(() => nodeRefs.current.get(nodeId)?.focus({ preventScroll: true }));
    },
    [draft, viewport, setViewport, setInspectorOpen],
  );

  const handleZoomBy = useCallback(
    (delta: number) => {
      const rect = stageRef.current?.getBoundingClientRect();
      const center: Point = rect
        ? { x: rect.width / 2, y: rect.height / 2 }
        : { x: 320, y: 240 };
      setViewport(zoomViewportAtPoint(viewport, clampZoom(viewport.zoom + delta), center));
    },
    [viewport, setViewport],
  );

  // Pointer handlers for canvas background (pan or marquee box-select)
  const handleStagePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!draft || !stageRef.current) return;
    setOpenCardMenuNodeId(null);
    setToolbarAddOpen(false);
    const rect = stageRef.current.getBoundingClientRect();
    const localPoint: Point = { x: event.clientX - rect.left, y: event.clientY - rect.top };

    const wantsPan = event.button === 1 || (event.button === 0 && spacePressed);
    if (wantsPan) {
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      setDragSession({
        kind: "pan",
        pointerId: event.pointerId,
        startClient: { x: event.clientX, y: event.clientY },
        originViewport: viewport,
      });
      return;
    }

    if (event.button === 0) {
      // Blank click selects workflow settings unless dragged into a marquee box
      useWorkflowStore.getState().selectNode(null);
      useWorkflowStore.getState().selectEdge(null);
      event.currentTarget.setPointerCapture(event.pointerId);
      setDragSession({
        kind: "marquee",
        pointerId: event.pointerId,
        startLocal: localPoint,
        currentLocal: localPoint,
      });
    }
  };

  const handleNodePointerDown = (node: WorkflowNode, event: ReactPointerEvent<HTMLDivElement>) => {
    if (!draft || event.button !== 0 || spacePressed) return;
    if ((event.target as HTMLElement).closest("button, [role='menu']")) return;
    event.stopPropagation();
    const alreadySelected = selectedNodeIds.includes(node.id);
    const movingIds = alreadySelected && selectedNodeIds.length > 1 ? selectedNodeIds : [node.id];
    const initialPositions: Record<NodeId, Point> = {};
    for (const id of movingIds) {
      const found = draft.nodes.find((n) => n.id === id);
      if (found) initialPositions[id] = { ...found.position };
    }
    // Do NOT capture pointer on stageRef before drag threshold — capturing on an ancestor
    // during pointerdown retargets the browser click event away from the card.
    setDragSession({
      kind: "nodes",
      pointerId: event.pointerId,
      anchorNodeId: node.id,
      startClient: { x: event.clientX, y: event.clientY },
      initialPositions,
      moved: false,
    });
  };

  const handleStartWire = (fromNode: WorkflowNode, event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!draft || !stageRef.current || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const startWorld = getNodeOutputPort(fromNode);
    stageRef.current.setPointerCapture(event.pointerId);
    setDragSession({
      kind: "wire",
      pointerId: event.pointerId,
      fromNodeId: fromNode.id,
      startWorld,
      cursorWorld: startWorld,
      hoverTargetId: null,
    });
  };

  const handleStagePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragSession || dragSession.pointerId !== event.pointerId || !stageRef.current || !draft) return;
    const rect = stageRef.current.getBoundingClientRect();

    if (dragSession.kind === "pan") {
      const dx = event.clientX - dragSession.startClient.x;
      const dy = event.clientY - dragSession.startClient.y;
      setViewport({
        zoom: dragSession.originViewport.zoom,
        x: Math.round(dragSession.originViewport.x + dx),
        y: Math.round(dragSession.originViewport.y + dy),
      });
      return;
    }

    if (dragSession.kind === "nodes") {
      const dx = event.clientX - dragSession.startClient.x;
      const dy = event.clientY - dragSession.startClient.y;
      if (!dragSession.moved && Math.hypot(dx, dy) < 4) return;
      if (!dragSession.moved) {
        try {
          stageRef.current.setPointerCapture(event.pointerId);
        } catch {
          // Ignore if pointer already released.
        }
        if (!selectedNodeIds.includes(dragSession.anchorNodeId)) {
          useWorkflowStore.getState().selectNode(dragSession.anchorNodeId, false);
        }
      }
      const worldDx = dx / viewport.zoom;
      const worldDy = dy / viewport.zoom;
      const nextPositions: Record<NodeId, Point> = {};
      for (const [id, pos] of Object.entries(dragSession.initialPositions)) {
        nextPositions[id] = {
          x: Math.round(pos.x + worldDx),
          y: Math.round(pos.y + worldDy),
        };
      }
      if (!dragSession.moved) {
        setDragSession({ ...dragSession, moved: true });
      }
      setLiveNodeOffsets(nextPositions);
      return;
    }

    if (dragSession.kind === "marquee") {
      setDragSession({
        ...dragSession,
        currentLocal: { x: event.clientX - rect.left, y: event.clientY - rect.top },
      });
      return;
    }

    if (dragSession.kind === "wire") {
      const localPt: Point = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      const worldPt = screenToWorld(localPt, viewport);
      const hitNode = draft.nodes.find(
        (n) =>
          n.id !== dragSession.fromNodeId &&
          n.kind !== "trigger" &&
          worldPt.x >= n.position.x - 16 &&
          worldPt.x <= n.position.x + NODE_WIDTH + 16 &&
          worldPt.y >= n.position.y - 16 &&
          worldPt.y <= n.position.y + NODE_HEIGHT + 16,
      );
      setDragSession({
        ...dragSession,
        cursorWorld: worldPt,
        hoverTargetId: hitNode?.id ?? null,
      });
    }
  };

  const finishDragSession = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragSession || dragSession.pointerId !== event.pointerId) return;
    try {
      stageRef.current?.releasePointerCapture(event.pointerId);
    } catch {
      // Capture may already be released.
    }

    if (dragSession.kind === "nodes") {
      if (dragSession.moved && liveNodeOffsets) {
        useWorkflowStore.getState().moveSelectedNodes(liveNodeOffsets);
      }
    } else if (dragSession.kind === "marquee" && draft) {
      const box = normalizeRect(dragSession.startLocal, dragSession.currentLocal);
      if (box.width > 6 || box.height > 6) {
        const topLeft = screenToWorld({ x: box.x, y: box.y }, viewport);
        const bottomRight = screenToWorld({ x: box.x + box.width, y: box.y + box.height }, viewport);
        const hits = collectMarqueeNodes(draft.nodes, {
          x: topLeft.x,
          y: topLeft.y,
          width: bottomRight.x - topLeft.x,
          height: bottomRight.y - topLeft.y,
        });
        useWorkflowStore.getState().setSelectedNodes(hits);
      }
    } else if (dragSession.kind === "wire" && dragSession.hoverTargetId && draft) {
      const fromNode = draft.nodes.find((n) => n.id === dragSession.fromNodeId);
      const toNode = draft.nodes.find((n) => n.id === dragSession.hoverTargetId);
      if (fromNode && toNode) {
        const isBack = toNode.position.y < fromNode.position.y;
        const cond: WorkflowEdgeCondition =
          isBack && (fromNode.kind === "test" || fromNode.kind === "review")
            ? "onRework"
            : fromNode.kind === "trigger" || fromNode.kind === "workspace" || fromNode.kind === "parallel"
              ? "always"
              : fromNode.kind === "review"
                ? "onApproved"
                : fromNode.kind === "changeCheck"
                  ? "onChanges"
                  : "onSuccess";
        useWorkflowStore
          .getState()
          .connectNodes(fromNode.id, toNode.id, cond, cond === "onRework" ? 2 : null);
      }
    }

    setDragSession(null);
    setLiveNodeOffsets(null);
  };

  const handleStageWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    if (!stageRef.current || !draft) return;
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      const rect = stageRef.current.getBoundingClientRect();
      const localPt = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      const factor = event.deltaY < 0 ? 1.08 : 0.92;
      setViewport(zoomViewportAtPoint(viewport, viewport.zoom * factor, localPt));
    } else {
      setViewport({
        zoom: viewport.zoom,
        x: Math.round(viewport.x - event.deltaX),
        y: Math.round(viewport.y - event.deltaY),
      });
    }
  };

  // Keyboard shortcuts on workflow workspace (full keyboard-only flow, §4.2)
  const handleShellKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(event)) return;
    const inField =
      event.target instanceof HTMLInputElement ||
      event.target instanceof HTMLTextAreaElement ||
      event.target instanceof HTMLSelectElement;
    const mod = event.metaKey || event.ctrlKey;

    if (mod && event.key.toLowerCase() === "z" && !inField) {
      event.preventDefault();
      if (event.shiftKey) useWorkflowStore.getState().redo();
      else useWorkflowStore.getState().undo();
      return;
    }
    if (inField) return;
    if (event.key === "0" && mod) {
      event.preventDefault();
      handleFitToView();
      return;
    }
    if (event.key === "Escape") {
      if (event.defaultPrevented || pendingDeleteImpact) return;
      if (dragSession) {
        setDragSession(null);
        setLiveNodeOffsets(null);
        return;
      }
      useWorkflowStore.getState().selectNode(null);
      useWorkflowStore.getState().selectEdge(null);
    }
  };

  const handleNodeNavigateKey = (
    node: WorkflowNode,
    key: "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight",
    shift: boolean,
  ) => {
    if (!draft) return;
    if (shift) {
      const step = 24;
      const dx = key === "ArrowLeft" ? -step : key === "ArrowRight" ? step : 0;
      const dy = key === "ArrowUp" ? -step : key === "ArrowDown" ? step : 0;
      useWorkflowStore.getState().moveSelectedNodes({
        [node.id]: { x: node.position.x + dx, y: node.position.y + dy },
      });
      return;
    }
    const nextId = resolveKeyboardNextNode(draft.nodes, node.id, key);
    if (nextId) {
      useWorkflowStore.getState().selectNode(nextId, false);
      nodeRefs.current.get(nextId)?.focus({ preventScroll: true });
    }
  };

  const handleSaveDraft = async () => {
    try {
      await useWorkflowStore.getState().saveDraft();
      useApp.getState().showToast(msg("草稿已保存"), "info");
    } catch (err) {
      useApp.getState().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handlePublish = async () => {
    if (!draft) return;
    setRunningAction("publish");
    try {
      const res = await useWorkflowStore.getState().publishDraft(draft.workflowId);
      if (!res) {
        const firstErr = useWorkflowStore
          .getState()
          .activeValidation()
          ?.diagnostics.find((d) => d.severity === "error");
        if (firstErr?.nodeId) handleFocusNode(firstErr.nodeId);
        useApp.getState().showToast(firstErr?.message ?? msg("预检未通过，请先修正标红步骤"), "warn");
      } else {
        useApp.getState().showToast(
          msg("已启用新版本 v{version}（不影响运行中的任务）", {
            version: res.published?.versionNumber ?? 1,
          }),
          "info",
        );
      }
    } catch (err) {
      useApp.getState().showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setRunningAction(null);
    }
  };

  const handleRun = async (dryRun: boolean) => {
    if (!draft) return;
    if (!dryRun && !activeRecord?.published) {
      useApp.getState().showToast(msg("请先启用新版本后再立即运行"), "warn");
      return;
    }
    setRunningAction(dryRun ? "dryRun" : "run");
    try {
      if (dryRun && isDirty) await useWorkflowStore.getState().saveDraft(draft.workflowId);
      const run = await useWorkflowStore.getState().runWorkflowNow(draft.workflowId, dryRun);
      useApp.getState().showToast(
        dryRun ? run.summary || msg("预检试跑完成，未启动真实 CLI") : msg("已在目标主机启动运行"),
        run.status === "failed" ? "error" : "info",
      );
      if ((!dryRun || run.status === "failed") && onOpenRunReport) {
        onOpenRunReport(run.runId);
      }
    } catch (err) {
      useApp.getState().showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setRunningAction(null);
    }
  };

  const marqueeRect: Rect | null =
    dragSession?.kind === "marquee"
      ? normalizeRect(dragSession.startLocal, dragSession.currentLocal)
      : null;

  const insertChoices = draft ? availableNodeKinds(draft.noGitMode) : [];
  const errorDiagnostics = (validation?.diagnostics ?? []).filter((d) => d.severity === "error");
  const activeReworkSlotMap = useMemo(() => {
    const map = new Map<string, number>();
    if (!draft) return map;
    let slot = 0;
    for (const e of draft.edges) {
      const f = nodesById.get(e.from);
      const t = nodesById.get(e.to);
      if (f && t && (isReworkEdge(e) || t.position.y <= f.position.y)) {
        map.set(e.id, slot++);
      }
    }
    return map;
  }, [draft, nodesById]);

  const defaultInsertAnchorId =
    selectedNodeIds[0] ??
    draft?.nodes.find((n) => n.kind === "agent")?.id ??
    draft?.nodes.find((n) => n.kind === "trigger")?.id ??
    null;

  return (
    <div ref={shellRef} className="wf-shell" data-compact={compact || undefined} onKeyDown={handleShellKeyDown}>
      {/* Top Workflow Bar */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {workflows.length > 0 && (
            <SettingSelect
              ariaLabel={msg("选择工作流")}
              value={selectedWorkflowId ?? ""}
              align="start"
              options={workflows.map((w) => ({
                value: w.workflowId,
                label: w.draft.name,
                hint: w.published
                  ? w.published.enabled
                    ? msg("v{v} · 已启用", { v: w.published.versionNumber })
                    : msg("v{v} · 已暂停", { v: w.published.versionNumber })
                  : msg("仅草稿"),
              }))}
              onChange={(id) => useWorkflowStore.getState().selectWorkflow(id)}
            />
          )}

          <button
            type="button"
            onClick={() => setTemplateDialogOpen(true)}
            title={msg("新建工作流")}
            aria-label={msg("新建工作流")}
            className="wf-new inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-canvas px-2.5 text-[12.5px] font-medium text-ink transition-colors hover:border-line-strong hover:bg-hover"
          >
            <IconPlus size={13.5} />
            <span>{msg("新建工作流")}</span>
          </button>

          {activeRecord?.published ? (
            <div className="flex items-center gap-1.5 px-1 text-[11.5px]">
              <span className={activeRecord.published.enabled ? "font-medium text-ok" : "text-muted"}>
                {activeRecord.published.enabled
                  ? msg("v{v} · 已启用", { v: activeRecord.published.versionNumber })
                  : msg("v{v} · 已暂停", { v: activeRecord.published.versionNumber })}
              </span>
              <button
                type="button"
                role="switch"
                aria-label={msg("启用或暂停定时计划")}
                aria-checked={activeRecord.published.enabled}
                onClick={() =>
                  void useWorkflowStore
                    .getState()
                    .toggleEnabled(activeRecord.workflowId, !activeRecord.published!.enabled)
                }
                className="setting-switch scale-90"
              >
                <span aria-hidden="true" />
              </button>
            </div>
          ) : draft ? (
            <span className="rounded-full bg-hover px-2 py-0.5 text-[11.5px] text-muted">
              {msg("草稿未启用")}
            </span>
          ) : null}

          {draft?.noGitMode && (
            <span className="rounded-full bg-warn-soft px-2 py-0.5 text-[11px] font-medium text-warn">
              {msg("普通文件夹 · 无 Git")}
            </span>
          )}
        </div>

        {/* Canvas tools & run/publish controls */}
        {draft && (
          <div className="wf-actions flex flex-wrap items-center gap-1">
            {/* Toolbar +Step menu (keyboard & no-drag friendly) */}
            <div ref={toolbarAddRef} className="relative">
              <button
                type="button"
                aria-haspopup="menu"
                aria-expanded={toolbarAddOpen}
                onClick={() => setToolbarAddOpen((v) => !v)}
                className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[12px] font-medium text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                <IconPlus size={13} />
                <span>{msg("添加步骤")}</span>
              </button>
              <MenuPresence>
                {toolbarAddOpen && (
                  <div
                    role="menu"
                    aria-label={msg("添加工作流步骤")}
                    data-placement="bottom"
                    className="popover-panel absolute left-0 top-full z-40 mt-1.5 flex w-[210px] flex-col gap-0.5 p-1.5 text-[12.5px] text-ink isolate"
                  >
                    <HoverHighlight />
                    {insertChoices.map((kind) => (
                      <button
                        key={kind}
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setToolbarAddOpen(false);
                          if (!defaultInsertAnchorId) return;
                          if (kind === "parallel") {
                            useWorkflowStore.getState().addParallel(defaultInsertAnchorId, [
                              { kind: "test", title: msg("并行检查 A") },
                              { kind: "test", title: msg("并行检查 B") },
                            ]);
                          } else {
                            useWorkflowStore.getState().insertAfter(defaultInsertAnchorId, kind);
                          }
                        }}
                        className="menu-option flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left"
                      >
                        <WorkflowNodeIcon kind={kind} size={13.5} />
                        <span>{WORKFLOW_NODE_META[kind].label()}</span>
                      </button>
                    ))}
                  </div>
                )}
              </MenuPresence>
            </div>

            <span className="mx-1 h-4 w-px bg-line" aria-hidden="true" />

            {isDirty && (
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSaveDraft()}
                className="h-7 rounded-lg px-2.5 text-[12px] font-medium text-ink transition-colors hover:bg-hover disabled:opacity-45"
              >
                {saving ? msg("保存中…") : msg("保存草稿")}
              </button>
            )}

            <button
              type="button"
              disabled={runningAction !== null}
              onClick={() => void handleRun(true)}
              className="h-7 rounded-lg px-2.5 text-[12px] font-medium text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-45"
            >
              {msg("立即试跑（预检）")}
            </button>

            <button
              type="button"
              disabled={runningAction !== null || !activeRecord?.published || errorDiagnostics.length > 0}
              title={!activeRecord?.published ? msg("请先启用新版本后再立即运行") : undefined}
              onClick={() => void handleRun(false)}
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-line px-2.5 text-[12px] font-medium text-ink hover:bg-hover disabled:opacity-45"
            >
              <IconPlay size={12} />
              <span>{msg("立即运行")}</span>
            </button>

            <button
              type="button"
              disabled={runningAction !== null}
              onClick={() => void handlePublish()}
              className="inline-flex h-7 items-center gap-1 rounded-lg bg-accent px-3 text-[12px] font-medium text-accent-ink transition-opacity hover:opacity-90 disabled:opacity-45"
            >
              <IconCheck size={12.5} />
              <span>{msg("启用新版本")}</span>
            </button>

            <button
              type="button"
              aria-pressed={inspectorOpen}
              aria-label={inspectorOpen ? msg("收起属性面板") : msg("展开属性面板")}
              title={inspectorOpen ? msg("收起属性面板") : msg("展开属性面板")}
              onClick={() => setInspectorOpen(!inspectorOpen)}
              className="wf-icon-btn"
            >
              <IconPanelRight size={14.5} />
            </button>
          </div>
        )}
      </header>

      {/* Clickable Plain-Language Pre-Run Summary Bar (§4.1 #4) */}
      {draft && validation && (
        <div className="wf-summary-bar" role="region" aria-label={msg("运行前可读摘要")}>
          <IconSparkles size={13.5} className="mr-1.5 shrink-0 text-blue" />
          <div className="wf-summary-text min-w-0 flex-1">
            {validation.summarySegments.map((seg) =>
              seg.nodeId ? (
                <button
                  key={seg.id}
                  type="button"
                  data-tone={seg.tone}
                  onClick={() => handleFocusNode(seg.nodeId!)}
                  className="wf-summary-link"
                >
                  {seg.text}
                </button>
              ) : (
                <span key={seg.id}>{seg.text}</span>
              ),
            )}
          </div>
          {errorDiagnostics.length > 0 ? (
            <button
              type="button"
              onClick={() => {
                setInspectorOpen(true);
                if (errorDiagnostics[0]?.nodeId) handleFocusNode(errorDiagnostics[0].nodeId);
              }}
              className="ml-2 inline-flex shrink-0 items-center gap-1 rounded-full bg-danger-soft px-2 py-0.5 text-[11.5px] font-medium text-danger"
            >
              <IconAlertCircle size={12} />
              <span>{msg("{count} 项预检阻止", { count: errorDiagnostics.length })}</span>
            </button>
          ) : (
            <span className="ml-2 inline-flex shrink-0 items-center gap-1 rounded-full bg-ok-soft px-2 py-0.5 text-[11.5px] font-medium text-ok">
              <IconCheckCircle size={12} />
              <span>{msg("预检已就绪")}</span>
            </span>
          )}
        </div>
      )}

      {/* Main Split: Freeform Canvas + Collapsible Right Inspector */}
      {!draft ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <div className="flex size-12 items-center justify-center rounded-2xl bg-surface text-blue">
            <IconSparkles size={22} />
          </div>
          <h3 className="text-[15px] font-semibold text-ink-strong">{msg("还没有云端工作流")}</h3>
          <p className="max-w-[380px] text-[13px] leading-relaxed text-muted">
            {msg("从「夜间开发」「定时检查」「目录处理」或「空白画布」开始，不用手动画线也能编排并校验整个流程。")}
          </p>
          <button
            type="button"
            onClick={() => setTemplateDialogOpen(true)}
            className="mt-1 inline-flex h-9 items-center gap-1.5 rounded-lg bg-accent px-4 text-[13px] font-medium text-accent-ink hover:opacity-90"
          >
            <IconPlus size={14} />
            <span>{msg("从模板创建工作流")}</span>
          </button>
        </div>
      ) : (
        <div className="wf-body">
          <div
            ref={stageRef}
            inert={compact && inspectorOpen}
            role="application"
            aria-label={msg("自由工作流画布")}
            data-panning={dragSession?.kind === "pan" ? "true" : undefined}
            data-space-pan={spacePressed ? "true" : undefined}
            data-wiring={dragSession?.kind === "wire" ? "true" : undefined}
            onPointerDown={handleStagePointerDown}
            onPointerMove={handleStagePointerMove}
            onPointerUp={finishDragSession}
            onPointerCancel={finishDragSession}
            onWheel={handleStageWheel}
            className="wf-stage"
          >
            {/* Invalid Connection Feedback Banner */}
            {connectionError && (
              <div
                role="alert"
                onPointerDown={(e) => e.stopPropagation()}
                className="popover-panel absolute left-1/2 top-3 z-30 flex max-w-[min(520px,92%)] -translate-x-1/2 items-center gap-2.5 px-3.5 py-2 text-[12.5px] text-ink"
              >
                <IconAlertTriangle size={15} className="shrink-0 text-warn" />
                <span className="min-w-0 flex-1">{connectionError.message}</span>
                {connectionError.quickFix && (
                  <button
                    type="button"
                    onClick={() => {
                      useWorkflowStore.getState().applyQuickFix(connectionError.quickFix!);
                      useWorkflowStore.getState().clearConnectionError();
                    }}
                    className="shrink-0 rounded-md bg-blue-soft px-2.5 py-1 text-[12px] font-medium text-blue hover:opacity-90"
                  >
                    {connectionError.quickFix.label}
                  </button>
                )}
                <button
                  type="button"
                  aria-label={msg("关闭提示")}
                  onClick={() => useWorkflowStore.getState().clearConnectionError()}
                  className="wf-icon-btn !h-6 !w-6"
                >
                  <IconX size={13} />
                </button>
              </div>
            )}

            {/* Transformed World Layer */}
            <div
              className="wf-world"
              style={{
                transform: `translate3d(${viewport.x}px, ${viewport.y}px, 0) scale(${viewport.zoom})`,
              }}
            >
              {/* SVG Edge Layer */}
              <svg className="wf-edges-svg" width="1" height="1" aria-hidden="true">
                <defs>
                  <marker id="wf-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                    <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="var(--line-strong)" />
                  </marker>
                  <marker id="wf-arrow-active" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                    <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="var(--blue)" />
                  </marker>
                  <marker id="wf-arrow-rework" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                    <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="var(--warn)" />
                  </marker>
                </defs>

                {draft.edges.map((edge) => {
                  const from = nodesById.get(edge.from);
                  const to = nodesById.get(edge.to);
                  if (!from || !to) return null;
                  const geom = buildEdgeGeometry(from, to, edge, activeReworkSlotMap.get(edge.id) ?? 0);
                  const highlighted = connectedSubgraph.activeEdgeIds.has(edge.id);
                  const dimmed = hasSelection && !highlighted;
                  const markerId = geom.isRework
                    ? "url(#wf-arrow-rework)"
                    : highlighted
                      ? "url(#wf-arrow-active)"
                      : "url(#wf-arrow)";
                  return (
                    <g key={edge.id}>
                      <path
                        d={geom.path}
                        className="wf-edge-hit"
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          useWorkflowStore.getState().selectEdge(edge.id);
                        }}
                      />
                      <path
                        d={geom.path}
                        markerEnd={markerId}
                        data-rework={geom.isRework ? "true" : undefined}
                        data-highlighted={highlighted ? "true" : undefined}
                        data-dimmed={dimmed ? "true" : undefined}
                        className="wf-edge-path"
                      />
                    </g>
                  );
                })}

                {dragSession?.kind === "wire" && (
                  <path
                    d={buildPreviewWirePath(dragSession.startWorld, dragSession.cursorWorld)}
                    markerEnd="url(#wf-arrow-active)"
                    className="wf-edge-preview"
                  />
                )}
              </svg>

              {/* Edge label pills */}
              {draft.edges.map((edge) => {
                if (!edge.label?.trim()) return null;
                const from = nodesById.get(edge.from);
                const to = nodesById.get(edge.to);
                if (!from || !to) return null;
                const geom = buildEdgeGeometry(from, to, edge, activeReworkSlotMap.get(edge.id) ?? 0);
                const highlighted = connectedSubgraph.activeEdgeIds.has(edge.id);
                const dimmed = hasSelection && !highlighted;
                return (
                  <button
                    key={`lbl-${edge.id}`}
                    type="button"
                    data-rework={geom.isRework ? "true" : undefined}
                    data-selected={selectedEdgeId === edge.id ? "true" : undefined}
                    data-dimmed={dimmed ? "true" : undefined}
                    style={{ left: geom.labelPoint.x, top: geom.labelPoint.y }}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      useWorkflowStore.getState().selectEdge(edge.id);
                    }}
                    className="wf-edge-label"
                  >
                    {geom.isRework && <IconRotateCcw size={10} className="mr-1 inline" />}
                    {edge.label}
                  </button>
                );
              })}

              {/* HTML Node Cards Layer */}
              {effectiveNodes.map((node) => {
                const selected = selectedNodeIds.includes(node.id);
                const dimmed = hasSelection && !connectedSubgraph.activeNodeIds.has(node.id);
                const nodeDiags = (validation?.diagnostics ?? []).filter((d) => d.nodeId === node.id);
                const reworkCandidates = draft.nodes.filter(
                  (c) =>
                    c.id !== node.id &&
                    c.kind !== "trigger" &&
                    c.kind !== "report" &&
                    c.kind !== "commit" &&
                    c.kind !== "push",
                );
                return (
                  <WorkflowNodeCard
                    key={node.id}
                    node={node}
                    noGitMode={draft.noGitMode}
                    selected={selected}
                    dimmed={dimmed}
                    wireTargetActive={
                      dragSession?.kind === "wire" && dragSession.hoverTargetId === node.id
                    }
                    diagnostics={nodeDiags}
                    reworkCandidates={reworkCandidates}
                    menuOpen={openCardMenuNodeId === node.id}
                    onToggleMenu={(open) => setOpenCardMenuNodeId(open ? node.id : null)}
                    onSelect={(multi) => useWorkflowStore.getState().selectNode(node.id, multi)}
                    onStartDrag={(e) => handleNodePointerDown(node, e)}
                    onStartWire={(e) => handleStartWire(node, e)}
                    onInsertAfter={(kind: WorkflowNodeKind) => {
                      useWorkflowStore.getState().insertAfter(node.id, kind);
                    }}
                    onAddParallel={() => {
                      useWorkflowStore.getState().addParallel(node.id, [
                        { kind: "test", title: msg("并行检查 A") },
                        { kind: "test", title: msg("并行检查 B") },
                      ]);
                    }}
                    onAddRework={(targetId) => {
                      useWorkflowStore.getState().addRework(node.id, targetId, 2);
                    }}
                    onRequestDelete={() => {
                      useWorkflowStore.getState().requestDeleteNode(node.id);
                    }}
                    onNavigateKey={(key, shift) => handleNodeNavigateKey(node, key, shift)}
                    onOpenInspector={() => setInspectorOpen(true)}
                    cardRef={(el) => {
                      if (el) nodeRefs.current.set(node.id, el);
                      else nodeRefs.current.delete(node.id);
                    }}
                  />
                );
              })}
            </div>

            {/* Marquee selection rectangle */}
            {marqueeRect && (marqueeRect.width > 4 || marqueeRect.height > 4) && (
              <div
                aria-hidden="true"
                className="wf-marquee"
                style={{
                  left: marqueeRect.x,
                  top: marqueeRect.y,
                  width: marqueeRect.width,
                  height: marqueeRect.height,
                }}
              />
            )}

            <div
              role="group"
              aria-label={msg("画布工具")}
              title={msg("框选或拖卡片排布（不改执行顺序）· 空格+拖动平移 · 方向键切换步骤")}
              className="wf-tools cloud-panel-card"
              onPointerDown={(event) => event.stopPropagation()}
              onWheel={(event) => event.stopPropagation()}
            >
              <button
                type="button"
                disabled={!canUndo}
                title={msg("撤销")}
                aria-label={msg("撤销")}
                onClick={() => useWorkflowStore.getState().undo()}
                className="wf-icon-btn"
              >
                <IconUndo size={14} />
              </button>
              <button
                type="button"
                disabled={!canRedo}
                title={msg("重做")}
                aria-label={msg("重做")}
                onClick={() => useWorkflowStore.getState().redo()}
                className="wf-icon-btn"
              >
                <IconRefresh size={13.5} />
              </button>
              <button
                type="button"
                title={msg("自动整理")}
                aria-label={msg("自动整理")}
                onClick={() => useWorkflowStore.getState().autoLayout()}
                className="wf-icon-btn"
              >
                <IconGrid size={14} />
              </button>
              <span className="mx-1 h-4 w-px bg-line" aria-hidden="true" />
              <button
                type="button"
                title={msg("缩小")}
                aria-label={msg("缩小")}
                onClick={() => handleZoomBy(-ZOOM_STEP)}
                className="wf-icon-btn"
              >
                <IconMinus size={13.5} />
              </button>
              <span className="w-10 text-center font-mono text-[11px] tabular-nums text-muted">
                {Math.round(viewport.zoom * 100)}%
              </span>
              <button
                type="button"
                title={msg("放大")}
                aria-label={msg("放大")}
                onClick={() => handleZoomBy(ZOOM_STEP)}
                className="wf-icon-btn"
              >
                <IconPlus size={13.5} />
              </button>
              <button
                type="button"
                title={msg("缩放至全图")}
                aria-label={msg("缩放至全图")}
                onClick={handleFitToView}
                className="wf-icon-btn"
              >
                <IconMaximize size={13.5} />
              </button>
            </div>
          </div>

          {/* Narrow-screen inspector backdrop */}
          {inspectorOpen && (
            <div
              className="wf-inspector-backdrop"
              onClick={() => setInspectorOpen(false)}
            />
          )}

          {/* Right Configuration Inspector (§4.2) */}
          {inspectorOpen && (
            <WorkflowInspector
              draft={draft}
              validation={validation}
              hosts={hosts}
              workspaces={workspaces}
              agentStatuses={agentStatusesByHost[draft.hostId] ?? []}
              selectedNode={selectedNode}
              selectedEdge={selectedEdge}
              onSelectNode={(id) => useWorkflowStore.getState().selectNode(id)}
              onFocusNode={handleFocusNode}
              onCloseDrawer={() => setInspectorOpen(false)}
              onUpdateDraftMeta={(patch) => useWorkflowStore.getState().updateDraftMeta(patch)}
              onUpdateNode={(nodeId, patch) => useWorkflowStore.getState().updateNodeProps(nodeId, patch)}
              onSetPublishMode={(mode) => useWorkflowStore.getState().setPublishMode(mode)}
              onConnectOutcome={(fromId, toId, cond, maxRework) =>
                useWorkflowStore.getState().connectNodes(fromId, toId, cond, maxRework)
              }
              onDeleteEdge={(edgeId) => useWorkflowStore.getState().deleteEdge(edgeId)}
              onRequestDeleteNode={(nodeId) => useWorkflowStore.getState().requestDeleteNode(nodeId)}
              onAddParallelAfter={(nodeId) =>
                useWorkflowStore.getState().addParallel(nodeId, [
                  { kind: "test", title: msg("并行检查 A") },
                  { kind: "test", title: msg("并行检查 B") },
                ])
              }
              onApplyQuickFix={(fix) => useWorkflowStore.getState().applyQuickFix(fix)}
              onOpenHostSettings={onOpenHostSettings}
              onOpenWorkspace={onOpenWorkspace}
            />
          )}
        </div>
      )}

      {/* Template Picker Dialog */}
      <WorkflowTemplateDialog
        open={templateDialogOpen}
        hosts={hosts}
        workspaces={workspaces}
        defaultHostId={initialHostId ?? draft?.hostId ?? hosts[0]?.hostId}
        defaultWorkspaceCopyId={initialWorkspaceCopyId ?? draft?.workspaceCopyId}
        onClose={() => setTemplateDialogOpen(false)}
        onCreate={async (choice) => {
          await useWorkflowStore.getState().createFromTemplate(choice);
          requestAnimationFrame(() => handleFitToView());
        }}
      />

      {/* Delete Branch Impact Confirmation Dialog (§4.1 #3) */}
      {pendingDeleteImpact && (
        <CloudModalPortal>
          <div
            className="helm-modal-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4 backdrop-blur-[2px]"
            onMouseDown={() => useWorkflowStore.getState().cancelDeleteNode()}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label={msg("确认移除步骤")}
              onMouseDown={(e) => e.stopPropagation()}
              className="helm-modal-panel w-[min(420px,92vw)] rounded-[16px] border border-line-strong bg-canvas p-5 text-ink shadow-2xl"
            >
              <h3 className="text-[15px] font-semibold text-ink-strong">{msg("删除该步骤将影响分支流向")}</h3>
              <ul className="mt-2.5 list-disc space-y-1 pl-5 text-[12.5px] leading-relaxed text-muted">
                {pendingDeleteImpact.impact.warnings.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
              <p className="mt-2.5 text-[12px] text-subtle">
                {msg("移除后可通过「撤销」随时恢复。")}
              </p>
              <div className="mt-4 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => useWorkflowStore.getState().cancelDeleteNode()}
                  className="h-8 rounded-lg border border-line px-3 text-[12.5px] text-ink hover:bg-hover"
                >
                  {msg("取消")}
                </button>
                <button
                  type="button"
                  onClick={() => useWorkflowStore.getState().confirmDeleteNode()}
                  className="h-8 rounded-lg bg-danger px-3.5 text-[12.5px] font-medium text-white hover:opacity-90"
                >
                  {msg("确认移除")}
                </button>
              </div>
            </div>
          </div>
        </CloudModalPortal>
      )}
    </div>
  );
}
