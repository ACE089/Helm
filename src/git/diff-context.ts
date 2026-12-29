import type {
  GitDiffContextLines,
  GitDiffContextSource,
  GitDiffHunk,
  GitDiffLine,
  GitFileDiff,
  TreeFileDiff,
} from "../bridge/types";
import { computeFileGutterMarkers, type FileGutterMarker } from "./hunk-revert";

/** Maximum number of unchanged lines expanded per click to avoid massive DOM bursts. */
export const DIFF_CONTEXT_EXPAND_STEP = 200;

export interface DiffContextGap {
  /** Stable identifier within a single diff view (`${hunkIdx}:${oldStart}:${oldEnd}`). */
  key: string;
  /** Direction of expansion: file header expands upward from the first hunk; inner gaps expand downward. */
  direction: "up" | "down";
  oldStart: number;
  oldEnd: number;
  newStart: number;
  newEnd: number;
  count: number;
}

export interface DiffContextFetchRange {
  startLine: number;
  endLine: number;
}

export interface ResolvedDiffContextSource {
  source: GitDiffContextSource;
  expectedOldBlobOid: string | null;
}

function isTreeFileDiff(diff: GitFileDiff): diff is TreeFileDiff {
  return "baseTree" in diff && typeof (diff as TreeFileDiff).baseTree === "string" && (diff as TreeFileDiff).baseTree!.length > 0;
}

/**
 * Computes the unchanged gap immediately preceding `hunk`, anchored by old-side line numbers.
 * Returns null if there are no hidden lines or if hunk coordinates are inconsistent.
 */
export function computeDiffContextGap(
  hunk: GitDiffHunk,
  prevHunk: GitDiffHunk | null,
  hunkIdx: number,
): DiffContextGap | null {
  if (!prevHunk) {
    if (hunk.oldStart <= 1 || hunk.newStart <= 1) return null;
    const oldStart = 1;
    const oldEnd = hunk.oldStart - 1;
    const newStart = 1;
    const newEnd = hunk.newStart - 1;
    const oldLen = oldEnd - oldStart + 1;
    const newLen = newEnd - newStart + 1;
    if (oldLen <= 0 || oldLen !== newLen) return null;
    return {
      key: `${hunkIdx}:${oldStart}:${oldEnd}`,
      direction: "up",
      oldStart,
      oldEnd,
      newStart,
      newEnd,
      count: oldLen,
    };
  }

  const prevOldEnd =
    prevHunk.oldCount === 0 ? prevHunk.oldStart : prevHunk.oldStart + prevHunk.oldCount - 1;
  const prevNewEnd =
    prevHunk.newCount === 0 ? prevHunk.newStart : prevHunk.newStart + prevHunk.newCount - 1;

  const oldStart = prevOldEnd + 1;
  const oldEnd = hunk.oldStart - 1;
  const newStart = prevNewEnd + 1;
  const newEnd = hunk.newStart - 1;

  if (oldEnd < oldStart || newEnd < newStart) return null;
  const oldLen = oldEnd - oldStart + 1;
  const newLen = newEnd - newStart + 1;
  if (oldLen !== newLen) return null;

  return {
    key: `${hunkIdx}:${oldStart}:${oldEnd}`,
    direction: "down",
    oldStart,
    oldEnd,
    newStart,
    newEnd,
    count: oldLen,
  };
}

/**
 * Computes the next chunk of old-side line numbers to fetch when expanding `gap`.
 * Returns null when all lines in `gap` are already loaded.
 */
export function nextContextFetchRange(
  gap: DiffContextGap,
  loadedCount: number,
  step: number = DIFF_CONTEXT_EXPAND_STEP,
): DiffContextFetchRange | null {
  const clampedLoaded = Math.max(0, Math.min(gap.count, loadedCount));
  const remaining = gap.count - clampedLoaded;
  if (remaining <= 0) return null;

  const take = Math.min(remaining, Math.max(1, step));
  if (gap.direction === "up") {
    const endLine = gap.oldEnd - clampedLoaded;
    const startLine = endLine - take + 1;
    return { startLine, endLine };
  }
  const startLine = gap.oldStart + clampedLoaded;
  const endLine = startLine + take - 1;
  return { startLine, endLine };
}

/**
 * Merges a newly fetched chunk into previously loaded lines while preserving ascending file order.
 */
export function mergeContextChunk(
  gap: DiffContextGap,
  existing: readonly string[],
  fetched: readonly string[],
): string[] {
  return gap.direction === "up" ? [...fetched, ...existing] : [...existing, ...fetched];
}

/**
 * Validates that a backend context-lines response covers the exact requested 1-based range.
 * Rejecting short or shifted reads prevents line-number drift in the diff viewer.
 */
export function isValidContextLinesResponse(
  range: DiffContextFetchRange,
  res: Pick<GitDiffContextLines, "startLine" | "endLine" | "lines">,
): boolean {
  const expectedLen = range.endLine - range.startLine + 1;
  return (
    res.startLine === range.startLine &&
    res.endLine === range.endLine &&
    res.lines.length === expectedLen
  );
}

/**
 * Converts loaded old-side lines into `GitDiffLine[]` entries with exact old/new line numbers.
 */
export function buildExpandedContextLines(
  gap: DiffContextGap,
  loadedLines: readonly string[],
): GitDiffLine[] {
  if (loadedLines.length === 0) return [];
  const count = Math.min(gap.count, loadedLines.length);
  const startOffset = gap.direction === "up" ? gap.count - count : 0;
  const slice =
    gap.direction === "up" && loadedLines.length > count
      ? loadedLines.slice(loadedLines.length - count)
      : loadedLines.slice(0, count);

  return slice.map((text, idx) => ({
    type: "context",
    oldLine: gap.oldStart + startOffset + idx,
    newLine: gap.newStart + startOffset + idx,
    text,
  }));
}

/**
 * Resolves the restricted backend context source for a diff.
 * Historical / snapshot diffs never fall back to the live working tree.
 */
export function resolveDiffContextSource(
  diff: GitFileDiff | null,
  opts: {
    readOnlySnapshot: boolean;
    isUntracked: boolean;
    fileOldPath?: string | null;
    fallbackSource?: GitDiffContextSource | null;
  },
): ResolvedDiffContextSource | null {
  if (!diff || diff.isBinary || opts.isUntracked || diff.hunks.length === 0) {
    return null;
  }

  // Newly added files have no pre-image version.
  const hasPreImageHunk = diff.hunks.some((h) => h.oldStart > 0 || h.oldCount > 0);
  if (!hasPreImageHunk) return null;

  if (isTreeFileDiff(diff)) {
    return {
      source: {
        kind: "tree",
        baseTree: diff.baseTree!,
        oldPath: diff.oldPath ?? opts.fileOldPath ?? null,
      },
      expectedOldBlobOid: diff.oldBlobOid ?? null,
    };
  }

  if (opts.fallbackSource) {
    return {
      source: {
        ...opts.fallbackSource,
        oldPath: opts.fallbackSource.oldPath ?? diff.oldPath ?? opts.fileOldPath ?? null,
      },
      expectedOldBlobOid: diff.oldBlobOid ?? null,
    };
  }

  if (opts.readOnlySnapshot) {
    return null;
  }

  return {
    source: {
      kind: "workspace",
      staged: diff.staged,
      oldPath: diff.oldPath ?? opts.fileOldPath ?? null,
    },
    expectedOldBlobOid: diff.oldBlobOid ?? null,
  };
}

export interface GapExpansionState {
  /** Whether the fetched unchanged lines are currently visible. */
  expanded: boolean;
  /** Ordered lines loaded so far for this gap (in ascending file order). */
  lines: string[];
  loading: boolean;
  error: string | null;
}

export const EMPTY_GAP_STATE: GapExpansionState = {
  expanded: false,
  lines: [],
  loading: false,
  error: null,
};

export interface DiffContextFetcher {
  (
    range: DiffContextFetchRange,
  ): Promise<Pick<GitDiffContextLines, "startLine" | "endLine" | "lines">>;
}

/**
 * Pure async state controller for per-gap expand/collapse.
 * Tracks both session-level and per-gap cancellation tokens so collapsing a gap
 * while a "load more" request is in flight cancels that pending expansion, and
 * rejects short or shifted backend responses before merging.
 */
export function createDiffContextController({
  fetchLines,
  onChange,
  formatError = (err) => (err instanceof Error ? err.message : String(err)),
  invalidRangeMessage = "未改动代码行数与当前 Diff 不一致，请刷新 Diff",
  step = DIFF_CONTEXT_EXPAND_STEP,
}: {
  fetchLines: DiffContextFetcher | null;
  onChange: (gaps: Record<string, GapExpansionState>) => void;
  formatError?: (err: unknown) => string;
  invalidRangeMessage?: string;
  step?: number;
}) {
  let gaps: Record<string, GapExpansionState> = {};
  let disposed = false;
  const gapTokens = new Map<string, number>();

  const bumpGapToken = (gapKey: string): number => {
    const next = (gapTokens.get(gapKey) ?? 0) + 1;
    gapTokens.set(gapKey, next);
    return next;
  };

  const emit = (next: Record<string, GapExpansionState>) => {
    gaps = next;
    if (!disposed) onChange(gaps);
  };

  const expandGap = (gap: DiffContextGap): Promise<void> => {
    if (disposed || !fetchLines) return Promise.resolve();
    const current = gaps[gap.key] ?? EMPTY_GAP_STATE;
    if (current.loading) return Promise.resolve();

    // Re-open already loaded lines immediately when previously collapsed.
    if (!current.expanded && current.lines.length > 0 && !current.error) {
      bumpGapToken(gap.key);
      emit({
        ...gaps,
        [gap.key]: { ...current, expanded: true, error: null },
      });
      return Promise.resolve();
    }

    const range = nextContextFetchRange(gap, current.lines.length, step);
    if (!range) {
      bumpGapToken(gap.key);
      emit({
        ...gaps,
        [gap.key]: { ...current, expanded: true, error: null },
      });
      return Promise.resolve();
    }

    const token = bumpGapToken(gap.key);
    emit({
      ...gaps,
      [gap.key]: {
        expanded: current.expanded,
        lines: current.lines,
        loading: true,
        error: null,
      },
    });

    return fetchLines(range)
      .then((res) => {
        if (disposed || gapTokens.get(gap.key) !== token) return;
        const latest = gaps[gap.key] ?? EMPTY_GAP_STATE;
        if (!isValidContextLinesResponse(range, res)) {
          emit({
            ...gaps,
            [gap.key]: {
              ...latest,
              loading: false,
              error: invalidRangeMessage,
            },
          });
          return;
        }
        const merged = mergeContextChunk(gap, latest.lines, res.lines);
        emit({
          ...gaps,
          [gap.key]: {
            expanded: true,
            lines: merged,
            loading: false,
            error: null,
          },
        });
      })
      .catch((err) => {
        if (disposed || gapTokens.get(gap.key) !== token) return;
        const latest = gaps[gap.key] ?? EMPTY_GAP_STATE;
        emit({
          ...gaps,
          [gap.key]: {
            ...latest,
            loading: false,
            error: formatError(err),
          },
        });
      });
  };

  const collapseGap = (gapKey: string) => {
    if (disposed) return;
    // Invalidate any in-flight request for this gap so it cannot re-expand after collapsing.
    bumpGapToken(gapKey);
    const current = gaps[gapKey];
    if (!current || (!current.expanded && !current.loading && !current.error)) return;
    emit({
      ...gaps,
      [gapKey]: {
        ...current,
        expanded: false,
        loading: false,
        error: null,
      },
    });
  };

  const dispose = () => {
    disposed = true;
    gapTokens.clear();
  };

  return {
    expandGap,
    collapseGap,
    dispose,
    getGaps: () => gaps,
  };
}

export interface DiffChangeBlock {
  /** Zero-based index of this change block within its hunk. */
  blockIndex: number;
  /** Stable identifier (`${hunkIndex}:${blockIndex}`). */
  key: string;
  /** Exact `FileGutterMarker` compatible with `applyRevertHunk(fileTextLf, hunk, marker)`. */
  marker: FileGutterMarker;
  /** Contiguous `[lineStart, lineEnd)` range in `hunk.lines` (Unified view). */
  lineStart: number;
  lineEnd: number;
  /** Contiguous `[splitRowStart, splitRowEnd)` range in `buildSplitDiffRows(hunk)` (Split view). */
  splitRowStart: number;
  splitRowEnd: number;
}

/**
 * Partition a single Git diff hunk into its contiguous green/red change blocks
 * (`del*` + `add*` runs separated by context lines) with exact index mappings for
 * both Unified lines and Split rows, paired 1-to-1 with `FileGutterMarker` for
 * accurate per-block revert via `applyRevertHunk`.
 */
export function extractDiffChangeBlocks(
  hunk: GitDiffHunk,
  hunkIndex: number,
  isTruncated = false,
): DiffChangeBlock[] {
  const { markers } = computeFileGutterMarkers([hunk], isTruncated);
  const blocks: DiffChangeBlock[] = [];
  const { lines } = hunk;
  let i = 0;
  let splitRow = 0;
  let blockIndex = 0;

  while (i < lines.length) {
    if (lines[i].type === "context") {
      i += 1;
      splitRow += 1;
      continue;
    }

    const lineStart = i;
    const splitRowStart = splitRow;
    let delCount = 0;
    while (i < lines.length && lines[i].type === "del") {
      delCount += 1;
      i += 1;
    }
    let addCount = 0;
    while (i < lines.length && lines[i].type === "add") {
      addCount += 1;
      i += 1;
    }
    const lineEnd = i;
    splitRow += Math.max(delCount, addCount);

    const rawMarker = markers[blockIndex];
    if (!rawMarker) continue;
    blocks.push({
      blockIndex,
      key: `${hunkIndex}:${blockIndex}`,
      marker: { ...rawMarker, hunkIndex },
      lineStart,
      lineEnd,
      splitRowStart,
      splitRowEnd: splitRow,
    });
    blockIndex += 1;
  }

  return blocks;
}

/**
 * Update in-memory diff hunks after reverting a single `DiffChangeBlock` inside `hunks[hunkIdx]`.
 * Keeps remaining change blocks inside the same hunk and downstream hunks aligned for
 * subsequent inline edits or block reverts.
 */
export function applyRevertBlockToHunks(
  hunks: readonly GitDiffHunk[],
  hunkIdx: number,
  block: DiffChangeBlock,
): GitDiffHunk[] {
  const lineDelta = block.marker.oldLines.length - block.marker.newLines.length;
  const nextHunks: GitDiffHunk[] = [];

  for (let idx = 0; idx < hunks.length; idx += 1) {
    const hunk = hunks[idx];
    if (idx < hunkIdx) {
      nextHunks.push(hunk);
      continue;
    }
    if (idx > hunkIdx) {
      nextHunks.push({
        ...hunk,
        newStart:
          hunk.newCount === 0
            ? Math.max(0, hunk.newStart + lineDelta)
            : Math.max(1, hunk.newStart + lineDelta),
        lines: hunk.lines.map((line) =>
          line.newLine !== null
            ? { ...line, newLine: Math.max(1, line.newLine + lineDelta) }
            : line,
        ),
      });
      continue;
    }

    const nextLines: GitDiffLine[] = [];
    let restoredIdx = 0;
    for (let i = 0; i < hunk.lines.length; i += 1) {
      const line = hunk.lines[i];
      if (i < block.lineStart) {
        nextLines.push(line);
      } else if (i < block.lineEnd) {
        if (line.type === "del") {
          nextLines.push({
            type: "context",
            oldLine: line.oldLine,
            newLine: block.marker.newStartIndex + 1 + restoredIdx,
            text: line.text,
          });
          restoredIdx += 1;
        }
      } else {
        nextLines.push(
          line.newLine !== null
            ? { ...line, newLine: Math.max(1, line.newLine + lineDelta) }
            : line,
        );
      }
    }

    if (!nextLines.some((line) => line.type !== "context")) {
      continue;
    }

    const nextNewCount = Math.max(0, hunk.newCount + lineDelta);
    const firstNewLine = nextLines.find((line) => line.newLine !== null)?.newLine ?? null;
    const nextNewStart =
      nextNewCount === 0
        ? Math.max(0, hunk.newStart + (block.lineStart === 0 ? lineDelta : 0))
        : (firstNewLine ?? Math.max(1, hunk.newStart));

    nextHunks.push({
      ...hunk,
      newStart: nextNewStart,
      newCount: nextNewCount,
      lines: nextLines,
    });
  }

  return nextHunks;
}
