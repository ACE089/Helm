import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useApp } from "../app-store";
import { bridge } from "../bridge";
import type {
  GitCommitDetail,
  GitCommitFileStat,
  GitCommitItem,
  GitCommitLogPage,
  GitResetMode,
  RepoSummary,
} from "../bridge/types";
import { relativeTime } from "../format";
import { formatGitError } from "../git/branch-actions";
import {
  canRevertCommit,
  filterCommits,
  filterDistinctRefs,
  requiresConfirmation,
  resolveResetPlan,
  type CommitFilterScope,
} from "../git/commit-history";
import { formatDisplayPath } from "../git/path-format";
import { msg, useUiLanguage } from "../locale";
import { FileTypeBadge } from "./FileTypeBadge";
import { GitModal } from "./GitControls";
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconCheck,
  IconCopy,
  IconGitBranch,
  IconGitCommit,
  IconRefresh,
  IconSearch,
  IconX,
} from "./Icons";
import { isImeComposing } from "./ime";
import { gitStatusFileNameClass, LineCounts } from "./ReviewVisuals";
import "./git-dialogs.css";

const PAGE_SIZE = 40;

type ActionTab = "reset" | "revert";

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

function renderWithHighlightedHash(text: string, hash: string | null) {
  if (!hash) return text;
  const idx = text.indexOf(hash);
  if (idx < 0) return text;
  return (
    <>
      {text.slice(0, idx)}
      <code className="git-history-inline-hash">{hash}</code>
      {text.slice(idx + hash.length)}
    </>
  );
}

export interface GitCommitHistoryDialogProps {
  cwd: string;
  repo: RepoSummary;
  aiBusy: boolean;
  onClose: () => void;
  onChanged: () => void;
}

export function GitCommitHistoryDialog({
  cwd,
  repo,
  aiBusy,
  onClose,
  onChanged,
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
  const [selectedHash, setSelectedHash] = useState<string | null>(null);

  const [detailCache, setDetailCache] = useState<Record<string, GitCommitDetail>>({});
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [actionTab, setActionTab] = useState<ActionTab>("reset");
  const [resetMode, setResetMode] = useState<GitResetMode>("mixed");
  const [confirmed, setConfirmed] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [copiedHash, setCopiedHash] = useState(false);

  const loadSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const loadInitialLog = useCallback(async (toastOnDone = false) => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setLoadingMore(false);
    setConfirmed(false);
    setLogError(null);
    setActionError(null);
    try {
      const page = await bridge.gitCommitLog(cwd, repo.relPath, PAGE_SIZE, 0);
      if (seq !== loadSeqRef.current) return;
      setLog(page);
      setCommits(page.commits);
      setDetailCache({});
      setSelectedHash((prev) =>
        prev && page.commits.some((c) => c.hash === prev)
          ? prev
          : page.commits[0]?.hash ?? null,
      );
      if (toastOnDone) showToast(msg("已刷新提交历史"), "info");
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setLogError(formatGitError(err));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [cwd, repo.relPath, showToast]);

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
        page.head !== log.head || page.branch !== log.branch || page.detached !== log.detached ||
        page.upstream !== log.upstream || page.unpushedCommits !== log.unpushedCommits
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

  // Reset confirmation and inline error whenever the user changes target or mode.
  useEffect(() => {
    setConfirmed(false);
    setActionError(null);
  }, [selectedHash, resetMode, actionTab]);

  // Always compute reset plan against the FULL loaded history (never the filtered list).
  const resetPlan = useMemo(
    () => resolveResetPlan(commits, selectedHash),
    [commits, selectedHash],
  );
  const revertCheck = useMemo(
    () => (selectedCommit ? canRevertCommit(selectedCommit) : null),
    [selectedCommit],
  );
  const impact = selectedDetail?.resetImpact;
  const resetImpact = impact?.head === log?.head && impact?.target === resetPlan.targetHash
    ? impact
    : undefined;
  const pushedAffectedCount = resetImpact?.pushedCount ?? 0;

  const needsConfirm =
    actionTab === "reset" &&
    resetPlan.canReset &&
    resetImpact !== undefined &&
    requiresConfirmation(resetMode, pushedAffectedCount);

  const operationBlocked = Boolean(log?.operationInProgress);
  const canExecute =
    !busy &&
    !loading &&
    !logError &&
    !operationBlocked &&
    Boolean(log?.head) &&
    selectedCommit !== null &&
    (actionTab === "reset"
      ? resetPlan.canReset && resetImpact !== undefined && (!needsConfirm || confirmed)
      : revertCheck?.ok === true);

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

  const handleExecute = async () => {
    if (!canExecute || !log?.head || !selectedCommit) return;
    setBusy(true);
    setActionError(null);
    const expectedBranch = log.detached ? null : log.branch;
    try {
      if (actionTab === "reset") {
        if (!resetPlan.targetHash) return;
        const res = await bridge.gitResetCommit(
          cwd,
          repo.relPath,
          resetPlan.targetHash,
          resetMode,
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
      }
      onChanged();
      onClose();
    } catch (err) {
      setActionError(formatGitError(err));
      setBusy(false);
    }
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
      listRef.current
        ?.querySelector<HTMLElement>(`[data-hash="${nextCommit.hash}"]`)
        ?.scrollIntoView({ block: "nearest" });
    });
  };

  const modeOptions: {
    mode: GitResetMode;
    title: string;
    flag: string;
    desc: string;
    badge?: string;
    danger?: boolean;
  }[] = [
    {
      mode: "mixed",
      title: msg("保留到工作区"),
      flag: "--mixed",
      desc: msg("改动转为未暂存，便于继续修改"),
      badge: msg("默认"),
    },
    {
      mode: "soft",
      title: msg("保留在暂存区"),
      flag: "--soft",
      desc: msg("改动保持已暂存，可直接重新提交"),
    },
    {
      mode: "hard",
      title: msg("彻底丢弃"),
      flag: "--hard",
      desc: msg("移除所选提交及所有本地改动"),
      badge: msg("危险"),
      danger: true,
    },
  ];

  const primaryCtaLabel =
    actionTab === "revert"
      ? msg("生成反向提交")
      : resetMode === "hard"
        ? msg("彻底回退")
        : resetPlan.isHeadSelection
          ? msg("撤销本次提交")
          : msg("回退到此提交");

  const confirmText =
    resetMode === "hard" && pushedAffectedCount > 0
      ? msg("我已了解将永久丢弃代码改动并改写已推送历史")
      : resetMode === "hard"
        ? msg("我已了解将永久丢弃代码改动")
        : msg("确认改写包含已推送记录的分支历史");

  const detailTimestamp = selectedCommit
    ? new Date(selectedCommit.authoredAtMs).toLocaleString(uiLanguage, {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "";

  const isHardSelected = actionTab === "reset" && resetMode === "hard";
  const canLoadMoreInScope =
    Boolean(log?.hasMore) &&
    (filterScope === "all" || unpushedCount > loadedUnpushedCount);

  const actionSummaryText =
    actionTab === "reset"
      ? resetPlan.canReset && resetPlan.targetShortHash
        ? resetImpact
          ? msg("回退至 {hash}，当前分支将移除 {count} 个提交", {
              hash: resetPlan.targetShortHash,
              count: resetImpact.count,
            })
          : detailLoading
            ? msg("正在读取提交详情…")
            : msg("无法核对回退范围，请刷新提交历史")
        : msg("首次提交无法通过回退撤销，请直接修改文件后提交")
      : revertCheck?.ok
        ? msg("保留现有历史，新增一条抵消 {hash} 改动的提交", {
            hash: selectedCommit?.shortHash ?? "",
          })
        : revertCheck?.reason === "root"
          ? msg("首次提交不支持反向提交")
          : msg("合并提交暂不支持反向提交，请使用回退或在终端处理");

  const actionSummaryHash =
    actionTab === "reset"
      ? resetPlan.canReset
        ? resetPlan.targetShortHash
        : null
      : revertCheck?.ok
        ? selectedCommit?.shortHash ?? null
        : null;

  return (
    <GitModal
      title={`${repo.name} · ${msg("提交历史与回退")}`}
      titleExtra={
        <span className="git-history-branch-tag font-mono" title={branchLabel}>
          <IconGitBranch size={11} className="shrink-0 text-subtle" />
          <span className="max-w-[180px] truncate">{branchLabel}</span>
        </span>
      }
      icon={<IconGitCommit size={16} className="shrink-0 text-muted" />}
      width={900}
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
      onClose={onClose}
    >
      {/* Compact filter bar */}
      <div className="git-history-bar">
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

        <div className="flex shrink-0 items-center gap-2">
          {unpushedCount > 0 ? (
            <div
              role="group"
              aria-label={msg("提交范围筛选")}
              className="seg-track git-history-scope-seg"
            >
              <button
                type="button"
                aria-pressed={filterScope === "all"}
                onClick={() => setFilterScope("all")}
                className={`git-history-scope-btn ${
                  filterScope === "all" ? "seg-thumb text-ink-strong" : "text-muted hover:text-ink"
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
            <span className="inline-flex items-center gap-1.5 text-[11.5px] text-subtle">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-subtle/60" aria-hidden="true" />
              <span>{msg("已与远端同步")}</span>
            </span>
          )}
        </div>
      </div>

      {/* Main split pane */}
      <div className="git-history-grid">
        {/* Left timeline column */}
        <div
          ref={listRef}
          data-autofocus
          role="listbox"
          tabIndex={0}
          aria-label={msg("提交历史与回退")}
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

        {/* Right detail + action deck */}
        <div className="git-history-right">
          <div className="git-history-detail">
            {!selectedCommit ? (
              <div className="flex h-full items-center justify-center text-ui-xs text-subtle">
                {loading
                  ? msg("正在读取提交历史…")
                  : isFiltering
                    ? msg("没有匹配的提交记录")
                    : msg("当前分支还没有提交记录")}
              </div>
            ) : (
              <div className="flex flex-col gap-4">
                {/* Clean commit header with single-line editorial metadata */}
                <div className="flex flex-col gap-2">
                  <h3 className="m-0 break-words text-[15.5px] font-semibold leading-snug tracking-[-0.01em] text-ink-strong">
                    {selectedCommit.subject}
                  </h3>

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
                  </div>

                  {selectedCommit.body.trim() && (
                    <p className="git-history-body-card m-0 whitespace-pre-wrap break-words">
                      {selectedCommit.body.trim()}
                    </p>
                  )}
                </div>

                {/* Elevated changed-files card with embedded header */}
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
                      {selectedDetail.files.map((file) => {
                        const fmt = formatDisplayPath(file.path);
                        const oldFmt = file.oldPath ? formatDisplayPath(file.oldPath) : null;
                        const statusTag = fileStatusTag(file.status);
                        return (
                          <div
                            key={`${file.status}:${file.oldPath ?? ""}:${file.path}`}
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
                          </div>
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
            )}
          </div>

          {/* Elevated docked action deck */}
          {selectedCommit && (
            <div className="git-history-deck">
              <div className="flex flex-col gap-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div
                    role="tablist"
                    aria-label={msg("回退操作类型")}
                    className="seg-track h-7 shrink-0 p-0.5"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={actionTab === "reset"}
                      disabled={busy}
                      onClick={() => setActionTab("reset")}
                      className={`inline-flex h-full items-center rounded-[6px] px-2.5 text-[12px] font-medium transition-colors ${
                        actionTab === "reset"
                          ? "seg-thumb text-ink-strong"
                          : "text-muted hover:text-ink"
                      }`}
                    >
                      {resetPlan.isHeadSelection ? msg("撤销本次提交") : msg("回退到此提交")}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={actionTab === "revert"}
                      disabled={busy}
                      onClick={() => setActionTab("revert")}
                      className={`inline-flex h-full items-center rounded-[6px] px-2.5 text-[12px] font-medium transition-colors ${
                        actionTab === "revert"
                          ? "seg-thumb text-ink-strong"
                          : "text-muted hover:text-ink"
                      }`}
                    >
                      {msg("反向提交 (Revert)")}
                    </button>
                  </div>

                  {actionTab === "reset" && resetImpact && (
                    <span
                      className={`git-history-impact-tag tabular-nums ${
                        resetMode === "hard"
                          ? "git-history-impact-danger"
                          : pushedAffectedCount > 0
                            ? "git-history-impact-warn"
                            : "git-history-impact-neutral"
                      }`}
                    >
                      {msg("影响 {count} 个提交", { count: resetImpact.count })}
                    </span>
                  )}
                  {actionTab === "revert" && revertCheck?.ok && (
                    <span className="git-history-impact-tag git-history-impact-ok">
                      {msg("安全操作，不会改写历史")}
                    </span>
                  )}
                </div>

                <p className="m-0 text-[12px] leading-relaxed text-muted">
                  <Fragment>{renderWithHighlightedHash(actionSummaryText, actionSummaryHash)}</Fragment>
                </p>
              </div>

              {actionTab === "reset" && resetPlan.canReset && (
                <div role="radiogroup" aria-label={msg("回退模式")} className="git-mode-grid">
                  {modeOptions.map((item) => {
                    const active = resetMode === item.mode;
                    return (
                      <button
                        key={item.mode}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        data-active={active}
                        data-danger={item.danger ? "true" : undefined}
                        disabled={busy || operationBlocked}
                        onClick={() => setResetMode(item.mode)}
                        className="git-mode-card"
                      >
                        <span className="flex w-full items-center gap-1.5">
                          <span
                            className="git-mode-radio"
                            data-active={active ? "true" : undefined}
                            data-danger={item.danger ? "true" : undefined}
                            aria-hidden="true"
                          />
                          <span
                            className={`min-w-0 flex-1 truncate text-[12px] font-semibold ${
                              active && item.danger
                                ? "text-danger"
                                : active
                                  ? "text-ink-strong"
                                  : "text-ink"
                            }`}
                          >
                            {item.title}
                          </span>
                          {item.badge && (
                            <span
                              className={`shrink-0 rounded-[4px] px-1.5 py-px text-[9.5px] font-semibold ${
                                item.danger
                                  ? "bg-danger-soft text-danger"
                                  : "bg-hover text-muted"
                              }`}
                            >
                              {item.badge}
                            </span>
                          )}
                        </span>
                        <span className="font-mono text-[10.5px] text-muted">
                          {item.flag}
                        </span>
                        <span className="text-[11px] leading-snug text-subtle">
                          {item.desc}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Contextual notices */}
              {operationBlocked && (
                <div className="git-note git-note-error">
                  <IconAlertCircle size={13} className="mt-px shrink-0" />
                  <span>{msg("仓库正在进行合并或变基操作，请先完成或中止后再执行")}</span>
                </div>
              )}

              {!operationBlocked &&
                actionTab === "reset" &&
                resetPlan.canReset &&
                pushedAffectedCount > 0 && (
                  <div className="git-note git-note-warn">
                    <IconAlertTriangle size={13} className="mt-px shrink-0" />
                    <span className="min-w-0 flex-1">
                      {msg("将改写包含 {count} 个已推送提交的历史，之后需要强制推送", {
                        count: pushedAffectedCount,
                      })}
                      {revertCheck?.ok && (
                        <button
                          type="button"
                          onClick={() => setActionTab("revert")}
                          className="ml-1.5 border-none bg-transparent p-0 text-[12px] font-semibold text-warn underline underline-offset-2 hover:opacity-80"
                        >
                          {msg("改用反向提交")}
                        </button>
                      )}
                    </span>
                  </div>
                )}

              {!operationBlocked &&
                actionTab === "reset" &&
                resetPlan.canReset &&
                resetMode === "hard" &&
                log?.hasUncommittedChanges && (
                  <div className="git-note git-note-error">
                    <IconAlertTriangle size={13} className="mt-px shrink-0" />
                    <span>{msg("当前有未提交修改，彻底丢弃模式会将其一并清空")}</span>
                  </div>
                )}

              {!operationBlocked && aiBusy && (
                <div className="git-note git-note-warn">
                  <IconAlertTriangle size={13} className="mt-px shrink-0" />
                  <span>
                    {msg("当前工作区有 AI 会话正在运行，回退或反向提交可能影响进行中的任务")}
                  </span>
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

              {/* Footer confirmation & CTAs */}
              <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                {needsConfirm ? (
                  <label
                    className="git-history-confirm"
                    data-danger={resetMode === "hard" ? "true" : undefined}
                  >
                    <input
                      type="checkbox"
                      checked={confirmed}
                      disabled={busy || loading || operationBlocked}
                      onChange={(event) => setConfirmed(event.target.checked)}
                    />
                    <span className="min-w-0">{confirmText}</span>
                  </label>
                ) : (
                  <span className="min-w-0 flex-1" />
                )}

                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    className="git-btn git-btn-ghost"
                    disabled={busy}
                    onClick={onClose}
                  >
                    {msg("取消")}
                  </button>
                  <button
                    type="button"
                    className={`git-btn git-history-submit-btn ${
                      isHardSelected ? "git-btn-danger" : "git-btn-primary"
                    }`}
                    disabled={!canExecute}
                    aria-busy={busy}
                    onClick={() => void handleExecute()}
                  >
                    {busy && (
                      <span
                        className="spinner !h-3 !w-3 !border-white !border-t-transparent"
                        aria-hidden="true"
                      />
                    )}
                    <span>{busy ? msg("执行中…") : primaryCtaLabel}</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </GitModal>
  );
}
