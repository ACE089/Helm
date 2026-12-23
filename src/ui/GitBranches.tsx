import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RepoSummary, GitBranchInfo, GitCreatePlan } from "../bridge/types";
import { bridge } from "../bridge";
import { useApp } from "../app-store";
import { msg, useUiLanguage } from "../locale";
import { relativeTime } from "../format";
import {
  createSelectedBranches,
  defaultNewBranchBase,
  formatGitError,
  orderedBaseRefs,
  orderedSwitchRefs,
  resolveUnifiedNewBranchBase,
  type BranchRowState,
} from "../git/branch-actions";
import { useImeGuard } from "./ime";
import {
  AnchoredMenu,
  GitModal,
  MenuSearch,
  RefOptionList,
  displayRef,
  useOptionKeys,
  useRefFilter,
  type RefOption,
} from "./GitControls";
import {
  IconAlertTriangle,
  IconCheck,
  IconChevronDown,
  IconCloud,
  IconGitBranch,
  IconGitGraph,
  IconGitBranchPlus,
  IconRefresh,
  IconSearch,
  IconX,
} from "./Icons";
import "./git-dialogs.css";

// ---------------------------------------------------------------------------
// Anchored branch menu: switch branches for one repo.
// ---------------------------------------------------------------------------

export interface GitBranchMenuProps {
  cwd: string;
  repo: RepoSummary;
  anchor: HTMLButtonElement;
  aiBusy: boolean;
  onClose: () => void;
  onSwitched: () => void;
  onRequestMerge: () => void;
  onRequestCreate: (name?: string) => void;
}

export function GitBranchMenu({
  cwd,
  repo,
  anchor,
  aiBusy,
  onClose,
  onSwitched,
  onRequestMerge,
  onRequestCreate,
}: GitBranchMenuProps) {
  const uiLanguage = useUiLanguage();
  const { showToast } = useApp.getState();
  const [info, setInfo] = useState<GitBranchInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fetching, setFetching] = useState(false);
  const [query, setQuery] = useState("");
  const [confirmTarget, setConfirmTarget] = useState<{ key: string; label: string } | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);

  const load = useCallback(async () => {
    try {
      setInfo(await bridge.gitBranches(cwd, repo.relPath));
      setError(null);
    } catch (err) {
      setError(formatGitError(err));
    }
  }, [cwd, repo.relPath]);

  useEffect(() => {
    void load();
  }, [load]);

  const options = useMemo<RefOption[]>(() => {
    if (!info) return [];
    const now = Date.now();
    const occupied = new Set(info.occupied);
    const out: RefOption[] = [];
    for (const ref of orderedSwitchRefs(info)) {
      const activityMs = info.refActivityMs?.[ref];
      const timeLabel =
        typeof activityMs === "number" && Number.isFinite(activityMs) && activityMs > 0
          ? relativeTime(activityMs, now, uiLanguage)
          : undefined;
      if (ref.startsWith("refs/remotes/")) {
        out.push({
          key: ref,
          label: displayRef(ref),
          group: msg("远程分支"),
          trailing: timeLabel,
        });
        continue;
      }
      const name = displayRef(ref);
      const isCurrent = name === info.currentBranch;
      const isOccupied = occupied.has(ref);
      out.push({
        key: ref,
        label: name,
        group: msg("本地分支"),
        tick: isCurrent,
        disabled: isOccupied,
        trailing: isOccupied
          ? msg("其他工作树")
          : isCurrent
            ? msg("当前")
            : timeLabel,
      });
    }
    return out;
  }, [info, uiLanguage]);

  const filtered = useRefFilter(options, query);
  const trimmed = query.trim();
  const exactLocal = info?.localBranches.some(
    (ref) => displayRef(ref) === trimmed,
  );

  const doSwitch = useCallback(
    async (option: RefOption) => {
      if (switching) return;
      // Picking the branch that is already checked out just closes.
      if (option.tick) {
        onClose();
        return;
      }
      if (aiBusy && confirmTarget?.key !== option.key) {
        setSwitchError(null);
        setConfirmTarget({ key: option.key, label: option.label });
        return;
      }
      setSwitching(true);
      setSwitchError(null);
      try {
        await bridge.gitSwitchBranch(cwd, repo.relPath, option.key);
        onSwitched();
      } catch (err) {
        const message = formatGitError(err);
        setSwitchError(message);
        showToast(msg("切换分支失败：{error}", { error: message }), "error");
        setSwitching(false);
        setConfirmTarget(null);
      }
    },
    [switching, aiBusy, confirmTarget, cwd, repo.relPath, onSwitched, onClose, showToast, uiLanguage],
  );

  const { activeIndex, setActiveIndex, onKeyDown } = useOptionKeys(filtered, doSwitch, {
    allowNew: Boolean(trimmed) && !exactLocal,
    onNewName: (name) => onRequestCreate(name),
  });

  const infoError = info?.error ?? error;

  return (
    <AnchoredMenu anchor={anchor} width={312} onClose={onClose} ariaLabel={msg("{name} 分支", { name: repo.name })}>
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-3 py-2">
        <span className="min-w-0 truncate text-ui-xs font-medium text-muted">
          {repo.name} · {info?.currentBranch ?? "…"}
        </span>
        <button
          type="button"
          disabled={fetching || switching}
          onClick={async () => {
            setFetching(true);
            try {
              const res = await bridge.gitSync(cwd, repo.relPath, "fetch");
              if (!res.ok) showToast(res.output || msg("Fetch 失败"), "error");
            } catch (err) {
              showToast(msg("Fetch 失败：{error}", { error: formatGitError(err) }), "error");
            }
            await load();
            setFetching(false);
          }}
          title={msg("获取远程更新 (git fetch)")}
          aria-label={msg("获取远程更新")}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-50"
        >
          <IconRefresh size={11} className={fetching ? "animate-spin" : ""} />
        </button>
      </div>

      <MenuSearch
        value={query}
        onChange={(next) => {
          setQuery(next);
          setConfirmTarget(null);
          setSwitchError(null);
        }}
        onKeyDown={onKeyDown}
        placeholder={msg("搜索或输入新分支名…")}
      />

      {infoError ? (
        <div className="mx-2 mb-2 rounded-md bg-danger-soft px-2.5 py-1.5 text-ui-xs text-danger">
          {infoError}
        </div>
      ) : !info ? (
        <div className="flex items-center justify-center gap-2 py-6 text-ui-xs text-muted">
          <span className="spinner !h-3 !w-3" />
          <span>{msg("正在读取分支…")}</span>
        </div>
      ) : (
        <RefOptionList
          options={filtered}
          activeIndex={activeIndex}
          onHover={setActiveIndex}
          onPick={(option) => void doSwitch(option)}
          emptyHint={msg("没有匹配的分支")}
        />
      )}

      {switching && (
        <div className="mx-2 mb-2 flex items-center gap-2 rounded-md bg-hover px-2.5 py-1.5 text-ui-xs text-muted">
          <span className="spinner !h-3 !w-3" />
          <span>{msg("正在切换分支…")}</span>
        </div>
      )}

      {switchError && !switching && (
        <div role="alert" className="mx-2 mb-2 flex items-start gap-1.5 rounded-md bg-danger-soft px-2.5 py-1.5 text-ui-xs text-danger">
          <span className="min-w-0 flex-1 break-words">{msg("切换分支失败：{error}", { error: switchError })}</span>
          <button
            type="button"
            onClick={() => setSwitchError(null)}
            aria-label={msg("关闭")}
            className="shrink-0 rounded p-0.5 text-danger/80 transition-colors hover:bg-danger/15 hover:text-danger"
          >
            <IconX size={11} />
          </button>
        </div>
      )}

      {confirmTarget && !switching && (
        <div className="mx-2 mb-2 flex items-center gap-2 rounded-md bg-warn-soft px-2.5 py-1.5 text-ui-xs text-warn">
          <span className="min-w-0 flex-1 break-words">
            {msg("当前工作区有 AI 会话正在运行，再次点击「{branch}」确认切换", {
              branch: confirmTarget.label,
            })}
          </span>
        </div>
      )}

      <div className="git-menu-foot">
        {!repo.detached && (
          <button
            type="button"
            disabled={switching}
            onClick={onRequestMerge}
            className="git-menu-item"
          >
            <span className="git-menu-tick">
              <IconGitGraph size={12} className="text-muted" />
            </span>
            <span className="git-menu-label">{msg("合并其他分支到当前分支…")}</span>
          </button>
        )}
        <button
          type="button"
          disabled={switching}
          onClick={() => onRequestCreate(trimmed || undefined)}
          className="git-menu-item"
        >
          <span className="git-menu-tick">
            <IconGitBranchPlus size={12} className="text-muted" />
          </span>
          <span className="git-menu-label">
            {trimmed && !exactLocal ? msg("新建分支 \"{name}\"", { name: trimmed }) : msg("新建分支…")}
          </span>
        </button>
      </div>
    </AnchoredMenu>
  );
}

// ---------------------------------------------------------------------------
// Create-branch modal: one name across a selection of repos, a shared base
// plus optional per-repo overrides.
// ---------------------------------------------------------------------------

interface RepoRow {
  relPath: string;
  name: string;
  currentBranch: string;
  checked: boolean;
  baseRef: string | null; // null = inherit the unified base
  state?: BranchRowState;
  message?: string;
}

const HEAD = "HEAD";
const AUTO = "__auto__";
const INHERIT = "__inherit__";

export interface GitCreateBranchDialogProps {
  cwd: string;
  repos: RepoSummary[];
  initialRepo?: RepoSummary;
  initialName?: string;
  aiBusy: boolean;
  onClose: () => void;
  onChanged: () => void;
}

export function GitCreateBranchDialog({
  cwd,
  repos,
  initialRepo,
  initialName,
  aiBusy,
  onClose,
  onChanged,
}: GitCreateBranchDialogProps) {
  const uiLanguage = useUiLanguage();
  const { showToast } = useApp.getState();
  const [repoList] = useState(() => repos);
  const multi = repoList.length > 1;
  const [branchName, setBranchName] = useState(initialName ?? "");
  const [checkout, setCheckout] = useState(true);
  const [repoFilter, setRepoFilter] = useState("");
  const [rows, setRows] = useState<RepoRow[]>(() =>
    repoList.map((repo) => ({
      relPath: repo.relPath,
      name: repo.name,
      currentBranch: repo.branch,
      checked: !multi || repo.relPath === initialRepo?.relPath,
      baseRef: null,
    })),
  );
  const [unifiedBase, setUnifiedBase] = useState<string | null>(null);
  const [infos, setInfos] = useState<Record<string, GitBranchInfo>>({});
  const [loadErrors, setLoadErrors] = useState<Record<string, string>>({});
  const [running, setRunning] = useState(false);
  const [picker, setPicker] = useState<{ relPath: string | null; anchor: HTMLButtonElement } | null>(null);
  const reportSeq = useRef(0);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const branchNameIme = useImeGuard();

  // Bounded parallel info loads (chunks of 4); runs once for the frozen repo list.
  useEffect(() => {
    let stopped = false;
    const relPaths = repoList.map((r) => r.relPath);
    void (async () => {
      for (let i = 0; i < relPaths.length; i += 4) {
        const chunk = relPaths.slice(i, i + 4);
        const results = await Promise.all(
          chunk.map(async (relPath) => {
            try {
              return [relPath, await bridge.gitBranches(cwd, relPath)] as const;
            } catch (err) {
              if (!stopped) {
                setLoadErrors((prev) => ({ ...prev, [relPath]: formatGitError(err) }));
              }
              return [relPath, null] as const;
            }
          }),
        );
        if (stopped) return;
        setInfos((prev) => {
          const next = { ...prev };
          for (const [relPath, info] of results) {
            if (info) next[relPath] = info;
          }
          return next;
        });
      }
    })();
    return () => {
      stopped = true;
    };
  }, [cwd, repoList]);

  const trimmedName = branchName.trim();
  const nameInvalid = trimmedName.length === 0 || /^-/.test(trimmedName) || trimmedName === HEAD;

  const clearStaleErrors = () =>
    setRows((prev) =>
      prev.some((row) => row.state === "error")
        ? prev.map((row) =>
            row.state === "error" ? { ...row, state: undefined, message: undefined } : row,
          )
        : prev,
    );

  const defaultBases = useMemo(() => {
    const map: Record<string, string> = {};
    for (const [relPath, info] of Object.entries(infos)) {
      map[relPath] = defaultNewBranchBase(info);
    }
    return map;
  }, [infos]);

  const effectiveBase = useCallback(
    (row: RepoRow): string => {
      if (row.baseRef !== null) return row.baseRef;
      if (unifiedBase !== null) return unifiedBase;
      return defaultBases[row.relPath] ?? HEAD;
    },
    [defaultBases, unifiedBase],
  );

  const activeRows = useMemo(
    () => rows.filter((r) => r.checked && r.state !== "done"),
    [rows],
  );

  const firstRelPath = rows[0]?.relPath;
  const singleDefaultBase = !multi && firstRelPath ? defaultBases[firstRelPath] : undefined;
  const singleLoadError =
    !multi && firstRelPath ? loadErrors[firstRelPath] ?? (infos[firstRelPath]?.error || null) : null;
  const effectiveUnifiedBase = useMemo<string | null>(() => {
    if (unifiedBase !== null) return unifiedBase;
    if (!multi) {
      if (singleDefaultBase) return singleDefaultBase;
      if (singleLoadError) return HEAD;
      return null;
    }
    const targetRows = activeRows.length > 0 ? activeRows : rows;
    return resolveUnifiedNewBranchBase(
      infos,
      targetRows.map((r) => r.relPath),
    );
  }, [unifiedBase, multi, singleDefaultBase, singleLoadError, infos, activeRows, rows]);

  const allInfos = useMemo(() => Object.values(infos), [infos]);
  const priorityInfos = useMemo(
    () =>
      activeRows
        .map((r) => infos[r.relPath])
        .filter((info): info is GitBranchInfo => Boolean(info)),
    [activeRows, infos],
  );

  const firstCurrentBranch = rows[0]?.currentBranch;
  const allRefs = useMemo(
    () =>
      orderedBaseRefs(
        allInfos,
        !multi ? firstCurrentBranch : undefined,
        priorityInfos.length > 0 ? priorityInfos : undefined,
      ),
    [allInfos, multi, firstCurrentBranch, priorityInfos],
  );

  const visibleRows = useMemo(() => {
    const q = repoFilter.trim().toLowerCase();
    if (!q) return rows;
    // Rows carrying a result are never hidden by the filter.
    return rows.filter(
      (row) =>
        row.state ||
        row.name.toLowerCase().includes(q) ||
        row.relPath.toLowerCase().includes(q),
    );
  }, [rows, repoFilter]);

  const selectedCount = rows.filter((r) => r.checked).length;
  const hasDone = rows.some((r) => r.state === "done");
  const locked = running || hasDone;

  const rowCollision = (row: RepoRow): string | null => {
    if (row.state === "done") return null;
    const info = infos[row.relPath];
    if (!info || !trimmedName) return null;
    const target = `refs/heads/${trimmedName}`;
    if (
      info.localBranches.some(
        (ref) => ref === target || ref.startsWith(`${target}/`) || target.startsWith(`${ref}/`),
      )
    ) {
      return msg("同名分支已存在");
    }
    return null;
  };

  const rowBaseMissing = (row: RepoRow): string | null => {
    if (row.state === "done") return null;
    const info = infos[row.relPath];
    const base = effectiveBase(row);
    if (!info || base === HEAD) return null;
    if (!info.localBranches.includes(base) && !info.remoteBranches.includes(base)) {
      return msg("基线不存在");
    }
    return null;
  };

  const rowLoading = (row: RepoRow): boolean =>
    row.checked && row.state !== "done" &&
    !infos[row.relPath] && !loadErrors[row.relPath];

  const rowLoadError = (row: RepoRow): string | null =>
    loadErrors[row.relPath] ?? (infos[row.relPath]?.error || null);

  const rowError = (row: RepoRow): string | null =>
    rowCollision(row) ??
    rowBaseMissing(row) ??
    rowLoadError(row) ??
    (row.state === "error" ? row.message ?? msg("创建失败") : null);

  const report = useCallback((relPath: string, state: BranchRowState, message?: string) => {
    setRows((prev) => prev.map((row) => (row.relPath === relPath ? { ...row, state, message } : row)));
  }, []);

  const runCreate = async () => {
    const pending = rows.filter((r) => r.checked && r.state !== "done");
    if (running || pending.length === 0) return;
    setRunning(true);
    const seq = ++reportSeq.current;
    const ok = await createSelectedBranches(
      cwd,
      pending.map((row) => ({
        relPath: row.relPath,
        plan: {
          branch: trimmedName,
          baseRef: effectiveBase(row),
          checkout,
        } satisfies GitCreatePlan,
      })),
      (relPath, state, message) => {
        if (seq === reportSeq.current) report(relPath, state, message);
      },
    );
    setRunning(false);
    // Refresh the pane whenever a create pass ran — partial failures may still
    // have created branches.
    onChanged();
    if (ok) {
      onClose();
      showToast(msg("已创建分支 {name}", { name: trimmedName }), "info");
    }
  };

  const anyInvalid =
    selectedCount === 0 ||
    nameInvalid ||
    rows.some(
      (row) =>
        row.checked &&
        row.state !== "done" &&
        (rowLoading(row) ||
          rowCollision(row) ||
          rowBaseMissing(row) ||
          Boolean(rowLoadError(row))),
    );

  // --- Pickers --------------------------------------------------------------

  const unifiedBaseLabel = (ref: string | null) => {
    if (ref === null) {
      if (!multi) return msg("正在读取分支…");
      const allPending =
        activeRows.length > 0 &&
        activeRows.every((r) => !infos[r.relPath] && !loadErrors[r.relPath]);
      return allPending ? msg("正在读取分支…") : msg("各仓库默认基线");
    }
    if (ref === HEAD) {
      return multi
        ? msg("各仓库当前分支")
        : rows[0]?.currentBranch
          ? msg("当前分支 · {branch}", { branch: rows[0].currentBranch })
          : msg("当前分支");
    }
    return displayRef(ref);
  };

  const rowBaseLabel = (ref: string, ownBranch: string) =>
    ref === HEAD ? msg("当前分支 · {branch}", { branch: ownBranch }) : displayRef(ref);

  const unifiedOptions = useMemo<RefOption[]>(() => {
    const out: RefOption[] = [];
    if (multi) {
      out.push({
        key: AUTO,
        label: msg("各仓库默认基线"),
        group: msg("默认"),
        tick: unifiedBase === null,
      });
    }
    out.push({
      key: HEAD,
      label: multi
        ? msg("各仓库当前分支")
        : msg("当前分支 · {branch}", { branch: firstCurrentBranch ?? "…" }),
      group: msg("默认"),
      tick: multi ? unifiedBase === HEAD : effectiveUnifiedBase === HEAD,
    });
    for (const ref of allRefs) {
      out.push({
        key: ref,
        label: displayRef(ref),
        group: ref.startsWith("refs/remotes/") ? msg("远程分支") : msg("本地分支"),
        tick: multi ? unifiedBase === ref : effectiveUnifiedBase === ref,
      });
    }
    return out;
  }, [allRefs, multi, firstCurrentBranch, unifiedBase, effectiveUnifiedBase, uiLanguage]);

  const rowOptions = useCallback(
    (row: RepoRow): RefOption[] => {
      const info = infos[row.relPath];
      const defaultBase = defaultBases[row.relPath];
      const inheritedLabel =
        unifiedBase !== null
          ? rowBaseLabel(unifiedBase, row.currentBranch)
          : defaultBase
            ? rowBaseLabel(defaultBase, row.currentBranch)
            : loadErrors[row.relPath]
              ? rowBaseLabel(HEAD, row.currentBranch)
              : msg("正在读取分支…");
      const out: RefOption[] = [
        {
          key: INHERIT,
          label: msg("跟随统一基线（{base}）", { base: inheritedLabel }),
          group: msg("默认"),
          tick: row.baseRef === null,
        },
        {
          key: HEAD,
          label: msg("当前分支 · {branch}", { branch: row.currentBranch }),
          group: msg("默认"),
          tick: row.baseRef === HEAD,
        },
      ];
      if (info) {
        for (const ref of orderedBaseRefs([info], row.currentBranch)) {
          out.push({
            key: ref,
            label: displayRef(ref),
            group: ref.startsWith("refs/remotes/") ? msg("远程分支") : msg("本地分支"),
            tick: row.baseRef === ref,
          });
        }
      }
      return out;
    },
    [infos, defaultBases, loadErrors, unifiedBase, uiLanguage],
  );

  const pickerRowData =
    picker?.relPath != null ? rows.find((r) => r.relPath === picker.relPath) : null;
  const pickerOptions = picker
    ? pickerRowData
      ? rowOptions(pickerRowData)
      : unifiedOptions
    : [];

  // Duplicate repo names get their relPath as a subtitle for disambiguation.
  const dupNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of rows) counts.set(row.name, (counts.get(row.name) ?? 0) + 1);
    return new Set([...counts.entries()].filter(([, n]) => n > 1).map(([name]) => name));
  }, [rows]);

  return (
    <GitModal
      title={msg("新建分支")}
      icon={<IconGitBranchPlus size={17} className="text-muted" />}
      width={multi ? 520 : 410}
      busy={running}
      onClose={onClose}
      footer={
        <>
          {hasDone ? (
            <>
              <button
                type="button"
                className="git-btn git-btn-ghost"
                disabled={running}
                onClick={onClose}
              >
                {msg("完成")}
              </button>
              <button
                type="button"
                className="git-btn git-btn-primary"
                disabled={
                  running ||
                  anyInvalid ||
                  !rows.some((r) => r.checked && r.state !== "done")
                }
                onClick={() => void runCreate()}
              >
                {running ? msg("创建中…") : msg("仅重试失败项")}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="git-btn git-btn-ghost"
                disabled={running}
                onClick={onClose}
              >
                {msg("取消")}
              </button>
              <button
                type="button"
                className="git-btn git-btn-primary"
                disabled={running || anyInvalid}
                onClick={() => void runCreate()}
              >
                {running
                  ? msg("创建中…")
                  : multi
                    ? msg("创建分支 · {count}", { count: selectedCount })
                    : msg("创建分支")}
              </button>
            </>
          )}
        </>
      }
    >
      <div>
        <label className="git-field-label" htmlFor="git-new-branch-name">
          {msg("分支名")}
        </label>
        <input
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          ref={nameInputRef}
          id="git-new-branch-name"
          data-autofocus
          className="git-field git-field-mono"
          value={branchName}
          placeholder="feat/new-work"
          disabled={locked}
          onChange={(event) => {
            setBranchName(event.target.value);
            clearStaleErrors();
          }}
          onCompositionStart={branchNameIme.onCompositionStart}
          onCompositionEnd={branchNameIme.onCompositionEnd}
          onKeyDown={(event) => {
            if (branchNameIme.isImeEvent(event)) return;
            if (event.key === "Enter" && !event.repeat && !anyInvalid && !running) {
              event.preventDefault();
              void runCreate();
            }
          }}
        />
      </div>

      <div>
        <label className="git-field-label" htmlFor="git-unified-base">
          {msg("基线分支")}
        </label>
        <button
          id="git-unified-base"
          type="button"
          disabled={locked}
          title={unifiedBaseLabel(effectiveUnifiedBase)}
          onClick={(event) =>
            setPicker(picker?.anchor === event.currentTarget ? null : { relPath: null, anchor: event.currentTarget })
          }
          className="git-field-trigger"
        >
          <IconGitBranch size={12} className="shrink-0 text-muted" />
          <span className="git-field-value font-mono">
            {unifiedBaseLabel(effectiveUnifiedBase)}
          </span>
          <IconChevronDown size={11} className="shrink-0 text-subtle" />
        </button>
      </div>

      {multi && (
        <div>
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span className="git-field-label !mb-0">{msg("仓库")}</span>
            <div className="flex items-center gap-2">
              <span className="text-ui-xs text-muted">
                {msg("已选 {selected}/{total}", { selected: selectedCount, total: rows.length })}
              </span>
              {rows.length > 6 && (
                <div className="git-menu-search !m-0 !h-7 w-40">
                  <IconSearch size={11} className="shrink-0 text-subtle" />
                  <input
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    value={repoFilter}
                    placeholder={msg("筛选仓库…")}
                    onChange={(event) => setRepoFilter(event.target.value)}
                  />
                </div>
              )}
              <button
                type="button"
                disabled={locked}
                className="text-ui-xs text-muted transition-colors hover:text-ink disabled:opacity-50"
                onClick={() =>
                  setRows((prev) =>
                    prev.map((row) =>
                      visibleRows.includes(row) && row.state !== "done"
                        ? { ...row, checked: true }
                        : row,
                    ),
                  )
                }
              >
                {msg("全选")}
              </button>
              <button
                type="button"
                disabled={locked}
                className="text-ui-xs text-muted transition-colors hover:text-ink disabled:opacity-50"
                onClick={() =>
                  setRows((prev) =>
                    prev.map((row) =>
                      visibleRows.includes(row) && row.state !== "done"
                        ? { ...row, checked: false }
                        : row,
                    ),
                  )
                }
              >
                {msg("清空")}
              </button>
            </div>
          </div>

          <div className="git-repo-list">
            {visibleRows.map((row) => {
              const finished = row.state === "done";
              const error = row.checked && !finished ? rowError(row) : null;
              const loading = rowLoading(row);
              const baseEditable = !running && !finished;
              const rowAutoPending = loading && row.baseRef === null && unifiedBase === null;
              const base = effectiveBase(row);
              const baseIsRemote = !rowAutoPending && base.startsWith("refs/remotes/");
              return (
                <div
                  key={row.relPath}
                  className="git-repo-row"
                  data-off={!row.checked}
                  data-state={row.state}
                >
                  <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      checked={row.checked}
                      disabled={locked}
                      aria-label={msg("选择 {name}", { name: row.name })}
                      onChange={(event) =>
                        setRows((prev) =>
                          prev.map((r) =>
                            r.relPath === row.relPath ? { ...r, checked: event.target.checked } : r,
                          ),
                        )
                      }
                    />
                    <span className="min-w-0">
                      <span className="block truncate text-ui-sm font-medium text-ink-strong" title={row.name}>
                        {row.name}
                        {dupNames.has(row.name) && (
                          <span className="ml-1 font-normal text-subtle">{row.relPath}</span>
                        )}
                      </span>
                      <span className="block truncate font-mono text-ui-xs text-subtle" title={row.currentBranch}>
                        {msg("当前 {branch}", { branch: row.currentBranch })}
                      </span>
                    </span>
                  </label>

                  {loading && (
                    <span className="shrink-0 text-ui-xs text-muted">{msg("正在读取分支…")}</span>
                  )}
                  {error && (
                    <span
                      className="min-w-0 shrink truncate text-ui-xs text-danger"
                      title={error}
                    >
                      {error}
                    </span>
                  )}

                  {row.checked && !finished && (
                    <button
                      type="button"
                      disabled={!baseEditable}
                      onClick={(event) =>
                        setPicker(picker?.anchor === event.currentTarget ? null : {
                          relPath: row.relPath,
                          anchor: event.currentTarget,
                        })
                      }
                      title={
                        rowAutoPending
                          ? msg("正在读取分支…")
                          : msg("基线：{base}", { base: rowBaseLabel(base, row.currentBranch) })
                      }
                      aria-label={msg("{name} 基线分支", { name: row.name })}
                      className="git-repo-base"
                    >
                      {baseIsRemote ? (
                        <IconCloud size={11} className="shrink-0 text-muted" />
                      ) : (
                        <IconGitBranch size={11} className="shrink-0 text-muted" />
                      )}
                      <span className="git-field-value">
                        {rowAutoPending
                          ? "…"
                          : base === HEAD
                            ? row.currentBranch
                            : displayRef(base)}
                      </span>
                      <IconChevronDown size={10} className="shrink-0 text-subtle" />
                    </button>
                  )}

                  <span className="flex w-4 shrink-0 items-center justify-center">
                    {(row.state === "checking" || row.state === "creating") && (
                      <span className="spinner !h-3 !w-3" aria-hidden="true" />
                    )}
                    {row.state === "done" && <IconCheck size={13} className="text-ok" />}
                    {row.state === "error" && <IconX size={13} className="text-danger" />}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {!multi && rows[0] && rowLoading(rows[0]) && (
        <div className="flex items-center gap-2 text-ui-xs text-muted">
          <span className="spinner !h-3 !w-3" />
          <span>{msg("正在读取分支…")}</span>
        </div>
      )}

      {!multi && rows[0] && rowError(rows[0]) && (
        <div className="git-note git-note-error">
          <span>{rowError(rows[0])}</span>
        </div>
      )}

      <label className="flex items-center gap-2 text-ui-sm text-ink">
        <input
          type="checkbox"
          checked={checkout}
          disabled={locked}
          onChange={(event) => setCheckout(event.target.checked)}
        />
        {msg("创建后切换到新分支")}
      </label>

      {aiBusy && checkout && (
        <div className="git-note git-note-warn">
          <IconAlertTriangle size={13} className="mt-px shrink-0" />
          <span>{msg("当前工作区有 AI 会话正在运行，切换分支可能影响进行中的任务。")}</span>
        </div>
      )}

      {picker && (
        <AnchoredMenu
          anchor={picker.anchor}
          width={300}
          onClose={() => setPicker(null)}
          ariaLabel={pickerRowData ? msg("{name} 基线分支", { name: pickerRowData.name }) : msg("统一基线分支")}
        >
          <BasePickerList
            options={pickerOptions}
            onPick={(option) => {
              if (pickerRowData) {
                setRows((prev) =>
                  prev.map((row) =>
                    row.relPath === pickerRowData.relPath
                      ? {
                          ...row,
                          baseRef: option.key === INHERIT ? null : option.key,
                          state: row.state === "error" ? undefined : row.state,
                          message: row.state === "error" ? undefined : row.message,
                        }
                      : row,
                  ),
                );
              } else {
                setUnifiedBase(option.key === AUTO ? null : option.key);
                clearStaleErrors();
              }
              setPicker(null);
              requestAnimationFrame(() => {
                const input = nameInputRef.current;
                if (input && !input.disabled) input.focus();
              });
            }}
          />
        </AnchoredMenu>
      )}
    </GitModal>
  );
}

function BasePickerList({
  options,
  onPick,
}: {
  options: RefOption[];
  onPick: (option: RefOption) => void;
}) {
  const [query, setQuery] = useState("");
  const filtered = useRefFilter(options, query);
  const keys = useOptionKeys(filtered, onPick);
  return (
    <>
      <MenuSearch
        value={query}
        onChange={setQuery}
        onKeyDown={keys.onKeyDown}
        placeholder={msg("搜索基线…")}
      />
      <RefOptionList
        options={filtered}
        activeIndex={keys.activeIndex}
        onHover={keys.setActiveIndex}
        onPick={onPick}
      />
    </>
  );
}
