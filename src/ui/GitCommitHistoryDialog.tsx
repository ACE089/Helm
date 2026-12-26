import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SelectionThumb } from "./SelectionMotion";
import { useApp } from "../app-store";
import { bridge } from "../bridge";
import type {
  GitCommitDetail,
  GitCommitFileStat,
  GitCommitItem,
  GitCommitLogPage,
  GitDiffContextSource,
  RepoFileChange,
  RepoSummary,
} from "../bridge/types";
import { relativeTime } from "../format";
import { formatGitError } from "../git/branch-actions";
import {
  filterCommits,
  filterDistinctRefs,
  resolveCommitDiffBase,
  resolveResetPlan,
  resolveSmartCommitActions,
  type CommitFilterScope,
  type SmartCommitAction,
} from "../git/commit-history";
import { formatDisplayPath } from "../git/path-format";
import { msg, useUiLanguage } from "../locale";
import { FileTypeBadge } from "./FileTypeBadge";
import { GitModal } from "./GitControls";
import { GitDiffViewer } from "./GitDiffViewer";
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconArrowDown,
  IconArrowLeft,
  IconArrowUp,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconGitBranch,
  IconGitCommit,
  IconMaximize,
  IconRefresh,
  IconSearch,
  IconX,
} from "./Icons";
import { isImeComposing } from "./ime";
import { gitStatusFileNameClass, LineCounts } from "./ReviewVisuals";
import "./git-dialogs.css";

const PAGE_SIZE = 40;

interface CommitBadge {
  key: string;
  label: string;
  tone: "head" | "unpushed" | "local" | "remote" | "tag" | "merge";
}

function buildCommitBadges(
  commit: GitCommitItem,
  currentBranch: string,
  detached: boolean,
): CommitBadge[] {
  const badges: CommitBadge[] = [];
  if (commit.isHead) {
    badges.push({ key: "head", label: "HEAD", tone: "head" });
  }
  if (!commit.pushed) {
    badges.push({ key: "unpushed", label: msg("未推送"), tone: "unpushed" });
    return badges;
  }

  // For pushed commits, keep rows quiet: omit redundant current-branch pills and show at most
  // one distinguishing ref (tag > other local branch > remote ref), or a subtle merge tag.
  const distinctRefs = filterDistinctRefs(commit.refs, currentBranch, detached);
  const prioritizedRef =
    distinctRefs.find((r) => r.kind === "tag") ??
    distinctRefs.find((r) => r.kind === "local") ??
    distinctRefs[0];

  if (prioritizedRef && badges.length < 2) {
    badges.push({
      key: `${prioritizedRef.kind}:${prioritizedRef.name}`,
      label: prioritizedRef.name,
      tone: prioritizedRef.kind,
    });
  } else if (commit.parents.length > 1 && badges.length === 0) {
    badges.push({ key: "merge", label: msg("合并"), tone: "merge" });
  }

  return badges.slice(0, 2);
}

function fileStatusTag(status: GitCommitFileStat["status"]): { label: string; className: string } | null {
  switch (status) {
    case "added":
      return { label: msg("新增"), className: "bg-ok-soft text-ok" };
    case "deleted":
      return { label: msg("已删除"), className: "bg-hover text-muted" };
    case "renamed":
      return { label: msg("重命名"), className: "bg-blue-soft text-blue" };
    case "copied":
      return { label: msg("已复制"), className: "bg-blue-soft text-blue" };
    default:
      return null;
  }
}

function badgeToneClass(tone: CommitBadge["tone"]): string {
  switch (tone) {
    case "head":
      return "git-history-badge-head";
    case "unpushed":
      return "git-history-badge-unpushed";
    case "local":
      return "git-history-badge-local";
    case "remote":
      return "git-history-badge-remote";
    case "tag":
      return "git-history-badge-tag";
    case "merge":
      return "git-history-badge-merge";
  }
}

function joinWorkspacePath(repoRelPath: string, filePath: string): string {
  if (!repoRelPath || repoRelPath === ".") return filePath;
  return `${repoRelPath}/${filePath}`;
}

function toRepoFileChange(repoRelPath: string, stat: GitCommitFileStat): RepoFileChange {
  return {
    path: stat.path,
    oldPath: stat.oldPath,
    workspaceRelPath: joinWorkspacePath(repoRelPath, stat.path),
    status: stat.status,
    staged: false,
    additions: stat.additions,
    deletions: stat.deletions,
    worktreeHash: null,
  };
}

export interface OpenCommitInReviewPayload {
  repo: RepoSummary;
  commit: GitCommitItem;
  detail: GitCommitDetail;
  filePath: string;
}

export interface GitCommitHistoryDialogProps {
  cwd: string;
  tabId: string;
  repo: RepoSummary;
  aiBusy: boolean;
  initialHash?: string | null;
  onClose: () => void;
  onChanged: () => void;
  onJumpToFile?: (workspaceRelPath: string, line?: number, newTab?: boolean) => void;
  onOpenInReview?: (payload: OpenCommitInReviewPayload) => void;
}

export function GitCommitHistoryDialog({
  cwd,
  tabId,
  repo,
  aiBusy,
  initialHash = null,
  onClose,
  onChanged,
  onJumpToFile,
  onOpenInReview,
}: GitCommitHistoryDialogProps) {
  const uiLanguage = useUiLanguage();
  const { showToast } = useApp.getState();

  const [log, setLog] = useState<GitCommitLogPage | null>(null);
  const [commits, setCommits] = useState<GitCommitItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [logError, setLogError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [filterScope, setFilterScope] = useState<CommitFilterScope>("all");
  const [selectedHash, setSelectedHash] = useState<string | null>(initialHash);

  const [detailCache, setDetailCache] = useState<Record<string, GitCommitDetail>>({});
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [bodyExpanded, setBodyExpanded] = useState(false);
  const [activeFileIndex, setActiveFileIndex] = useState<number | null>(null);
  const [actionMenuOpen, setActionMenuOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<SmartCommitAction | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copiedHash, setCopiedHash] = useState(false);

  const loadSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const menuAnchorRef = useRef<HTMLDivElement>(null);
  const initialHashRef = useRef(initialHash);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  // Close the action dropdown on outside click.
  useEffect(() => {
    if (!actionMenuOpen) return;
    const onDown = (event: MouseEvent) => {
      if (menuAnchorRef.current && !menuAnchorRef.current.contains(event.target as Node)) {
        setActionMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [actionMenuOpen]);

  const loadInitialLog = useCallback(
    async (toastOnDone = false) => {
      const seq = ++loadSeqRef.current;
      setLoading(true);
      setLoadingMore(false);
      setActiveFileIndex(null);
      setActionMenuOpen(false);
      setPendingAction(null);
      setConfirmed(false);
      setLogError(null);
      setActionError(null);
      try {
        const firstPage = await bridge.gitCommitLog(cwd, repo.relPath, PAGE_SIZE, 0);
        if (seq !== loadSeqRef.current) return;
        let latestPage = firstPage;
        const collected = [...firstPage.commits];
        const preferred = initialHashRef.current;
        initialHashRef.current = null;

        // If returning from Review for a commit beyond page 0, auto-fetch a bounded number of
        // pages so the target commit stays selected instead of snapping back to HEAD.
        if (preferred && !collected.some((c) => c.hash === preferred) && latestPage.hasMore) {
          const seen = new Set(collected.map((c) => c.hash));
          for (let extra = 0; extra < 5 && latestPage.hasMore; extra += 1) {
            const nextPage = await bridge.gitCommitLog(cwd, repo.relPath, PAGE_SIZE, collected.length);
            if (seq !== loadSeqRef.current) return;
            latestPage = nextPage;
            let added = 0;
            for (const item of nextPage.commits) {
              if (!seen.has(item.hash)) {
                seen.add(item.hash);
                collected.push(item);
                added += 1;
              }
            }
            if (seen.has(preferred) || added === 0) break;
          }
        }

        setLog(latestPage);
        setCommits(collected);
        setDetailCache({});
        const nextSelected =
          preferred && collected.some((c) => c.hash === preferred)
            ? preferred
            : null;
        setSelectedHash((prev) => {
          if (nextSelected) return nextSelected;
          if (prev && collected.some((c) => c.hash === prev)) return prev;
          return collected[0]?.hash ?? null;
        });
        if (nextSelected) {
          requestAnimationFrame(() => {
            const safeHash =
              typeof CSS !== "undefined" && typeof CSS.escape === "function"
                ? CSS.escape(nextSelected)
                : nextSelected;
            listRef.current
              ?.querySelector<HTMLElement>(`[data-hash="${safeHash}"]`)
              ?.scrollIntoView({ block: "nearest" });
          });
        }
        if (toastOnDone) showToast(msg("已刷新提交历史"), "info");
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        setLogError(formatGitError(err));
      } finally {
        if (seq === loadSeqRef.current) setLoading(false);
      }
    },
    [cwd, repo.relPath, showToast],
  );

  useEffect(() => {
    void loadInitialLog(false);
  }, [loadInitialLog]);

  const unpushedCount = log ? log.unpushedCommits : repo.unpushedCommits;
  const loadedUnpushedCount = useMemo(
    () => commits.reduce((acc, item) => acc + (item.pushed ? 0 : 1), 0),
    [commits],
  );

  // If the branch no longer has unpushed commits (e.g. after refresh), fall back to all commits.
  useEffect(() => {
    if (filterScope === "unpushed" && unpushedCount === 0) {
      setFilterScope("all");
    }
  }, [filterScope, unpushedCount]);

  const loadMore = async () => {
    if (!log?.hasMore || loadingMore || loading) return;
    const seq = loadSeqRef.current;
    setLoadingMore(true);
    try {
      const page = await bridge.gitCommitLog(cwd, repo.relPath, PAGE_SIZE, commits.length);
      if (seq !== loadSeqRef.current) return;
      if (
        page.head !== log.head ||
        page.branch !== log.branch ||
        page.detached !== log.detached ||
        page.upstream !== log.upstream ||
        page.unpushedCommits !== log.unpushedCommits
      ) {
        void loadInitialLog(false);
        return;
      }
      setLog(page);
      setCommits((prev) => {
        const seen = new Set(prev.map((c) => c.hash));
        const next = [...prev];
        for (const item of page.commits) {
          if (!seen.has(item.hash)) {
            seen.add(item.hash);
            next.push(item);
          }
        }
        return next;
      });
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      showToast(formatGitError(err), "error");
    } finally {
      if (seq === loadSeqRef.current) setLoadingMore(false);
    }
  };

  const visibleCommits = useMemo(
    () => filterCommits(commits, searchQuery, filterScope),
    [commits, searchQuery, filterScope],
  );

  const isFiltering = searchQuery.trim().length > 0 || filterScope !== "all";

  // Keep the selection visible while filtering so the user never acts on a hidden commit.
  useEffect(() => {
    if (!isFiltering || visibleCommits.length === 0) return;
    if (!visibleCommits.some((c) => c.hash === selectedHash)) {
      setSelectedHash(visibleCommits[0].hash);
    }
  }, [isFiltering, visibleCommits, selectedHash]);

  const selectedCommit = visibleCommits.find((c) => c.hash === selectedHash) ?? null;
  const selectedDetail = selectedCommit ? detailCache[selectedCommit.hash] ?? null : null;

  useEffect(() => {
    const seq = ++detailSeqRef.current;
    if (!selectedHash) {
      setDetailLoading(false);
      setDetailError(null);
      return;
    }
    if (detailCache[selectedHash]) {
      setDetailLoading(false);
      setDetailError(null);
      return;
    }
    setDetailLoading(true);
    setDetailError(null);
    void bridge
      .gitCommitDetail(cwd, repo.relPath, selectedHash)
      .then((detail) => {
        if (seq !== detailSeqRef.current) return;
        setDetailCache((prev) => ({ ...prev, [selectedHash]: detail }));
      })
      .catch((err) => {
        if (seq !== detailSeqRef.current) return;
        setDetailError(formatGitError(err));
      })
      .finally(() => {
        if (seq === detailSeqRef.current) setDetailLoading(false);
      });
  }, [cwd, repo.relPath, selectedHash, detailCache]);

  // Clear transient detail/action state whenever the selected commit changes.
  useEffect(() => {
    setActiveFileIndex(null);
    setBodyExpanded(false);
    setActionMenuOpen(false);
    setPendingAction(null);
    setConfirmed(false);
    setActionError(null);
  }, [selectedHash]);

  // Always compute reset plan against the FULL loaded history (never the filtered list).
  const resetPlan = useMemo(
    () => resolveResetPlan(commits, selectedHash),
    [commits, selectedHash],
  );
  const impact = selectedDetail?.resetImpact;
  const resetImpact =
    impact?.head === log?.head && impact?.target === resetPlan.targetHash ? impact : undefined;

  const smartPlan = useMemo(
    () =>
      selectedCommit
        ? resolveSmartCommitActions(selectedCommit, resetPlan, resetImpact)
        : null,
    [selectedCommit, resetPlan, resetImpact],
  );

  const operationBlocked = Boolean(log?.operationInProgress);
  const currentBranch = log ? log.branch : repo.branch;
  const isDetached = log ? log.detached : repo.detached;
  const branchLabel = isDetached
    ? currentBranch.includes("detached")
      ? currentBranch
      : `detached@${currentBranch}`
    : currentBranch;

  const selectedDistinctRefs = useMemo(
    () =>
      selectedCommit
        ? filterDistinctRefs(selectedCommit.refs, currentBranch, isDetached)
        : [],
    [selectedCommit, currentBranch, isDetached],
  );

  const diffBaseOid = useMemo(
    () => (selectedCommit ? resolveCommitDiffBase(selectedCommit) : null),
    [selectedCommit],
  );

  const activeFileStat =
    selectedDetail && activeFileIndex !== null
      ? selectedDetail.files[activeFileIndex] ?? null
      : null;

  const activeRepoFile = useMemo(
    () => (activeFileStat ? toRepoFileChange(repo.relPath, activeFileStat) : null),
    [repo.relPath, activeFileStat],
  );

  const activeDiffLoader = useMemo(() => {
    if (!selectedCommit || !activeFileStat || !diffBaseOid) return undefined;
    const targetHash = selectedCommit.hash;
    const filePath = activeFileStat.path;
    const oldPath = activeFileStat.oldPath;
    return () =>
      bridge.reviewTreeFileDiff(cwd, repo.relPath, diffBaseOid, targetHash, filePath, oldPath);
  }, [cwd, repo.relPath, selectedCommit, activeFileStat, diffBaseOid]);

  const activeFallbackContextSource = useMemo<GitDiffContextSource | null>(() => {
    if (!activeFileStat || !diffBaseOid || activeFileStat.status === "added") return null;
    return { kind: "tree", baseTree: diffBaseOid, oldPath: activeFileStat.oldPath };
  }, [activeFileStat, diffBaseOid]);

  const handleEscape = useCallback(() => {
    if (busy) return true;
    if (actionMenuOpen) {
      setActionMenuOpen(false);
      return true;
    }
    if (pendingAction) {
      setPendingAction(null);
      setConfirmed(false);
      return true;
    }
    if (activeFileIndex !== null) {
      setActiveFileIndex(null);
      requestAnimationFrame(() => listRef.current?.focus());
      return true;
    }
    return false;
  }, [busy, actionMenuOpen, pendingAction, activeFileIndex]);

  const handleCopyHash = async (hash: string) => {
    try {
      await navigator.clipboard.writeText(hash);
      setCopiedHash(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedHash(false), 1400);
      showToast(msg("已复制提交哈希"), "info");
    } catch {
      showToast(msg("复制哈希失败"), "error");
    }
  };

  const executeAction = async (action: SmartCommitAction) => {
    if (busy || loading || logError || operationBlocked || !log?.head || !selectedCommit) return;
    setBusy(true);
    setActionError(null);
    setActionMenuOpen(false);
    const expectedBranch = log.detached ? null : log.branch;
    try {
      if (action.kind === "revert") {
        const res = await bridge.gitRevertCommit(
          cwd,
          repo.relPath,
          selectedCommit.hash,
          log.head,
          expectedBranch,
        );
        if (!res.ok) {
          setActionError(res.message);
          setBusy(false);
          return;
        }
        showToast(res.message, "info");
      } else {
        if (!resetPlan.targetHash) {
          setBusy(false);
          return;
        }
        const mode = action.kind === "reset-hard" ? "hard" : "mixed";
        const res = await bridge.gitResetCommit(
          cwd,
          repo.relPath,
          resetPlan.targetHash,
          mode,
          log.head,
          expectedBranch,
        );
        if (!res.ok) {
          setActionError(res.message);
          setBusy(false);
          return;
        }
        showToast(res.message, "info");
      }
      onChanged();
      onClose();
    } catch (err) {
      setActionError(formatGitError(err));
      setBusy(false);
    }
  };

  const handleSelectAction = (action: SmartCommitAction) => {
    setActionMenuOpen(false);
    setActionError(null);
    if (action.requiresConfirm) {
      setPendingAction(action);
      setConfirmed(false);
      return;
    }
    void executeAction(action);
  };

  const handleListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    if (event.metaKey || event.ctrlKey || event.altKey || isImeComposing(event)) return;
    if (visibleCommits.length === 0) return;
    event.preventDefault();
    const currentIndex = visibleCommits.findIndex((c) => c.hash === selectedHash);
    const delta = event.key === "ArrowDown" ? 1 : -1;
    const nextIndex =
      currentIndex < 0
        ? 0
        : Math.max(0, Math.min(visibleCommits.length - 1, currentIndex + delta));
    const nextCommit = visibleCommits[nextIndex];
    if (!nextCommit) return;
    setSelectedHash(nextCommit.hash);
    requestAnimationFrame(() => {
      const safeHash =
        typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(nextCommit.hash)
          : nextCommit.hash;
      listRef.current
        ?.querySelector<HTMLElement>(`[data-hash="${safeHash}"]`)
        ?.scrollIntoView({ block: "nearest" });
    });
  };

  const describeMenuAction = (action: SmartCommitAction): { title: string; desc: string } => {
    const targetShort = resetPlan.targetShortHash ?? "";
    const count = resetImpact?.count ?? 1;
    const pushedCount = resetImpact?.pushedCount ?? 0;

    if (action.kind === "revert") {
      return {
        title: msg("生成反向提交"),
        desc: msg("仅抵消 {hash} 的改动，不改写分支历史", {
          hash: selectedCommit?.shortHash ?? "",
        }),
      };
    }

    if (action.kind === "reset-mixed") {
      if (action.forcePush) {
        return {
          title: msg("强制回退至 {hash}（保留改动）", { hash: targetShort }),
          desc: msg("移除 {count} 个提交（含 {pushed} 个已推送），之后需强制推送", {
            count,
            pushed: pushedCount,
          }),
        };
      }
      return {
        title: resetPlan.isHeadSelection ? msg("撤销本次提交") : msg("回退到此提交"),
        desc: resetPlan.isHeadSelection
          ? msg("撤销提交，代码改动保留在工作区")
          : msg("移除 {count} 个提交，代码改动保留在工作区", { count }),
      };
    }

    // reset-hard
    if (action.forcePush) {
      return {
        title: msg("强制回退并丢弃改动"),
        desc: msg("移除 {count} 个提交（含 {pushed} 个已推送）并清空本地改动", {
          count,
          pushed: pushedCount,
        }),
      };
    }
    return {
      title: resetPlan.isHeadSelection ? msg("撤销并丢弃改动") : msg("回退并彻底丢弃改动"),
      desc: msg("永久移除所选提交及所有本地改动，无法恢复"),
    };
  };

  const pendingConfirmText = (() => {
    if (!pendingAction) return "";
    const count = resetImpact?.count ?? 1;
    const pushedCount = resetImpact?.pushedCount ?? 0;
    if (pendingAction.kind === "reset-hard") {
      if (pushedCount > 0) {
        return msg("我已了解将永久丢弃代码改动并改写已推送历史");
      }
      if (log?.hasUncommittedChanges) {
        return msg("我已了解将永久丢弃所选提交及当前未提交修改");
      }
      return msg("我已了解将永久丢弃代码改动");
    }
    return msg("确认回退至 {hash}（移除 {count} 个提交，含 {pushed} 个已推送，之后需强制推送）", {
      hash: resetPlan.targetShortHash ?? "",
      count,
      pushed: pushedCount,
    });
  })();

  const pendingCtaLabel =
    pendingAction?.kind === "reset-hard" ? msg("彻底回退") : msg("确认强制回退");

  const detailTimestamp = selectedCommit
    ? new Date(selectedCommit.authoredAtMs).toLocaleString(uiLanguage, {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "";

  const canLoadMoreInScope =
    Boolean(log?.hasMore) && (filterScope === "all" || unpushedCount > loadedUnpushedCount);

  const hasMenuActions = Boolean(smartPlan && smartPlan.actions.length > 0);
  const canOpenMenu =
    !busy &&
    !loading &&
    !detailLoading &&
    Boolean(selectedDetail) &&
    !logError &&
    !operationBlocked &&
    Boolean(log?.head) &&
    hasMenuActions;

  return (
    <GitModal
      title={`${repo.name} · ${msg("提交历史")}`}
      titleExtra={
        <span className="git-history-branch-tag font-mono" title={branchLabel}>
          <IconGitBranch size={11} className="shrink-0 text-subtle" />
          <span className="max-w-[180px] truncate">{branchLabel}</span>
        </span>
      }
      icon={<IconGitCommit size={16} className="shrink-0 text-muted" />}
      width={960}
      className="git-history-modal"
      bodyClassName="git-history-modal-body"
      headerExtra={
        <button
          type="button"
          disabled={loading || busy}
          onClick={() => void loadInitialLog(true)}
          title={msg("刷新")}
          aria-label={msg("刷新")}
          className="git-modal-close"
        >
          <IconRefresh size={13.5} className={loading ? "animate-spin" : ""} />
        </button>
      }
      busy={busy}
      onEscape={handleEscape}
      onClose={onClose}
    >
      {/* Main split pane */}
      <div className="git-history-grid">
        {/* Left timeline column with integrated search & scope filter */}
        <div className="git-history-left">
          <div className="git-history-left-head">
            <div className="git-history-search">
              <IconSearch size={12.5} className="shrink-0 text-subtle" />
              <input
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                type="text"
                data-escape-clears="true"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (isImeComposing(event)) return;
                  if (event.key === "Escape" && searchQuery) {
                    event.preventDefault();
                    event.stopPropagation();
                    setSearchQuery("");
                  }
                }}
                placeholder={msg("筛选提交信息、哈希或作者…")}
                aria-label={msg("筛选提交信息、哈希或作者…")}
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  aria-label={msg("清除搜索")}
                  className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-subtle transition-colors hover:text-ink"
                >
                  <IconX size={11} />
                </button>
              )}
            </div>

            <div className="flex items-center justify-between gap-2">
              {unpushedCount > 0 ? (
                <div
                  role="group"
                  aria-label={msg("提交范围筛选")}
                  className="seg-track git-history-scope-seg"
                >
                  <SelectionThumb value={filterScope} />
                  <button
                    type="button"
                    aria-pressed={filterScope === "all"}
                    onClick={() => setFilterScope("all")}
                    className={`git-history-scope-btn ${
                      filterScope === "all"
                        ? "seg-thumb text-ink-strong"
                        : "text-muted hover:text-ink"
                    }`}
                  >
                    {msg("全部")}
                  </button>
                  <button
                    type="button"
                    aria-pressed={filterScope === "unpushed"}
                    onClick={() => setFilterScope("unpushed")}
                    className={`git-history-scope-btn ${
                      filterScope === "unpushed"
                        ? "seg-thumb text-ink-strong"
                        : "text-muted hover:text-ink"
                    }`}
                  >
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-ok" aria-hidden="true" />
                    <span>{msg("未推送")}</span>
                    <span className="git-history-scope-count tabular-nums">{unpushedCount}</span>
                  </button>
                </div>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-[11px] text-subtle">
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-subtle/60"
                    aria-hidden="true"
                  />
                  <span>{msg("已与远端同步")}</span>
                </span>
              )}
            </div>
          </div>

          <div
            ref={listRef}
            data-autofocus
            role="listbox"
            tabIndex={0}
            aria-label={msg("提交历史")}
            className="git-history-list focus:outline-none"
            onKeyDown={handleListKeyDown}
          >
            {loading && commits.length === 0 ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-12 text-ui-xs text-muted">
                <span className="spinner !h-3.5 !w-3.5" />
                <span>{msg("正在读取提交历史…")}</span>
              </div>
            ) : logError ? (
              <div className="m-2 flex flex-col gap-2">
                <div className="git-note git-note-error">
                  <IconAlertCircle size={13} className="mt-0.5 shrink-0" />
                  <span className="min-w-0 flex-1">{logError}</span>
                </div>
                <button
                  type="button"
                  onClick={() => void loadInitialLog(false)}
                  className="git-btn git-btn-ghost self-start"
                >
                  {msg("重试")}
                </button>
              </div>
            ) : visibleCommits.length === 0 ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 py-12 text-center text-ui-xs text-muted">
                <IconGitCommit size={20} className="text-subtle" />
                <span>
                  {searchQuery.trim()
                    ? msg("没有匹配的提交记录")
                    : filterScope === "unpushed"
                      ? msg("已加载记录中没有未推送提交")
                      : msg("当前分支还没有提交记录")}
                </span>
                {canLoadMoreInScope && (
                  <button
                    type="button"
                    disabled={loading || loadingMore || busy}
                    onClick={() => void loadMore()}
                    className="git-btn git-btn-ghost mt-1 !h-7 !px-2.5 !text-[11.5px]"
                  >
                    {loadingMore && <span className="spinner !h-3 !w-3" aria-hidden="true" />}
                    <span>{msg("加载更多提交")}</span>
                  </button>
                )}
              </div>
            ) : (
              <div className="git-history-list-inner">
                {visibleCommits.map((commit, index) => {
                  const isSelected = commit.hash === selectedHash;
                  const isFirst = index === 0;
                  const isLast = index === visibleCommits.length - 1;
                  const badges = buildCommitBadges(commit, currentBranch, isDetached);
                  const dotClass = commit.isHead
                    ? "git-tl-dot git-tl-dot-head"
                    : !commit.pushed
                      ? "git-tl-dot git-tl-dot-unpushed"
                      : "git-tl-dot git-tl-dot-pushed";

                  return (
                    <button
                      key={commit.hash}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      data-selected={isSelected}
                      data-unpushed={!commit.pushed ? "true" : undefined}
                      data-hash={commit.hash}
                      onClick={() => setSelectedHash(commit.hash)}
                      className="git-history-row"
                    >
                      <span className="git-tl-rail" aria-hidden="true">
                        {!isFirst && <span className="git-tl-line-top" />}
                        {(!isLast || canLoadMoreInScope) && <span className="git-tl-line-bottom" />}
                        <span className={dotClass} />
                      </span>

                      <span className="flex min-w-0 flex-1 flex-col gap-1 py-2.5 pl-1">
                        <span className="flex items-baseline justify-between gap-2">
                          <span
                            className={`min-w-0 flex-1 truncate text-[12.5px] leading-snug ${
                              isSelected
                                ? "font-semibold text-ink-strong"
                                : !commit.pushed
                                  ? "font-medium text-ink-strong"
                                  : "font-medium text-ink"
                            }`}
                          >
                            {commit.subject}
                          </span>
                          <span className="shrink-0 text-[10.5px] tabular-nums text-subtle">
                            {relativeTime(commit.authoredAtMs, undefined, uiLanguage)}
                          </span>
                        </span>

                        <span className="flex min-w-0 items-center gap-1.5">
                          <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted">
                            {commit.shortHash}
                          </span>
                          <span className="text-[10px] text-subtle/60" aria-hidden="true">
                            ·
                          </span>
                          <span className="min-w-0 truncate text-[11px] text-subtle">
                            {commit.authorName}
                          </span>
                          {badges.length > 0 && (
                            <span className="ml-auto flex shrink-0 items-center gap-1">
                              {badges.map((badge) => (
                                <span
                                  key={badge.key}
                                  title={badge.label}
                                  className={`git-history-badge ${badgeToneClass(badge.tone)}`}
                                >
                                  {badge.label}
                                </span>
                              ))}
                            </span>
                          )}
                        </span>
                      </span>
                    </button>
                  );
                })}

                {canLoadMoreInScope && (
                  <button
                    type="button"
                    disabled={loading || loadingMore || busy}
                    onClick={() => void loadMore()}
                    className="git-history-load-more"
                  >
                    {loadingMore && <span className="spinner !h-3 !w-3" aria-hidden="true" />}
                    <span>{msg("加载更多提交")}</span>
                  </button>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Right detail / inline diff column */}
        <div className="git-history-right">
          {!selectedCommit ? (
            <div className="flex h-full items-center justify-center text-ui-xs text-subtle">
              {loading
                ? msg("正在读取提交历史…")
                : isFiltering
                  ? msg("没有匹配的提交记录")
                  : msg("当前分支还没有提交记录")}
            </div>
          ) : activeFileStat && activeRepoFile && selectedDetail ? (
            /* Inline Diff View */
            <div className="git-history-diff-view">
              <div className="git-history-diff-bar">
                <div className="flex min-w-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setActiveFileIndex(null)}
                    title={msg("返回文件列表 (Esc)")}
                    className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[12px] font-medium text-muted transition-colors hover:bg-hover hover:text-ink"
                  >
                    <IconArrowLeft size={13} />
                    <span>{msg("返回")}</span>
                  </button>

                  <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-line" />

                  <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted">
                    {selectedCommit.shortHash}
                  </span>

                  <span className="shrink-0 text-[11px] tabular-nums text-subtle">
                    {(activeFileIndex ?? 0) + 1}/{selectedDetail.files.length}
                  </span>

                  {selectedDetail.files.length > 1 && (
                    <div className="inline-flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        disabled={(activeFileIndex ?? 0) <= 0}
                        onClick={() =>
                          setActiveFileIndex((prev) => (prev !== null && prev > 0 ? prev - 1 : prev))
                        }
                        title={msg("上一个文件")}
                        aria-label={msg("上一个文件")}
                        className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-muted"
                      >
                        <IconArrowUp size={12.5} />
                      </button>
                      <button
                        type="button"
                        disabled={(activeFileIndex ?? 0) >= selectedDetail.files.length - 1}
                        onClick={() =>
                          setActiveFileIndex((prev) =>
                            prev !== null && prev < selectedDetail.files.length - 1
                              ? prev + 1
                              : prev,
                          )
                        }
                        title={msg("下一个文件")}
                        aria-label={msg("下一个文件")}
                        className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-muted"
                      >
                        <IconArrowDown size={12.5} />
                      </button>
                    </div>
                  )}
                </div>

                {onOpenInReview && (
                  <button
                    type="button"
                    onClick={() => {
                      onOpenInReview({
                        repo,
                        commit: selectedCommit,
                        detail: selectedDetail,
                        filePath: activeFileStat.path,
                      });
                      onClose();
                    }}
                    title={msg("在 Review 工作台中查看此提交的完整对比")}
                    className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-[11.5px] font-medium text-muted transition-colors hover:bg-hover hover:text-ink"
                  >
                    <IconMaximize size={12} />
                    <span>{msg("在 Review 中打开")}</span>
                  </button>
                )}
              </div>

              <div className="flex min-h-0 flex-1 flex-col">
                <GitDiffViewer
                  cwd={cwd}
                  tabId={tabId}
                  repo={repo}
                  file={activeRepoFile}
                  isWide={true}
                  showBackButton={false}
                  readOnlySnapshot={true}
                  loadDiff={activeDiffLoader}
                  loadDiffKey={`commit::${repo.relPath}::${selectedCommit.hash}::${activeFileStat.path}::${activeFileStat.oldPath ?? ""}`}
                  fallbackContextSource={activeFallbackContextSource}
                  onJumpToFile={
                    onJumpToFile
                      ? (line, newTab) => {
                          onClose();
                          onJumpToFile(activeRepoFile.workspaceRelPath, line, newTab);
                        }
                      : undefined
                  }
                  onAfterMutate={() => {}}
                />
              </div>
            </div>
          ) : (
            /* Browse-first Detail & Changed Files View */
            <div className="git-history-detail">
              <div className="flex flex-col gap-3.5">
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-start justify-between gap-3">
                    <h3 className="m-0 min-w-0 flex-1 break-words text-[15px] font-semibold leading-snug tracking-[-0.01em] text-ink-strong">
                      {selectedCommit.subject}
                    </h3>

                    {/* On-demand Rollback / Revert dropdown button */}
                    {smartPlan && (hasMenuActions || detailLoading) && (
                      <div ref={menuAnchorRef} className="relative shrink-0">
                        <button
                          type="button"
                          disabled={!canOpenMenu}
                          aria-haspopup="menu"
                          aria-expanded={actionMenuOpen}
                          onClick={() => setActionMenuOpen((open) => !open)}
                          className="git-btn git-btn-ghost !h-7 !px-2.5 !text-[12px]"
                        >
                          {busy && <span className="spinner !h-3 !w-3" aria-hidden="true" />}
                          <span>{busy ? msg("执行中…") : msg("撤销 / 回退")}</span>
                          {!busy && <IconChevronDown size={11.5} className="text-muted" />}
                        </button>

                        {actionMenuOpen && smartPlan && (
                          <div
                            role="menu"
                            aria-label={msg("撤销或回退操作")}
                            className="git-history-action-menu"
                          >
                            {aiBusy && (
                              <div className="git-history-menu-warn">
                                <IconAlertTriangle size={12} className="mt-0.5 shrink-0" />
                                <span>{msg("AI 会话运行中，操作可能影响当前任务")}</span>
                              </div>
                            )}

                            {smartPlan.includesPushed && smartPlan.revertBlockedReason === "merge" && (
                              <div className="git-history-menu-note">
                                {msg("合并提交不支持反向提交")}
                              </div>
                            )}

                            {smartPlan.actions.map((action, index) => {
                              const copy = describeMenuAction(action);
                              const showSep = index === 1 && smartPlan.actions[0]?.recommended;
                              return (
                                <div key={action.kind}>
                                  {showSep && <div className="git-history-menu-sep" />}
                                  <button
                                    type="button"
                                    role="menuitem"
                                    disabled={busy}
                                    onClick={() => handleSelectAction(action)}
                                    className={`git-history-menu-item ${
                                      action.danger ? "is-danger" : ""
                                    }`}
                                  >
                                    <span className="git-history-menu-title">
                                      <span className="truncate">{copy.title}</span>
                                      {action.recommended && (
                                        <span className="git-history-menu-rec">{msg("推荐")}</span>
                                      )}
                                    </span>
                                    <span className="git-history-menu-desc">{copy.desc}</span>
                                  </button>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Single-line metadata + collapsible commit description */}
                  <div className="git-history-meta-line">
                    <button
                      type="button"
                      onClick={() => void handleCopyHash(selectedCommit.hash)}
                      title={msg("复制完整哈希 {hash}", { hash: selectedCommit.hash })}
                      className="git-history-hash-btn font-mono tabular-nums"
                    >
                      {copiedHash ? (
                        <IconCheck size={11} className="text-ok" />
                      ) : (
                        <IconCopy size={11} className="text-subtle" />
                      )}
                      <span className={copiedHash ? "text-ok" : "text-ink"}>
                        {selectedCommit.shortHash}
                      </span>
                    </button>

                    <span className="git-history-meta-sep" aria-hidden="true">
                      ·
                    </span>
                    <span className="truncate font-medium text-ink">
                      {selectedCommit.authorName}
                    </span>

                    <span className="git-history-meta-sep" aria-hidden="true">
                      ·
                    </span>
                    <span className="shrink-0 tabular-nums text-muted">{detailTimestamp}</span>

                    <span className="git-history-meta-sep" aria-hidden="true">
                      ·
                    </span>
                    <span
                      className={`inline-flex shrink-0 items-center gap-1.5 font-medium ${
                        selectedCommit.pushed ? "text-subtle" : "text-ok"
                      }`}
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          selectedCommit.pushed
                            ? "border border-subtle bg-transparent"
                            : "bg-ok"
                        }`}
                        aria-hidden="true"
                      />
                      <span>{selectedCommit.pushed ? msg("已推送") : msg("未推送")}</span>
                    </span>

                    {selectedDistinctRefs.length > 0 && (
                      <>
                        <span className="git-history-meta-sep" aria-hidden="true">
                          ·
                        </span>
                        <span className="inline-flex flex-wrap items-center gap-1">
                          {selectedDistinctRefs.map((ref) => (
                            <span
                              key={`detail-${ref.kind}:${ref.name}`}
                              title={ref.name}
                              className={`git-history-badge ${badgeToneClass(ref.kind)}`}
                            >
                              {ref.name}
                            </span>
                          ))}
                        </span>
                      </>
                    )}

                    {selectedCommit.body.trim() && (
                      <>
                        <span className="git-history-meta-sep" aria-hidden="true">
                          ·
                        </span>
                        <button
                          type="button"
                          onClick={() => setBodyExpanded((v) => !v)}
                          className="border-none bg-transparent p-0 text-[11.5px] font-medium text-blue hover:underline"
                        >
                          {bodyExpanded ? msg("收起说明") : msg("查看说明")}
                        </button>
                      </>
                    )}
                  </div>

                  {selectedCommit.body.trim() && bodyExpanded && (
                    <p className="git-history-body-card m-0 whitespace-pre-wrap break-words">
                      {selectedCommit.body.trim()}
                    </p>
                  )}
                </div>

                {/* Primary changed-files card */}
                <div className="git-history-files-card">
                  <div className="git-history-files-head">
                    <div className="flex items-center gap-2">
                      <span className="text-[12px] font-medium text-ink">
                        {msg("改动文件")}
                      </span>
                      {selectedDetail && (
                        <span className="git-history-files-count tabular-nums">
                          {selectedDetail.files.length}
                        </span>
                      )}
                      {selectedDetail && selectedDetail.files.length > 0 && (
                        <span className="text-[11px] text-subtle">
                          · {msg("点击查看 Diff")}
                        </span>
                      )}
                    </div>
                    {selectedDetail && (
                      <LineCounts
                        additions={selectedDetail.totalAdditions}
                        deletions={selectedDetail.totalDeletions}
                      />
                    )}
                  </div>

                  {detailLoading && !selectedDetail ? (
                    <div className="flex flex-col gap-2.5 p-3.5">
                      <div className="git-history-skeleton h-4 w-3/4" />
                      <div className="git-history-skeleton h-4 w-2/3" />
                      <div className="git-history-skeleton h-4 w-1/2" />
                    </div>
                  ) : detailError ? (
                    <div className="p-3">
                      <div className="git-note git-note-error">
                        <IconAlertCircle size={13} className="mt-0.5 shrink-0" />
                        <span>{detailError}</span>
                      </div>
                    </div>
                  ) : !selectedDetail || selectedDetail.files.length === 0 ? (
                    <div className="px-3.5 py-6 text-center text-ui-xs text-subtle">
                      {detailLoading ? msg("正在读取提交详情…") : msg("该提交没有文件改动")}
                    </div>
                  ) : (
                    <div className="git-history-files-list">
                      {selectedDetail.files.map((file, idx) => {
                        const fmt = formatDisplayPath(file.path);
                        const oldFmt = file.oldPath ? formatDisplayPath(file.oldPath) : null;
                        const statusTag = fileStatusTag(file.status);
                        return (
                          <button
                            key={`${file.status}:${file.oldPath ?? ""}:${file.path}`}
                            type="button"
                            onClick={() => setActiveFileIndex(idx)}
                            className="git-history-file-row"
                            title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
                          >
                            <FileTypeBadge fileName={file.path} />
                            <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
                              <span
                                className={`max-w-[65%] shrink-0 truncate text-[12px] font-medium ${gitStatusFileNameClass(file.status)}`}
                              >
                                {oldFmt && (file.status === "renamed" || file.status === "copied")
                                  ? `${oldFmt.fileName} → ${fmt.fileName}`
                                  : fmt.fileName}
                              </span>
                              {fmt.compactDir && (
                                <span className="min-w-0 flex-1 truncate text-[11px] text-subtle">
                                  {fmt.compactDir}
                                </span>
                              )}
                            </span>
                            {statusTag && (
                              <span
                                className={`shrink-0 rounded-[4px] px-1.5 py-px text-[10px] font-medium ${statusTag.className}`}
                              >
                                {statusTag.label}
                              </span>
                            )}
                            <LineCounts additions={file.additions} deletions={file.deletions} />
                            <IconChevronRight
                              size={12.5}
                              className="git-history-file-chevron shrink-0 text-subtle"
                            />
                          </button>
                        );
                      })}
                      {selectedDetail.truncated && (
                        <div className="border-t border-line px-3.5 py-2 text-center text-[11px] text-subtle">
                          {msg("文件过多，仅显示前 {count} 个", {
                            count: selectedDetail.files.length,
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Contextual on-demand footer: only rendered for errors, blockers, or pending dangerous confirmation */}
          {(operationBlocked || actionError || pendingAction) && (
            <div className="git-history-confirm-bar">
              {operationBlocked && (
                <div className="git-note git-note-error">
                  <IconAlertCircle size={13} className="mt-px shrink-0" />
                  <span>{msg("仓库正在进行合并或变基操作，请先完成或中止后再执行")}</span>
                </div>
              )}

              {actionError && (
                <div role="alert" className="git-note git-note-error items-center">
                  <IconAlertCircle size={13} className="shrink-0" />
                  <span className="min-w-0 flex-1">{actionError}</span>
                  <button
                    type="button"
                    onClick={() => void loadInitialLog(false)}
                    className="shrink-0 border-none bg-transparent p-0 text-[12px] font-semibold text-danger underline underline-offset-2 hover:opacity-80"
                  >
                    {msg("刷新")}
                  </button>
                </div>
              )}

              {pendingAction && !operationBlocked && (
                <div
                  className={`git-history-confirm-box ${
                    pendingAction.danger ? "is-danger" : "is-warn"
                  }`}
                >
                  <label
                    className="git-history-confirm"
                    data-danger={pendingAction.danger ? "true" : undefined}
                  >
                    <input
                      type="checkbox"
                      checked={confirmed}
                      disabled={busy}
                      onChange={(event) => setConfirmed(event.target.checked)}
                    />
                    <span className="min-w-0">{pendingConfirmText}</span>
                  </label>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setPendingAction(null);
                        setConfirmed(false);
                      }}
                      className="git-btn git-btn-ghost !h-7 !px-2.5 !text-[12px]"
                    >
                      {msg("取消")}
                    </button>
                    <button
                      type="button"
                      disabled={busy || !confirmed}
                      aria-busy={busy}
                      onClick={() => void executeAction(pendingAction)}
                      className={`git-btn !h-7 !px-3 !text-[12px] ${
                        pendingAction.danger ? "git-btn-danger" : "git-btn-primary"
                      }`}
                    >
                      {busy && (
                        <span
                          className="spinner !h-3 !w-3 !border-white !border-t-transparent"
                          aria-hidden="true"
                        />
                      )}
                      <span>{busy ? msg("执行中…") : pendingCtaLabel}</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </GitModal>
  );
}
