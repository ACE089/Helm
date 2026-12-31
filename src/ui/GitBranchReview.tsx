import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { useApp } from "../app-store";
import { bridge } from "../bridge";
import type {
  GitBranchInfo, GitBranchTip, GitCommitFileStat, GitCommitItem, RepoSummary, TreeFileDiff, WorkspaceGitSnapshot,
} from "../bridge/types";
import { relativeTime } from "../format";
import { formatGitError, orderedSwitchRefs } from "../git/branch-actions";
import { branchHistoryExcludes, checkoutRef, defaultReviewBase, reviewBases, reviewingCheckout } from "../git/branch-review";
import { resolveCommitDiffBase, resolveCommitDisplayRef } from "../git/commit-history";
import { formatDisplayPath } from "../git/path-format";
import { msg, useUiLanguage } from "../locale";
import { fnv1aHex } from "../review/ledger";
import { useReviewStore } from "../review/store";
import { AnimatedHeight, Disclosure } from "./AnimatedHeight";
import { BranchDiffStream } from "./BranchDiffStream";
import { startBranchSplitResize } from "./branch-split-resize";
import { writeClipboardText } from "./clipboard";
import { FileTypeBadge } from "./FileTypeBadge";
import { GitCommitActions } from "./GitCommitActions";
import {
  AnchoredMenu, displayRef, MenuSearch, RefOptionList, useOptionKeys, useRefFilter, type RefOption,
} from "./GitControls";
import {
  IconAlertCircle, IconArrowUpDown, IconCheck, IconChevronDown, IconChevronRight,
  IconCloud, IconCopy, IconFolder, IconGitBranch, IconGitCommit, IconGitGraph, IconMoreHorizontal,
  IconSearch, IconSidebar, IconX,
} from "./Icons";
import { isImeComposing } from "./ime";
import { firstCharacter } from "./project-avatar";
import { REVIEW_ESCAPE_OVERLAY_SELECTOR, shouldConsumeReviewEscape } from "./review-selection";
import { HoverHighlight, SelectionThumb } from "./SelectionMotion";
import { gitStatusFileNameClass, gitStatusLabel, LineCounts } from "./ReviewVisuals";
import { useBranchComparison, useBranchHistory, type BranchComparisonState } from "./use-branch-history";
import "./branch-review.css";

type Mode = "history" | "comparison";
const DIFF_CACHE_LIMIT = 60;

interface BranchReviewProps {
  cwd: string;
  tabId: string;
  snapshot: WorkspaceGitSnapshot | null;
  snapshotError: string | null;
  revision: number;
  aiBusy: boolean;
  isWide: boolean;
  initialRepoRelPath?: string | null;
  initialRepoSeq?: number;
  onOpenFullscreen?: () => void;
  onJumpToFile: (path: string, line?: number, newTab?: boolean) => void;
  onChanged: () => void;
}

interface Choice {
  target?: string;
  base?: string;
  baseNote?: string;
}

function isPinnedCommitRef(value: string | null | undefined): value is string {
  return Boolean(value && !value.startsWith("refs/") && value !== "HEAD");
}

function Picker({ label, value, title, icon, options, onSelect, search, className, variant = "inline", footer }: {
  label: string; value: string; title?: string; icon: ReactNode; options: RefOption[];
  onSelect: (key: string) => void; search?: string; className?: string; variant?: "inline" | "card";
  footer?: (close: () => void) => ReactNode;
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [query, setQuery] = useState("");
  const matches = useRefFilter(options, query);
  const close = () => { setAnchor(null); setQuery(""); };
  const pick = (item: RefOption) => {
    close();
    onSelect(item.key);
  };
  const keys = useOptionKeys(matches, pick);
  const tooltip = title ?? `${label} · ${value}`;
  return (
    <>
      <button
        type="button" aria-haspopup="menu" aria-expanded={!!anchor}
        aria-label={`${label} · ${value}`} title={tooltip}
        onClick={event => anchor ? close() : setAnchor(event.currentTarget)}
        className={className ? `branch-picker ${className}` : "branch-picker"}
      >
        {variant === "card" ? (
          <>
            <span className="branch-picker-card-icon">{icon}</span>
            <span key={value} className="branch-picker-card-value">{value}</span>
            <IconChevronDown size={12} className="branch-picker-card-chevron menu-chevron" />
          </>
        ) : (
          <>
            {icon}<span className="min-w-0 truncate">{value}</span><IconChevronDown size={11} className="menu-chevron shrink-0 opacity-65" />
          </>
        )}
      </button>
      <AnchoredMenu anchor={anchor} width={336} onClose={close} ariaLabel={label}>
        <MenuSearch value={query} onChange={setQuery} onKeyDown={keys.onKeyDown} placeholder={search} />
        <RefOptionList options={matches} activeIndex={keys.activeIndex} onPick={pick} onHover={keys.setActiveIndex} />
        {footer && <div className="git-menu-foot">{footer(close)}</div>}
      </AnchoredMenu>
    </>
  );
}

function refOptions(refs: string[], value: string | null, current: string): RefOption[] {
  return refs.map(ref => ({
    key: ref, label: displayRef(ref), tick: ref === value,
    group: ref.startsWith("refs/remotes/") ? msg("远程分支") : msg("本地分支"),
    trailing: ref === current ? msg("当前分支") : undefined,
  }));
}

function RefIcon({ value, accent }: { value: string | null; accent?: boolean }) {
  const tone = accent ? "shrink-0 text-blue" : "shrink-0 text-muted";
  if (value?.startsWith("refs/remotes/")) return <IconCloud size={13} className={tone} />;
  if (isPinnedCommitRef(value)) return <IconGitCommit size={13} className="shrink-0 text-blue" />;
  return <IconGitBranch size={13} className={tone} />;
}

function CompareTopologyGraph() {
  return (
    <svg
      className="branch-compare-graph"
      width="30"
      height="72"
      viewBox="0 0 30 72"
      fill="none"
      aria-hidden="true"
    >
      <path d="M9.5 56H20.5" className="branch-compare-graph-base" />
      <path pathLength="1" d="M6.5 53C6.5 29 11.5 16 20.3 16" className="branch-compare-graph-branch" />
      <path d="M23.5 21.5V48.5" className="branch-compare-graph-arrow" />
      <path d="M20.8 46.2L23.5 49.2L26.2 46.2" className="branch-compare-graph-arrowhead" />
      <circle cx="6.5" cy="56" r="3" className="branch-compare-graph-node" />
      <circle cx="23.5" cy="56" r="3" className="branch-compare-graph-node" />
      <circle cx="23.5" cy="16" r="3.2" className="branch-compare-graph-node-target" />
    </svg>
  );
}

function BranchTipCard({ tip, loading }: { tip?: GitBranchTip; loading?: boolean }) {
  const lang = useUiLanguage();
  const { showToast } = useApp.getState();
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    setCopied(false);
  }, [tip?.hash]);
  useEffect(() => () => {
    if (copyTimer.current) clearTimeout(copyTimer.current);
  }, []);

  if (!tip) {
    if (!loading) return null;
    return (
      <div className="branch-compare-tip branch-compare-tip-loading" aria-hidden="true">
        <span className="branch-compare-tip-skel-avatar" />
        <span className="branch-compare-tip-skel-line" />
      </div>
    );
  }

  const author = tip.authorName.trim() || msg("未知");
  const timestamp = new Date(tip.authoredAtMs).toLocaleString(lang);
  const copyLabel = msg("复制完整哈希 {hash}", { hash: tip.hash });

  const handleCopyHash = async () => {
    if (!await writeClipboardText(tip.hash)) {
      showToast(msg("复制哈希失败"), "error");
      return;
    }
    setCopied(true);
    if (copyTimer.current) clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => setCopied(false), 1500);
    showToast(msg("已复制提交哈希"), "info");
  };

  return (
    <div className="branch-compare-tip">
      <div
        className="branch-compare-tip-main"
        title={`${tip.subject}\n${author} · ${timestamp}\n${tip.hash}`}
      >
        <CommitAvatar author={tip.authorName} />
        <span className="branch-compare-tip-author" title={author}>{author}</span>
        <span className="branch-compare-tip-subject">{tip.subject}</span>
        <time className="branch-compare-tip-time" title={timestamp}>
          {relativeTime(tip.authoredAtMs, undefined, lang)}
        </time>
      </div>
      <button
        type="button"
        className="branch-compare-tip-copy"
        aria-label={copyLabel}
        title={copyLabel}
        onClick={() => void handleCopyHash()}
      >
        <span className="max-w-[9ch] truncate font-mono">{tip.shortHash}</span>
        {copied ? <IconCheck size={12.5} className="text-ok" /> : <IconCopy size={12.5} />}
      </button>
    </div>
  );
}

export interface BranchCompareBarProps {
  target: string;
  targetOptions: RefOption[];
  onSelectTarget: (next: string) => void;
  base: string | null;
  baseNote?: string;
  baseOptions: RefOption[];
  onSelectBase: (next: string, note?: string) => void;
  pinned: boolean;
  canResetPinned: boolean;
  onClearPinnedBase: () => void;
  canSwap: boolean;
  onSwap: () => void;
  canPickCommitBase: boolean;
  onPickCommitBase: () => void;
  targetTip?: GitBranchTip;
  baseTip?: GitBranchTip;
  loadingTips?: boolean;
}

export function BranchCompareBar({
  target,
  targetOptions,
  onSelectTarget,
  base,
  baseNote,
  baseOptions,
  onSelectBase,
  pinned,
  canResetPinned,
  onClearPinnedBase,
  canSwap,
  onSwap,
  canPickCommitBase,
  onPickCommitBase,
  targetTip,
  baseTip,
  loadingTips = false,
}: BranchCompareBarProps) {
  const bar = useRef<HTMLDivElement>(null);
  const previous = useRef({ target, base });
  useLayoutEffect(() => {
    const from = previous.current;
    previous.current = { target, base };
    if (!bar.current || target === from.target || target !== from.base || base !== from.target) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    // Bring the incoming branch and its tip in from the same direction.
    const timing = { duration: 210, easing: "cubic-bezier(.2,.85,.25,1)" };
    for (const row of bar.current.querySelectorAll(".branch-compare-picker-cell, .branch-compare-tip-cell")) {
      const offset = row.matches(".branch-compare-picker-target, .branch-compare-tip-target") ? 10 : -10;
      row.animate([{ translate: `0 ${offset}px`, opacity: 0.4 }, { translate: "0 0", opacity: 1 }], timing);
    }
    bar.current.querySelector(".branch-compare-swap svg")?.animate(
      [{ rotate: "0deg" }, { rotate: "180deg" }], timing,
    );
  }, [target, base]);

  const showTipTrack = Boolean(targetTip || baseTip || loadingTips);
  const targetDisplay = displayRef(target);
  const targetTitle = msg("展示此分支相对下方分支的改动 · {ref}", { ref: targetDisplay });
  const baseTitle = pinned && base
    ? baseNote
      ? `${msg("基线提交")} · ${base.slice(0, 10)} · ${baseNote}`
      : `${msg("基线提交")} · ${base.slice(0, 10)}`
    : base
      ? msg("作为参照的分支 · {ref}", { ref: displayRef(base) })
      : msg("选择基线");

  return (
    <div
      ref={bar}
      className="branch-compare-bar"
      role="group"
      aria-label={msg("基线对比分支选择")}
      data-swappable={canSwap}
      data-has-tips={showTipTrack}
    >
      <CompareTopologyGraph />

      <div className="branch-compare-picker-cell branch-compare-picker-target">
        <Picker
          label={msg("对比分支")}
          title={targetTitle}
          value={targetDisplay}
          icon={<RefIcon value={target} accent />}
          search={msg("搜索分支…")}
          variant="card"
          className="branch-picker-card branch-picker-target"
          options={targetOptions}
          onSelect={onSelectTarget}
        />
      </div>

      <div className="branch-compare-picker-cell branch-compare-picker-base">
        <Picker
          label={msg("基线分支")}
          title={baseTitle}
          icon={<RefIcon value={base} />}
          search={msg("搜索基线…")}
          variant="card"
          className={pinned ? "branch-picker-card branch-picker-pinned" : "branch-picker-card"}
          options={baseOptions}
          value={base ? (pinned ? base.slice(0, 7) : displayRef(base)) : msg("选择基线")}
          onSelect={next => onSelectBase(next, next === base ? baseNote : undefined)}
          footer={canPickCommitBase ? (close) => (
            <button
              type="button"
              className="git-menu-item"
              onClick={() => {
                close();
                onPickCommitBase();
              }}
            >
              <span className="git-menu-tick"><IconGitCommit size={12} /></span>
              <span className="git-menu-label">{msg("从提交列表选择指定提交…")}</span>
            </button>
          ) : undefined}
        />
        {pinned && canResetPinned && (
          <button
            type="button"
            onClick={onClearPinnedBase}
            title={msg("恢复默认基线")}
            aria-label={msg("恢复默认基线")}
            className="branch-icon-btn branch-compare-reset"
          >
            <IconX size={12} />
          </button>
        )}
      </div>

      {(canSwap || showTipTrack) && (
        <div className="branch-compare-bridge">
          {showTipTrack && <span aria-hidden="true" className="branch-compare-connector branch-compare-connector-top" />}
          {canSwap && (
            <button
              type="button"
              onClick={onSwap}
              title={msg("互换上下分支")}
              aria-label={msg("互换上下分支")}
              className="branch-icon-btn branch-compare-swap"
            >
              <IconArrowUpDown size={13} />
            </button>
          )}
          {showTipTrack && <span aria-hidden="true" className="branch-compare-connector branch-compare-connector-bottom" />}
        </div>
      )}

      {showTipTrack && (
        <>
          <div className="branch-compare-tip-cell branch-compare-tip-target">
            <BranchTipCard tip={targetTip} loading={loadingTips} />
          </div>
          <div className="branch-compare-tip-cell branch-compare-tip-base">
            <BranchTipCard tip={baseTip} loading={loadingTips} />
          </div>
        </>
      )}
    </div>
  );
}

function Notice({ children, error, retry, action }: {
  children: ReactNode; error?: boolean; retry?: () => void;
  action?: { label: string; onClick: () => void };
}) {
  return (
    <div role={error ? "alert" : "status"} className="flex flex-wrap items-center justify-center gap-2 px-4 py-8 text-center text-ui-sm text-muted">
      {error && <IconAlertCircle size={14} className="shrink-0 text-warn" />}
      <span className="min-w-0 break-words">{children}</span>
      {retry && <button type="button" className="text-blue hover:underline" onClick={retry}>{msg("重试")}</button>}
      {action && (
        <button type="button" className="text-blue hover:underline" onClick={action.onClick}>
          {action.label}
        </button>
      )}
    </div>
  );
}

export function GitBranchReview(props: BranchReviewProps) {
  const { cwd, snapshot, snapshotError, revision, initialRepoRelPath, initialRepoSeq } = props;
  const [path, setPath] = useState<string | undefined>(initialRepoRelPath ?? undefined);
  const [choices, setChoices] = useState<Map<string, Choice>>(() => new Map());
  const [mode, setMode] = useState<Mode>("history");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [branches, setBranches] = useState<{ rel: string; info?: GitBranchInfo; error?: string }>();
  const lastAppliedRepoSeq = useRef(initialRepoSeq ?? 0);

  useEffect(() => {
    if (!initialRepoRelPath || !initialRepoSeq || initialRepoSeq === lastAppliedRepoSeq.current) return;
    lastAppliedRepoSeq.current = initialRepoSeq;
    setPath(initialRepoRelPath);
  }, [initialRepoRelPath, initialRepoSeq]);

  const repos = snapshot?.repos ?? [];
  const repo = repos.find(item => item.relPath === path) ?? repos[0];
  const rel = repo?.relPath;
  useEffect(() => {
    if (!rel) return;
    let stopped = false;
    void bridge.gitBranches(cwd, rel).then(
      info => { if (!stopped) setBranches({ rel, info, error: info.error ?? undefined }); },
      err => { if (!stopped) setBranches({ rel, error: formatGitError(err) }); },
    );
    return () => { stopped = true; };
  }, [cwd, rel, revision, retry, repo?.branch, repo?.detached, repo?.upstream]);

  const current = repo ? checkoutRef(repo) : "HEAD";
  const choice = repo ? (choices.get(repo.relPath) ?? {}) : {};
  const info = repo && branches?.rel === repo.relPath ? branches.info : undefined;
  const branchError = repo && branches?.rel === repo.relPath ? branches.error : undefined;
  const refs = info ? orderedSwitchRefs(info) : [];
  if (repo && !refs.includes(current)) refs.unshift(current);
  // If an externally deleted branch was previously chosen, fall back smoothly to the current checkout.
  const target = choice.target && (!info || refs.includes(choice.target)) ? choice.target : current;

  const availableBases = info ? reviewBases(info, target) : [];
  const defaultBase = info ? defaultReviewBase(info, target) : null;
  const branchExcludes = info ? branchHistoryExcludes(info, target) : [];
  const chosenBaseValid = choice.base && (isPinnedCommitRef(choice.base) || !info || availableBases.includes(choice.base));
  const base = chosenBaseValid ? choice.base! : defaultBase;
  const compare = mode === "comparison";
  const comparison = useBranchComparison(
    cwd,
    rel ?? "",
    target,
    base,
    revision,
    Boolean(cwd && repo?.hasHead && info && !branchError && compare),
  );

  if (!cwd) return <Notice>{msg("请先选择工作区文件夹")}</Notice>;
  if (snapshotError && !repo) return <Notice error retry={props.onChanged}>{snapshotError}</Notice>;
  if (!snapshot) return <Notice>{msg("正在扫描工作区仓库…")}</Notice>;
  if (!repo) return <Notice>{msg("未找到 Git 仓库")}</Notice>;

  const update = (value: Choice) => setChoices(prev => new Map(prev).set(repo.relPath, value));
  const baseOptions = info ? refOptions(availableBases, base, current) : [];
  const pinned = isPinnedCommitRef(base);
  if (pinned) {
    baseOptions.unshift({
      key: base,
      label: base.slice(0, 10),
      tick: true,
      group: msg("提交列表"),
      trailing: choice.baseNote,
    });
  }

  const selectTarget = (next: string) => {
    if (next === target) return;
    const nextTarget = next === current ? undefined : next;
    if (next === base) {
      update({ target: nextTarget, base: target, baseNote: undefined });
    } else {
      update({ ...choice, target: nextTarget });
    }
  };
  const selectBase = (next: string, note?: string) => {
    update({
      ...choice,
      target: target === current ? undefined : target,
      base: next,
      baseNote: isPinnedCommitRef(next) ? note : undefined,
    });
    setMode("comparison");
  };
  const clearPinnedBase = () => {
    update({
      target: target === current ? undefined : target,
      base: undefined,
      baseNote: undefined,
    });
  };
  const canSwap = Boolean(base && !pinned && base !== target);
  const swapBranches = () => {
    if (!canSwap || !base) return;
    update({
      target: base === current ? undefined : base,
      base: target,
      baseNote: undefined,
    });
  };

  const isCheckoutTarget = target === current;

  return (
    <div className="branch-review">
      <div className="branch-toolbar">
        <div className="branch-header">
          {repos.length > 1 ? (
            <Picker
              label={msg("仓库")}
              icon={<IconFolder size={13} className="shrink-0 text-muted" />}
              value={repo.name}
              className="branch-picker-repo"
              options={repos.map(r => ({
                key: r.relPath,
                label: r.relPath === "." ? r.name : r.relPath,
                tick: r.relPath === repo.relPath,
                trailing: r.unpushedCommits > 0 ? `${r.branch} · ↑${r.unpushedCommits}` : r.branch,
              }))}
              search={msg("搜索仓库…")}
              onSelect={setPath}
            />
          ) : (
            <span className="branch-repo-name" title={repo.name}>
              {repo.name}
            </span>
          )}
          <div role="tablist" aria-label={msg("分支审查")} className="branch-tabs">
            <SelectionThumb value={mode} underline />
            <button type="button" role="tab" aria-selected={!compare} onClick={() => setMode("history")}>
              {msg("提交列表")}
            </button>
            <button type="button" role="tab" aria-selected={compare} onClick={() => setMode("comparison")}>
              {msg("基线对比")}
            </button>
          </div>
        </div>

        <AnimatedHeight className={compare ? "branch-context-bar branch-context-compare" : "branch-context-bar"}>
          {compare ? (
            <BranchCompareBar
              key={repo.relPath}
              target={target}
              targetOptions={refOptions(refs, target, current)}
              onSelectTarget={selectTarget}
              base={base}
              baseNote={choice.baseNote}
              baseOptions={baseOptions}
              onSelectBase={selectBase}
              pinned={pinned}
              canResetPinned={Boolean(defaultBase)}
              onClearPinnedBase={clearPinnedBase}
              canSwap={canSwap}
              onSwap={swapBranches}
              canPickCommitBase={repo.hasHead}
              onPickCommitBase={() => setMode("history")}
              targetTip={comparison.targetTip}
              baseTip={comparison.baseTip}
              loadingTips={Boolean(repo.hasHead && base && comparison.loading)}
            />
          ) : (
            <div className="branch-single-ref">
              <span className="branch-role-label">{msg("分支")}</span>
              <Picker
                label={msg("审查分支")}
                value={displayRef(target)}
                icon={<RefIcon value={target} />}
                search={msg("搜索分支…")}
                className="branch-picker-ref"
                options={refOptions(refs, target, current)}
                onSelect={selectTarget}
              />
              {!isCheckoutTarget && (
                <span className="branch-readonly-tag" title={msg("仅查看该分支历史，不会切换当前工作区分支")}>
                  {msg("只读")}
                </span>
              )}
            </div>
          )}
        </AnimatedHeight>
      </div>

      {branchError ? (
        <Notice error retry={() => setRetry(n => n + 1)}>{branchError}</Notice>
      ) : !info ? (
        <Notice>{msg("正在读取分支…")}</Notice>
      ) : (
        <BranchBody
          key={JSON.stringify([repo.relPath, target])}
          {...props}
          repo={repo}
          target={target}
          base={base}
          branchExcludes={branchExcludes}
          compare={compare}
          comparison={comparison}
          sidebarCollapsed={sidebarCollapsed}
          onToggleSidebar={() => setSidebarCollapsed(v => !v)}
          onSetSidebarCollapsed={setSidebarCollapsed}
          onSwitchToHistory={() => setMode("history")}
          selectBase={selectBase}
        />
      )}
    </div>
  );
}

function Filter({ value, onChange, placeholder }: {
  value: string; onChange: (value: string) => void; placeholder: string;
}) {
  return (
    <div className="branch-filter">
      <IconSearch size={13} className="shrink-0 text-subtle" />
      <input
        type="text" spellCheck={false} autoCapitalize="off" autoCorrect="off"
        placeholder={placeholder} aria-label={placeholder} value={value}
        onChange={e => onChange(e.target.value)}
        onKeyDown={e => {
          if (e.key === "Escape" && !isImeComposing(e)) {
            e.stopPropagation();
            if (value) onChange("");
            else e.currentTarget.blur();
          }
        }}
      />
      {value && (
        <button type="button" aria-label={msg("清除搜索")} onClick={() => onChange("")} className="branch-filter-clear">
          <IconX size={12} />
        </button>
      )}
    </div>
  );
}

// Keep the palette independent of repository, page order and active filters.
const AUTHOR_HUES = [20, 175, 260, 310, 90, 65, 345, 205, 235, 40, 145, 285, 115];

function CommitAvatar({ author }: { author: string }) {
  const name = author.trim().normalize().replace(/\s+/g, " ");
  const words = name.split(/[ ._-]+/).filter(Boolean);
  const initial = (word: string) => firstCharacter(word.toUpperCase());
  const initials = name.match(/\p{Script=Han}{2}$/u)?.[0]
    ?? (initial(words[0] ?? "?") + (words.length > 1 ? initial(words[words.length - 1]) : ""));
  const hue = AUTHOR_HUES[parseInt(fnv1aHex(name.toLowerCase()), 16) % AUTHOR_HUES.length];
  return (
    <span
      aria-hidden="true" className="branch-commit-avatar"
      data-single={initials === firstCharacter(initials)}
      style={{ "--author-hue": hue } as React.CSSProperties}
    >
      {initials}
    </span>
  );
}

export const CommitRow = memo(function CommitRow({ commit, target, expanded, select, children }: {
  commit: GitCommitItem; target: string; expanded: boolean; select: (item: GitCommitItem) => void; children?: ReactNode;
}) {
  const lang = useUiLanguage();
  const { showToast } = useApp.getState();
  const [bodyOpen, setBodyOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (copyTimer.current) clearTimeout(copyTimer.current);
  }, []);

  const ref = resolveCommitDisplayRef(commit.refs, target);
  const status = !commit.pushed ? <span className="text-ok">{msg("未推送")}</span>
    : ref ? (
      <span className="flex min-w-0 flex-1 items-center gap-1" title={ref.name}>
        {ref.kind !== "tag" && <IconGitBranch size={12} />}
        <span className="truncate">{ref.name}</span>
      </span>
    ) : commit.parents.length > 1 ? <span>{msg("合并")}</span> : null;
  const author = commit.authorName.trim() || msg("未知");
  const timestamp = new Date(commit.authoredAtMs).toLocaleString(lang);
  const copyLabel = msg("复制完整哈希 {hash}", { hash: commit.hash });

  const handleCopyHash = async (event: React.MouseEvent) => {
    event.stopPropagation();
    if (!await writeClipboardText(commit.hash)) {
      showToast(msg("复制哈希失败"), "error");
      return;
    }
    setCopied(true);
    if (copyTimer.current) clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => setCopied(false), 1500);
    showToast(msg("已复制提交哈希"), "info");
  };

  return (
    <div className="branch-commit" data-expanded={expanded}>
      <div
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        className="branch-commit-row"
        data-row="commit"
        onClick={() => select(commit)}
        onKeyDown={e => {
          if (e.target !== e.currentTarget || isImeComposing(e)) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            select(commit);
          }
        }}
        title={`${commit.subject}\n${author} · ${timestamp}\n${commit.hash}`}
      >
        <CommitAvatar author={commit.authorName} />
        <div className="branch-commit-heading">
          <span className="branch-commit-subject">{commit.subject}</span>
          {commit.body && (
            <button
              type="button"
              aria-expanded={bodyOpen}
              aria-label={bodyOpen ? msg("收起提交说明") : msg("展开提交说明")}
              title={bodyOpen ? msg("收起说明") : msg("查看说明")}
              className="branch-commit-more"
              onClick={e => {
                e.stopPropagation();
                setBodyOpen(v => !v);
              }}
            >
              <IconMoreHorizontal size={14} />
            </button>
          )}
        </div>
        <div className="branch-commit-meta">
          <span className="branch-commit-byline">
            <span className="max-w-[16em] truncate font-medium text-ink" title={author}>{author}</span>
            <span aria-hidden="true" className="text-subtle">·</span>
            <time className="shrink-0 tabular-nums" title={timestamp}>
              {relativeTime(commit.authoredAtMs, undefined, lang)}
            </time>
          </span>
          {(commit.isHead || status) && (
            <span className="branch-commit-refs">
              {commit.isHead && <span className="font-medium text-blue">HEAD</span>}
              {status}
            </span>
          )}
        </div>
        <button
          type="button" className="branch-commit-copy" aria-label={copyLabel} title={copyLabel}
          onClick={e => void handleCopyHash(e)}
        >
          <span className="max-w-[12ch] truncate font-mono">{commit.shortHash}</span>
          {copied ? <IconCheck size={13} className="text-ok" /> : <IconCopy size={13} />}
        </button>
        <IconChevronRight size={13} className="branch-commit-chevron text-subtle" />
      </div>
      {commit.body && (
        <Disclosure>{bodyOpen && <p className="branch-commit-body">{commit.body}</p>}</Disclosure>
      )}
      <Disclosure>{expanded && <div className="branch-commit-detail">{children}</div>}</Disclosure>
    </div>
  );
});

interface ReviewRange {
  baseTree: string;
  targetTree: string;
  files: GitCommitFileStat[];
  truncated: boolean;
}

function FileList({ range, files, selected, onSelect, progressKey, commitCount, rangeHint, headerActions }: {
  range: ReviewRange; files: GitCommitFileStat[]; selected?: string;
  onSelect: (path: string) => void; progressKey: string;
  commitCount?: number; rangeHint?: string; headerActions?: ReactNode;
}) {
  const read = useReviewStore(s => s.readProgressBySession[progressKey]);
  const { markFileRead } = useReviewStore.getState();
  const readCount = range.files.filter(file => read?.[file.path]?.fileRead).length;
  const totals = range.files.reduce((sum, file) => ({
    additions: sum.additions + (file.additions ?? 0), deletions: sum.deletions + (file.deletions ?? 0),
  }), { additions: 0, deletions: 0 });
  if (!range.files.length) {
    return (
      <>
        {headerActions && <div className="branch-files-summary">{headerActions}</div>}
        <Notice>{msg("该提交没有文件改动")}</Notice>
      </>
    );
  }
  return (
    <div className="branch-files">
      <HoverHighlight selector=".branch-file" />
      <div className="branch-files-summary" title={rangeHint}>
        <span className="inline-flex items-center gap-1.5">
          {commitCount !== undefined && (
            <>
              <span className="tabular-nums">{msg("{count} 次提交", { count: commitCount })}</span>
              <span aria-hidden="true" className="text-subtle">·</span>
            </>
          )}
          <span className="tabular-nums">{msg("{count} 个文件", { count: range.files.length })}</span>
          <LineCounts {...totals} />
          {readCount > 0 && (
            <span className="tabular-nums text-subtle">
              {msg("已读 {read}/{total}", { read: readCount, total: range.files.length })}
            </span>
          )}
        </span>
        {headerActions && (
          <span className="inline-flex items-center gap-0.5">{headerActions}</span>
        )}
      </div>
      {range.truncated && (
        <div className="px-2 pb-1 text-ui-xs text-warn">
          {msg("文件过多，仅显示前 {count} 个", { count: range.files.length })}
        </div>
      )}
      {!files.length && <Notice>{msg("没有匹配的文件")}</Notice>}
      {files.map(stat => {
        const { fileName, compactDir } = formatDisplayPath(stat.path);
        const isRead = read?.[stat.path]?.fileRead ?? false;
        const label = stat.oldPath ? `${stat.oldPath} → ${stat.path}` : stat.path;
        return (
          <div key={stat.path} className="branch-file" data-selected={selected === stat.path} data-read={isRead}>
            <button
              type="button" data-row="file" data-file-path={stat.path} className="branch-file-main"
              aria-current={selected === stat.path ? "true" : undefined}
              title={`${gitStatusLabel(stat.status)} · ${label}`}
              onClick={() => onSelect(stat.path)}
            >
              <FileTypeBadge fileName={stat.path} />
              <span className="min-w-0 flex-1">
                <span className={`block truncate text-ui-sm font-medium ${gitStatusFileNameClass(stat.status)}`}>
                  {fileName}
                </span>
                {(compactDir || stat.oldPath) && (
                  <span className="block truncate text-ui-xs text-subtle">
                    {stat.oldPath ? label : compactDir}
                  </span>
                )}
              </span>
              <LineCounts additions={stat.additions} deletions={stat.deletions} />
            </button>
            <button
              type="button" aria-pressed={isRead} className="branch-read"
              title={isRead ? msg("标为未读") : msg("标为已读")}
              aria-label={isRead ? msg("标为未读") : msg("标为已读")}
              onClick={() => markFileRead({ sessionKey: progressKey, workspaceRelPath: stat.path, read: !isRead })}
            >
              <IconCheck size={13} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

function fileButton(list: HTMLDivElement, path: string) {
  return Array.from(list.querySelectorAll<HTMLElement>('[data-row="file"]:not([inert] *)'))
    .find(button => button.dataset.filePath === path);
}

interface StreamSnapshot {
  range: ReviewRange;
  files: GitCommitFileStat[];
  activePath: string;
  rangeKey: string;
  progressKey: string;
  width?: number;
}

function BranchBody({
  cwd, tabId, repo, target, base, branchExcludes, compare, comparison, sidebarCollapsed, onToggleSidebar,
  onSetSidebarCollapsed, selectBase, onSwitchToHistory, isWide, revision, aiBusy,
  onOpenFullscreen, onJumpToFile, onChanged,
}: BranchReviewProps & {
  repo: RepoSummary; target: string; base: string | null; branchExcludes: readonly string[]; compare: boolean;
  comparison: BranchComparisonState;
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  onSetSidebarCollapsed: (collapsed: boolean) => void;
  onSwitchToHistory: () => void;
  selectBase: (value: string, note?: string) => void;
}) {
  const history = useBranchHistory(cwd, repo.relPath, target, branchExcludes, revision, !compare);
  const { log, commit, detail } = history;
  const [filter, setFilter] = useState("");
  const [opened, setOpened] = useState<{ range: string; path: string } | null>(null);
  const [dismissedCompareRange, setDismissedCompareRange] = useState<string | null>(null);
  const [closingStream, setClosingStream] = useState<StreamSnapshot | null>(null);
  const [scrollRequest, setScrollRequest] = useState<{ range: string; path: string; seq: number; instant?: boolean } | null>(null);
  const width = useApp(s => s.workspace.reviewListWidth);
  const { setReviewListWidth } = useApp.getState();
  const root = useRef<HTMLDivElement>(null);
  const sidebarRef = useRef<HTMLDivElement>(null);
  const streamPaneRef = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listScrollTop = useRef(0);
  const scrollSeq = useRef(0);
  const drag = useRef<(() => void) | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastStream = useRef<StreamSnapshot | null>(null);
  const diffCache = useRef<Map<string, Promise<TreeFileDiff>>>(new Map());

  const cancelClosingStream = useCallback(() => {
    if (closeTimer.current) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
    setClosingStream(null);
  }, []);

  useEffect(() => () => {
    drag.current?.();
    if (closeTimer.current) clearTimeout(closeTimer.current);
  }, []);

  // Avoid showing a closing diff from the previous tab when switching between history and comparison.
  useEffect(() => {
    cancelClosingStream();
  }, [compare, cancelClosingStream]);

  const loadTreeDiff = useCallback((baseTree: string, targetTree: string, filePath: string, oldPath: string | null) => {
    const key = JSON.stringify([cwd, repo.relPath, baseTree, targetTree, filePath, oldPath ?? null]);
    const cache = diffCache.current;
    const hit = cache.get(key);
    if (hit) {
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    const pending = bridge.reviewTreeFileDiff(cwd, repo.relPath, baseTree, targetTree, filePath, oldPath)
      .catch(err => {
        if (cache.get(key) === pending) cache.delete(key);
        throw err;
      });
    cache.set(key, pending);
    if (cache.size > DIFF_CACHE_LIMIT) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    return pending;
  }, [cwd, repo.relPath]);

  const selectedRange = useMemo<ReviewRange | undefined>(() =>
    commit && detail ? {
      baseTree: resolveCommitDiffBase(commit), targetTree: commit.hash,
      files: detail.files, truncated: detail.truncated,
    } : undefined, [commit, detail]);
  const range = compare ? comparison.data : selectedRange;
  const rangeKey = JSON.stringify([range?.baseTree, range?.targetTree]);
  const progressKey = JSON.stringify(["branch", cwd, repo.relPath, rangeKey]);
  const query = compare ? filter.trim().toLowerCase() : "";
  const files = useMemo(() => {
    if (!range) return [];
    if (!query) return range.files;
    return range.files.filter(f => f.path.toLowerCase().includes(query) || f.oldPath?.toLowerCase().includes(query));
  }, [range, query]);
  const explicitIndex = opened?.range === rangeKey ? files.findIndex(f => f.path === opened.path) : -1;
  const compareAutoOpen = Boolean(compare && isWide && range?.files.length && dismissedCompareRange !== rangeKey);
  const index = explicitIndex >= 0 ? explicitIndex : compareAutoOpen && files.length ? 0 : -1;
  const active = files[index];
  const singleDiff = !isWide && Boolean(active);
  const diffOpen = isWide && Boolean((active && range && files.length > 0) || compareAutoOpen);
  const effectiveSidebarCollapsed = Boolean(isWide && diffOpen && sidebarCollapsed);

  if (isWide && active && range && files.length > 0) {
    lastStream.current = { range, files, activePath: active.path, rangeKey, progressKey };
  }

  const selectFile = useCallback((filePath: string, opts?: { instant?: boolean }) => {
    const enteringNarrowDiff = !isWide && !singleDiff;
    if (enteringNarrowDiff && list.current) {
      listScrollTop.current = list.current.scrollTop;
    }
    cancelClosingStream();
    setDismissedCompareRange(null);
    setOpened({ range: rangeKey, path: filePath });
    scrollSeq.current += 1;
    setScrollRequest({
      range: rangeKey,
      path: filePath,
      seq: scrollSeq.current,
      instant: opts?.instant ?? (!diffOpen || enteringNarrowDiff),
    });
  }, [isWide, singleDiff, diffOpen, rangeKey, cancelClosingStream]);

  const handleScrollspyPath = useCallback((filePath: string) => {
    setOpened({ range: rangeKey, path: filePath });
    if (isWide && !effectiveSidebarCollapsed && list.current) {
      fileButton(list.current, filePath)?.scrollIntoView({ block: "nearest" });
    }
  }, [rangeKey, isWide, effectiveSidebarCollapsed]);

  const back = useCallback(() => setOpened(null), []);

  const comparisonKey = compare ? rangeKey : null;
  const closeDiff = useCallback(() => {
    if (isWide && lastStream.current) {
      const reducedMotion = typeof window !== "undefined"
        && typeof window.matchMedia === "function"
        && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (!reducedMotion) {
        const measuredWidth = Math.round(streamPaneRef.current?.getBoundingClientRect().width ?? 0);
        setClosingStream({
          ...lastStream.current,
          width: measuredWidth > 0 ? measuredWidth : undefined,
        });
        if (closeTimer.current) clearTimeout(closeTimer.current);
        closeTimer.current = setTimeout(() => {
          closeTimer.current = null;
          setClosingStream(null);
        }, 200);
      }
    }
    setOpened(null);
    if (comparisonKey) setDismissedCompareRange(comparisonKey);
    onSetSidebarCollapsed(false);
  }, [isWide, comparisonKey, onSetSidebarCollapsed]);

  const previousSingle = useRef<{ range: string; path: string } | null>(null);
  useLayoutEffect(() => {
    // Back clears the current selection before the list is shown again.
    const previous = previousSingle.current;
    if (!singleDiff && previous?.range === rangeKey && list.current) {
      list.current.scrollTop = listScrollTop.current;
      const selected = fileButton(list.current, previous.path);
      selected?.focus({ preventScroll: true });
      selected?.scrollIntoView({ block: "nearest" });
    }
    previousSingle.current = singleDiff ? { range: rangeKey, path: active.path } : null;
  }, [singleDiff, rangeKey, active?.path]);

  useEffect(() => {
    if (!singleDiff) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!shouldConsumeReviewEscape(e, root.current, { overlaySelector: REVIEW_ESCAPE_OVERLAY_SELECTOR })) return;
      e.preventDefault();
      back();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [singleDiff, back]);

  // When a long detail above the newly selected row folds, the row may move
  // past the scrollport. Follow only that displacement, never a user's scroll.
  useLayoutEffect(() => {
    const host = list.current;
    if (!host || !commit || compare || singleDiff || !host.scrollTop) return;
    const row = host.querySelector<HTMLElement>('.branch-commit-row[aria-expanded="true"]');
    if (!row) return;
    const folding = Array.from(host.querySelectorAll<HTMLElement>(".animated-height[inert]"))
      .filter(box => box.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING);
    if (!folding.length) return;
    const keepVisible = () => {
      const offset = row.getBoundingClientRect().top - host.getBoundingClientRect().top;
      if (offset < -0.5) host.scrollTop += offset;
    };
    keepVisible();
    const resize = new ResizeObserver(entries => {
      keepVisible();
      for (const entry of entries) {
        if (!entry.contentRect.height) resize.unobserve(entry.target);
      }
    });
    for (const box of folding) resize.observe(box);
    const stop = () => resize.disconnect();
    host.addEventListener("wheel", stop, { passive: true });
    host.addEventListener("pointerdown", stop);
    return () => {
      stop();
      host.removeEventListener("wheel", stop);
      host.removeEventListener("pointerdown", stop);
    };
  }, [commit, compare, singleDiff]);

  const { setSelected } = history;
  const selectCommit = useCallback((item: GitCommitItem) => {
    setSelected(previous => previous === item.hash ? null : item.hash);
    if (diffOpen) closeDiff();
    else setOpened(null);
  }, [setSelected, diffOpen, closeDiff]);

  const moveRow = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(event) || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const row = (event.target as HTMLElement).closest<HTMLElement>("[data-row]");
    if (!row) return;
    const rows = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(`[data-row="${row.dataset.row}"]:not([inert] *)`));
    const next = rows[rows.indexOf(row) + (event.key === "ArrowDown" ? 1 : -1)];
    event.preventDefault();
    if (!next) return;
    if (row.dataset.row === "file" && isWide && diffOpen) next.click();
    next.focus({ preventScroll: true });
    next.scrollIntoView({ block: "nearest" });
  };

  const comparisonRangeHint = compare && comparison.data
    ? `${comparison.data.baseTree.slice(0, 9)} → ${comparison.data.targetTree.slice(0, 9)}`
    : undefined;
  const canMutate = log && reviewingCheckout(repo, target, log) && !history.loading && !history.error;
  const commitHeaderActions = !compare && commit ? (
    <>
      <button
        type="button"
        className="branch-inline-action"
        onClick={() => selectBase(commit.hash, commit.subject)}
        title={msg("以此次提交为基线对比当前审查分支")}
      >
        <IconGitGraph size={11.5} />
        <span>{msg("设为基线")}</span>
      </button>
      {canMutate && log && detail && (
        <GitCommitActions
          cwd={cwd} repo={repo} aiBusy={aiBusy} log={log}
          selectedCommit={commit} selectedDetail={detail} onChanged={onChanged}
        />
      )}
    </>
  ) : undefined;

  const fileList = range && (
    <FileList
      range={range}
      files={files}
      selected={active?.path}
      onSelect={filePath => selectFile(filePath)}
      progressKey={progressKey}
      commitCount={compare ? comparison.data?.commitCount : undefined}
      rangeHint={comparisonRangeHint}
      headerActions={commitHeaderActions}
    />
  );

  const showDivider = isWide && diffOpen && !effectiveSidebarCollapsed;
  const showSidebarCollapseBtn = isWide && diffOpen && !effectiveSidebarCollapsed;
  const handleNavigation = useCallback((nextIdx: number) => {
    const nextFile = files[nextIdx];
    if (!nextFile) return;
    selectFile(nextFile.path);
    if (isWide && !effectiveSidebarCollapsed && list.current) {
      fileButton(list.current, nextFile.path)?.scrollIntoView({ block: "nearest" });
    }
  }, [files, selectFile, isWide, effectiveSidebarCollapsed]);

  const activeScrollRequest = scrollRequest?.range === rangeKey ? scrollRequest : null;
  const renderStream = isWide
    ? (active && range && files.length > 0
      ? { snapshot: { range, files, activePath: active.path, rangeKey, progressKey }, closing: false }
      : closingStream
        ? { snapshot: closingStream, closing: true }
        : null)
    : (active && range && files.length > 0
      ? { snapshot: { range, files, activePath: active.path, rangeKey, progressKey }, closing: false }
      : null);

  const sidebarClass = isWide
    ? `branch-sidebar branch-sidebar-wide ${
        effectiveSidebarCollapsed
          ? "branch-sidebar-collapsed"
          : diffOpen
            ? "branch-sidebar-split"
            : "branch-sidebar-full"
      }`
    : singleDiff
      ? "hidden"
      : "branch-sidebar flex-1";

  const sidebarStyle: CSSProperties | undefined = isWide
    ? ({ "--branch-list-width": `${width}px` } as CSSProperties)
    : undefined;

  return (
    <div ref={root} className="branch-body">
      <div
        ref={sidebarRef}
        className={sidebarClass}
        style={sidebarStyle}
        aria-hidden={effectiveSidebarCollapsed || undefined}
        inert={effectiveSidebarCollapsed || undefined}
      >
        <div className="branch-filter-row">
          <div className="branch-filter-controls">
            {compare ? (
              <Filter value={filter} onChange={setFilter} placeholder={msg("过滤文件")} />
            ) : (
              <>
                <Filter
                  value={history.query}
                  onChange={value => history.setQuery(value)}
                  placeholder={msg("筛选提交信息、哈希或作者…")}
                />
                {log?.hasCurrentUser && (
                  <button
                    type="button"
                    aria-pressed={history.onlyMine}
                    className="branch-filter-pill"
                    title={msg("只显示当前 Git 用户的提交")}
                    onClick={() => history.setOnlyMine(!history.onlyMine)}
                  >
                    <span>{msg("仅看我")}</span>
                  </button>
                )}
                {!!log?.unpushedCommits && (
                  <button
                    type="button" aria-pressed={history.onlyUnpushed} className="branch-unpushed"
                    title={msg("只显示尚未推送到远程的提交")}
                    onClick={() => history.setOnlyUnpushed(!history.onlyUnpushed)}
                  >
                    <span>{msg("仅未推送")}</span>
                    <span className="font-mono tabular-nums">{log.unpushedCommits}</span>
                  </button>
                )}
              </>
            )}
          </div>
          {showSidebarCollapseBtn && (
            <button
              type="button"
              onClick={onToggleSidebar}
              title={msg("收起左侧列表")}
              aria-label={msg("收起左侧列表")}
              className="branch-icon-btn branch-sidebar-collapse-btn"
            >
              <IconSidebar size={14} />
            </button>
          )}
        </div>
        <div ref={list} onKeyDown={moveRow} className="branch-scroll"
          data-view={compare ? "comparison" : log ? "history" : undefined}>
          {!compare && <HoverHighlight selector=".branch-commit-row" />}
          {compare ? (
            !repo.hasHead ? <Notice>{msg("当前分支还没有提交记录")}</Notice>
              : !base ? (
                <Notice action={{ label: msg("前往提交列表"), onClick: onSwitchToHistory }}>
                  {msg("没有其他分支，可在提交列表中选择一次提交设为基线")}
                </Notice>
              )
              : comparison.error ? <Notice error retry={comparison.reload}>{comparison.error}</Notice>
              : !comparison.data ? <Notice>{msg("正在对比分支…")}</Notice>
              : !comparison.data.files.length ? (
                <Notice action={repo.hasHead ? { label: msg("从提交列表选择基线"), onClick: onSwitchToHistory } : undefined}>
                  {comparison.data.commitCount > 0
                    ? msg("{count} 次提交，相对基线没有净文件改动", { count: comparison.data.commitCount })
                    : msg("所选分支相对基线没有文件改动")}
                </Notice>
              )
              : fileList
          ) : (
            <>
              {history.error && <Notice error retry={log ? history.loadMore : history.reload}>{history.error}</Notice>}
              {!log && !history.error && <Notice>{msg("正在读取提交历史…")}</Notice>}
              {log && !history.commits.length && (
                log.hasEarlier ? (
                  <Notice
                    action={{
                      label: history.expandingEarlier ? msg("正在读取提交历史…") : msg("查看更早历史"),
                      onClick: history.expandEarlier,
                    }}
                  >
                    {log.commits.length ? msg("当前分支没有匹配的提交记录") : msg("当前分支暂无新增提交")}
                  </Notice>
                ) : (
                  <Notice>
                    {log.commits.length ? msg("没有匹配的提交记录") : msg("当前分支还没有提交记录")}
                  </Notice>
                )
              )}
              {log && (() => {
                const branchHashes = history.showEarlier ? history.branchCommitHashes : null;
                let earlierBoundary = -1;
                if (branchHashes && branchHashes.size > 0) {
                  let sawBranchCommit = false;
                  for (let i = 0; i < history.commits.length; i += 1) {
                    if (branchHashes.has(history.commits[i].hash)) sawBranchCommit = true;
                    else if (sawBranchCommit) {
                      earlierBoundary = i;
                      break;
                    }
                  }
                }
                return history.commits.map((item, idx) => (
                  <div key={item.hash} className="branch-commit-item">
                    {idx === earlierBoundary && (
                      <div className="branch-history-divider">
                        <span>{msg("以下为更早历史")}</span>
                        <button
                          type="button"
                          className="branch-history-divider-btn"
                          onClick={history.collapseEarlier}
                        >
                          {msg("仅看本分支")}
                        </button>
                      </div>
                    )}
                    <CommitRow
                      commit={item} target={target}
                      expanded={commit === item}
                      select={selectCommit}
                    >
                      {commit === item && (
                        history.detailError ? <Notice error retry={history.retryDetail}>{history.detailError}</Notice>
                          : !detail ? <Notice>{msg("正在读取提交详情…")}</Notice> : fileList
                      )}
                    </CommitRow>
                  </div>
                ));
              })()}
              {history.canLoadMore && !history.error && (
                <button
                  type="button"
                  className="branch-load-more"
                  disabled={history.more}
                  onClick={() => void history.loadMore()}
                >
                  {history.more ? msg("正在读取提交历史…") : msg("加载更多提交")}
                </button>
              )}
              {!history.canLoadMore && log?.hasEarlier && log.commits.length > 0 && !history.error && (
                <div className="branch-earlier-wrap">
                  <button
                    type="button"
                    className="branch-load-more"
                    disabled={history.expandingEarlier}
                    onClick={history.expandEarlier}
                  >
                    {history.expandingEarlier ? msg("正在读取提交历史…") : msg("查看更早历史")}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {showDivider && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={msg("调整文件列表宽度")}
          title={msg("拖动调整宽度，向右拉至边缘可收起右侧 Diff")}
          className="branch-divider"
          onDoubleClick={() => setReviewListWidth(300)}
          onMouseDown={event => {
            if (event.button !== 0 || !root.current || !sidebarRef.current) return;
            drag.current?.();
            drag.current = startBranchSplitResize(
              event,
              root.current,
              sidebarRef.current,
              root.current.clientWidth,
              setReviewListWidth,
              closeDiff,
              () => onSetSidebarCollapsed(true),
            );
          }}
        />
      )}

      {renderStream ? (
        <div
          ref={streamPaneRef}
          className="branch-stream-pane"
          data-closing={renderStream.closing || undefined}
          aria-hidden={renderStream.closing || undefined}
          style={
            renderStream.closing && renderStream.snapshot.width
              ? ({ "--closing-stream-width": `${renderStream.snapshot.width}px` } as CSSProperties)
              : undefined
          }
        >
          <BranchDiffStream
            cwd={cwd}
            tabId={tabId}
            repo={repo}
            rangeKey={renderStream.snapshot.rangeKey}
            baseTree={renderStream.snapshot.range.baseTree}
            targetTree={renderStream.snapshot.range.targetTree}
            files={renderStream.snapshot.files}
            activePath={renderStream.snapshot.activePath}
            scrollRequest={renderStream.closing ? null : activeScrollRequest}
            progressKey={renderStream.snapshot.progressKey}
            isWide={isWide}
            sidebarCollapsed={effectiveSidebarCollapsed}
            onToggleSidebar={onToggleSidebar}
            onCloseDiff={isWide ? closeDiff : undefined}
            onBack={!isWide ? back : undefined}
            onActivePathChange={handleScrollspyPath}
            onSelectFileIndex={handleNavigation}
            onJumpToFile={target === checkoutRef(repo)
              ? (wsPath, line, newTab) => onJumpToFile(wsPath, line, newTab)
              : undefined}
            onOpenFullscreen={onOpenFullscreen}
            loadTreeDiff={loadTreeDiff}
          />
        </div>
      ) : diffOpen ? (
        <div className="branch-stream-pane flex items-center justify-center bg-canvas px-4 text-ui-sm text-muted">
          {msg("选择文件查看 Diff")}
        </div>
      ) : null}
    </div>
  );
}
