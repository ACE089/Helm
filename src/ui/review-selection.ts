import type { GitFileStatus, RepoFileChange, RepoSummary } from "../bridge/types";
import { merging } from "../git/merge";
import { isImeComposing } from "./ime";
import { reviewFileKey } from "./review-pane-sync";

export const MARQUEE_DRAG_THRESHOLD_PX = 5;
export const AUTO_SCROLL_EDGE_PX = 28;
export const AUTO_SCROLL_MAX_STEP_PX = 18;

export interface ReviewSelectableSourceFile {
  path: string;
  file: RepoFileChange;
  hasStaged: boolean;
  stagedFile?: RepoFileChange | null;
  unstagedFile?: RepoFileChange | null;
}

export interface ReviewSelectableRepoEntry {
  repo: RepoSummary;
  visibleFiles: readonly ReviewSelectableSourceFile[];
}

export interface ReviewSelectableItem {
  key: string;
  repo: RepoSummary;
  repoRelPath: string;
  repoName: string;
  path: string;
  workspaceRelPath: string;
  status: GitFileStatus;
  staged: boolean;
  hasStaged: boolean;
  hasUnstaged: boolean;
  readOnly: boolean;
  conflicted: boolean;
  file: RepoFileChange;
}

export interface ReviewSelectionState {
  selectedKeys: ReadonlySet<string>;
  anchorKey: string | null;
}

export const EMPTY_REVIEW_SELECTION: ReviewSelectionState = {
  selectedKeys: new Set<string>(),
  anchorKey: null,
};

export interface Point {
  x: number;
  y: number;
}

export interface RectBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface NormalizedRect extends RectBounds {
  width: number;
  height: number;
}

export function isMultiSelectModifier(
  event: { metaKey: boolean; ctrlKey: boolean },
  isMac: boolean,
): boolean {
  return isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey;
}

/**
 * Flatten visible file rows in exact visual render order across single-repo and multi-repo views.
 * Skips collapsed repos (in multi-repo mode), conflicted rows (rendered in MergePanel), and
 * untracked rows inside collapsed untracked sections.
 */
export function collectVisibleSelectableItems(
  repoEntries: readonly ReviewSelectableRepoEntry[],
  collapsedRepos: Readonly<Record<string, boolean>>,
  collapsedUntrackedRepos: Readonly<Record<string, boolean>>,
  isTreeDiffView: boolean,
): ReviewSelectableItem[] {
  const isMultiRepo = repoEntries.length > 1;
  const out: ReviewSelectableItem[] = [];

  for (const { repo, visibleFiles } of repoEntries) {
    if (isMultiRepo && collapsedRepos[repo.relPath] === true) continue;
    const readOnly = isTreeDiffView || merging(repo);
    const nonConflicted = visibleFiles.filter((item) => item.file.status !== "conflicted");
    const tracked = nonConflicted.filter((item) => item.file.status !== "untracked");
    const untracked =
      collapsedUntrackedRepos[repo.relPath] === true
        ? []
        : nonConflicted.filter((item) => item.file.status === "untracked");

    for (const item of [...tracked, ...untracked]) {
      const conflicted = item.file.status === "conflicted";
      out.push({
        key: reviewFileKey(repo.relPath, item.path),
        repo,
        repoRelPath: repo.relPath,
        repoName: repo.name,
        path: item.path,
        workspaceRelPath: item.file.workspaceRelPath || item.path,
        status: item.file.status,
        staged: item.file.staged,
        hasStaged: item.hasStaged || Boolean(item.stagedFile),
        hasUnstaged: Boolean(item.unstagedFile),
        readOnly,
        conflicted,
        file: item.file,
      });
    }
  }

  return out;
}

export function toggleRowSelection(
  state: ReviewSelectionState,
  key: string,
): ReviewSelectionState {
  const next = new Set(state.selectedKeys);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return {
    selectedKeys: next,
    anchorKey: key,
  };
}

export function selectRangeSelection(
  state: ReviewSelectionState,
  visibleKeys: readonly string[],
  targetKey: string,
  fallbackAnchorKey: string | null,
  additive = false,
): ReviewSelectionState {
  const targetIndex = visibleKeys.indexOf(targetKey);
  if (targetIndex < 0) return state;

  let anchor = state.anchorKey;
  let anchorIndex = anchor ? visibleKeys.indexOf(anchor) : -1;
  if (anchorIndex < 0 && fallbackAnchorKey) {
    const fallbackIndex = visibleKeys.indexOf(fallbackAnchorKey);
    if (fallbackIndex >= 0) {
      anchor = fallbackAnchorKey;
      anchorIndex = fallbackIndex;
    }
  }
  if (anchorIndex < 0) {
    anchor = targetKey;
    anchorIndex = targetIndex;
  }

  const start = Math.min(anchorIndex, targetIndex);
  const end = Math.max(anchorIndex, targetIndex);
  const next = additive ? new Set(state.selectedKeys) : new Set<string>();
  for (let i = start; i <= end; i += 1) {
    next.add(visibleKeys[i]);
  }
  return {
    selectedKeys: next,
    anchorKey: anchor,
  };
}

export function pruneRowSelection(
  state: ReviewSelectionState,
  validKeys: ReadonlySet<string>,
): ReviewSelectionState {
  if (state.selectedKeys.size === 0 && state.anchorKey === null) return state;

  let changed = false;
  const nextKeys = new Set<string>();
  for (const key of state.selectedKeys) {
    if (validKeys.has(key)) nextKeys.add(key);
    else changed = true;
  }

  const nextAnchor = state.anchorKey && validKeys.has(state.anchorKey) ? state.anchorKey : null;
  if (nextAnchor !== state.anchorKey) changed = true;

  if (!changed) return state;
  return {
    selectedKeys: nextKeys,
    anchorKey: nextAnchor,
  };
}

export function removeRowSelectionKeys(
  state: ReviewSelectionState,
  removedKeys: ReadonlySet<string>,
): ReviewSelectionState {
  if (removedKeys.size === 0 || (state.selectedKeys.size === 0 && state.anchorKey === null)) {
    return state;
  }
  let changed = false;
  const nextKeys = new Set<string>();
  for (const key of state.selectedKeys) {
    if (removedKeys.has(key)) changed = true;
    else nextKeys.add(key);
  }
  const nextAnchor = state.anchorKey && removedKeys.has(state.anchorKey) ? null : state.anchorKey;
  if (nextAnchor !== state.anchorKey) changed = true;
  if (!changed) return state;
  return { selectedKeys: nextKeys, anchorKey: nextAnchor };
}

export function hasExceededDragThreshold(
  start: Point,
  current: Point,
  threshold = MARQUEE_DRAG_THRESHOLD_PX,
): boolean {
  return Math.hypot(current.x - start.x, current.y - start.y) >= threshold;
}

export function normalizeMarqueeRect(
  start: Point,
  current: Point,
  bounds?: { width: number; height: number },
): NormalizedRect {
  const clampX = (x: number) =>
    bounds ? Math.max(0, Math.min(x, Math.max(0, bounds.width))) : x;
  const clampY = (y: number) =>
    bounds ? Math.max(0, Math.min(y, Math.max(0, bounds.height))) : y;

  const x1 = clampX(start.x);
  const y1 = clampY(start.y);
  const x2 = clampX(current.x);
  const y2 = clampY(current.y);

  const left = Math.min(x1, x2);
  const right = Math.max(x1, x2);
  const top = Math.min(y1, y2);
  const bottom = Math.max(y1, y2);

  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
  };
}

export function rectsIntersect(a: RectBounds, b: RectBounds): boolean {
  return a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;
}

export function collectMarqueeHitKeys(
  marquee: RectBounds,
  items: readonly { key: string; rect: RectBounds }[],
): string[] {
  const hits: string[] = [];
  for (const item of items) {
    if (rectsIntersect(marquee, item.rect)) {
      hits.push(item.key);
    }
  }
  return hits;
}

export function computeMarqueeSelection(
  baselineKeys: ReadonlySet<string>,
  intersectedKeys: readonly string[],
): ReadonlySet<string> {
  if (intersectedKeys.length === 0) return baselineKeys;
  const next = new Set(baselineKeys);
  for (const key of intersectedKeys) {
    next.add(key);
  }
  return next;
}

export function computeAutoScrollStep(
  clientY: number,
  containerTop: number,
  containerBottom: number,
  edgePx = AUTO_SCROLL_EDGE_PX,
  maxStepPx = AUTO_SCROLL_MAX_STEP_PX,
): number {
  if (edgePx <= 0 || containerBottom <= containerTop) return 0;
  const topThreshold = containerTop + edgePx;
  const bottomThreshold = containerBottom - edgePx;

  if (clientY < topThreshold) {
    const ratio = Math.min(1, (topThreshold - clientY) / edgePx);
    return -Math.max(2, Math.round(ratio * maxStepPx));
  }
  if (clientY > bottomThreshold) {
    const ratio = Math.min(1, (clientY - bottomThreshold) / edgePx);
    return Math.max(2, Math.round(ratio * maxStepPx));
  }
  return 0;
}

export function resolveContextMenuTargets(
  state: ReviewSelectionState,
  visibleItems: readonly ReviewSelectableItem[],
  clickedKey: string,
): { targets: ReviewSelectableItem[]; nextSelection: ReviewSelectionState } {
  const clickedExists = visibleItems.some((item) => item.key === clickedKey);
  if (!clickedExists) {
    return { targets: [], nextSelection: state };
  }

  if (state.selectedKeys.has(clickedKey)) {
    const targets = visibleItems.filter((item) => state.selectedKeys.has(item.key));
    if (targets.length > 0) {
      return { targets, nextSelection: state };
    }
  }

  const singleTarget = visibleItems.filter((item) => item.key === clickedKey);
  return {
    targets: singleTarget,
    nextSelection: {
      selectedKeys: new Set([clickedKey]),
      anchorKey: clickedKey,
    },
  };
}

export interface ReviewContextMenuModel {
  mode: "single" | "multi";
  targets: ReviewSelectableItem[];
  commitTargets: ReviewSelectableItem[];
  allCommitChecked: boolean;
  discardTargets: ReviewSelectableItem[];
  deleteTargets: ReviewSelectableItem[];
  canJumpToSource: boolean;
}

export function buildContextMenuModel(
  targets: readonly ReviewSelectableItem[],
  isChecked: (item: ReviewSelectableItem) => boolean,
): ReviewContextMenuModel | null {
  if (targets.length === 0) return null;
  const list = [...targets];
  const mode: "single" | "multi" = list.length === 1 ? "single" : "multi";
  const commitTargets = list.filter((item) => !item.readOnly && !item.conflicted);
  const allCommitChecked =
    commitTargets.length > 0 && commitTargets.every((item) => isChecked(item));
  const discardTargets = list.filter(
    (item) =>
      !item.readOnly &&
      !item.conflicted &&
      item.status !== "untracked" &&
      item.hasUnstaged,
  );
  const deleteTargets = list.filter(
    (item) => !item.readOnly && !item.conflicted && item.status !== "deleted",
  );
  const canJumpToSource = mode === "single" && list[0].status !== "deleted";

  return {
    mode,
    targets: list,
    commitTargets,
    allCommitChecked,
    discardTargets,
    deleteTargets,
    canJumpToSource,
  };
}

export function clampMenuPosition(
  anchorX: number,
  anchorY: number,
  menuWidth: number,
  menuHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  margin = 8,
): { left: number; top: number } {
  const preferredLeft =
    anchorX + menuWidth + margin <= viewportWidth ? anchorX : anchorX - menuWidth;
  const preferredTop =
    anchorY + menuHeight + margin <= viewportHeight ? anchorY : anchorY - menuHeight;
  const maxLeft = Math.max(margin, viewportWidth - menuWidth - margin);
  const maxTop = Math.max(margin, viewportHeight - menuHeight - margin);

  return {
    left: Math.max(margin, Math.min(preferredLeft, maxLeft)),
    top: Math.max(margin, Math.min(preferredTop, maxTop)),
  };
}

export function nextMenuItemIndex(
  currentIndex: number,
  count: number,
  key: string,
): number | null {
  if (count <= 0) return null;
  if (key === "ArrowDown") {
    return currentIndex < 0 ? 0 : (currentIndex + 1) % count;
  }
  if (key === "ArrowUp") {
    return currentIndex < 0 ? count - 1 : (currentIndex - 1 + count) % count;
  }
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

export interface EscapeEventLike {
  key: string;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  target?: unknown;
}

export const REVIEW_ESCAPE_OVERLAY_SELECTOR =
  '[role="dialog"], dialog[open], [role="menu"], [role="listbox"], .git-menu, [data-sidebar-menu], .mention-deck__menu';

export interface EscapeOverlayLike {
  closest?: (selector: string) => unknown;
  getClientRects?: () => { length: number };
}

export interface EscapeRootLike {
  closest?: (selector: string) => unknown;
  getClientRects?: () => { length: number };
  ownerDocument?: {
    querySelectorAll: (selector: string) => Iterable<EscapeOverlayLike>;
    activeElement?: unknown;
  } | null;
}

function isEditableElementLike(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  const el = node as { tagName?: unknown; isContentEditable?: unknown };
  if (el.isContentEditable === true) return true;
  if (typeof el.tagName === "string") {
    const tag = el.tagName.toUpperCase();
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  }
  return false;
}

/**
 * Shared Escape guard for ReviewPane's context menu and row multi-selection.
 * Respects IME composition, `defaultPrevented`, `[inert]` ancestors, hidden roots, and active overlays.
 */
export function shouldConsumeReviewEscape(
  event: EscapeEventLike,
  root: EscapeRootLike | null,
  options: { allowEditable?: boolean; overlaySelector?: string } = {},
): boolean {
  if (isImeComposing(event as KeyboardEvent) || event.key !== "Escape" || event.defaultPrevented) {
    return false;
  }
  if (!root || root.closest?.("[inert]") || root.getClientRects?.().length === 0) return false;
  const doc = root.ownerDocument;
  if (!options.allowEditable) {
    if (isEditableElementLike(event.target) || isEditableElementLike(doc?.activeElement)) {
      return false;
    }
  }
  const selector = options.overlaySelector ?? '[role="dialog"][aria-modal="true"], dialog[open]';
  if (doc) {
    for (const overlay of doc.querySelectorAll(selector)) {
      if (overlay.closest?.("[inert]") || overlay.getClientRects?.().length === 0) continue;
      return false;
    }
  }
  return true;
}

export interface RepoGroupedItems {
  repoRelPath: string;
  repoName: string;
  items: ReviewSelectableItem[];
}

export function groupItemsByRepo(items: readonly ReviewSelectableItem[]): RepoGroupedItems[] {
  const byRepo = new Map<string, RepoGroupedItems>();
  for (const item of items) {
    let group = byRepo.get(item.repoRelPath);
    if (!group) {
      group = {
        repoRelPath: item.repoRelPath,
        repoName: item.repoName,
        items: [],
      };
      byRepo.set(item.repoRelPath, group);
    }
    group.items.push(item);
  }
  return [...byRepo.values()];
}

export interface DeleteConfirmationSummary {
  totalCount: number;
  untrackedCount: number;
  trackedCount: number;
  riskKind: "untracked_only" | "tracked_only" | "mixed";
  groups: RepoGroupedItems[];
  showRepoGroups: boolean;
}

export function summarizeDeleteConfirmation(
  items: readonly ReviewSelectableItem[],
  isMultiRepoWorkspace: boolean,
): DeleteConfirmationSummary {
  let untrackedCount = 0;
  let trackedCount = 0;
  for (const item of items) {
    if (item.status === "untracked") untrackedCount += 1;
    else trackedCount += 1;
  }
  const riskKind: DeleteConfirmationSummary["riskKind"] =
    untrackedCount > 0 && trackedCount > 0
      ? "mixed"
      : untrackedCount > 0
        ? "untracked_only"
        : "tracked_only";
  const groups = groupItemsByRepo(items);
  return {
    totalCount: items.length,
    untrackedCount,
    trackedCount,
    riskKind,
    groups,
    showRepoGroups: isMultiRepoWorkspace || groups.length > 1,
  };
}

export interface DiscardConfirmationSummary {
  totalCount: number;
  partialStagedCount: number;
  groups: RepoGroupedItems[];
  showRepoGroups: boolean;
}

export function summarizeDiscardConfirmation(
  items: readonly ReviewSelectableItem[],
  isMultiRepoWorkspace: boolean,
): DiscardConfirmationSummary {
  let partialStagedCount = 0;
  for (const item of items) {
    if (item.hasStaged && item.hasUnstaged) partialStagedCount += 1;
  }
  const groups = groupItemsByRepo(items);
  return {
    totalCount: items.length,
    partialStagedCount,
    groups,
    showRepoGroups: isMultiRepoWorkspace || groups.length > 1,
  };
}
