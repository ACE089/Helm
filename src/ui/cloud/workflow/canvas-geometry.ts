import type { EdgeId, NodeId, WorkflowDraft, WorkflowEdge, WorkflowNode } from "../../../cloud/types";
import { isReworkEdge, NODE_HEIGHT, NODE_WIDTH } from "../../../cloud/workflow-graph";
import type { CanvasViewport } from "../../../cloud/workflow-store";

export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const MIN_ZOOM = 0.35;
export const MAX_ZOOM = 1.65;
export const ZOOM_STEP = 0.15;

export function clampZoom(zoom: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(zoom * 100) / 100));
}

export function screenToWorld(point: Point, viewport: CanvasViewport): Point {
  return {
    x: (point.x - viewport.x) / viewport.zoom,
    y: (point.y - viewport.y) / viewport.zoom,
  };
}

export function worldToScreen(point: Point, viewport: CanvasViewport): Point {
  return {
    x: point.x * viewport.zoom + viewport.x,
    y: point.y * viewport.zoom + viewport.y,
  };
}

export function zoomViewportAtPoint(
  viewport: CanvasViewport,
  nextZoomRaw: number,
  anchorLocal: Point,
): CanvasViewport {
  const nextZoom = clampZoom(nextZoomRaw);
  if (nextZoom === viewport.zoom) return viewport;
  const world = screenToWorld(anchorLocal, viewport);
  return {
    zoom: nextZoom,
    x: Math.round(anchorLocal.x - world.x * nextZoom),
    y: Math.round(anchorLocal.y - world.y * nextZoom),
  };
}

export function getNodeInputPort(node: Pick<WorkflowNode, "position">): Point {
  return {
    x: node.position.x + NODE_WIDTH / 2,
    y: node.position.y,
  };
}

export function getNodeOutputPort(node: Pick<WorkflowNode, "position">): Point {
  return {
    x: node.position.x + NODE_WIDTH / 2,
    y: node.position.y + NODE_HEIGHT,
  };
}

export function getNodeRightPort(node: Pick<WorkflowNode, "position">): Point {
  return {
    x: node.position.x + NODE_WIDTH,
    y: node.position.y + NODE_HEIGHT / 2,
  };
}

export interface EdgeGeometry {
  path: string;
  labelPoint: Point;
  isRework: boolean;
}

/**
 * Computes an SVG cubic bezier path and midpoint label coordinate for a workflow edge.
 * Normal edges flow top-to-bottom; rework/back-edges sweep cleanly along the right margin.
 */
export function buildEdgeGeometry(
  fromNode: Pick<WorkflowNode, "position">,
  toNode: Pick<WorkflowNode, "position">,
  edge: Pick<WorkflowEdge, "condition" | "maxRework">,
  reworkSlotIndex = 0,
): EdgeGeometry {
  const rework = isReworkEdge(edge as WorkflowEdge) || toNode.position.y <= fromNode.position.y;
  if (rework) {
    const start = getNodeRightPort(fromNode);
    const end = getNodeRightPort(toNode);
    const maxRight = Math.max(start.x, end.x);
    const arcX = maxRight + 68 + reworkSlotIndex * 34;
    const midY = (start.y + end.y) / 2;
    const path = `M ${start.x} ${start.y} C ${arcX} ${start.y}, ${arcX} ${end.y}, ${end.x} ${end.y}`;
    return {
      path,
      labelPoint: { x: arcX - 8, y: midY },
      isRework: true,
    };
  }

  const start = getNodeOutputPort(fromNode);
  const end = getNodeInputPort(toNode);
  const dy = Math.max(36, Math.abs(end.y - start.y) * 0.48);
  const path = `M ${start.x} ${start.y} C ${start.x} ${start.y + dy}, ${end.x} ${end.y - dy}, ${end.x} ${end.y}`;
  return {
    path,
    labelPoint: {
      x: (start.x + end.x) / 2,
      y: (start.y + end.y) / 2,
    },
    isRework: false,
  };
}

export function buildPreviewWirePath(start: Point, cursor: Point): string {
  const dy = Math.max(36, Math.abs(cursor.y - start.y) * 0.45);
  return `M ${start.x} ${start.y} C ${start.x} ${start.y + dy}, ${cursor.x} ${cursor.y - dy}, ${cursor.x} ${cursor.y}`;
}

export function computeNodesBounds(nodes: readonly WorkflowNode[]): Rect | null {
  if (nodes.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const node of nodes) {
    minX = Math.min(minX, node.position.x);
    minY = Math.min(minY, node.position.y);
    maxX = Math.max(maxX, node.position.x + NODE_WIDTH);
    maxY = Math.max(maxY, node.position.y + NODE_HEIGHT);
  }
  return {
    x: minX,
    y: minY,
    width: Math.max(NODE_WIDTH, maxX - minX),
    height: Math.max(NODE_HEIGHT, maxY - minY),
  };
}

export function computeFitViewport(
  nodes: readonly WorkflowNode[],
  containerWidth: number,
  containerHeight: number,
  padding = 56,
): CanvasViewport {
  const bounds = computeNodesBounds(nodes);
  if (!bounds || containerWidth <= 0 || containerHeight <= 0) {
    return { x: 0, y: 0, zoom: 1 };
  }
  const availW = Math.max(120, containerWidth - padding * 2);
  const availH = Math.max(120, containerHeight - padding * 2);
  const zoom = clampZoom(Math.min(1.05, availW / (bounds.width + 64), availH / (bounds.height + 24)));
  const centerX = bounds.x + bounds.width / 2;
  const centerY = bounds.y + bounds.height / 2;
  return {
    zoom,
    x: Math.round(containerWidth / 2 - centerX * zoom),
    y: Math.round(containerHeight / 2 - centerY * zoom),
  };
}

export function computeFocusNodeViewport(
  node: Pick<WorkflowNode, "position">,
  current: CanvasViewport,
  containerWidth: number,
  containerHeight: number,
): CanvasViewport {
  if (containerWidth <= 0 || containerHeight <= 0) return current;
  const cx = node.position.x + NODE_WIDTH / 2;
  const cy = node.position.y + NODE_HEIGHT / 2;
  return {
    zoom: current.zoom,
    x: Math.round(containerWidth / 2 - cx * current.zoom),
    y: Math.round(containerHeight / 2 - cy * current.zoom),
  };
}

export function normalizeRect(a: Point, b: Point): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    width: Math.abs(b.x - a.x),
    height: Math.abs(b.y - a.y),
  };
}

export function collectMarqueeNodes(nodes: readonly WorkflowNode[], worldRect: Rect): NodeId[] {
  const rx2 = worldRect.x + worldRect.width;
  const ry2 = worldRect.y + worldRect.height;
  return nodes
    .filter((node) => {
      const nx1 = node.position.x;
      const ny1 = node.position.y;
      const nx2 = nx1 + NODE_WIDTH;
      const ny2 = ny1 + NODE_HEIGHT;
      return nx1 < rx2 && nx2 > worldRect.x && ny1 < ry2 && ny2 > worldRect.y;
    })
    .map((node) => node.id);
}

/**
 * Computes all upstream and downstream nodes & edges connected to the selected node(s)
 * so the canvas highlights the active execution neighborhood (§4.2).
 */
export function computeConnectedSubgraph(
  draft: Pick<WorkflowDraft, "nodes" | "edges">,
  selectedNodeIds: readonly NodeId[],
  selectedEdgeId: EdgeId | null,
): { activeNodeIds: Set<NodeId>; activeEdgeIds: Set<EdgeId> } {
  const activeNodeIds = new Set<NodeId>();
  const activeEdgeIds = new Set<EdgeId>();

  if (selectedEdgeId) {
    const edge = draft.edges.find((e) => e.id === selectedEdgeId);
    if (edge) {
      activeEdgeIds.add(edge.id);
      activeNodeIds.add(edge.from);
      activeNodeIds.add(edge.to);
    }
    return { activeNodeIds, activeEdgeIds };
  }

  if (selectedNodeIds.length === 0) {
    return { activeNodeIds, activeEdgeIds };
  }

  const outMap = new Map<NodeId, WorkflowEdge[]>();
  const inMap = new Map<NodeId, WorkflowEdge[]>();
  for (const e of draft.edges) {
    const outs = outMap.get(e.from) ?? [];
    outs.push(e);
    outMap.set(e.from, outs);
    const ins = inMap.get(e.to) ?? [];
    ins.push(e);
    inMap.set(e.to, ins);
  }

  const walk = (startIds: readonly NodeId[], map: Map<NodeId, WorkflowEdge[]>, dir: "down" | "up") => {
    const visited = new Set<NodeId>(startIds);
    const stack = [...startIds];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      activeNodeIds.add(cur);
      for (const edge of map.get(cur) ?? []) {
        activeEdgeIds.add(edge.id);
        const next = dir === "down" ? edge.to : edge.from;
        activeNodeIds.add(next);
        if (!visited.has(next)) {
          visited.add(next);
          stack.push(next);
        }
      }
    }
  };

  walk(selectedNodeIds, outMap, "down");
  walk(selectedNodeIds, inMap, "up");
  return { activeNodeIds, activeEdgeIds };
}

/**
 * Spatial keyboard focus traversal across cards (no pointer required, §4.2).
 */
export function resolveKeyboardNextNode(
  nodes: readonly WorkflowNode[],
  currentId: NodeId | null,
  key: "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight",
): NodeId | null {
  if (nodes.length === 0) return null;
  const sorted = [...nodes].sort((a, b) =>
    a.position.y !== b.position.y ? a.position.y - b.position.y : a.position.x - b.position.x,
  );
  if (!currentId) return sorted[0].id;
  const current = nodes.find((n) => n.id === currentId);
  if (!current) return sorted[0].id;

  const cx = current.position.x + NODE_WIDTH / 2;
  const cy = current.position.y + NODE_HEIGHT / 2;

  let best: { id: NodeId; score: number } | null = null;
  for (const candidate of nodes) {
    if (candidate.id === currentId) continue;
    const dx = candidate.position.x + NODE_WIDTH / 2 - cx;
    const dy = candidate.position.y + NODE_HEIGHT / 2 - cy;
    let primary = 0;
    let ortho = 0;
    if (key === "ArrowDown") {
      if (dy <= 12) continue;
      primary = dy;
      ortho = Math.abs(dx);
    } else if (key === "ArrowUp") {
      if (dy >= -12) continue;
      primary = -dy;
      ortho = Math.abs(dx);
    } else if (key === "ArrowRight") {
      if (dx <= 12) continue;
      primary = dx;
      ortho = Math.abs(dy);
    } else {
      if (dx >= -12) continue;
      primary = -dx;
      ortho = Math.abs(dy);
    }
    const score = primary + ortho * 2.2;
    if (!best || score < best.score) {
      best = { id: candidate.id, score };
    }
  }

  if (best) return best.id;
  // Fallback cyclic traversal in reading order so keyboard never gets trapped
  const idx = sorted.findIndex((n) => n.id === currentId);
  const delta = key === "ArrowDown" || key === "ArrowRight" ? 1 : -1;
  return sorted[(idx + delta + sorted.length) % sorted.length].id;
}
