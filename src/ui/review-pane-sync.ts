export interface ReviewTarget {
  repoRelPath: string;
  filePath: string;
  staged: boolean;
  standalone?: boolean;
}

export interface VisibleTreeRepo {
  repo: { relPath: string };
  visibleFiles: ReadonlyArray<{
    path: string;
    file: { status: string; staged: boolean };
  }>;
}

export interface WidthSyncResult {
  selected?: ReviewTarget | null;
  focused?: ReviewTarget;
  inlineExpandedOrder?: string[];
  revealKey?: string;
}

export const reviewFileKey = (repoRelPath: string, filePath: string): string =>
  `${repoRelPath}::${filePath}`;

export const reorderInlineExpanded = (
  order: readonly string[],
  key: string,
  expanded: boolean,
): string[] => {
  const without = order.filter((entry) => entry !== key);
  return expanded ? [...without, key] : without;
};

export function findLatestVisibleTarget(
  inlineExpandedOrder: readonly string[],
  repoEntries: readonly VisibleTreeRepo[],
  collapsedRepos: Readonly<Record<string, boolean>>,
  collapsedUntrackedRepos: Readonly<Record<string, boolean>>,
): ReviewTarget | null {
  if (inlineExpandedOrder.length === 0) return null;
  const isMultiRepo = repoEntries.length > 1;

  for (let i = inlineExpandedOrder.length - 1; i >= 0; i -= 1) {
    const key = inlineExpandedOrder[i];
    for (const { repo, visibleFiles } of repoEntries) {
      const prefix = `${repo.relPath}::`;
      if (!key.startsWith(prefix)) continue;
      if (isMultiRepo && collapsedRepos[repo.relPath] === true) continue;
      const filePath = key.slice(prefix.length);
      const hideUntracked = collapsedUntrackedRepos[repo.relPath] === true;
      const hit = visibleFiles.find(
        (item) =>
          item.path === filePath &&
          item.file.status !== "conflicted" &&
          !(hideUntracked && item.file.status === "untracked"),
      );
      if (hit) {
        return { repoRelPath: repo.relPath, filePath, staged: hit.file.staged };
      }
    }
  }
  return null;
}

export function syncWidthChange(params: {
  isWide: boolean;
  selected: ReviewTarget | null;
  selectedExists: boolean;
  inlineExpandedOrder: readonly string[];
  suppressAutoPromote: boolean;
  repoEntries: readonly VisibleTreeRepo[];
  collapsedRepos: Readonly<Record<string, boolean>>;
  collapsedUntrackedRepos: Readonly<Record<string, boolean>>;
}): WidthSyncResult | null {
  const { isWide, selected, selectedExists, inlineExpandedOrder, suppressAutoPromote } = params;

  if (isWide) {
    if (selected && selectedExists) {
      return { revealKey: reviewFileKey(selected.repoRelPath, selected.filePath) };
    }
    const clearStale = selected ? { selected: null } : null;
    if (suppressAutoPromote) return clearStale;
    const target = findLatestVisibleTarget(
      inlineExpandedOrder,
      params.repoEntries,
      params.collapsedRepos,
      params.collapsedUntrackedRepos,
    );
    if (!target) return clearStale;
    return {
      selected: target,
      focused: target,
      revealKey: reviewFileKey(target.repoRelPath, target.filePath),
    };
  }

  if (!selected) return null;
  if (!selectedExists) return { selected: null };
  if (selected.standalone) return null;

  const key = reviewFileKey(selected.repoRelPath, selected.filePath);
  return {
    inlineExpandedOrder: reorderInlineExpanded(inlineExpandedOrder, key, true),
    selected: null,
    focused: selected,
    revealKey: key,
  };
}

/**
 * Minimal scrollTop delta to keep a file row and its expanded preview visible
 * within the list viewport without pushing the row header above the top edge.
 */
export function computeMinimalRevealDelta(params: {
  containerTop: number;
  containerHeight: number;
  rowTop: number;
  itemBottom: number;
}): number {
  if (params.containerHeight <= 0) return 0;
  const relRowTop = params.rowTop - params.containerTop;
  const relItemBottom = params.itemBottom - params.containerTop;
  if (relRowTop < 0) return relRowTop;
  if (relItemBottom > params.containerHeight) {
    return Math.min(relItemBottom - params.containerHeight, relRowTop);
  }
  return 0;
}
