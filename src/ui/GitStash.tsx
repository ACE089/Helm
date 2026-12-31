import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { createPortal } from "react-dom";
import { useApp } from "../app-store";
import type { RepoSummary } from "../bridge/types";
import { relativeTime } from "../format";
import { formatGitError } from "../git/branch-actions";
import { merging } from "../git/merge";
import {
  dropStashGroup,
  listStashGroups,
  restoreStashGroup,
  saveStashGroup,
  stashFiles,
  type StashGroup,
  type StashItem,
  type StashOutcome,
  type StashTarget,
} from "../git/stash";
import { msg, useUiLanguage } from "../locale";
import { AnchoredMenu, GitModal } from "./GitControls";
import { IconAlertTriangle, IconChevronDown, IconChevronRight, IconGitBranch, IconTrash } from "./Icons";
import { isImeComposing, useImeGuard } from "./ime";
import { clampPopoverPosition } from "./quote-menu-position";
import { useNow } from "./use-now";

export interface GitStashButtonProps {
  cwd: string;
  repos: RepoSummary[];
  disabled?: boolean;
  draftRepos: ReadonlySet<string>;
  onChanged: (repoRelPaths: string[]) => void;
}

export type StashBlockCode = "unavailable" | "merging" | "draft" | "no_head" | "empty";
export type TriCheckState = "none" | "some" | "all";
export interface StashFileItem { path: string; untracked: boolean }

interface ListState {
  status: "idle" | "loading" | "ready" | "error";
  cwd: string;
  sig: string;
  groups: StashGroup[];
  error: string;
}

interface PushRepoSnap {
  repo: RepoSummary;
  label: string;
  branchLabel: string;
  blockCode: StashBlockCode | null;
  files: StashFileItem[];
}

interface RestoreItemSnap {
  item: StashItem;
  label: string;
  branchLabel: string;
  blockCode: StashBlockCode | null;
}

type ModalState =
  | { kind: "push"; cwd: string; repos: PushRepoSnap[]; untrackedTotal: number }
  | { kind: "pop" | "drop"; cwd: string; group: StashGroup; items: RestoreItemSnap[] };

interface StashContextMenuState {
  group: StashGroup;
  left: number;
  top: number;
  popBlockedReason: string | null;
  dropBlockedReason: string | null;
  opener: HTMLButtonElement | null;
}

function IconStash({ direction, size = 14, className }: {
  direction: "in" | "out";
  size?: number;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className ? `shrink-0 ${className}` : "shrink-0"}
    >
      <path d="M7.25 7.75h-.6a2 2 0 0 0-1.9 1.37L3.25 13.75v4a2.5 2.5 0 0 0 2.5 2.5h12.5a2.5 2.5 0 0 0 2.5-2.5v-4l-1.5-4.63a2 2 0 0 0-1.9-1.37h-.6" />
      <path d="M3.25 13.75h5.25l1.25 2h4.5l1.25-2h5.25" />
      {direction === "in" ? (
        <><path d="M12 3.25v8" /><path d="m9 8.5 3 3 3-3" /></>
      ) : (
        <><path d="M12 11.25v-8" /><path d="m9 6 3-3 3 3" /></>
      )}
    </svg>
  );
}

function TriCheckbox({ state, disabled, ariaLabel, onChange }: {
  state: TriCheckState;
  disabled?: boolean;
  ariaLabel?: string;
  onChange: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = state === "some";
  }, [state]);
  return (
    <input
      ref={ref}
      type="checkbox"
      checked={state === "all"}
      disabled={disabled}
      aria-label={ariaLabel}
      onChange={onChange}
      className="h-3.5 w-3.5 shrink-0 cursor-pointer accent-[var(--blue)] disabled:cursor-default"
    />
  );
}

function CheckOption({ checked, disabled, label, onChange }: {
  checked: boolean;
  disabled: boolean;
  label: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex cursor-pointer items-center gap-2.5 rounded-lg bg-hover/80 px-3 py-2.5 text-ui-sm text-ink transition-colors hover:bg-hover">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
        className="h-3.5 w-3.5 shrink-0 cursor-pointer accent-[var(--blue)]"
      />
      <span>{label}</span>
    </label>
  );
}

export function getStashBlockCode(
  repo: RepoSummary | null | undefined,
  draftRepos: ReadonlySet<string>,
  kind: "push" | "pop" | "drop",
): StashBlockCode | null {
  if (!repo || repo.error) return "unavailable";
  if (kind === "drop") return null;
  if (!repo.indexStamp) return "unavailable";
  if (merging(repo)) return "merging";
  if (draftRepos.has(repo.relPath)) return "draft";
  if (!repo.hasHead) return "no_head";
  if (kind === "push" && !repo.staged.length && !repo.unstaged.length) return "empty";
  return null;
}

export function stashBlockMessage(code: StashBlockCode): string {
  switch (code) {
    case "unavailable": return msg("仓库状态异常或尚未就绪，暂时无法操作");
    case "merging": return msg("仓库存在冲突或正在合并，请先完成或中止后再操作");
    case "draft": return msg("此仓库有未保存的 Diff 草稿，请先保存或放弃后再操作");
    case "no_head": return msg("仓库尚未创建初始提交，无法储藏");
    case "empty": return msg("当前没有可储藏的更改");
  }
}

export function formatBranchLabel(repo: Pick<RepoSummary, "branch" | "detached">): string {
  if (repo.detached) {
    return repo.branch ? msg("分离 HEAD（{ref}）", { ref: repo.branch }) : msg("分离 HEAD");
  }
  return repo.branch || "HEAD";
}

export function formatRepoScopeLabel(
  repo: Pick<RepoSummary, "name" | "relPath">,
  repos: readonly Pick<RepoSummary, "name">[],
): string {
  const duplicated = repos.filter((item) => item.name === repo.name).length > 1;
  if (!duplicated || !repo.relPath || repo.relPath === "." || repo.relPath === repo.name) {
    return repo.name;
  }
  return `${repo.name} (${repo.relPath})`;
}

export function stashFingerprint(repos: readonly RepoSummary[]): string {
  return repos
    .filter((repo) => !repo.error && (repo.stashCount ?? 0) > 0)
    .map((repo) => `${repo.relPath}:${repo.stashCount}`)
    .join("\0");
}

export function resolveBadgeCount(
  repos: readonly RepoSummary[],
  list: Pick<ListState, "status" | "cwd" | "sig" | "groups">,
  cwd: string,
  sig: string,
): number {
  if (list.status === "ready" && list.cwd === cwd && list.sig === sig) {
    return list.groups.length;
  }
  const withStash = repos.filter((repo) => !repo.error && (repo.stashCount ?? 0) > 0);
  // Across repositories the raw count can overstate the number of features.
  return withStash.length === 1 ? withStash[0].stashCount ?? 0 : 0;
}

export function eligibleStashFiles(files: readonly StashFileItem[], includeUntracked: boolean): StashFileItem[] {
  return includeUntracked ? [...files] : files.filter((file) => !file.untracked);
}

export function repoSelectionState(
  files: readonly StashFileItem[],
  selected: ReadonlySet<string> | undefined,
  includeUntracked: boolean,
): { selectedPaths: string[]; eligibleCount: number; state: TriCheckState } {
  const eligible = eligibleStashFiles(files, includeUntracked);
  const selectedPaths = selected ? eligible.filter((f) => selected.has(f.path)).map((f) => f.path) : [];
  const state: TriCheckState =
    eligible.length === 0 || selectedPaths.length === 0
      ? "none"
      : selectedPaths.length === eligible.length
        ? "all"
        : "some";
  return { selectedPaths, eligibleCount: eligible.length, state };
}

export function findSelectedDrift(
  selectedRepos: readonly RepoSummary[],
  liveRepos: readonly RepoSummary[],
  draftRepos: ReadonlySet<string>,
  kind: "push" | "pop" | "drop",
): { drifted: boolean; blockCode: StashBlockCode | null } {
  const liveMap = new Map(liveRepos.map((repo) => [repo.relPath, repo]));
  for (const snap of selectedRepos) {
    const live = liveMap.get(snap.relPath);
    const code = getStashBlockCode(live, draftRepos, kind);
    if (code !== null) return { drifted: true, blockCode: code };
    if (!live) return { drifted: true, blockCode: null };
    if (kind === "drop") {
      if (live.stashCount !== snap.stashCount) return { drifted: true, blockCode: null };
      continue;
    }
    if (
      live.indexStamp !== snap.indexStamp ||
      live.branch !== snap.branch ||
      live.detached !== snap.detached
    ) {
      return { drifted: true, blockCode: null };
    }
  }
  return { drifted: false, blockCode: null };
}

export function formatGroupSummary(group: StashGroup, repos: readonly RepoSummary[]): string {
  const sep = msg("、");
  if (group.items.length > 1) {
    const labels = group.items.map((item) => formatRepoScopeLabel(item.repo, repos));
    const preview = labels.length <= 2 ? labels.join(sep) : `${labels.slice(0, 2).join(sep)}…`;
    return `${msg("{count} 个仓库", { count: group.items.length })} · ${preview}`;
  }
  const single = group.items[0];
  if (!single) return "";
  const ref = `stash@{${single.entry.index}}`;
  if (repos.length > 1) return `${formatRepoScopeLabel(single.repo, repos)} · ${ref}`;
  const branchMatch = /^(?:On|WIP on|index on) ([^:]+):/.exec(single.entry.subject);
  return branchMatch ? `${ref} · ${branchMatch[1].trim()}` : ref;
}

function emptyList(cwd = "", sig = ""): ListState {
  return { status: "idle", cwd, sig, groups: [], error: "" };
}

function StashRowContextMenu({
  menu, onClose, onPop, onDrop,
}: {
  menu: StashContextMenuState;
  onClose: (restoreFocus?: boolean) => void;
  onPop: () => void;
  onDrop: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    menuRef.current
      ?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')
      ?.focus({ preventScroll: true });
  }, [menu.group.key, menu.left, menu.top]);

  useEffect(() => {
    const onDown = (event: globalThis.MouseEvent) => {
      if (menuRef.current && event.target instanceof Node && !menuRef.current.contains(event.target)) {
        onClose(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isImeComposing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      onClose(true);
    };
    const onScroll = (event: Event) => {
      if (menuRef.current && event.target instanceof Node && menuRef.current.contains(event.target)) return;
      onClose(false);
    };
    const dismiss = () => onClose(false);
    document.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", dismiss);
    window.addEventListener("blur", dismiss);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("blur", dismiss);
    };
  }, [onClose]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
    );
    if (!items.length) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === "Home" ? 0
        : event.key === "End" ? items.length - 1
          : event.key === "ArrowDown" ? (index + 1) % items.length
            : (index <= 0 ? items.length : index) - 1;
    items[next]?.focus();
  };

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      data-app-context-menu
      aria-label={msg("储藏操作菜单")}
      style={{ left: menu.left, top: menu.top }}
      onMouseDown={(event) => event.stopPropagation()}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onKeyDown={onKeyDown}
      className="popover-panel fixed z-[110] flex min-w-[168px] flex-col gap-0.5 p-1 outline-none"
    >
      <button
        type="button"
        role="menuitem"
        disabled={menu.popBlockedReason !== null}
        title={menu.popBlockedReason ?? undefined}
        onClick={onPop}
        className="flex w-full items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors enabled:hover:bg-hover focus-visible:bg-hover focus-visible:outline-none disabled:cursor-default disabled:opacity-45"
      >
        <IconStash direction="out" size={13.5} className="text-muted" />
        <span>{msg("取出储藏…")}</span>
      </button>
      <div className="my-0.5 h-px bg-line" />
      <button
        type="button"
        role="menuitem"
        disabled={menu.dropBlockedReason !== null}
        title={menu.dropBlockedReason ?? undefined}
        onClick={onDrop}
        className="flex w-full items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-danger transition-colors enabled:hover:bg-danger-soft focus-visible:bg-danger-soft focus-visible:outline-none disabled:cursor-default disabled:opacity-45"
      >
        <IconTrash size={13.5} />
        <span>{msg("删除储藏…")}</span>
      </button>
    </div>,
    document.body,
  );
}

function StashMenuBody({
  repos, draftRepos, list, now, pushDisabledReason, activeContextKey,
  onPush, onPop, onOpenContextMenu, onDismissContextMenu, onRetry,
}: {
  repos: RepoSummary[];
  draftRepos: ReadonlySet<string>;
  list: ListState;
  now: number;
  pushDisabledReason: string | null;
  activeContextKey: string | null;
  onPush: () => void;
  onPop: (group: StashGroup) => void;
  onOpenContextMenu: (
    event: ReactMouseEvent<HTMLButtonElement>,
    group: StashGroup,
    popBlockedReason: string | null,
    dropBlockedReason: string | null,
  ) => void;
  onDismissContextMenu: () => void;
  onRetry: () => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const listReady = list.status === "ready";

  useEffect(() => {
    const el = containerRef.current;
    if (!el || el.contains(document.activeElement)) return;
    el.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
  }, [listReady]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const items = Array.from(
      containerRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
    );
    if (!items.length) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === "Home" ? 0
        : event.key === "End" ? items.length - 1
          : event.key === "ArrowDown" ? (index + 1) % items.length
            : (index <= 0 ? items.length : index) - 1;
    items[next]?.focus();
  };

  const liveMap = new Map(repos.map((repo) => [repo.relPath, repo]));

  return (
    <div
      ref={containerRef}
      onKeyDown={onKeyDown}
      onContextMenu={(event) => {
        event.preventDefault();
        onDismissContextMenu();
      }}
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <div className="shrink-0 p-1.5">
        <button
          type="button"
          role="menuitem"
          disabled={pushDisabledReason !== null}
          title={pushDisabledReason ?? undefined}
          onClick={onPush}
          className="git-menu-item enabled:hover:bg-hover focus-visible:bg-hover"
        >
          <IconStash direction="in" size={14} className="text-muted" />
          <span className="git-menu-label font-medium">{msg("储藏当前更改…")}</span>
        </button>
        {pushDisabledReason && <p className="px-2 pb-0.5 text-ui-xs text-subtle">{pushDisabledReason}</p>}
      </div>

      <div className="h-px shrink-0 bg-line" />

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex shrink-0 items-center justify-between pr-3">
          <div className="git-menu-caption">{msg("取出储藏")}</div>
          {list.status === "ready" && list.groups.length > 0 && (
            <span className="text-code-sm text-subtle">{list.groups.length}</span>
          )}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-1.5">
          {list.status === "loading" || list.status === "idle" ? (
            <div className="px-2 py-4 text-center text-ui-xs text-muted">{msg("正在加载储藏…")}</div>
          ) : list.status === "error" ? (
            <div className="p-1">
              <div role="alert" className="git-note git-note-error flex-col gap-1.5">
                <span>{msg("无法读取储藏：{error}", { error: list.error })}</span>
                <button type="button" onClick={onRetry} className="self-start font-medium hover:underline">
                  {msg("重试")}
                </button>
              </div>
            </div>
          ) : list.groups.length === 0 ? (
            <div className="px-2 py-4 text-center text-ui-xs text-subtle">{msg("暂无储藏")}</div>
          ) : (
            <div className="flex flex-col gap-0.5">
              {list.groups.map((group) => {
                const timeText = group.timestamp > 0 ? relativeTime(group.timestamp * 1000, now) : "";
                const popCodes = group.items.map((item) =>
                  getStashBlockCode(liveMap.get(item.repo.relPath), draftRepos, "pop"),
                );
                const dropCodes = group.items.map((item) =>
                  getStashBlockCode(liveMap.get(item.repo.relPath), draftRepos, "drop"),
                );
                const popBlocked = popCodes.length > 0 && popCodes.every((code) => code !== null);
                const dropBlocked = dropCodes.length > 0 && dropCodes.every((code) => code !== null);
                const popBlockedReason = popBlocked && popCodes[0] ? stashBlockMessage(popCodes[0]) : null;
                const dropBlockedReason = dropBlocked && dropCodes[0] ? stashBlockMessage(dropCodes[0]) : null;
                const summary = formatGroupSummary(group, repos);
                const fullRepos = group.items
                  .map((item) => formatRepoScopeLabel(item.repo, repos))
                  .join(msg("、"));
                const contextActive = activeContextKey === group.key;
                return (
                  <button
                    key={group.key}
                    type="button"
                    role="menuitem"
                    disabled={popBlocked && dropBlocked}
                    aria-disabled={popBlocked || undefined}
                    title={popBlockedReason ?? `${group.title} · ${fullRepos}`}
                    onClick={() => {
                      if (!popBlocked) onPop(group);
                    }}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      onOpenContextMenu(event, group, popBlockedReason, dropBlockedReason);
                    }}
                    className={`flex w-full items-start gap-2 rounded-md border-0 px-2 py-1.5 text-left transition-colors focus-visible:bg-hover focus-visible:outline-none disabled:cursor-default disabled:opacity-50 ${
                      contextActive ? "bg-hover" : "bg-transparent"
                    } ${popBlocked ? "cursor-default opacity-50" : "enabled:hover:bg-hover"}`}
                  >
                    <IconStash direction="out" size={14} className="mt-0.5 text-muted" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="min-w-0 truncate text-ui-sm font-medium text-ink">{group.title}</span>
                        {timeText && <span className="shrink-0 text-ui-xs text-subtle tabular-nums">{timeText}</span>}
                      </div>
                      {summary && <div className="mt-0.5 truncate text-ui-xs text-subtle">{summary}</div>}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function GitStashButton({
  cwd, repos, disabled = false, draftRepos, onChanged,
}: GitStashButtonProps) {
  useUiLanguage();
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [contextMenu, setContextMenu] = useState<StashContextMenuState | null>(null);
  const [listState, setListState] = useState<ListState>(() => emptyList(cwd));
  const [modal, setModal] = useState<ModalState | null>(null);
  const [message, setMessage] = useState("");
  const [includeUntracked, setIncludeUntracked] = useState(true);
  const [selectedFiles, setSelectedFiles] = useState<Record<string, ReadonlySet<string>>>({});
  const [expandedRepos, setExpandedRepos] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedRestoreRepos, setSelectedRestoreRepos] = useState<ReadonlySet<string>>(() => new Set());
  const [keepStash, setKeepStash] = useState(false);
  const [busy, setBusy] = useState(false);
  const [outcomes, setOutcomes] = useState<StashOutcome[] | null>(null);
  const [submitError, setSubmitError] = useState("");
  const [needsReconfirm, setNeedsReconfirm] = useState(false);

  const busyRef = useRef(false);
  const reqIdRef = useRef(0);
  const activeCwdRef = useRef(cwd);
  activeCwdRef.current = cwd;
  const reposRef = useRef(repos);
  reposRef.current = repos;
  const listRef = useRef(listState);
  listRef.current = listState;

  const ime = useImeGuard();
  const now = useNow(anchor || modal?.kind === "pop" || modal?.kind === "drop" ? 60_000 : null);

  const stashSig = stashFingerprint(repos);
  const multiRepoHasStash = repos.filter((repo) => !repo.error && (repo.stashCount ?? 0) > 0).length > 1;
  const menuOpen = Boolean(anchor);
  const badgeCount = resolveBadgeCount(repos, listState, cwd, stashSig);
  const buttonDisabled = disabled || repos.length === 0 || busy;

  const fetchGroups = useCallback((targetCwd: string, targetRepos: RepoSummary[], sig: string, forceLoading: boolean) => {
    const reqId = ++reqIdRef.current;
    setListState((prev) =>
      !forceLoading && prev.cwd === targetCwd && prev.status === "ready"
        ? prev
        : { status: "loading", cwd: targetCwd, sig, groups: [], error: "" },
    );
    listStashGroups(targetCwd, targetRepos).then(
      (groups) => {
        if (reqId === reqIdRef.current && activeCwdRef.current === targetCwd) {
          setListState({ status: "ready", cwd: targetCwd, sig, groups, error: "" });
        }
      },
      (err) => {
        if (reqId === reqIdRef.current && activeCwdRef.current === targetCwd) {
          setListState({ status: "error", cwd: targetCwd, sig, groups: [], error: formatGitError(err) });
        }
      },
    );
  }, []);

  useEffect(() => () => { reqIdRef.current += 1; }, []);

  useEffect(() => {
    reqIdRef.current += 1;
    setListState(emptyList(cwd));
    setContextMenu(null);
    setAnchor(null);
    if (!busyRef.current) {
      setModal(null);
      setOutcomes(null);
      setSubmitError("");
      setNeedsReconfirm(false);
    }
  }, [cwd]);

  useEffect(() => {
    if (disabled || !cwd) return;
    if (menuOpen) {
      fetchGroups(cwd, reposRef.current, stashSig, false);
      return;
    }
    if (multiRepoHasStash) {
      const cur = listRef.current;
      if (cur.cwd === cwd && cur.sig === stashSig && (cur.status === "ready" || cur.status === "loading")) return;
      const targets = reposRef.current.filter((repo) => !repo.error && (repo.stashCount ?? 0) > 0);
      fetchGroups(cwd, targets, stashSig, false);
    }
  }, [cwd, stashSig, menuOpen, multiRepoHasStash, disabled, fetchGroups]);

  useEffect(() => {
    if (disabled && anchor) {
      setContextMenu(null);
      setAnchor(null);
    }
  }, [disabled, anchor]);

  const closeContextMenu = useCallback((restoreFocus = false) => {
    setContextMenu((prev) => {
      if (restoreFocus) prev?.opener?.focus({ preventScroll: true });
      return null;
    });
  }, []);

  const closeMenu = useCallback(() => {
    setContextMenu(null);
    setAnchor(null);
  }, []);

  const closeModal = useCallback(() => {
    if (busyRef.current) return;
    setModal(null);
    setOutcomes(null);
    setSubmitError("");
    setNeedsReconfirm(false);
  }, []);

  const openPushModal = () => {
    if (disabled || busyRef.current || repos.length === 0) return;
    const snaps: PushRepoSnap[] = repos
      .filter(repo => repo.staged.length || repo.unstaged.length)
      .map((repo) => ({
        repo,
        label: formatRepoScopeLabel(repo, repos),
        branchLabel: formatBranchLabel(repo),
        blockCode: getStashBlockCode(repo, draftRepos, "push"),
        files: stashFiles(repo),
      }))
      .sort((a, b) => Number(!!a.blockCode) - Number(!!b.blockCode));
    if (!snaps.some((snap) => snap.blockCode === null)) return;

    const initialSelection: Record<string, ReadonlySet<string>> = {};
    let untrackedTotal = 0;
    for (const snap of snaps) {
      if (snap.blockCode === null) {
        initialSelection[snap.repo.relPath] = new Set(snap.files.map((f) => f.path));
        untrackedTotal += snap.files.filter((f) => f.untracked).length;
      } else {
        initialSelection[snap.repo.relPath] = new Set();
      }
    }

    closeMenu();
    setMessage("");
    setIncludeUntracked(untrackedTotal > 0);
    setSelectedFiles(initialSelection);
    setExpandedRepos(snaps.length === 1 && snaps[0].files.length > 0 ? new Set([snaps[0].repo.relPath]) : new Set());
    setOutcomes(null);
    setSubmitError("");
    setNeedsReconfirm(false);
    setModal({ kind: "push", cwd, repos: snaps, untrackedTotal });
  };

  const openGroupModal = (group: StashGroup, kind: "pop" | "drop") => {
    if (disabled || busyRef.current) return;
    const liveMap = new Map(repos.map((repo) => [repo.relPath, repo]));
    const items: RestoreItemSnap[] = group.items.map((item) => {
      const snapRepo = liveMap.get(item.repo.relPath) ?? { ...item.repo, indexStamp: undefined };
      return {
        item: { repo: snapRepo, entry: item.entry },
        label: formatRepoScopeLabel(snapRepo, repos),
        branchLabel: formatBranchLabel(snapRepo),
        blockCode: getStashBlockCode(liveMap.get(item.repo.relPath), draftRepos, kind),
      };
    });
    const operable = items.filter((entry) => entry.blockCode === null).map((entry) => entry.item.repo.relPath);
    if (operable.length === 0) return;

    closeMenu();
    setKeepStash(false);
    setSelectedRestoreRepos(new Set(operable));
    setOutcomes(null);
    setSubmitError("");
    setNeedsReconfirm(false);
    setModal({ kind, cwd, group, items });
  };

  const openPopModal = (group: StashGroup) => openGroupModal(group, "pop");
  const openDropModal = (group: StashGroup) => openGroupModal(group, "drop");

  const openRowContextMenu = (
    event: ReactMouseEvent<HTMLButtonElement>,
    group: StashGroup,
    popBlockedReason: string | null,
    dropBlockedReason: string | null,
  ) => {
    if (disabled || busyRef.current) return;
    const pos = clampPopoverPosition({
      x: event.clientX,
      y: event.clientY,
      width: 176,
      height: 82,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    });
    setContextMenu({
      group,
      left: pos.left,
      top: pos.top,
      popBlockedReason,
      dropBlockedReason,
      opener: event.currentTarget,
    });
  };

  // Compute active selections & drift only for selected repositories.
  const effectiveIncludeUntracked = Boolean(modal?.kind === "push" && modal.untrackedTotal > 0 && includeUntracked);
  const pushTargets: StashTarget[] = modal?.kind === "push"
    ? modal.repos
        .filter((snap) => snap.blockCode === null)
        .map((snap) => ({
          repo: snap.repo,
          paths: repoSelectionState(snap.files, selectedFiles[snap.repo.relPath], effectiveIncludeUntracked).selectedPaths,
        }))
        .filter((target) => target.paths.length > 0)
    : [];
  const restoreItems: StashItem[] = modal && modal.kind !== "push"
    ? modal.items
        .filter((snap) => snap.blockCode === null && selectedRestoreRepos.has(snap.item.repo.relPath))
        .map((snap) => snap.item)
    : [];

  const selectedReposForCheck = modal?.kind === "push"
    ? pushTargets.map((target) => target.repo)
    : restoreItems.map((item) => item.repo);

  const cwdChanged = Boolean(modal && modal.cwd !== cwd);
  const drift = modal && !busy && !needsReconfirm
    ? findSelectedDrift(selectedReposForCheck, repos, draftRepos, modal.kind)
    : { drifted: false, blockCode: null };
  const scopeChanged = cwdChanged || drift.drifted;
  const modalLocked = disabled || busy || needsReconfirm || scopeChanged;
  const hasSelection = modal?.kind === "push" ? pushTargets.length > 0 : restoreItems.length > 0;
  const canSubmit = Boolean(modal && !modalLocked && hasSelection);

  const submitModal = async () => {
    if (!modal || !canSubmit || busyRef.current) return;
    const requestCwd = modal.cwd;
    if (requestCwd !== activeCwdRef.current) return;

    busyRef.current = true;
    setBusy(true);
    setOutcomes(null);
    setSubmitError("");

    const submittedRelPaths = modal.kind === "push"
      ? pushTargets.map((target) => target.repo.relPath)
      : restoreItems.map((item) => item.repo.relPath);

    try {
      const result = modal.kind === "push"
        ? await saveStashGroup(requestCwd, pushTargets, message.trim())
        : modal.kind === "drop"
          ? await dropStashGroup(requestCwd, restoreItems)
          : await restoreStashGroup(requestCwd, restoreItems, keepStash);

      if (activeCwdRef.current !== requestCwd) return;
      onChanged(modal.kind === "drop" ? [] : submittedRelPaths);

      const failed = result.filter((item) => !item.ok);
      if (result.length > 0 && failed.length === 0) {
        const toast = result.length === 1
          ? result[0].message || (
            modal.kind === "push"
              ? msg("已储藏当前更改")
              : modal.kind === "drop"
                ? msg("已删除储藏")
                : keepStash ? msg("已应用储藏") : msg("已取出储藏")
          )
          : modal.kind === "push"
            ? msg("已储藏 {count} 个仓库的更改", { count: result.length })
            : modal.kind === "drop"
              ? msg("已删除 {count} 个仓库的储藏", { count: result.length })
              : keepStash
                ? msg("已应用 {count} 个仓库的储藏", { count: result.length })
                : msg("已取出 {count} 个仓库的储藏", { count: result.length });
        useApp.getState().showToast(toast, "info");
        setModal(null);
      } else {
        setOutcomes(result);
        if (result.length === 0) {
          setSubmitError(
            modal.kind === "push"
              ? msg("储藏失败")
              : modal.kind === "drop" ? msg("删除储藏失败") : msg("取出储藏失败"),
          );
        }
        setNeedsReconfirm(true);
      }
    } catch (err) {
      if (activeCwdRef.current !== requestCwd) return;
      onChanged(modal.kind === "drop" ? [] : submittedRelPaths);
      setSubmitError(formatGitError(err));
      setNeedsReconfirm(true);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  // Menu push availability across all repos.
  const pushCodes = repos.map((repo) => getStashBlockCode(repo, draftRepos, "push"));
  const pushDisabledReason = pushCodes.some((code) => code === null)
    ? null
    : pushCodes.length === 1 && pushCodes[0]
      ? stashBlockMessage(pushCodes[0])
      : pushCodes.every((code) => code === "empty")
        ? msg("当前没有可储藏的更改")
        : msg("当前没有可操作的仓库");

  const triggerLabel = badgeCount > 0 ? msg("储藏（{count}）", { count: badgeCount }) : msg("储藏");
  const visibleList = listState.cwd === cwd && listState.sig === stashSig ? listState : emptyList(cwd, stashSig);

  const outcomeByRelPath = new Map((outcomes ?? []).map((item) => [item.repo.relPath, item]));
  const succeededOutcomes = (outcomes ?? []).filter((item) => item.ok);
  const failedOutcomes = (outcomes ?? []).filter((item) => !item.ok);

  const driftNotice = !busy && !submitError && !outcomes && scopeChanged
    ? drift.blockCode !== null
      ? stashBlockMessage(drift.blockCode)
      : msg("所选仓库状态已变化，请关闭后重新打开以确认新范围。")
    : null;

  const isPush = modal?.kind === "push";
  const isDrop = modal?.kind === "drop";
  const modalDirection = isPush ? "in" : "out";
  const modalTitle = isPush
    ? msg("储藏当前更改")
    : isDrop ? msg("删除储藏") : keepStash ? msg("应用储藏") : msg("取出储藏");
  const modalSubmitLabel = busy
    ? (isPush ? msg("储藏中…") : isDrop ? msg("删除中…") : msg("取出中…"))
    : isPush ? msg("储藏") : isDrop ? msg("删除储藏") : keepStash ? msg("应用储藏") : msg("取出储藏");

  // Push modal toggle helpers.
  const togglePushRepo = (snap: PushRepoSnap) => {
    const eligible = eligibleStashFiles(snap.files, effectiveIncludeUntracked);
    setSelectedFiles((prev) => {
      const cur = prev[snap.repo.relPath];
      const allOn = eligible.length > 0 && eligible.every((file) => cur?.has(file.path));
      const next = new Set(allOn ? [] : [...(cur ?? []), ...eligible.map((file) => file.path)]);
      return { ...prev, [snap.repo.relPath]: next };
    });
  };

  const togglePushFile = (relPath: string, path: string) => {
    setSelectedFiles((prev) => {
      const next = new Set(prev[relPath]);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return { ...prev, [relPath]: next };
    });
  };

  const toggleExpandRepo = (relPath: string) => {
    setExpandedRepos((prev) => {
      const next = new Set(prev);
      if (next.has(relPath)) next.delete(relPath);
      else next.add(relPath);
      return next;
    });
  };

  const toggleAllPushRepos = (snaps: PushRepoSnap[], allSelected: boolean) => {
    const next: Record<string, ReadonlySet<string>> = {};
    for (const snap of snaps) {
      if (snap.blockCode !== null || allSelected) {
        next[snap.repo.relPath] = new Set();
      } else {
        const eligible = eligibleStashFiles(snap.files, effectiveIncludeUntracked);
        next[snap.repo.relPath] = new Set(eligible.map((file) => file.path));
      }
    }
    setSelectedFiles(next);
  };

  return (
    <>
      <button
        type="button"
        disabled={buttonDisabled}
        aria-label={triggerLabel}
        title={triggerLabel}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={(event) => (anchor ? closeMenu() : setAnchor(event.currentTarget))}
        className={`inline-flex h-7 min-w-7 shrink-0 items-center justify-center gap-0.5 rounded-md px-1.5 text-ui-xs transition-colors hover:bg-hover hover:text-ink disabled:cursor-default disabled:opacity-50 ${
          menuOpen ? "bg-hover text-ink" : "text-muted"
        }`}
      >
        <IconStash direction="in" size={16} />
        {badgeCount > 0 && <span className="leading-none tabular-nums">{badgeCount}</span>}
      </button>

      <AnchoredMenu anchor={anchor} width={324} onClose={closeMenu} ariaLabel={msg("储藏")}>
        {anchor && (
          <StashMenuBody
            repos={repos}
            draftRepos={draftRepos}
            list={visibleList}
            now={now}
            pushDisabledReason={pushDisabledReason}
            activeContextKey={contextMenu?.group.key ?? null}
            onPush={openPushModal}
            onPop={openPopModal}
            onOpenContextMenu={openRowContextMenu}
            onDismissContextMenu={() => closeContextMenu(false)}
            onRetry={() => fetchGroups(cwd, reposRef.current, stashSig, true)}
          />
        )}
      </AnchoredMenu>

      {anchor && contextMenu && (
        <StashRowContextMenu
          menu={contextMenu}
          onClose={closeContextMenu}
          onPop={() => openPopModal(contextMenu.group)}
          onDrop={() => openDropModal(contextMenu.group)}
        />
      )}

      {modal && (
        <GitModal
          title={modalTitle}
          icon={isDrop
            ? <IconTrash size={16} className="text-danger" />
            : <IconStash direction={modalDirection} size={17} className="text-muted" />}
          width={480}
          busy={busy}
          onClose={closeModal}
          onConfirm={isDrop ? undefined : () => { if (canSubmit) void submitModal(); }}
          footer={
            <>
              <button type="button" className="git-btn git-btn-ghost" disabled={busy} onClick={closeModal}>
                {needsReconfirm || scopeChanged ? msg("关闭") : msg("取消")}
              </button>
              <button
                type="button"
                className={`git-btn ${isDrop ? "git-btn-danger" : "git-btn-primary"}`}
                disabled={!canSubmit}
                onClick={() => void submitModal()}
              >
                {isDrop ? <IconTrash size={14} /> : <IconStash direction={modalDirection} size={14} />}
                <span>{modalSubmitLabel}</span>
              </button>
            </>
          }
        >
          <p className="text-ui-xs text-muted">
            {isPush
              ? msg("按功能储藏所选仓库和文件的更改，不受提交勾选影响。")
              : isDrop
                ? msg("删除后无法通过储藏列表恢复，不会影响当前工作区文件。")
                : keepStash
                  ? msg("仅应用更改，保留此储藏条目。")
                  : msg("取出成功后会从列表移除，发生冲突时保留。")}
          </p>

          {modal.kind === "push" ? (() => {
            const selectableRepos = modal.repos.filter(
              (snap) => snap.blockCode === null && eligibleStashFiles(snap.files, effectiveIncludeUntracked).length > 0,
            );
            const allReposSelected =
              selectableRepos.length > 0 &&
              selectableRepos.every(
                (snap) => repoSelectionState(snap.files, selectedFiles[snap.repo.relPath], effectiveIncludeUntracked).state === "all",
              );
            const onlyUntrackedAvailable =
              !effectiveIncludeUntracked &&
              modal.untrackedTotal > 0 &&
              selectableRepos.length === 0;

            return (
              <>
                <div>
                  <label htmlFor="helm-stash-message" className="git-field-label">{msg("储藏备注")}</label>
                  <input
                    id="helm-stash-message"
                    type="text"
                    data-autofocus
                    disabled={modalLocked}
                    value={message}
                    placeholder={msg("功能名称或备注（可选）…")}
                    className="git-field"
                    onChange={(event) => setMessage(event.target.value)}
                    onCompositionStart={ime.onCompositionStart}
                    onCompositionEnd={ime.onCompositionEnd}
                    onKeyDown={(event) => {
                      if (ime.isImeEvent(event)) return;
                      if (event.key === "Enter" && !event.repeat) {
                        event.preventDefault();
                        if (canSubmit) void submitModal();
                      }
                    }}
                  />
                </div>

                {modal.untrackedTotal > 0 && (
                  <CheckOption
                    checked={includeUntracked}
                    disabled={modalLocked}
                    label={msg("包含未跟踪文件（{count}）", { count: modal.untrackedTotal })}
                    onChange={setIncludeUntracked}
                  />
                )}

                {modal.repos.length > 1 && selectableRepos.length > 0 && (
                  <div className="flex items-center justify-between text-ui-xs text-muted">
                    <span>
                      {msg("已选 {count} 个文件", { count: pushTargets.reduce((n, t) => n + t.paths.length, 0) })}
                      {" · "}{msg("{count} 个仓库", { count: pushTargets.length })}
                    </span>
                    <button
                      type="button"
                      disabled={modalLocked}
                      onClick={() => toggleAllPushRepos(modal.repos, allReposSelected)}
                      className="border-0 bg-transparent p-0 text-ui-xs font-medium text-[var(--blue)] transition-opacity hover:underline disabled:opacity-50"
                    >
                      {allReposSelected ? msg("取消全选") : msg("全选")}
                    </button>
                  </div>
                )}

                <div className={modal.repos.length === 1 ? "git-repo-list !min-h-0" : "git-repo-list"}>
                  {modal.repos.map((snap) => {
                    const rel = snap.repo.relPath;
                    const blocked = snap.blockCode !== null;
                    const sel = repoSelectionState(snap.files, selectedFiles[rel], effectiveIncludeUntracked);
                    const expanded = expandedRepos.has(rel);
                    const outcome = outcomeByRelPath.get(rel);
                    return (
                      <div key={rel} className="border-t border-line first:border-t-0">
                        <div
                          className="git-repo-row"
                          data-off={blocked || sel.eligibleCount === 0}
                          data-state={outcome ? (outcome.ok ? "done" : "error") : undefined}
                        >
                          {snap.files.length > 0 ? (
                            <button
                              type="button"
                              aria-expanded={expanded}
                              aria-label={expanded ? msg("收起文件列表") : msg("展开文件列表")}
                              onClick={() => toggleExpandRepo(rel)}
                              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted transition-colors hover:bg-hover hover:text-ink"
                            >
                              {expanded ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
                            </button>
                          ) : (
                            <span className="w-5 shrink-0" />
                          )}
                          <TriCheckbox
                            state={blocked ? "none" : sel.state}
                            disabled={blocked || sel.eligibleCount === 0 || modalLocked}
                            ariaLabel={snap.label}
                            onChange={() => togglePushRepo(snap)}
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="truncate text-ui-sm font-medium text-ink">{snap.label}</span>
                              <IconGitBranch size={11} className="shrink-0 text-subtle" />
                              <span className="truncate font-mono text-ui-xs text-muted">{snap.branchLabel}</span>
                            </div>
                            {blocked && snap.blockCode && (
                              <div className="mt-0.5 text-ui-xs text-subtle">{stashBlockMessage(snap.blockCode)}</div>
                            )}
                            {outcome && !outcome.ok && (
                              <div className="mt-0.5 text-ui-xs text-[var(--danger)]">{outcome.message}</div>
                            )}
                          </div>
                          {outcome ? (
                            <span className={`shrink-0 text-ui-xs font-medium ${outcome.ok ? "text-[var(--ok)]" : "text-[var(--danger)]"}`}>
                              {outcome.ok ? msg("已完成") : msg("执行失败")}
                            </span>
                          ) : !blocked && (
                            <span className="shrink-0 text-code-sm text-muted">
                              {sel.selectedPaths.length}/{sel.eligibleCount}
                            </span>
                          )}
                        </div>
                        {expanded && snap.files.length > 0 && (
                          <div className="border-t border-line/60 bg-surface/50 py-1.5 pl-12 pr-2">
                            <div className="flex flex-col gap-0.5">
                              {snap.files.map((file) => {
                                const eligible = effectiveIncludeUntracked || !file.untracked;
                                const checked = !blocked && eligible && Boolean(selectedFiles[rel]?.has(file.path));
                                return (
                                  <label
                                    key={file.path}
                                    title={file.path}
                                    className={`flex items-center gap-2 rounded px-1.5 py-1 text-ui-xs ${
                                      eligible && !blocked ? "cursor-pointer text-ink hover:bg-hover" : "text-subtle opacity-60"
                                    }`}
                                  >
                                    <input
                                      type="checkbox"
                                      checked={checked}
                                      disabled={blocked || !eligible || modalLocked}
                                      onChange={() => togglePushFile(rel, file.path)}
                                      className="h-3.5 w-3.5 shrink-0 cursor-pointer accent-[var(--blue)] disabled:cursor-default"
                                    />
                                    {(() => {
                                      const slash = file.path.lastIndexOf("/");
                                      const name = slash >= 0 ? file.path.slice(slash + 1) : file.path;
                                      const dir = slash > 0 ? file.path.slice(0, slash) : "";
                                      return (
                                        <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
                                          <span className="max-w-full shrink-0 truncate font-medium">{name}</span>
                                          {dir && <span className="truncate text-subtle">{dir}</span>}
                                        </span>
                                      );
                                    })()}
                                    {file.untracked && (
                                      <span className="shrink-0 rounded bg-hover px-1 text-ui-xs text-subtle">
                                        {msg("未跟踪")}
                                      </span>
                                    )}
                                  </label>
                                );
                              })}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {onlyUntrackedAvailable && !submitError && !outcomes && !driftNotice && (
                  <div className="git-note git-note-info">{msg("没有可储藏的已跟踪更改，请勾选未跟踪文件")}</div>
                )}
              </>
            );
          })() : (() => {
            const timeText = modal.group.timestamp > 0 ? relativeTime(modal.group.timestamp * 1000, now) : "";
            const operableItems = modal.items.filter((entry) => entry.blockCode === null);
            const allRestoreSelected =
              operableItems.length > 0 &&
              operableItems.every((entry) => selectedRestoreRepos.has(entry.item.repo.relPath));
            const anySelectedDirty = restoreItems.some((item) => item.repo.totalChanged > 0);
            const singleItem = modal.items.length === 1 ? modal.items[0] : null;

            return (
              <>
                <div className="rounded-lg bg-hover/80 px-3 py-2.5">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="min-w-0 truncate text-ui-sm font-medium text-ink-strong">
                      {modal.group.title}
                    </span>
                    {timeText && <span className="shrink-0 text-ui-xs text-subtle tabular-nums">{timeText}</span>}
                  </div>
                  {singleItem && (
                    <div className="mt-1 flex items-center gap-1.5 text-ui-xs text-subtle">
                      <span className="font-mono">stash@{`{${singleItem.item.entry.index}}`}</span>
                      {singleItem.item.entry.oid && (
                        <><span>·</span><span className="font-mono">{singleItem.item.entry.oid.slice(0, 7)}</span></>
                      )}
                    </div>
                  )}
                </div>

                {modal.items.length > 1 && operableItems.length > 1 && (
                  <div className="flex items-center justify-between text-ui-xs text-muted">
                    <span>{msg("仓库（已选 {selected}/{total}）", { selected: restoreItems.length, total: operableItems.length })}</span>
                    <button
                      type="button"
                      disabled={modalLocked}
                      onClick={() =>
                        setSelectedRestoreRepos(
                          allRestoreSelected ? new Set() : new Set(operableItems.map((e) => e.item.repo.relPath)),
                        )
                      }
                      className="border-0 bg-transparent p-0 text-ui-xs font-medium text-[var(--blue)] transition-opacity hover:underline disabled:opacity-50"
                    >
                      {allRestoreSelected ? msg("取消全选") : msg("全选")}
                    </button>
                  </div>
                )}

                <div className={modal.items.length === 1 ? "git-repo-list !min-h-0" : "git-repo-list"}>
                  {modal.items.map((entry) => {
                    const rel = entry.item.repo.relPath;
                    const blocked = entry.blockCode !== null;
                    const checked = !blocked && selectedRestoreRepos.has(rel);
                    const outcome = outcomeByRelPath.get(rel);
                    return (
                      <label
                        key={`${rel}:${entry.item.entry.index}`}
                        className="git-repo-row cursor-pointer"
                        data-off={blocked}
                        data-state={outcome ? (outcome.ok ? "done" : "error") : undefined}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          aria-label={entry.label}
                          disabled={blocked || modalLocked}
                          onChange={() =>
                            setSelectedRestoreRepos((prev) => {
                              const next = new Set(prev);
                              if (next.has(rel)) next.delete(rel);
                              else next.add(rel);
                              return next;
                            })
                          }
                          className="h-3.5 w-3.5 shrink-0 cursor-pointer accent-[var(--blue)] disabled:cursor-default"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate text-ui-sm font-medium text-ink">{entry.label}</span>
                            <IconGitBranch size={11} className="shrink-0 text-subtle" />
                            <span className="truncate font-mono text-ui-xs text-muted">{entry.branchLabel}</span>
                          </div>
                          {blocked && entry.blockCode && (
                            <div className="mt-0.5 text-ui-xs text-subtle">{stashBlockMessage(entry.blockCode)}</div>
                          )}
                          {outcome && !outcome.ok && (
                            <div className="mt-0.5 text-ui-xs text-[var(--danger)]">{outcome.message}</div>
                          )}
                        </div>
                        {outcome ? (
                          <span className={`shrink-0 text-ui-xs font-medium ${outcome.ok ? "text-[var(--ok)]" : "text-[var(--danger)]"}`}>
                            {outcome.ok ? msg("已完成") : msg("执行失败")}
                          </span>
                        ) : !singleItem && (
                          <span className="shrink-0 font-mono text-ui-xs text-subtle">
                            stash@{`{${entry.item.entry.index}}`}
                          </span>
                        )}
                      </label>
                    );
                  })}
                </div>

                {!isDrop && (
                  <CheckOption
                    checked={keepStash}
                    disabled={modalLocked}
                    label={msg("保留储藏")}
                    onChange={setKeepStash}
                  />
                )}

                {!isDrop && anySelectedDirty && !submitError && !outcomes && !driftNotice && (
                  <div className="git-note git-note-warn">
                    <IconAlertTriangle size={14} className="mt-0.5 shrink-0" />
                    <span>{msg("当前工作区已有未提交的更改，取出时可能产生冲突。")}</span>
                  </div>
                )}
              </>
            );
          })()}

          {driftNotice && (
            <div role="alert" className="git-note git-note-warn">
              <IconAlertTriangle size={14} className="mt-0.5 shrink-0" />
              <span>{driftNotice}</span>
            </div>
          )}

          {(submitError || failedOutcomes.length > 0) && (
            <div role="alert" className="git-note git-note-error flex-col gap-1">
              <span>
                {submitError
                  ? submitError
                  : succeededOutcomes.length > 0
                    ? msg("已完成 {ok} 个，失败 {failed} 个（已完成：{repos}）", {
                        ok: succeededOutcomes.length,
                        failed: failedOutcomes.length,
                        repos: succeededOutcomes
                          .map((item) => formatRepoScopeLabel(item.repo, repos))
                          .join(msg("、")),
                      })
                    : failedOutcomes.length === 1
                      ? failedOutcomes[0].message
                      : isPush ? msg("储藏失败") : isDrop ? msg("删除储藏失败") : msg("取出储藏失败")}
              </span>
              <span className="text-ui-xs opacity-90">
                {msg("操作未全部完成，仓库状态可能已变化。请关闭后重新打开以确认新范围。")}
              </span>
            </div>
          )}
        </GitModal>
      )}
    </>
  );
}
