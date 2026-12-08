import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isAbortError, useApp, type TabState } from "../app-store";
import { bridge } from "../bridge";
import type {
  GitFileDiff,
  GitFileStatus,
  RepoFileChange,
  RepoSummary,
  WorkspaceGitSnapshot,
} from "../bridge/types";
import {
  buildCommitMessagePrompt,
  DEFAULT_MAX_DIFF_FILES,
  DEFAULT_MAX_TOTAL_DIFF_CHARS,
  formatGitFileDiffSnippet,
  type CommitFileContext,
} from "../git/commit-message";
import { formatDisplayPath } from "../git/path-format";
import {
  extractChangedFiles,
  type ChangedFileSummary,
  type FileEditOperation,
} from "./ChangesDrawer";
import { GitDiffViewer } from "./GitDiffViewer";
import {
  IconAlertCircle,
  IconChevronDown,
  IconChevronRight,
  IconCloudDownload,
  IconCloudUpload,
  IconFileDiff,
  IconGitBranch,
  IconRefresh,
  IconSearch,
  IconSparkles,
  IconX,
} from "./Icons";

export interface ReviewPaneProps {
  tab: TabState;
  fullscreen: boolean;
  onRequestFullscreen?: () => void;
}

type ReviewMode = "git" | "session";

interface SelectedTarget {
  repoRelPath: string;
  filePath: string;
  staged: boolean;
}

interface UnifiedRepoFile {
  path: string;
  file: RepoFileChange;
  hasStaged: boolean;
  additions: number | null;
  deletions: number | null;
}

const WIDE_BREAKPOINT = 680;
const SESSION_DIFF_PREVIEW_LINES = 80;

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return String(err);
}

function statusLetter(status: GitFileStatus): string {
  switch (status) {
    case "added":
      return "A";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
    case "copied":
      return "C";
    case "untracked":
      return "U";
    case "conflicted":
      return "!";
    default:
      return "M";
  }
}

function statusColorClass(status: GitFileStatus): string {
  switch (status) {
    case "added":
    case "untracked":
      return "text-ok";
    case "deleted":
    case "conflicted":
      return "text-danger";
    default:
      return "text-warn";
  }
}

function sumNullableCounts(a: number | null, b: number | null): number | null {
  if (a === null && b === null) return null;
  return (a ?? 0) + (b ?? 0);
}

function mergeRepoFiles(repo: RepoSummary): UnifiedRepoFile[] {
  const byPath = new Map<string, UnifiedRepoFile>();

  for (const stagedFile of repo.staged) {
    byPath.set(stagedFile.path, {
      path: stagedFile.path,
      file: stagedFile,
      hasStaged: true,
      additions: stagedFile.additions,
      deletions: stagedFile.deletions,
    });
  }

  for (const unstagedFile of repo.unstaged) {
    const existing = byPath.get(unstagedFile.path);
    if (existing) {
      byPath.set(unstagedFile.path, {
        path: unstagedFile.path,
        file: unstagedFile,
        hasStaged: true,
        additions: sumNullableCounts(existing.additions, unstagedFile.additions),
        deletions: sumNullableCounts(existing.deletions, unstagedFile.deletions),
      });
    } else {
      byPath.set(unstagedFile.path, {
        path: unstagedFile.path,
        file: unstagedFile,
        hasStaged: false,
        additions: unstagedFile.additions,
        deletions: unstagedFile.deletions,
      });
    }
  }

  return [...byPath.values()];
}

function MasterCheckbox({
  checked,
  indeterminate,
  onChange,
  label,
}: {
  checked: boolean;
  indeterminate: boolean;
  onChange: () => void;
  label: string;
}) {
  const ref = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (ref.current) {
      ref.current.indeterminate = indeterminate;
    }
  }, [indeterminate]);

  return (
    <input
      ref={ref}
      type="checkbox"
      checked={checked}
      onChange={onChange}
      aria-label={label}
      className="h-3.5 w-3.5 shrink-0 cursor-pointer accent-blue"
    />
  );
}

function SessionOperationDiff({
  op,
  index,
  total,
}: {
  op: FileEditOperation;
  index: number;
  total: number;
}) {
  const [showAll, setShowAll] = useState(false);
  const truncated = !showAll && op.lines.length > SESSION_DIFF_PREVIEW_LINES;
  const visible = truncated ? op.lines.slice(0, SESSION_DIFF_PREVIEW_LINES) : op.lines;
  const isPending = op.status === "running" || op.status === "streaming";

  return (
    <div className={index > 0 ? "border-t border-line/70 pt-2" : ""}>
      {(total > 1 || op.toolName === "Write" || isPending) && (
        <div className="mb-1.5 flex items-center justify-between gap-2 font-mono text-[11px] text-muted">
          <div className="flex items-center gap-1.5">
            <span className="rounded bg-surface px-1.5 py-0.5 text-[10.5px] font-medium text-ink/85">
              {op.toolName}
            </span>
            {total > 1 && <span>#{index + 1}</span>}
            {isPending && (
              <span className="inline-flex items-center gap-1 text-blue">
                <span className="spinner !h-2 !w-2 !border-blue !border-t-transparent" />
                <span>执行中</span>
              </span>
            )}
          </div>
          <span>
            <span className="text-ok">+{op.added}</span>{" "}
            <span className="text-danger">−{op.removed}</span>
          </span>
        </div>
      )}

      {visible.length === 0 ? (
        <div className="font-mono text-[11.5px] text-subtle">
          {isPending ? "正在生成改动内容…" : "（无行级差异）"}
        </div>
      ) : (
        <pre className="max-h-72 overflow-auto rounded-[8px] border border-line/70 bg-canvas p-2 font-mono text-[11.5px] leading-[1.55] select-text">
          {visible.map((line, lineIdx) => (
            <div
              key={lineIdx}
              className={`min-h-[18px] whitespace-pre px-1 ${
                line.kind === "add"
                  ? "bg-ok/10 text-ok"
                  : "bg-danger/10 text-danger"
              }`}
            >
              {line.kind === "add" ? "+ " : "− "}
              {line.text}
            </div>
          ))}
        </pre>
      )}

      {truncated && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="mt-1.5 font-mono text-[11px] text-muted transition-colors hover:text-ink"
        >
          显示全部（{op.lines.length} 行）
        </button>
      )}
    </div>
  );
}

function SessionChangesView({
  files,
  compactJavaPaths,
}: {
  files: ChangedFileSummary[];
  compactJavaPaths: boolean;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const totals = useMemo(
    () =>
      files.reduce(
        (acc, file) => ({
          added: acc.added + file.added,
          removed: acc.removed + file.removed,
        }),
        { added: 0, removed: 0 },
      ),
    [files],
  );

  const isExpanded = (filePath: string, index: number) =>
    expanded[filePath] ?? (index === 0 && files.length <= 5);

  const toggleFile = (filePath: string, index: number) => {
    setExpanded((prev) => ({
      ...prev,
      [filePath]: !(prev[filePath] ?? (index === 0 && files.length <= 5)),
    }));
  };

  const allExpanded =
    files.length > 0 && files.every((file, index) => isExpanded(file.filePath, index));

  const toggleAll = () => {
    const next = !allExpanded;
    const map: Record<string, boolean> = {};
    for (const file of files) map[file.filePath] = next;
    setExpanded(map);
  };

  if (files.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
        <IconFileDiff size={22} className="text-subtle" />
        <p className="text-[13px] text-muted">本会话暂无文件改动</p>
        <p className="text-[11.5px] text-subtle">
          Edit、Write、MultiEdit 修改过的文件会汇总显示在这里
        </p>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line/60 px-3 py-1.5 text-[11.5px]">
        <span className="font-mono text-muted">
          {files.length} 个文件 ·{" "}
          <span className="text-ok">+{totals.added}</span>{" "}
          <span className="text-danger">−{totals.removed}</span>
        </span>
        {files.length > 1 && (
          <button
            type="button"
            onClick={toggleAll}
            className="rounded-md px-2 py-0.5 text-[11px] text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            {allExpanded ? "全部折叠" : "全部展开"}
          </button>
        )}
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-3 py-3">
        {files.map((file, index) => {
          const open = isExpanded(file.filePath, index);
          const formatted = formatDisplayPath(file.relPath, compactJavaPaths);

          return (
            <div
              key={file.filePath}
              className="rounded-[10px] border border-line bg-surface/50"
            >
              <button
                type="button"
                onClick={() => toggleFile(file.filePath, index)}
                title={file.filePath}
                className="flex w-full items-center gap-2 rounded-[10px] px-2.5 py-2 text-left transition-colors hover:bg-hover"
              >
                <span className="shrink-0 text-muted">
                  {open ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate font-mono text-[12.5px] font-medium text-ink">
                      {formatted.fileName}
                    </span>
                    {formatted.sourceTag && (
                      <span className="shrink-0 rounded border border-line bg-surface-2 px-1 py-px font-mono text-[9.5px] text-muted">
                        {formatted.sourceTag}
                      </span>
                    )}
                    {file.operations.length > 1 && (
                      <span className="shrink-0 rounded bg-surface-2 px-1 py-px font-mono text-[10px] text-muted">
                        ×{file.operations.length}
                      </span>
                    )}
                    {file.pending && (
                      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-blue-soft px-1.5 py-px text-[10px] font-medium text-blue">
                        <span className="spinner !h-2 !w-2 !border-blue !border-t-transparent" />
                        <span>修改中</span>
                      </span>
                    )}
                  </div>
                  {(formatted.moduleName || formatted.compactDir) && (
                    <div className="truncate font-mono text-[10.5px] text-subtle">
                      {formatted.moduleName ? `${formatted.moduleName} · ` : ""}
                      {formatted.compactDir}
                    </div>
                  )}
                </div>
                <span className="shrink-0 font-mono text-[11.5px]">
                  <span className="text-ok">+{file.added}</span>{" "}
                  <span className="text-danger">−{file.removed}</span>
                </span>
              </button>

              {open && (
                <div className="mx-2 mb-2 flex flex-col gap-2 rounded-[8px] border border-line/80 bg-surface-2 p-2">
                  {file.operations.map((op, opIdx) => (
                    <SessionOperationDiff
                      key={`${op.id}-${opIdx}`}
                      op={op}
                      index={opIdx}
                      total={file.operations.length}
                    />
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function FileChangeRow({
  item,
  compactJavaPaths,
  selected,
  checked,
  onSelect,
  onToggleCheck,
}: {
  item: UnifiedRepoFile;
  compactJavaPaths: boolean;
  selected: boolean;
  checked: boolean;
  onSelect: () => void;
  onToggleCheck: () => void;
}) {
  const { file, hasStaged, additions, deletions } = item;
  const formatted = useMemo(
    () => formatDisplayPath(file.path, compactJavaPaths),
    [file.path, compactJavaPaths],
  );

  return (
    <div
      className={`flex items-center gap-1.5 rounded-md px-2 py-1 transition-colors ${
        selected ? "bg-blue-soft/75 text-ink" : "hover:bg-hover"
      }`}
    >
      <input
        type="checkbox"
        checked={checked}
        onChange={onToggleCheck}
        onClick={(e) => e.stopPropagation()}
        aria-label={`选择提交 ${file.path}`}
        className="h-3.5 w-3.5 shrink-0 cursor-pointer accent-blue"
      />

      <button
        type="button"
        onClick={onSelect}
        title={file.workspaceRelPath}
        className="flex min-w-0 flex-1 items-center gap-2 text-left"
      >
        <span
          className={`w-3 shrink-0 text-center font-mono text-[11px] font-semibold ${statusColorClass(
            file.status,
          )}`}
        >
          {statusLetter(file.status)}
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1">
            <span className="truncate font-mono text-[12px] font-medium text-ink">
              {formatted.fileName}
            </span>
            {formatted.sourceTag && (
              <span className="shrink-0 rounded border border-line bg-surface-2 px-1 py-px font-mono text-[9.5px] leading-none text-muted">
                {formatted.sourceTag}
              </span>
            )}
            {hasStaged && (
              <span className="shrink-0 rounded border border-ok/30 bg-ok/10 px-1 py-px font-mono text-[9.5px] leading-none text-ok">
                已暂存
              </span>
            )}
          </div>
          {(formatted.moduleName || formatted.compactDir) && (
            <div className="truncate font-mono text-[10px] text-subtle">
              {formatted.moduleName ? `${formatted.moduleName} · ` : ""}
              {formatted.compactDir}
            </div>
          )}
        </div>

        {(additions !== null || deletions !== null) && (
          <span className="shrink-0 font-mono text-[10.5px]">
            {additions !== null && additions > 0 && (
              <span className="text-ok">+{additions}</span>
            )}
            {additions !== null &&
              additions > 0 &&
              deletions !== null &&
              deletions > 0 &&
              " "}
            {deletions !== null && deletions > 0 && (
              <span className="text-danger">−{deletions}</span>
            )}
          </span>
        )}
      </button>
    </div>
  );
}

export function ReviewPane({ tab, fullscreen, onRequestFullscreen }: ReviewPaneProps) {
  const compactJavaPaths = useApp((s) => s.workspace.reviewCompactJavaPaths);
  const guard = useApp((s) => s.guard);
  const canLaunch = Boolean(guard?.canLaunch);
  const { setReviewCompactJavaPaths, showToast, generateCommitMessage } = useApp.getState();

  const [mode, setMode] = useState<ReviewMode>("git");
  const [panelWidth, setPanelWidth] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);

  const [snapshot, setSnapshot] = useState<WorkspaceGitSnapshot | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [onlyChangedRepos, setOnlyChangedRepos] = useState(false);
  const [collapsedRepos, setCollapsedRepos] = useState<Record<string, boolean>>({});
  const [uncheckedByRepo, setUncheckedByRepo] = useState<
    Record<string, Record<string, boolean>>
  >({});

  const [selected, setSelected] = useState<SelectedTarget | null>(null);
  const [compactShowDiff, setCompactShowDiff] = useState(false);

  const [commitDrafts, setCommitDrafts] = useState<Record<string, string>>({});
  const [busyRepo, setBusyRepo] = useState<string | null>(null);
  const [generatingRepos, setGeneratingRepos] = useState<Record<string, boolean>>({});

  const inFlightRef = useRef(false);
  const pendingRefreshRef = useRef(false);
  const activeCwdRef = useRef(tab.cwd);
  activeCwdRef.current = tab.cwd;
  const genControllersRef = useRef<Map<string, AbortController>>(new Map());
  const genSeqRef = useRef<Map<string, number>>(new Map());
  const commitTextareaRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});

  const cancelCommitMessageGen = useCallback(
    (repoRelPath: string, notifyUser = false) => {
      const existing = genControllersRef.current.get(repoRelPath);
      if (!existing) return;
      genSeqRef.current.set(repoRelPath, (genSeqRef.current.get(repoRelPath) ?? 0) + 1);
      genControllersRef.current.delete(repoRelPath);
      existing.abort();
      setGeneratingRepos((prev) => {
        if (!prev[repoRelPath]) return prev;
        const next = { ...prev };
        delete next[repoRelPath];
        return next;
      });
      if (notifyUser) {
        showToast("已取消生成提交信息", "info");
      }
    },
    [showToast],
  );

  const cancelAllCommitMessageGens = useCallback(() => {
    for (const [repoRelPath, controller] of genControllersRef.current.entries()) {
      genSeqRef.current.set(repoRelPath, (genSeqRef.current.get(repoRelPath) ?? 0) + 1);
      controller.abort();
    }
    genControllersRef.current.clear();
    setGeneratingRepos({});
  }, []);

  const sessionFiles = useMemo(
    () => extractChangedFiles(tab.chat.items, tab.cwd),
    [tab.chat.items, tab.cwd],
  );

  // Measure pane width for responsive split vs stacked view.
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;

    const update = (width: number) => {
      const next = Math.round(width);
      if (next > 0) setPanelWidth(next);
    };

    update(el.getBoundingClientRect().width);

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        update(entry.contentRect.width);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const isWide = panelWidth >= WIDE_BREAKPOINT;

  const refreshGit = useCallback(async () => {
    const targetCwd = activeCwdRef.current;
    if (!targetCwd) {
      setSnapshot(null);
      setSnapshotError(null);
      return;
    }
    if (inFlightRef.current) {
      pendingRefreshRef.current = true;
      return;
    }

    inFlightRef.current = true;
    setRefreshing(true);
    try {
      const data = await bridge.gitWorkspaceSnapshot(targetCwd);
      if (activeCwdRef.current === targetCwd) {
        setSnapshot(data);
        setSnapshotError(null);
      }
    } catch (err) {
      if (activeCwdRef.current === targetCwd) {
        setSnapshotError(formatError(err));
      }
    } finally {
      inFlightRef.current = false;
      setRefreshing(false);
      if (pendingRefreshRef.current) {
        pendingRefreshRef.current = false;
        void refreshGit();
      }
    }
  }, []);

  // Refresh on mount / tab.cwd change and cancel any stale commit-message generation.
  useEffect(() => {
    cancelAllCommitMessageGens();
    setSelected(null);
    setCompactShowDiff(false);
    setUncheckedByRepo({});
    void refreshGit();
  }, [tab.cwd, refreshGit, cancelAllCommitMessageGens]);

  // Ensure in-flight ephemeral commit-message sessions are torn down on unmount.
  useEffect(() => () => cancelAllCommitMessageGens(), [cancelAllCommitMessageGens]);

  // Refresh when chat status transitions out of running/starting or a turn ends.
  const prevStatusRef = useRef(tab.chat.status);
  const turnEndCount = useMemo(
    () => tab.chat.items.filter((item) => item.kind === "turn_end").length,
    [tab.chat.items],
  );
  const prevTurnEndRef = useRef(turnEndCount);

  useEffect(() => {
    const prevStatus = prevStatusRef.current;
    const prevTurnEnd = prevTurnEndRef.current;
    prevStatusRef.current = tab.chat.status;
    prevTurnEndRef.current = turnEndCount;

    const wasRunning = prevStatus === "running" || prevStatus === "starting";
    const isNowIdle = tab.chat.status !== "running" && tab.chat.status !== "starting";

    if ((wasRunning && isNowIdle) || turnEndCount > prevTurnEnd) {
      void refreshGit();
    }
  }, [tab.chat.status, turnEndCount, refreshGit]);

  // Refresh on window focus.
  useEffect(() => {
    const onFocus = () => {
      void refreshGit();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshGit]);

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const repoEntries = useMemo(() => {
    const repos = snapshot?.repos ?? [];
    return repos
      .filter((repo) => (!onlyChangedRepos ? true : repo.totalChanged > 0))
      .map((repo) => {
        const allFiles = mergeRepoFiles(repo);
        if (!normalizedQuery) {
          return { repo, allFiles, visibleFiles: allFiles };
        }
        const repoMatches =
          repo.name.toLowerCase().includes(normalizedQuery) ||
          repo.branch.toLowerCase().includes(normalizedQuery);
        const visibleFiles = repoMatches
          ? allFiles
          : allFiles.filter((item) => item.path.toLowerCase().includes(normalizedQuery));
        return { repo, allFiles, visibleFiles };
      })
      .filter(({ repo, visibleFiles }) => {
        if (!normalizedQuery) return true;
        return (
          repo.name.toLowerCase().includes(normalizedQuery) ||
          repo.branch.toLowerCase().includes(normalizedQuery) ||
          visibleFiles.length > 0
        );
      });
  }, [snapshot, onlyChangedRepos, normalizedQuery]);

  const selectedTarget = useMemo<{ repo: RepoSummary; file: RepoFileChange } | null>(() => {
    if (!snapshot) return null;

    if (selected) {
      const repo = snapshot.repos.find((r) => r.relPath === selected.repoRelPath);
      if (repo) {
        const primary = selected.staged ? repo.staged : repo.unstaged;
        const exact = primary.find((f) => f.path === selected.filePath);
        if (exact) return { repo, file: exact };
        const fallback =
          repo.unstaged.find((f) => f.path === selected.filePath) ??
          repo.staged.find((f) => f.path === selected.filePath);
        if (fallback) return { repo, file: fallback };
      }
    }

    if (isWide) {
      for (const repo of snapshot.repos) {
        const merged = mergeRepoFiles(repo);
        if (merged[0]) return { repo, file: merged[0].file };
      }
    }

    return null;
  }, [snapshot, selected, isWide]);

  useEffect(() => {
    if (!isWide && compactShowDiff && selectedTarget === null) {
      setCompactShowDiff(false);
    }
  }, [isWide, compactShowDiff, selectedTarget]);

  const isFileChecked = useCallback(
    (repoRelPath: string, filePath: string) =>
      !(uncheckedByRepo[repoRelPath]?.[filePath] === true),
    [uncheckedByRepo],
  );

  const toggleFileChecked = useCallback((repoRelPath: string, filePath: string) => {
    setUncheckedByRepo((prev) => {
      const repoMap = { ...(prev[repoRelPath] ?? {}) };
      if (repoMap[filePath]) {
        delete repoMap[filePath];
      } else {
        repoMap[filePath] = true;
      }
      return { ...prev, [repoRelPath]: repoMap };
    });
  }, []);

  const toggleRepoFilesChecked = useCallback(
    (repoRelPath: string, files: UnifiedRepoFile[]) => {
      if (files.length === 0) return;
      setUncheckedByRepo((prev) => {
        const repoMap = { ...(prev[repoRelPath] ?? {}) };
        const allChecked = files.every((item) => !repoMap[item.path]);
        if (allChecked) {
          for (const item of files) repoMap[item.path] = true;
        } else {
          for (const item of files) delete repoMap[item.path];
        }
        return { ...prev, [repoRelPath]: repoMap };
      });
    },
    [],
  );

  const toggleRepoCollapse = (repoRelPath: string) => {
    setCollapsedRepos((prev) => ({ ...prev, [repoRelPath]: !prev[repoRelPath] }));
  };

  const handleSelectFile = (repo: RepoSummary, file: RepoFileChange) => {
    setSelected({
      repoRelPath: repo.relPath,
      filePath: file.path,
      staged: file.staged,
    });
    if (!isWide) {
      setCompactShowDiff(true);
    }
  };

  const handleGenerateCommitMessage = async (
    repo: RepoSummary,
    checkedFiles: UnifiedRepoFile[],
  ) => {
    const requestCwd = tab.cwd;
    if (!requestCwd || checkedFiles.length === 0 || busyRepo === repo.relPath) return;

    const latestGuard = useApp.getState().guard;
    if (!latestGuard?.canLaunch) {
      showToast(
        latestGuard?.reachable
          ? "Guard 闸门未开放，无法生成提交信息"
          : "ClaudeGuard 未连接，无法生成提交信息",
        "warn",
      );
      return;
    }

    cancelCommitMessageGen(repo.relPath, false);

    const controller = new AbortController();
    const seq = (genSeqRef.current.get(repo.relPath) ?? 0) + 1;
    genSeqRef.current.set(repo.relPath, seq);
    genControllersRef.current.set(repo.relPath, controller);
    setGeneratingRepos((prev) => ({ ...prev, [repo.relPath]: true }));

    const isStale = () =>
      controller.signal.aborted ||
      activeCwdRef.current !== requestCwd ||
      genSeqRef.current.get(repo.relPath) !== seq;

    try {
      const stagedByPath = new Map(repo.staged.map((f) => [f.path, f]));
      const unstagedByPath = new Map(repo.unstaged.map((f) => [f.path, f]));

      const fileContexts: CommitFileContext[] = checkedFiles.map((item) => {
        const stagedChange = stagedByPath.get(item.path);
        const unstagedChange = unstagedByPath.get(item.path);
        return {
          path: item.path,
          oldPath: stagedChange?.oldPath ?? unstagedChange?.oldPath ?? item.file.oldPath ?? null,
          status: item.file.status,
          hasStaged: Boolean(stagedChange),
          hasUnstaged: Boolean(unstagedChange),
          additions: item.additions,
          deletions: item.deletions,
        };
      });

      const maxFetchBudget = Math.ceil(DEFAULT_MAX_TOTAL_DIFF_CHARS * 1.25);
      const fetchLimit = Math.min(fileContexts.length, DEFAULT_MAX_DIFF_FILES);
      const batchSize = 6;
      let collectedDiffChars = 0;

      for (
        let start = 0;
        start < fetchLimit && collectedDiffChars < maxFetchBudget;
        start += batchSize
      ) {
        if (isStale()) return;
        const batchIndices: number[] = [];
        for (let i = start; i < Math.min(start + batchSize, fetchLimit); i += 1) {
          batchIndices.push(i);
        }

        const batchResults = await Promise.all(
          batchIndices.map(async (idx) => {
            const ctx = fileContexts[idx];
            const stagedChange = stagedByPath.get(ctx.path);
            const unstagedChange = unstagedByPath.get(ctx.path);
            const parts: { label?: string; diff: GitFileDiff }[] = [];

            if (stagedChange) {
              try {
                const diff = await bridge.gitFileDiff(
                  requestCwd,
                  repo.relPath,
                  ctx.path,
                  true,
                  false,
                );
                parts.push({ label: unstagedChange ? "[staged]" : undefined, diff });
              } catch {
                // keep file in summary list even if diff read fails
              }
            }
            if (unstagedChange) {
              try {
                const diff = await bridge.gitFileDiff(
                  requestCwd,
                  repo.relPath,
                  ctx.path,
                  false,
                  unstagedChange.status === "untracked",
                );
                parts.push({ label: stagedChange ? "[unstaged]" : undefined, diff });
              } catch {
                // keep file in summary list even if diff read fails
              }
            }

            const snippetParts = parts
              .map(({ label, diff }) => {
                const snippet = formatGitFileDiffSnippet(diff);
                if (!snippet) return "";
                return label ? `${label}\n${snippet}` : snippet;
              })
              .filter(Boolean);

            return {
              idx,
              diffSnippet: snippetParts.join("\n\n"),
              isBinary: parts.some(({ diff }) => diff.isBinary),
              isTruncated: parts.some(({ diff }) => diff.isTruncated),
            };
          }),
        );

        for (const res of batchResults) {
          const target = fileContexts[res.idx];
          if (res.diffSnippet) {
            target.diffSnippet = res.diffSnippet;
            collectedDiffChars += res.diffSnippet.length;
          }
          if (res.isBinary) target.isBinary = true;
          if (res.isTruncated) target.isTruncated = true;
        }
      }

      if (isStale()) return;

      const prompt = buildCommitMessagePrompt({
        repoName: repo.name,
        branch: repo.branch,
        files: fileContexts,
      });

      const generated = await generateCommitMessage({
        cwd: repo.absPath || requestCwd,
        prompt,
        model: tab.model,
        tabId: tab.id,
        signal: controller.signal,
      });

      if (isStale()) return;

      setCommitDrafts((prev) => ({
        ...prev,
        [repo.relPath]: generated,
      }));

      requestAnimationFrame(() => {
        const textarea = commitTextareaRefs.current[repo.relPath];
        if (!textarea) return;
        textarea.focus();
        const len = textarea.value.length;
        textarea.setSelectionRange(len, len);
      });
    } catch (err) {
      if (isStale() || isAbortError(err)) return;
      showToast(`生成提交信息失败：${formatError(err)}`, "error");
    } finally {
      if (genSeqRef.current.get(repo.relPath) === seq) {
        genControllersRef.current.delete(repo.relPath);
        setGeneratingRepos((prev) => {
          if (!prev[repo.relPath]) return prev;
          const next = { ...prev };
          delete next[repo.relPath];
          return next;
        });
      }
    }
  };

  const runCommit = async (
    repo: RepoSummary,
    checkedPaths: string[],
    andPush: boolean,
  ) => {
    const message = (commitDrafts[repo.relPath] ?? "").trim();
    if (!tab.cwd || !message || checkedPaths.length === 0 || busyRepo) return;
    cancelCommitMessageGen(repo.relPath, false);
    setBusyRepo(repo.relPath);
    try {
      const res = await bridge.gitCommit(
        tab.cwd,
        repo.relPath,
        message,
        false,
        checkedPaths,
      );
      if (!res.ok) {
        showToast(res.message, "error");
        return;
      }

      showToast(res.message, "info");
      setCommitDrafts((prev) => ({ ...prev, [repo.relPath]: "" }));
      setUncheckedByRepo((prev) => {
        const repoMap = prev[repo.relPath];
        if (!repoMap) return prev;
        const nextRepoMap = { ...repoMap };
        for (const p of checkedPaths) delete nextRepoMap[p];
        return { ...prev, [repo.relPath]: nextRepoMap };
      });

      if (andPush) {
        const pushRes = await bridge.gitSync(tab.cwd, repo.relPath, "push");
        if (pushRes.ok) {
          showToast(pushRes.output || "推送成功", "info");
        } else {
          showToast(pushRes.output || "推送失败", "error");
        }
      }

      await refreshGit();
    } catch (err) {
      showToast(formatError(err), "error");
    } finally {
      setBusyRepo(null);
    }
  };

  const runSync = async (repo: RepoSummary, action: "pull" | "push") => {
    if (!tab.cwd || busyRepo) return;
    setBusyRepo(repo.relPath);
    try {
      const res = await bridge.gitSync(tab.cwd, repo.relPath, action);
      if (res.ok) {
        showToast(res.output || `${action} 成功`, "info");
        await refreshGit();
      } else {
        showToast(res.output || `${action} 失败`, "error");
      }
    } catch (err) {
      showToast(formatError(err), "error");
    } finally {
      setBusyRepo(null);
    }
  };

  const renderGitTree = () => (
    <div
      className={`flex min-h-0 flex-col bg-canvas ${
        isWide ? "w-[300px] shrink-0 border-r border-line" : "flex-1"
      }`}
    >
      {/* Git Toolbar */}
      <div className="shrink-0 border-b border-line/70 px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5 font-mono text-[11.5px] text-muted">
            <IconGitBranch size={13} className="shrink-0 text-blue" />
            <span className="truncate font-medium text-ink">
              {snapshot ? `${snapshot.repos.length} 个仓库` : "Git 仓库"}
            </span>
            {snapshot && snapshot.totalChangedFiles > 0 && (
              <span className="shrink-0 text-subtle">
                · {snapshot.totalChangedFiles} 变更
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {snapshot && (snapshot.totalAdditions > 0 || snapshot.totalDeletions > 0) && (
              <span className="mr-1 font-mono text-[11px]">
                {snapshot.totalAdditions > 0 && (
                  <span className="text-ok">+{snapshot.totalAdditions}</span>
                )}
                {snapshot.totalAdditions > 0 && snapshot.totalDeletions > 0 && " "}
                {snapshot.totalDeletions > 0 && (
                  <span className="text-danger">−{snapshot.totalDeletions}</span>
                )}
              </span>
            )}
            <button
              type="button"
              disabled={refreshing || !tab.cwd}
              onClick={() => void refreshGit()}
              title="刷新 Git 状态"
              aria-label="刷新 Git 状态"
              className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconRefresh size={13} className={refreshing ? "animate-spin" : ""} />
            </button>
          </div>
        </div>

        {/* Search + Filter toggles */}
        <div className="mt-2 flex items-center gap-1.5">
          <div className="relative min-w-0 flex-1">
            <IconSearch
              size={12}
              className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-subtle"
            />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="过滤文件 / 类名 / 仓库…"
              className="h-7 w-full rounded-md border border-line bg-surface-2 pl-6.5 pr-6 text-[11.5px] text-ink placeholder:text-subtle focus:border-line-strong focus:outline-none"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                aria-label="清空搜索"
                className="absolute right-1.5 top-1/2 flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded text-subtle hover:text-ink"
              >
                <IconX size={11} />
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => setOnlyChangedRepos((v) => !v)}
            aria-pressed={onlyChangedRepos}
            title="仅显示有变更的仓库"
            className={`h-7 shrink-0 rounded-md border px-2 text-[11px] font-medium transition-colors ${
              onlyChangedRepos
                ? "border-blue/35 bg-blue-soft text-blue"
                : "border-line bg-surface-2 text-muted hover:bg-hover hover:text-ink"
            }`}
          >
            仅变更
          </button>

          <button
            type="button"
            onClick={() => setReviewCompactJavaPaths(!compactJavaPaths)}
            aria-pressed={compactJavaPaths}
            title="折叠 Java/Maven 包路径"
            className={`h-7 shrink-0 rounded-md border px-2 text-[11px] font-medium transition-colors ${
              compactJavaPaths
                ? "border-blue/35 bg-blue-soft text-blue"
                : "border-line bg-surface-2 text-muted hover:bg-hover hover:text-ink"
            }`}
          >
            Java 路径
          </button>
        </div>
      </div>

      {/* Repo Cards List */}
      <div className="min-h-0 flex-1 overflow-y-auto px-2.5 py-2.5">
        {!tab.cwd ? (
          <div className="flex h-40 flex-col items-center justify-center gap-1.5 px-4 text-center">
            <IconGitBranch size={20} className="text-subtle" />
            <span className="text-[12.5px] text-muted">请先选择工作区文件夹</span>
          </div>
        ) : snapshotError ? (
          <div className="flex items-start gap-2 rounded-lg border border-danger/30 bg-danger/10 p-2.5 text-[12px] text-danger">
            <IconAlertCircle size={14} className="mt-0.5 shrink-0" />
            <span className="min-w-0 break-words">扫描仓库失败：{snapshotError}</span>
          </div>
        ) : !snapshot ? (
          <div className="flex h-32 items-center justify-center gap-2 text-[12px] text-muted">
            <span className="spinner !h-3.5 !w-3.5" />
            <span>正在扫描工作区仓库…</span>
          </div>
        ) : repoEntries.length === 0 ? (
          <div className="flex h-40 flex-col items-center justify-center gap-1.5 px-4 text-center text-[12px] text-muted">
            <IconGitBranch size={20} className="text-subtle" />
            <span>
              {snapshot.repos.length === 0
                ? "当前目录及子目录中未检测到 Git 仓库。"
                : "没有匹配的仓库或文件变更。"}
            </span>
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {repoEntries.map(({ repo, allFiles, visibleFiles }) => {
              const isCollapsed = collapsedRepos[repo.relPath] === true;
              const commitMsg = commitDrafts[repo.relPath] ?? "";
              const isRepoBusy = busyRepo === repo.relPath;
              const isGeneratingRepo = generatingRepos[repo.relPath] === true;
              const checkedFiles = allFiles.filter((item) =>
                isFileChecked(repo.relPath, item.path),
              );
              const checkedPaths = checkedFiles.map((item) => item.path);
              const checkedCount = checkedFiles.length;
              const generateDisabled =
                !isGeneratingRepo && (isRepoBusy || checkedCount === 0 || !canLaunch);
              const generateTitle = isGeneratingRepo
                ? "点击取消生成"
                : isRepoBusy
                  ? "正在提交或同步，请稍候"
                  : checkedCount === 0
                    ? "请先勾选至少一个变更文件"
                    : !canLaunch
                      ? guard?.reachable
                        ? "ClaudeGuard 闸门未开放，暂不可用"
                        : "ClaudeGuard 未连接，暂不可用"
                      : "使用临时后台会话根据已选变更生成提交信息";
              const textareaRows = Math.min(5, Math.max(2, commitMsg.split("\n").length));
              const allVisibleChecked =
                visibleFiles.length > 0 &&
                visibleFiles.every((item) => isFileChecked(repo.relPath, item.path));
              const someVisibleChecked = visibleFiles.some((item) =>
                isFileChecked(repo.relPath, item.path),
              );

              return (
                <div
                  key={repo.relPath}
                  className="rounded-[10px] border border-line bg-surface/50"
                >
                  {/* Repo Header */}
                  <div className="flex items-center justify-between gap-1.5 px-2 py-2">
                    <button
                      type="button"
                      onClick={() => toggleRepoCollapse(repo.relPath)}
                      className="flex min-w-0 flex-1 items-start gap-1.5 text-left"
                    >
                      <span className="mt-0.5 shrink-0 text-muted">
                        {isCollapsed ? (
                          <IconChevronRight size={13} />
                        ) : (
                          <IconChevronDown size={13} />
                        )}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[12.5px] font-semibold text-ink">
                            {repo.name}
                          </span>
                          {allFiles.length > 0 ? (
                            <span className="shrink-0 rounded-full bg-blue-soft px-1.5 py-px font-mono text-[10px] font-medium text-blue">
                              {allFiles.length}
                            </span>
                          ) : (
                            <span className="shrink-0 font-mono text-[10px] text-subtle">
                              clean
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[10.5px] text-muted">
                          <IconGitBranch size={10} className="shrink-0 text-subtle" />
                          <span className="truncate">
                            {repo.detached ? `detached@${repo.branch}` : repo.branch}
                          </span>
                        </div>
                      </div>
                    </button>

                    {/* Borderless Pull & Push Actions */}
                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        disabled={isRepoBusy}
                        onClick={() => void runSync(repo, "pull")}
                        title="拉取远程更新 (git pull --ff-only)"
                        aria-label={`拉取 ${repo.name}`}
                        className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-muted transition-colors hover:bg-hover hover:text-ink"
                      >
                        <IconCloudDownload size={12.5} />
                        <span>拉取</span>
                        {repo.behind > 0 && (
                          <span className="font-mono text-[10px] text-warn">
                            ↓{repo.behind}
                          </span>
                        )}
                      </button>
                      <button
                        type="button"
                        disabled={isRepoBusy}
                        onClick={() => void runSync(repo, "push")}
                        title="推送到远程 (git push)"
                        aria-label={`推送 ${repo.name}`}
                        className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-muted transition-colors hover:bg-hover hover:text-ink"
                      >
                        <IconCloudUpload size={12.5} />
                        <span>推送</span>
                        {repo.ahead > 0 && (
                          <span className="font-mono text-[10px] text-ok">
                            ↑{repo.ahead}
                          </span>
                        )}
                      </button>
                    </div>
                  </div>

                  {repo.error && (
                    <div className="border-t border-danger/25 bg-danger/10 px-2.5 py-1.5 font-mono text-[11px] text-danger">
                      {repo.error}
                    </div>
                  )}

                  {/* Unified Deduplicated File Checklist */}
                  {!isCollapsed && allFiles.length > 0 && (
                    <>
                      {visibleFiles.length > 0 && (
                        <div className="border-t border-line/60 px-1.5 py-2">
                          <div className="mb-1 flex items-center gap-2 px-2 py-0.5">
                            <MasterCheckbox
                              checked={allVisibleChecked}
                              indeterminate={someVisibleChecked && !allVisibleChecked}
                              onChange={() =>
                                toggleRepoFilesChecked(repo.relPath, visibleFiles)
                              }
                              label={`全选 ${repo.name} 变更文件`}
                            />
                            <span className="font-mono text-[10.5px] font-medium text-muted">
                              变更文件（已选 {checkedCount}/{allFiles.length}）
                            </span>
                          </div>

                          <div className="flex flex-col gap-0.5">
                            {visibleFiles.map((item) => (
                              <FileChangeRow
                                key={item.path}
                                item={item}
                                compactJavaPaths={compactJavaPaths}
                                selected={
                                  selectedTarget?.repo.relPath === repo.relPath &&
                                  selectedTarget?.file.path === item.path
                                }
                                checked={isFileChecked(repo.relPath, item.path)}
                                onSelect={() => handleSelectFile(repo, item.file)}
                                onToggleCheck={() =>
                                  toggleFileChecked(repo.relPath, item.path)
                                }
                              />
                            ))}
                          </div>
                        </div>
                      )}

                      {/* Always-visible Commit Footer */}
                      <div className="border-t border-line/60 bg-surface-2/50 px-2.5 py-2">
                        <div className="mb-1 flex items-center justify-between gap-2">
                          <span className="text-[10.5px] font-medium text-muted">
                            提交信息
                          </span>
                          <button
                            type="button"
                            disabled={generateDisabled}
                            onClick={() => {
                              if (isGeneratingRepo) {
                                cancelCommitMessageGen(repo.relPath, true);
                              } else {
                                void handleGenerateCommitMessage(repo, checkedFiles);
                              }
                            }}
                            title={generateTitle}
                            aria-label={
                              isGeneratingRepo
                                ? `取消生成 ${repo.name} 提交信息`
                                : `AI 生成 ${repo.name} 提交信息`
                            }
                            className={`-mr-1 inline-flex h-5 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] transition-colors ${
                              isGeneratingRepo
                                ? "text-blue hover:bg-hover hover:text-ink"
                                : "text-muted hover:bg-hover hover:text-ink"
                            }`}
                          >
                            {isGeneratingRepo ? (
                              <>
                                <span className="spinner !h-2.5 !w-2.5 !border-blue !border-t-transparent" />
                                <span>生成中…</span>
                              </>
                            ) : (
                              <>
                                <IconSparkles size={11.5} />
                                <span>AI 生成</span>
                              </>
                            )}
                          </button>
                        </div>
                        <textarea
                          ref={(el) => {
                            if (el) {
                              commitTextareaRefs.current[repo.relPath] = el;
                            } else {
                              delete commitTextareaRefs.current[repo.relPath];
                            }
                          }}
                          rows={textareaRows}
                          value={commitMsg}
                          onChange={(e) =>
                            setCommitDrafts((prev) => ({
                              ...prev,
                              [repo.relPath]: e.target.value,
                            }))
                          }
                          onKeyDown={(e) => {
                            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                              e.preventDefault();
                              void runCommit(repo, checkedPaths, false);
                            }
                          }}
                          placeholder="输入提交信息（⌘+Enter 提交）…"
                          className="w-full resize-none rounded-md border border-line bg-canvas px-2 py-1.5 text-[11.5px] text-ink placeholder:text-subtle focus:border-line-strong focus:outline-none"
                        />
                        <div className="mt-1.5 flex items-center justify-between gap-2">
                          <span className="font-mono text-[10.5px] text-muted">
                            已选 {checkedCount}/{allFiles.length} 个文件
                          </span>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              disabled={
                                isRepoBusy || checkedCount === 0 || !commitMsg.trim()
                              }
                              onClick={() => void runCommit(repo, checkedPaths, false)}
                              className="h-6 rounded-md bg-accent px-2.5 text-[11px] font-medium text-accent-ink transition-opacity hover:opacity-90"
                            >
                              {isRepoBusy ? "处理中…" : `提交 (${checkedCount})`}
                            </button>
                            <button
                              type="button"
                              disabled={
                                isRepoBusy || checkedCount === 0 || !commitMsg.trim()
                              }
                              onClick={() => void runCommit(repo, checkedPaths, true)}
                              className="h-6 rounded-md border border-line bg-surface-2 px-2 text-[11px] font-medium text-ink transition-colors hover:bg-hover"
                            >
                              提交并推送
                            </button>
                          </div>
                        </div>
                      </div>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );

  const showCompactDiff = !isWide && compactShowDiff && selectedTarget !== null;

  return (
    <div ref={rootRef} className="flex h-full min-h-0 flex-1 flex-col bg-canvas">
      {/* Top Segmented Switcher */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line/70 px-3">
        <div
          role="tablist"
          aria-label="改动视图切换"
          className="inline-flex h-7 items-center rounded-lg border border-line bg-surface p-0.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === "git"}
            onClick={() => setMode("git")}
            className={`inline-flex h-full items-center gap-1.5 rounded-[6px] px-2.5 text-[12px] font-medium transition-colors ${
              mode === "git"
                ? "bg-surface-2 text-ink shadow-xs"
                : "text-muted hover:text-ink"
            }`}
          >
            <span>Git 改动</span>
            {snapshot && snapshot.totalChangedFiles > 0 && (
              <span
                className={`rounded-full px-1.5 py-px font-mono text-[10px] leading-[13px] ${
                  mode === "git" ? "bg-blue-soft text-blue" : "bg-hover text-muted"
                }`}
              >
                {snapshot.totalChangedFiles}
              </span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "session"}
            onClick={() => setMode("session")}
            className={`inline-flex h-full items-center gap-1.5 rounded-[6px] px-2.5 text-[12px] font-medium transition-colors ${
              mode === "session"
                ? "bg-surface-2 text-ink shadow-xs"
                : "text-muted hover:text-ink"
            }`}
          >
            <span>本会话改动</span>
            {sessionFiles.length > 0 && (
              <span
                className={`rounded-full px-1.5 py-px font-mono text-[10px] leading-[13px] ${
                  mode === "session" ? "bg-blue-soft text-blue" : "bg-hover text-muted"
                }`}
              >
                {sessionFiles.length}
              </span>
            )}
          </button>
        </div>
      </div>

      {/* Main Body */}
      {mode === "session" ? (
        <SessionChangesView files={sessionFiles} compactJavaPaths={compactJavaPaths} />
      ) : isWide ? (
        <div className="flex min-h-0 flex-1">
          {renderGitTree()}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {selectedTarget ? (
              <GitDiffViewer
                cwd={tab.cwd}
                repo={selectedTarget.repo}
                file={selectedTarget.file}
                compactJavaPaths={compactJavaPaths}
                isWide
                onAfterMutate={() => void refreshGit()}
                tabId={tab.id}
                includedInCommit={isFileChecked(
                  selectedTarget.repo.relPath,
                  selectedTarget.file.path,
                )}
                onToggleIncludeInCommit={() =>
                  toggleFileChecked(
                    selectedTarget.repo.relPath,
                    selectedTarget.file.path,
                  )
                }
              />
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
                <IconFileDiff size={24} className="text-subtle" />
                <p className="text-[12.5px] text-muted">
                  在左侧选择一个变更文件查看 Diff
                </p>
              </div>
            )}
          </div>
        </div>
      ) : showCompactDiff && selectedTarget ? (
        <GitDiffViewer
          cwd={tab.cwd}
          repo={selectedTarget.repo}
          file={selectedTarget.file}
          compactJavaPaths={compactJavaPaths}
          isWide={false}
          showBackButton
          onBack={() => setCompactShowDiff(false)}
          onOpenFullscreen={!fullscreen ? onRequestFullscreen : undefined}
          onAfterMutate={() => void refreshGit()}
          tabId={tab.id}
          includedInCommit={isFileChecked(
            selectedTarget.repo.relPath,
            selectedTarget.file.path,
          )}
          onToggleIncludeInCommit={() =>
            toggleFileChecked(
              selectedTarget.repo.relPath,
              selectedTarget.file.path,
            )
          }
        />
      ) : (
        renderGitTree()
      )}
    </div>
  );
}
