import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from "react";
import { SelectionThumb } from "./SelectionMotion";
import { useApp } from "../app-store";

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const isModClick = (event: { metaKey?: boolean; ctrlKey?: boolean }): boolean =>
  IS_MAC ? Boolean(event.metaKey) : Boolean(event.ctrlKey);
import { useFileDiff } from "./use-file-diff";
import type {
  GitDiffContextSource,
  GitDiffHunk,
  GitFileDiff,
  RepoFileChange,
  RepoSummary,
  TreeFileDiff,
  WorkspaceGitSnapshot,
} from "../bridge/types";
import {
  computeDiffContextGap,
  extractDiffChangeBlocks,
  type DiffChangeBlock,
  type DiffContextGap,
} from "../git/diff-context";
import { formatDisplayPath } from "../git/path-format";
import { computeHunkWordDiffs } from "../git/word-diff";
import { msg, useUiLanguage } from "../locale";
import {
  attributeFileToTurns,
  attributeHunkToTurns,
  computeDiffFingerprint,
  computeHunkFingerprints,
  getFileReadStatus,
  isHunkRead,
  normalizeReviewPath,
  summarizeReadProgress,
  useReviewStore,
  type TurnAttribution,
  type TurnRecord,
} from "../review/store";
import {
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconFileDiff,
  IconJumpToSource,
  IconRefresh,
  IconSearch,
  IconX,
} from "./Icons";
import { bridge } from "../bridge";
import { normalizeToLf } from "./code-editor-engine";
import { CodeHighlightLayer } from "./CodeHighlightLayer";
import { DiffContextBlock, useDiffContextExpansion, type GapExpansionState } from "./DiffContextBlock";
import { DiffCommentProvider } from "./DiffComments";
import { UnifiedDiffRows, type DiffBlockRevertProps } from "./DiffRows";
import { FilePicker } from "./FilePicker";
import { FileTypeBadge } from "./FileTypeBadge";
import {
  gitStatusFileNameClass,
  gitStatusLabel,
  isTestFilePath,
  LineBar,
  LineCounts,
} from "./ReviewVisuals";
import { SymbolMatchesPicker } from "./SymbolMatchesPicker";
import { highlightContainerClass, highlightDiffHunkLines, resolveHighlightLanguage } from "./syntax-highlight";
import { useCodeNavigation } from "./use-code-navigation";
import { useDiffSymbolHighlights } from "./use-diff-symbol-highlights";
import { revertWorkspaceDiffBlock, reviewReadProgressKey } from "./GitDiffViewer";

const EMPTY_TURNS: TurnRecord[] = [];

export interface FlatReviewEntry {
  key: string;
  repo: RepoSummary;
  file: RepoFileChange;
  stagedFile?: RepoFileChange | null;
  unstagedFile?: RepoFileChange | null;
  fileName: string;
  dirPath: string;
  additions: number;
  deletions: number;
  /** Optional custom diff loader (for AI-only or historical turn diffs). */
  loadDiff?: () => Promise<GitFileDiff | null>;
  /** Cache key for `loadDiff`. */
  loadDiffKey?: string;
  /** Optional fallback source for expanding unchanged lines in cached historical diffs. */
  fallbackContextSource?: GitDiffContextSource | null;
}

function normalizePathForMatch(value: string): string {
  return value
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
}

export function matchReviewFilePath(
  targetPath: string,
  candidates: readonly { key: string; paths: readonly string[] }[],
): string | null {
  const normTarget = normalizePathForMatch(targetPath);
  if (!normTarget) return null;

  // 1. Exact path match. When multiple repos share the same repo-relative path,
  //    prefer a unique primary (workspace-qualified) match; otherwise treat as ambiguous.
  const exactMatches: { key: string; priority: number }[] = [];
  for (const candidate of candidates) {
    let bestPriority = Infinity;
    candidate.paths.forEach((p, idx) => {
      if (normalizePathForMatch(p) === normTarget && idx < bestPriority) {
        bestPriority = idx;
      }
    });
    if (bestPriority !== Infinity) {
      exactMatches.push({ key: candidate.key, priority: bestPriority });
    }
  }
  if (exactMatches.length === 1) return exactMatches[0].key;
  if (exactMatches.length > 1) {
    const minPriority = Math.min(...exactMatches.map((m) => m.priority));
    const best = exactMatches.filter((m) => m.priority === minPriority);
    if (best.length === 1) return best[0].key;
    return null;
  }

  // 2. Suffix match ranked by longest matched path segment so
  //    `/ws/repo-b/src/index.ts` matches `repo-b/src/index.ts` over `repo-a`'s `src/index.ts`.
  const suffixMatches: { key: string; specificity: number }[] = [];
  for (const candidate of candidates) {
    let bestSpecificity = 0;
    for (const p of candidate.paths) {
      const normP = normalizePathForMatch(p);
      if (!normP) continue;
      if (normTarget.endsWith(`/${normP}`) || normP.endsWith(`/${normTarget}`)) {
        const specificity = Math.min(normTarget.length, normP.length);
        if (specificity > bestSpecificity) bestSpecificity = specificity;
      }
    }
    if (bestSpecificity > 0) {
      suffixMatches.push({ key: candidate.key, specificity: bestSpecificity });
    }
  }
  if (suffixMatches.length > 0) {
    const maxSpecificity = Math.max(...suffixMatches.map((m) => m.specificity));
    const best = suffixMatches.filter((m) => m.specificity === maxSpecificity);
    if (best.length === 1) return best[0].key;
    return null;
  }

  const targetBase = normTarget.slice(normTarget.lastIndexOf("/") + 1);
  if (targetBase) {
    const baseMatches = candidates.filter((candidate) =>
      candidate.paths.some((p) => {
        const normP = normalizePathForMatch(p);
        return normP === targetBase || normP.endsWith(`/${targetBase}`);
      }),
    );
    if (baseMatches.length === 1) return baseMatches[0].key;
  }

  return null;
}

function mergeRepoEntries(repo: RepoSummary): FlatReviewEntry[] {
  const byPath = new Map<
    string,
    {
      file: RepoFileChange;
      stagedFile: RepoFileChange | null;
      unstagedFile: RepoFileChange | null;
      additions: number;
      deletions: number;
    }
  >();

  for (const stagedFile of repo.staged) {
    byPath.set(stagedFile.path, {
      file: stagedFile,
      stagedFile,
      unstagedFile: null,
      additions: stagedFile.additions ?? 0,
      deletions: stagedFile.deletions ?? 0,
    });
  }

  for (const unstagedFile of repo.unstaged) {
    const existing = byPath.get(unstagedFile.path);
    if (existing) {
      byPath.set(unstagedFile.path, {
        file:
          existing.file.status === "added" && unstagedFile.status === "modified"
            ? { ...unstagedFile, status: "added" }
            : unstagedFile,
        stagedFile: existing.stagedFile,
        unstagedFile,
        additions: existing.additions + (unstagedFile.additions ?? 0),
        deletions: existing.deletions + (unstagedFile.deletions ?? 0),
      });
    } else {
      byPath.set(unstagedFile.path, {
        file: unstagedFile,
        stagedFile: null,
        unstagedFile,
        additions: unstagedFile.additions ?? 0,
        deletions: unstagedFile.deletions ?? 0,
      });
    }
  }

  const entries: FlatReviewEntry[] = [];
  for (const { file, stagedFile, unstagedFile, additions, deletions } of byPath.values()) {
    const displayFull =
      file.workspaceRelPath ||
      (repo.relPath && repo.relPath !== "." ? `${repo.relPath}/${file.path}` : file.path);
    const formatted = formatDisplayPath(displayFull);
    entries.push({
      key: `${repo.relPath}::${file.path}`,
      repo,
      file,
      stagedFile,
      unstagedFile,
      fileName: formatted.fileName,
      dirPath: formatted.compactDir,
      additions,
      deletions,
    });
  }
  return entries;
}

export function flattenSnapshotFiles(snapshot: WorkspaceGitSnapshot | null): FlatReviewEntry[] {
  if (!snapshot) return [];
  const result: FlatReviewEntry[] = [];
  for (const repo of snapshot.repos) {
    result.push(...mergeRepoEntries(repo));
  }
  return result;
}

const FlatDiffHunkBlock = memo(function FlatDiffHunkBlock({
  hunk,
  prevHunk,
  hunkIdx,
  filePath,
  onJumpToLine,
  attributions,
  onJumpToTurn,
  hunkRead,
  canExpand,
  gapState,
  onExpand,
  onCollapse,
  blockRevert,
}: {
  hunk: GitDiffHunk;
  prevHunk: GitDiffHunk | null;
  hunkIdx: number;
  filePath: string;
  onJumpToLine?: (line: number) => void;
  attributions: TurnAttribution[];
  onJumpToTurn?: (attrib: TurnAttribution) => void;
  hunkRead: boolean;
  canExpand: boolean;
  gapState: GapExpansionState;
  onExpand: (gap: DiffContextGap) => void;
  onCollapse: (gapKey: string) => void;
  blockRevert?: DiffBlockRevertProps | null;
}) {
  useUiLanguage();
  const diffWordHighlight = useApp((s) => s.settings.diffWordHighlight);
  const hlClassName = useMemo(
    () => highlightContainerClass({ filePath }),
    [filePath],
  );
  const highlighted = useMemo(
    () => highlightDiffHunkLines(hunk.lines, filePath),
    [hunk.lines, filePath],
  );
  const wordDiffs = useMemo(
    () => (diffWordHighlight ? computeHunkWordDiffs(hunk.lines) : null),
    [diffWordHighlight, hunk.lines],
  );

  const sectionLabel = hunk.sectionHeading.trim();

  return (
    <div>
      <DiffContextBlock
        hunk={hunk}
        prevHunk={prevHunk}
        hunkIdx={hunkIdx}
        filePath={filePath}
        sectionLabel={sectionLabel}
        attributions={attributions}
        onJumpToTurn={onJumpToTurn}
        mode="unified"
        gutterMode="single"
        wrap={false}
        onJumpToLine={onJumpToLine}
        canExpand={canExpand}
        gapState={gapState}
        onExpand={onExpand}
        onCollapse={onCollapse}
      />

      <div className={hunkRead ? "opacity-60 transition-opacity hover:opacity-95" : ""}>
        <UnifiedDiffRows
          lines={hunk.lines}
          navHunkIdx={hunkIdx}
          highlighted={highlighted}
          wordDiffs={wordDiffs}
          wrap={false}
          gutterMode="single"
          hlClassName={hlClassName}
          onJumpToLine={onJumpToLine}
          blockRevert={blockRevert}
        />
      </div>
    </div>
  );
});

const FlatFileDiffBody = memo(function FlatFileDiffBody({
  cwd,
  tabId,
  entry,
  scrollRootRef,
  onJumpToLine,
  onAfterMutate,
  sessionKey,
  readOnlySnapshot = false,
  onJumpToTurn,
}: {
  cwd: string;
  entry: FlatReviewEntry;
  tabId?: string;
  scrollRootRef: RefObject<HTMLDivElement | null>;
  onJumpToLine: (line?: number) => void;
  onAfterMutate?: () => void;
  sessionKey?: string;
  readOnlySnapshot?: boolean;
  onJumpToTurn?: (attrib: TurnAttribution) => void;
}) {
  useUiLanguage();
  const { showToast } = useApp.getState();
  const [revertingBlockKey, setRevertingBlockKey] = useState<string | null>(null);
  const hasBothStages = !readOnlySnapshot && Boolean(entry.stagedFile && entry.unstagedFile);
  const [stageView, setStageView] = useState<"unstaged" | "staged">(
    entry.file.staged ? "staged" : "unstaged",
  );
  useEffect(() => {
    setStageView(entry.file.staged ? "staged" : "unstaged");
  }, [cwd, entry.repo.relPath, entry.file.path, entry.loadDiffKey]);
  const activeFile = hasBothStages
    ? stageView === "staged"
      ? entry.stagedFile!
      : entry.unstagedFile!
    : entry.file;
  const { diffData: diff, loading, error, retry } = useFileDiff(
    cwd, entry.repo, activeFile, entry.loadDiff, entry.loadDiffKey,
  );
  const endRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const wasAtEndRef = useRef(false);

  const normWsPath = useMemo(
    () => normalizeReviewPath(activeFile.workspaceRelPath || activeFile.path),
    [activeFile.workspaceRelPath, activeFile.path],
  );
  const wsSourcePath = useMemo(
    () =>
      activeFile.workspaceRelPath ||
      (entry.repo.relPath && entry.repo.relPath !== "." ? `${entry.repo.relPath}/${activeFile.path}` : activeFile.path),
    [activeFile.workspaceRelPath, entry.repo.relPath, activeFile.path],
  );
  const language = useMemo(
    () => resolveHighlightLanguage(null, activeFile.path),
    [activeFile.path],
  );
  const [fullFileLines, setFullFileLines] = useState<string[] | null>(null);
  const fullFileLoadedKeyRef = useRef<string | null>(null);
  const fullFileKey = `${cwd}::${wsSourcePath}::${activeFile.worktreeHash ?? ""}::${activeFile.additions ?? ""}::${activeFile.deletions ?? ""}`;

  useEffect(() => {
    setFullFileLines(null);
    fullFileLoadedKeyRef.current = null;
  }, [fullFileKey]);

  const ensureFullFileLoaded = useCallback(() => {
    if (!cwd || !wsSourcePath || activeFile.status === "deleted" || readOnlySnapshot || diff?.isBinary || !bridge?.readWorkspaceFile) return;
    if (fullFileLoadedKeyRef.current === fullFileKey) return;
    fullFileLoadedKeyRef.current = fullFileKey;
    const targetKey = fullFileKey;
    void bridge
      .readWorkspaceFile(cwd, wsSourcePath)
      .then((res) => {
        if (fullFileLoadedKeyRef.current !== targetKey || res.truncated || res.content == null || res.isBinary || !res.stamp) return;
        const lf = normalizeToLf(res.content);
        const trimmed = lf.endsWith("\n") ? lf.slice(0, -1) : lf;
        setFullFileLines(trimmed.split("\n"));
      })
      .catch(() => {});
  }, [cwd, wsSourcePath, activeFile.status, readOnlySnapshot, diff?.isBinary, fullFileKey]);

  useEffect(() => {
    ensureFullFileLoaded();
  }, [ensureFullFileLoaded]);
  const readProgressKey = useMemo(
    () => reviewReadProgressKey(normWsPath, hasBothStages, Boolean(activeFile.staged)),
    [normWsPath, hasBothStages, activeFile.staged],
  );
  useEffect(() => {
    wasAtEndRef.current = false;
  }, [readProgressKey]);

  const sessionTurns =
    useReviewStore((s) => (sessionKey ? s.turnsBySession[sessionKey] : undefined)) ?? EMPTY_TURNS;
  const readEntry = useReviewStore((s) =>
    sessionKey ? s.readProgressBySession[sessionKey]?.[readProgressKey] : undefined,
  );
  const hunkFingerprints = useMemo(
    () => (diff ? computeHunkFingerprints(diff.hunks) : []),
    [diff],
  );
  const diffFingerprint = useMemo(
    () => (diff ? computeDiffFingerprint(diff) : null),
    [diff],
  );
  const contextSessionKey = `${cwd}::${entry.key}::${activeFile.staged}::${activeFile.worktreeHash ?? ""}::${entry.loadDiffKey ?? ""}::${(diff as TreeFileDiff | null)?.baseTree ?? ""}::${diff?.oldBlobOid ?? ""}`;
  const diffContext = useDiffContextExpansion({
    cwd,
    repoRelPath: entry.repo.relPath,
    filePath: activeFile.path,
    diffData: diff,
    sessionKey: contextSessionKey,
    readOnlySnapshot,
    isUntracked: activeFile.status === "untracked",
    fileOldPath: activeFile.oldPath,
    fallbackSource: entry.fallbackContextSource,
  });

  const resolveLineMeta = useCallback(
    (lineEl: HTMLElement) => {
      const gapKey = lineEl.dataset.diffContextGap;
      const rowIdx = Number(lineEl.dataset.diffLine);
      if (gapKey && diff) {
        const ctxLine = diffContext.resolveExpandedLine(gapKey, rowIdx, diff.hunks);
        if (!ctxLine) return null;
        return {
          text: ctxLine.text,
          lineNumber: ctxLine.newLine ?? ctxLine.oldLine,
          side: "unified" as const,
          isDel: false,
        };
      }
      const hunkIdx = Number(lineEl.dataset.diffHunk);
      const line = diff?.hunks[hunkIdx]?.lines[rowIdx];
      if (!line) return null;
      return {
        text: line.text,
        lineNumber: line.newLine ?? line.oldLine,
        side: "unified" as const,
        isDel: line.type === "del",
      };
    },
    [diff, diffContext],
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
      const hunk = diff?.hunks[hunkIdx];
      const hunkLines = hunk
        ? hunk.lines.filter((l) => (!meta.isDel ? l.type !== "del" : l.type !== "add")).map((l) => l.text)
        : [meta.text];
      return {
        line: meta.text,
        lines: fullFileLines ?? hunkLines,
        lineIndex: fullFileLines ? undefined : hunkLines.indexOf(meta.text),
        lineNumber,
      };
    },
    [diff?.hunks, fullFileLines, resolveLineMeta],
  );

  const codeNav = useCodeNavigation({
    cwd,
    tabId,
    sourcePath: wsSourcePath,
    containerRef: bodyRef,
    lineSelector: "[data-diff-code-line]",
    resolveLineContext: resolveDiffLineContext,
    onJumpSameFileLine: (line) => onJumpToLine(line),
    onModifierHoverStart: ensureFullFileLoaded,
  });

  const symbolHl = useDiffSymbolHighlights({
    stageRef,
    language,
    fullFileLines,
    contentKey: `${contextSessionKey}::${diff?.hunks.length ?? 0}::${diffContext.expandedVersion}`,
    resolveLineMeta,
  });
  const fileReadStatus = useMemo(
    () =>
      getFileReadStatus(readEntry, {
        worktreeHash: activeFile.worktreeHash,
        diffFingerprint,
        hunkFingerprints,
      }),
    [readEntry, activeFile.worktreeHash, diffFingerprint, hunkFingerprints],
  );
  const endMarker = <div ref={endRef} aria-hidden="true" className="h-px" />;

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

  useEffect(() => {
    const root = scrollRootRef.current;
    const end = endRef.current;
    if (
      !root ||
      !end ||
      !sessionKey ||
      readOnlySnapshot ||
      loading ||
      error ||
      typeof IntersectionObserver === "undefined"
    )
      return;
    let observing = true;
    const observer = new IntersectionObserver(
      ([intersection]) => {
        if (!observing || !intersection) return;
        const wasAtEnd = wasAtEndRef.current;
        wasAtEndRef.current = intersection.isIntersecting;
        if (wasAtEnd || !intersection.isIntersecting) return;
        const store = useReviewStore.getState();
        const signature = {
          worktreeHash: activeFile.worktreeHash,
          diffFingerprint,
          hunkFingerprints,
        };
        if (
          getFileReadStatus(store.readProgressBySession[sessionKey]?.[readProgressKey], signature) ===
          "read"
        )
          return;
        store.markFileRead({
          sessionKey,
          workspaceRelPath: readProgressKey,
          read: true,
          ...signature,
        });
      },
      { root },
    );
    observer.observe(end);
    return () => {
      observing = false;
      observer.disconnect();
    };
  }, [
    scrollRootRef,
    sessionKey,
    readOnlySnapshot,
    loading,
    error,
    activeFile.worktreeHash,
    diffFingerprint,
    hunkFingerprints,
    readProgressKey,
  ]);

  if (loading) {
    return (
      <div className="border-t border-line bg-code-block" aria-busy="true">
        {stageSwitcher}
        <div className="space-y-2 px-3 py-3">
          <div className="h-3 w-3/4 animate-pulse rounded bg-hover" />
          <div className="h-3 w-5/6 animate-pulse rounded bg-hover" />
          <div className="h-3 w-2/3 animate-pulse rounded bg-hover" />
        </div>
      </div>
    );
  }

  if (error && !diff) {
    return (
      <div className="border-t border-line bg-code-block">
        {stageSwitcher}
        <div role="alert" className="flex items-start justify-between gap-2 bg-danger-soft/50 px-4 py-2.5 font-mono text-code-sm text-danger">
          <span className="min-w-0 break-words">{error}</span>
          <button
            type="button"
            onClick={retry}
            className="shrink-0 rounded px-1.5 py-0.5 font-sans text-ui-xs font-medium hover:bg-danger/15"
          >
            {msg("重试")}
          </button>
        </div>
      </div>
    );
  }

  if (!diff || diff.isBinary) {
    return (
      <div className="border-t border-line bg-code-block">
        {stageSwitcher}
        <div className="px-4 py-3 text-ui-sm text-subtle">
          {diff?.isBinary ? msg("二进制文件，无法显示行级 Diff") : msg("无行级差异")}
          {endMarker}
        </div>
      </div>
    );
  }

  if (diff.hunks.length === 0) {
    return (
      <div className="border-t border-line bg-code-block">
        {stageSwitcher}
        <div className="px-4 py-3 text-ui-sm text-subtle">
          {msg("（无文本差异内容）")}
          {endMarker}
        </div>
      </div>
    );
  }

  const canRevertBlocks = Boolean(
    !readOnlySnapshot &&
      !entry.loadDiff &&
      !activeFile.staged &&
      activeFile.status !== "untracked" &&
      activeFile.status !== "deleted" &&
      activeFile.status !== "conflicted" &&
      !entry.repo.mergeHead &&
      !diff?.isBinary &&
      !diff?.isTruncated &&
      fullFileLines !== null &&
      onAfterMutate &&
      bridge?.writeWorkspaceFile,
  );

  const handleFlatRevertBlock = useCallback(
    async (hunkIdx: number, block: DiffChangeBlock) => {
      if (!canRevertBlocks || revertingBlockKey !== null || block.marker.truncated) return;
      const hunk = diff?.hunks[hunkIdx];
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
        const errorText = err instanceof Error ? err.message : String(err);
        showToast(msg("还原失败：{error}", { error: errorText }), "error");
      } finally {
        setRevertingBlockKey(null);
      }
    },
    [canRevertBlocks, cwd, diff?.hunks, onAfterMutate, revertingBlockKey, showToast, wsSourcePath],
  );

  const hunkBlocksList = useMemo(() => {
    if (!diff || diff.hunks.length === 0) return [];
    const lastIdx = diff.hunks.length - 1;
    return diff.hunks.map((hunk, idx) =>
      extractDiffChangeBlocks(hunk, idx, Boolean(diff.isTruncated && idx === lastIdx)),
    );
  }, [diff]);

  return (
    <DiffCommentProvider key={`${cwd}:${entry.repo.relPath}:${activeFile.path}:${activeFile.staged}:${entry.loadDiffKey ?? ""}`}
      cwd={cwd} tabId={tabId} repoRelPath={entry.repo.relPath} filePath={activeFile.path} oldPath={diff.oldPath ?? activeFile.oldPath}
      snapshot={readOnlySnapshot} staged={activeFile.staged}>
    <div
      ref={bodyRef}
      style={{ "--diff-sticky-top": "38px" } as CSSProperties}
      onMouseMove={codeNav.handleCodeMouseMove}
      onMouseDown={(e) => {
        codeNav.handleCodeMouseDown(e);
        symbolHl.handleMouseDown(e);
      }}
      onMouseUp={symbolHl.handleMouseUp}
      onDoubleClick={symbolHl.handleDoubleClick}
      onClick={codeNav.handleCodeClick}
      onMouseLeave={codeNav.clearReferenceHover}
      className="diff-viewer border-t border-line bg-code-block"
    >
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
      <div ref={stageRef} className="relative">
        <CodeHighlightLayer rects={symbolHl.overlayRects} zIndexClass="z-[1]" />
        {diff.hunks.map((hunk, idx) => {
        const fp = hunkFingerprints[idx] ?? `flat-hunk-${idx}`;
        const prevHunk = idx > 0 ? diff.hunks[idx - 1] : null;
        const gap = computeDiffContextGap(hunk, prevHunk, idx);
        const blocks = hunkBlocksList[idx] ?? [];
        const hunkRead =
          fileReadStatus !== "read" &&
          isHunkRead(readEntry, fp, {
            worktreeHash: activeFile.worktreeHash,
            diffFingerprint,
          });
        const attributions =
          !readOnlySnapshot && sessionTurns.length > 0
            ? attributeHunkToTurns(normWsPath, hunk, sessionTurns)
            : [];

        return (
          <FlatDiffHunkBlock
            key={`${hunk.oldStart}:${hunk.newStart}:${idx}`}
            hunk={hunk}
            prevHunk={prevHunk}
            hunkIdx={idx}
            filePath={activeFile.path}
            onJumpToLine={onJumpToLine}
            attributions={attributions}
            onJumpToTurn={onJumpToTurn}
            hunkRead={hunkRead}
            canExpand={diffContext.canExpand}
            gapState={diffContext.getGapState(gap?.key ?? "")}
            onExpand={diffContext.expandGap}
            onCollapse={diffContext.collapseGap}
            blockRevert={
              canRevertBlocks && blocks.length > 0
                ? {
                    blocks,
                    revertingKey: revertingBlockKey,
                    onRevertBlock: (block) => void handleFlatRevertBlock(idx, block),
                  }
                : null
            }
          />
        );
      })}
      </div>
      {diff.isTruncated && (
        <div className="border-t border-line bg-warn-soft/50 px-4 py-1.5 text-ui-xs text-warn">
          {msg("内容较长，已截断部分 Diff")}
        </div>
      )}
      {endMarker}
      {codeNav.filePicker && tabId && (
        <FilePicker
          cwd={cwd}
          tabId={tabId}
          choices={codeNav.filePicker.entries}
          onClose={() => codeNav.setFilePicker(null)}
          onChoose={(choice) => codeNav.chooseFileEntry(choice, codeNav.filePicker!.ref)}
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
    </DiffCommentProvider>
  );
});

export function FlatReviewFilesView({
  cwd,
  snapshot,
  refreshing,
  snapshotError,
  onRefresh,
  onJumpToFile,
  revealKey,
  revealSeq,
  onSwitchToSession,
  sessionFileCount,
  entriesOverride,
  emptyMessage,
  emptyAction,
  sessionKey,
  tabId,
  readOnlySnapshot = false,
  onJumpToTurn,
}: {
  cwd: string;
  snapshot: WorkspaceGitSnapshot | null;
  refreshing: boolean;
  snapshotError: string | null;
  onRefresh: () => void;
  onJumpToFile: (workspaceRelPath: string, line?: number, newTab?: boolean) => void;
  revealKey: string | null;
  revealSeq: number;
  onSwitchToSession: () => void;
  sessionFileCount: number;
  entriesOverride?: FlatReviewEntry[] | null;
  emptyMessage?: string;
  emptyAction?: { label: string; onClick: () => void } | null;
  sessionKey?: string;
  tabId?: string;
  readOnlySnapshot?: boolean;
  onJumpToTurn?: (attrib: TurnAttribution) => void;
}) {
  useUiLanguage();
  const { jumpToChatTurn } = useApp.getState();
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [highlightedKey, setHighlightedKey] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handledReveal = useRef(0);
  const prevCwdRef = useRef(cwd);

  useEffect(() => {
    if (prevCwdRef.current === cwd) return;
    prevCwdRef.current = cwd;
    setExpanded({});
    setQuery("");
    setSearchOpen(false);
    setHighlightedKey(null);
  }, [cwd]);

  const sessionTurns =
    useReviewStore((s) => (sessionKey ? s.turnsBySession[sessionKey] : undefined)) ?? EMPTY_TURNS;
  const readEntriesMap = useReviewStore((s) =>
    sessionKey ? s.readProgressBySession[sessionKey] : undefined,
  );

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleCopyPath = useCallback(async (key: string, path: string) => {
    try {
      await navigator.clipboard.writeText(path);
      setCopiedKey(key);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedKey(null), 1400);
    } catch {
      // ignore clipboard denial
    }
  }, []);

  const handleTurnJump = useCallback(
    (attrib: TurnAttribution) => {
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
    },
    [onJumpToTurn, jumpToChatTurn, tabId],
  );

  const rowRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const scrollRootRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const entries = useMemo(
    () =>
      entriesOverride !== undefined && entriesOverride !== null
        ? entriesOverride
        : flattenSnapshotFiles(snapshot),
    [entriesOverride, snapshot],
  );

  useEffect(() => {
    if (searchOpen) {
      requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  }, [searchOpen]);

  useEffect(() => {
    if (!revealKey || revealSeq <= handledReveal.current) return;
    handledReveal.current = revealSeq;
    setQuery("");
    setExpanded((prev) => ({ ...prev, [revealKey]: true }));
    setHighlightedKey(revealKey);
    requestAnimationFrame(() => {
      const el = rowRefs.current[revealKey];
      el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
    const timer = setTimeout(() => {
      setHighlightedKey((curr) => (curr === revealKey ? null : curr));
    }, 1800);
    return () => {
      clearTimeout(timer);
      setHighlightedKey(null);
    };
  }, [revealKey, revealSeq]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter(
      (entry) =>
        entry.fileName.toLowerCase().includes(q) ||
        entry.dirPath.toLowerCase().includes(q) ||
        entry.file.workspaceRelPath.toLowerCase().includes(q),
    );
  }, [entries, query]);

  const totals = useMemo(
    () =>
      filtered.reduce(
        (acc, entry) => ({
          additions: acc.additions + entry.additions,
          deletions: acc.deletions + entry.deletions,
        }),
        { additions: 0, deletions: 0 },
      ),
    [filtered],
  );

  const readSummary = useMemo(
    () =>
      !readOnlySnapshot && sessionKey
        ? summarizeReadProgress(
            filtered.map((entry) => ({
              workspaceRelPath: entry.file.workspaceRelPath || entry.file.path,
              worktreeHash: entry.file.worktreeHash,
            })),
            readEntriesMap,
          )
        : null,
    [readOnlySnapshot, sessionKey, filtered, readEntriesMap],
  );

  const provenanceByKey = useMemo(() => {
    const map = new Map<string, TurnAttribution>();
    if (readOnlySnapshot || sessionTurns.length === 0) return map;
    for (const entry of filtered) {
      const prov = attributeFileToTurns(entry.file.workspaceRelPath || entry.file.path, sessionTurns);
      if (prov.latestTurn) {
        map.set(entry.key, prov.latestTurn);
      }
    }
    return map;
  }, [readOnlySnapshot, sessionTurns, filtered]);

  const allExpanded =
    filtered.length > 0 && filtered.every((entry) => expanded[entry.key] === true);

  const toggleAll = useCallback(() => {
    const next = !allExpanded;
    setExpanded((prev) => {
      const map = { ...prev };
      for (const entry of filtered) {
        map[entry.key] = next;
      }
      return map;
    });
  }, [allExpanded, filtered]);

  const toggleRow = useCallback((key: string) => {
    setExpanded((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-canvas">
      {/* Compact Header Bar */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line px-3">
        <div className="flex min-w-0 items-center gap-2 text-ui-sm">
          <span className="font-medium text-ink-strong tabular-nums">
            {msg("{count} 个文件", { count: filtered.length })}
          </span>
          <LineCounts additions={totals.additions} deletions={totals.deletions} />
          {readSummary && readSummary.totalCount > 0 && (
            <span
              className="inline-flex items-center gap-1 font-mono text-code-sm text-muted"
              title={
                readSummary.updatedCount > 0
                  ? msg("{count} 个已读文件有新改动", { count: readSummary.updatedCount })
                  : msg("文件已读进度")
              }
            >
              <span>
                {msg("已读 {read}/{total}", {
                  read: readSummary.readCount,
                  total: readSummary.totalCount,
                })}
              </span>
              {readSummary.updatedCount > 0 && (
                <span className="h-1.5 w-1.5 rounded-full bg-warn" />
              )}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={() => {
              setSearchOpen((prev) => {
                if (prev) setQuery("");
                return !prev;
              });
            }}
            title={msg("搜索变更文件")}
            aria-label={msg("搜索变更文件")}
            aria-pressed={searchOpen}
            className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-hover hover:text-ink ${
              searchOpen || query ? "text-blue" : "text-muted"
            }`}
          >
            <IconSearch size={13} />
          </button>
          {filtered.length > 0 && (
            <button
              type="button"
              onClick={toggleAll}
              title={allExpanded ? msg("全部折叠") : msg("全部展开")}
              aria-label={allExpanded ? msg("全部折叠") : msg("全部展开")}
              className="flex h-6 items-center justify-center rounded-md px-2 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              {allExpanded ? msg("折叠全部") : msg("展开全部")}
            </button>
          )}
          <button
            type="button"
            disabled={refreshing || !cwd}
            onClick={onRefresh}
            title={msg("刷新变更列表")}
            aria-label={msg("刷新变更列表")}
            className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <IconRefresh size={13} className={refreshing ? "animate-spin" : ""} />
          </button>
        </div>
      </div>

      {searchOpen && (
        <div className="shrink-0 border-b border-line px-3 py-1.5">
          <div className="relative">
            <IconSearch
              size={12}
              className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-subtle"
            />
            <input
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              ref={searchInputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  if (query) setQuery("");
                  else setSearchOpen(false);
                }
              }}
              placeholder={msg("过滤文件名或路径…")}
              className="h-7 w-full rounded-md border border-line-default bg-surface pl-6.5 pr-6 text-ui-sm text-ink placeholder:text-subtle focus:border-line-strong focus:outline-none"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                aria-label={msg("清空过滤")}
                className="absolute right-1.5 top-1/2 flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded text-subtle hover:text-ink"
              >
                <IconX size={11} />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Flat File Accordion Body */}
      <div ref={scrollRootRef} className="min-h-0 flex-1 overflow-y-auto px-2 py-1.5">
        {snapshotError && entries.length > 0 && (
          <div role="alert" className="mb-1.5 flex items-center justify-between gap-2 rounded-lg bg-danger-soft px-3 py-2 text-ui-xs text-danger">
            <span className="min-w-0 break-words">{msg("刷新仓库状态失败：{error}", { error: snapshotError })}</span>
            <button
              type="button"
              onClick={onRefresh}
              className="shrink-0 rounded px-2 py-0.5 font-medium transition-colors hover:bg-danger/15"
            >
              {msg("重试")}
            </button>
          </div>
        )}
        {snapshotError && entries.length === 0 ? (
          <div role="alert" className="flex items-start justify-between gap-2 rounded-lg bg-danger-soft p-3 text-ui-sm text-danger">
            <span className="min-w-0 break-words">{snapshotError}</span>
            <button
              type="button"
              onClick={onRefresh}
              className="shrink-0 rounded-md px-2 py-0.5 text-ui-xs font-medium text-danger transition-colors hover:bg-danger/15"
            >
              {msg("重试")}
            </button>
          </div>
        ) : !snapshot && refreshing ? (
          <div className="flex items-center justify-center gap-2 py-12 text-ui-sm text-muted">
            <span className="spinner" />
            <span>{msg("正在扫描变更文件…")}</span>
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 px-6 py-14 text-center">
            <IconFileDiff size={22} className="text-subtle" />
            <p className="text-ui text-muted">
              {query
                ? msg("没有匹配的变更文件")
                : emptyMessage || msg("当前工作区暂无未提交的改动")}
            </p>
            {!query && emptyAction ? (
              <button
                type="button"
                onClick={emptyAction.onClick}
                className="mt-1 rounded-md px-2.5 py-1 text-ui-sm font-medium text-blue transition-colors hover:bg-blue-soft"
              >
                {emptyAction.label}
              </button>
            ) : !query && !emptyMessage && sessionFileCount > 0 ? (
              <button
                type="button"
                onClick={onSwitchToSession}
                className="mt-1 rounded-md px-2.5 py-1 text-ui-sm font-medium text-blue transition-colors hover:bg-blue-soft"
              >
                {msg("查看本会话 ({count})", { count: sessionFileCount })}
              </button>
            ) : null}
          </div>
        ) : (
          <div className="flex flex-col">
            {filtered.map((entry) => {
              const isOpen = expanded[entry.key] === true;
              const isHighlighted = highlightedKey === entry.key;
              const wsPath = entry.file.workspaceRelPath || entry.file.path;
              const normPath = normalizeReviewPath(wsPath);
              const readStatus =
                !readOnlySnapshot && sessionKey
                  ? getFileReadStatus(readEntriesMap?.[normPath], {
                      worktreeHash: entry.file.worktreeHash,
                    })
                  : "unread";
              const isRead = readStatus === "read";
              const isUpdated = readStatus === "stale_updated";
              const isTestFile = isTestFilePath(wsPath);
              const latestTurn = provenanceByKey.get(entry.key);

              return (
                <div
                  key={entry.key}
                  ref={(el) => {
                    rowRefs.current[entry.key] = el;
                  }}
                  className={`shrink-0 ${
                    isOpen
                      ? "helm-card my-1.5 overflow-clip"
                      : "rounded-lg transition-colors"
                  } ${isHighlighted ? "ring-1 ring-inset ring-blue/40 bg-blue-soft/20" : ""}`}
                >
                  <div
                    data-test-file={isTestFile ? "true" : undefined}
                    className={`group/frow flex items-center gap-1 pr-2 transition-colors ${
                      isOpen
                        ? isTestFile
                          ? "sticky top-0 z-10 review-row-test backdrop-blur-xs"
                          : "sticky top-0 z-10 bg-canvas/95 backdrop-blur-xs"
                        : isTestFile
                          ? "rounded-lg review-row-test"
                          : "rounded-lg hover:bg-hover"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => toggleRow(entry.key)}
                      aria-expanded={isOpen}
                      title={`${wsPath} · ${gitStatusLabel(entry.file.status)}`}
                      className={`flex min-w-0 flex-1 items-center gap-2 px-2.5 py-1.5 text-left ${
                        isRead && !isOpen ? "opacity-60 hover:opacity-95" : ""
                      }`}
                    >
                      <span className="shrink-0 text-muted">
                        {isOpen ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
                      </span>
                      <FileTypeBadge fileName={entry.file.path} />
                      <span
                        className={`shrink-0 text-ui font-medium ${gitStatusFileNameClass(entry.file.status)}`}
                      >
                        {entry.fileName}
                      </span>
                      {!readOnlySnapshot && entry.stagedFile && entry.unstagedFile ? (
                        <span
                          title={msg("同时包含已暂存与未暂存改动，展开后可分别对比")}
                          className="shrink-0 rounded-[4px] bg-blue-soft px-1.5 py-px text-ui-xs font-medium text-blue"
                        >
                          {msg("部分暂存")}
                        </span>
                      ) : !readOnlySnapshot && entry.file.staged ? (
                        <span className="shrink-0 rounded-[4px] bg-ok-soft px-1.5 py-px text-ui-xs font-medium text-ok">
                          {msg("已暂存")}
                        </span>
                      ) : null}
                      {isUpdated && (
                        <span className="shrink-0 rounded-[4px] bg-warn-soft px-1.5 py-px text-ui-xs font-medium text-warn">
                          {msg("已更新")}
                        </span>
                      )}
                      {entry.dirPath ? (
                        <span className="min-w-0 flex-1 truncate text-ui-sm text-muted">
                          {entry.dirPath}
                        </span>
                      ) : (
                        <span className="min-w-0 flex-1" />
                      )}
                    </button>

                    {latestTurn && (
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          handleTurnJump(latestTurn);
                        }}
                        title={
                          latestTurn.promptPreview
                            ? msg("第 {turn} 轮：{preview}（点击跳回对话）", {
                                turn: latestTurn.turnIndex + 1,
                                preview: latestTurn.promptPreview,
                              })
                            : msg("跳回第 {turn} 轮", { turn: latestTurn.turnIndex + 1 })
                        }
                        className="inline-flex h-5 shrink-0 items-center rounded px-1.5 text-ui-xs text-muted transition-colors hover:bg-blue-soft hover:text-blue"
                      >
                        {msg("第 {turn} 轮快照", { turn: latestTurn.turnIndex + 1 })}
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        void handleCopyPath(entry.key, wsPath);
                      }}
                      title={copiedKey === entry.key ? msg("已复制路径") : msg("复制文件路径")}
                      aria-label={msg("复制 {name} 路径", { name: entry.fileName })}
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted opacity-0 transition-all hover:bg-hover hover:text-ink group-hover/frow:opacity-100 group-focus-within/frow:opacity-100 focus-visible:opacity-100"
                    >
                      {copiedKey === entry.key ? (
                        <IconCheck size={12.5} className="text-ok" />
                      ) : (
                        <IconCopy size={12} />
                      )}
                    </button>

                    {entry.file.status !== "deleted" && (
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          onJumpToFile(wsPath, undefined, isModClick(event));
                        }}
                        title={msg("跳转到源文件")}
                        aria-label={msg("跳转到 {name}", { name: entry.fileName })}
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted opacity-0 transition-all hover:bg-hover hover:text-ink group-hover/frow:opacity-100 group-focus-within/frow:opacity-100 focus-visible:opacity-100"
                      >
                        <IconJumpToSource size={12.5} />
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => toggleRow(entry.key)}
                      className="flex shrink-0 items-center gap-2 py-1.5 pl-1 text-right"
                    >
                      <LineCounts additions={entry.additions} deletions={entry.deletions} />
                      <LineBar additions={entry.additions} deletions={entry.deletions} />
                    </button>
                  </div>

                  {isOpen && (
                    <FlatFileDiffBody
                      tabId={tabId}
                      cwd={cwd}
                      entry={entry}
                      scrollRootRef={scrollRootRef}
                      onJumpToLine={(line) => onJumpToFile(wsPath, line)}
                      onAfterMutate={onRefresh}
                      sessionKey={sessionKey}
                      readOnlySnapshot={readOnlySnapshot}
                      onJumpToTurn={handleTurnJump}
                    />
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
