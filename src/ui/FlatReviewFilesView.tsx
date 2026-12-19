import { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useApp } from "../app-store";
import { bridge } from "../bridge";
import type {
  GitDiffHunk,
  GitFileDiff,
  RepoFileChange,
  RepoSummary,
  WorkspaceGitSnapshot,
} from "../bridge/types";
import { formatDisplayPath } from "../git/path-format";
import { applyWordHighlightsToHtml, computeHunkWordDiffs } from "../git/word-diff";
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
import { FileTypeBadge } from "./FileTypeBadge";
import {
  gitStatusFileNameClass,
  gitStatusLabel,
  isTestFilePath,
  LineBar,
  LineCounts,
} from "./ReviewVisuals";
import { highlightContainerClass, highlightDiffHunkLines } from "./syntax-highlight";

const EMPTY_TURNS: TurnRecord[] = [];

export interface FlatReviewEntry {
  key: string;
  repo: RepoSummary;
  file: RepoFileChange;
  fileName: string;
  dirPath: string;
  additions: number;
  deletions: number;
  /** Optional custom diff loader (for AI-only or historical turn diffs). */
  loadDiff?: () => Promise<GitFileDiff | null>;
  /** Cache key for `loadDiff`. */
  loadDiffKey?: string;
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

  for (const candidate of candidates) {
    for (const p of candidate.paths) {
      if (normalizePathForMatch(p) === normTarget) return candidate.key;
    }
  }

  for (const candidate of candidates) {
    for (const p of candidate.paths) {
      const normP = normalizePathForMatch(p);
      if (!normP) continue;
      if (normTarget.endsWith(`/${normP}`) || normP.endsWith(`/${normTarget}`)) {
        return candidate.key;
      }
    }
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
    { file: RepoFileChange; additions: number; deletions: number }
  >();

  for (const stagedFile of repo.staged) {
    byPath.set(stagedFile.path, {
      file: stagedFile,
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
        additions: existing.additions + (unstagedFile.additions ?? 0),
        deletions: existing.deletions + (unstagedFile.deletions ?? 0),
      });
    } else {
      byPath.set(unstagedFile.path, {
        file: unstagedFile,
        additions: unstagedFile.additions ?? 0,
        deletions: unstagedFile.deletions ?? 0,
      });
    }
  }

  const entries: FlatReviewEntry[] = [];
  for (const { file, additions, deletions } of byPath.values()) {
    const displayFull =
      file.workspaceRelPath ||
      (repo.relPath && repo.relPath !== "." ? `${repo.relPath}/${file.path}` : file.path);
    const formatted = formatDisplayPath(displayFull);
    entries.push({
      key: `${repo.relPath}::${file.path}`,
      repo,
      file,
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
  filePath,
  onJumpToLine,
  attributions,
  onJumpToTurn,
  hunkRead,
}: {
  hunk: GitDiffHunk;
  prevHunk: GitDiffHunk | null;
  filePath: string;
  onJumpToLine?: (line: number) => void;
  attributions: TurnAttribution[];
  onJumpToTurn?: (attrib: TurnAttribution) => void;
  hunkRead: boolean;
}) {
  useUiLanguage();
  const hlClassName = useMemo(
    () => highlightContainerClass({ filePath }),
    [filePath],
  );
  const highlighted = useMemo(
    () => highlightDiffHunkLines(hunk.lines, filePath),
    [hunk.lines, filePath],
  );
  const wordDiffs = useMemo(() => computeHunkWordDiffs(hunk.lines), [hunk.lines]);

  const hiddenLines = useMemo(() => {
    if (!prevHunk) return hunk.newStart > 1 ? hunk.newStart - 1 : 0;
    const prevEnd = prevHunk.newStart + Math.max(0, prevHunk.newCount - 1);
    return Math.max(0, hunk.newStart - prevEnd - 1);
  }, [hunk.newStart, prevHunk]);

  const sectionLabel = hunk.sectionHeading.trim();
  const showSeparator =
    hiddenLines > 0 || Boolean(prevHunk) || Boolean(sectionLabel) || attributions.length > 0;

  return (
    <div className={hunkRead ? "opacity-60 transition-opacity hover:opacity-95" : ""}>
      {showSeparator && (
        <div
          className={`diff-separator flex min-h-[26px] items-center justify-between gap-2 px-3 py-1 text-ui-xs text-muted select-none ${
            !prevHunk ? "border-t-0" : ""
          }`}
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className="shrink-0 tabular-nums text-muted">
              {hiddenLines > 0
                ? msg("已折叠 {count} 行未改动代码", { count: hiddenLines })
                : msg("第 {line} 行起", { line: hunk.newStart })}
            </span>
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
                  onClick={() => onJumpToTurn?.(attrib)}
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
      )}

      <div className={`${hlClassName} overflow-x-auto bg-code-block font-mono text-code leading-[1.6]`}>
        <div className="w-max min-w-full">
          {hunk.lines.map((line, index) => {
            const rawHtml = highlighted?.[index] ?? null;
            const isAdd = line.type === "add";
            const isDel = line.type === "del";
            const rowTint = isAdd ? "diff-row-add" : isDel ? "diff-row-del" : "";
            const barClass = isAdd ? "diff-bar-add" : isDel ? "diff-bar-del" : "";
            const sign = isAdd ? "+" : isDel ? "−" : " ";
            const signColor = isAdd ? "text-ok" : isDel ? "text-danger" : "text-subtle";
            const lineNum = line.newLine ?? line.oldLine ?? null;
            const ranges = wordDiffs[index];
            const html =
              ranges && ranges.length > 0
                ? applyWordHighlightsToHtml(
                    rawHtml,
                    line.text,
                    ranges,
                    isAdd ? "diff-word-add" : "diff-word-del",
                  )
                : rawHtml;

            return (
              <div key={index} className={`flex min-h-[1.6em] min-w-full items-stretch ${rowTint}`}>
                <div className="sticky left-0 z-[1] shrink-0 bg-code-block">
                  <div className={`flex h-full items-stretch ${rowTint}`}>
                    <span
                      aria-hidden="true"
                      className={`w-[2.5px] shrink-0 self-stretch ${barClass}`}
                    />
                    <button
                      type="button"
                      disabled={!onJumpToLine || lineNum === null}
                      onClick={() => {
                        if (onJumpToLine && lineNum !== null) onJumpToLine(lineNum);
                      }}
                      title={
                        onJumpToLine && lineNum !== null
                          ? msg("跳转到第 {line} 行", { line: lineNum })
                          : undefined
                      }
                      className={`w-10 shrink-0 select-none px-1.5 text-right font-mono text-code-sm tabular-nums text-subtle disabled:opacity-100 ${
                        onJumpToLine && lineNum !== null ? "hover:text-blue" : ""
                      }`}
                    >
                      {lineNum ?? ""}
                    </button>
                    <span className={`w-4 shrink-0 select-none text-center ${signColor}`}>
                      {sign}
                    </span>
                  </div>
                </div>
                {html !== null ? (
                  <span
                    className="flex-1 select-text whitespace-pre pr-4 pl-1 text-ink"
                    dangerouslySetInnerHTML={{ __html: html.length > 0 ? html : "\u200B" }}
                  />
                ) : (
                  <span className="flex-1 select-text whitespace-pre pr-4 pl-1 text-ink">
                    {line.text.length > 0 ? line.text : "\u200B"}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
});

const FlatFileDiffBody = memo(function FlatFileDiffBody({
  cwd,
  entry,
  refreshVersion,
  scrollRootRef,
  onJumpToLine,
  sessionKey,
  readOnlySnapshot,
  onJumpToTurn,
}: {
  cwd: string;
  entry: FlatReviewEntry;
  refreshVersion: number;
  scrollRootRef: RefObject<HTMLDivElement | null>;
  onJumpToLine: (line?: number) => void;
  sessionKey?: string;
  readOnlySnapshot?: boolean;
  onJumpToTurn?: (attrib: TurnAttribution) => void;
}) {
  useUiLanguage();
  const [diff, setDiff] = useState<GitFileDiff | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadDiffRef = useRef(entry.loadDiff);
  loadDiffRef.current = entry.loadDiff;
  const endRef = useRef<HTMLDivElement>(null);
  const wasAtEndRef = useRef(false);

  const normWsPath = useMemo(
    () => normalizeReviewPath(entry.file.workspaceRelPath || entry.file.path),
    [entry.file.workspaceRelPath, entry.file.path],
  );

  const sessionTurns =
    useReviewStore((s) => (sessionKey ? s.turnsBySession[sessionKey] : undefined)) ?? EMPTY_TURNS;
  const readEntry = useReviewStore((s) =>
    sessionKey ? s.readProgressBySession[sessionKey]?.[normWsPath] : undefined,
  );
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    const loader = loadDiffRef.current;
    const promise: Promise<GitFileDiff | null> = loader
      ? loader()
      : bridge.gitFileDiff(
          cwd,
          entry.repo.relPath,
          entry.file.path,
          entry.file.staged,
          entry.file.status === "untracked",
        );

    promise
      .then((res) => {
        if (cancelled) return;
        setDiff(res);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setDiff(null);
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    cwd,
    entry.repo.relPath,
    entry.file.path,
    entry.file.staged,
    entry.file.status,
    entry.file.worktreeHash,
    entry.additions,
    entry.deletions,
    entry.loadDiffKey,
    refreshVersion,
  ]);

  const hunkFingerprints = useMemo(
    () => (diff ? computeHunkFingerprints(diff.hunks) : []),
    [diff],
  );
  const diffFingerprint = useMemo(
    () => (diff ? computeDiffFingerprint(diff) : null),
    [diff],
  );
  const fileReadStatus = useMemo(
    () =>
      getFileReadStatus(readEntry, {
        worktreeHash: entry.file.worktreeHash,
        diffFingerprint,
        hunkFingerprints,
      }),
    [readEntry, entry.file.worktreeHash, diffFingerprint, hunkFingerprints],
  );
  const endMarker = <div ref={endRef} aria-hidden="true" className="h-px" />;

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
          worktreeHash: entry.file.worktreeHash,
          diffFingerprint,
          hunkFingerprints,
        };
        if (
          getFileReadStatus(store.readProgressBySession[sessionKey]?.[normWsPath], signature) ===
          "read"
        )
          return;
        store.markFileRead({ sessionKey, workspaceRelPath: normWsPath, read: true, ...signature });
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
    entry.file.worktreeHash,
    diffFingerprint,
    hunkFingerprints,
    normWsPath,
  ]);

  if (loading) {
    return (
      <div className="space-y-2 border-t border-line bg-code-block px-3 py-3" aria-busy="true">
        <div className="h-3 w-3/4 animate-pulse rounded bg-hover" />
        <div className="h-3 w-5/6 animate-pulse rounded bg-hover" />
        <div className="h-3 w-2/3 animate-pulse rounded bg-hover" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="border-t border-line bg-danger-soft/50 px-4 py-2.5 font-mono text-code-sm text-danger">
        {error}
      </div>
    );
  }

  if (!diff || diff.isBinary) {
    return (
      <div className="border-t border-line bg-code-block px-4 py-3 text-ui-sm text-subtle">
        {diff?.isBinary ? msg("二进制文件，无法显示行级 Diff") : msg("无行级差异")}
        {endMarker}
      </div>
    );
  }

  if (diff.hunks.length === 0) {
    return (
      <div className="border-t border-line bg-code-block px-4 py-3 text-ui-sm text-subtle">
        {msg("（无文本差异内容）")}
        {endMarker}
      </div>
    );
  }

  return (
    <div className="border-t border-line bg-code-block">
      {diff.hunks.map((hunk, idx) => {
        const fp = hunkFingerprints[idx] ?? `flat-hunk-${idx}`;
        const hunkRead =
          fileReadStatus !== "read" &&
          isHunkRead(readEntry, fp, {
            worktreeHash: entry.file.worktreeHash,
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
            prevHunk={idx > 0 ? diff.hunks[idx - 1] : null}
            filePath={entry.file.path}
            onJumpToLine={onJumpToLine}
            attributions={attributions}
            onJumpToTurn={onJumpToTurn}
            hunkRead={hunkRead}
          />
        );
      })}
      {diff.isTruncated && (
        <div className="border-t border-line bg-warn-soft/50 px-4 py-1.5 text-ui-xs text-warn">
          {msg("内容较长，已截断部分 Diff")}
        </div>
      )}
      {endMarker}
    </div>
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
  onJumpToFile: (workspaceRelPath: string, line?: number) => void;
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
  const [refreshVersion, setRefreshVersion] = useState(0);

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
    if (snapshot || entriesOverride) {
      setRefreshVersion((v) => v + 1);
    }
  }, [snapshot, entriesOverride]);

  useEffect(() => {
    if (searchOpen) {
      requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  }, [searchOpen]);

  useEffect(() => {
    if (!revealKey || revealSeq <= 0) return;
    setExpanded((prev) => ({ ...prev, [revealKey]: true }));
    setHighlightedKey(revealKey);
    requestAnimationFrame(() => {
      const el = rowRefs.current[revealKey];
      el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
    const timer = setTimeout(() => {
      setHighlightedKey((curr) => (curr === revealKey ? null : curr));
    }, 1800);
    return () => clearTimeout(timer);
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
      sessionKey
        ? summarizeReadProgress(
            filtered.map((entry) => ({
              workspaceRelPath: entry.file.workspaceRelPath || entry.file.path,
              worktreeHash: entry.file.worktreeHash,
            })),
            readEntriesMap,
          )
        : null,
    [sessionKey, filtered, readEntriesMap],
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
              ref={searchInputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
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
        {snapshotError ? (
          <div className="p-3 text-ui-sm text-danger">{snapshotError}</div>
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
              const readStatus = sessionKey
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
                  className={`${
                    isOpen
                      ? "helm-card my-1.5 overflow-hidden"
                      : "rounded-lg transition-colors"
                  } ${isHighlighted ? "ring-1 ring-inset ring-blue/40 bg-blue-soft/20" : ""}`}
                >
                  <div
                    data-test-file={isTestFile ? "true" : undefined}
                    className={`group/frow flex items-center gap-1 pr-2 transition-colors ${
                      isOpen
                        ? isTestFile
                          ? "sticky top-0 z-10 review-row-test"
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
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted opacity-0 transition-all hover:bg-hover hover:text-ink group-hover/frow:opacity-100"
                    >
                      {copiedKey === entry.key ? (
                        <IconCheck size={12.5} className="text-ok" />
                      ) : (
                        <IconCopy size={12} />
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        onJumpToFile(wsPath);
                      }}
                      title={msg("跳转到源文件")}
                      aria-label={msg("跳转到 {name}", { name: entry.fileName })}
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted opacity-0 transition-all hover:bg-hover hover:text-ink group-hover/frow:opacity-100"
                    >
                      <IconJumpToSource size={12.5} />
                    </button>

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
                      cwd={cwd}
                      entry={entry}
                      refreshVersion={refreshVersion}
                      scrollRootRef={scrollRootRef}
                      onJumpToLine={(line) => onJumpToFile(wsPath, line)}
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
