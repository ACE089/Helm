import { useCallback, useMemo, useSyncExternalStore } from "react";
import { bridge } from "../bridge";
import type { GitDiffContextSource, GitDiffHunk, GitFileDiff } from "../bridge/types";
import {
  buildExpandedContextLines,
  computeDiffContextGap,
  createDiffContextController,
  DIFF_CONTEXT_EXPAND_STEP,
  EMPTY_GAP_STATE,
  resolveDiffContextSource,
  type DiffContextGap,
  type GapExpansionState,
} from "../git/diff-context";
import { buildSplitDiffRows } from "../git/split-diff";
import { msg } from "../locale";
import type { TurnAttribution } from "../review/store";
import { SplitDiffView, UnifiedDiffRows } from "./DiffRows";
import {
  IconAlertCircle,
  IconChevronDown,
  IconChevronsDownUp,
  IconChevronsUpDown,
  IconChevronUp,
  IconUndo,
} from "./Icons";
import { highlightContainerClass, highlightDiffHunkLines } from "./syntax-highlight";

export type { GapExpansionState };

function formatContextError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (
    err &&
    typeof err === "object" &&
    "message" in err &&
    typeof (err as { message?: unknown }).message === "string"
  ) {
    return (err as { message: string }).message;
  }
  return String(err);
}

// A hidden viewer disconnects its subscription but keeps its own expansion
// controller. A different source gets a new controller, isolating pending reads.
export function useDiffContextExpansion({
  cwd,
  repoRelPath,
  filePath,
  diffData,
  sessionKey,
  readOnlySnapshot,
  isUntracked,
  fileOldPath,
  fallbackSource,
}: {
  cwd: string;
  repoRelPath: string;
  filePath: string;
  diffData: GitFileDiff | null;
  sessionKey: string;
  readOnlySnapshot: boolean;
  isUntracked: boolean;
  fileOldPath?: string | null;
  fallbackSource?: GitDiffContextSource | null;
}) {
  const resolved = resolveDiffContextSource(diffData, {
    readOnlySnapshot, isUntracked, fileOldPath, fallbackSource,
  });
  const sourceKey = JSON.stringify(resolved);
  const controller = useMemo(() => {
    let notify: (() => void) | undefined;
    const state = createDiffContextController({
      fetchLines:
        resolved && cwd
          ? (range) =>
              bridge.gitDiffContextLines(
                cwd,
                repoRelPath,
                filePath,
                resolved.source,
                range.startLine,
                range.endLine,
                resolved.expectedOldBlobOid,
              )
          : null,
      onChange: () => notify?.(),
      formatError: formatContextError,
      invalidRangeMessage: msg("未改动代码行数与当前 Diff 不一致，请刷新 Diff"),
    });
    return {
      ...state,
      subscribe(listener: () => void) {
        notify = listener;
        return () => { notify = undefined; };
      },
    };
  }, [sessionKey, cwd, repoRelPath, filePath, sourceKey]);
  const gaps = useSyncExternalStore(controller.subscribe, controller.getGaps, controller.getGaps);

  const getGapState = useCallback(
    (gapKey: string): GapExpansionState => gaps[gapKey] ?? EMPTY_GAP_STATE,
    [gaps],
  );

  const resolveExpandedLine = useCallback(
    (gapKey: string, rowIdx: number, hunks: readonly GitDiffHunk[]) => {
      const state = gaps[gapKey];
      if (!state?.expanded || state.lines.length === 0) return null;
      for (let i = 0; i < hunks.length; i += 1) {
        const gap = computeDiffContextGap(hunks[i], i > 0 ? hunks[i - 1] : null, i);
        if (gap && gap.key === gapKey) {
          const built = buildExpandedContextLines(gap, state.lines);
          return built[rowIdx] ?? null;
        }
      }
      return null;
    },
    [gaps],
  );

  const expandedVersion = useMemo(
    () =>
      Object.entries(gaps)
        .filter(([, g]) => g.expanded)
        .map(([k, g]) => `${k}:${g.lines.length}`)
        .join("|"),
    [gaps],
  );

  return {
    canExpand: Boolean(resolved),
    getGapState,
    resolveExpandedLine,
    expandedVersion,
    expandGap: controller.expandGap,
    collapseGap: controller.collapseGap,
  };
}

function TurnAttributions({
  attributions,
  onJumpToTurn,
}: {
  attributions: TurnAttribution[];
  onJumpToTurn?: (attrib: TurnAttribution) => void;
}) {
  if (attributions.length === 0 || !onJumpToTurn) return null;
  return (
    <span className="inline-flex shrink-0 items-center gap-1 pr-2.5">
      {attributions.slice(0, 2).map((attrib) => (
        <button
          key={attrib.turnKey}
          type="button"
          onClick={() => onJumpToTurn(attrib)}
          title={
            attrib.promptPreview
              ? msg("第 {turn} 轮：{preview}（点击跳回对话）", {
                  turn: attrib.turnIndex + 1,
                  preview: attrib.promptPreview,
                })
              : msg("跳回第 {turn} 轮", { turn: attrib.turnIndex + 1 })
          }
          className="inline-flex h-5 items-center rounded px-1.5 text-ui-xs text-muted transition-colors hover:bg-blue-soft hover:text-blue focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60"
        >
          {msg("第 {turn} 轮快照", { turn: attrib.turnIndex + 1 })}
        </button>
      ))}
    </span>
  );
}

function ContextControlBar({
  direction,
  icon,
  label,
  sectionLabel,
  loading,
  interactive,
  title,
  expanded,
  onClick,
  trailing,
  borderTop = true,
  borderBottom = true,
  attributions,
  onJumpToTurn,
}: {
  direction?: "up" | "down";
  icon: React.ReactNode;
  label: string;
  sectionLabel?: string;
  loading?: boolean;
  interactive: boolean;
  title?: string;
  expanded?: boolean;
  onClick?: () => void;
  trailing?: React.ReactNode;
  borderTop?: boolean;
  borderBottom?: boolean;
  attributions?: TurnAttribution[];
  onJumpToTurn?: (attrib: TurnAttribution) => void;
}) {
  const borderClass = `${borderTop ? "" : "!border-t-0"} ${borderBottom ? "" : "!border-b-0"}`;

  const innerContent = (
    <>
      <span
        aria-hidden="true"
        className="flex h-4 w-4 shrink-0 items-center justify-center text-subtle transition-colors group-hover/ctx:text-blue"
      >
        {loading ? <span className="spinner !h-3 !w-3" /> : icon}
      </span>
      <span className="shrink-0 tabular-nums">{label}</span>
      {sectionLabel && (
        <span
          title={sectionLabel}
          className="min-w-0 truncate font-mono text-code-sm text-subtle"
        >
          {sectionLabel}
        </span>
      )}
      {direction && interactive && !loading && (
        <span className="sr-only">
          {direction === "up" ? msg("向上展开") : msg("向下展开")}
        </span>
      )}
    </>
  );

  return (
    <div
      className={`diff-separator flex min-h-[26px] items-center justify-between gap-2 select-none ${borderClass}`}
    >
      {interactive && onClick ? (
        <button
          type="button"
          onClick={onClick}
          disabled={loading}
          aria-expanded={expanded}
          aria-busy={loading || undefined}
          title={title}
          className="group/ctx diff-separator-btn flex min-h-[26px] min-w-0 flex-1 items-center gap-2 px-3 py-1 text-left text-ui-xs text-muted transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-blue/65 disabled:cursor-wait"
        >
          {innerContent}
        </button>
      ) : (
        <div
          title={title}
          className="flex min-h-[26px] min-w-0 flex-1 items-center gap-2 px-3 py-1 text-ui-xs text-muted"
        >
          {innerContent}
        </div>
      )}
      {trailing}
      {attributions && attributions.length > 0 && (
        <TurnAttributions attributions={attributions} onJumpToTurn={onJumpToTurn} />
      )}
    </div>
  );
}

/**
 * Shared hunk separator and expandable unchanged-context block used by
 * `GitDiffViewer` (unified & split), `InlineGitDiffPreview`, and `FlatReviewFilesView`.
 */
export function DiffContextBlock({
  hunk,
  prevHunk,
  hunkIdx,
  filePath,
  sectionLabel,
  attributions,
  onJumpToTurn,
  mode = "unified",
  gutterMode = "dual",
  wrap = false,
  onJumpToLine,
  canExpand,
  gapState,
  onExpand,
  onCollapse,
  onRevertHunk,
  revertingHunk = false,
}: {
  hunk: GitDiffHunk;
  prevHunk: GitDiffHunk | null;
  hunkIdx: number;
  filePath: string;
  sectionLabel: string;
  attributions: TurnAttribution[];
  onJumpToTurn?: (attrib: TurnAttribution) => void;
  mode?: "unified" | "split";
  gutterMode?: "dual" | "single";
  wrap?: boolean;
  onJumpToLine?: (line: number) => void;
  canExpand: boolean;
  gapState: GapExpansionState;
  onExpand: (gap: DiffContextGap) => void;
  onCollapse: (gapKey: string) => void;
  onRevertHunk?: () => void;
  revertingHunk?: boolean;
}) {
  const gap = useMemo(
    () => computeDiffContextGap(hunk, prevHunk, hunkIdx),
    [hunk, prevHunk, hunkIdx],
  );

  const expandedLines = useMemo(
    () =>
      gap && gapState.expanded && gapState.lines.length > 0
        ? buildExpandedContextLines(gap, gapState.lines)
        : null,
    [gap, gapState.expanded, gapState.lines],
  );

  const hlClassName = useMemo(() => highlightContainerClass({ filePath }), [filePath]);
  const highlighted = useMemo(
    () => (expandedLines ? highlightDiffHunkLines(expandedLines, filePath) : null),
    [expandedLines, filePath],
  );
  const splitRows = useMemo(
    () => (mode === "split" && expandedLines ? buildSplitDiffRows({ lines: expandedLines }) : null),
    [mode, expandedLines],
  );

  // Preserve previous fallback behavior for inconsistent / non-expandable headers.
  const fallbackHidden = useMemo(() => {
    if (gap) return gap.count;
    if (!prevHunk) return hunk.newStart > 1 ? hunk.newStart - 1 : 0;
    const prevEnd = prevHunk.newStart + Math.max(0, prevHunk.newCount - 1);
    return Math.max(0, hunk.newStart - prevEnd - 1);
  }, [gap, hunk.newStart, prevHunk]);

  const shouldShow =
    Boolean(gap) ||
    fallbackHidden > 0 ||
    Boolean(prevHunk) ||
    Boolean(sectionLabel) ||
    attributions.length > 0 ||
    Boolean(onRevertHunk);
  if (!shouldShow) return null;

  const isHeader = !prevHunk;

  const revertButton = onRevertHunk ? (
    <button
      type="button"
      disabled={revertingHunk}
      onClick={(event) => {
        event.stopPropagation();
        onRevertHunk();
      }}
      title={msg("还原此改动块")}
      aria-label={msg("还原此改动块")}
      className="mr-1.5 inline-flex h-5 shrink-0 items-center gap-1 rounded px-1.5 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-danger focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60 disabled:opacity-40"
    >
      <IconUndo size={11.5} />
      <span>{msg("还原此块")}</span>
    </button>
  ) : null;

  // Expanded view
  if (gap && expandedLines) {
    const remaining = Math.max(0, gap.count - expandedLines.length);

    const collapseButton = (
      <button
        type="button"
        onClick={() => onCollapse(gap.key)}
        title={msg("收起 {count} 行未改动代码", { count: expandedLines.length })}
        aria-label={msg("收起 {count} 行未改动代码", { count: expandedLines.length })}
        className="mr-2 inline-flex h-5 shrink-0 items-center gap-1 rounded px-1.5 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60"
      >
        <IconChevronsDownUp size={11.5} />
        <span>{msg("收起")}</span>
      </button>
    );

    const errorBanner = gapState.error ? (
      <div className="flex items-center gap-1.5 border-t border-line bg-danger-soft/50 px-3 py-1 text-ui-xs text-danger">
        <IconAlertCircle size={12} className="shrink-0" />
        <span className="min-w-0 truncate">
          {msg("无法读取未改动代码：{error}", { error: gapState.error })}
        </span>
      </div>
    ) : null;

    const linesElement =
      mode === "split" && splitRows ? (
        <SplitDiffView
          rows={splitRows}
          highlighted={highlighted ? { left: highlighted, right: highlighted } : null}
          wrap={wrap}
          navContextKey={gap.key}
          hlClassName={hlClassName}
          bgClass="diff-context-expanded"
          gutterBgClass="diff-context-gutter"
          textColorClass="text-ink/90"
          isContext
          onJumpToLine={onJumpToLine}
        />
      ) : (
        <UnifiedDiffRows
          lines={expandedLines}
          highlighted={highlighted}
          wrap={wrap}
          gutterMode={gutterMode}
          navContextKey={gap.key}
          hlClassName={hlClassName}
          bgClass="diff-context-expanded"
          gutterBgClass="diff-context-gutter"
          textColorClass="text-ink/90"
          isContext
          onJumpToLine={onJumpToLine}
        />
      );

    if (remaining === 0) {
      return (
        <div>
          <ContextControlBar
            icon={<IconChevronsDownUp size={12.5} />}
            label={msg("已展开 {count} 行未改动代码", { count: expandedLines.length })}
            sectionLabel={sectionLabel}
            interactive
            expanded
            onClick={() => onCollapse(gap.key)}
            title={msg("收起 {count} 行未改动代码", { count: expandedLines.length })}
            trailing={revertButton}
            borderTop={!isHeader}
            attributions={attributions}
            onJumpToTurn={onJumpToTurn}
          />
          {linesElement}
          {errorBanner}
        </div>
      );
    }

    if (gap.direction === "up") {
      return (
        <div>
          <ContextControlBar
            direction="up"
            icon={<IconChevronUp size={13} />}
            label={
              gapState.loading
                ? msg("正在展开未改动代码…")
                : msg("还有 {count} 行未改动代码，向上展开", { count: remaining })
            }
            sectionLabel={sectionLabel}
            loading={gapState.loading}
            interactive={canExpand}
            expanded={false}
            onClick={() => onExpand(gap)}
            title={msg("展开 {count} 行未改动代码", {
              count: Math.min(remaining, DIFF_CONTEXT_EXPAND_STEP),
            })}
            trailing={
              <span className="inline-flex shrink-0 items-center">
                {collapseButton}
                {revertButton}
              </span>
            }
            borderTop={!isHeader}
            attributions={attributions}
            onJumpToTurn={onJumpToTurn}
          />
          {errorBanner}
          {linesElement}
        </div>
      );
    }

    return (
      <div>
        <ContextControlBar
          icon={<IconChevronsDownUp size={12.5} />}
          label={msg("已展开 {count} 行未改动代码", { count: expandedLines.length })}
          interactive
          expanded
          onClick={() => onCollapse(gap.key)}
          title={msg("收起 {count} 行未改动代码", { count: expandedLines.length })}
          borderTop={!isHeader}
          attributions={attributions}
          onJumpToTurn={onJumpToTurn}
        />
        {linesElement}
        <ContextControlBar
          direction="down"
          icon={<IconChevronDown size={13} />}
          label={
            gapState.loading
              ? msg("正在展开未改动代码…")
              : msg("还有 {count} 行未改动代码，继续展开", { count: remaining })
          }
          sectionLabel={sectionLabel}
          loading={gapState.loading}
          interactive={canExpand}
          expanded={false}
          onClick={() => onExpand(gap)}
          title={msg("展开 {count} 行未改动代码", {
            count: Math.min(remaining, DIFF_CONTEXT_EXPAND_STEP),
          })}
          trailing={
            <span className="inline-flex shrink-0 items-center">
              {collapseButton}
              {revertButton}
            </span>
          }
        />
        {errorBanner}
      </div>
    );
  }

  // Collapsed view (or non-gap separator)
  const isExpandable = Boolean(gap && canExpand);
  const label =
    gap && gapState.loading
      ? msg("正在展开未改动代码…")
      : fallbackHidden > 0
        ? msg("已折叠 {count} 行未改动代码", { count: fallbackHidden })
        : msg("第 {line} 行起", { line: hunk.newStart });

  const title = isExpandable
    ? msg("展开 {count} 行未改动代码", {
        count: Math.min(gap!.count, DIFF_CONTEXT_EXPAND_STEP),
      })
    : gap && !canExpand
      ? msg("当前版本上下文不可用")
      : undefined;

  return (
    <div>
      <ContextControlBar
        direction={gap?.direction}
        icon={<IconChevronsUpDown size={12.5} />}
        label={label}
        sectionLabel={sectionLabel}
        loading={Boolean(gap && gapState.loading)}
        interactive={isExpandable}
        expanded={isExpandable ? false : undefined}
        onClick={isExpandable && gap ? () => onExpand(gap) : undefined}
        title={title}
        trailing={revertButton}
        borderTop={!isHeader}
        attributions={attributions}
        onJumpToTurn={onJumpToTurn}
      />
      {gap && gapState.error && (
        <div className="flex items-center gap-1.5 border-b border-line bg-danger-soft/50 px-3 py-1 text-ui-xs text-danger">
          <IconAlertCircle size={12} className="shrink-0" />
          <span className="min-w-0 truncate">
            {msg("无法读取未改动代码：{error}", { error: gapState.error })}
          </span>
        </div>
      )}
    </div>
  );
}
