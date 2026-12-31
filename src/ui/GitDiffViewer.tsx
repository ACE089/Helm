import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { SelectionThumb } from "./SelectionMotion";
import { useApp } from "../app-store";
import { bridge } from "../bridge";
import type {
  Bridge,
  GitDiffContextSource,
  GitDiffHunk,
  GitFileDiff,
  RepoFileChange,
  RepoSummary,
  TreeFileDiff,
} from "../bridge/types";
import {
  applyDiffRunEdit,
  extractSplitEditableRuns,
  extractUnifiedEditableRuns,
  type EditableDiffRun,
} from "../git/diff-inline-edit";
import {
  beginDiffSave, diffDraftKey, discardDiffDraft, editDiffDraft, useDiffDrafts, type DiffBase,
} from "../git/diff-drafts";
import { applyRevertHunk, matchesWorkingHunks } from "../git/hunk-revert";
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
  IconChevronLeft,
  IconChevronRight,
  IconColumns,
  IconCopy,
  IconFileDiff,
  IconJumpToSource,
  IconList,
  IconMaximize,
  IconSearch,
  IconUndo,
  IconWrapText,
  IconX,
} from "./Icons";
import {
  applyRevertBlockToHunks,
  computeDiffContextGap,
  extractDiffChangeBlocks,
  resolveDiffContextSource,
  type DiffChangeBlock,
} from "../git/diff-context";
import {
  buildLineStarts,
  computeStickyScopes,
  findDocumentSymbolOccurrences,
  offsetToLineCol,
  type DocumentSymbolAnalysis,
  type StickyScopeHeader,
} from "./code-editor-decorations";
import {
  applyLineEnding,
  applyScopedRename,
  detectIndentStyle,
  detectLineEnding,
  isValidIdentifierName,
  normalizeToLf,
} from "./code-editor-engine";
import { CodeHighlightLayer } from "./CodeHighlightLayer";
import { DiffCommentProvider } from "./DiffComments";
import { DiffBlameProvider } from "./DiffBlame";
import { DiffContextBlock, useDiffContextExpansion } from "./DiffContextBlock";
import { SplitDiffView, UnifiedDiffRows, type DiffInlineEditProps } from "./DiffRows";
import { formatDiffSplitLeftCss } from "./diff-split-resize";
import { FilePicker } from "./FilePicker";
import { FileTypeBadge } from "./FileTypeBadge";
import { OverviewRuler } from "./OverviewRuler";
import { gitStatusFileNameClass, gitStatusLabel, LineCounts } from "./ReviewVisuals";
import { SymbolMatchesPicker } from "./SymbolMatchesPicker";
import {
  highlightContainerClass,
  highlightDiffHunkLines,
  highlightSplitDiffRows,
  resolveHighlightLanguage,
} from "./syntax-highlight";
import { useFileDiff } from "./use-file-diff";
import { useCodeNavigation } from "./use-code-navigation";
import {
  useDiffSymbolHighlights,
  type DiffActiveEditCaret,
} from "./use-diff-symbol-highlights";
import { isImeComposing } from "./ime";
import { matchShortcut } from "./shortcuts";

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

function isFileConflictError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = "code" in err ? (err as { code?: unknown }).code : undefined;
  return code === "file_conflict" || code === "conflict";
}

interface DiffEditSnapshot {
  fullText: string;
  hunks: GitDiffHunk[];
  runId: string | null;
  selStart: number;
  selEnd: number;
  timestamp: number;
}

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
  /** An unsaved buffer whose unstaged change has disappeared from Git. */
  draftOnly?: boolean;
  /** Optional fallback source for expanding unchanged lines in cached historical diffs. */
  fallbackContextSource?: GitDiffContextSource | null;
  /** Hide the repo badge in the header when the parent container already shows the repo selector. */
  hideRepoBadge?: boolean;
  /** Optional prev/next file stepper for multi-file diff browsing. */
  fileNavigation?: {
    index: number;
    count: number;
    onSelect: (index: number) => void;
  };
  /** Optional read-state toggle for snapshot/branch reviews where the list may be hidden. */
  readToggle?: {
    read: boolean;
    onToggle: () => void;
  };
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
  onAfterMutate?: () => void;
}

export async function revertWorkspaceDiffBlock({
  cwd,
  wsSourcePath,
  hunk,
  block,
  io = bridge,
}: {
  cwd: string;
  wsSourcePath: string;
  hunk: GitDiffHunk;
  block: DiffChangeBlock;
  io?: Pick<Bridge, "readWorkspaceFile" | "writeWorkspaceFile"> | null;
}): Promise<
  | { ok: true; text: string; eol: "\r\n" | "\n"; stamp: string | null }
  | { ok: false; reason: string; conflict?: boolean }
> {
  if (typeof io?.readWorkspaceFile !== "function" || !io?.writeWorkspaceFile) {
    return { ok: false, reason: msg("文件内容已变化，请刷新 Diff 后重试") };
  }
  const fresh = await io.readWorkspaceFile(cwd, wsSourcePath);
  if (fresh.truncated) return { ok: false, reason: msg("文件超过 2 MB，仅支持预览") };
  if (fresh.content == null || fresh.isBinary || !fresh.stamp) {
    return { ok: false, reason: msg("文件内容已变化，请刷新 Diff 后重试") };
  }
  const eol = detectLineEnding(fresh.content);
  const baseText = normalizeToLf(fresh.content);
  const applied = applyRevertHunk(baseText, hunk, block.marker);
  if (!applied.ok) {
    return { ok: false, reason: applied.reason };
  }
  const diskContent = applyLineEnding(applied.text, eol);
  try {
    const result = await io.writeWorkspaceFile(
      cwd,
      wsSourcePath,
      diskContent,
      fresh.stamp,
    );
    return {
      ok: true,
      text: applied.text,
      eol,
      stamp: result.stamp ?? null,
    };
  } catch (err) {
    if (isFileConflictError(err)) {
      return { ok: false, reason: msg("文件内容已变化，请刷新 Diff 后重试"), conflict: true };
    }
    throw err;
  }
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

function splitFullFileLines(lfText: string): string[] {
  const trimmed = lfText.endsWith("\n") ? lfText.slice(0, -1) : lfText;
  return trimmed.length === 0 && lfText.length === 0 ? [] : trimmed.split("\n");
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
  onAfterMutate,
}: InlineGitDiffPreviewProps) {
  const { jumpToChatTurn, showToast } = useApp.getState();
  const diffWordHighlight = useApp((state) => state.settings.diffWordHighlight);
  const [revertingBlockKey, setRevertingBlockKey] = useState<string | null>(null);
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
  const isDeleted = activeFile.status === "deleted";
  const normWsPath = useMemo(
    () => normalizeReviewPath(activeFile.workspaceRelPath || activeFile.path),
    [activeFile.workspaceRelPath, activeFile.path],
  );
  const wsSourcePath = useMemo(
    () =>
      activeFile.workspaceRelPath ||
      (repo.relPath && repo.relPath !== "." ? `${repo.relPath}/${activeFile.path}` : activeFile.path),
    [activeFile.workspaceRelPath, repo.relPath, activeFile.path],
  );
  const language = useMemo(
    () => resolveHighlightLanguage(null, activeFile.path),
    [activeFile.path],
  );
  const sessionTurns =
    useReviewStore((s) => (sessionKey ? s.turnsBySession[sessionKey] : undefined)) ?? EMPTY_TURNS;

  const bodyScrollRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const [fullFileLines, setFullFileLines] = useState<string[] | null>(null);
  const fullFileLoadedKeyRef = useRef<string | null>(null);
  const fullFileKey = `${cwd}::${wsSourcePath}::${activeFile.worktreeHash ?? ""}::${activeFile.additions ?? ""}::${activeFile.deletions ?? ""}`;

  useEffect(() => {
    setFullFileLines(null);
    fullFileLoadedKeyRef.current = null;
  }, [fullFileKey]);

  const ensureFullFileLoaded = useCallback(() => {
    if (!cwd || !wsSourcePath || isDeleted || readOnlySnapshot || diffData?.isBinary || !bridge?.readWorkspaceFile) return;
    if (fullFileLoadedKeyRef.current === fullFileKey) return;
    fullFileLoadedKeyRef.current = fullFileKey;
    const targetKey = fullFileKey;
    void bridge
      .readWorkspaceFile(cwd, wsSourcePath)
      .then((res) => {
        if (fullFileLoadedKeyRef.current !== targetKey || res.truncated || res.content == null || res.isBinary || !res.stamp) return;
        setFullFileLines(splitFullFileLines(normalizeToLf(res.content)));
      })
      .catch(() => {});
  }, [cwd, wsSourcePath, isDeleted, readOnlySnapshot, diffData?.isBinary, fullFileKey]);

  useEffect(() => {
    ensureFullFileLoaded();
  }, [ensureFullFileLoaded]);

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
    const lastIdx = diffData.hunks.length - 1;
    return diffData.hunks.map((hunk, idx) => ({
      hunk,
      blocks: extractDiffChangeBlocks(hunk, idx, Boolean(diffData.isTruncated && idx === lastIdx)),
      attributions:
        !readOnlySnapshot && sessionTurns.length > 0
          ? attributeHunkToTurns(normWsPath, hunk, sessionTurns)
          : [],
      highlighted: highlightDiffHunkLines(hunk.lines, activeFile.path),
      wordDiffs: diffWordHighlight ? computeHunkWordDiffs(hunk.lines) : null,
    }));
  }, [diffData, activeFile.path, readOnlySnapshot, sessionTurns, normWsPath, diffWordHighlight]);

  const canRevertBlocks = Boolean(
    !readOnlySnapshot &&
      !loadDiff &&
      !activeFile.staged &&
      !isUntracked &&
      !isDeleted &&
      activeFile.status !== "conflicted" &&
      !repo.mergeHead &&
      !diffData?.isBinary &&
      !diffData?.isTruncated &&
      fullFileLines !== null &&
      onAfterMutate &&
      bridge?.writeWorkspaceFile,
  );

  const handleInlineRevertBlock = useCallback(
    async (hunkIdx: number, block: DiffChangeBlock) => {
      if (!canRevertBlocks || revertingBlockKey !== null || block.marker.truncated) return;
      const hunk = diffData?.hunks[hunkIdx];
      if (!hunk) return;
      setRevertingBlockKey(block.key);
      try {
        const res = await revertWorkspaceDiffBlock({ cwd, wsSourcePath, hunk, block });
        if (!res.ok) {
          showToast(res.reason, "warn");
          if (res.conflict) onAfterMutate?.();
          return;
        }
        showToast(msg("已还原此改动块"), "info");
        onAfterMutate?.();
      } catch (err) {
        showToast(msg("还原失败：{error}", { error: formatError(err) }), "error");
      } finally {
        setRevertingBlockKey(null);
      }
    },
    [canRevertBlocks, cwd, diffData?.hunks, onAfterMutate, revertingBlockKey, showToast, wsSourcePath],
  );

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

  const resolveLineMeta = useCallback(
    (lineEl: HTMLElement) => {
      const gapKey = lineEl.dataset.diffContextGap;
      const rowIdx = Number(lineEl.dataset.diffLine);
      if (gapKey && diffData) {
        const ctxLine = diffContext.resolveExpandedLine(gapKey, rowIdx, diffData.hunks);
        if (!ctxLine) return null;
        return {
          text: ctxLine.text,
          lineNumber: ctxLine.newLine ?? ctxLine.oldLine,
          side: "unified" as const,
          isDel: false,
        };
      }
      const hunkIdx = Number(lineEl.dataset.diffHunk);
      const line = hunksRender[hunkIdx]?.hunk.lines[rowIdx];
      if (!line) return null;
      return {
        text: line.text,
        lineNumber: line.newLine ?? line.oldLine,
        side: "unified" as const,
        isDel: line.type === "del",
      };
    },
    [diffContext, diffData, hunksRender],
  );

  const resolveDiffLineContext = useCallback(
    (lineEl: HTMLElement) => {
      const meta = resolveLineMeta(lineEl);
      if (!meta) return null;
      const lineNumber = meta.lineNumber ?? undefined;
      if (
        !meta.isDel &&
        fullFileLines &&
        lineNumber !== undefined &&
        lineNumber >= 1 &&
        lineNumber <= fullFileLines.length &&
        fullFileLines[lineNumber - 1] === meta.text
      ) {
        return {
          line: meta.text,
          lines: fullFileLines,
          lineIndex: lineNumber - 1,
          lineNumber,
        };
      }
      const hunkIdx = Number(lineEl.dataset.diffHunk);
      const entry = hunksRender[hunkIdx];
      const hunkLines = entry
        ? entry.hunk.lines.filter((l) => (!meta.isDel ? l.type !== "del" : l.type !== "add")).map((l) => l.text)
        : [meta.text];
      return {
        line: meta.text,
        lines: fullFileLines ?? hunkLines,
        lineIndex: fullFileLines ? undefined : hunkLines.indexOf(meta.text),
        lineNumber,
      };
    },
    [fullFileLines, hunksRender, resolveLineMeta],
  );

  const codeNav = useCodeNavigation({
    cwd,
    tabId,
    sourcePath: wsSourcePath,
    containerRef: bodyScrollRef,
    lineSelector: "[data-diff-code-line]",
    resolveLineContext: resolveDiffLineContext,
    onJumpSameFileLine: onJumpToFile ? (line) => onJumpToFile(line, false) : undefined,
    onModifierHoverStart: ensureFullFileLoaded,
  });

  const symbolHl = useDiffSymbolHighlights({
    stageRef,
    language,
    fullFileLines,
    contentKey: `${contextSessionKey}::${hunksRender.length}::${diffContext.expandedVersion}`,
    resolveLineMeta,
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
      <DiffCommentProvider
        key={`${cwd}:${repo.relPath}:${activeFile.path}:${activeFile.staged}:${loadDiffKey ?? ""}`}
        cwd={cwd}
        tabId={tabId}
        repoRelPath={repo.relPath}
        filePath={activeFile.path}
        oldPath={diffData?.oldPath ?? activeFile.oldPath}
        snapshot={readOnlySnapshot}
        staged={activeFile.staged}
      >
        <DiffBlameProvider
          cwd={cwd}
          tabId={tabId}
          repoRelPath={repo.relPath}
          filePath={activeFile.path}
          oldPath={diffData?.oldPath ?? activeFile.oldPath}
          diff={diffData}
          source={
            readOnlySnapshot
              ? null
              : resolveDiffContextSource(diffData, {
                  readOnlySnapshot,
                  isUntracked,
                  fileOldPath: activeFile.oldPath,
                  fallbackSource: fallbackContextSource,
                })
          }
        >
          <div
            ref={bodyScrollRef}
            onScroll={() => codeNav.clearReferenceHover()}
            onMouseMove={codeNav.handleCodeMouseMove}
            onMouseDown={(e) => {
              codeNav.handleCodeMouseDown(e);
              symbolHl.handleMouseDown(e);
            }}
            onMouseUp={symbolHl.handleMouseUp}
            onDoubleClick={symbolHl.handleDoubleClick}
            onClick={codeNav.handleCodeClick}
            onMouseLeave={codeNav.clearReferenceHover}
            className="diff-viewer max-h-[360px] overflow-auto"
          >
            <div ref={stageRef} className="relative">
              <CodeHighlightLayer rects={symbolHl.overlayRects} zIndexClass="z-[1]" />
              {hunksRender.map(({ hunk, blocks, attributions, highlighted, wordDiffs }, idx) => {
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
                      blockRevert={
                        canRevertBlocks && blocks.length > 0
                          ? {
                              blocks,
                              revertingKey: revertingBlockKey,
                              onRevertBlock: (block) => void handleInlineRevertBlock(idx, block),
                            }
                          : null
                      }
                    />
                  </div>
                );
              })}
            </div>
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

      {codeNav.filePicker && tabId && (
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
  hideRepoBadge = false,
  fileNavigation,
  readToggle,
  onJumpToTurn,
  draftOnly = false,
}: GitDiffViewerProps) {
  const {
    showToast,
    setReviewDiffMode,
    setReviewDiffWrap,
    setReviewDiffSplitRatio,
    jumpToChatTurn,
  } = useApp.getState();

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
  const diffSplitRatio = useApp((state) => state.workspace.reviewDiffSplitRatio);
  const diffWordHighlight = useApp((state) => state.settings.diffWordHighlight);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [revertingBlockKey, setRevertingBlockKey] = useState<string | null>(null);
  const { key: diffKey, loading, error, diffData, retry } = useFileDiff(
    cwd,
    repo,
    activeFile,
    loadDiff,
    loadDiffKey,
  );
  const [copiedDiff, setCopiedDiff] = useState(false);
  const [activeHunkIdx, setActiveHunkIdx] = useState(0);
  const [topVisibleNewLine, setTopVisibleNewLine] = useState<number>(1);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const viewKey = JSON.stringify([tabId, diffKey]);
  const previousDiffKey = useRef(viewKey);
  const rootRef = useRef<HTMLDivElement>(null);
  const bodyScrollRef = useRef<HTMLDivElement>(null);
  const diffStageRef = useRef<HTMLDivElement>(null);
  const hunkRefs = useRef<(HTMLDivElement | null)[]>([]);
  const lastPointerInsideRef = useRef(false);

  // Diff Cmd+F search state
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findIndex, setFindIndex] = useState(0);
  const findInputRef = useRef<HTMLInputElement>(null);

  // Working-tree full file & Option A in-place editing state
  const [workingFile, setWorkingFile] = useState<(DiffBase & { key: string }) | null>(null);
  const readSeq = useRef(0);
  const [truncatedKey, setTruncatedKey] = useState<string | null>(null);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [activeRunSelection, setActiveRunSelection] = useState<{ start: number; end: number } | null>(null);
  const [activeRunSelectionSeq, setActiveRunSelectionSeq] = useState(0);
  const [activeEditCaret, setActiveEditCaret] = useState<DiffActiveEditCaret | null>(null);
  const editHistoryRef = useRef<{ entries: DiffEditSnapshot[]; index: number }>({
    entries: [],
    index: -1,
  });

  // Inline F2 / Shift+F6 scoped rename state inside Diff editor
  const [renameState, setRenameState] = useState<{
    analysis: DocumentSymbolAnalysis;
    value: string;
    left: number;
    top: number;
  } | null>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const renamePopoverRef = useRef<HTMLDivElement>(null);

  const formatted = useMemo(() => formatDisplayPath(activeFile.path), [activeFile.path]);
  const wsSourcePath = useMemo(
    () =>
      activeFile.workspaceRelPath ||
      (repo.relPath && repo.relPath !== "." ? `${repo.relPath}/${activeFile.path}` : activeFile.path),
    [activeFile.workspaceRelPath, repo.relPath, activeFile.path],
  );
  const language = useMemo(
    () => resolveHighlightLanguage(null, activeFile.path),
    [activeFile.path],
  );
  const hlClassName = useMemo(
    () => highlightContainerClass({ filePath: activeFile.path }),
    [activeFile.path],
  );

  const isUntracked = activeFile.status === "untracked";
  const isDeleted = activeFile.status === "deleted";
  const fullFileKey = JSON.stringify([
    viewKey, draftOnly, wsSourcePath, activeFile.worktreeHash, activeFile.additions, activeFile.deletions,
  ]);
  const fullFileKeyRef = useRef(fullFileKey);
  fullFileKeyRef.current = fullFileKey;
  const fullFileLoadedKeyRef = useRef<string | null>(null);

  const draftKey = readOnlySnapshot || activeFile.staged ? "" : diffDraftKey(tabId, cwd, wsSourcePath);
  const draftState = useDiffDrafts((state) => state[draftKey]);
  const savingDraft = Boolean(draftState?.saving);
  const isDirty = Boolean(draftState);
  const currentFile = workingFile?.key === fullFileKey ? workingFile : null;
  const externalConflict = Boolean(draftState && (
    draftState.conflict || (currentFile && draftState.stamp !== currentFile.stamp)
  ));
  const matchesFile = useMemo(
    () => Boolean(currentFile && diffData && matchesWorkingHunks(currentFile.baseText, diffData.hunks)),
    [currentFile, diffData],
  );
  const canInlineEdit = Boolean(
    draftKey && !isDeleted && !diffData?.isBinary && !diffData?.isTruncated &&
    bridge?.writeWorkspaceFile && currentFile && (isDirty || matchesFile) &&
    !mutating && !revertingBlockKey,
  );
  const setDraftState = useCallback((edit: { fullText: string; hunks: GitDiffHunk[] }) => {
    if (!draftKey || !currentFile) return;
    editDiffDraft({ tabId, cwd, repoRelPath: repo.relPath, file: activeFile }, currentFile, edit);
  }, [draftKey, tabId, cwd, repo.relPath, activeFile, currentFile]);
  const activeFullText = draftState?.fullText ?? currentFile?.baseText ?? null;
  const fullFileLines = useMemo(
    () => (activeFullText !== null ? splitFullFileLines(activeFullText) : null),
    [activeFullText],
  );
  const indentStyle = useMemo(
    () => detectIndentStyle(activeFullText ?? "", language),
    [activeFullText, language],
  );

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  // Reset transient state whenever the target diff file changes.
  useEffect(() => {
    setConfirmDiscard(false);
    setFindOpen(false);
    setFindQuery("");
    setFindIndex(0);
    setRenameState(null);
    if (previousDiffKey.current !== viewKey) {
      previousDiffKey.current = viewKey;
      setActiveHunkIdx(0);
      setTopVisibleNewLine(1);
      setActiveRunId(null);
      setActiveRunSelection(null);
      setActiveEditCaret(null);
      editHistoryRef.current = { entries: [], index: -1 };
      if (bodyScrollRef.current) bodyScrollRef.current.scrollTop = 0;
    }
  }, [viewKey]);

  // Eagerly load full working-tree file so both logical symbol highlights and Option A inline editing work instantly.
  const binaryDiff = Boolean(diffData?.isBinary);
  const loadWorkingFile = useCallback(
    async (force = false) => {
      if (!cwd || !wsSourcePath || isDeleted || readOnlySnapshot || binaryDiff || !bridge?.readWorkspaceFile) return;
      if (!force && fullFileLoadedKeyRef.current === fullFileKey) return;
      fullFileLoadedKeyRef.current = fullFileKey;
      const seq = ++readSeq.current;
      try {
        const res = await bridge.readWorkspaceFile(cwd, wsSourcePath);
        if (seq !== readSeq.current || fullFileKeyRef.current !== fullFileKey) return;
        setTruncatedKey(res.truncated ? fullFileKey : null);
        if (res.truncated || res.content == null || res.isBinary || !res.stamp) {
          setWorkingFile(null);
          return;
        }
        setWorkingFile({
          key: fullFileKey,
          baseText: normalizeToLf(res.content),
          eol: detectLineEnding(res.content),
          stamp: res.stamp,
        });
        return true;
      } catch {
        if (seq === readSeq.current) {
          setWorkingFile(null);
          fullFileLoadedKeyRef.current = null;
        }
      }
    },
    [cwd, wsSourcePath, isDeleted, readOnlySnapshot, binaryDiff, fullFileKey],
  );

  useEffect(() => {
    fullFileLoadedKeyRef.current = null;
    setWorkingFile(null);
    void loadWorkingFile(true);
    return () => { readSeq.current++; };
  }, [loadWorkingFile]);

  const ensureFullFileLoaded = useCallback(() => {
    void loadWorkingFile(false);
  }, [loadWorkingFile]);

  // Track whether the user's last pointer interaction was inside this Diff viewer (for Cmd+F routing).
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const root = rootRef.current;
      const target = event.target as Node | null;
      lastPointerInsideRef.current = Boolean(root && target && root.contains(target));
      if (renameState && renamePopoverRef.current && target && !renamePopoverRef.current.contains(target)) {
        setRenameState(null);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [renameState]);

  // Escape priority: close rename -> close find -> cancel discard confirm -> let pane close diff.
  useEffect(() => {
    if (!confirmDiscard && !findOpen && !renameState) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isImeComposing(event) || event.defaultPrevented) return;
      const root = rootRef.current;
      if (!root || root.closest("[inert]") || root.getClientRects().length === 0) return;
      if (renameState) {
        event.preventDefault();
        event.stopPropagation();
        setRenameState(null);
        return;
      }
      if (findOpen) {
        event.preventDefault();
        event.stopPropagation();
        setFindOpen(false);
        return;
      }
      if (confirmDiscard && shouldConsumeDiscardEscape(event, root)) {
        event.preventDefault();
        event.stopPropagation();
        setConfirmDiscard(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [confirmDiscard, findOpen, renameState]);

  // Cmd+F inside GitDiffViewer opens the Diff Find Bar!
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      const root = rootRef.current;
      if (!root || root.closest("[inert]") || root.getClientRects().length === 0) return;
      const state = useApp.getState();
      if (matchShortcut(event, IS_MAC, state.settings.shortcuts)?.id !== "file-find") return;

      const activeInside = Boolean(document.activeElement && root.contains(document.activeElement));
      const selNode = typeof window !== "undefined" ? window.getSelection()?.anchorNode : null;
      const selInside = Boolean(selNode && root.contains(selNode));
      const insideModal = Boolean(root.closest('[role="dialog"], dialog[open]'));
      if (!activeInside && !selInside && !lastPointerInsideRef.current && !insideModal) return;

      event.preventDefault();
      event.stopPropagation();
      setFindOpen(true);
      requestAnimationFrame(() => {
        findInputRef.current?.focus();
        findInputRef.current?.select();
      });
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  // Global Cmd+S when dirty and focus is inside this Diff viewer
  const handleSaveDraft = useCallback(
    async (force = false) => {
      if (!canInlineEdit || !draftState || !bridge.writeWorkspaceFile) return;
      if (externalConflict && !force) {
        showToast(msg("文件已在外部修改"), "warn");
        return;
      }
      const finish = beginDiffSave(draftKey, draftState);
      if (!finish) return;
      try {
        const result = await bridge.writeWorkspaceFile(
          cwd,
          wsSourcePath,
          applyLineEnding(draftState.fullText, draftState.eol),
          force ? null : draftState.stamp,
        );
        if (!result.stamp) {
          finish({ conflict: true });
          onAfterMutate();
          return;
        }
        if (fullFileKeyRef.current === fullFileKey) {
          readSeq.current++;
          setWorkingFile({
            key: fullFileKey, baseText: draftState.fullText, eol: draftState.eol, stamp: result.stamp,
          });
        }
        finish({ stamp: result.stamp });
        if (fullFileKeyRef.current === fullFileKey && !useDiffDrafts.getState()[draftKey]) {
          editHistoryRef.current = { entries: [], index: -1 };
          showToast(msg("已保存"), "info");
        }
        onAfterMutate();
      } catch (err) {
        const conflict = isFileConflictError(err);
        finish({ conflict });
        if (conflict) showToast(msg("文件已在外部修改"), "warn");
        else showToast(msg("保存失败：{error}", { error: formatError(err) }), "error");
      }
    },
    [canInlineEdit, cwd, draftKey, draftState, externalConflict, fullFileKey, onAfterMutate, showToast, wsSourcePath],
  );

  const handleDiscardDraft = useCallback(async () => {
    if (!draftState || savingDraft) return;
    if (!await loadWorkingFile(true)) {
      if (fullFileKeyRef.current === fullFileKey) showToast(msg("文件内容已变化，请刷新 Diff 后重试"), "warn");
      return;
    }
    if (useDiffDrafts.getState()[draftKey] !== draftState) return;
    discardDiffDraft(draftKey, draftState);
    setActiveRunId(null);
    setActiveRunSelection(null);
    setActiveEditCaret(null);
    editHistoryRef.current = { entries: [], index: -1 };
    onAfterMutate();
  }, [draftKey, draftState, fullFileKey, loadWorkingFile, onAfterMutate, savingDraft, showToast]);

  // Allow Cmd+S / Ctrl+S while dirty even if focus moved out of the active run textarea.
  useEffect(() => {
    if (!isDirty) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      const mod = IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!mod || event.altKey || event.shiftKey || event.key.toLowerCase() !== "s") return;
      const root = rootRef.current;
      if (!root || root.closest("[inert]") || root.getClientRects().length === 0) return;
      const activeInside = Boolean(document.activeElement && root.contains(document.activeElement));
      if (!activeInside && !lastPointerInsideRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      void handleSaveDraft(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [handleSaveDraft, isDirty]);

  const effectiveHunks = useMemo<GitDiffHunk[]>(
    () => draftState?.hunks ?? diffData?.hunks ?? [],
    [diffData?.hunks, draftState?.hunks],
  );

  // Revert a single contiguous green/red change block cleanly
  const handleRevertBlock = useCallback(
    async (hunkIdx: number, block: DiffChangeBlock) => {
      if (
        readOnlySnapshot ||
        loadDiff ||
        activeFile.staged ||
        isUntracked ||
        isDeleted ||
        activeFile.status === "conflicted" ||
        repo.mergeHead ||
        block.marker.truncated ||
        revertingBlockKey !== null
      ) {
        return;
      }
      const hunk = effectiveHunks[hunkIdx];
      if (!hunk || !bridge.writeWorkspaceFile) return;
      setRevertingBlockKey(block.key);
      try {
        // If user already has unsaved inline edits, apply into draft so Cmd+Z can undo the revert too!
        if (isDirty && draftState && activeFullText !== null) {
          const applied = applyRevertHunk(activeFullText, hunk, block.marker);
          if (!applied.ok) {
            showToast(applied.reason, "warn");
            return;
          }
          const nextHunks = applyRevertBlockToHunks(effectiveHunks, hunkIdx, block);
          const hist = editHistoryRef.current;
          if (hist.index < hist.entries.length - 1) hist.entries.splice(hist.index + 1);
          hist.entries.push({
            fullText: applied.text,
            hunks: nextHunks,
            runId: null,
            selStart: 0,
            selEnd: 0,
            timestamp: Date.now(),
          });
          hist.index = hist.entries.length - 1;
          setDraftState({ fullText: applied.text, hunks: nextHunks });
          setActiveRunId(null);
          setActiveEditCaret(null);
          showToast(msg("已还原此改动块（按 ⌘S 保存）"), "info");
          return;
        }

        const targetKey = fullFileKey;
        const res = await revertWorkspaceDiffBlock({ cwd, wsSourcePath, hunk, block });
        if (!res.ok) {
          showToast(res.reason, "warn");
          if (res.conflict) onAfterMutate();
          return;
        }
        if (fullFileKeyRef.current === targetKey) {
          readSeq.current++;
          setWorkingFile(res.stamp ? {
            key: targetKey,
            baseText: res.text,
            eol: res.eol,
            stamp: res.stamp,
          } : null);
          setActiveRunId(null);
          setActiveEditCaret(null);
        }
        showToast(msg("已还原此改动块"), "info");
        onAfterMutate();
      } catch (err) {
        showToast(msg("还原失败：{error}", { error: formatError(err) }), "error");
      } finally {
        setRevertingBlockKey(null);
      }
    },
    [
      activeFile.staged,
      activeFile.status,
      activeFullText,
      cwd,
      draftState,
      effectiveHunks,
      fullFileKey,
      isDeleted,
      isDirty,
      isUntracked,
      loadDiff,
      onAfterMutate,
      readOnlySnapshot,
      repo.mergeHead,
      revertingBlockKey,
      setDraftState,
      showToast,
      wsSourcePath,
    ],
  );

  const runDiscard = async () => {
    if (mutating || savingDraft || revertingBlockKey) return;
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
        if (draftState) discardDiffDraft(draftKey, draftState);
        if (fullFileKeyRef.current === fullFileKey) setActiveRunId(null);
        showToast(res.message, "info");
        onAfterMutate();
      } else {
        showToast(res.message, "error");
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
    if (effectiveHunks.length === 0) return [];
    const lastIdx = effectiveHunks.length - 1;
    return effectiveHunks.map((hunk, idx) => {
      const fp = hunkFingerprints[idx] ?? `hunk-${idx}`;
      const blocks = extractDiffChangeBlocks(
        hunk,
        idx,
        Boolean(diffData?.isTruncated && idx === lastIdx),
      );
      const attributions =
        !readOnlySnapshot && sessionTurns.length > 0
          ? attributeHunkToTurns(normWsPath, hunk, sessionTurns)
          : [];
      if (showSplit) {
        const splitRows = buildSplitDiffRows(hunk);
        const splitHighlight = highlightSplitDiffRows(splitRows, activeFile.path);
        const splitWordDiffs = diffWordHighlight ? computeSplitWordDiffs(splitRows) : null;
        return {
          hunk,
          fp,
          blocks,
          attributions,
          splitRows,
          splitHighlight,
          splitWordDiffs,
          unifiedHighlight: null,
          unifiedWordDiffs: null,
        };
      }
      const unifiedHighlight = highlightDiffHunkLines(hunk.lines, activeFile.path);
      const unifiedWordDiffs = diffWordHighlight ? computeHunkWordDiffs(hunk.lines) : null;
      return {
        hunk,
        fp,
        blocks,
        attributions,
        splitRows: null,
        splitHighlight: null,
        splitWordDiffs: null,
        unifiedHighlight,
        unifiedWordDiffs,
      };
    });
  }, [
    effectiveHunks,
    diffData?.isTruncated,
    showSplit,
    activeFile.path,
    hunkFingerprints,
    readOnlySnapshot,
    sessionTurns,
    normWsPath,
    diffWordHighlight,
  ]);

  // All editable runs in document order (for ArrowUp/ArrowDown run stepping!)
  const allEditableRuns = useMemo<EditableDiffRun[]>(() => {
    if (!canInlineEdit) return [];
    const runs: EditableDiffRun[] = [];
    for (let idx = 0; idx < hunkRenderData.length; idx += 1) {
      const item = hunkRenderData[idx];
      if (showSplit && item.splitRows) {
        runs.push(...extractSplitEditableRuns(idx, item.splitRows));
      } else {
        runs.push(...extractUnifiedEditableRuns(idx, item.hunk.lines));
      }
    }
    return runs;
  }, [canInlineEdit, hunkRenderData, showSplit]);

  // Diff Overview Ruler add/del bands across rendered lines
  const diffRulerBands = useMemo(() => {
    const addRows: number[] = [];
    const delRows: number[] = [];
    let rowIdx = 0;
    for (const item of hunkRenderData) {
      if (showSplit && item.splitRows) {
        for (const r of item.splitRows) {
          if (r.left.kind !== "empty") {
            rowIdx += 1;
            if (r.left.kind === "del") delRows.push(rowIdx);
          }
          if (r.right.kind !== "empty") {
            rowIdx += 1;
            if (r.right.kind === "add") addRows.push(rowIdx);
          }
        }
      } else {
        for (const l of item.hunk.lines) {
          rowIdx += 1;
          if (l.type === "add") addRows.push(rowIdx);
          else if (l.type === "del") delRows.push(rowIdx);
        }
      }
    }
    return { addRows, delRows };
  }, [hunkRenderData, showSplit]);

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

  const resolveLineMeta = useCallback(
    (lineEl: HTMLElement) => {
      const gapKey = lineEl.dataset.diffContextGap;
      const rowIdx = Number(lineEl.dataset.diffLine);
      const sideAttr = lineEl.dataset.diffSide;
      const side: "left" | "right" | "unified" =
        sideAttr === "left" || sideAttr === "right" ? sideAttr : "unified";

      if (gapKey) {
        const ctxLine = diffContext.resolveExpandedLine(gapKey, rowIdx, effectiveHunks);
        if (!ctxLine) return null;
        return {
          text: ctxLine.text,
          lineNumber: side === "left" ? ctxLine.oldLine : (ctxLine.newLine ?? ctxLine.oldLine),
          side,
          isDel: false,
        };
      }

      const hunkIdx = Number(lineEl.dataset.diffHunk);
      const entry = hunkRenderData[hunkIdx];
      if (!entry) return null;

      if (side === "left" || side === "right") {
        const cell = entry.splitRows?.[rowIdx]?.[side];
        if (!cell || cell.kind === "empty") return null;
        return {
          text: cell.text,
          lineNumber: cell.lineNum,
          side,
          isDel: cell.kind === "del",
        };
      }

      const line = entry.hunk.lines[rowIdx];
      if (!line) return null;
      return {
        text: line.text,
        lineNumber: line.newLine ?? line.oldLine,
        side: "unified" as const,
        isDel: line.type === "del",
      };
    },
    [diffContext, effectiveHunks, hunkRenderData],
  );

  const resolveDiffLineContext = useCallback(
    (lineEl: HTMLElement) => {
      const meta = resolveLineMeta(lineEl);
      if (!meta) return null;
      const lineNumber = meta.lineNumber ?? undefined;
      const isNewSide = meta.side === "left" ? false : !meta.isDel;

      if (
        isNewSide &&
        fullFileLines &&
        lineNumber !== undefined &&
        lineNumber >= 1 &&
        lineNumber <= fullFileLines.length &&
        fullFileLines[lineNumber - 1] === meta.text
      ) {
        return {
          line: meta.text,
          lines: fullFileLines,
          lineIndex: lineNumber - 1,
          lineNumber,
        };
      }

      const hunkIdx = Number(lineEl.dataset.diffHunk);
      const entry = hunkRenderData[hunkIdx];
      const hunkLines = entry
        ? entry.hunk.lines
            .filter((l) => (isNewSide ? l.type !== "del" : l.type !== "add"))
            .map((l) => l.text)
        : [meta.text];
      return {
        line: meta.text,
        lines: fullFileLines ?? hunkLines,
        lineIndex: fullFileLines ? undefined : hunkLines.indexOf(meta.text),
        lineNumber,
      };
    },
    [fullFileLines, hunkRenderData, resolveLineMeta],
  );

  // Jump to same-file line inside Diff if visible, otherwise open source file at that line.
  const handleJumpSameFileLine = useCallback(
    (line: number) => {
      const container = bodyScrollRef.current;
      const targetEl = container?.querySelector<HTMLElement>(`[data-diff-new-line="${line}"]`);
      if (targetEl) {
        targetEl.scrollIntoView({ behavior: "smooth", block: "center" });
        return;
      }
      onJumpToFile?.(line, false);
    },
    [onJumpToFile],
  );

  const codeNav = useCodeNavigation({
    cwd,
    tabId,
    sourcePath: wsSourcePath,
    containerRef: bodyScrollRef,
    lineSelector: "[data-diff-code-line]",
    resolveLineContext: resolveDiffLineContext,
    onJumpSameFileLine: handleJumpSameFileLine,
    onModifierHoverStart: ensureFullFileLoaded,
  });

  const symbolHl = useDiffSymbolHighlights({
    stageRef: diffStageRef,
    language,
    fullFileLines,
    contentKey: `${diffKey}::${showSplit ? "s" : "u"}::${diffWrap ? "w" : "nw"}::${effectiveHunks.length}::${activeFullText?.length ?? 0}::${diffContext.expandedVersion}`,
    activeEditCaret,
    findQuery: findOpen ? findQuery : "",
    findActiveIndex: findIndex,
    resolveLineMeta,
  });

  // Scroll active Cmd+F match into view when findIndex or findQuery changes.
  const lastScrolledFindRef = useRef<{ query: string; idx: number } | null>(null);
  useEffect(() => {
    if (!findOpen || symbolHl.findMatches.length === 0) {
      lastScrolledFindRef.current = null;
      return;
    }
    const clampedIdx = Math.max(0, Math.min(symbolHl.findMatches.length - 1, findIndex));
    if (
      lastScrolledFindRef.current?.query === findQuery &&
      lastScrolledFindRef.current?.idx === clampedIdx
    ) {
      return;
    }
    lastScrolledFindRef.current = { query: findQuery, idx: clampedIdx };
    symbolHl.findMatches[clampedIdx]?.el.scrollIntoView({ block: "center", inline: "nearest" });
  }, [findIndex, findOpen, findQuery, symbolHl.findMatches]);

  const stepDiffFind = useCallback(
    (delta: -1 | 1) => {
      const count = symbolHl.findMatches.length;
      if (count === 0) return;
      setFindIndex((prev) => (prev + delta + count) % count);
    },
    [symbolHl.findMatches.length],
  );

  // Sticky Scroll headers for Diff body
  const stickyScopes = useMemo<StickyScopeHeader[]>(() => {
    if (topVisibleNewLine <= 1) return [];
    if (activeFullText && fullFileLines && fullFileLines.length >= 16) {
      const scopes = computeStickyScopes(
        activeFullText,
        fullFileLines,
        topVisibleNewLine,
        language,
        2,
        indentStyle.size,
      );
      if (scopes.length > 0) return scopes;
    }
    const heading = formatSectionHeading(hunkRenderData[clampedActiveHunk]?.hunk.sectionHeading ?? "");
    if (heading && activeHunkIdx > 0) {
      return [{ line: hunkRenderData[clampedActiveHunk]?.hunk.newStart ?? 1, text: heading, indent: 0 }];
    }
    return [];
  }, [activeFullText, activeHunkIdx, clampedActiveHunk, fullFileLines, hunkRenderData, indentStyle.size, language, topVisibleNewLine]);

  // Option A in-place edit handlers
  const handleActivateRun = useCallback(
    (run: EditableDiffRun, initialOffset: number) => {
      if (!canInlineEdit || !workingFile) return;
      // Ensure initial baseline snapshot exists in undo stack
      if (editHistoryRef.current.entries.length === 0) {
        editHistoryRef.current = {
          entries: [
            {
              fullText: activeFullText ?? workingFile.baseText,
              hunks: effectiveHunks,
              runId: run.runId,
              selStart: initialOffset,
              selEnd: initialOffset,
              timestamp: 0,
            },
          ],
          index: 0,
        };
      }
      setActiveRunId(run.runId);
      setActiveRunSelection({ start: initialOffset, end: initialOffset });
      setActiveRunSelectionSeq((seq) => seq + 1);
      const starts = buildLineStarts(run.text);
      const pos = offsetToLineCol(starts, initialOffset);
      setActiveEditCaret({
        line: run.startLine + pos.line - 1,
        col: pos.col,
        endLine: run.startLine + pos.line - 1,
        endCol: pos.col,
      });
    },
    [activeFullText, canInlineEdit, effectiveHunks, workingFile],
  );

  const handleChangeRun = useCallback(
    (
      run: EditableDiffRun,
      nextText: string,
      selStart: number,
      selEnd: number,
      forceBreak = false,
    ) => {
      if (!canInlineEdit || !workingFile) return;
      const baseFull = draftState?.fullText ?? workingFile.baseText;
      const baseHunks = draftState?.hunks ?? effectiveHunks;
      const res = applyDiffRunEdit(
        baseFull,
        baseHunks,
        run.hunkIdx,
        run.startLine,
        run.endLine,
        nextText,
      );
      if (!res) return;

      const now = Date.now();
      const hist = editHistoryRef.current;
      if (hist.entries.length === 0) {
        hist.entries.push({
          fullText: baseFull,
          hunks: baseHunks,
          runId: run.runId,
          selStart,
          selEnd,
          timestamp: 0,
        });
        hist.index = 0;
      }
      if (hist.index < hist.entries.length - 1) {
        hist.entries.splice(hist.index + 1);
      }
      const cur = hist.entries[hist.index];
      const shouldCoalesce =
        !forceBreak &&
        hist.index > 0 &&
        cur &&
        cur.runId === run.runId &&
        now - cur.timestamp <= 450 &&
        Math.abs(res.fullText.length - cur.fullText.length) === 1;
      const nextSnap: DiffEditSnapshot = {
        fullText: res.fullText,
        hunks: res.hunks,
        runId: run.runId,
        selStart,
        selEnd,
        timestamp: now,
      };
      if (shouldCoalesce) {
        hist.entries[hist.index] = nextSnap;
      } else {
        hist.entries.push(nextSnap);
        if (hist.entries.length > 150) hist.entries.shift();
        hist.index = hist.entries.length - 1;
      }

      setDraftState({ fullText: res.fullText, hunks: res.hunks });
      const starts = buildLineStarts(nextText);
      const sPos = offsetToLineCol(starts, Math.min(selStart, selEnd));
      const ePos = offsetToLineCol(starts, Math.max(selStart, selEnd));
      if (sPos.line !== ePos.line) {
        setActiveEditCaret((prev) => (prev === null ? prev : null));
      } else {
        setActiveEditCaret({
          line: run.startLine + sPos.line - 1,
          col: sPos.col,
          endLine: run.startLine + ePos.line - 1,
          endCol: ePos.col,
        });
      }
    },
    [canInlineEdit, draftState?.fullText, draftState?.hunks, effectiveHunks, setDraftState, workingFile],
  );

  const handleRunSelectionChange = useCallback(
    (run: EditableDiffRun, selStart: number, selEnd: number) => {
      const starts = buildLineStarts(run.text);
      const sPos = offsetToLineCol(starts, Math.min(selStart, selEnd));
      const ePos = offsetToLineCol(starts, Math.max(selStart, selEnd));
      // Multi-line selections never produce symbol occurrences or bracket matches;
      // keeping `activeEditCaret` null avoids full-viewer re-renders on every drag frame.
      if (sPos.line !== ePos.line) {
        setActiveEditCaret((prev) => (prev === null ? prev : null));
        return;
      }
      const next: DiffActiveEditCaret = {
        line: run.startLine + sPos.line - 1,
        col: sPos.col,
        endLine: run.startLine + ePos.line - 1,
        endCol: ePos.col,
      };
      setActiveEditCaret((prev) =>
        prev &&
        prev.line === next.line &&
        prev.col === next.col &&
        prev.endLine === next.endLine &&
        prev.endCol === next.endCol
          ? prev
          : next,
      );
    },
    [],
  );

  const handleDiffUndo = useCallback(() => {
    const hist = editHistoryRef.current;
    if (hist.index <= 0) return;
    hist.index -= 1;
    const snap = hist.entries[hist.index];
    setDraftState({ fullText: snap.fullText, hunks: snap.hunks });
    if (snap.runId) {
      setActiveRunId(snap.runId);
      setActiveRunSelection({ start: snap.selStart, end: snap.selEnd });
      setActiveRunSelectionSeq((seq) => seq + 1);
    }
  }, [setDraftState]);

  const handleDiffRedo = useCallback(() => {
    const hist = editHistoryRef.current;
    if (hist.index < 0 || hist.index >= hist.entries.length - 1) return;
    hist.index += 1;
    const snap = hist.entries[hist.index];
    setDraftState({ fullText: snap.fullText, hunks: snap.hunks });
    if (snap.runId) {
      setActiveRunId(snap.runId);
      setActiveRunSelection({ start: snap.selStart, end: snap.selEnd });
      setActiveRunSelectionSeq((seq) => seq + 1);
    }
  }, [setDraftState]);

  const handleStepRun = useCallback(
    (run: EditableDiffRun, direction: "up" | "down") => {
      const idx = allEditableRuns.findIndex((r) => r.runId === run.runId);
      if (idx < 0) return;
      const target = direction === "up" ? allEditableRuns[idx - 1] : allEditableRuns[idx + 1];
      if (!target) return;
      const offset = direction === "up" ? target.text.length : 0;
      handleActivateRun(target, offset);
    },
    [allEditableRuns, handleActivateRun],
  );

  const handleOpenDiffRename = useCallback(
    (run: EditableDiffRun, offset: number) => {
      if (!activeFullText || !fullFileLines) return;
      const starts = buildLineStarts(run.text);
      const pos = offsetToLineCol(starts, offset);
      const fileLine = run.startLine + pos.line - 1;
      const analysis = findDocumentSymbolOccurrences(
        activeFullText,
        fullFileLines,
        fileLine,
        pos.col,
        null,
        language,
      );
      if (!analysis || !analysis.canRename || analysis.occurrences.length === 0) return;
      const lineEl = bodyScrollRef.current?.querySelector<HTMLElement>(`[data-diff-new-line="${fileLine}"]`);
      const rect = lineEl?.getBoundingClientRect() ?? rootRef.current?.getBoundingClientRect();
      const left = Math.max(12, Math.min((rect?.left ?? 80) + 120, (typeof window !== "undefined" ? window.innerWidth : 1200) - 276));
      const top = Math.max(12, Math.min((rect?.bottom ?? 120) + 6, (typeof window !== "undefined" ? window.innerHeight : 800) - 96));
      setRenameState({ analysis, value: analysis.symbol, left, top });
      requestAnimationFrame(() => {
        renameInputRef.current?.focus();
        renameInputRef.current?.select();
      });
    },
    [activeFullText, fullFileLines, language],
  );

  const commitDiffRename = useCallback(() => {
    if (!renameState || !activeFullText || !workingFile) return;
    const trimmed = renameState.value.trim();
    if (!trimmed || trimmed === renameState.analysis.symbol) {
      setRenameState(null);
      return;
    }
    if (!isValidIdentifierName(trimmed)) return;
    const res = applyScopedRename(activeFullText, renameState.analysis.occurrences, trimmed);
    setRenameState(null);
    if (!res) return;

    // Update both fullText and matching lines inside effectiveHunks synchronously
    const nextFileLines = splitFullFileLines(res.text);
    const nextHunks = effectiveHunks.map((hunk) => ({
      ...hunk,
      lines: hunk.lines.map((line) => {
        if (line.type === "del" || line.newLine === null) return line;
        const updatedText = nextFileLines[line.newLine - 1];
        if (updatedText === undefined || updatedText === line.text) return line;
        return { ...line, type: "add" as const, oldLine: null, text: updatedText };
      }),
    }));

    const hist = editHistoryRef.current;
    if (hist.entries.length === 0) {
      hist.entries.push({
        fullText: activeFullText,
        hunks: effectiveHunks,
        runId: activeRunId,
        selStart: 0,
        selEnd: 0,
        timestamp: 0,
      });
      hist.index = 0;
    }
    if (hist.index < hist.entries.length - 1) hist.entries.splice(hist.index + 1);
    hist.entries.push({
      fullText: res.text,
      hunks: nextHunks,
      runId: activeRunId,
      selStart: 0,
      selEnd: 0,
      timestamp: Date.now(),
    });
    hist.index = hist.entries.length - 1;
    setDraftState({ fullText: res.text, hunks: nextHunks });
  }, [activeFullText, activeRunId, effectiveHunks, renameState, setDraftState, workingFile]);

  const inlineEditProps = useMemo<DiffInlineEditProps | null>(() => {
    if (!canInlineEdit) return null;
    return {
      activeRunId,
      activeSelection: activeRunSelection,
      activeSelectionSeq: activeRunSelectionSeq,
      language,
      indentStyle,
      onActivateRun: handleActivateRun,
      onChangeRun: handleChangeRun,
      onSelectionChange: handleRunSelectionChange,
      onUndo: handleDiffUndo,
      onRedo: handleDiffRedo,
      onSave: () => void handleSaveDraft(false),
      onExitRun: () => {
        setActiveRunId(null);
        setActiveEditCaret(null);
      },
      onStepRun: handleStepRun,
      onOpenRename: handleOpenDiffRename,
    };
  }, [
    activeRunId,
    activeRunSelection,
    activeRunSelectionSeq,
    canInlineEdit,
    handleActivateRun,
    handleChangeRun,
    handleDiffRedo,
    handleDiffUndo,
    handleOpenDiffRename,
    handleRunSelectionChange,
    handleSaveDraft,
    handleStepRun,
    indentStyle,
    language,
  ]);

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
    if (!container) return;
    const containerTop = container.getBoundingClientRect().top;
    if (hunkCount > 1) {
      let current = 0;
      for (let i = 0; i < hunkCount; i += 1) {
        const el = hunkRefs.current[i];
        if (!el) continue;
        const top = el.getBoundingClientRect().top - containerTop;
        if (top <= 48) current = i;
        else break;
      }
      setActiveHunkIdx((prev) => (prev === current ? prev : current));
    }
    if (container.scrollTop <= 8) {
      setTopVisibleNewLine((prev) => (prev === 1 ? prev : 1));
      return;
    }
    // Find topmost visible new-side line number for Sticky Scroll
    const lineEls = container.querySelectorAll<HTMLElement>("[data-diff-new-line]");
    for (let i = 0; i < lineEls.length; i += 1) {
      const rect = lineEls[i].getBoundingClientRect();
      if (rect.bottom > containerTop + 4) {
        const ln = Number(lineEls[i].dataset.diffNewLine);
        if (ln > 0) {
          setTopVisibleNewLine((prev) => (prev === ln ? prev : ln));
        }
        break;
      }
    }
  };

  const handleRulerJump = useCallback((rowNumber: number) => {
    const stage = diffStageRef.current;
    if (!stage) return;
    const els = stage.querySelectorAll<HTMLElement>("[data-diff-code-line]");
    const target = els[Math.max(0, Math.min(els.length - 1, rowNumber - 1))];
    target?.scrollIntoView({ block: "center" });
  }, []);

  const displayDirMeta = resolveGitDiffDisplayDirMeta(repo, formatted.compactDir);
  const findMatchLines = useMemo(
    () => symbolHl.findMatches.map((m) => m.lineIndex),
    [symbolHl.findMatches],
  );
  const clampedFindIndex =
    symbolHl.findMatches.length > 0
      ? Math.max(0, Math.min(symbolHl.findMatches.length - 1, findIndex))
      : 0;
  const activeFindRulerLine =
    findOpen && symbolHl.findMatches.length > 0
      ? symbolHl.findMatches[clampedFindIndex]?.lineIndex ?? null
      : null;

  const canRevertBlocks = Boolean(
    !readOnlySnapshot &&
      !loadDiff &&
      !activeFile.staged &&
      !isUntracked &&
      !isDeleted &&
      activeFile.status !== "conflicted" &&
      !repo.mergeHead &&
      !diffData?.isBinary &&
      !diffData?.isTruncated &&
      !mutating && !savingDraft && currentFile &&
      bridge?.writeWorkspaceFile,
  );
  const renameValid = renameState ? isValidIdentifierName(renameState.value.trim()) : false;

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

            {!hideRepoBadge && repo.relPath && repo.relPath !== "." && repo.name && (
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
                className="hidden min-w-0 shrink truncate text-ui-xs text-subtle @[440px]:inline"
              >
                {displayDirMeta}
              </span>
            )}

            {truncatedKey === fullFileKey && (
              <span className="shrink-0 text-ui-xs text-muted">{msg("文件超过 2 MB，仅支持预览")}</span>
            )}
            {isDirty && (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-[4px] bg-blue-soft px-1.5 py-px text-ui-xs font-medium text-blue">
                <span className="h-1.5 w-1.5 rounded-full bg-blue" />
                <span>{msg("未保存")}</span>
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
                  onClick={() => {
                    if (stageView !== "staged") {
                      setStageView("staged");
                    }
                  }}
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
            {isDirty && (
              <>
                <button
                  type="button"
                  disabled={savingDraft || !canInlineEdit || externalConflict}
                  onClick={() => void handleSaveDraft(false)}
                  title={IS_MAC ? msg("保存 (⌘S)") : msg("保存 (Ctrl+S)")}
                  className="inline-flex h-6 items-center gap-1 rounded-md bg-blue px-2 text-ui-xs font-medium text-white transition-colors hover:bg-blue/90 disabled:opacity-50"
                >
                  <span>{savingDraft ? msg("保存中…") : msg("保存")}</span>
                </button>
                <button
                  type="button"
                  disabled={savingDraft}
                  onClick={handleDiscardDraft}
                  title={msg("放弃未保存修改")}
                  className="inline-flex h-6 items-center rounded-md px-1.5 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink"
                >
                  {msg("放弃")}
                </button>
                <span aria-hidden="true" className="mx-1 h-3.5 w-px shrink-0 bg-line" />
              </>
            )}

            {fileNavigation && fileNavigation.count > 1 && (
              <>
                <div className="inline-flex items-center gap-0.5">
                  <button
                    type="button"
                    disabled={fileNavigation.index <= 0}
                    onClick={() => fileNavigation.onSelect(fileNavigation.index - 1)}
                    title={msg("上一个文件")}
                    aria-label={msg("上一个文件")}
                    className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60 disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-muted"
                  >
                    <IconChevronLeft size={13} />
                  </button>
                  <span className="px-0.5 font-mono text-code-sm tabular-nums text-muted">
                    {fileNavigation.index + 1}/{fileNavigation.count}
                  </span>
                  <button
                    type="button"
                    disabled={fileNavigation.index >= fileNavigation.count - 1}
                    onClick={() => fileNavigation.onSelect(fileNavigation.index + 1)}
                    title={msg("下一个文件")}
                    aria-label={msg("下一个文件")}
                    className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60 disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-muted"
                  >
                    <IconChevronRight size={13} />
                  </button>
                </div>
                <span aria-hidden="true" className="mx-1 h-3.5 w-px shrink-0 bg-line" />
              </>
            )}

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

            {readToggle && (
              <button
                type="button"
                aria-pressed={readToggle.read}
                onClick={readToggle.onToggle}
                title={readToggle.read ? msg("标为未读") : msg("标为已读")}
                aria-label={readToggle.read ? msg("标为未读") : msg("标为已读")}
                className={`inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-ui-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60 ${
                  readToggle.read
                    ? "bg-ok-soft text-ok hover:bg-ok-soft/80"
                    : "text-muted hover:bg-hover hover:text-ink"
                }`}
              >
                <IconCheck size={12.5} />
                <span className="hidden @[640px]:inline">
                  {readToggle.read ? msg("已读") : msg("标为已读")}
                </span>
              </button>
            )}

            <button
              type="button"
              onClick={() => {
                setFindOpen((prev) => {
                  const next = !prev;
                  if (next) {
                    requestAnimationFrame(() => {
                      findInputRef.current?.focus();
                      findInputRef.current?.select();
                    });
                  }
                  return next;
                });
              }}
              aria-pressed={findOpen}
              title={IS_MAC ? msg("在 Diff 中查找 (⌘F)") : msg("在 Diff 中查找 (Ctrl+F)")}
              aria-label={msg("在 Diff 中查找")}
              className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60 ${
                findOpen ? "bg-active text-ink-strong" : "text-muted"
              }`}
            >
              <IconSearch size={13} />
            </button>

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

            {!readOnlySnapshot && !activeFile.staged && !draftOnly && (
              <button
                type="button"
                disabled={mutating || savingDraft || Boolean(revertingBlockKey)}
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

        {externalConflict && (
          <div role="alert" className="mt-1.5 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-1.5 text-ui-xs text-warn">
            <span>{msg("文件已在外部修改，请选择重新加载或覆盖保存。")}</span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={savingDraft || !canInlineEdit}
                onClick={() => void handleSaveDraft(true)}
                className="inline-flex h-6 items-center rounded-md bg-warn-soft px-2 font-medium text-warn transition-colors hover:bg-warn/20"
              >
                {msg("覆盖保存")}
              </button>
              <button
                type="button"
                disabled={savingDraft}
                onClick={handleDiscardDraft}
                className="inline-flex h-6 items-center rounded-md px-2 text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                {msg("放弃并重新加载")}
              </button>
            </div>
          </div>
        )}

        {!readOnlySnapshot && !activeFile.staged && !draftOnly && confirmDiscard && (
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

      {/* Diff Cmd+F Find Bar */}
      {findOpen && (
        <div
          data-diff-find-bar="true"
          className="flex shrink-0 items-center gap-1.5 border-b border-line bg-canvas px-3 py-1.5"
        >
          <IconSearch size={12.5} className="shrink-0 text-subtle" />
          <input
            ref={findInputRef}
            type="text"
            value={findQuery}
            onChange={(e) => {
              setFindQuery(e.target.value);
              setFindIndex(0);
            }}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === "Enter") {
                e.preventDefault();
                stepDiffFind(e.shiftKey ? -1 : 1);
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setFindOpen(false);
              }
            }}
            placeholder={msg("在 Diff 中查找")}
            aria-label={msg("在 Diff 中查找")}
            className="h-6 min-w-0 flex-1 bg-transparent px-1 text-ui-sm text-ink outline-none placeholder:text-muted"
          />
          <span className="shrink-0 font-mono text-ui-xs tabular-nums text-muted">
            {findQuery === ""
              ? ""
              : symbolHl.findMatches.length === 0
                ? msg("无结果")
                : `${clampedFindIndex + 1}/${symbolHl.findMatches.length}`}
          </span>
          <button
            type="button"
            disabled={symbolHl.findMatches.length === 0}
            onClick={() => stepDiffFind(-1)}
            title={msg("上一个 (Shift+Enter)")}
            aria-label={msg("上一个匹配")}
            className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-35"
          >
            <IconArrowUp size={12} />
          </button>
          <button
            type="button"
            disabled={symbolHl.findMatches.length === 0}
            onClick={() => stepDiffFind(1)}
            title={msg("下一个 (Enter)")}
            aria-label={msg("下一个匹配")}
            className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-35"
          >
            <IconArrowDown size={12} />
          </button>
          <button
            type="button"
            onClick={() => setFindOpen(false)}
            title={msg("关闭查找")}
            aria-label={msg("关闭查找")}
            className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <IconX size={12.5} />
          </button>
        </div>
      )}

      {/* Sticky Scroll Enclosing Scope Header */}
      {stickyScopes.length > 0 && (
        <div
          data-sticky-scroll="true"
          className="code-sticky-scroll z-20 shrink-0 border-b border-line bg-canvas/95 backdrop-blur-xs"
        >
          {stickyScopes.map((scope) => (
            <button
              key={scope.line}
              type="button"
              onClick={() => handleJumpSameFileLine(scope.line)}
              title={msg("跳转到第 {line} 行", { line: scope.line })}
              className="flex h-[20px] w-full items-center gap-2 px-3 text-left font-mono text-code-sm text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <span className="min-w-[2.5rem] shrink-0 text-right tabular-nums text-subtle">
                {scope.line}
              </span>
              <span
                style={{ paddingLeft: `${Math.min(scope.indent, 16) * 4}px` }}
                className="min-w-0 flex-1 truncate text-ink/90"
              >
                {scope.text}
              </span>
            </button>
          ))}
        </div>
      )}

      {/* Unified Continuous Diff Body + Overview Ruler */}
      <DiffCommentProvider
        key={`${cwd}:${repo.relPath}:${activeFile.path}:${activeFile.staged}:${loadDiffKey ?? ""}`}
        cwd={cwd}
        tabId={tabId}
        repoRelPath={repo.relPath}
        filePath={activeFile.path}
        oldPath={diffData?.oldPath ?? activeFile.oldPath}
        snapshot={readOnlySnapshot}
        staged={activeFile.staged}
      >
        <DiffBlameProvider
          cwd={cwd}
          tabId={tabId}
          repoRelPath={repo.relPath}
          filePath={activeFile.path}
          oldPath={diffData?.oldPath ?? activeFile.oldPath}
          diff={diffData}
          source={
            readOnlySnapshot
              ? null
              : resolveDiffContextSource(diffData, {
                  readOnlySnapshot,
                  isUntracked,
                  fileOldPath: activeFile.oldPath,
                  fallbackSource: fallbackContextSource,
                })
          }
          wrap={diffWrap}
          onToggleWrap={() => setReviewDiffWrap(!diffWrap)}
        >
          <div className="relative flex min-h-0 flex-1 overflow-hidden">
            <div
              ref={bodyScrollRef}
              onScroll={handleBodyScroll}
              onMouseMove={codeNav.handleCodeMouseMove}
              onMouseDown={(e) => {
                codeNav.handleCodeMouseDown(e);
                symbolHl.handleMouseDown(e);
              }}
              onMouseUp={symbolHl.handleMouseUp}
              onDoubleClick={symbolHl.handleDoubleClick}
              onClick={codeNav.handleCodeClick}
              onMouseLeave={codeNav.clearReferenceHover}
              className="diff-viewer min-h-0 flex-1 overflow-y-auto bg-code-block"
            >
              {loading && !draftState ? (
                <div className="flex h-36 items-center justify-center gap-2 text-ui-sm text-muted">
                  <span className="spinner !h-3.5 !w-3.5" />
                  <span>{msg("正在加载 Diff…")}</span>
                </div>
              ) : error && !diffData && !draftState ? (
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
              ) : diffData?.isBinary && !draftState ? (
                <div className="flex flex-col items-center justify-center gap-2 py-12 text-center text-ui-sm text-muted">
                  <IconFileDiff size={22} className="text-subtle" />
                  <span>{msg("二进制文件，不支持文本 Diff 预览。")}</span>
                </div>
              ) : hunkRenderData.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 py-12 text-center text-ui-sm text-muted">
                  <IconFileDiff size={22} className="text-subtle" />
                  <span>{msg("当前状态下暂无文本差异（文件可能为空或仅权限变化）。")}</span>
                </div>
              ) : (
                <div
                  ref={diffStageRef}
                  data-diff-split-scope={showSplit ? "true" : undefined}
                  style={
                    showSplit
                      ? ({ "--diff-split-left": formatDiffSplitLeftCss(diffSplitRatio) } as CSSProperties)
                      : undefined
                  }
                  className="relative"
                >
                  <CodeHighlightLayer rects={symbolHl.overlayRects} zIndexClass="z-[1]" />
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
                  {diffData?.isTruncated && (
                    <div className="border-b border-line bg-warn-soft/60 px-3 py-1.5 text-ui-xs text-warn">
                      {msg("Diff 内容超过截断上限，仅展示前段内容。")}
                    </div>
                  )}

                  {hunkRenderData.map(
                    (
                      {
                        hunk,
                        fp,
                        blocks,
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
                      const blockRevert =
                        canRevertBlocks && blocks.length > 0
                          ? {
                              blocks,
                              revertingKey: revertingBlockKey,
                              onRevertBlock: (block: DiffChangeBlock) =>
                                void handleRevertBlock(hunkIdx, block),
                            }
                          : null;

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
                            splitRatio={diffSplitRatio}
                            onSplitRatioChange={showSplit ? setReviewDiffSplitRatio : undefined}
                            onSplitVisualResize={showSplit ? symbolHl.bumpMeasure : undefined}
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
                            {showSplit && splitRows ? (
                              <SplitDiffView
                                rows={splitRows}
                                navHunkIdx={hunkIdx}
                                highlighted={splitHighlight}
                                wordDiffs={splitWordDiffs}
                                wrap={diffWrap}
                                hlClassName={hlClassName}
                                onJumpToLine={onJumpToFile}
                                inlineEdit={inlineEditProps}
                                blockRevert={blockRevert}
                                splitRatio={diffSplitRatio}
                                onSplitRatioChange={setReviewDiffSplitRatio}
                                onSplitVisualResize={symbolHl.bumpMeasure}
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
                                inlineEdit={inlineEditProps}
                                blockRevert={blockRevert}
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

            <OverviewRuler
              totalLines={Math.max(1, symbolHl.totalRenderedLines)}
              symbolReadLines={symbolHl.symbolReadRows}
              symbolWriteLines={symbolHl.symbolWriteRows}
              findMatchLines={findOpen ? findMatchLines : undefined}
              activeFindLine={activeFindRulerLine}
              diffAddLines={diffRulerBands.addRows}
              diffDeleteLines={diffRulerBands.delRows}
              onJumpToLine={handleRulerJump}
            />
          </div>
        </DiffBlameProvider>
      </DiffCommentProvider>

      {/* Inline F2 / Shift+F6 Scoped Rename Popover inside Diff Editor */}
      {renameState &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={renamePopoverRef}
            role="dialog"
            aria-label={msg("重命名符号")}
            style={{ left: renameState.left, top: renameState.top }}
            className="popover-panel fixed z-50 flex w-[264px] flex-col gap-1.5 p-2.5"
          >
            <div className="flex items-center justify-between gap-2 text-ui-xs text-muted">
              <span>
                {msg("重命名（{scope} · {count} 处）", {
                  scope:
                    renameState.analysis.scopeKind === "local"
                      ? msg("当前作用域")
                      : renameState.analysis.scopeKind === "member"
                        ? msg("成员作用域")
                        : msg("当前文件"),
                  count: renameState.analysis.occurrences.length,
                })}
              </span>
              <span className="font-mono text-[10px] text-subtle">Enter / Esc</span>
            </div>
            <input
              ref={renameInputRef}
              type="text"
              value={renameState.value}
              onChange={(e) => setRenameState((prev) => (prev ? { ...prev, value: e.target.value } : null))}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  e.stopPropagation();
                  commitDiffRename();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setRenameState(null);
                }
              }}
              aria-label={msg("新符号名称")}
              spellCheck={false}
              className={`h-7 w-full rounded-md border bg-canvas px-2 font-mono text-code text-ink outline-none ${
                renameValid ? "border-blue/70 focus:border-blue" : "border-danger/70 focus:border-danger"
              }`}
            />
            {!renameValid && (
              <div className="text-[11px] text-danger">{msg("请输入合法的标识符名称")}</div>
            )}
          </div>,
          document.body,
        )}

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
