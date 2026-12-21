import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bridge } from "../bridge";
import type {
  WorktreeCandidates,
  WorktreeRepoInfo,
  WorktreeRepoStatus,
} from "../bridge/types";
import type { WorktreeSpace } from "../settings";
import { useApp } from "../app-store";
import { msg, useUiLanguage } from "../locale";
import {
  displayRef,
  pickDefaultBase,
  resolveRepoBases,
  validateSpaceName,
} from "../worktree/worktree-form";
import { rankRemoteRefs } from "../git/branch-actions";
import { IconCheck, IconChevronDown, IconGitBranch, IconSearch, IconX } from "./Icons";
import { isImeComposing, useImeGuard } from "./ime";

function errorText(error: unknown): string {
  if (error && typeof error === "object" && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

function projectNameOf(cwd: string): string {
  return cwd.split("/").filter(Boolean).pop() ?? cwd;
}

const inputClass =
  "h-[34px] w-full rounded-md border border-line bg-canvas px-2.5 py-1.5 font-mono text-[12.5px] outline-none placeholder:text-muted";

const MAX_BRANCH_MATCHES = 200;

interface BranchSelectProps {
  value: string | null;
  remoteBranches: string[];
  localBranches: string[];
  onChange: (ref: string | null) => void;
  followLabel?: string;
  disabled?: boolean;
  className?: string;
}

function BranchSelect({
  value,
  remoteBranches,
  localBranches,
  onChange,
  followLabel,
  disabled,
  className,
}: BranchSelectProps) {
  const uiLanguage = useUiLanguage();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [rect, setRect] = useState<DOMRect | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const searchIme = useImeGuard();

  const items = useMemo(() => {
    const list: { ref: string; group: string }[] = [];
    for (const ref of remoteBranches) list.push({ ref, group: msg("远程") });
    for (const ref of localBranches) list.push({ ref, group: msg("本地") });
    return list;
  }, [remoteBranches, localBranches, uiLanguage]);

  const q = query.trim().toLowerCase();
  const matches = useMemo(() => {
    if (!q) return items;
    return items.filter(
      (item) =>
        displayRef(item.ref).toLowerCase().includes(q) || item.ref.toLowerCase().includes(q),
    );
  }, [items, q]);
  const visible = matches.slice(0, MAX_BRANCH_MATCHES);
  const hiddenCount = matches.length - visible.length;

  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    if (!open) return;
    searchRef.current?.focus();
    const onDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        event.stopPropagation();
        close();
      }
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && rootRef.current?.contains(event.target)) return;
      close();
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
    };
  }, [open, close]);

  const pick = (ref: string | null) => {
    onChange(ref);
    close();
  };

  const popTop = rect ? rect.bottom + 6 : 0;
  const popBottom = rect ? window.innerHeight - rect.top + 6 : 0;
  const openUp = Boolean(rect && rect.bottom + 280 > window.innerHeight && rect.top > 280);
  const popStyle: React.CSSProperties = rect
    ? {
        left: Math.max(8, Math.min(rect.left, window.innerWidth - Math.max(rect.width, 220) - 8)),
        width: Math.max(rect.width, 220),
        ...(openUp ? { bottom: popBottom } : { top: popTop }),
      }
    : { display: "none" };

  let lastGroup = "";
  return (
    <div ref={rootRef} className={`relative min-w-0 ${className ?? ""}`}>
      <button
        ref={buttonRef}
        type="button"
        disabled={disabled}
        onClick={() => {
          if (open) {
            close();
          } else {
            setRect(buttonRef.current?.getBoundingClientRect() ?? null);
            setQuery("");
            setOpen(true);
          }
        }}
        className="flex h-[30px] w-full items-center gap-1.5 rounded-md border border-line bg-canvas px-2.5 text-left font-mono text-[12px] text-ink outline-none transition-colors hover:border-line-strong disabled:cursor-not-allowed disabled:opacity-50"
      >
        <span className="min-w-0 flex-1 truncate">
          {value ? displayRef(value) : followLabel ?? msg("选择分支")}
        </span>
        <IconChevronDown size={12} className="shrink-0 text-subtle" />
      </button>
      {open && (
        <div
          className="popover-panel fixed z-50 flex max-h-[280px] flex-col overflow-hidden"
          style={popStyle}
        >
          <div className="flex items-center gap-1.5 border-b border-line/60 px-2.5 py-1.5">
            <IconSearch size={12} className="shrink-0 text-subtle" />
            <input
              ref={searchRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onCompositionStart={searchIme.onCompositionStart}
              onCompositionEnd={searchIme.onCompositionEnd}
              onKeyDown={(e) => {
                if (searchIme.isImeEvent(e)) return;
                if (e.key === "Enter" && !e.repeat && visible.length > 0) {
                  e.preventDefault();
                  pick(visible[0].ref);
                }
              }}
              placeholder={msg("搜索分支")}
              className="h-6 w-full bg-transparent text-[12px] text-ink outline-none placeholder:text-subtle"
            />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto py-1">
            {followLabel && (!q || followLabel.toLowerCase().includes(q)) && (
              <button
                type="button"
                onClick={() => pick(null)}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12px] text-muted hover:bg-hover"
              >
                <span className="w-3.5 shrink-0">{value === null && <IconCheck size={12} className="text-blue" />}</span>
                <span className="truncate">{followLabel}</span>
              </button>
            )}
            {visible.map((item) => {
              const showGroup = item.group !== lastGroup;
              lastGroup = item.group;
              return (
                <div key={item.ref}>
                  {showGroup && (
                    <div className="px-3 pb-0.5 pt-1.5 text-[10.5px] font-medium text-subtle">
                      {item.group}
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={() => pick(item.ref)}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left font-mono text-[12px] text-ink hover:bg-hover"
                  >
                    <span className="w-3.5 shrink-0">
                      {value === item.ref && <IconCheck size={12} className="text-blue" />}
                    </span>
                    <span className="truncate">{displayRef(item.ref)}</span>
                  </button>
                </div>
              );
            })}
            {visible.length === 0 && (
              <div className="px-3 py-2 text-[12px] text-subtle">{msg("没有匹配的分支")}</div>
            )}
          </div>
          {hiddenCount > 0 && (
            <div className="border-t border-line/60 px-3 py-1.5 text-[11px] text-subtle">
              {msg("继续输入以缩小范围（还有 {count} 个匹配）", { count: hiddenCount })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function DialogShell({
  label,
  onClose,
  busy,
  children,
  footer,
}: {
  label: string;
  onClose: () => void;
  busy: boolean;
  children: React.ReactNode;
  footer: React.ReactNode;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape" && !busy) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/35 p-4 backdrop-blur-[2px]"
      onMouseDown={busy ? undefined : onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={label}
        onMouseDown={(event) => event.stopPropagation()}
        className="flex max-h-[min(820px,92vh)] w-[min(640px,92vw)] flex-col overflow-hidden rounded-[16px] border border-line-strong bg-canvas shadow-2xl"
      >
        {children}
        {footer}
      </div>
    </div>
  );
}

function DialogHeader({ title, subtitle, onClose, busy }: { title: string; subtitle: React.ReactNode; onClose: () => void; busy: boolean }) {
  return (
    <div className="flex items-start justify-between gap-3 px-5 pb-3 pt-4">
      <div className="min-w-0">
        <div className="text-[15px] font-semibold text-ink">{title}</div>
        <div className="mt-0.5 truncate text-[12px] text-muted">{subtitle}</div>
      </div>
      <button
        type="button"
        onClick={onClose}
        disabled={busy}
        title={msg("关闭 (Esc)")}
        aria-label={msg("关闭")}
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px] text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-50"
      >
        <IconX size={16} />
      </button>
    </div>
  );
}

function CreateDialog({ cwd }: { cwd: string }) {
  const uiLanguage = useUiLanguage();
  const closeWorktreeDialog = useApp((s) => s.closeWorktreeDialog);
  const createWorktreeSpace = useApp((s) => s.createWorktreeSpace);

  const [candidates, setCandidates] = useState<WorktreeCandidates | null>(null);
  const [loadState, setLoadState] = useState<"loading" | "error" | "ready">("loading");
  const [loadError, setLoadError] = useState("");
  const [name, setName] = useState("");
  const [branch, setBranch] = useState("");
  const [branchTouched, setBranchTouched] = useState(false);
  const [unifiedBase, setUnifiedBase] = useState<string | null>(null);
  const [fetch, setFetch] = useState(true);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [overrides, setOverrides] = useState<Record<string, string>>({});
  const [sharedChecked, setSharedChecked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const nameIme = useImeGuard();
  const branchIme = useImeGuard();

  const load = useCallback(async () => {
    setLoadState("loading");
    setLoadError("");
    try {
      const c = await bridge.worktreeCandidates(cwd);
      setCandidates(c);
      const remembered = useApp.getState().workspace.worktreeDefaults[cwd];
      setUnifiedBase(pickDefaultBase(c.repos, remembered?.baseRef || undefined));
      if (!c.singleRepo) {
        const rememberedRepos = new Set(remembered?.repos ?? []);
        setSelected(new Set(c.repos.map((r) => r.relPath).filter((p) => rememberedRepos.has(p))));
      }
      setSharedChecked(new Set(c.sharedEntries));
      setLoadState("ready");
    } catch (e) {
      setLoadError(errorText(e));
      setLoadState("error");
    }
  }, [cwd]);

  useEffect(() => {
    void load();
  }, [load]);

  const effectiveBranch = branchTouched ? branch : name;
  const nameError = name.trim() ? validateSpaceName(name) : null;

  const repos = candidates?.repos ?? [];
  const single = candidates?.singleRepo ?? false;
  const selectedRels = useMemo(() => {
    if (!candidates) return [];
    if (candidates.singleRepo) return candidates.repos.map((r) => r.relPath);
    return candidates.repos.map((r) => r.relPath).filter((p) => selected.has(p));
  }, [candidates, selected]);

  const resolutions = useMemo(
    () =>
      candidates
        ? resolveRepoBases(candidates.repos, selectedRels, unifiedBase, overrides, effectiveBranch.trim())
        : [],
    [candidates, selectedRels, unifiedBase, overrides, effectiveBranch, uiLanguage],
  );
  const rowErrorCount = resolutions.filter((r) => r.error).length;

  const unifiedRemote = useMemo(
    () =>
      rankRemoteRefs(
        repos.flatMap((r) => r.remoteBranches),
        repos.map((r) => r.defaultBase).filter((ref): ref is string => Boolean(ref)),
      ),
    [repos],
  );
  const unifiedLocal = useMemo(
    () => [...new Set(repos.flatMap((r) => r.localBranches))].sort(),
    [repos],
  );
  const rankedRepoRemotes = useMemo(
    () =>
      new Map(
        repos.map((r) => [
          r.relPath,
          rankRemoteRefs(r.remoteBranches, r.defaultBase ? [r.defaultBase] : []),
        ]),
      ),
    [repos],
  );

  const canCreate =
    !busy &&
    loadState === "ready" &&
    candidates !== null &&
    repos.length > 0 &&
    validateSpaceName(name) === null &&
    effectiveBranch.trim() !== "" &&
    selectedRels.length > 0 &&
    rowErrorCount === 0;

  const firstRowError = resolutions.find((r) => r.error);
  const blockingReason = !busy && name.trim()
    ? nameError ??
      (firstRowError
        ? msg("{repo}：{error}", {
            repo: repos.find((r) => r.relPath === firstRowError.relPath)?.name ?? firstRowError.relPath,
            error: firstRowError.error ?? "",
          })
        : !single && loadState === "ready" && selectedRels.length === 0
          ? msg("请至少选择一个仓库")
          : null)
    : null;

  const nameDisplay = name.trim() || "…";
  const branchDisplay = effectiveBranch.trim() || msg("分支名");
  const previewLines = resolutions.map((r) => {
    const target = single
      ? `.worktree/${nameDisplay}`
      : `.worktree/${nameDisplay}/${r.relPath}`;
    const base = r.baseRef ? displayRef(r.baseRef) : msg("（缺少基线）");
    return `git worktree add --no-track -b ${branchDisplay} ${target} ${base}`;
  });

  const toggleRepo = (relPath: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(relPath)) next.delete(relPath);
      else next.add(relPath);
      return next;
    });
  };
  const setOverride = (relPath: string, ref: string | null) => {
    setOverrides((prev) => {
      const next = { ...prev };
      if (ref === null) delete next[relPath];
      else next[relPath] = ref;
      return next;
    });
  };
  const toggleShared = (entry: string) => {
    setSharedChecked((prev) => {
      const next = new Set(prev);
      if (next.has(entry)) next.delete(entry);
      else next.add(entry);
      return next;
    });
  };

  const doCreate = async () => {
    if (!candidates) return;
    setBusy(true);
    setError("");
    try {
      const createRepos = resolutions
        .filter((r) => r.baseRef !== null)
        .map((r) => ({ relPath: r.relPath, baseRef: r.baseRef as string }));
      await createWorktreeSpace(
        {
          cwd,
          name: name.trim(),
          branch: effectiveBranch.trim(),
          repos: createRepos,
          fetch,
          sharedEntries: candidates.singleRepo ? [] : [...sharedChecked],
        },
        unifiedBase ?? "",
      );
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  const onInputKeyDown =
    (ime: ReturnType<typeof useImeGuard>) => (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (ime.isImeEvent(event)) return;
      if (event.key === "Enter" && !event.repeat && canCreate) {
        event.preventDefault();
        void doCreate();
      }
    };

  const resolutionOf = (relPath: string) => resolutions.find((r) => r.relPath === relPath);
  const noRepos = loadState === "ready" && repos.length === 0;

  return (
    <DialogShell
      label={msg("新建 Worktree 空间")}
      onClose={closeWorktreeDialog}
      busy={busy}
      footer={
        noRepos ? (
          <div className="flex items-center justify-end gap-2 border-t border-line/70 px-5 py-3">
            <button
              type="button"
              onClick={closeWorktreeDialog}
              className="rounded-md border border-line px-3 py-1.5 text-[13px] text-ink transition-colors hover:bg-hover"
            >
              {msg("关闭")}
            </button>
          </div>
        ) : (
          <div className="flex items-center justify-end gap-2 border-t border-line/70 px-5 py-3">
            <div className="min-w-0 flex-1 truncate text-[12px] text-warn" title={blockingReason ?? undefined}>
              {blockingReason}
            </div>
            <button
              type="button"
              onClick={closeWorktreeDialog}
              disabled={busy}
              className="rounded-md border border-line px-3 py-1.5 text-[13px] text-ink transition-colors hover:bg-hover disabled:opacity-50"
            >
              {msg("取消")}
            </button>
            <button
              type="button"
              onClick={() => void doCreate()}
              disabled={!canCreate}
              className="flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-[13px] text-accent-ink transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {busy && <span className="spinner !h-3 !w-3 !border-accent-ink !border-t-transparent" />}
              {busy ? msg("正在创建…") : msg("创建并开始会话")}
            </button>
          </div>
        )
      }
    >
      <DialogHeader
        title={msg("新建 Worktree 空间")}
        subtitle={
          <>
            {projectNameOf(cwd)} <span className="font-mono text-[11.5px]">{cwd}</span>
          </>
        }
        onClose={closeWorktreeDialog}
        busy={busy}
      />
      <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-4">
        {loadState === "loading" && (
          <div className="flex items-center justify-center py-16 text-[13px] text-muted">
            {msg("正在读取仓库…")}
          </div>
        )}
        {loadState === "error" && (
          <div className="flex flex-col items-center gap-3 py-16">
            <div className="text-[13px] text-danger">{loadError || msg("无法读取仓库信息")}</div>
            <button
              type="button"
              onClick={() => void load()}
              className="rounded-md border border-line px-3 py-1.5 text-[13px] text-ink transition-colors hover:bg-hover"
            >
              {msg("重试")}
            </button>
          </div>
        )}
        {noRepos && (
          <div className="py-10 text-center text-[13px] leading-relaxed text-muted">
            {msg("这个文件夹里没有找到 Git 仓库（向下查找 2 层）。Worktree 需要至少一个 Git 仓库。")}
          </div>
        )}
        {loadState === "ready" && candidates && repos.length > 0 && (
          <div className="flex flex-col gap-4">
            <div className="grid grid-cols-2 gap-3">
              <label className="flex min-w-0 flex-col gap-1">
                <span className="text-[12px] text-muted">
                  {msg("空间名称")} <span className="text-[11px] text-subtle">{msg("必填")}</span>
                </span>
                <input
                  autoFocus
                  required
                  className={inputClass}
                  value={name}
                  disabled={busy}
                  onChange={(e) => setName(e.target.value)}
                  onCompositionStart={nameIme.onCompositionStart}
                  onCompositionEnd={nameIme.onCompositionEnd}
                  onKeyDown={onInputKeyDown(nameIme)}
                />
                {nameError ? (
                  <span className="text-[11.5px] text-danger">{nameError}</span>
                ) : (
                  <span className="truncate text-[11.5px] text-subtle" title={msg("用作目录名与侧边栏里的空间名，例如这次任务的简称")}>
                    {msg("用作目录名与侧边栏里的空间名，例如这次任务的简称")}
                  </span>
                )}
              </label>
              <label className="flex min-w-0 flex-col gap-1">
                <span className="text-[12px] text-muted">{msg("新分支名")}</span>
                <input
                  className={inputClass}
                  value={effectiveBranch}
                  disabled={busy}
                  onChange={(e) => {
                    setBranchTouched(true);
                    setBranch(e.target.value);
                  }}
                  onCompositionStart={branchIme.onCompositionStart}
                  onCompositionEnd={branchIme.onCompositionEnd}
                  onKeyDown={onInputKeyDown(branchIme)}
                  placeholder={msg("默认与空间名称相同")}
                />
                <span className="text-[11.5px] text-subtle">{msg("每个选中的仓库都会创建这个分支")}</span>
              </label>
            </div>
            <div className="font-mono text-[11.5px] text-subtle">
              {msg("位置")}&nbsp;&nbsp;.worktree/{nameDisplay}/
            </div>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <span className="w-[64px] shrink-0 text-[12px] text-muted">{msg("基线分支")}</span>
              <div className="min-w-[180px] flex-1">
                <BranchSelect
                  value={unifiedBase}
                  remoteBranches={unifiedRemote}
                  localBranches={unifiedLocal}
                  onChange={setUnifiedBase}
                  disabled={busy}
                />
              </div>
              <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-[12px] text-muted">
                <input
                  type="checkbox"
                  checked={fetch}
                  disabled={busy}
                  onChange={(e) => setFetch(e.target.checked)}
                  className="h-3.5 w-3.5 cursor-pointer accent-blue"
                />
                {msg("创建前先 fetch 远程（失败时用本地缓存继续）")}
              </label>
            </div>

            <div>
              {!single && (
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="text-[12px] text-muted">
                    {msg("仓库（已选 {selected}/{total}）", {
                      selected: selectedRels.length,
                      total: repos.length,
                    })}
                  </span>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setSelected(new Set(repos.map((r) => r.relPath)))}
                      className="text-[11.5px] text-blue transition-opacity hover:opacity-80 disabled:opacity-50"
                    >
                      {msg("全选")}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setSelected(new Set())}
                      className="text-[11.5px] text-blue transition-opacity hover:opacity-80 disabled:opacity-50"
                    >
                      {msg("清空")}
                    </button>
                  </div>
                </div>
              )}
              <div className="max-h-[264px] overflow-y-auto rounded-[10px] border border-line/70">
                {repos.map((repo: WorktreeRepoInfo, index: number) => {
                  const resolution = resolutionOf(repo.relPath);
                  const isSelected = single || selected.has(repo.relPath);
                  return (
                    <div
                      key={repo.relPath}
                      className={`flex items-center gap-2.5 px-3 py-2 ${index > 0 ? "border-t border-line/50" : ""} ${repo.error ? "opacity-60" : ""}`}
                    >
                      <label className={`flex min-w-0 flex-1 items-center gap-2.5 ${!single && !busy && !repo.error ? "cursor-pointer" : ""}`}>
                        {!single && (
                          <input
                            type="checkbox"
                            aria-label={repo.name}
                            checked={selected.has(repo.relPath)}
                            disabled={busy || Boolean(repo.error)}
                            onChange={() => toggleRepo(repo.relPath)}
                            className="h-3.5 w-3.5 shrink-0 cursor-pointer accent-blue disabled:cursor-not-allowed"
                          />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-mono text-[12.5px] font-medium text-ink">
                            {repo.name}
                          </div>
                          <div className="text-[11px] text-subtle">{msg("当前 {branch}", { branch: repo.currentBranch })}</div>
                          {isSelected && resolution?.error && (
                            <div className="text-[11px] text-warn">{resolution.error}</div>
                          )}
                          {repo.error && <div className="text-[11px] text-danger">{repo.error}</div>}
                        </div>
                      </label>
                      {!single && (
                        <BranchSelect
                          value={overrides[repo.relPath] ?? null}
                          remoteBranches={rankedRepoRemotes.get(repo.relPath) ?? repo.remoteBranches}
                          localBranches={repo.localBranches}
                          followLabel={msg("跟随统一基线")}
                          onChange={(ref) => setOverride(repo.relPath, ref)}
                          disabled={busy || Boolean(repo.error)}
                          className="w-[190px] shrink-0"
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            {!single && candidates.sharedEntries.length > 0 && (
              <div>
                <div className="mb-1.5 text-[12px] text-muted">{msg("链接到空间")}</div>
                <div className="flex flex-col gap-1">
                  {candidates.sharedEntries.map((entry) => (
                    <label
                      key={entry}
                      className="flex cursor-pointer items-center gap-2 text-[12.5px] text-ink"
                    >
                      <input
                        type="checkbox"
                        checked={sharedChecked.has(entry)}
                        disabled={busy}
                        onChange={() => toggleShared(entry)}
                        className="h-3.5 w-3.5 cursor-pointer accent-blue"
                      />
                      <span className="font-mono">{entry}</span>
                    </label>
                  ))}
                </div>
                <div className="mt-1 text-[11px] text-subtle">
                  {msg("以软链接共享工作区根目录的规则与技能")}
                </div>
              </div>
            )}

            {name.trim() && !nameError && previewLines.length > 0 && (
              <div className="rounded-[10px] border border-line/70 bg-surface-2 px-3 py-2 font-mono text-[11.5px] leading-[1.8] text-muted">
                {previewLines.slice(0, 4).map((line, i) => (
                  <div key={i} className="truncate" title={line}>
                    {line}
                  </div>
                ))}
                {previewLines.length > 4 && (
                  <div>{msg("… 另 {count} 个仓库", { count: previewLines.length - 4 })}</div>
                )}
              </div>
            )}

            {error && <div className="text-[13px] text-danger">{error}</div>}
          </div>
        )}
      </div>
    </DialogShell>
  );
}

function statusText(status: WorktreeRepoStatus): string {
  if (!status.exists) return msg("目录已不存在");
  const parts: string[] = [];
  if (status.changedFiles > 0) parts.push(msg("{count} 个未提交改动", { count: status.changedFiles }));
  if (status.unpushedCommits > 0) parts.push(msg("{count} 个未推送提交", { count: status.unpushedCommits }));
  if (status.error) parts.push(status.error);
  return parts.join(" · ") || msg("干净");
}

function RemoveDialog({ space }: { space: WorktreeSpace }) {
  const closeWorktreeRemoveDialog = useApp((s) => s.closeWorktreeRemoveDialog);
  const removeWorktreeSpace = useApp((s) => s.removeWorktreeSpace);

  const [statuses, setStatuses] = useState<WorktreeRepoStatus[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [deleteBranch, setDeleteBranch] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    bridge
      .worktreeStatus(
        space.parentCwd,
        space.name,
        space.branch,
        space.repos.map((r) => r.relPath),
      )
      .then((list) => {
        if (alive) setStatuses(list);
      })
      .catch((e) => {
        if (alive) setLoadError(errorText(e));
      });
    return () => {
      alive = false;
    };
  }, [space]);

  const anyUnpushed = statuses?.some((s) => s.unpushedCommits > 0) ?? false;
  const anyDirty = statuses?.some((s) => s.changedFiles > 0) ?? false;
  const canRemove = !busy && statuses !== null && !loadError && (!anyDirty || discard);

  const doRemove = async () => {
    setBusy(true);
    setError("");
    try {
      await removeWorktreeSpace(space, { deleteBranch, force: discard });
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <DialogShell
      label={msg("移除 Worktree 空间")}
      onClose={closeWorktreeRemoveDialog}
      busy={busy}
      footer={
        <div className="flex items-center justify-end gap-2 border-t border-line/70 px-5 py-3">
          <button
            type="button"
            onClick={closeWorktreeRemoveDialog}
            disabled={busy}
            className="rounded-md border border-line px-3 py-1.5 text-[13px] text-ink transition-colors hover:bg-hover disabled:opacity-50"
          >
            {msg("取消")}
          </button>
          <button
            type="button"
            onClick={() => void doRemove()}
            disabled={!canRemove}
            className="flex items-center gap-1.5 rounded-md border border-danger/40 bg-danger/10 px-3 py-1.5 text-[13px] font-medium text-danger transition-colors hover:bg-danger/15 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy && <span className="spinner !h-3 !w-3 !border-danger !border-t-transparent" />}
            {msg("移除 Worktree")}
          </button>
        </div>
      }
    >
      <DialogHeader
        title={msg("移除 Worktree 空间")}
        subtitle={
          <>
            <IconGitBranch size={11} className="mr-1 inline text-muted" />
            {space.name} · {msg("分支")} <span className="font-mono text-[11.5px]">{space.branch}</span>
          </>
        }
        onClose={closeWorktreeRemoveDialog}
        busy={busy}
      />
      <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-4">
        <p className="mb-3 text-[13px] text-muted">{msg("移除后，这个空间下的会话会移到「已归档」。")}</p>
        {loadError && <div className="mb-3 text-[13px] text-danger">{loadError}</div>}
        {statuses === null && !loadError && (
          <div className="py-8 text-center text-[13px] text-muted">{msg("正在检查工作区状态…")}</div>
        )}
        {statuses !== null && (
          <div className="mb-3 overflow-hidden rounded-[10px] border border-line/70">
            {statuses.map((status, index) => (
              <div
                key={status.relPath}
                className={`flex items-center justify-between gap-3 px-3 py-2 ${index > 0 ? "border-t border-line/50" : ""}`}
              >
                <span className="truncate font-mono text-[12.5px] font-medium text-ink">
                  {status.relPath}
                </span>
                <span
                  className={`shrink-0 text-[11.5px] ${
                    status.error || status.changedFiles > 0 ? "text-warn" : "text-subtle"
                  }`}
                >
                  {statusText(status)}
                </span>
              </div>
            ))}
          </div>
        )}
        <div className="flex flex-col gap-2">
          <label className="flex cursor-pointer items-center gap-2 text-[13px] text-ink">
            <input
              type="checkbox"
              checked={deleteBranch}
              disabled={busy}
              onChange={(e) => setDeleteBranch(e.target.checked)}
              className="h-3.5 w-3.5 cursor-pointer accent-blue"
            />
            {msg("同时删除分支 {branch}", { branch: space.branch })}
          </label>
          {deleteBranch && anyUnpushed && (
            <div className="pl-5 text-[11.5px] text-warn">{msg("未推送的提交将无法找回")}</div>
          )}
          {anyDirty && (
            <>
              <label className="flex cursor-pointer items-center gap-2 text-[13px] text-ink">
                <input
                  type="checkbox"
                  checked={discard}
                  disabled={busy}
                  onChange={(e) => setDiscard(e.target.checked)}
                  className="h-3.5 w-3.5 cursor-pointer accent-blue"
                />
                {msg("丢弃未提交改动并强制移除")}
              </label>
              <div className="pl-5 text-[11.5px] text-subtle">{msg("未勾选时无法移除包含未提交改动的空间")}</div>
            </>
          )}
        </div>
        {error && <div className="mt-3 text-[13px] text-danger">{error}</div>}
      </div>
    </DialogShell>
  );
}

export function WorktreeDialogHost() {
  const createCwd = useApp((s) => s.worktreeDialog?.cwd ?? null);
  const removeSpace = useApp((s) => s.worktreeRemoveTarget);
  if (createCwd) return <CreateDialog key={createCwd} cwd={createCwd} />;
  if (removeSpace) return <RemoveDialog key={removeSpace.path} space={removeSpace} />;
  return null;
}
