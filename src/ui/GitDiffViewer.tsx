import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useApp } from "../app-store";
import { bridge } from "../bridge";
import type {
  GitDiffContextSource,
  GitFileDiff,
  RepoFileChange,
  RepoSummary,
  TreeFileDiff,
} from "../bridge/types";
import { formatDisplayPath } from "../git/path-format";
import { buildSplitDiffRows } from "../git/split-diff";
import { computeHunkWordDiffs, computeSplitWordDiffs } from "../git/word-diff";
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
import { computeDiffContextGap } from "../git/diff-context";
import { DiffContextBlock, useDiffContextExpansion } from "./DiffContextBlock";
import { SplitDiffView, UnifiedDiffRows } from "./DiffRows";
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
  /** Optional fallback source for expanding unchanged lines in cached historical diffs. */
  fallbackContextSource?: GitDiffContextSource | null;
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
  fallbackContextSource?: GitDiffContextSource | null;
  onOpenFullDiff?: () => void;
  onJumpToFile?: (line?: number) => void;
  onJumpToTurn?: (attrib: TurnAttribution) => void;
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
  fallbackContextSource = null,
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
    setDiffData(null);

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

  const contextSessionKey = `${cwd}::${repo.relPath}::${file.path}::${file.staged}::${file.worktreeHash ?? ""}::${loadDiffKey ?? ""}::${(diffData as TreeFileDiff | null)?.baseTree ?? ""}::${diffData?.oldBlobOid ?? ""}`;
  const diffContext = useDiffContextExpansion({
    cwd,
    repoRelPath: repo.relPath,
    filePath: file.path,
    diffData,
    sessionKey: contextSessionKey,
    readOnlySnapshot,
    isUntracked,
    fileOldPath: file.oldPath,
    fallbackSource: fallbackContextSource,
  });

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
        {hunksRender.map(({ hunk, attributions, highlighted, wordDiffs }, idx) => {
          const prevHunk = idx > 0 ? hunksRender[idx - 1].hunk : null;
          const gap = computeDiffContextGap(hunk, prevHunk, idx);
          return (
            <div key={`${hunk.oldStart}:${hunk.newStart}:${idx}`}>
              <DiffContextBlock
                hunk={hunk}
                prevHunk={prevHunk}
                hunkIdx={idx}
                filePath={file.path}
                sectionLabel={formatSectionHeading(hunk.sectionHeading)}
                attributions={attributions}
                onJumpToTurn={handleTurnJump}
                mode="unified"
                gutterMode="dual"
                wrap={false}
                onJumpToLine={onJumpToFile}
                canExpand={diffContext.canExpand}
                gapState={diffContext.getGapState(gap?.key ?? "")}
                onExpand={diffContext.expandGap}
                onCollapse={diffContext.collapseGap}
              />
              <UnifiedDiffRows
                lines={hunk.lines}
                navHunkIdx={idx}
                highlighted={highlighted}
                wordDiffs={wordDiffs}
                wrap={false}
                hlClassName={hlClassName}
                onJumpToLine={onJumpToFile}
              />
            </div>
          );
        })}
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
  fallbackContextSource = null,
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
    setDiffData(null);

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

  const contextSessionKey = `${cwd}::${repo.relPath}::${file.path}::${file.staged}::${file.worktreeHash ?? ""}::${loadDiffKey ?? ""}::${(diffData as TreeFileDiff | null)?.baseTree ?? ""}::${diffData?.oldBlobOid ?? ""}`;
  const diffContext = useDiffContextExpansion({
    cwd,
    repoRelPath: repo.relPath,
    filePath: file.path,
    diffData,
    sessionKey: contextSessionKey,
    readOnlySnapshot,
    isUntracked,
    fileOldPath: file.oldPath,
    fallbackSource: fallbackContextSource,
  });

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
      {/* Compact Responsive Header */}
      <div className="@container shrink-0 border-b border-line bg-canvas px-3 py-1.5">
        <div className="flex min-h-7 min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <div className="flex min-w-0 flex-1 basis-[120px] items-center gap-1.5 overflow-hidden">
            {showBackButton && onBack && (
              <button
                type="button"
                onClick={onBack}
                title={msg("返回文件列表")}
                aria-label={msg("返回文件列表")}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60"
              >
                <IconArrowLeft size={14} />
              </button>
            )}

            <FileTypeBadge fileName={file.path} />

            <span
              title={`${file.workspaceRelPath || file.path} · ${gitStatusLabel(file.status)}`}
              className={`min-w-0 truncate text-ui font-semibold ${gitStatusFileNameClass(file.status)}`}
            >
              {formatted.fileName}
            </span>

            {dirMeta && (
              <span
                title={file.workspaceRelPath}
                className="hidden min-w-0 flex-1 truncate text-ui-xs text-subtle @[620px]:inline"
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

            <span className="shrink-0 pl-0.5">
              <LineCounts additions={additions} deletions={deletions} />
            </span>

            {fileProvenance && fileProvenance.turns.length > 0 && (
              <span className="hidden shrink-0 items-center gap-0.5 @[520px]:inline-flex">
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
                    className="inline-flex h-5 items-center rounded px-1.5 text-ui-xs text-muted transition-colors hover:bg-blue-soft hover:text-blue focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60"
                  >
                    {msg("第 {turn} 轮快照", { turn: attrib.turnIndex + 1 })}
                  </button>
                ))}
              </span>
            )}
          </div>

          <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-0.5">
            {hunkCount > 1 && (
              <div className="inline-flex items-center gap-0.5">
                <span className="px-1 font-mono text-code-sm tabular-nums text-muted">
                  {clampedActiveHunk + 1}/{hunkCount}
                </span>
                <button
                  type="button"
                  disabled={clampedActiveHunk <= 0}
                  onClick={() => scrollToHunk(clampedActiveHunk - 1)}
                  title={msg("上一处改动")}
                  aria-label={msg("上一处改动")}
                  className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60 disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-muted"
                >
                  <IconArrowUp size={12.5} />
                </button>
                <button
                  type="button"
                  disabled={clampedActiveHunk >= hunkCount - 1}
                  onClick={() => scrollToHunk(clampedActiveHunk + 1)}
                  title={msg("下一处改动")}
                  aria-label={msg("下一处改动")}
                  className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60 disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-muted"
                >
                  <IconArrowDown size={12.5} />
                </button>
              </div>
            )}

            {isWide && (
              <>
                {hunkCount > 1 && (
                  <span aria-hidden="true" className="mx-1 h-3.5 w-px shrink-0 bg-line" />
                )}
                <div
                  role="group"
                  aria-label={msg("Diff 视图模式")}
                  className="seg-track inline-flex h-6 items-center p-0.5"
                >
                  <button
                    type="button"
                    onClick={() => setReviewDiffMode("unified")}
                    aria-pressed={diffMode === "unified"}
                    title={msg("统一")}
                    className={`inline-flex h-full items-center gap-1 rounded-[6px] px-1.5 text-ui-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60 @[480px]:px-2 ${
                      diffMode === "unified"
                        ? "seg-thumb text-ink-strong"
                        : "text-muted hover:text-ink"
                    }`}
                  >
                    <IconList size={11} />
                    <span className="hidden @[480px]:inline">{msg("统一")}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setReviewDiffMode("split")}
                    aria-pressed={diffMode === "split"}
                    title={msg("并排")}
                    className={`inline-flex h-full items-center gap-1 rounded-[6px] px-1.5 text-ui-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60 @[480px]:px-2 ${
                      diffMode === "split"
                        ? "seg-thumb text-ink-strong"
                        : "text-muted hover:text-ink"
                    }`}
                  >
                    <IconColumns size={11} />
                    <span className="hidden @[480px]:inline">{msg("并排")}</span>
                  </button>
                </div>
              </>
            )}

            {(hunkCount > 1 || isWide) && (
              <span aria-hidden="true" className="mx-1 h-3.5 w-px shrink-0 bg-line" />
            )}

            <button
              type="button"
              onClick={() => setReviewDiffWrap(!diffWrap)}
              aria-pressed={diffWrap}
              title={msg("自动换行")}
              aria-label={msg("自动换行")}
              className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60 ${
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
                className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60 disabled:opacity-35 disabled:hover:bg-transparent"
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
              className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60 disabled:opacity-35 disabled:hover:bg-transparent"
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
                className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60 ${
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
                className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60"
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
                className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60"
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
                const prevHunk = hunkIdx > 0 ? hunkRenderData[hunkIdx - 1].hunk : null;
                const gap = computeDiffContextGap(hunk, prevHunk, hunkIdx);
                const hunkRead =
                  fileReadStatus !== "read" &&
                  isHunkRead(readEntry, fp, {
                    worktreeHash: file.worktreeHash,
                    diffFingerprint,
                  });

                return (
                  <div key={`${hunk.header}-${hunkIdx}`}>
                    <DiffContextBlock
                      hunk={hunk}
                      prevHunk={prevHunk}
                      hunkIdx={hunkIdx}
                      filePath={file.path}
                      sectionLabel={sectionLabel}
                      attributions={attributions}
                      onJumpToTurn={handleJumpToTurn}
                      mode={showSplit ? "split" : "unified"}
                      gutterMode="dual"
                      wrap={diffWrap}
                      onJumpToLine={onJumpToFile}
                      canExpand={diffContext.canExpand}
                      gapState={diffContext.getGapState(gap?.key ?? "")}
                      onExpand={diffContext.expandGap}
                      onCollapse={diffContext.collapseGap}
                    />

                    <div
                      ref={(el) => {
                        hunkRefs.current[hunkIdx] = el;
                      }}
                      className={
                        hunkRead ? "opacity-60 transition-opacity hover:opacity-95" : ""
                      }
                    >
                      {showSplit && splitRows && splitWordDiffs ? (
                        <SplitDiffView
                          rows={splitRows}
                          navHunkIdx={hunkIdx}
                          highlighted={splitHighlight}
                          wordDiffs={splitWordDiffs}
                          wrap={diffWrap}
                          hlClassName={hlClassName}
                          onJumpToLine={onJumpToFile}
                        />
                      ) : (
                        <UnifiedDiffRows
                          lines={hunk.lines}
                          navHunkIdx={hunkIdx}
                          highlighted={unifiedHighlight}
                          wordDiffs={unifiedWordDiffs ?? []}
                          wrap={diffWrap}
                          hlClassName={hlClassName}
                          onJumpToLine={onJumpToFile}
                        />
                      )}
                    </div>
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
