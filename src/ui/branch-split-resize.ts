import { startColumnDrag } from "./column-drag";

export const BRANCH_LIST_MIN = 250;
export const BRANCH_DIFF_MIN = 360;
export const COLLAPSE_DIFF_HINT = 280;
export const COLLAPSE_DIFF_RELEASE = 240;
export const COLLAPSE_DIFF_TRIGGER = 160;
export const COLLAPSE_LIST_HINT = 205;
export const COLLAPSE_LIST_RELEASE = 185;
export const COLLAPSE_LIST_TRIGGER = 140;

export type BranchSplitDragMode = "split" | "collapse-diff" | "collapse-list";

export interface BranchSplitDragSnapshot {
  width: number;
  remainingDiff: number;
  mode: BranchSplitDragMode;
  triggerCollapseDiff: boolean;
  triggerCollapseList: boolean;
}

export function computeBranchSplitMaxWidth(bodyWidth: number | null, fallbackWidth: number): number {
  const total = bodyWidth ?? fallbackWidth + BRANCH_DIFF_MIN;
  return Math.max(BRANCH_LIST_MIN, Math.round(total - BRANCH_DIFF_MIN));
}

export function evaluateBranchSplitDrag(rawWidth: number, bodyWidth: number): BranchSplitDragSnapshot {
  const safeBody = Math.max(BRANCH_LIST_MIN, Math.round(bodyWidth));
  const clampedWidth = Math.round(Math.max(COLLAPSE_LIST_TRIGGER, Math.min(safeBody, rawWidth)));
  const remainingDiff = Math.max(0, safeBody - clampedWidth);
  const approachingCollapseDiff = remainingDiff <= COLLAPSE_DIFF_HINT;
  const approachingCollapseList = clampedWidth <= COLLAPSE_LIST_HINT;
  const mode: BranchSplitDragMode = approachingCollapseDiff
    ? "collapse-diff"
    : approachingCollapseList
      ? "collapse-list"
      : "split";
  return {
    width: clampedWidth,
    remainingDiff,
    mode,
    triggerCollapseDiff: remainingDiff <= COLLAPSE_DIFF_TRIGGER,
    triggerCollapseList: clampedWidth <= COLLAPSE_LIST_TRIGGER,
  };
}

export function resolveBranchSplitDragEnd(
  rawWidth: number,
  bodyWidth: number,
): { action: "collapse-diff" | "collapse-list" | "split"; width: number } {
  const safeBody = Math.max(BRANCH_LIST_MIN, Math.round(bodyWidth));
  const clampedRaw = Math.round(Math.max(0, Math.min(safeBody, rawWidth)));
  const remainingDiff = Math.max(0, safeBody - clampedRaw);
  if (remainingDiff <= COLLAPSE_DIFF_RELEASE) {
    return { action: "collapse-diff", width: clampedRaw };
  }
  if (clampedRaw <= COLLAPSE_LIST_RELEASE) {
    return { action: "collapse-list", width: clampedRaw };
  }
  const splitMax = Math.max(BRANCH_LIST_MIN, safeBody - BRANCH_DIFF_MIN);
  return {
    action: "split",
    width: Math.max(BRANCH_LIST_MIN, Math.min(splitMax, clampedRaw)),
  };
}

export function startBranchSplitResize(
  event: { clientX: number; preventDefault(): void },
  body: HTMLElement,
  sidebar: HTMLElement,
  bodyWidth: number,
  commitWidth: (width: number) => void,
  collapseDiff: () => void,
  collapseList: () => void,
): () => void {
  // Grab the visible edge even if a previous transition is still settling.
  const startWidth = sidebar.getBoundingClientRect().width;
  let next = evaluateBranchSplitDrag(startWidth, bodyWidth);
  let frame: number | null = null;

  // Update only the temporary inline width while dragging so the diff stream stays 60fps.
  const paint = () => {
    frame = null;
    if (body.dataset.resizing !== next.mode) body.dataset.resizing = next.mode;
    sidebar.style.width = `${next.width}px`;
  };

  return startColumnDrag(event, {
    startWidth,
    direction: 1,
    min: COLLAPSE_LIST_TRIGGER,
    max: bodyWidth,
    onChange: (width) => {
      if (next.width === width) return;
      next = evaluateBranchSplitDrag(width, bodyWidth);
      if (next.triggerCollapseDiff) {
        collapseDiff();
        return false;
      }
      if (next.triggerCollapseList) {
        collapseList();
        return false;
      }
      if (frame === null) frame = requestAnimationFrame(paint);
    },
    onEnd: (_width, _overshoot, moved, rawWidth) => {
      if (!moved) return;
      const result = resolveBranchSplitDragEnd(rawWidth, bodyWidth);
      if (result.action === "collapse-diff") collapseDiff();
      else if (result.action === "collapse-list") collapseList();
      else commitWidth(result.width);
    },
    onCleanup: () => {
      if (frame !== null) cancelAnimationFrame(frame);
      sidebar.style.removeProperty("width");
      delete body.dataset.resizing;
    },
  });
}
