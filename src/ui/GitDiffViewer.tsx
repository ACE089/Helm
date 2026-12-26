import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SelectionThumb } from "./SelectionMotion";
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
import { computeDiffContextGap, resolveDiffContextSource } from "../git/diff-context";
import { DiffCommentProvider } from "./DiffComments";
import { DiffBlameProvider } from "./DiffBlame";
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
import { useFileDiff } from "./use-file-diff";
import { useCodeNavigation } from "./use-code-navigation";
import { isImeComposing } from "./ime";

const EMPTY_TURNS: TurnRecord[] = [];
const FOREGROUND_OVERLAY_SELECTOR =
  '[role="dialog"], dialog[open], [role="menu"], [role="listbox"], .git-menu, [data-sidebar-menu], .mention-deck__menu';

export function reviewReadProgressKey(
  normWsPath: string,
  hasBothStages: boolean,
  staged: boolean,
): string {
  return hasBothStages && staged ? `${normWsPath}::staged` : normWsPath;
}

export function shouldConsumeDiscardEscape(
  event: {
    key: string;
    defaultPrevented?: boolean;
    isComposing?: boolean;
    keyCode?: number;
    nativeEvent?: { isComposing?: boolean; keyCode?: number };
    target?: unknown;
  },
  root: {
    closest: (selector: string) => unknown;
    getClientRects: () => { length: number };
    ownerDocument?: {
      querySelectorAll: (selector: string) => ArrayLike<{ closest?: (selector: string) => unknown }>;
      activeElement?: unknown;
    } | null;
  } | null,
  doc: {
    querySelectorAll: (selector: string) => ArrayLike<{ closest?: (selector: string) => unknown }>;
    activeElement?: unknown;
  } | null = root?.ownerDocument ?? (typeof document !== "undefined" ? document : null),
): boolean {
  if (event.key !== "Escape" || isImeComposing(event) || event.defaultPrevented) return false;
  if (!root || root.closest("[inert]") || root.getClientRects().length === 0) return false;
  const overlays = doc?.querySelectorAll(FOREGROUND_OVERLAY_SELECTOR);
  if (overlays) {
    for (let i = 0; i < overlays.length; i += 1) {
      if (!overlays[i]?.closest?.("[inert]")) return false;
    }
  }
  const active = (event.target ?? doc?.activeElement) as
    | { tagName?: string; isContentEditable?: boolean }
    | null
    | undefined;
  if (
    active &&
    (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.isContentEditable)
  ) {
    return false;
  }
  return true;
}

export function resolveGitDiffDisplayDirMeta(
  repo: { relPath?: string | null; name?: string | null },
  compactDir: string,
): string {
  if (repo.relPath && repo.relPath !== ".") return compactDir;
  return repo.name && compactDir ? `${repo.name} · ${compactDir}` : compactDir || repo.name || "";
}

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const isModClick = (event: { metaKey?: boolean; ctrlKey?: boolean }): boolean =>
  IS_MAC ? Boolean(event.metaKey) : Boolean(event.ctrlKey);

export interface GitDiffViewerProps {
  cwd: string;
  repo: RepoSummary;
  file: RepoFileChange;
  /** Both staged and unstaged entries when the file is partially staged. */
  stagedFile?: RepoFileChange | null;
  unstagedFile?: RepoFileChange | null;
  isWide: boolean;
  showBackButton?: boolean;
  onBack?: () => void;
  onClose?: () => void;
  onJumpToFile?: (line?: number, newTab?: boolean) => void;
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
  tabId?: string;
  repo: RepoSummary;
  file: RepoFileChange;
  stagedFile?: RepoFileChange | null;
  unstagedFile?: RepoFileChange | null;
  sessionKey?: string;
  loadDiff?: () => Promise<GitFileDiff | null>;
  loadDiffKey?: string;
  readOnlySnapshot?: boolean;
  fallbackContextSource?: GitDiffContextSource | null;
  onOpenFullDiff?: () => void;
  onJumpToFile?: (line?: number, newTab?: boolean) => void;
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
  tabId,
  repo,
  file,
  stagedFile = null,
  unstagedFile = null,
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
  const hasBothStages = !readOnlySnapshot && Boolean(stagedFile && unstagedFile);
  const [stageView, setStageView] = useState<"unstaged" | "staged">(
    file.staged ? "staged" : "unstaged",
  );
  useEffect(() => {
    setStageView(file.staged ? "staged" : "unstaged");
  }, [cwd, repo.relPath, file.path, loadDiffKey]);
  const activeFile = hasBothStages
    ? stageView === "staged"
      ? stagedFile!
      : unstagedFile!
    : file;
  const { loading, error, diffData, retry } = useFileDiff(
    cwd,
    repo,
    activeFile,
    loadDiff,
    loadDiffKey,
  );

  const isUntracked = activeFile.status === "untracked";
  const normWsPath = useMemo(
    () => normalizeReviewPath(activeFile.workspaceRelPath || activeFile.path),
    [activeFile.workspaceRelPath, activeFile.path],
  );
  const sessionTurns =
    useReviewStore((s) => (sessionKey ? s.turnsBySession[sessionKey] : undefined)) ?? EMPTY_TURNS;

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
    () => highlightContainerClass({ filePath: activeFile.path }),
    [activeFile.path],
  );

  const hunksRender = useMemo(() => {
    if (!diffData || diffData.hunks.length === 0) return [];
    return diffData.hunks.map((hunk) => ({
      hunk,
      attributions:
        !readOnlySnapshot && sessionTurns.length > 0
          ? attributeHunkToTurns(normWsPath, hunk, sessionTurns)
          : [],
      highlighted: highlightDiffHunkLines(hunk.lines, activeFile.path),
      wordDiffs: computeHunkWordDiffs(hunk.lines),
    }));
  }, [diffData, activeFile.path, readOnlySnapshot, sessionTurns, normWsPath]);

  const contextSessionKey = `${cwd}::${repo.relPath}::${activeFile.path}::${activeFile.staged}::${activeFile.worktreeHash ?? ""}::${loadDiffKey ?? ""}::${(diffData as TreeFileDiff | null)?.baseTree ?? ""}::${diffData?.oldBlobOid ?? ""}`;
  const diffContext = useDiffContextExpansion({
    cwd,
    repoRelPath: repo.relPath,
    filePath: activeFile.path,
    diffData,
    sessionKey: contextSessionKey,
    readOnlySnapshot,
    isUntracked,
    fileOldPath: activeFile.oldPath,
    fallbackSource: fallbackContextSource,
  });

  const stageSwitcher = hasBothStages ? (
    <div className="flex items-center justify-between gap-2 border-b border-line bg-canvas px-3 py-1">
      <div
        role="group"
        aria-label={msg("切换暂存状态对比")}
        className="seg-track inline-flex h-6 items-center p-0.5"
      >
        <SelectionThumb value={stageView} />
        <button
          type="button"
          aria-pressed={stageView === "unstaged"}
          onClick={() => setStageView("unstaged")}
          className={`inline-flex h-full items-center rounded-[5px] px-2 text-ui-xs font-medium transition-colors ${
            stageView === "unstaged" ? "seg-thumb text-ink-strong" : "text-muted hover:text-ink"
          }`}
        >
          {msg("未暂存")}
        </button>
        <button
          type="button"
          aria-pressed={stageView === "staged"}
          onClick={() => setStageView("staged")}
          className={`inline-flex h-full items-center rounded-[5px] px-2 text-ui-xs font-medium transition-colors ${
            stageView === "staged" ? "seg-thumb text-ink-strong" : "text-muted hover:text-ink"
          }`}
        >
          {msg("已暂存")}
        </button>
      </div>
      <LineCounts additions={activeFile.additions} deletions={activeFile.deletions} />
    </div>
  ) : null;

  if (loading) {
    return (
      <div className="bg-code-block">
        {stageSwitcher}
        <div className="space-y-2 px-3 py-3" aria-busy="true">
          <div className="h-3 w-3/4 animate-pulse rounded bg-hover" />
          <div className="h-3 w-5/6 animate-pulse rounded bg-hover" />
          <div className="h-3 w-2/3 animate-pulse rounded bg-hover" />
        </div>
      </div>
    );
  }

  if (error && !diffData) {
    return (
      <div className="bg-code-block">
        {stageSwitcher}
        <div role="alert" className="flex items-start justify-between gap-2 bg-danger-soft/60 px-3 py-2.5 text-ui-sm text-danger">
          <div className="flex min-w-0 items-start gap-2">
            <IconAlertCircle size={14} className="mt-0.5 shrink-0" />
            <span className="min-w-0 break-words">{msg("读取 Diff 失败：{error}", { error })}</span>
          </div>
          <button
            type="button"
            onClick={retry}
            className="shrink-0 rounded-md px-2 py-0.5 text-ui-xs font-medium text-danger transition-colors hover:bg-danger/15"
          >
            {msg("重试")}
          </button>
        </div>
      </div>
    );
  }

  if (diffData?.isBinary) {
    return (
      <div className="bg-code-block">
        {stageSwitcher}
        <div className="px-3 py-4 text-center text-ui-sm text-muted">
          {msg("二进制文件，不支持文本 Diff 预览")}
        </div>
      </div>
    );
  }

  if (!diffData || hunksRender.length === 0) {
    return (
      <div className="bg-code-block">
        {stageSwitcher}
        <div className="px-3 py-4 text-center text-ui-sm text-muted">
          {msg("当前状态下暂无文本差异")}
        </div>
      </div>
    );
  }

  return (
    <div className="overflow-hidden bg-code-block">
      {stageSwitcher}
      {error && (
        <div role="alert" className="flex items-center justify-between gap-2 border-b border-danger/25 bg-danger-soft/60 px-3 py-1.5 text-ui-xs text-danger">
          <span className="min-w-0 truncate">{msg("刷新 Diff 失败：{error}", { error })}</span>
          <button
            type="button"
            onClick={retry}
            className="shrink-0 rounded px-1.5 py-0.5 font-medium hover:bg-danger/15"
          >
            {msg("重试")}
          </button>
        </div>
      )}
      <DiffCommentProvider key={`${cwd}:${repo.relPath}:${activeFile.path}:${activeFile.staged}:${loadDiffKey ?? ""}`}
        cwd={cwd} tabId={tabId} repoRelPath={repo.relPath} filePath={activeFile.path} oldPath={diffData?.oldPath ?? activeFile.oldPath}
        snapshot={readOnlySnapshot} staged={activeFile.staged}>
      <DiffBlameProvider cwd={cwd} repoRelPath={repo.relPath} filePath={activeFile.path} oldPath={diffData?.oldPath ?? activeFile.oldPath} diff={diffData}
        source={readOnlySnapshot ? null : resolveDiffContextSource(diffData, { readOnlySnapshot, isUntracked, fileOldPath: activeFile.oldPath, fallbackSource: fallbackContextSource })}>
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
                filePath={activeFile.path}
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

      </DiffBlameProvider>
      </DiffCommentProvider>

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
  stagedFile = null,
  unstagedFile = null,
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

  const hasBothStages = !readOnlySnapshot && Boolean(stagedFile && unstagedFile);
  const [stageView, setStageView] = useState<"unstaged" | "staged">(
    file.staged ? "staged" : "unstaged",
  );
  useEffect(() => {
    setStageView(file.staged ? "staged" : "unstaged");
  }, [cwd, repo.relPath, file.path, loadDiffKey]);
  const activeFile = hasBothStages
    ? stageView === "staged"
      ? stagedFile!
      : unstagedFile!
    : file;

  const effectiveSessionKey = sessionKey || tabId;
  const normWsPath = useMemo(
    () => normalizeReviewPath(activeFile.workspaceRelPath || activeFile.path),
    [activeFile.workspaceRelPath, activeFile.path],
  );
  const readProgressKey = useMemo(
    () => reviewReadProgressKey(normWsPath, hasBothStages, Boolean(activeFile.staged)),
    [normWsPath, hasBothStages, activeFile.staged],
  );

  const sessionTurns =
    useReviewStore((s) => s.turnsBySession[effectiveSessionKey]) ?? EMPTY_TURNS;
  const readEntry = useReviewStore(
    (s) => s.readProgressBySession[effectiveSessionKey]?.[readProgressKey],
  );
  const diffMode = useApp((state) => state.workspace.reviewDiffMode);
  const diffWrap = useApp((state) => state.workspace.reviewDiffWrap);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [mutating, setMutating] = useState(false);
  const { key: diffKey, loading, error, diffData, retry } = useFileDiff(
    cwd,
    repo,
    activeFile,
    loadDiff,
    loadDiffKey,
  );
  const [copiedDiff, setCopiedDiff] = useState(false);
  const [activeHunkIdx, setActiveHunkIdx] = useState(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previousDiffKey = useRef(diffKey);
  const rootRef = useRef<HTMLDivElement>(null);
  const bodyScrollRef = useRef<HTMLDivElement>(null);
  const hunkRefs = useRef<(HTMLDivElement | null)[]>([]);

  const formatted = useMemo(() => formatDisplayPath(activeFile.path), [activeFile.path]);
  const wsSourcePath = useMemo(
    () =>
      activeFile.workspaceRelPath ||
      (repo.relPath && repo.relPath !== "." ? `${repo.relPath}/${activeFile.path}` : activeFile.path),
    [activeFile.workspaceRelPath, repo.relPath, activeFile.path],
  );
  const hlClassName = useMemo(
    () => highlightContainerClass({ filePath: activeFile.path }),
    [activeFile.path],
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
    if (previousDiffKey.current !== diffKey) {
      previousDiffKey.current = diffKey;
      setActiveHunkIdx(0);
    }
  }, [diffKey]);

  // Escape cancels an open discard confirmation before the pane Escape closes the diff viewer.
  useEffect(() => {
    if (!confirmDiscard) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!shouldConsumeDiscardEscape(event, rootRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      setConfirmDiscard(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [confirmDiscard]);

  const isUntracked = activeFile.status === "untracked";
  const isDeleted = activeFile.status === "deleted";
  const fullFileKey = `${cwd}::${wsSourcePath}::${activeFile.worktreeHash ?? ""}::${activeFile.additions ?? ""}::${activeFile.deletions ?? ""}`;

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

  const runDiscard = async () => {
    if (mutating) return;
    setMutating(true);
    try {
      const res = await bridge.gitFileAction(
        cwd,
        repo.relPath,
        "discard",
        activeFile.path,
        isUntracked,
        activeFile.worktreeHash ?? null,
      );
      setConfirmDiscard(false);
      if (res.ok) {
        showToast(res.message, "info");
        onAfterMutate();
      } else {
        showToast(res.message, "error");
        // Refresh in case the file changed externally since the diff was loaded.
        onAfterMutate();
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

  const additions = diffData ? diffData.additions : activeFile.additions;
  const deletions = diffData ? diffData.deletions : activeFile.deletions;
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
      readOnlySnapshot
        ? "unread"
        : getFileReadStatus(readEntry, {
            worktreeHash: activeFile.worktreeHash,
            diffFingerprint,
            hunkFingerprints,
          }),
    [readOnlySnapshot, readEntry, activeFile.worktreeHash, diffFingerprint, hunkFingerprints],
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
        const splitHighlight = highlightSplitDiffRows(splitRows, activeFile.path);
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
      const unifiedHighlight = highlightDiffHunkLines(hunk.lines, activeFile.path);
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
    activeFile.path,
    hunkFingerprints,
    readOnlySnapshot,
    sessionTurns,
    normWsPath,
  ]);

  const hunkCount = hunkRenderData.length;
  const clampedActiveHunk = hunkCount > 0 ? Math.min(activeHunkIdx, hunkCount - 1) : 0;

  const contextSessionKey = `${cwd}::${repo.relPath}::${activeFile.path}::${activeFile.staged}::${activeFile.worktreeHash ?? ""}::${loadDiffKey ?? ""}::${(diffData as TreeFileDiff | null)?.baseTree ?? ""}::${diffData?.oldBlobOid ?? ""}`;
  const diffContext = useDiffContextExpansion({
    cwd,
    repoRelPath: repo.relPath,
    filePath: activeFile.path,
    diffData,
    sessionKey: contextSessionKey,
    readOnlySnapshot,
    isUntracked,
    fileOldPath: activeFile.oldPath,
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

  const displayDirMeta = resolveGitDiffDisplayDirMeta(repo, formatted.compactDir);

  return (
    <div ref={rootRef} className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-canvas">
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

            <FileTypeBadge fileName={activeFile.path} />

            {repo.relPath && repo.relPath !== "." && repo.name && (
              <span
                title={repo.relPath}
                className="max-w-[96px] shrink-0 truncate rounded-[4px] bg-surface px-1.5 py-px font-mono text-ui-xs text-muted"
              >
                {repo.name}
              </span>
            )}

            <span
              title={`${activeFile.workspaceRelPath || activeFile.path} · ${gitStatusLabel(activeFile.status)}`}
              className={`min-w-0 truncate text-ui font-semibold ${gitStatusFileNameClass(activeFile.status)}`}
            >
              {formatted.fileName}
            </span>

            {displayDirMeta && (
              <span
                title={activeFile.workspaceRelPath}
                className="hidden min-w-0 flex-1 truncate text-ui-xs text-subtle @[440px]:inline"
              >
                {displayDirMeta}
              </span>
            )}

            {hasBothStages ? (
              <div
                role="group"
                aria-label={msg("切换暂存状态对比")}
                className="seg-track inline-flex h-6 shrink-0 items-center p-0.5"
              >
                <SelectionThumb value={stageView} />
                <button
                  type="button"
                  aria-pressed={stageView === "unstaged"}
                  onClick={() => setStageView("unstaged")}
                  className={`inline-flex h-full items-center rounded-[5px] px-1.5 text-ui-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60 ${
                    stageView === "unstaged"
                      ? "seg-thumb text-ink-strong"
                      : "text-muted hover:text-ink"
                  }`}
                >
                  {msg("未暂存")}
                </button>
                <button
                  type="button"
                  aria-pressed={stageView === "staged"}
                  onClick={() => setStageView("staged")}
                  className={`inline-flex h-full items-center rounded-[5px] px-1.5 text-ui-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60 ${
                    stageView === "staged"
                      ? "seg-thumb text-ink-strong"
                      : "text-muted hover:text-ink"
                  }`}
                >
                  {msg("已暂存")}
                </button>
              </div>
            ) : (
              activeFile.staged && (
                <span className="shrink-0 rounded-[4px] bg-ok-soft px-1.5 py-px text-ui-xs font-medium text-ok">
                  {msg("已暂存")}
                </span>
              )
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
                  <SelectionThumb value={diffMode} />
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
                onClick={(event) =>
                  onJumpToFile(diffData?.firstChangedLine || undefined, isModClick(event))
                }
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

            {!readOnlySnapshot && !activeFile.staged && (
              <button
                type="button"
                disabled={mutating}
                onClick={() => setConfirmDiscard((prev) => !prev)}
                title={isUntracked ? msg("删除未跟踪文件") : msg("还原此文件改动")}
                aria-label={isUntracked ? msg("删除未跟踪文件") : msg("还原此文件改动")}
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

        {!readOnlySnapshot && !activeFile.staged && confirmDiscard && (
          <div role="alert" className="mt-1.5 flex flex-wrap items-center justify-end gap-1.5 border-t border-line pt-1.5">
            <span className="text-ui-xs text-muted">
              {isUntracked
                ? msg("确认永久删除未跟踪文件？此操作不可撤销。")
                : hasBothStages
                  ? msg("确认还原未暂存改动？（已暂存部分将保留）")
                  : msg("确认还原当前文件的未暂存改动？")}
            </span>
            <button
              type="button"
              disabled={mutating}
              onClick={() => void runDiscard()}
              className="inline-flex h-6 items-center rounded-md bg-danger-soft px-2 text-ui-xs font-medium text-danger transition-colors hover:bg-danger/20"
            >
              {isUntracked ? msg("确认删除") : msg("确认还原")}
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
      <DiffCommentProvider key={`${cwd}:${repo.relPath}:${activeFile.path}:${activeFile.staged}:${loadDiffKey ?? ""}`}
        cwd={cwd} tabId={tabId} repoRelPath={repo.relPath} filePath={activeFile.path} oldPath={diffData?.oldPath ?? activeFile.oldPath}
        snapshot={readOnlySnapshot} staged={activeFile.staged}>
      <DiffBlameProvider cwd={cwd} repoRelPath={repo.relPath} filePath={activeFile.path} oldPath={diffData?.oldPath ?? activeFile.oldPath} diff={diffData}
        source={readOnlySnapshot ? null : resolveDiffContextSource(diffData, { readOnlySnapshot, isUntracked, fileOldPath: activeFile.oldPath, fallbackSource: fallbackContextSource })}
        wrap={diffWrap} onToggleWrap={() => setReviewDiffWrap(!diffWrap)}>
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
        ) : error && !diffData ? (
          <div role="alert" className="m-3 flex items-start justify-between gap-2 rounded-lg bg-danger-soft p-3 text-ui-sm text-danger">
            <div className="flex min-w-0 items-start gap-2">
              <IconAlertCircle size={15} className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-words">{msg("读取 Diff 失败：{error}", { error })}</span>
            </div>
            <button
              type="button"
              onClick={retry}
              className="shrink-0 rounded-md px-2 py-0.5 text-ui-xs font-medium text-danger transition-colors hover:bg-danger/15"
            >
              {msg("重试")}
            </button>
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
            {error && (
              <div role="alert" className="flex items-center justify-between gap-2 border-b border-danger/25 bg-danger-soft/60 px-3 py-1.5 text-ui-xs text-danger">
                <span className="min-w-0 truncate">{msg("刷新 Diff 失败：{error}", { error })}</span>
                <button
                  type="button"
                  onClick={retry}
                  className="shrink-0 rounded px-1.5 py-0.5 font-medium hover:bg-danger/15"
                >
                  {msg("重试")}
                </button>
              </div>
            )}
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
                  !readOnlySnapshot &&
                  fileReadStatus !== "read" &&
                  isHunkRead(readEntry, fp, {
                    worktreeHash: activeFile.worktreeHash,
                    diffFingerprint,
                  });

                return (
                  <div key={`${hunk.header}-${hunkIdx}`}>
                    <DiffContextBlock
                      hunk={hunk}
                      prevHunk={prevHunk}
                      hunkIdx={hunkIdx}
                      filePath={activeFile.path}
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

      </DiffBlameProvider>
      </DiffCommentProvider>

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
          constant={codeNav.symbolPicker.constant}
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
