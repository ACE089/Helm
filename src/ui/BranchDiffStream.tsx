import {
  memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties,
} from "react";
import { useApp } from "../app-store";
import type {
  GitCommitFileStat, GitFileDiff, RepoSummary, TreeFileDiff,
} from "../bridge/types";
import { computeDiffContextGap } from "../git/diff-context";
import { formatDisplayPath } from "../git/path-format";
import { buildSplitDiffRows } from "../git/split-diff";
import { computeHunkWordDiffs, computeSplitWordDiffs } from "../git/word-diff";
import { msg } from "../locale";
import { useReviewStore } from "../review/store";
import { writeClipboardText } from "./clipboard";
import { DiffBlameProvider } from "./DiffBlame";
import { DiffCommentProvider } from "./DiffComments";
import { DiffContextBlock, useDiffContextExpansion } from "./DiffContextBlock";
import { SplitDiffView, UnifiedDiffRows } from "./DiffRows";
import { formatDiffSplitLeftCss } from "./diff-split-resize";
import { FileTypeBadge } from "./FileTypeBadge";
import {
  IconAlertCircle, IconArrowLeft, IconCheck, IconChevronDown, IconChevronLeft,
  IconChevronRight, IconChevronsDownUp, IconChevronsUpDown, IconColumns, IconCopy,
  IconFileDiff, IconJumpToSource, IconList, IconMaximize, IconPanelRight, IconSidebar, IconWrapText,
} from "./Icons";
import { gitStatusFileNameClass, gitStatusLabel, LineCounts } from "./ReviewVisuals";
import { SelectionThumb } from "./SelectionMotion";
import {
  highlightContainerClass, highlightDiffHunkLines, highlightSplitDiffRows,
} from "./syntax-highlight";

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const isModClick = (event: { metaKey?: boolean; ctrlKey?: boolean }): boolean =>
  IS_MAC ? Boolean(event.metaKey) : Boolean(event.ctrlKey);

function formatRawDiff(diff: GitFileDiff, filePath: string): string {
  const parts: string[] = [];
  if (diff.oldPath && diff.oldPath !== filePath) {
    parts.push(`--- a/${diff.oldPath}`);
    parts.push(`+++ b/${filePath}`);
  } else {
    parts.push(`--- a/${filePath}`);
    parts.push(`+++ b/${filePath}`);
  }
  for (const hunk of diff.hunks) {
    if (hunk.header) parts.push(hunk.header);
    for (const line of hunk.lines) {
      const prefix = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
      parts.push(`${prefix}${line.text}`);
    }
  }
  return parts.join("\n");
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return String(err);
}

function formatSectionHeading(heading: string): string {
  return heading.replace(/\s+/g, " ").trim();
}

function estimatedPlaceholderHeight(stat: GitCommitFileStat): number {
  const lines = (stat.additions ?? 0) + (stat.deletions ?? 0);
  return Math.max(88, Math.min(280, lines * 14 + 52));
}

export interface BranchDiffStreamProps {
  cwd: string;
  tabId: string;
  repo: RepoSummary;
  rangeKey: string;
  baseTree: string;
  targetTree: string;
  files: GitCommitFileStat[];
  activePath: string | null;
  scrollRequest: { path: string; seq: number; instant?: boolean } | null;
  progressKey: string;
  isWide: boolean;
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  onCloseDiff?: () => void;
  onBack?: () => void;
  onActivePathChange: (path: string) => void;
  onSelectFileIndex: (index: number) => void;
  onJumpToFile?: (workspaceRelPath: string, line?: number, newTab?: boolean) => void;
  onOpenFullscreen?: () => void;
  loadTreeDiff: (baseTree: string, targetTree: string, path: string, oldPath: string | null) => Promise<TreeFileDiff>;
}

const StreamFileCard = memo(function StreamFileCard({
  cwd, tabId, repo, baseTree, targetTree, stat, progressKey,
  shouldLoad, collapsed, diffMode, diffWrap, onToggleWrap, diffSplitRatio,
  onToggleCollapse, onSplitRatioChange, onJumpToFile, loadTreeDiff, registerRef,
}: {
  cwd: string;
  tabId: string;
  repo: RepoSummary;
  baseTree: string;
  targetTree: string;
  stat: GitCommitFileStat;
  progressKey: string;
  shouldLoad: boolean;
  collapsed: boolean;
  diffMode: "unified" | "split";
  diffWrap: boolean;
  onToggleWrap: () => void;
  diffSplitRatio: number;
  onToggleCollapse: (path: string) => void;
  onSplitRatioChange: (ratio: number) => void;
  onJumpToFile?: (workspaceRelPath: string, line?: number, newTab?: boolean) => void;
  loadTreeDiff: (baseTree: string, targetTree: string, path: string, oldPath: string | null) => Promise<TreeFileDiff>;
  registerRef: (path: string, el: HTMLElement | null) => void;
}) {
  const { showToast } = useApp.getState();
  const diffWordHighlight = useApp((s) => s.settings.diffWordHighlight);
  const isRead = useReviewStore(s => Boolean(s.readProgressBySession[progressKey]?.[stat.path]?.fileRead));
  const { markFileRead } = useReviewStore.getState();
  const [state, setState] = useState<{
    key: string; data: TreeFileDiff | null; error: string | null;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loadKey = JSON.stringify([cwd, repo.relPath, baseTree, targetTree, stat.path, stat.oldPath ?? null, attempt]);
  const current = state?.key === loadKey ? state : null;
  const diffData = current?.data ?? null;
  const error = current?.error ?? null;
  const loading = shouldLoad && !collapsed && !current;

  useEffect(() => () => {
    if (copyTimer.current) clearTimeout(copyTimer.current);
  }, []);

  useEffect(() => {
    if (!shouldLoad || collapsed || current) return;
    let cancelled = false;
    void loadTreeDiff(baseTree, targetTree, stat.path, stat.oldPath).then(
      data => { if (!cancelled) setState({ key: loadKey, data, error: null }); },
      err => { if (!cancelled) setState({ key: loadKey, data: null, error: formatError(err) }); },
    );
    return () => { cancelled = true; };
  }, [shouldLoad, collapsed, current, loadKey, baseTree, targetTree, stat.path, stat.oldPath, loadTreeDiff]);

  const { fileName, compactDir } = useMemo(() => formatDisplayPath(stat.path), [stat.path]);
  const workspaceRelPath = !repo.relPath || repo.relPath === "." ? stat.path : `${repo.relPath}/${stat.path}`;
  const isDeleted = stat.status === "deleted";
  const showSplit = diffMode === "split";
  const hlClassName = useMemo(() => highlightContainerClass({ filePath: stat.path }), [stat.path]);

  const contextSessionKey = `${cwd}::${repo.relPath}::${baseTree}::${targetTree}::${stat.path}::${stat.oldPath ?? ""}`;
  const diffContext = useDiffContextExpansion({
    cwd,
    repoRelPath: repo.relPath,
    filePath: stat.path,
    diffData,
    sessionKey: contextSessionKey,
    readOnlySnapshot: true,
    isUntracked: false,
    fileOldPath: stat.oldPath,
    fallbackSource: stat.status === "added" ? null : { kind: "tree", baseTree, oldPath: stat.oldPath },
  });

  const hunkRenderData = useMemo(() => {
    if (!diffData || diffData.isBinary || diffData.hunks.length === 0) return [];
    return diffData.hunks.map((hunk) => {
      if (showSplit) {
        const splitRows = buildSplitDiffRows(hunk);
        return {
          hunk,
          splitRows,
          splitHighlight: highlightSplitDiffRows(splitRows, stat.path),
          splitWordDiffs: diffWordHighlight ? computeSplitWordDiffs(splitRows) : null,
          unifiedHighlight: null,
          unifiedWordDiffs: null,
        };
      }
      return {
        hunk,
        splitRows: null,
        splitHighlight: null,
        splitWordDiffs: null,
        unifiedHighlight: highlightDiffHunkLines(hunk.lines, stat.path),
        unifiedWordDiffs: diffWordHighlight ? computeHunkWordDiffs(hunk.lines) : null,
      };
    });
  }, [diffData, showSplit, stat.path, diffWordHighlight]);

  const handleCopyDiff = async () => {
    if (!diffData || diffData.isBinary) return;
    try {
      await writeClipboardText(formatRawDiff(diffData, stat.path));
      setCopied(true);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 1600);
      showToast(msg("已复制 Diff"), "info");
    } catch (err) {
      showToast(msg("复制失败：{error}", { error: formatError(err) }), "error");
    }
  };

  const handleJumpLine = onJumpToFile && !isDeleted
    ? (line?: number, newTab?: boolean) => onJumpToFile(workspaceRelPath, line, newTab)
    : undefined;
  const renameLabel = stat.oldPath ? `${stat.oldPath} → ${stat.path}` : stat.path;

  return (
    <section
      ref={el => registerRef(stat.path, el)}
      data-stream-file={stat.path}
      className="branch-stream-card"
      data-collapsed={collapsed}
    >
      <div className="branch-stream-file-head">
        <button
          type="button"
          aria-expanded={!collapsed}
          onClick={() => onToggleCollapse(stat.path)}
          className="branch-stream-file-toggle"
          title={`${gitStatusLabel(stat.status)} · ${renameLabel}`}
        >
          {collapsed
            ? <IconChevronRight size={13} className="shrink-0 text-subtle" />
            : <IconChevronDown size={13} className="shrink-0 text-subtle" />}
          <FileTypeBadge fileName={stat.path} />
          <span className={`min-w-0 truncate text-ui-sm font-semibold ${gitStatusFileNameClass(stat.status)}`}>
            {fileName}
          </span>
          {(compactDir || stat.oldPath) && (
            <span className="hidden min-w-0 shrink truncate text-ui-xs text-subtle @[380px]:inline">
              {stat.oldPath ? renameLabel : compactDir}
            </span>
          )}
          <span className="shrink-0 pl-0.5">
            <LineCounts additions={stat.additions} deletions={stat.deletions} />
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-0.5">
          {handleJumpLine && (
            <button
              type="button"
              onClick={e => handleJumpLine(diffData?.firstChangedLine || undefined, isModClick(e))}
              title={msg("跳转到源文件（在文件树中定位并打开）")}
              aria-label={msg("跳转到源文件")}
              className="branch-stream-icon-btn"
            >
              <IconJumpToSource size={12.5} />
            </button>
          )}
          {diffData && !diffData.isBinary && (
            <button
              type="button"
              onClick={() => void handleCopyDiff()}
              title={copied ? msg("已复制 Diff") : msg("复制 Diff")}
              aria-label={msg("复制 Diff")}
              className="branch-stream-icon-btn"
            >
              {copied ? <IconCheck size={12.5} className="text-ok" /> : <IconCopy size={12} />}
            </button>
          )}
          <button
            type="button"
            aria-pressed={isRead}
            onClick={() => markFileRead({ sessionKey: progressKey, workspaceRelPath: stat.path, read: !isRead })}
            title={isRead ? msg("标为未读") : msg("标为已读")}
            aria-label={isRead ? msg("标为未读") : msg("标为已读")}
            className={`inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-ui-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60 ${
              isRead ? "bg-ok-soft text-ok hover:bg-ok-soft/80" : "text-muted hover:bg-hover hover:text-ink"
            }`}
          >
            <IconCheck size={12} />
            <span className="hidden @[560px]:inline">{isRead ? msg("已读") : msg("标为已读")}</span>
          </button>
        </div>
      </div>

      {!collapsed && (
        <div className="branch-stream-file-body">
          {!shouldLoad ? (
            <div
              className="bg-code-block"
              style={{ minHeight: `${estimatedPlaceholderHeight(stat)}px` }}
              aria-hidden="true"
            />
          ) : loading ? (
            <div className="space-y-2 bg-code-block px-4 py-4" aria-busy="true">
              <div className="h-3 w-2/3 animate-pulse rounded bg-hover" />
              <div className="h-3 w-5/6 animate-pulse rounded bg-hover" />
              <div className="h-3 w-1/2 animate-pulse rounded bg-hover" />
            </div>
          ) : error ? (
            <div role="alert" className="flex items-start justify-between gap-2 bg-danger-soft/60 px-4 py-3 text-ui-sm text-danger">
              <div className="flex min-w-0 items-start gap-2">
                <IconAlertCircle size={14} className="mt-0.5 shrink-0" />
                <span className="min-w-0 break-words">{msg("读取 Diff 失败：{error}", { error })}</span>
              </div>
              <button
                type="button"
                onClick={() => setAttempt(n => n + 1)}
                className="shrink-0 rounded-md px-2 py-0.5 text-ui-xs font-medium text-danger transition-colors hover:bg-danger/15"
              >
                {msg("重试")}
              </button>
            </div>
          ) : diffData?.isBinary ? (
            <div className="flex items-center justify-center gap-2 bg-code-block py-6 text-ui-sm text-muted">
              <IconFileDiff size={16} className="text-subtle" />
              <span>{msg("二进制文件，不支持文本 Diff 预览。")}</span>
            </div>
          ) : hunkRenderData.length === 0 ? (
            <div className="flex items-center justify-center gap-2 bg-code-block py-6 text-ui-sm text-muted">
              <IconFileDiff size={16} className="text-subtle" />
              <span>{msg("当前状态下暂无文本差异（文件可能为空或仅权限变化）。")}</span>
            </div>
          ) : (
            <DiffCommentProvider
              key={`${cwd}:${repo.relPath}:${baseTree}:${targetTree}:${stat.path}`}
              cwd={cwd}
              tabId={tabId}
              repoRelPath={repo.relPath}
              filePath={stat.path}
              oldPath={diffData?.oldPath ?? stat.oldPath}
              snapshot
              staged={false}
            >
              <DiffBlameProvider
                cwd={cwd}
                tabId={tabId}
                repoRelPath={repo.relPath}
                filePath={stat.path}
                oldPath={diffData?.oldPath ?? stat.oldPath}
                diff={diffData}
                source={null}
                disableBlame
                wrap={diffWrap}
                onToggleWrap={onToggleWrap}
              >
                <div
                  data-diff-split-scope={showSplit ? "true" : undefined}
                style={
                  showSplit
                    ? ({ "--diff-split-left": formatDiffSplitLeftCss(diffSplitRatio), "--diff-sticky-top": "35px" } as CSSProperties)
                    : ({ "--diff-sticky-top": "35px" } as CSSProperties)
                }
                className="diff-viewer overflow-x-auto bg-code-block"
              >
                {diffData?.isTruncated && (
                  <div className="border-b border-line bg-warn-soft/60 px-3 py-1.5 text-ui-xs text-warn">
                    {msg("Diff 内容超过截断上限，仅展示前段内容。")}
                  </div>
                )}
                {hunkRenderData.map(({ hunk, splitRows, splitHighlight, splitWordDiffs, unifiedHighlight, unifiedWordDiffs }, hunkIdx) => {
                  const prevHunk = hunkIdx > 0 ? hunkRenderData[hunkIdx - 1].hunk : null;
                  const gap = computeDiffContextGap(hunk, prevHunk, hunkIdx);
                  return (
                    <div key={`${hunk.header}-${hunkIdx}`}>
                      <DiffContextBlock
                        hunk={hunk}
                        prevHunk={prevHunk}
                        hunkIdx={hunkIdx}
                        filePath={stat.path}
                        sectionLabel={formatSectionHeading(hunk.sectionHeading)}
                        attributions={[]}
                        mode={showSplit ? "split" : "unified"}
                        gutterMode="dual"
                        wrap={diffWrap}
                        onJumpToLine={handleJumpLine ? (line) => handleJumpLine(line, false) : undefined}
                        splitRatio={diffSplitRatio}
                        onSplitRatioChange={showSplit ? onSplitRatioChange : undefined}
                        canExpand={diffContext.canExpand}
                        gapState={diffContext.getGapState(gap?.key ?? "")}
                        onExpand={diffContext.expandGap}
                        onCollapse={diffContext.collapseGap}
                      />
                      {showSplit && splitRows ? (
                        <SplitDiffView
                          rows={splitRows}
                          navHunkIdx={hunkIdx}
                          highlighted={splitHighlight}
                          wordDiffs={splitWordDiffs}
                          wrap={diffWrap}
                          hlClassName={hlClassName}
                          onJumpToLine={handleJumpLine ? (line) => handleJumpLine(line, false) : undefined}
                          splitRatio={diffSplitRatio}
                          onSplitRatioChange={onSplitRatioChange}
                        />
                      ) : (
                        <UnifiedDiffRows
                          lines={hunk.lines}
                          navHunkIdx={hunkIdx}
                          highlighted={unifiedHighlight}
                          wordDiffs={unifiedWordDiffs ?? []}
                          wrap={diffWrap}
                          hlClassName={hlClassName}
                          onJumpToLine={handleJumpLine ? (line) => handleJumpLine(line, false) : undefined}
                        />
                      )}
                    </div>
                  );
                })}
                </div>
              </DiffBlameProvider>
            </DiffCommentProvider>
          )}
        </div>
      )}
    </section>
  );
});

export function BranchDiffStream({
  cwd, tabId, repo, rangeKey, baseTree, targetTree, files, activePath, scrollRequest,
  progressKey, isWide, sidebarCollapsed, onToggleSidebar, onCloseDiff, onBack,
  onActivePathChange, onSelectFileIndex, onJumpToFile, onOpenFullscreen, loadTreeDiff,
}: BranchDiffStreamProps) {
  const diffMode = useApp(s => s.workspace.reviewDiffMode);
  const diffWrap = useApp(s => s.workspace.reviewDiffWrap);
  const diffSplitRatio = useApp(s => s.workspace.reviewDiffSplitRatio);
  const { setReviewDiffMode, setReviewDiffWrap, setReviewDiffSplitRatio } = useApp.getState();

  const effectiveMode: "unified" | "split" = isWide ? diffMode : "unified";
  const scrollRef = useRef<HTMLDivElement>(null);
  const cardRefs = useRef<Map<string, HTMLElement>>(new Map());
  const scrollLockRef = useRef<{ path: string; until: number } | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastHandledScrollSeq = useRef(0);
  const activePathRef = useRef(activePath);
  activePathRef.current = activePath;

  const [collapsedMap, setCollapsedMap] = useState<Record<string, boolean>>({});
  const [loadedPaths, setLoadedPaths] = useState<Set<string>>(() => new Set());

  // Reset per-range local state and scroll to top when commit / branch range changes.
  useEffect(() => {
    setCollapsedMap({});
    const initial = new Set<string>(files.slice(0, 5).map(f => f.path));
    if (activePath) {
      const idx = files.findIndex(f => f.path === activePath);
      if (idx >= 0) {
        for (let i = Math.max(0, idx - 1); i <= Math.min(files.length - 1, idx + 2); i += 1) {
          initial.add(files[i].path);
        }
      }
    }
    setLoadedPaths(initial);
    scrollLockRef.current = null;
    if (!scrollRequest) {
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
      if (files[0] && activePath !== files[0].path) onActivePathChange(files[0].path);
    }
  }, [rangeKey]);

  const registerRef = useCallback((path: string, el: HTMLElement | null) => {
    if (el) cardRefs.current.set(path, el);
    else cardRefs.current.delete(path);
  }, []);

  // Proximity observer: eagerly load diffs roughly 1.5 screens ahead/behind the viewport.
  useEffect(() => {
    const root = scrollRef.current;
    if (!root || typeof IntersectionObserver === "undefined") {
      setLoadedPaths(new Set(files.map(f => f.path)));
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const next: string[] = [];
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const p = (entry.target as HTMLElement).dataset.streamFile;
          if (p) next.push(p);
        }
        if (next.length === 0) return;
        setLoadedPaths((prev) => {
          if (next.every(p => prev.has(p))) return prev;
          const updated = new Set(prev);
          for (const p of next) updated.add(p);
          return updated;
        });
      },
      { root, rootMargin: "900px 0px 900px 0px" },
    );
    for (const file of files) {
      const el = cardRefs.current.get(file.path);
      if (el) observer.observe(el);
    }
    return () => observer.disconnect();
  }, [files, rangeKey]);

  // Handle explicit click-to-file / prev-next jump requests cleanly without scrollspy flicker.
  useLayoutEffect(() => {
    if (!scrollRequest || scrollRequest.seq === lastHandledScrollSeq.current) return;
    lastHandledScrollSeq.current = scrollRequest.seq;
    const targetPath = scrollRequest.path;
    const targetIdx = files.findIndex(f => f.path === targetPath);
    if (targetIdx < 0) return;

    const wasCollapsed = collapsedMap[targetPath] === true;
    if (wasCollapsed) {
      setCollapsedMap(prev => ({ ...prev, [targetPath]: false }));
    }
    setLoadedPaths(prev => {
      const next = new Set(prev);
      for (let i = Math.max(0, targetIdx - 1); i <= Math.min(files.length - 1, targetIdx + 2); i += 1) {
        next.add(files[i].path);
      }
      return next;
    });

    const scrollToTarget = (instant: boolean) => {
      const container = scrollRef.current;
      const el = cardRefs.current.get(targetPath);
      if (!container || !el) return;
      const top = Math.max(0, el.offsetTop - 8);
      const distance = Math.abs(container.scrollTop - top);
      const useInstant = instant || distance > 2400;
      scrollLockRef.current = {
        path: targetPath,
        until: performance.now() + (useInstant ? 120 : 480),
      };
      container.scrollTo({ top, behavior: useInstant ? "auto" : "smooth" });
    };

    if (wasCollapsed || scrollRequest.instant) {
      scrollToTarget(true);
      const settleRaf = requestAnimationFrame(() => scrollToTarget(true));
      return () => cancelAnimationFrame(settleRaf);
    }
    scrollToTarget(false);
  }, [scrollRequest, files]);

  // Scrollspy: continuously track whichever file sits at the top of the scroll viewport.
  const syncActiveFromScroll = useCallback(() => {
    const container = scrollRef.current;
    if (!container || files.length === 0) return;
    const lock = scrollLockRef.current;
    if (lock && performance.now() < lock.until) return;
    scrollLockRef.current = null;

    const { scrollTop, clientHeight, scrollHeight } = container;
    let detected = files[0].path;
    if (scrollTop + clientHeight >= scrollHeight - 6 && scrollHeight > clientHeight + 24) {
      detected = files[files.length - 1].path;
    } else {
      const threshold = scrollTop + 56;
      for (let i = 0; i < files.length; i += 1) {
        const el = cardRefs.current.get(files[i].path);
        if (!el) continue;
        if (el.offsetTop <= threshold) detected = files[i].path;
        else break;
      }
    }
    if (detected !== activePathRef.current) {
      onActivePathChange(detected);
    }
  }, [files, onActivePathChange]);

  const handleScroll = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      syncActiveFromScroll();
    });
  }, [syncActiveFromScroll]);

  useEffect(() => () => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
  }, []);

  const releaseScrollLock = useCallback(() => {
    scrollLockRef.current = null;
  }, []);

  const activeIndex = useMemo(() => {
    if (!files.length) return -1;
    const idx = activePath ? files.findIndex(f => f.path === activePath) : 0;
    return idx >= 0 ? idx : 0;
  }, [files, activePath]);
  const totals = useMemo(
    () => files.reduce((sum, f) => ({
      additions: sum.additions + (f.additions ?? 0),
      deletions: sum.deletions + (f.deletions ?? 0),
    }), { additions: 0, deletions: 0 }),
    [files],
  );
  const readMap = useReviewStore(s => s.readProgressBySession[progressKey]);
  const readCount = useMemo(
    () => files.filter(f => readMap?.[f.path]?.fileRead).length,
    [files, readMap],
  );

  const allCollapsed = files.length > 0 && files.every(f => collapsedMap[f.path] === true);
  const toggleAllCollapsed = () => {
    const next = !allCollapsed;
    const map: Record<string, boolean> = {};
    for (const f of files) map[f.path] = next;
    setCollapsedMap(map);
  };
  const toggleFileCollapsed = useCallback((path: string) => {
    setCollapsedMap(prev => ({ ...prev, [path]: !prev[path] }));
  }, []);

  return (
    <div className="branch-stream">
      <div className="branch-stream-toolbar @container">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
          {isWide ? (
            sidebarCollapsed && (
              <button
                type="button"
                onClick={onToggleSidebar}
                aria-pressed={false}
                title={msg("展开左侧列表")}
                aria-label={msg("展开左侧列表")}
                className="branch-stream-icon-btn"
              >
                <IconSidebar size={14} />
              </button>
            )
          ) : onBack ? (
            <button
              type="button"
              onClick={onBack}
              title={msg("返回文件列表")}
              aria-label={msg("返回文件列表")}
              className="branch-stream-icon-btn"
            >
              <IconArrowLeft size={14} />
            </button>
          ) : null}

          <div className="flex min-w-0 items-center gap-2 text-ui-xs text-muted">
            <span className="shrink-0 font-medium tabular-nums text-ink">
              {msg("{count} 个文件", { count: files.length })}
            </span>
            <span className="shrink-0">
              <LineCounts additions={totals.additions} deletions={totals.deletions} />
            </span>
            {readCount > 0 && (
              <span className="hidden shrink-0 tabular-nums text-subtle @[460px]:inline">
                {msg("已读 {read}/{total}", { read: readCount, total: files.length })}
              </span>
            )}
          </div>
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          {files.length > 1 && activeIndex >= 0 && (
            <>
              <div className="inline-flex items-center gap-0.5">
                <button
                  type="button"
                  disabled={activeIndex <= 0}
                  onClick={() => onSelectFileIndex(activeIndex - 1)}
                  title={msg("上一个文件")}
                  aria-label={msg("上一个文件")}
                  className="branch-stream-icon-btn"
                >
                  <IconChevronLeft size={13} />
                </button>
                <span className="px-0.5 font-mono text-code-sm tabular-nums text-muted">
                  {activeIndex + 1}/{files.length}
                </span>
                <button
                  type="button"
                  disabled={activeIndex >= files.length - 1}
                  onClick={() => onSelectFileIndex(activeIndex + 1)}
                  title={msg("下一个文件")}
                  aria-label={msg("下一个文件")}
                  className="branch-stream-icon-btn"
                >
                  <IconChevronRight size={13} />
                </button>
              </div>
              <span aria-hidden="true" className="mx-1 h-3.5 w-px shrink-0 bg-line" />
            </>
          )}

          {isWide && (
            <>
              <div role="group" aria-label={msg("Diff 视图模式")} className="seg-track inline-flex h-6 items-center p-0.5">
                <SelectionThumb value={diffMode} />
                <button
                  type="button"
                  onClick={() => setReviewDiffMode("unified")}
                  aria-pressed={diffMode === "unified"}
                  title={msg("统一")}
                  className={`inline-flex h-full items-center gap-1 rounded-[6px] px-1.5 text-ui-xs font-medium transition-colors @[480px]:px-2 ${
                    diffMode === "unified" ? "seg-thumb text-ink-strong" : "text-muted hover:text-ink"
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
                  className={`inline-flex h-full items-center gap-1 rounded-[6px] px-1.5 text-ui-xs font-medium transition-colors @[480px]:px-2 ${
                    diffMode === "split" ? "seg-thumb text-ink-strong" : "text-muted hover:text-ink"
                  }`}
                >
                  <IconColumns size={11} />
                  <span className="hidden @[480px]:inline">{msg("并排")}</span>
                </button>
              </div>
              <span aria-hidden="true" className="mx-1 h-3.5 w-px shrink-0 bg-line" />
            </>
          )}

          {files.length > 1 && (
            <button
              type="button"
              onClick={toggleAllCollapsed}
              title={allCollapsed ? msg("展开全部") : msg("折叠全部")}
              aria-label={allCollapsed ? msg("展开全部") : msg("折叠全部")}
              className="branch-stream-icon-btn"
            >
              {allCollapsed ? <IconChevronsUpDown size={13} /> : <IconChevronsDownUp size={13} />}
            </button>
          )}

          <button
            type="button"
            onClick={() => setReviewDiffWrap(!diffWrap)}
            aria-pressed={diffWrap}
            title={msg("自动换行")}
            aria-label={msg("自动换行")}
            className={`branch-stream-icon-btn ${diffWrap ? "bg-active text-ink-strong" : ""}`}
          >
            <IconWrapText size={13.5} />
          </button>

          {!isWide && onOpenFullscreen && (
            <button
              type="button"
              onClick={onOpenFullscreen}
              title={msg("全屏对比")}
              aria-label={msg("全屏对比")}
              className="branch-stream-icon-btn"
            >
              <IconMaximize size={13} />
            </button>
          )}

          {isWide && onCloseDiff && (
            <>
              <span aria-hidden="true" className="mx-1 h-3.5 w-px shrink-0 bg-line" />
              <button
                type="button"
                onClick={onCloseDiff}
                title={msg("收起右侧 Diff")}
                aria-label={msg("收起右侧 Diff")}
                className="branch-stream-icon-btn"
              >
                <IconPanelRight size={14} />
              </button>
            </>
          )}
        </div>
      </div>

      <div
        ref={scrollRef}
        onScroll={handleScroll}
        onWheel={releaseScrollLock}
        onTouchStart={releaseScrollLock}
        className="branch-stream-scroll"
      >
        {files.map(stat => (
          <StreamFileCard
            key={stat.path}
            cwd={cwd}
            tabId={tabId}
            repo={repo}
            baseTree={baseTree}
            targetTree={targetTree}
            stat={stat}
            progressKey={progressKey}
            shouldLoad={loadedPaths.has(stat.path)}
            collapsed={collapsedMap[stat.path] === true}
            diffMode={effectiveMode}
            diffWrap={diffWrap}
            onToggleWrap={() => setReviewDiffWrap(!diffWrap)}
            diffSplitRatio={diffSplitRatio}
            onToggleCollapse={toggleFileCollapsed}
            onSplitRatioChange={setReviewDiffSplitRatio}
            onJumpToFile={onJumpToFile}
            loadTreeDiff={loadTreeDiff}
            registerRef={registerRef}
          />
        ))}
      </div>
    </div>
  );
}
