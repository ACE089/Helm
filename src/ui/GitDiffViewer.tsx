import { useEffect, useMemo, useRef, useState } from "react";
import { useApp } from "../app-store";
import { bridge } from "../bridge";
import type { GitDiffHunk, GitFileDiff, RepoFileChange, RepoSummary } from "../bridge/types";
import { formatDisplayPath } from "../git/path-format";
import { buildSplitDiffRows, type SplitDiffCell, type SplitDiffRow } from "../git/split-diff";
import {
  attributeFileToTurns,
  attributeHunkToTurns,
  buildRevertHunkPatch,
  computeDiffFingerprint,
  computeHunkFingerprints,
  getFileReadStatus,
  isHunkRead,
  normalizeReviewPath,
  useReviewStore,
  type HunkOverlapInfo,
  type HunkRevertRecord,
  type TurnAttribution,
  type TurnRecord,
} from "../review/store";
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconArrowLeft,
  IconCheck,
  IconCheckCircle,
  IconCircle,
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
import { highlightDiffHunkLines, highlightSplitDiffRows } from "./syntax-highlight";

const EMPTY_TURNS: TurnRecord[] = [];
const EMPTY_REVERTS: HunkRevertRecord[] = [];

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
  /** Optional custom diff loader (historical turns, AI-only baseline, since-last-review). */
  loadDiff?: () => Promise<GitFileDiff | null>;
  /** Cache key that triggers reloading `loadDiff` when changed. */
  loadDiffKey?: string;
  /** True when viewing a historical turn snapshot (disables working-tree mutations). */
  readOnlySnapshot?: boolean;
  /** Source turn index when viewing a specific historical turn. */
  sourceTurnIndex?: number | null;
  /** Callback when user clicks a provenance pill to jump back to originating chat turn. */
  onJumpToTurn?: (attrib: TurnAttribution) => void;
}

function SplitCell({
  cell,
  html,
  wrap,
  className = "",
}: {
  cell: SplitDiffCell<"context" | "del" | "add" | "empty">;
  html?: string | null;
  wrap: boolean;
  className?: string;
}) {
  const signColor =
    cell.kind === "del" ? "text-danger" : cell.kind === "add" ? "text-ok" : "text-subtle";
  const background =
    cell.kind === "del"
      ? "bg-danger/10"
      : cell.kind === "add"
        ? "bg-ok/10"
        : cell.kind === "empty"
          ? "bg-surface/45"
          : "";
  const contentClass = `flex-1 select-text pr-2 text-ink ${
    wrap ? "min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre"
  }`;

  return (
    <div
      className={`flex ${
        wrap ? "min-w-0" : "h-[19px] min-w-full border-b border-line/35 last:border-b-0"
      } ${background} ${className}`}
    >
      <div className={`shrink-0 ${wrap ? "" : "sticky left-0 z-10 bg-canvas"}`}>
        <div className={`flex h-full ${wrap ? "" : background}`}>
          <span className="w-10 shrink-0 select-none border-r border-line/40 px-1.5 text-right text-[10.5px] tabular-nums text-subtle">
            {cell.lineNum ?? ""}
          </span>
          <span className={`w-4 shrink-0 select-none text-center ${signColor}`}>
            {cell.kind === "del" ? "−" : cell.kind === "add" ? "+" : " "}
          </span>
        </div>
      </div>
      {html !== undefined && html !== null ? (
        <span
          className={contentClass}
          dangerouslySetInnerHTML={{ __html: html.length > 0 ? html : "\u200B" }}
        />
      ) : (
        <span className={contentClass}>{cell.text.length > 0 ? cell.text : "\u200B"}</span>
      )}
    </div>
  );
}

function SplitHunkPanes({
  rows,
  highlighted,
}: {
  rows: SplitDiffRow[];
  highlighted: { left: (string | null)[]; right: (string | null)[] } | null;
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
    <div className="hljs grid grid-cols-2 bg-canvas font-mono text-[11.5px] leading-[1.6]">
      <div className="min-w-0 border-r border-line/70">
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
                wrap={false}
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
              wrap={false}
            />
          ))}
        </div>
      </div>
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
  if (trimmed === "新文件（未跟踪）" || trimmed === "新文件 (未跟踪)") return "新文件";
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
  sourceTurnIndex = null,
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
  const allSessionReverts =
    useReviewStore((s) => s.hunkRevertsBySession[effectiveSessionKey]) ?? EMPTY_REVERTS;
  const fileRevertStack = useMemo(
    () =>
      allSessionReverts.filter(
        (r) => normalizeReviewPath(r.workspaceRelPath) === normWsPath,
      ),
    [allSessionReverts, normWsPath],
  );

  const diffMode = useApp((state) => state.workspace.reviewDiffMode);
  const diffWrap = useApp((state) => state.workspace.reviewDiffWrap);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [diffData, setDiffData] = useState<GitFileDiff | null>(null);
  const [copiedDiff, setCopiedDiff] = useState(false);
  const [localReloadSeq, setLocalReloadSeq] = useState(0);
  const [confirmRevertHunkIdx, setConfirmRevertHunkIdx] = useState<number | null>(null);
  const [hunkOverlapWarning, setHunkOverlapWarning] = useState<HunkOverlapInfo | null>(null);
  const [revertingHunkIdx, setRevertingHunkIdx] = useState<number | null>(null);
  const [undoingRevert, setUndoingRevert] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadDiffRef = useRef(loadDiff);
  loadDiffRef.current = loadDiff;

  const formatted = useMemo(() => formatDisplayPath(file.path), [file.path]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  // Reset inline confirmations whenever target changes.
  useEffect(() => {
    setConfirmDiscard(false);
    setConfirmRevertHunkIdx(null);
    setHunkOverlapWarning(null);
  }, [cwd, repo.relPath, file.path, file.staged, loadDiffKey]);

  const isUntracked = file.status === "untracked";
  const isDeleted = file.status === "deleted";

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
    localReloadSeq,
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

  const handleStartHunkRevert = (hunkIdx: number, hunk: GitDiffHunk) => {
    if (confirmRevertHunkIdx === hunkIdx) {
      setConfirmRevertHunkIdx(null);
      setHunkOverlapWarning(null);
      return;
    }
    const overlap = useReviewStore.getState().checkHunkOverlap({
      sessionKey: effectiveSessionKey,
      workspaceRelPath: normWsPath,
      hunk,
      sourceTurnIndex,
    });
    setConfirmRevertHunkIdx(hunkIdx);
    setHunkOverlapWarning(overlap);
  };

  const handleConfirmHunkRevert = async (hunkIdx: number, hunk: GitDiffHunk) => {
    if (revertingHunkIdx !== null) return;
    setRevertingHunkIdx(hunkIdx);
    try {
      const { result } = await useReviewStore.getState().revertHunk({
        sessionKey: effectiveSessionKey,
        cwd,
        repoRelPath: repo.relPath,
        workspaceRelPath: normWsPath,
        hunk,
      });
      setConfirmRevertHunkIdx(null);
      setHunkOverlapWarning(null);
      if (result.ok) {
        showToast("已回滚该代码块", "info");
        setLocalReloadSeq((v) => v + 1);
        onAfterMutate();
      } else {
        showToast(result.message || "按块回滚失败", "error");
      }
    } catch (err) {
      showToast(`按块回滚失败：${formatError(err)}`, "error");
    } finally {
      setRevertingHunkIdx(null);
    }
  };

  const handleUndoHunkRevert = async () => {
    if (undoingRevert || fileRevertStack.length === 0) return;
    setUndoingRevert(true);
    try {
      const { result } = await useReviewStore
        .getState()
        .undoLastHunkRevert(effectiveSessionKey, normWsPath);
      if (result.ok) {
        showToast("已撤销块回滚", "info");
        setLocalReloadSeq((v) => v + 1);
        onAfterMutate();
      } else {
        showToast(result.message || "撤销回滚失败", "error");
      }
    } catch (err) {
      showToast(`撤销回滚失败：${formatError(err)}`, "error");
    } finally {
      setUndoingRevert(false);
    }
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
      showToast(`复制失败：${formatError(err)}`, "error");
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

  const handleToggleFileRead = () => {
    useReviewStore.getState().toggleFileRead({
      sessionKey: effectiveSessionKey,
      workspaceRelPath: normWsPath,
      worktreeHash: file.worktreeHash,
      diffFingerprint,
      hunkFingerprints,
    });
  };

  const handleToggleHunkRead = (fp: string) => {
    useReviewStore.getState().toggleHunkRead({
      sessionKey: effectiveSessionKey,
      workspaceRelPath: normWsPath,
      hunkFingerprint: fp,
      worktreeHash: file.worktreeHash,
      diffFingerprint,
      allHunkFingerprints: hunkFingerprints,
    });
  };

  const hunkRenderData = useMemo(() => {
    if (!diffData || diffData.hunks.length === 0) return [];
    return diffData.hunks.map((hunk, idx) => {
      const fp = hunkFingerprints[idx] ?? `hunk-${idx}`;
      const attributions =
        !readOnlySnapshot && sessionTurns.length > 0
          ? attributeHunkToTurns(normWsPath, hunk, sessionTurns)
          : [];
      const canRevert =
        !readOnlySnapshot &&
        !file.staged &&
        !isDeleted &&
        buildRevertHunkPatch(hunk) !== null;
      if (showSplit) {
        const splitRows = buildSplitDiffRows(hunk);
        const splitHighlight = highlightSplitDiffRows(splitRows, file.path);
        return {
          hunk,
          fp,
          attributions,
          canRevert,
          splitRows,
          splitHighlight,
          unifiedHighlight: null,
        };
      }
      const unifiedHighlight = highlightDiffHunkLines(hunk.lines, file.path);
      return {
        hunk,
        fp,
        attributions,
        canRevert,
        splitRows: null,
        splitHighlight: null,
        unifiedHighlight,
      };
    });
  }, [
    diffData,
    showSplit,
    file.path,
    file.staged,
    isDeleted,
    hunkFingerprints,
    readOnlySnapshot,
    sessionTurns,
    normWsPath,
  ]);

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-canvas">
      {/* Sticky Header */}
      <div className="shrink-0 border-b border-line/80 bg-surface/50 px-3 py-2">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-start gap-2">
            {showBackButton && onBack && (
              <button
                type="button"
                onClick={onBack}
                title="返回文件列表"
                aria-label="返回文件列表"
                className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                <IconArrowLeft size={14} />
              </button>
            )}

            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span
                  title={file.workspaceRelPath}
                  className="truncate font-mono text-[12.5px] font-semibold text-ink"
                >
                  {formatted.fileName}
                </span>
                {file.staged && (
                  <span className="shrink-0 rounded border border-ok/30 bg-ok/10 px-1 py-px font-mono text-[9.5px] leading-none text-ok">
                    已暂存
                  </span>
                )}
                {fileReadStatus === "stale_updated" && (
                  <span
                    title="上次已读后文件有新改动"
                    className="inline-flex shrink-0 items-center gap-1 rounded bg-warn/12 px-1 py-px text-[10px] font-medium text-warn"
                  >
                    <span className="h-1.5 w-1.5 rounded-full bg-warn" />
                    <span>已更新</span>
                  </span>
                )}
                {(additions !== null || deletions !== null) && (
                  <span className="ml-1 flex shrink-0 items-center gap-1 font-mono text-[11px]">
                    {additions !== null && additions > 0 && (
                      <span className="text-ok">+{additions}</span>
                    )}
                    {deletions !== null && deletions > 0 && (
                      <span className="text-danger">−{deletions}</span>
                    )}
                  </span>
                )}
              </div>

              <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                <span
                  title={file.workspaceRelPath}
                  className="truncate font-mono text-[11px] text-subtle"
                >
                  {repo.name}
                  {formatted.compactDir ? ` · ${formatted.compactDir}` : ""}
                </span>
                {fileProvenance && fileProvenance.turns.length > 0 && (
                  <span className="inline-flex shrink-0 items-center gap-0.5">
                    {fileProvenance.turns.slice(-2).map((attrib) => (
                      <button
                        key={attrib.turnKey}
                        type="button"
                        onClick={() => handleJumpToTurn(attrib)}
                        title={
                          attrib.promptPreview
                            ? `第 ${attrib.turnIndex + 1} 轮：${attrib.promptPreview}（点击跳回对话）`
                            : `跳回第 ${attrib.turnIndex + 1} 轮`
                        }
                        className="inline-flex h-4.5 items-center rounded px-1 font-sans text-[10.5px] text-muted transition-colors hover:bg-blue-soft hover:text-blue"
                      >
                        第 {attrib.turnIndex + 1} 轮
                      </button>
                    ))}
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              onClick={handleToggleFileRead}
              aria-pressed={fileReadStatus === "read"}
              title={
                fileReadStatus === "read"
                  ? "已读（点击标为未读）"
                  : fileReadStatus === "stale_updated"
                    ? "文件已更新（点击重新标为已读）"
                    : "标为已读"
              }
              aria-label={fileReadStatus === "read" ? "标为未读" : "标为已读"}
              className={`relative flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-hover ${
                fileReadStatus === "read"
                  ? "text-ok"
                  : fileReadStatus === "stale_updated"
                    ? "text-warn hover:text-ink"
                    : "text-muted hover:text-ink"
              }`}
            >
              {fileReadStatus === "read" ? (
                <IconCheckCircle size={13.5} />
              ) : (
                <IconCircle size={13.5} />
              )}
              {fileReadStatus === "stale_updated" && (
                <span className="absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full bg-warn" />
              )}
            </button>
            {onJumpToFile && (
              <button
                type="button"
                disabled={isDeleted}
                onClick={() => onJumpToFile(diffData?.firstChangedLine || undefined)}
                title={isDeleted ? "文件已删除" : "跳转到源文件（在文件树中定位并打开）"}
                aria-label="跳转到源文件"
                className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                <IconJumpToSource size={13} />
              </button>
            )}
            <button
              type="button"
              disabled={!rawDiffText}
              onClick={() => void handleCopyDiff()}
              title={copiedDiff ? "已复制 Diff" : "复制 Diff"}
              aria-label="复制 Diff"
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
                title="还原此文件改动"
                aria-label="还原此文件改动"
                aria-pressed={confirmDiscard}
                className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-hover ${
                  confirmDiscard ? "bg-danger/10 text-danger" : "text-muted hover:text-danger"
                }`}
              >
                <IconUndo size={13} />
              </button>
            )}
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                title="关闭 Diff (Esc)"
                aria-label="关闭 Diff"
                className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                <IconX size={13.5} />
              </button>
            )}
          </div>
        </div>

        {/* Action Toolbar */}
        <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {!readOnlySnapshot && !file.staged && confirmDiscard && (
              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  disabled={mutating}
                  onClick={() => void runDiscard()}
                  className="inline-flex h-6 items-center rounded-md border border-danger/35 bg-danger/10 px-2 text-[11.5px] font-medium text-danger transition-colors hover:bg-danger/15"
                >
                  确认还原
                </button>
                <button
                  type="button"
                  disabled={mutating}
                  onClick={() => setConfirmDiscard(false)}
                  className="inline-flex h-6 items-center rounded-md px-2 text-[11.5px] text-muted transition-colors hover:bg-hover hover:text-ink"
                >
                  取消
                </button>
              </div>
            )}
            {!readOnlySnapshot && fileRevertStack.length > 0 && (
              <button
                type="button"
                disabled={undoingRevert}
                onClick={() => void handleUndoHunkRevert()}
                title={`撤销最近一次块回滚（${fileRevertStack[fileRevertStack.length - 1]?.label ?? ""}）`}
                className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11.5px] font-medium text-blue transition-colors hover:bg-blue-soft"
              >
                <IconUndo size={12} />
                <span>
                  撤销回滚{fileRevertStack.length > 1 ? ` (${fileRevertStack.length})` : ""}
                </span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-1">
            {isWide && (
              <div
                role="group"
                aria-label="Diff 视图模式"
                className="inline-flex h-6 items-center rounded-md border border-line bg-surface-2 p-0.5"
              >
                <button
                  type="button"
                  onClick={() => setReviewDiffMode("unified")}
                  aria-pressed={diffMode === "unified"}
                  className={`inline-flex h-full items-center gap-1 rounded-[4px] px-2 text-[11px] font-medium transition-colors ${
                    diffMode === "unified"
                      ? "bg-active text-ink"
                      : "text-muted hover:text-ink"
                  }`}
                >
                  <IconList size={11} />
                  <span>Unified</span>
                </button>
                <button
                  type="button"
                  onClick={() => setReviewDiffMode("split")}
                  aria-pressed={diffMode === "split"}
                  className={`inline-flex h-full items-center gap-1 rounded-[4px] px-2 text-[11px] font-medium transition-colors ${
                    diffMode === "split"
                      ? "bg-active text-ink"
                      : "text-muted hover:text-ink"
                  }`}
                >
                  <IconColumns size={11} />
                  <span>并排</span>
                </button>
              </div>
            )}
            <button
              type="button"
              onClick={() => setReviewDiffWrap(!diffWrap)}
              aria-pressed={diffWrap}
              title="自动换行"
              aria-label="自动换行"
              className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-hover hover:text-ink ${
                diffWrap ? "bg-active text-ink" : "text-muted"
              }`}
            >
              <IconWrapText size={13.5} />
            </button>
            {!isWide && onOpenFullscreen && (
              <button
                type="button"
                onClick={onOpenFullscreen}
                title="全屏对比"
                aria-label="全屏对比"
                className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                <IconMaximize size={13} />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Diff Body */}
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {loading ? (
          <div className="flex h-32 items-center justify-center gap-2 text-[12.5px] text-muted">
            <span className="spinner !h-3.5 !w-3.5" />
            <span>正在加载 Diff…</span>
          </div>
        ) : error ? (
          <div className="flex items-start gap-2 rounded-lg border border-danger/30 bg-danger/10 p-3 text-[12.5px] text-danger">
            <IconAlertCircle size={15} className="mt-0.5 shrink-0" />
            <span className="min-w-0 break-words">读取 Diff 失败：{error}</span>
          </div>
        ) : diffData?.isBinary ? (
          <div className="flex flex-col items-center justify-center gap-2 py-12 text-center text-[12.5px] text-muted">
            <IconFileDiff size={22} className="text-subtle" />
            <span>二进制文件，不支持文本 Diff 预览。</span>
          </div>
        ) : !diffData || hunkRenderData.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 py-12 text-center text-[12.5px] text-muted">
            <IconFileDiff size={22} className="text-subtle" />
            <span>当前状态下暂无文本差异（文件可能为空或仅权限变化）。</span>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {diffData.isTruncated && (
              <div className="rounded-lg border border-warn/35 bg-warn/10 px-3 py-1.5 text-[11.5px] text-warn">
                Diff 内容超过截断上限，仅展示前段内容。
              </div>
            )}

            {hunkRenderData.map(
              (
                { hunk, fp, attributions, canRevert, splitRows, splitHighlight, unifiedHighlight },
                hunkIdx,
              ) => {
                const sectionLabel = formatSectionHeading(hunk.sectionHeading);
                const hunkRead = isHunkRead(readEntry, fp, {
                  worktreeHash: file.worktreeHash,
                  diffFingerprint,
                });
                const isConfirmingRevert = confirmRevertHunkIdx === hunkIdx;
                const isReverting = revertingHunkIdx === hunkIdx;

                return (
                  <div
                    key={`${hunk.header}-${hunkIdx}`}
                    className={`overflow-hidden rounded-[9px] border border-line bg-surface/40 transition-opacity ${
                      hunkRead ? "opacity-60 hover:opacity-95" : ""
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line/80 bg-surface px-2.5 py-1 font-mono text-[11px]">
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <span className="shrink-0 text-blue">
                          @@ -{hunk.oldStart},{hunk.oldCount} +{hunk.newStart},{hunk.newCount} @@
                        </span>
                        {sectionLabel && (
                          <span className="min-w-0 truncate text-subtle">{sectionLabel}</span>
                        )}
                        {attributions.length > 0 && (
                          <span className="inline-flex shrink-0 items-center gap-0.5">
                            {attributions.slice(0, 2).map((attrib) => (
                              <button
                                key={attrib.turnKey}
                                type="button"
                                onClick={() => handleJumpToTurn(attrib)}
                                title={
                                  attrib.promptPreview
                                    ? `第 ${attrib.turnIndex + 1} 轮：${attrib.promptPreview}（点击跳回对话）`
                                    : `跳回第 ${attrib.turnIndex + 1} 轮`
                                }
                                className="inline-flex h-5 items-center rounded px-1.5 font-sans text-[10.5px] text-muted transition-colors hover:bg-blue-soft hover:text-blue"
                              >
                                第 {attrib.turnIndex + 1} 轮
                              </button>
                            ))}
                          </span>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-1 font-sans">
                        {canRevert &&
                          (isConfirmingRevert ? (
                            <span className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                disabled={isReverting}
                                onClick={() => void handleConfirmHunkRevert(hunkIdx, hunk)}
                                className="inline-flex h-5 items-center rounded border border-danger/35 bg-danger/10 px-1.5 text-[11px] font-medium text-danger transition-colors hover:bg-danger/15"
                              >
                                {isReverting ? "回滚中…" : "确认回滚"}
                              </button>
                              <button
                                type="button"
                                disabled={isReverting}
                                onClick={() => {
                                  setConfirmRevertHunkIdx(null);
                                  setHunkOverlapWarning(null);
                                }}
                                className="inline-flex h-5 items-center rounded px-1.5 text-[11px] text-muted transition-colors hover:bg-hover hover:text-ink"
                              >
                                取消
                              </button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              disabled={revertingHunkIdx !== null}
                              onClick={() => handleStartHunkRevert(hunkIdx, hunk)}
                              title="回滚此差异块"
                              className="inline-flex h-5 items-center gap-1 rounded px-1.5 text-[11px] text-muted transition-colors hover:bg-hover hover:text-danger"
                            >
                              <IconUndo size={11} />
                              <span>回滚此块</span>
                            </button>
                          ))}

                        <button
                          type="button"
                          onClick={() => handleToggleHunkRead(fp)}
                          aria-pressed={hunkRead}
                          title={hunkRead ? "此块已读（点击标为未读）" : "标此块为已读"}
                          aria-label={hunkRead ? "标此块为未读" : "标此块为已读"}
                          className={`flex h-5 w-5 items-center justify-center rounded transition-colors hover:bg-hover ${
                            hunkRead ? "text-ok" : "text-muted hover:text-ink"
                          }`}
                        >
                          {hunkRead ? (
                            <IconCheckCircle size={12.5} />
                          ) : (
                            <IconCircle size={12.5} />
                          )}
                        </button>
                      </div>
                    </div>

                    {isConfirmingRevert &&
                      hunkOverlapWarning?.hasOverlap &&
                      hunkOverlapWarning.warningText && (
                        <div className="flex items-start gap-1.5 border-b border-warn/30 bg-warn/10 px-2.5 py-1.5 text-[11px] text-warn">
                          <IconAlertTriangle size={12.5} className="mt-0.5 shrink-0" />
                          <div className="min-w-0 flex-1 leading-[1.45]">
                            <span>{hunkOverlapWarning.warningText}</span>
                            {hunkOverlapWarning.overlappingTurns.length > 0 && (
                              <span className="ml-1.5 font-mono text-[10.5px] opacity-85">
                                （
                                {hunkOverlapWarning.overlappingTurns
                                  .map((t) =>
                                    t.overlappingLines > 0
                                      ? `第 ${t.turnIndex + 1} 轮 · ${t.overlappingLines} 行`
                                      : `第 ${t.turnIndex + 1} 轮`,
                                  )
                                  .join("、")}
                                ）
                              </span>
                            )}
                          </div>
                        </div>
                      )}

                  {showSplit && splitRows ? (
                    diffWrap ? (
                      <div className="hljs bg-canvas font-mono text-[11.5px] leading-[1.6]">
                        {splitRows.map((row, rowIdx) => (
                          <div
                            key={rowIdx}
                            className="grid min-h-[19px] grid-cols-2 border-b border-line/35 last:border-b-0"
                          >
                            <SplitCell
                              cell={row.left}
                              html={splitHighlight?.left[rowIdx]}
                              wrap
                              className="border-r border-line/70"
                            />
                            <SplitCell
                              cell={row.right}
                              html={splitHighlight?.right[rowIdx]}
                              wrap
                            />
                          </div>
                        ))}
                      </div>
                    ) : (
                      <SplitHunkPanes rows={splitRows} highlighted={splitHighlight} />
                    )
                  ) : (
                    <div
                      className={`hljs ${
                        diffWrap ? "" : "overflow-x-auto"
                      } bg-canvas font-mono text-[11.5px] leading-[1.6]`}
                    >
                      <div className={diffWrap ? "min-w-0" : "min-w-full w-max"}>
                        {hunk.lines.map((line, lineIdx) => {
                          const rowBg =
                            line.type === "add"
                              ? "bg-ok/10"
                              : line.type === "del"
                                ? "bg-danger/10"
                                : "";
                          const sign =
                            line.type === "add" ? "+" : line.type === "del" ? "−" : " ";
                          const signColor =
                            line.type === "add"
                              ? "text-ok"
                              : line.type === "del"
                                ? "text-danger"
                                : "text-subtle";
                          const htmlLine = unifiedHighlight?.[lineIdx];
                          const textClass = `select-text pr-3 text-ink ${
                            diffWrap
                              ? "min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]"
                              : "whitespace-pre"
                          }`;

                          return (
                            <div
                              key={`${hunkIdx}-u-${lineIdx}`}
                              className={`flex min-h-[19px] items-stretch ${rowBg}`}
                            >
                              <div
                                className={`shrink-0 ${
                                  diffWrap ? "" : "sticky left-0 z-10 bg-canvas"
                                }`}
                              >
                                <div className={`flex h-full ${diffWrap ? "" : rowBg}`}>
                                  <span className="w-10 shrink-0 select-none border-r border-line/40 px-1.5 text-right text-[10.5px] tabular-nums text-subtle">
                                    {line.oldLine ?? ""}
                                  </span>
                                  <span className="w-10 shrink-0 select-none border-r border-line/40 px-1.5 text-right text-[10.5px] tabular-nums text-subtle">
                                    {line.newLine ?? ""}
                                  </span>
                                  <span
                                    className={`w-5 shrink-0 select-none text-center ${signColor}`}
                                  >
                                    {sign}
                                  </span>
                                </div>
                              </div>
                              {htmlLine !== undefined && htmlLine !== null ? (
                                <span
                                  className={textClass}
                                  dangerouslySetInnerHTML={{
                                    __html: htmlLine.length > 0 ? htmlLine : "\u200B",
                                  }}
                                />
                              ) : (
                                <span className={textClass}>
                                  {line.text.length > 0 ? line.text : "\u200B"}
                                </span>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
