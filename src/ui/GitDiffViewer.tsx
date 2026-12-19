import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useApp } from "../app-store";
import { bridge } from "../bridge";
import type { GitDiffHunk, GitFileDiff, RepoFileChange, RepoSummary } from "../bridge/types";
import { formatDisplayPath } from "../git/path-format";
import { buildSplitDiffRows, type SplitDiffCell, type SplitDiffRow } from "../git/split-diff";
import {
  applyWordHighlightsToHtml,
  computeHunkWordDiffs,
  computeSplitWordDiffs,
  type TextRange,
} from "../git/word-diff";
import { msg } from "../locale";
import {
  attributeFileToTurns,
  attributeHunkToTurns,
  computeDiffFingerprint,
  computeHunkFingerprints,
  getFileReadStatus,
  isHunkRead,
  normalizeReviewPath,
  useReviewStore,
  type TurnAttribution,
  type TurnRecord,
} from "../review/store";
import {
  IconAlertCircle,
  IconArrowDown,
  IconArrowLeft,
  IconArrowUp,
  IconCheck,
  IconColumns,
  IconCopy,
  IconFileDiff,
  IconJumpToSource,
  IconList,
  IconMaximize,
  IconUndo,
  IconWrapText,
  IconX,
} from "./Icons";
import { FilePicker } from "./FilePicker";
import { FileTypeBadge } from "./FileTypeBadge";
import { gitStatusFileNameClass, gitStatusLabel, LineCounts } from "./ReviewVisuals";
import { SymbolMatchesPicker } from "./SymbolMatchesPicker";
import {
  highlightContainerClass,
  highlightDiffHunkLines,
  highlightSplitDiffRows,
} from "./syntax-highlight";
import { useCodeNavigation } from "./use-code-navigation";

const EMPTY_TURNS: TurnRecord[] = [];

export interface GitDiffViewerProps {
  cwd: string;
  repo: RepoSummary;
  file: RepoFileChange;
  isWide: boolean;
  showBackButton?: boolean;
  onBack?: () => void;
  onClose?: () => void;
  onJumpToFile?: (line?: number) => void;
  onOpenFullscreen?: () => void;
  onAfterMutate: () => void;
  tabId: string;
  /** Session key for review ledger lookups (provenance, read progress, hunk revert stack). */
  sessionKey?: string;
  /** Optional custom diff loader (historical turns or AI-only baseline). */
  loadDiff?: () => Promise<GitFileDiff | null>;
  /** Cache key that triggers reloading `loadDiff` when changed. */
  loadDiffKey?: string;
  /** True when viewing a historical turn snapshot (disables working-tree mutations). */
  readOnlySnapshot?: boolean;
  /** Callback when user clicks a provenance pill to jump back to originating chat turn. */
  onJumpToTurn?: (attrib: TurnAttribution) => void;
}

export interface InlineGitDiffPreviewProps {
  cwd: string;
  repo: RepoSummary;
  file: RepoFileChange;
  sessionKey?: string;
  loadDiff?: () => Promise<GitFileDiff | null>;
  loadDiffKey?: string;
  readOnlySnapshot?: boolean;
  onOpenFullDiff?: () => void;
  onJumpToFile?: (line?: number) => void;
  onJumpToTurn?: (attrib: TurnAttribution) => void;
}

function SplitCell({
  cell,
  html,
  wordRanges,
  wrap,
  navHunkIdx,
  navRowIdx,
  navSide,
  onJumpToLine,
  className = "",
}: {
  cell: SplitDiffCell<"context" | "del" | "add" | "empty">;
  html?: string | null;
  wordRanges?: TextRange[] | null;
  wrap: boolean;
  navHunkIdx?: number;
  navRowIdx?: number;
  navSide?: "left" | "right";
  onJumpToLine?: (line: number) => void;
  className?: string;
}) {
  const isDel = cell.kind === "del";
  const isAdd = cell.kind === "add";
  const isEmpty = cell.kind === "empty";

  const signColor = isDel ? "text-danger" : isAdd ? "text-ok" : "text-subtle";
  const rowTint = isDel
    ? "diff-row-del"
    : isAdd
      ? "diff-row-add"
      : isEmpty
        ? "bg-surface/40"
        : "";
  const barClass = isDel ? "diff-bar-del" : isAdd ? "diff-bar-add" : "";
  const wordClass = isDel ? "diff-word-del" : "diff-word-add";

  const renderedHtml = useMemo(() => {
    if (wordRanges && wordRanges.length > 0) {
      return applyWordHighlightsToHtml(html ?? null, cell.text, wordRanges, wordClass);
    }
    return html ?? null;
  }, [html, cell.text, wordRanges, wordClass]);

  const contentClass = `flex-1 select-text pr-2.5 pl-1 text-ink ${
    wrap ? "min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre"
  }`;

  return (
    <div
      className={`flex items-stretch ${
        wrap ? "min-w-0" : "min-h-[1.6em] min-w-full"
      } ${rowTint} ${className}`}
    >
      <div className={`shrink-0 ${wrap ? "" : "sticky left-0 z-10 bg-code-block"}`}>
        <div className={`flex h-full items-start ${wrap ? "" : rowTint}`}>
          <span aria-hidden="true" className={`w-[2.5px] shrink-0 self-stretch ${barClass}`} />
          <button
            type="button"
            disabled={!onJumpToLine || cell.lineNum === null}
            onClick={() => {
              if (onJumpToLine && cell.lineNum !== null) onJumpToLine(cell.lineNum);
            }}
            title={
              onJumpToLine && cell.lineNum !== null
                ? msg("跳转到第 {line} 行", { line: cell.lineNum })
                : undefined
            }
            className={`inline-flex h-[calc(var(--code-size)*1.6)] w-10 shrink-0 self-start select-none items-center justify-end px-1.5 text-right font-mono text-code-sm tabular-nums text-subtle disabled:opacity-100 ${
              onJumpToLine && cell.lineNum !== null ? "hover:text-blue" : ""
            }`}
          >
            {cell.lineNum ?? ""}
          </button>
          <span className={`w-4 shrink-0 self-start select-none text-center leading-[1.6] ${signColor}`}>
            {isDel ? "−" : isAdd ? "+" : " "}
          </span>
        </div>
      </div>
      {renderedHtml !== null ? (
        <span
          data-diff-code-line={cell.kind !== "empty" && navHunkIdx !== undefined ? "" : undefined}
          data-diff-hunk={navHunkIdx}
          data-diff-line={navRowIdx}
          data-diff-side={navSide}
          className={contentClass}
          dangerouslySetInnerHTML={{
            __html: renderedHtml.length > 0 ? renderedHtml : "\u200B",
          }}
        />
      ) : (
        <span
          data-diff-code-line={cell.kind !== "empty" && navHunkIdx !== undefined ? "" : undefined}
          data-diff-hunk={navHunkIdx}
          data-diff-line={navRowIdx}
          data-diff-side={navSide}
          className={contentClass}
        >
          {cell.text.length > 0 ? cell.text : "\u200B"}
        </span>
      )}
    </div>
  );
}

function SplitHunkPanes({
  rows,
  hunkIdx,
  highlighted,
  wordDiffs,
  hlClassName = "hljs",
  onJumpToLine,
}: {
  rows: SplitDiffRow[];
  hunkIdx: number;
  highlighted: { left: (string | null)[]; right: (string | null)[] } | null;
  wordDiffs: { left: (TextRange[] | null)[]; right: (TextRange[] | null)[] };
  hlClassName?: string;
  onJumpToLine?: (line: number) => void;
}) {
  const leftRef = useRef<HTMLDivElement>(null);
  const rightRef = useRef<HTMLDivElement>(null);
  const pending = useRef<{ left: number | null; right: number | null }>({
    left: null,
    right: null,
  });

  const syncScroll = (side: "left" | "right", source: HTMLDivElement) => {
    const expected = pending.current[side];
    pending.current[side] = null;
    if (expected !== null && expected === source.scrollLeft) return;
    const otherSide = side === "left" ? "right" : "left";
    const target = otherSide === "left" ? leftRef.current : rightRef.current;
    if (!target || target.scrollLeft === source.scrollLeft) return;
    const previous = target.scrollLeft;
    target.scrollLeft = source.scrollLeft;
    if (target.scrollLeft !== previous) pending.current[otherSide] = target.scrollLeft;
  };

  return (
    <div className={`${hlClassName} grid grid-cols-2 bg-code-block font-mono text-code leading-[1.6]`}>
      <div className="min-w-0 border-r border-line">
        <div
          ref={leftRef}
          className="overflow-x-auto"
          onScroll={(event) => syncScroll("left", event.currentTarget)}
        >
          <div className="w-max min-w-full">
            {rows.map((row, index) => (
              <SplitCell
                key={index}
                cell={row.left}
                html={highlighted?.left[index]}
                wordRanges={wordDiffs.left[index]}
                wrap={false}
                navHunkIdx={hunkIdx}
                navRowIdx={index}
                navSide="left"
                onJumpToLine={onJumpToLine}
              />
            ))}
          </div>
        </div>
      </div>
      <div
        ref={rightRef}
        className="min-w-0 overflow-x-auto"
        onScroll={(event) => syncScroll("right", event.currentTarget)}
      >
        <div className="w-max min-w-full">
          {rows.map((row, index) => (
            <SplitCell
              key={index}
              cell={row.right}
              html={highlighted?.right[index]}
              wordRanges={wordDiffs.right[index]}
              wrap={false}
              navHunkIdx={hunkIdx}
              navRowIdx={index}
              navSide="right"
              onJumpToLine={onJumpToLine}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

function UnifiedHunkRows({
  hunk,
  hunkIdx,
  highlighted,
  wordDiffs,
  wrap,
  hlClassName = "hljs",
  onJumpToLine,
}: {
  hunk: GitDiffHunk;
  hunkIdx: number;
  highlighted: (string | null)[] | null;
  wordDiffs: (TextRange[] | null)[];
  wrap: boolean;
  hlClassName?: string;
  onJumpToLine?: (line: number) => void;
}) {
  return (
    <div
      className={`${hlClassName} ${
        wrap ? "" : "overflow-x-auto"
      } bg-code-block font-mono text-code leading-[1.6]`}
    >
      <div className={wrap ? "min-w-0" : "w-max min-w-full"}>
        {hunk.lines.map((line, lineIdx) => {
          const isAdd = line.type === "add";
          const isDel = line.type === "del";
          const rowTint = isAdd ? "diff-row-add" : isDel ? "diff-row-del" : "";
          const barClass = isAdd ? "diff-bar-add" : isDel ? "diff-bar-del" : "";
          const sign = isAdd ? "+" : isDel ? "−" : " ";
          const signColor = isAdd ? "text-ok" : isDel ? "text-danger" : "text-subtle";
          const rawHtml = highlighted?.[lineIdx] ?? null;
          const ranges = wordDiffs[lineIdx];
          const htmlLine =
            ranges && ranges.length > 0
              ? applyWordHighlightsToHtml(
                  rawHtml,
                  line.text,
                  ranges,
                  isAdd ? "diff-word-add" : "diff-word-del",
                )
              : rawHtml;

          const jumpLine = line.newLine ?? line.oldLine ?? null;
          const textClass = `select-text pr-4 pl-1 text-ink ${
            wrap
              ? "min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]"
              : "whitespace-pre"
          }`;

          return (
            <div
              key={`${hunkIdx}-u-${lineIdx}`}
              className={`flex min-h-[1.6em] min-w-full items-stretch ${rowTint}`}
            >
              <div className={`shrink-0 ${wrap ? "" : "sticky left-0 z-10 bg-code-block"}`}>
                <div className={`flex h-full items-start ${wrap ? "" : rowTint}`}>
                  <span
                    aria-hidden="true"
                    className={`w-[2.5px] shrink-0 self-stretch ${barClass}`}
                  />
                  <span className="inline-flex h-[calc(var(--code-size)*1.6)] w-10 shrink-0 self-start select-none items-center justify-end px-1.5 text-right font-mono text-code-sm tabular-nums text-subtle">
                    {line.oldLine ?? ""}
                  </span>
                  <button
                    type="button"
                    disabled={!onJumpToLine || jumpLine === null}
                    onClick={() => {
                      if (onJumpToLine && jumpLine !== null) onJumpToLine(jumpLine);
                    }}
                    title={
                      onJumpToLine && jumpLine !== null
                        ? msg("跳转到第 {line} 行", { line: jumpLine })
                        : undefined
                    }
                    className={`inline-flex h-[calc(var(--code-size)*1.6)] w-10 shrink-0 self-start select-none items-center justify-end px-1.5 text-right font-mono text-code-sm tabular-nums text-subtle disabled:opacity-100 ${
                      onJumpToLine && jumpLine !== null ? "hover:text-blue" : ""
                    }`}
                  >
                    {line.newLine ?? ""}
                  </button>
                  <span className={`w-4 shrink-0 self-start select-none text-center leading-[1.6] ${signColor}`}>
                    {sign}
                  </span>
                </div>
              </div>
              {htmlLine !== null ? (
                <span
                  data-diff-code-line=""
                  data-diff-hunk={hunkIdx}
                  data-diff-line={lineIdx}
                  data-diff-side="unified"
                  className={textClass}
                  dangerouslySetInnerHTML={{
                    __html: htmlLine.length > 0 ? htmlLine : "\u200B",
                  }}
                />
              ) : (
                <span
                  data-diff-code-line=""
                  data-diff-hunk={hunkIdx}
                  data-diff-line={lineIdx}
                  data-diff-side="unified"
                  className={textClass}
                >
                  {line.text.length > 0 ? line.text : "\u200B"}
                </span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function HunkSeparatorStrip({
  hunk,
  prevHunk,
  sectionLabel,
  attributions,
  onJumpToTurn,
}: {
  hunk: GitDiffHunk;
  prevHunk: GitDiffHunk | null;
  sectionLabel: string;
  attributions: TurnAttribution[];
  onJumpToTurn: (attrib: TurnAttribution) => void;
}) {
  const hiddenLines = useMemo(() => {
    if (!prevHunk) return hunk.newStart > 1 ? hunk.newStart - 1 : 0;
    const prevEnd = prevHunk.newStart + Math.max(0, prevHunk.newCount - 1);
    return Math.max(0, hunk.newStart - prevEnd - 1);
  }, [hunk.newStart, prevHunk]);

  const shouldShow =
    hiddenLines > 0 || Boolean(prevHunk) || Boolean(sectionLabel) || attributions.length > 0;
  if (!shouldShow) return null;

  const contextLabel =
    hiddenLines > 0
      ? msg("已折叠 {count} 行未改动代码", { count: hiddenLines })
      : msg("第 {line} 行起", { line: hunk.newStart });

  return (
    <div
      className={`diff-separator flex min-h-[26px] items-center justify-between gap-2 px-3 py-1 text-ui-xs text-muted select-none ${
        !prevHunk ? "border-t-0" : ""
      }`}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <span className="shrink-0 tabular-nums text-muted">{contextLabel}</span>
        {sectionLabel && (
          <span className="min-w-0 truncate font-mono text-code-sm text-subtle">
            {sectionLabel}
          </span>
        )}
      </div>
      {attributions.length > 0 && (
        <span className="inline-flex shrink-0 items-center gap-1">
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
              className="inline-flex h-5 items-center rounded px-1.5 text-ui-xs text-muted transition-colors hover:bg-blue-soft hover:text-blue"
            >
              {msg("第 {turn} 轮快照", { turn: attrib.turnIndex + 1 })}
            </button>
          ))}
        </span>
      )}
    </div>
  );
}

function formatError(err: unknown): string {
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

function formatSectionHeading(heading: string): string {
  const trimmed = heading.trim();
  if (!trimmed) return "";
  if (trimmed === "新文件（未跟踪）" || trimmed === "新文件 (未跟踪)") return msg("新文件");
  return trimmed;
}

function buildRawDiffText(diff: GitFileDiff | null): string {
  if (!diff) return "";
  if (diff.rawSnippet.trim()) return diff.rawSnippet;
  if (diff.hunks.length === 0) return "";
  const parts: string[] = [];
  for (const hunk of diff.hunks) {
    if (hunk.header) parts.push(hunk.header);
    for (const line of hunk.lines) {
      const prefix = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
      parts.push(`${prefix}${line.text}`);
    }
  }
  return parts.join("\n");
}

export function InlineGitDiffPreview({
  cwd,
  repo,
  file,
  sessionKey,
  loadDiff,
  loadDiffKey,
  readOnlySnapshot = false,
  onOpenFullDiff,
  onJumpToFile,
  onJumpToTurn,
}: InlineGitDiffPreviewProps) {
  const { jumpToChatTurn } = useApp.getState();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [diffData, setDiffData] = useState<GitFileDiff | null>(null);
  const loadDiffRef = useRef(loadDiff);
  loadDiffRef.current = loadDiff;

  const isUntracked = file.status === "untracked";
  const normWsPath = useMemo(
    () => normalizeReviewPath(file.workspaceRelPath || file.path),
    [file.workspaceRelPath, file.path],
  );
  const sessionTurns =
    useReviewStore((s) => (sessionKey ? s.turnsBySession[sessionKey] : undefined)) ?? EMPTY_TURNS;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    const loader = loadDiffRef.current;
    const promise: Promise<GitFileDiff | null> = loader
      ? loader()
      : bridge.gitFileDiff(cwd, repo.relPath, file.path, file.staged, isUntracked);

    promise
      .then((res) => {
        if (cancelled) return;
        setDiffData(res);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setDiffData(null);
        setError(formatError(err));
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    cwd,
    repo.relPath,
    file.path,
    file.staged,
    file.status,
    file.additions,
    file.deletions,
    file.worktreeHash,
    isUntracked,
    loadDiffKey,
  ]);

  const handleTurnJump = (attrib: TurnAttribution) => {
    if (onJumpToTurn) {
      onJumpToTurn(attrib);
      return;
    }
    if (sessionKey) {
      void jumpToChatTurn({
        sessionKey: attrib.sessionKey,
        turnIndex: attrib.turnIndex,
        userItemId: attrib.userItemId,
        tabId: sessionKey,
      });
    }
  };

  const hlClassName = useMemo(
    () => highlightContainerClass({ filePath: file.path }),
    [file.path],
  );

  const hunksRender = useMemo(() => {
    if (!diffData || diffData.hunks.length === 0) return [];
    return diffData.hunks.map((hunk) => ({
      hunk,
      attributions:
        !readOnlySnapshot && sessionTurns.length > 0
          ? attributeHunkToTurns(normWsPath, hunk, sessionTurns)
          : [],
      highlighted: highlightDiffHunkLines(hunk.lines, file.path),
      wordDiffs: computeHunkWordDiffs(hunk.lines),
    }));
  }, [diffData, file.path, readOnlySnapshot, sessionTurns, normWsPath]);

  if (loading) {
    return (
      <div className="space-y-2 bg-code-block px-3 py-3" aria-busy="true">
        <div className="h-3 w-3/4 animate-pulse rounded bg-hover" />
        <div className="h-3 w-5/6 animate-pulse rounded bg-hover" />
        <div className="h-3 w-2/3 animate-pulse rounded bg-hover" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex items-start gap-2 bg-danger-soft/60 px-3 py-2.5 text-ui-sm text-danger">
        <IconAlertCircle size={14} className="mt-0.5 shrink-0" />
        <span className="min-w-0 break-words">{msg("读取 Diff 失败：{error}", { error })}</span>
      </div>
    );
  }

  if (diffData?.isBinary) {
    return (
      <div className="bg-code-block px-3 py-4 text-center text-ui-sm text-muted">
        {msg("二进制文件，不支持文本 Diff 预览")}
      </div>
    );
  }

  if (!diffData || hunksRender.length === 0) {
    return (
      <div className="bg-code-block px-3 py-4 text-center text-ui-sm text-muted">
        {msg("当前状态下暂无文本差异")}
      </div>
    );
  }

  return (
    <div className="overflow-hidden bg-code-block">
      <div className="max-h-[360px] overflow-auto">
        {hunksRender.map(({ hunk, attributions, highlighted, wordDiffs }, idx) => (
          <div key={`${hunk.oldStart}:${hunk.newStart}:${idx}`}>
            <HunkSeparatorStrip
              hunk={hunk}
              prevHunk={idx > 0 ? hunksRender[idx - 1].hunk : null}
              sectionLabel={formatSectionHeading(hunk.sectionHeading)}
              attributions={attributions}
              onJumpToTurn={handleTurnJump}
            />
            <UnifiedHunkRows
              hunk={hunk}
              hunkIdx={idx}
              highlighted={highlighted}
              wordDiffs={wordDiffs}
              wrap={false}
              hlClassName={hlClassName}
              onJumpToLine={onJumpToFile}
            />
          </div>
        ))}
      </div>

      {(diffData.isTruncated || onOpenFullDiff) && (
        <div className="flex items-center justify-between gap-2 border-t border-line bg-canvas px-3 py-1.5 text-ui-xs text-muted">
          <span>{diffData.isTruncated ? msg("Diff 内容超过预览上限，已截断") : msg("行内对比预览")}</span>
          {onOpenFullDiff && (
            <button
              type="button"
              onClick={onOpenFullDiff}
              className="font-medium text-ink-strong transition-colors hover:text-blue"
            >
              {msg("展开完整对比")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function GitDiffViewer({
  cwd,
  repo,
  file,
  isWide,
  showBackButton,
  onBack,
  onClose,
  onJumpToFile,
  onOpenFullscreen,
  onAfterMutate,
  tabId,
  sessionKey,
  loadDiff,
  loadDiffKey,
  readOnlySnapshot = false,
  onJumpToTurn,
}: GitDiffViewerProps) {
  const { showToast, setReviewDiffMode, setReviewDiffWrap, jumpToChatTurn } =
    useApp.getState();

  const effectiveSessionKey = sessionKey || tabId;
  const normWsPath = useMemo(
    () => normalizeReviewPath(file.workspaceRelPath || file.path),
    [file.workspaceRelPath, file.path],
  );

  const sessionTurns =
    useReviewStore((s) => s.turnsBySession[effectiveSessionKey]) ?? EMPTY_TURNS;
  const readEntry = useReviewStore(
    (s) => s.readProgressBySession[effectiveSessionKey]?.[normWsPath],
  );
  const diffMode = useApp((state) => state.workspace.reviewDiffMode);
  const diffWrap = useApp((state) => state.workspace.reviewDiffWrap);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [diffData, setDiffData] = useState<GitFileDiff | null>(null);
  const [copiedDiff, setCopiedDiff] = useState(false);
  const [activeHunkIdx, setActiveHunkIdx] = useState(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadDiffRef = useRef(loadDiff);
  loadDiffRef.current = loadDiff;
  const bodyScrollRef = useRef<HTMLDivElement>(null);
  const hunkRefs = useRef<(HTMLDivElement | null)[]>([]);

  const formatted = useMemo(() => formatDisplayPath(file.path), [file.path]);
  const wsSourcePath = useMemo(
    () =>
      file.workspaceRelPath ||
      (repo.relPath && repo.relPath !== "." ? `${repo.relPath}/${file.path}` : file.path),
    [file.workspaceRelPath, repo.relPath, file.path],
  );
  const hlClassName = useMemo(
    () => highlightContainerClass({ filePath: file.path }),
    [file.path],
  );
  const [fullFileLines, setFullFileLines] = useState<string[] | null>(null);
  const fullFileLoadedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  // Reset inline confirmations and hunk stepper whenever target changes.
  useEffect(() => {
    setConfirmDiscard(false);
    setActiveHunkIdx(0);
  }, [cwd, repo.relPath, file.path, file.staged, loadDiffKey]);

  const isUntracked = file.status === "untracked";
  const isDeleted = file.status === "deleted";
  const fullFileKey = `${cwd}::${wsSourcePath}::${file.worktreeHash ?? ""}::${file.additions ?? ""}::${file.deletions ?? ""}`;

  useEffect(() => {
    setFullFileLines(null);
    fullFileLoadedKeyRef.current = null;
  }, [fullFileKey]);

  const ensureFullFileLoaded = useCallback(() => {
    if (!cwd || !wsSourcePath || isDeleted || readOnlySnapshot || diffData?.isBinary) return;
    if (fullFileLoadedKeyRef.current === fullFileKey) return;
    fullFileLoadedKeyRef.current = fullFileKey;
    const targetKey = fullFileKey;
    void bridge
      .readWorkspaceFile(cwd, wsSourcePath)
      .then((res) => {
        if (fullFileLoadedKeyRef.current !== targetKey || res.content == null || res.isBinary) return;
        const normalized = res.content.replace(/\r\n?/g, "\n");
        const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
        setFullFileLines(trimmed.split("\n"));
      })
      .catch(() => {
        // Fall back silently to visible hunk lines.
      });
  }, [cwd, wsSourcePath, isDeleted, readOnlySnapshot, diffData?.isBinary, fullFileKey]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Meta" || event.key === "Control") {
        ensureFullFileLoaded();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [ensureFullFileLoaded]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    const loader = loadDiffRef.current;
    const promise: Promise<GitFileDiff | null> = loader
      ? loader()
      : bridge.gitFileDiff(cwd, repo.relPath, file.path, file.staged, isUntracked);

    promise
      .then((res) => {
        if (cancelled) return;
        setDiffData(res);
        setActiveHunkIdx(0);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setDiffData(null);
        setError(formatError(err));
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    cwd,
    repo.relPath,
    file.path,
    file.staged,
    file.status,
    file.additions,
    file.deletions,
    file.worktreeHash,
    isUntracked,
    loadDiffKey,
  ]);

  const runDiscard = async () => {
    if (mutating) return;
    setMutating(true);
    try {
      const res = await bridge.gitFileAction(
        cwd,
        repo.relPath,
        "discard",
        file.path,
        isUntracked,
      );
      setConfirmDiscard(false);
      if (res.ok) {
        showToast(res.message, "info");
        onAfterMutate();
      } else {
        showToast(res.message, "error");
      }
    } catch (err) {
      setConfirmDiscard(false);
      showToast(formatError(err), "error");
    } finally {
      setMutating(false);
    }
  };

  const handleJumpToTurn = (attrib: TurnAttribution) => {
    if (onJumpToTurn) {
      onJumpToTurn(attrib);
      return;
    }
    void jumpToChatTurn({
      sessionKey: attrib.sessionKey,
      turnIndex: attrib.turnIndex,
      userItemId: attrib.userItemId,
      tabId,
    });
  };

  const rawDiffText = useMemo(() => buildRawDiffText(diffData), [diffData]);

  const handleCopyDiff = async () => {
    if (!rawDiffText) return;
    try {
      await navigator.clipboard.writeText(rawDiffText);
      setCopiedDiff(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedDiff(false), 1400);
    } catch (err) {
      showToast(msg("复制失败：{error}", { error: formatError(err) }), "error");
    }
  };

  const additions = diffData ? diffData.additions : file.additions;
  const deletions = diffData ? diffData.deletions : file.deletions;
  const showSplit = isWide && diffMode === "split";

  const hunkFingerprints = useMemo(
    () => (diffData ? computeHunkFingerprints(diffData.hunks) : []),
    [diffData],
  );
  const diffFingerprint = useMemo(
    () => (diffData ? computeDiffFingerprint(diffData) : null),
    [diffData],
  );
  const fileReadStatus = useMemo(
    () =>
      getFileReadStatus(readEntry, {
        worktreeHash: file.worktreeHash,
        diffFingerprint,
        hunkFingerprints,
      }),
    [readEntry, file.worktreeHash, diffFingerprint, hunkFingerprints],
  );

  const fileProvenance = useMemo(
    () =>
      !readOnlySnapshot && sessionTurns.length > 0
        ? attributeFileToTurns(normWsPath, sessionTurns, diffData)
        : null,
    [readOnlySnapshot, sessionTurns, normWsPath, diffData],
  );

  const hunkRenderData = useMemo(() => {
    if (!diffData || diffData.hunks.length === 0) return [];
    return diffData.hunks.map((hunk, idx) => {
      const fp = hunkFingerprints[idx] ?? `hunk-${idx}`;
      const attributions =
        !readOnlySnapshot && sessionTurns.length > 0
          ? attributeHunkToTurns(normWsPath, hunk, sessionTurns)
          : [];
      if (showSplit) {
        const splitRows = buildSplitDiffRows(hunk);
        const splitHighlight = highlightSplitDiffRows(splitRows, file.path);
        const splitWordDiffs = computeSplitWordDiffs(splitRows);
        return {
          hunk,
          fp,
          attributions,
          splitRows,
          splitHighlight,
          splitWordDiffs,
          unifiedHighlight: null,
          unifiedWordDiffs: null,
        };
      }
      const unifiedHighlight = highlightDiffHunkLines(hunk.lines, file.path);
      const unifiedWordDiffs = computeHunkWordDiffs(hunk.lines);
      return {
        hunk,
        fp,
        attributions,
        splitRows: null,
        splitHighlight: null,
        splitWordDiffs: null,
        unifiedHighlight,
        unifiedWordDiffs,
      };
    });
  }, [
    diffData,
    showSplit,
    file.path,
    hunkFingerprints,
    readOnlySnapshot,
    sessionTurns,
    normWsPath,
  ]);

  const hunkCount = hunkRenderData.length;
  const clampedActiveHunk = hunkCount > 0 ? Math.min(activeHunkIdx, hunkCount - 1) : 0;

  const resolveDiffLineContext = useCallback(
    (lineEl: HTMLElement) => {
      const hunkIdx = Number(lineEl.dataset.diffHunk);
      const rowIdx = Number(lineEl.dataset.diffLine);
      const side = lineEl.dataset.diffSide;
      const entry = hunkRenderData[hunkIdx];
      if (!entry) return null;

      let lineText: string | undefined;
      let lineNumber: number | undefined;
      let isNewSide = true;
      if (side === "left" || side === "right") {
        const cell = entry.splitRows?.[rowIdx]?.[side];
        if (!cell || cell.kind === "empty") return null;
        lineText = cell.text;
        lineNumber = cell.lineNum ?? undefined;
        isNewSide = side === "right";
      } else {
        const line = entry.hunk.lines[rowIdx];
        if (!line) return null;
        lineText = line.text;
        lineNumber = (line.newLine ?? line.oldLine) ?? undefined;
        isNewSide = line.type !== "del";
      }

      if (
        isNewSide &&
        fullFileLines &&
        lineNumber !== undefined &&
        lineNumber >= 1 &&
        lineNumber <= fullFileLines.length &&
        fullFileLines[lineNumber - 1] === lineText
      ) {
        return {
          line: lineText,
          lines: fullFileLines,
          lineIndex: lineNumber - 1,
          lineNumber,
        };
      }

      const hunkLines = entry.hunk.lines
        .filter((l) => (isNewSide ? l.type !== "del" : l.type !== "add"))
        .map((l) => l.text);
      return {
        line: lineText,
        lines: fullFileLines ?? hunkLines,
        lineIndex: fullFileLines ? undefined : hunkLines.indexOf(lineText),
        lineNumber,
      };
    },
    [fullFileLines, hunkRenderData],
  );

  const codeNav = useCodeNavigation({
    cwd,
    tabId,
    sourcePath: wsSourcePath,
    containerRef: bodyScrollRef,
    lineSelector: "[data-diff-code-line]",
    resolveLineContext: resolveDiffLineContext,
    onModifierHoverStart: ensureFullFileLoaded,
  });

  const scrollToHunk = (idx: number) => {
    if (hunkCount === 0) return;
    const targetIdx = Math.max(0, Math.min(hunkCount - 1, idx));
    setActiveHunkIdx(targetIdx);
    const el = hunkRefs.current[targetIdx];
    el?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const handleBodyScroll = () => {
    codeNav.clearReferenceHover();
    const container = bodyScrollRef.current;
    if (!container || hunkCount <= 1) return;
    const containerTop = container.getBoundingClientRect().top;
    let current = 0;
    for (let i = 0; i < hunkCount; i += 1) {
      const el = hunkRefs.current[i];
      if (!el) continue;
      const top = el.getBoundingClientRect().top - containerTop;
      if (top <= 48) current = i;
      else break;
    }
    setActiveHunkIdx((prev) => (prev === current ? prev : current));
  };

  const dirMeta =
    repo.name && formatted.compactDir
      ? `${repo.name} · ${formatted.compactDir}`
      : formatted.compactDir || repo.name;

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-canvas">
      {/* Compact Single-Row Header */}
      <div className="shrink-0 border-b border-line bg-canvas px-3 py-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {showBackButton && onBack && (
              <button
                type="button"
                onClick={onBack}
                title={msg("返回文件列表")}
                aria-label={msg("返回文件列表")}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                <IconArrowLeft size={14} />
              </button>
            )}

            <FileTypeBadge fileName={file.path} />

            <span
              title={`${file.workspaceRelPath || file.path} · ${gitStatusLabel(file.status)}`}
              className={`shrink-0 truncate text-ui font-semibold ${gitStatusFileNameClass(file.status)}`}
            >
              {formatted.fileName}
            </span>

            {dirMeta && (
              <span
                title={file.workspaceRelPath}
                className="min-w-0 truncate text-ui-sm text-muted"
              >
                {dirMeta}
              </span>
            )}

            {file.staged && (
              <span className="shrink-0 rounded-[4px] bg-ok-soft px-1.5 py-px text-ui-xs font-medium text-ok">
                {msg("已暂存")}
              </span>
            )}

            {fileReadStatus === "stale_updated" && (
              <span
                title={msg("上次已读后文件有新改动")}
                className="inline-flex shrink-0 items-center gap-1 rounded-[4px] bg-warn-soft px-1.5 py-px text-ui-xs font-medium text-warn"
              >
                <span className="h-1.5 w-1.5 rounded-full bg-warn" />
                <span>{msg("已更新")}</span>
              </span>
            )}

            <LineCounts additions={additions} deletions={deletions} />

            {fileProvenance && fileProvenance.turns.length > 0 && (
              <span className="inline-flex shrink-0 items-center gap-0.5">
                {fileProvenance.turns.slice(-2).map((attrib) => (
                  <button
                    key={attrib.turnKey}
                    type="button"
                    onClick={() => handleJumpToTurn(attrib)}
                    title={
                      attrib.promptPreview
                        ? msg("第 {turn} 轮：{preview}（点击跳回对话）", {
                            turn: attrib.turnIndex + 1,
                            preview: attrib.promptPreview,
                          })
                        : msg("跳回第 {turn} 轮", { turn: attrib.turnIndex + 1 })
                    }
                    className="inline-flex h-5 items-center rounded px-1.5 text-ui-xs text-muted transition-colors hover:bg-blue-soft hover:text-blue"
                  >
                    {msg("第 {turn} 轮快照", { turn: attrib.turnIndex + 1 })}
                  </button>
                ))}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {hunkCount > 0 && (
              <div className="inline-flex items-center gap-0.5 pr-0.5">
                <span className="px-1 font-mono text-code-sm tabular-nums text-muted">
                  {clampedActiveHunk + 1}/{hunkCount}
                </span>
                <button
                  type="button"
                  disabled={clampedActiveHunk <= 0}
                  onClick={() => scrollToHunk(clampedActiveHunk - 1)}
                  title={msg("上一处改动")}
                  aria-label={msg("上一处改动")}
                  className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                >
                  <IconArrowUp size={12.5} />
                </button>
                <button
                  type="button"
                  disabled={clampedActiveHunk >= hunkCount - 1}
                  onClick={() => scrollToHunk(clampedActiveHunk + 1)}
                  title={msg("下一处改动")}
                  aria-label={msg("下一处改动")}
                  className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                >
                  <IconArrowDown size={12.5} />
                </button>
              </div>
            )}

            {isWide && (
              <div
                role="group"
                aria-label={msg("Diff 视图模式")}
                className="seg-track inline-flex h-6 items-center p-0.5"
              >
                <button
                  type="button"
                  onClick={() => setReviewDiffMode("unified")}
                  aria-pressed={diffMode === "unified"}
                  className={`inline-flex h-full items-center gap-1 rounded-[6px] px-2 text-ui-xs font-medium transition-colors ${
                    diffMode === "unified"
                      ? "seg-thumb text-ink-strong"
                      : "text-muted hover:text-ink"
                  }`}
                >
                  <IconList size={11} />
                  <span>{msg("统一")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setReviewDiffMode("split")}
                  aria-pressed={diffMode === "split"}
                  className={`inline-flex h-full items-center gap-1 rounded-[6px] px-2 text-ui-xs font-medium transition-colors ${
                    diffMode === "split"
                      ? "seg-thumb text-ink-strong"
                      : "text-muted hover:text-ink"
                  }`}
                >
                  <IconColumns size={11} />
                  <span>{msg("并排")}</span>
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={() => setReviewDiffWrap(!diffWrap)}
              aria-pressed={diffWrap}
              title={msg("自动换行")}
              aria-label={msg("自动换行")}
              className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-hover hover:text-ink ${
                diffWrap ? "bg-active text-ink-strong" : "text-muted"
              }`}
            >
              <IconWrapText size={13.5} />
            </button>

            {onJumpToFile && (
              <button
                type="button"
                disabled={isDeleted}
                onClick={() => onJumpToFile(diffData?.firstChangedLine || undefined)}
                title={isDeleted ? msg("文件已删除") : msg("跳转到源文件（在文件树中定位并打开）")}
                aria-label={msg("跳转到源文件")}
                className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                <IconJumpToSource size={13} />
              </button>
            )}

            <button
              type="button"
              disabled={!rawDiffText}
              onClick={() => void handleCopyDiff()}
              title={copiedDiff ? msg("已复制 Diff") : msg("复制 Diff")}
              aria-label={msg("复制 Diff")}
              className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              {copiedDiff ? (
                <IconCheck size={13} className="text-ok" />
              ) : (
                <IconCopy size={12.5} />
              )}
            </button>

            {!readOnlySnapshot && !file.staged && (
              <button
                type="button"
                disabled={mutating}
                onClick={() => setConfirmDiscard((prev) => !prev)}
                title={msg("还原此文件改动")}
                aria-label={msg("还原此文件改动")}
                aria-pressed={confirmDiscard}
                className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-hover ${
                  confirmDiscard ? "bg-danger-soft text-danger" : "text-muted hover:text-danger"
                }`}
              >
                <IconUndo size={13} />
              </button>
            )}

            {!isWide && onOpenFullscreen && (
              <button
                type="button"
                onClick={onOpenFullscreen}
                title={msg("全屏对比")}
                aria-label={msg("全屏对比")}
                className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                <IconMaximize size={13} />
              </button>
            )}

            {onClose && (
              <button
                type="button"
                onClick={onClose}
                title={msg("关闭 Diff (Esc)")}
                aria-label={msg("关闭 Diff")}
                className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                <IconX size={13.5} />
              </button>
            )}
          </div>
        </div>

        {!readOnlySnapshot && !file.staged && confirmDiscard && (
          <div className="mt-1.5 flex items-center justify-end gap-1.5 border-t border-line pt-1.5">
            <span className="text-ui-xs text-muted">{msg("确认还原当前文件的未暂存改动？")}</span>
            <button
              type="button"
              disabled={mutating}
              onClick={() => void runDiscard()}
              className="inline-flex h-6 items-center rounded-md bg-danger-soft px-2 text-ui-xs font-medium text-danger transition-colors hover:bg-danger/20"
            >
              {msg("确认还原")}
            </button>
            <button
              type="button"
              disabled={mutating}
              onClick={() => setConfirmDiscard(false)}
              className="inline-flex h-6 items-center rounded-md px-2 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              {msg("取消")}
            </button>
          </div>
        )}
      </div>

      {/* Unified Continuous Diff Body */}
      <div
        ref={bodyScrollRef}
        onScroll={handleBodyScroll}
        onMouseMove={codeNav.handleCodeMouseMove}
        onMouseDown={codeNav.handleCodeMouseDown}
        onClick={codeNav.handleCodeClick}
        onMouseLeave={codeNav.clearReferenceHover}
        className="min-h-0 flex-1 overflow-y-auto bg-code-block"
      >
        {loading ? (
          <div className="flex h-36 items-center justify-center gap-2 text-ui-sm text-muted">
            <span className="spinner !h-3.5 !w-3.5" />
            <span>{msg("正在加载 Diff…")}</span>
          </div>
        ) : error ? (
          <div className="m-3 flex items-start gap-2 rounded-lg bg-danger-soft p-3 text-ui-sm text-danger">
            <IconAlertCircle size={15} className="mt-0.5 shrink-0" />
            <span className="min-w-0 break-words">{msg("读取 Diff 失败：{error}", { error })}</span>
          </div>
        ) : diffData?.isBinary ? (
          <div className="flex flex-col items-center justify-center gap-2 py-12 text-center text-ui-sm text-muted">
            <IconFileDiff size={22} className="text-subtle" />
            <span>{msg("二进制文件，不支持文本 Diff 预览。")}</span>
          </div>
        ) : !diffData || hunkRenderData.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 py-12 text-center text-ui-sm text-muted">
            <IconFileDiff size={22} className="text-subtle" />
            <span>{msg("当前状态下暂无文本差异（文件可能为空或仅权限变化）。")}</span>
          </div>
        ) : (
          <div>
            {diffData.isTruncated && (
              <div className="border-b border-line bg-warn-soft/60 px-3 py-1.5 text-ui-xs text-warn">
                {msg("Diff 内容超过截断上限，仅展示前段内容。")}
              </div>
            )}

            {hunkRenderData.map(
              (
                {
                  hunk,
                  fp,
                  attributions,
                  splitRows,
                  splitHighlight,
                  splitWordDiffs,
                  unifiedHighlight,
                  unifiedWordDiffs,
                },
                hunkIdx,
              ) => {
                const sectionLabel = formatSectionHeading(hunk.sectionHeading);
                const hunkRead =
                  fileReadStatus !== "read" &&
                  isHunkRead(readEntry, fp, {
                    worktreeHash: file.worktreeHash,
                    diffFingerprint,
                  });

                return (
                  <div
                    key={`${hunk.header}-${hunkIdx}`}
                    ref={(el) => {
                      hunkRefs.current[hunkIdx] = el;
                    }}
                    className={
                      hunkRead ? "opacity-60 transition-opacity hover:opacity-95" : ""
                    }
                  >
                    <HunkSeparatorStrip
                      hunk={hunk}
                      prevHunk={hunkIdx > 0 ? hunkRenderData[hunkIdx - 1].hunk : null}
                      sectionLabel={sectionLabel}
                      attributions={attributions}
                      onJumpToTurn={handleJumpToTurn}
                    />

                    {showSplit && splitRows && splitWordDiffs ? (
                      diffWrap ? (
                        <div className={`${hlClassName} bg-code-block font-mono text-code leading-[1.6]`}>
                          {splitRows.map((row, rowIdx) => (
                            <div
                              key={rowIdx}
                              className="grid min-h-[1.6em] grid-cols-2"
                            >
                              <SplitCell
                                cell={row.left}
                                html={splitHighlight?.left[rowIdx]}
                                wordRanges={splitWordDiffs.left[rowIdx]}
                                wrap
                                navHunkIdx={hunkIdx}
                                navRowIdx={rowIdx}
                                navSide="left"
                                onJumpToLine={onJumpToFile}
                                className="border-r border-line"
                              />
                              <SplitCell
                                cell={row.right}
                                html={splitHighlight?.right[rowIdx]}
                                wordRanges={splitWordDiffs.right[rowIdx]}
                                wrap
                                navHunkIdx={hunkIdx}
                                navRowIdx={rowIdx}
                                navSide="right"
                                onJumpToLine={onJumpToFile}
                              />
                            </div>
                          ))}
                        </div>
                      ) : (
                        <SplitHunkPanes
                          rows={splitRows}
                          hunkIdx={hunkIdx}
                          highlighted={splitHighlight}
                          wordDiffs={splitWordDiffs}
                          hlClassName={hlClassName}
                          onJumpToLine={onJumpToFile}
                        />
                      )
                    ) : (
                      <UnifiedHunkRows
                        hunk={hunk}
                        hunkIdx={hunkIdx}
                        highlighted={unifiedHighlight}
                        wordDiffs={unifiedWordDiffs ?? []}
                        wrap={diffWrap}
                        hlClassName={hlClassName}
                        onJumpToLine={onJumpToFile}
                      />
                    )}
                  </div>
                );
              },
            )}
          </div>
        )}
      </div>

      {codeNav.filePicker && (
        <FilePicker
          cwd={cwd}
          tabId={tabId}
          choices={codeNav.filePicker.entries}
          onClose={() => codeNav.setFilePicker(null)}
          onChoose={(entry) => codeNav.chooseFileEntry(entry, codeNav.filePicker!.ref)}
        />
      )}
      {codeNav.symbolPicker && (
        <SymbolMatchesPicker
          symbol={codeNav.symbolPicker.symbol}
          ownerType={codeNav.symbolPicker.ownerType}
          mode={codeNav.symbolPicker.mode}
          matches={codeNav.symbolPicker.matches}
          onClose={() => codeNav.setSymbolPicker(null)}
          onChoose={codeNav.openSymbolMatch}
        />
      )}
    </div>
  );
}
