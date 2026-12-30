import {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent, type ReactNode,
} from "react";
import { useApp } from "../app-store";
import { bridge } from "../bridge";
import type {
  GitBranchInfo, GitCommitFileStat, GitCommitItem, RepoSummary, TreeFileDiff, WorkspaceGitSnapshot,
} from "../bridge/types";
import { relativeTime } from "../format";
import { formatGitError, orderedSwitchRefs } from "../git/branch-actions";
import { checkoutRef, defaultReviewBase, reviewBases, reviewingCheckout } from "../git/branch-review";
import { filterDistinctRefs, resolveCommitDiffBase } from "../git/commit-history";
import { formatDisplayPath } from "../git/path-format";
import { msg, useUiLanguage } from "../locale";
import { fnv1aHex } from "../review/ledger";
import { useReviewStore } from "../review/store";
import { BranchDiffStream } from "./BranchDiffStream";
import { writeClipboardText } from "./clipboard";
import { startColumnDrag } from "./column-drag";
import { FileTypeBadge } from "./FileTypeBadge";
import { GitCommitActions } from "./GitCommitActions";
import {
  AnchoredMenu, displayRef, MenuSearch, RefOptionList, useOptionKeys, useRefFilter, type RefOption,
} from "./GitControls";
import {
  IconAlertCircle, IconArrowLeftRight, IconArrowRight, IconCheck, IconChevronDown, IconChevronRight,
  IconCloud, IconCopy, IconFolder, IconGitBranch, IconGitCommit, IconGitGraph, IconMoreHorizontal,
  IconSearch, IconX,
} from "./Icons";
import { isImeComposing } from "./ime";
import { firstCharacter } from "./project-avatar";
import { REVIEW_ESCAPE_OVERLAY_SELECTOR, shouldConsumeReviewEscape } from "./review-selection";
import { gitStatusFileNameClass, gitStatusLabel, LineCounts } from "./ReviewVisuals";
import { useBranchComparison, useBranchHistory } from "./use-branch-history";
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

function Picker({ label, value, title, icon, options, onSelect, search, className, footer }: {
  label: string; value: string; title?: string; icon: ReactNode; options: RefOption[];
  onSelect: (key: string) => void; search?: string; className?: string;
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
        {icon}<span className="min-w-0 truncate">{value}</span><IconChevronDown size={11} className="shrink-0 opacity-65" />
      </button>
      {anchor && (
        <AnchoredMenu anchor={anchor} width={336} onClose={close} ariaLabel={label}>
          <MenuSearch value={query} onChange={setQuery} onKeyDown={keys.onKeyDown} placeholder={search} />
          <RefOptionList options={matches} activeIndex={keys.activeIndex} onPick={pick} onHover={keys.setActiveIndex} />
          {footer && <div className="git-menu-foot">{footer(close)}</div>}
        </AnchoredMenu>
      )}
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

function RefIcon({ value }: { value: string | null }) {
  if (value?.startsWith("refs/remotes/")) return <IconCloud size={13} className="shrink-0 text-muted" />;
  if (isPinnedCommitRef(value)) return <IconGitCommit size={13} className="shrink-0 text-blue" />;
  return <IconGitBranch size={13} className="shrink-0 text-muted" />;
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

  if (!cwd) return <Notice>{msg("请先选择工作区文件夹")}</Notice>;
  if (snapshotError && !repo) return <Notice error retry={props.onChanged}>{snapshotError}</Notice>;
  if (!snapshot) return <Notice>{msg("正在扫描工作区仓库…")}</Notice>;
  if (!repo) return <Notice>{msg("未找到 Git 仓库")}</Notice>;

  const current = checkoutRef(repo);
  const choice = choices.get(repo.relPath) ?? {};
  const info = branches?.rel === repo.relPath ? branches.info : undefined;
  const branchError = branches?.rel === repo.relPath ? branches.error : undefined;
  const refs = info ? orderedSwitchRefs(info) : [];
  if (!refs.includes(current)) refs.unshift(current);
  // If an externally deleted branch was previously chosen, fall back smoothly to the current checkout.
  const target = choice.target && (!info || refs.includes(choice.target)) ? choice.target : current;
  const update = (value: Choice) => setChoices(prev => new Map(prev).set(repo.relPath, value));

  const availableBases = info ? reviewBases(info, target) : [];
  const defaultBase = info ? defaultReviewBase(info, target) : null;
  const chosenBaseValid = choice.base && (isPinnedCommitRef(choice.base) || !info || availableBases.includes(choice.base));
  const base = chosenBaseValid ? choice.base! : defaultBase;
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

  const compare = mode === "comparison";
  const isCheckoutTarget = target === current;
  const baseTitle = pinned
    ? choice.baseNote
      ? `${msg("基线提交")} · ${base.slice(0, 10)} · ${choice.baseNote}`
      : `${msg("基线提交")} · ${base.slice(0, 10)}`
    : base
      ? `${msg("基线分支")} · ${displayRef(base)}`
      : msg("选择基线");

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
            <button type="button" role="tab" aria-selected={!compare} onClick={() => setMode("history")}>
              {msg("提交列表")}
            </button>
            <button type="button" role="tab" aria-selected={compare} onClick={() => setMode("comparison")}>
              {msg("基线对比")}
            </button>
          </div>
        </div>

        <div className="branch-context-bar">
          {compare ? (
            <div className="branch-compare-bar" role="group" aria-label={msg("基线对比分支选择")}>
              <div className="branch-compare-side">
                <span className="branch-role-label">{msg("基线")}</span>
                <Picker
                  label={msg("基线分支")}
                  title={baseTitle}
                  icon={<RefIcon value={base} />}
                  search={msg("搜索基线…")}
                  className={pinned ? "branch-picker-ref branch-picker-pinned" : "branch-picker-ref"}
                  options={baseOptions}
                  value={base ? (pinned ? base.slice(0, 7) : displayRef(base)) : msg("选择基线")}
                  onSelect={next => selectBase(next, next === base ? choice.baseNote : undefined)}
                  footer={repo.hasHead ? (close) => (
                    <button
                      type="button"
                      className="git-menu-item"
                      onClick={() => {
                        close();
                        setMode("history");
                      }}
                    >
                      <span className="git-menu-tick"><IconGitCommit size={12} /></span>
                      <span className="git-menu-label">{msg("从提交列表选择指定提交…")}</span>
                    </button>
                  ) : undefined}
                />
                {pinned && defaultBase && (
                  <button
                    type="button"
                    onClick={clearPinnedBase}
                    title={msg("恢复默认基线")}
                    aria-label={msg("恢复默认基线")}
                    className="branch-icon-btn"
                  >
                    <IconX size={11.5} />
                  </button>
                )}
              </div>

              <IconArrowRight size={13} className="branch-compare-arrow" />

              <div className="branch-compare-side">
                <span className="branch-role-label">{msg("对比")}</span>
                <Picker
                  label={msg("对比分支")}
                  value={displayRef(target)}
                  icon={<RefIcon value={target} />}
                  search={msg("搜索分支…")}
                  className="branch-picker-ref"
                  options={refOptions(refs, target, current)}
                  onSelect={selectTarget}
                />
              </div>

              {canSwap && (
                <button
                  type="button"
                  onClick={swapBranches}
                  title={msg("互换基线与对比分支")}
                  aria-label={msg("互换基线与对比分支")}
                  className="branch-icon-btn branch-swap-btn"
                >
                  <IconArrowLeftRight size={12.5} />
                </button>
              )}
            </div>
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
        </div>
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
          compare={compare}
          sidebarCollapsed={sidebarCollapsed}
          onToggleSidebar={() => setSidebarCollapsed(v => !v)}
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

export function CommitRow({ commit, target, expanded, select, children }: {
  commit: GitCommitItem; target: string; expanded: boolean; select: () => void; children?: ReactNode;
}) {
  const lang = useUiLanguage();
  const { showToast } = useApp.getState();
  const [bodyOpen, setBodyOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (copyTimer.current) clearTimeout(copyTimer.current);
  }, []);

  const refs = filterDistinctRefs(commit.refs, displayRef(target), target === "HEAD")
    .filter(r => r.kind !== "remote" || target !== `refs/remotes/${r.name}`);
  const ref = refs.find(r => r.kind === "tag") ?? refs[0];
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
        onClick={select}
        onKeyDown={e => {
          if (e.target !== e.currentTarget || isImeComposing(e)) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            select();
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
        <IconChevronRight size={13} className={`branch-commit-chevron text-subtle transition-transform ${expanded ? "rotate-90" : ""}`} />
      </div>
      {bodyOpen && commit.body && (
        <p className="branch-commit-body">{commit.body}</p>
      )}
      {expanded && <div className="branch-commit-detail">{children}</div>}
    </div>
  );
}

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

function BranchBody({
  cwd, tabId, repo, target, base, compare, sidebarCollapsed, onToggleSidebar,
  selectBase, onSwitchToHistory, isWide, revision, aiBusy, onOpenFullscreen, onJumpToFile, onChanged,
}: BranchReviewProps & {
  repo: RepoSummary; target: string; base: string | null; compare: boolean;
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  onSwitchToHistory: () => void;
  selectBase: (value: string, note?: string) => void;
}) {
  const history = useBranchHistory(cwd, repo.relPath, target, revision, !compare);
  const comparison = useBranchComparison(cwd, repo.relPath, target, base, revision, compare);
  const { log, commit, detail } = history;
  const [collapsed, setCollapsed] = useState(false);
  const [filter, setFilter] = useState("");
  const [opened, setOpened] = useState<{ range: string; path: string } | null>(null);
  const [scrollRequest, setScrollRequest] = useState<{ range: string; path: string; seq: number; instant?: boolean } | null>(null);
  const [dragWidth, setDragWidth] = useState<number>();
  const width = useApp(s => s.workspace.reviewListWidth);
  const { setReviewListWidth } = useApp.getState();
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listScrollTop = useRef(0);
  const scrollSeq = useRef(0);
  const drag = useRef<(() => void) | null>(null);
  const diffCache = useRef<Map<string, Promise<TreeFileDiff>>>(new Map());
  useEffect(() => () => drag.current?.(), []);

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
    !collapsed && commit && detail ? {
      baseTree: resolveCommitDiffBase(commit), targetTree: commit.hash,
      files: detail.files, truncated: detail.truncated,
    } : undefined, [collapsed, commit, detail]);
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
  const index = explicitIndex >= 0 ? explicitIndex : isWide && files.length ? 0 : -1;
  const active = files[index];
  const singleDiff = !isWide && Boolean(active);

  const selectFile = useCallback((filePath: string, opts?: { instant?: boolean }) => {
    const enteringNarrowDiff = !isWide && !singleDiff;
    if (enteringNarrowDiff && list.current) {
      listScrollTop.current = list.current.scrollTop;
    }
    setOpened({ range: rangeKey, path: filePath });
    scrollSeq.current += 1;
    setScrollRequest({
      range: rangeKey,
      path: filePath,
      seq: scrollSeq.current,
      instant: opts?.instant ?? enteringNarrowDiff,
    });
  }, [isWide, singleDiff, rangeKey]);

  const handleScrollspyPath = useCallback((filePath: string) => {
    setOpened({ range: rangeKey, path: filePath });
    if (isWide && !sidebarCollapsed && list.current) {
      const targetBtn = Array.from(list.current.querySelectorAll<HTMLElement>('[data-row="file"]'))
        .find(el => el.dataset.filePath === filePath);
      targetBtn?.scrollIntoView({ block: "nearest" });
    }
  }, [rangeKey, isWide, sidebarCollapsed]);

  const back = useCallback(() => setOpened(null), []);

  const previousSingle = useRef(false);
  useLayoutEffect(() => {
    if (!singleDiff && previousSingle.current && list.current) {
      list.current.scrollTop = listScrollTop.current;
      const selected = list.current.querySelector<HTMLElement>('[data-row="file"][aria-current="true"]');
      selected?.focus({ preventScroll: true });
      selected?.scrollIntoView({ block: "nearest" });
    }
    previousSingle.current = singleDiff;
  }, [singleDiff]);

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

  const selectCommit = (item: GitCommitItem) => {
    const closing = commit === item && !collapsed;
    history.setSelected(item.hash);
    setCollapsed(closing);
    back();
  };

  const moveRow = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(event) || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const row = (event.target as HTMLElement).closest<HTMLElement>("[data-row]");
    if (!row) return;
    const rows = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(`[data-row="${row.dataset.row}"]`));
    const next = rows[rows.indexOf(row) + (event.key === "ArrowDown" ? 1 : -1)];
    event.preventDefault();
    if (!next) return;
    if (row.dataset.row === "commit" || isWide) next.click();
    next.focus({ preventScroll: true });
    next.scrollIntoView({ block: "nearest" });
  };

  const comparisonRangeHint = compare && comparison.data
    ? `${comparison.data.baseTree.slice(0, 9)} → ${comparison.data.targetTree.slice(0, 9)}`
    : undefined;
  const canMutate = log && reviewingCheckout(repo, target, log) && !history.loading && !history.error;
  const commitHeaderActions = !compare && commit && !collapsed ? (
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

  const showSplit = isWide && Boolean(range?.files.length || (!compare && !collapsed && commit && !history.detailError));
  const hideSidebar = singleDiff || (showSplit && sidebarCollapsed && files.length > 0);
  const handleNavigation = useCallback((nextIdx: number) => {
    const nextFile = files[nextIdx];
    if (!nextFile) return;
    selectFile(nextFile.path);
    if (isWide && !sidebarCollapsed && list.current) {
      const targetBtn = Array.from(list.current.querySelectorAll<HTMLElement>('[data-row="file"]'))
        .find(el => el.dataset.filePath === nextFile.path);
      targetBtn?.scrollIntoView({ block: "nearest" });
    }
  }, [files, selectFile, isWide, sidebarCollapsed]);

  const activeScrollRequest = scrollRequest?.range === rangeKey ? scrollRequest : null;

  return (
    <div ref={root} className="branch-body">
      <div
        className={hideSidebar ? "hidden" : `branch-sidebar ${showSplit ? "branch-split" : "flex-1"}`}
        style={showSplit ? { width: dragWidth ?? width, maxWidth: "calc(100% - 360px)" } : undefined}
      >
        {showSplit && (
          <div
            role="separator" aria-orientation="vertical" aria-label={msg("调整文件列表宽度")}
            className="branch-divider"
            onDoubleClick={() => setReviewListWidth(300)}
            onMouseDown={event => {
              if (!root.current) return;
              const max = Math.min(640, root.current.clientWidth - 360);
              drag.current = startColumnDrag(event, {
                startWidth: event.currentTarget.parentElement!.clientWidth, direction: 1, min: 250, max,
                onChange: next => setDragWidth(next),
                onEnd: (next, _, moved) => { setDragWidth(undefined); if (moved) setReviewListWidth(next); },
              });
            }}
          />
        )}
        <div className="branch-filter-row">
          {compare ? (
            <Filter value={filter} onChange={setFilter} placeholder={msg("过滤文件")} />
          ) : (
            <>
              <Filter
                value={history.query}
                onChange={value => {
                  history.setQuery(value);
                  setCollapsed(false);
                }}
                placeholder={msg("筛选提交信息、哈希或作者…")}
              />
              {!!log?.unpushedCommits && (
                <button
                  type="button" aria-pressed={history.scope === "unpushed"} className="branch-unpushed"
                  title={msg("只显示尚未推送到远程的提交")}
                  onClick={() => {
                    history.setScope(history.scope === "all" ? "unpushed" : "all");
                    setCollapsed(false);
                  }}
                >
                  <span>{msg("仅未推送")}</span>
                  <span className="font-mono tabular-nums">{log.unpushedCommits}</span>
                </button>
              )}
            </>
          )}
        </div>
        <div ref={list} onKeyDown={moveRow} className="branch-scroll">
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
                <Notice>
                  {log.commits.length ? msg("没有匹配的提交记录") : msg("当前分支还没有提交记录")}
                </Notice>
              )}
              {log && history.commits.map(item => (
                <CommitRow
                  key={item.hash} commit={item} target={target}
                  expanded={!collapsed && commit === item}
                  select={() => selectCommit(item)}
                >
                  {commit === item && !collapsed && (
                    history.detailError ? <Notice error retry={history.retryDetail}>{history.detailError}</Notice>
                      : !detail ? <Notice>{msg("正在读取提交详情…")}</Notice> : fileList
                  )}
                </CommitRow>
              ))}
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
            </>
          )}
        </div>
      </div>

      {active && range && files.length > 0 ? (
        <BranchDiffStream
          cwd={cwd}
          tabId={tabId}
          repo={repo}
          rangeKey={rangeKey}
          baseTree={range.baseTree}
          targetTree={range.targetTree}
          files={files}
          activePath={active.path}
          scrollRequest={activeScrollRequest}
          progressKey={progressKey}
          isWide={isWide}
          sidebarCollapsed={sidebarCollapsed}
          onToggleSidebar={onToggleSidebar}
          onBack={!isWide ? back : undefined}
          onActivePathChange={handleScrollspyPath}
          onSelectFileIndex={handleNavigation}
          onJumpToFile={target === checkoutRef(repo)
            ? (wsPath, line, newTab) => onJumpToFile(wsPath, line, newTab)
            : undefined}
          onOpenFullscreen={onOpenFullscreen}
          loadTreeDiff={loadTreeDiff}
        />
      ) : showSplit ? (
        <div className="flex min-h-0 min-w-0 flex-1 items-center justify-center bg-canvas px-4 text-ui-sm text-muted">
          {!compare && !detail && !history.detailError
            ? msg("正在读取提交详情…")
            : msg("选择文件查看 Diff")}
        </div>
      ) : null}
    </div>
  );
}
