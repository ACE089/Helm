import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import {
  attributeFileToTurns,
  attributeHunkToTurns,
  buildRevertHunkPatch,
  computeDiffFingerprint,
  computeHunkFingerprints,
  getFileReadStatus,
  isHunkRead,
  normalizeReviewPath,
  summarizeReadProgress,
  useReviewStore,
  type HunkOverlapInfo,
  type HunkRevertRecord,
  type TurnAttribution,
  type TurnRecord,
} from "../review/store";
import { FileTypeBadge } from "./FileTypeBadge";
import {
  IconAlertTriangle,
  IconCheck,
  IconCheckCircle,
  IconChevronDown,
  IconChevronRight,
  IconCircle,
  IconCopy,
  IconFileDiff,
  IconJumpToSource,
  IconRefresh,
  IconSearch,
  IconUndo,
  IconX,
} from "./Icons";
import { highlightDiffHunkLines } from "./syntax-highlight";

const EMPTY_TURNS: TurnRecord[] = [];
const EMPTY_REVERTS: HunkRevertRecord[] = [];

export interface FlatReviewEntry {
  key: string;
  repo: RepoSummary;
  file: RepoFileChange;
  fileName: string;
  dirPath: string;
  additions: number;
  deletions: number;
  /** Optional custom diff loader (for AI-only, since-last-review, or historical turn diffs). */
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
        file: unstagedFile,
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
    const displayFull = file.workspaceRelPath || (repo.relPath && repo.relPath !== "." ? `${repo.relPath}/${file.path}` : file.path);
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
  onToggleHunkRead,
  canRevert,
  isConfirmingRevert,
  isReverting,
  overlapWarning,
  onStartRevert,
  onConfirmRevert,
  onCancelRevert,
}: {
  hunk: GitDiffHunk;
  prevHunk: GitDiffHunk | null;
  filePath: string;
  onJumpToLine?: (line: number) => void;
  attributions: TurnAttribution[];
  onJumpToTurn?: (attrib: TurnAttribution) => void;
  hunkRead: boolean;
  onToggleHunkRead?: () => void;
  canRevert: boolean;
  isConfirmingRevert: boolean;
  isReverting: boolean;
  overlapWarning: HunkOverlapInfo | null;
  onStartRevert?: () => void;
  onConfirmRevert?: () => void;
  onCancelRevert?: () => void;
}) {
  const highlighted = useMemo(
    () => highlightDiffHunkLines(hunk.lines, filePath),
    [hunk.lines, filePath],
  );

  const hiddenLines = useMemo(() => {
    if (!prevHunk) return hunk.newStart > 1 ? hunk.newStart - 1 : 0;
    const prevEnd = prevHunk.newStart + Math.max(0, prevHunk.newCount - 1);
    return Math.max(0, hunk.newStart - prevEnd - 1);
  }, [hunk.newStart, prevHunk]);

  const showHeaderStrip =
    attributions.length > 0 || canRevert || Boolean(onToggleHunkRead) || Boolean(hunk.sectionHeading);

  return (
    <div className={hunkRead ? "opacity-60 transition-opacity hover:opacity-95" : ""}>
      {hiddenLines > 0 && (
        <div className="flex items-center justify-center gap-2 border-y border-line/60 bg-surface/55 py-1 text-[11px] text-muted select-none">
          <span className="rounded-md border border-line/80 bg-canvas px-2 py-0.5 font-mono text-[10.5px] text-muted">
            +{hiddenLines} more lines
          </span>
        </div>
      )}

      {showHeaderStrip && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line/50 bg-surface/55 px-3 py-1 font-mono text-[10.5px]">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className="shrink-0 text-blue/90">
              @@ -{hunk.oldStart},{hunk.oldCount} +{hunk.newStart},{hunk.newCount} @@
            </span>
            {hunk.sectionHeading && (
              <span className="min-w-0 truncate text-subtle">{hunk.sectionHeading}</span>
            )}
            {attributions.length > 0 && (
              <span className="inline-flex shrink-0 items-center gap-0.5 font-sans">
                {attributions.slice(0, 2).map((attrib) => (
                  <button
                    key={attrib.turnKey}
                    type="button"
                    onClick={() => onJumpToTurn?.(attrib)}
                    title={
                      attrib.promptPreview
                        ? `第 ${attrib.turnIndex + 1} 轮：${attrib.promptPreview}（点击跳回对话）`
                        : `跳回第 ${attrib.turnIndex + 1} 轮`
                    }
                    className="inline-flex h-5 items-center rounded px-1.5 text-[10.5px] text-muted transition-colors hover:bg-blue-soft hover:text-blue"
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
                    onClick={onConfirmRevert}
                    className="inline-flex h-5 items-center rounded border border-danger/35 bg-danger/10 px-1.5 text-[10.5px] font-medium text-danger transition-colors hover:bg-danger/15"
                  >
                    {isReverting ? "回滚中…" : "确认回滚"}
                  </button>
                  <button
                    type="button"
                    disabled={isReverting}
                    onClick={onCancelRevert}
                    className="inline-flex h-5 items-center rounded px-1.5 text-[10.5px] text-muted transition-colors hover:bg-hover hover:text-ink"
                  >
                    取消
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  disabled={isReverting}
                  onClick={onStartRevert}
                  title="回滚此差异块"
                  className="inline-flex h-5 items-center gap-1 rounded px-1.5 text-[10.5px] text-muted transition-colors hover:bg-hover hover:text-danger"
                >
                  <IconUndo size={11} />
                  <span>回滚此块</span>
                </button>
              ))}

            {onToggleHunkRead && (
              <button
                type="button"
                onClick={onToggleHunkRead}
                aria-pressed={hunkRead}
                title={hunkRead ? "此块已读（点击标为未读）" : "标此块为已读"}
                aria-label={hunkRead ? "标此块为未读" : "标此块为已读"}
                className={`flex h-5 w-5 items-center justify-center rounded transition-colors hover:bg-hover ${
                  hunkRead ? "text-ok" : "text-muted hover:text-ink"
                }`}
              >
                {hunkRead ? <IconCheckCircle size={12} /> : <IconCircle size={12} />}
              </button>
            )}
          </div>
        </div>
      )}

      {isConfirmingRevert && overlapWarning?.hasOverlap && overlapWarning.warningText && (
        <div className="flex items-start gap-1.5 border-b border-warn/30 bg-warn/10 px-3 py-1.5 text-[11px] text-warn">
          <IconAlertTriangle size={12} className="mt-0.5 shrink-0" />
          <span className="min-w-0 flex-1 leading-[1.45]">{overlapWarning.warningText}</span>
        </div>
      )}

      <div className="hljs overflow-x-auto bg-canvas font-mono text-[11.5px] leading-[1.6]">
        <div className="w-max min-w-full">
          {hunk.lines.map((line, index) => {
            const html = highlighted?.[index];
            const isAdd = line.type === "add";
            const isDel = line.type === "del";
            const lineNum = line.newLine ?? line.oldLine ?? null;
            const rowBg = isAdd ? "bg-ok/12" : isDel ? "bg-danger/12" : "";

            return (
              <div key={index} className={`flex min-w-full ${rowBg}`}>
                <button
                  type="button"
                  disabled={!onJumpToLine || lineNum === null}
                  onClick={() => {
                    if (onJumpToLine && lineNum !== null) onJumpToLine(lineNum);
                  }}
                  title={onJumpToLine && lineNum !== null ? `跳转到第 ${lineNum} 行` : undefined}
                  className={`sticky left-0 z-[1] w-11 shrink-0 select-none pr-2.5 text-right text-[10.5px] tabular-nums text-subtle disabled:opacity-100 ${
                    isAdd
                      ? "bg-canvas [box-shadow:inset_0_0_0_9999px_color-mix(in_srgb,var(--ok)_12%,transparent)]"
                      : isDel
                        ? "bg-canvas [box-shadow:inset_0_0_0_9999px_color-mix(in_srgb,var(--danger)_12%,transparent)]"
                        : "bg-canvas"
                  } ${onJumpToLine && lineNum !== null ? "hover:text-blue" : ""}`}
                >
                  {lineNum ?? ""}
                </button>
                {html !== undefined && html !== null ? (
                  <span
                    className="flex-1 select-text whitespace-pre pr-4 pl-1.5 text-ink"
                    dangerouslySetInnerHTML={{ __html: html.length > 0 ? html : "\u200B" }}
                  />
                ) : (
                  <span className="flex-1 select-text whitespace-pre pr-4 pl-1.5 text-ink">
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
  onJumpToLine,
  sessionKey,
  readOnlySnapshot,
  onAfterMutate,
  onJumpToTurn,
}: {
  cwd: string;
  entry: FlatReviewEntry;
  refreshVersion: number;
  onJumpToLine: (line?: number) => void;
  sessionKey?: string;
  readOnlySnapshot?: boolean;
  onAfterMutate?: () => void;
  onJumpToTurn?: (attrib: TurnAttribution) => void;
}) {
  const { showToast } = useApp.getState();
  const [diff, setDiff] = useState<GitFileDiff | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [localReloadSeq, setLocalReloadSeq] = useState(0);
  const [confirmHunkIdx, setConfirmHunkIdx] = useState<number | null>(null);
  const [overlapWarning, setOverlapWarning] = useState<HunkOverlapInfo | null>(null);
  const [revertingIdx, setRevertingIdx] = useState<number | null>(null);
  const [undoing, setUndoing] = useState(false);

  const loadDiffRef = useRef(entry.loadDiff);
  loadDiffRef.current = entry.loadDiff;

  const normWsPath = useMemo(
    () => normalizeReviewPath(entry.file.workspaceRelPath || entry.file.path),
    [entry.file.workspaceRelPath, entry.file.path],
  );

  const sessionTurns =
    useReviewStore((s) => (sessionKey ? s.turnsBySession[sessionKey] : undefined)) ?? EMPTY_TURNS;
  const readEntry = useReviewStore((s) =>
    sessionKey ? s.readProgressBySession[sessionKey]?.[normWsPath] : undefined,
  );
  const allReverts =
    useReviewStore((s) => (sessionKey ? s.hunkRevertsBySession[sessionKey] : undefined)) ??
    EMPTY_REVERTS;
  const fileRevertStack = useMemo(
    () => allReverts.filter((r) => normalizeReviewPath(r.workspaceRelPath) === normWsPath),
    [allReverts, normWsPath],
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
    entry.additions,
    entry.deletions,
    entry.loadDiffKey,
    refreshVersion,
    localReloadSeq,
  ]);

  const hunkFingerprints = useMemo(
    () => (diff ? computeHunkFingerprints(diff.hunks) : []),
    [diff],
  );
  const diffFingerprint = useMemo(
    () => (diff ? computeDiffFingerprint(diff) : null),
    [diff],
  );

  const handleConfirmRevert = async (idx: number, hunk: GitDiffHunk) => {
    if (!sessionKey || revertingIdx !== null) return;
    setRevertingIdx(idx);
    try {
      const { result } = await useReviewStore.getState().revertHunk({
        sessionKey,
        cwd,
        repoRelPath: entry.repo.relPath,
        workspaceRelPath: normWsPath,
        hunk,
      });
      setConfirmHunkIdx(null);
      setOverlapWarning(null);
      if (result.ok) {
        showToast("已回滚该代码块", "info");
        setLocalReloadSeq((v) => v + 1);
        onAfterMutate?.();
      } else {
        showToast(result.message || "按块回滚失败", "error");
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setRevertingIdx(null);
    }
  };

  const handleUndoRevert = async () => {
    if (!sessionKey || undoing || fileRevertStack.length === 0) return;
    setUndoing(true);
    try {
      const { result } = await useReviewStore
        .getState()
        .undoLastHunkRevert(sessionKey, normWsPath);
      if (result.ok) {
        showToast("已撤销块回滚", "info");
        setLocalReloadSeq((v) => v + 1);
        onAfterMutate?.();
      } else {
        showToast(result.message || "撤销回滚失败", "error");
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setUndoing(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center gap-2 border-t border-line/50 bg-canvas px-4 py-3 text-[12px] text-muted">
        <span className="spinner !h-3 !w-3 !border-blue !border-t-transparent" />
        <span>加载 Diff…</span>
      </div>
    );
  }

  if (error) {
    return (
      <div className="border-t border-line/50 bg-danger/5 px-4 py-2.5 font-mono text-[11.5px] text-danger">
        {error}
      </div>
    );
  }

  if (!diff || diff.isBinary) {
    return (
      <div className="border-t border-line/50 bg-canvas px-4 py-2.5 text-[12px] text-subtle">
        {diff?.isBinary ? "二进制文件，无法显示行级 Diff" : "无行级差异"}
      </div>
    );
  }

  if (diff.hunks.length === 0) {
    return (
      <div className="border-t border-line/50 bg-canvas px-4 py-2.5 text-[12px] text-subtle">
        （无文本差异内容）
      </div>
    );
  }

  return (
    <div className="border-t border-line/50">
      {!readOnlySnapshot && fileRevertStack.length > 0 && (
        <div className="flex items-center justify-between gap-2 border-b border-line/50 bg-surface/40 px-3 py-1 text-[11px]">
          <span className="truncate text-muted">
            已回滚 {fileRevertStack.length} 个代码块
          </span>
          <button
            type="button"
            disabled={undoing}
            onClick={() => void handleUndoRevert()}
            className="inline-flex h-5 shrink-0 items-center gap-1 rounded px-1.5 font-medium text-blue transition-colors hover:bg-blue-soft"
          >
            <IconUndo size={11} />
            <span>撤销回滚</span>
          </button>
        </div>
      )}

      {diff.hunks.map((hunk, idx) => {
        const fp = hunkFingerprints[idx] ?? `flat-hunk-${idx}`;
        const hunkRead = isHunkRead(readEntry, fp, {
          worktreeHash: entry.file.worktreeHash,
          diffFingerprint,
        });
        const attributions =
          !readOnlySnapshot && sessionTurns.length > 0
            ? attributeHunkToTurns(normWsPath, hunk, sessionTurns)
            : [];
        const canRevert =
          Boolean(sessionKey) &&
          !readOnlySnapshot &&
          !entry.file.staged &&
          entry.file.status !== "deleted" &&
          buildRevertHunkPatch(hunk) !== null;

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
            onToggleHunkRead={
              sessionKey
                ? () =>
                    useReviewStore.getState().toggleHunkRead({
                      sessionKey,
                      workspaceRelPath: normWsPath,
                      hunkFingerprint: fp,
                      worktreeHash: entry.file.worktreeHash,
                      diffFingerprint,
                      allHunkFingerprints: hunkFingerprints,
                    })
                : undefined
            }
            canRevert={canRevert}
            isConfirmingRevert={confirmHunkIdx === idx}
            isReverting={revertingIdx === idx}
            overlapWarning={confirmHunkIdx === idx ? overlapWarning : null}
            onStartRevert={() => {
              if (!sessionKey) return;
              const overlap = useReviewStore.getState().checkHunkOverlap({
                sessionKey,
                workspaceRelPath: normWsPath,
                hunk,
              });
              setConfirmHunkIdx(idx);
              setOverlapWarning(overlap);
            }}
            onConfirmRevert={() => void handleConfirmRevert(idx, hunk)}
            onCancelRevert={() => {
              setConfirmHunkIdx(null);
              setOverlapWarning(null);
            }}
          />
        );
      })}
      {diff.isTruncated && (
        <div className="border-t border-line/50 bg-surface/50 px-4 py-1.5 text-[11px] text-subtle">
          内容较长，已截断部分 Diff
        </div>
      )}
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
  const searchInputRef = useRef<HTMLInputElement>(null);

  const entries = useMemo(
    () => (entriesOverride !== undefined && entriesOverride !== null ? entriesOverride : flattenSnapshotFiles(snapshot)),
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
    <div className="flex min-h-0 flex-1 flex-col bg-canvas">
      {/* Compact Header Bar */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line/70 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2 text-[12px]">
          <span className="font-medium text-ink">
            {filtered.length} 个文件
          </span>
          {(totals.additions > 0 || totals.deletions > 0) && (
            <span className="font-mono text-[11.5px] tabular-nums">
              <span className="text-ok">+{totals.additions}</span>{" "}
              <span className="text-danger">-{totals.deletions}</span>
            </span>
          )}
          {readSummary && readSummary.totalCount > 0 && (
            <span
              className="inline-flex items-center gap-1 font-mono text-[11px] text-muted"
              title={
                readSummary.updatedCount > 0
                  ? `${readSummary.updatedCount} 个已读文件有新改动`
                  : "文件已读进度"
              }
            >
              <span>
                已读 {readSummary.readCount}/{readSummary.totalCount}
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
            title="搜索变更文件"
            aria-label="搜索变更文件"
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
              title={allExpanded ? "全部折叠" : "全部展开"}
              aria-label={allExpanded ? "全部折叠" : "全部展开"}
              className="flex h-6 items-center justify-center rounded-md px-1.5 text-[11px] text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              {allExpanded ? "折叠全部" : "展开全部"}
            </button>
          )}
          <button
            type="button"
            disabled={refreshing || !cwd}
            onClick={onRefresh}
            title="刷新变更列表"
            aria-label="刷新变更列表"
            className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <IconRefresh size={13} className={refreshing ? "animate-spin" : ""} />
          </button>
        </div>
      </div>

      {searchOpen && (
        <div className="shrink-0 border-b border-line/60 px-3 py-1.5">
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
              placeholder="过滤文件名或路径…"
              className="h-7 w-full rounded-md border border-line bg-surface-2 pl-6.5 pr-6 text-[12px] text-ink placeholder:text-subtle focus:border-line-strong focus:outline-none"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                aria-label="清空过滤"
                className="absolute right-1.5 top-1/2 flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded text-subtle hover:text-ink"
              >
                <IconX size={11} />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Flat File Accordion Body */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {snapshotError ? (
          <div className="p-4 text-[12px] text-danger">{snapshotError}</div>
        ) : !snapshot && refreshing ? (
          <div className="flex items-center justify-center gap-2 py-12 text-[12.5px] text-muted">
            <span className="spinner" />
            <span>正在扫描变更文件…</span>
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 px-6 py-14 text-center">
            <IconFileDiff size={22} className="text-subtle" />
            <p className="text-[13px] text-muted">
              {query
                ? "没有匹配的变更文件"
                : emptyMessage || "当前工作区暂无未提交的改动"}
            </p>
            {!query && emptyAction ? (
              <button
                type="button"
                onClick={emptyAction.onClick}
                className="mt-1 rounded-md px-2.5 py-1 text-[12px] font-medium text-blue transition-colors hover:bg-blue-soft"
              >
                {emptyAction.label}
              </button>
            ) : !query && !emptyMessage && sessionFileCount > 0 ? (
              <button
                type="button"
                onClick={onSwitchToSession}
                className="mt-1 rounded-md px-2.5 py-1 text-[12px] font-medium text-blue transition-colors hover:bg-blue-soft"
              >
                查看本会话 ({sessionFileCount})
              </button>
            ) : null}
          </div>
        ) : (
          <div className="divide-y divide-line/60">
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
              const latestTurn = provenanceByKey.get(entry.key);

              return (
                <div
                  key={entry.key}
                  ref={(el) => {
                    rowRefs.current[entry.key] = el;
                  }}
                  className={isHighlighted ? "ring-1 ring-inset ring-blue/40 bg-blue-soft/20" : ""}
                >
                  <div
                    className={`group/frow flex items-center gap-1 pr-2 transition-colors ${
                      isOpen
                        ? "sticky top-0 z-10 border-b border-line/50 bg-canvas/95 backdrop-blur-xs"
                        : "hover:bg-hover/70"
                    } ${isRead && !isOpen ? "opacity-60 hover:opacity-95" : ""}`}
                  >
                    {sessionKey && (
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          useReviewStore.getState().toggleFileRead({
                            sessionKey,
                            workspaceRelPath: wsPath,
                            worktreeHash: entry.file.worktreeHash,
                          });
                        }}
                        aria-pressed={isRead}
                        title={
                          isRead
                            ? "已读（点击标为未读）"
                            : isUpdated
                              ? "文件已更新（点击重新标为已读）"
                              : "标为已读"
                        }
                        aria-label={isRead ? `标 ${entry.fileName} 为未读` : `标 ${entry.fileName} 为已读`}
                        className={`relative ml-2 flex h-5 w-5 shrink-0 items-center justify-center rounded transition-colors hover:bg-hover ${
                          isRead
                            ? "text-ok"
                            : isUpdated
                              ? "text-warn"
                              : "text-muted opacity-55 group-hover/frow:opacity-100 hover:text-ink"
                        }`}
                      >
                        {isRead ? <IconCheckCircle size={13} /> : <IconCircle size={13} />}
                        {isUpdated && (
                          <span className="absolute right-0 top-0 h-1.5 w-1.5 rounded-full bg-warn" />
                        )}
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => toggleRow(entry.key)}
                      aria-expanded={isOpen}
                      title={wsPath}
                      className={`flex min-w-0 flex-1 items-center gap-2 py-2 text-left ${
                        sessionKey ? "pl-1 pr-2" : "px-3"
                      }`}
                    >
                      <FileTypeBadge fileName={entry.fileName} />
                      <span className="shrink-0 text-[13px] font-medium text-ink">
                        {entry.fileName}
                      </span>
                      {isUpdated && (
                        <span className="shrink-0 rounded bg-warn/12 px-1 py-px text-[9.5px] font-medium text-warn">
                          已更新
                        </span>
                      )}
                      {entry.dirPath && (
                        <span className="min-w-0 flex-1 truncate text-[12px] text-muted">
                          {entry.dirPath}
                        </span>
                      )}
                      {!entry.dirPath && <span className="min-w-0 flex-1" />}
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
                            ? `第 ${latestTurn.turnIndex + 1} 轮：${latestTurn.promptPreview}（点击跳回对话）`
                            : `跳回第 ${latestTurn.turnIndex + 1} 轮`
                        }
                        className="inline-flex h-5 shrink-0 items-center rounded px-1.5 text-[10.5px] text-muted transition-colors hover:bg-blue-soft hover:text-blue"
                      >
                        第 {latestTurn.turnIndex + 1} 轮
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        void handleCopyPath(entry.key, wsPath);
                      }}
                      title={copiedKey === entry.key ? "已复制路径" : "复制文件路径"}
                      aria-label={`复制 ${entry.fileName} 路径`}
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted opacity-0 transition-all hover:bg-active hover:text-ink group-hover/frow:opacity-100"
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
                      title="跳转到源文件"
                      aria-label={`跳转到 ${entry.fileName}`}
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted opacity-0 transition-all hover:bg-active hover:text-ink group-hover/frow:opacity-100"
                    >
                      <IconJumpToSource size={12.5} />
                    </button>

                    <button
                      type="button"
                      onClick={() => toggleRow(entry.key)}
                      className="flex shrink-0 items-center gap-2 py-2 pl-1 text-right"
                    >
                      <span className="font-mono text-[12px] tabular-nums">
                        <span className="text-ok">+{entry.additions}</span>{" "}
                        <span className="text-danger">-{entry.deletions}</span>
                      </span>
                      <span className="text-muted">
                        {isOpen ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
                      </span>
                    </button>
                  </div>

                  {isOpen && (
                    <FlatFileDiffBody
                      cwd={cwd}
                      entry={entry}
                      refreshVersion={refreshVersion}
                      onJumpToLine={(line) => onJumpToFile(wsPath, line)}
                      sessionKey={sessionKey}
                      readOnlySnapshot={readOnlySnapshot}
                      onAfterMutate={onRefresh}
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
