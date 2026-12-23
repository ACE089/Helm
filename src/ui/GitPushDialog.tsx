import { useEffect, useMemo, useState } from "react";
import type { GitBranchInfo, GitPushPreview, RepoSummary, WorkspaceGitSnapshot } from "../bridge/types";
import { bridge } from "../bridge";
import {
  defaultPushSelection,
  defaultTrackForTarget,
  formatGitError,
  orderedPushTargets,
} from "../git/branch-actions";
import {
  buildRepoFileMap,
  diffPreCommitSnapshot,
  filterFreshCommitPaths,
  findMixedStagedFiles,
  type PreCommitDriftResult,
  type PreCommitReviewedSnapshot,
} from "../git/commit-consistency";
import { useApp } from "../app-store";
import { msg, useUiLanguage } from "../locale";
import {
  AnchoredMenu,
  GitModal,
  MenuSearch,
  RefOptionList,
  useOptionKeys,
  useRefFilter,
  type RefOption,
} from "./GitControls";
import {
  IconAlertTriangle,
  IconArrowDown,
  IconChevronDown,
  IconGitBranch,
  IconGitGraph,
  IconPlus,
} from "./Icons";
import "./git-dialogs.css";

export interface GitPushDialogProps {
  cwd: string;
  repo: RepoSummary;
  /** When set, the checked files are committed first, then the new tip is pushed. */
  commit?: {
    paths: string[];
    message: string;
    reviewedSnapshot?: PreCommitReviewedSnapshot;
    mixedCount?: number;
  };
  onClose: () => void;
  /** Called immediately when the pre-commit freshness check refreshes the workspace snapshot. */
  onSnapshotRefreshed?: (snapshot: WorkspaceGitSnapshot) => void;
  /** Called right after the local commit succeeds (draft/selection cleanup). */
  onCommitted?: () => void;
  /** Called after any successful mutation so the pane can refresh. */
  onDone: () => void;
}

export function GitPushDialog({
  cwd,
  repo,
  commit,
  onClose,
  onSnapshotRefreshed,
  onCommitted,
  onDone,
}: GitPushDialogProps) {
  const uiLanguage = useUiLanguage();
  const { showToast } = useApp.getState();
  const [info, setInfo] = useState<GitBranchInfo | null>(null);
  const [infoError, setInfoError] = useState<string | null>(null);
  const [remote, setRemote] = useState<string | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  const [track, setTrack] = useState<boolean | null>(null);
  const [preview, setPreview] = useState<GitPushPreview | null>(null);
  const [previewKey, setPreviewKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [driftState, setDriftState] = useState<{
    freshRepo: RepoSummary | null;
    drift: PreCommitDriftResult;
    overridePaths: string[];
    mixedCount: number;
  } | null>(null);
  const [remotePicker, setRemotePicker] = useState<HTMLButtonElement | null>(null);
  const [targetPicker, setTargetPicker] = useState<HTMLButtonElement | null>(null);

  const branch = repo.branch;

  useEffect(() => {
    let stopped = false;
    void (async () => {
      try {
        const next = await bridge.gitBranches(cwd, repo.relPath);
        if (stopped) return;
        setInfo(next);
        const selection = defaultPushSelection(next, branch);
        setRemote(selection.remote);
        setTarget(selection.target);
      } catch (err) {
        if (!stopped) setInfoError(formatGitError(err));
      }
    })();
    return () => {
      stopped = true;
    };
  }, [cwd, repo.relPath, branch]);

  // Debounced preview keyed by remote/target; a stale response is dropped.
  const wantedKey = remote && target ? `${remote}/${target}` : null;
  useEffect(() => {
    setPreview(null);
    setPreviewKey(null);
    setError(null);
    if (!remote || !target) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const result = await bridge.gitPushPreview(cwd, repo.relPath, {
          branch,
          remote,
          target,
          track: false,
        });
        if (!cancelled) {
          setPreview(result);
          setPreviewKey(`${remote}/${target}`);
        }
      } catch (err) {
        if (!cancelled) setError(formatGitError(err));
      }
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [cwd, repo.relPath, branch, remote, target]);

  const matchedPreview = preview && previewKey === wantedKey ? preview : null;

  const alreadyTrackingTarget = Boolean(
    remote && target && info?.upstream === `${remote}/${target}`,
  );
  const trackDefault = useMemo(() => {
    if (!target || !matchedPreview) return false;
    return defaultTrackForTarget({
      targetExists: matchedPreview.exists,
      target,
      branch,
      upstream: info?.upstream ?? null,
    });
  }, [matchedPreview, target, branch, info]);
  const trackEffective = track ?? trackDefault;
  // Tracking toggle is only meaningful when the push would change the upstream.
  const showTrack = Boolean(remote && target && !alreadyTrackingTarget);

  const defaultBranchNames = useMemo(() => {
    const names = new Set<string>();
    for (const ref of info?.defaultBranches ?? []) {
      if (remote && ref.startsWith(`refs/remotes/${remote}/`)) {
        names.add(ref.slice(`refs/remotes/${remote}/`.length));
      }
    }
    if (names.size === 0) {
      names.add("main");
      names.add("master");
    }
    return names;
  }, [info, remote]);

  const differentName = Boolean(remote && target) && target !== branch;
  const targetsDefault =
    Boolean(remote && target) && defaultBranchNames.has(target ?? "");
  const risky = differentName || targetsDefault;

  const warnings = useMemo(() => {
    const list: string[] = [];
    if (matchedPreview && matchedPreview.behind > 0) {
      list.push(
        msg("本地记录显示目标分支有 {count} 个提交尚未合入，推送可能被拒绝。", {
          count: matchedPreview.behind,
        }),
      );
    }
    if (differentName && remote && target) {
      list.push(
        msg("将推送为不同名称的远程分支：{branch} → {remote}/{target}。", {
          branch,
          remote,
          target,
        }),
      );
    }
    if (targetsDefault && remote && target) {
      list.push(
        msg("目标是远程默认分支 {remote}/{target}，请确认推送。", { remote, target }),
      );
    }
    return list;
  }, [matchedPreview, differentName, targetsDefault, branch, remote, target, uiLanguage]);

  const targetOptions = useMemo<RefOption[]>(() => {
    if (!info || !remote) return [];
    return orderedPushTargets(info, remote, branch, repo.detached).map((item) => ({
      key: item.name,
      label: item.name,
      group: item.exists ? msg("{remote} 已有分支", { remote }) : msg("发布新分支"),
      trailing: !item.exists
        ? msg("新分支")
        : item.isDefault
          ? msg("默认")
          : item.isSameName
            ? msg("同名")
            : undefined,
      tick: item.name === target,
    }));
  }, [info, remote, branch, repo.detached, target, uiLanguage]);

  const canPush =
    !busy &&
    Boolean(remote) &&
    Boolean(target?.trim()) &&
    matchedPreview !== null &&
    (matchedPreview.head !== null || Boolean(commit));

  const confirm = async (forceLatest = false) => {
    if (!canPush || !remote || !target || !matchedPreview) return;
    setBusy(true);
    setError(null);
    let expectedHead = matchedPreview.head;
    if (commit) {
      let commitRepo = repo;
      let commitPaths = commit.paths;
      if (forceLatest) {
        if (
          !driftState?.freshRepo ||
          driftState.drift.branchChanged ||
          driftState.overridePaths.length === 0
        ) {
          setBusy(false);
          return;
        }
        commitRepo = driftState.freshRepo;
        commitPaths = driftState.overridePaths;
      } else if (commit.reviewedSnapshot) {
        try {
          const freshSnapshot = await bridge.gitWorkspaceSnapshot(cwd);
          const freshRepo = freshSnapshot.repos.find((item) => item.relPath === repo.relPath) ?? null;
          const drift = diffPreCommitSnapshot(commit.reviewedSnapshot, freshRepo);
          if (drift.hasDrift) {
            onSnapshotRefreshed?.(freshSnapshot);
            const overridePaths = filterFreshCommitPaths(commit.paths, freshRepo);
            const overrideSet = new Set(overridePaths);
            const mixedCount = freshRepo
              ? findMixedStagedFiles(
                  [...buildRepoFileMap(freshRepo).values()].filter((file) =>
                    overrideSet.has(file.path),
                  ),
                ).length
              : 0;
            setDriftState({ freshRepo, drift, overridePaths, mixedCount });
            setBusy(false);
            return;
          }
        } catch (err) {
          setError(formatGitError(err));
          setBusy(false);
          return;
        }
      }

      try {
        const res = await bridge.gitCommit(
          cwd,
          commitRepo.relPath,
          commit.message,
          false,
          commitPaths,
          commitRepo.detached ? undefined : commitRepo.branch,
        );
        if (!res.ok) {
          setError(res.message || msg("提交失败"));
          setBusy(false);
          return;
        }
        setDriftState(null);
        onCommitted?.();
        if (!res.commitHash) {
          // The commit landed but no hash came back: never retry the commit or
          // fall back to a stale preview HEAD — report local success only.
          showToast(msg("本地提交成功，远程推送未执行，请稍后重新推送"), "error");
          onDone();
          onClose();
          return;
        }
        expectedHead = res.commitHash;
      } catch (err) {
        setError(formatGitError(err));
        setBusy(false);
        return;
      }
    }
    if (!expectedHead) {
      setError(msg("无法确定要推送的提交，请刷新后重试"));
      setBusy(false);
      return;
    }
    try {
      const res = await bridge.gitPushTarget(
        cwd,
        repo.relPath,
        { branch, remote, target: target.trim(), track: trackEffective },
        expectedHead,
      );
      if (res.ok) {
        showToast(msg("已推送到 {remote}/{target}", { remote, target: target.trim() }), "info");
        onDone();
        onClose();
      } else if (commit) {
        showToast(
          msg("本地提交成功，远程推送失败：{error}", { error: res.output || msg("未知错误") }),
          "error",
        );
        onDone();
        onClose();
      } else {
        setError(res.output || msg("推送失败"));
        setBusy(false);
      }
    } catch (err) {
      const message = formatGitError(err);
      if (commit) {
        showToast(msg("本地提交成功，远程推送失败：{error}", { error: message }), "error");
        onDone();
        onClose();
      } else {
        setError(message);
        setBusy(false);
      }
    }
  };
  // Safe Enter on the modal panel itself: only for non-risky pushes without unresolved drift.
  const handleConfirm = canPush && !risky && !driftState ? () => void confirm() : undefined;

  const ctaLabel = commit
    ? msg("提交并推送")
    : matchedPreview && !matchedPreview.exists
      ? msg("发布分支")
      : risky
        ? msg("确认推送")
        : msg("推送");

  const pendingCount = (matchedPreview?.count ?? 0) + (commit ? 1 : 0);

  return (
    <GitModal
      title={commit ? msg("提交并推送") : msg("推送到远程")}
      icon={<IconGitGraph size={17} className="text-muted" />}
      width={440}
      busy={busy}
      onClose={onClose}
      onConfirm={handleConfirm}
      footer={
        driftState ? (
          <>
            <button
              type="button"
              className="git-btn git-btn-ghost"
              disabled={busy}
              onClick={() => {
                onDone();
                onClose();
              }}
            >
              {msg("刷新并取消")}
            </button>
            <button
              type="button"
              className="git-btn git-btn-primary"
              disabled={
                !canPush ||
                !driftState.freshRepo ||
                driftState.drift.branchChanged ||
                driftState.overridePaths.length === 0
              }
              onClick={() => void confirm(true)}
            >
              {busy ? msg("处理中…") : msg("仍按最新内容提交并推送")}
            </button>
          </>
        ) : (
          <>
            <button type="button" className="git-btn git-btn-ghost" disabled={busy} onClick={onClose}>
              {msg("取消")}
            </button>
            <button
              type="button"
              className="git-btn git-btn-primary"
              disabled={!canPush}
              onClick={() => void confirm()}
            >
              {busy ? msg("处理中…") : ctaLabel}
            </button>
          </>
        )
      }
    >
      {infoError ? (
        <div className="git-note git-note-error">{infoError}</div>
      ) : !info ? (
        <div className="flex items-center gap-2 py-2 text-ui-xs text-muted">
          <span className="spinner !h-3 !w-3" />
          <span>{msg("正在读取远程信息…")}</span>
        </div>
      ) : (
        <>
          <div className="git-push-src" title={`${repo.name} · ${branch}`}>
            <IconGitBranch size={12} className="shrink-0 text-muted" />
            <span className="shrink-0 text-ui-xs text-muted">{repo.name}</span>
            <span className="min-w-0 truncate font-mono text-ui-sm text-ink-strong">{branch}</span>
          </div>
          <div className="git-push-arrow">
            <IconArrowDown size={13} />
          </div>
          {info.remotes.length === 0 ? (
            <div className="git-note git-note-info">
              <span>{msg("该仓库还没有配置远程仓库，请先在终端中 git remote add。")}</span>
            </div>
          ) : (
            <div className="git-push-dst">
              {info.remotes.length === 1 ? (
                <span className="git-field-trigger !cursor-default" title={info.remotes[0]}>
                  <span className="git-field-value font-mono">{info.remotes[0]}</span>
                </span>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  title={remote ?? msg("选择远程")}
                  aria-label={msg("选择远程")}
                  onClick={(event) => setRemotePicker(remotePicker ? null : event.currentTarget)}
                  className="git-field-trigger"
                >
                  <span className="git-field-value font-mono">{remote ?? msg("选择远程")}</span>
                  <IconChevronDown size={11} className="shrink-0 text-subtle" />
                </button>
              )}
              <button
                type="button"
                disabled={busy || !remote}
                title={target ? `${remote}/${target}` : msg("选择分支")}
                aria-label={msg("选择远程分支")}
                onClick={(event) => setTargetPicker(targetPicker ? null : event.currentTarget)}
                className="git-field-trigger"
              >
                <span className="git-field-value font-mono">{target || msg("选择分支")}</span>
                <IconChevronDown size={11} className="shrink-0 text-subtle" />
              </button>
            </div>
          )}
        </>
      )}

      {matchedPreview && (
        <details className="group">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-ui-xs text-muted [&::-webkit-details-marker]:hidden">
            <span className="inline-flex items-center gap-1">
              <IconChevronDown
                size={11}
                className="transition-transform group-open:rotate-0 -rotate-90"
              />
              {msg("待推送 {count} 个提交", { count: pendingCount })}
            </span>
            <span>{msg("基于本地远程跟踪记录")}</span>
          </summary>
          <div className="mt-1.5 max-h-32 overflow-y-auto rounded-md bg-surface px-2 py-1 shadow-[inset_0_0_0_1px_var(--line)]">
            {commit && (
              <div className="flex items-center gap-2 py-0.5 font-mono text-ui-xs text-blue">
                <span className="shrink-0 text-blue">{msg("待提交")}</span>
                <span className="truncate">{commit.message}</span>
              </div>
            )}
            {matchedPreview.commits.map((c) => (
              <div key={c.hash} className="flex items-center gap-2 py-0.5 font-mono text-ui-xs">
                <span className="shrink-0 text-muted">{c.hash}</span>
                <span className="truncate text-ink">{c.subject}</span>
              </div>
            ))}
            {matchedPreview.count > matchedPreview.commits.length && (
              <div className="py-0.5 text-ui-xs text-subtle">
                {msg("… 还有 {count} 个提交未显示", {
                  count: matchedPreview.count - matchedPreview.commits.length,
                })}
              </div>
            )}
          </div>
        </details>
      )}

      {!matchedPreview && !error && remote && target && (
        <div className="flex items-center gap-2 text-ui-xs text-muted">
          <span className="spinner !h-3 !w-3" />
          <span>{msg("正在统计待推送提交…")}</span>
        </div>
      )}

      {matchedPreview && matchedPreview.head === null && !commit && (
        <div className="git-note git-note-info">
          <span>{msg("本地分支还没有提交可推送。")}</span>
        </div>
      )}

      {warnings.length > 0 && (
        <div className="git-note git-note-warn">
          <IconAlertTriangle size={13} className="mt-px shrink-0" />
          <span className="min-w-0">
            {warnings.map((line) => (
              <span key={line} className="block">
                {line}
              </span>
            ))}
          </span>
        </div>
      )}

      {info && showTrack && remote && target && (
        <label className="flex items-center gap-2 text-ui-sm text-ink">
          <input
            type="checkbox"
            checked={trackEffective}
            disabled={busy}
            onChange={(event) => setTrack(event.target.checked)}
          />
          <span
            className="min-w-0 truncate"
            title={msg("推送后将上游设为 {remote}/{target}", { remote, target })}
          >
            {msg("推送后将上游设为 {remote}/{target}", { remote, target })}
          </span>
        </label>
      )}

      {commit && !driftState && (commit.mixedCount ?? 0) > 0 && (
        <div className="git-note git-note-info">
          <IconAlertTriangle size={13} className="mt-px shrink-0" />
          <span className="min-w-0">
            {msg("{count} 个文件同时含已暂存与未暂存修改，提交将包含整个文件改动", {
              count: commit.mixedCount ?? 0,
            })}
          </span>
        </div>
      )}

      {driftState && (
        <div className="git-note git-note-warn">
          <IconAlertTriangle size={13} className="mt-px shrink-0" />
          <div className="min-w-0 flex-1 space-y-1">
            <div className="font-medium">{msg("提交前检测到文件变化")}</div>
            <div>{msg("以下勾选文件在你查看后发生了变化，请确认是否仍按最新内容提交。")}</div>
            {driftState.drift.repoMissing && (
              <div>{msg("目标仓库在当前工作区中已不可用，请刷新后重试。")}</div>
            )}
            {driftState.drift.branchChanged && driftState.drift.freshBranch && (
              <div>
                {msg("当前分支已从 {from} 变为 {to}。", {
                  from: driftState.drift.previousBranch,
                  to: driftState.drift.freshBranch,
                })}
              </div>
            )}
            {driftState.drift.items.length > 0 && (
              <ul className="space-y-0.5 font-mono text-ui-xs">
                {driftState.drift.items.slice(0, 8).map((item) => (
                  <li key={`${item.kind}-${item.path}`} className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate">{item.path}</span>
                    <span className="shrink-0 opacity-80">
                      {item.kind === "modified" ? msg("已更新") : msg("已消失或已提交")}
                    </span>
                  </li>
                ))}
                {driftState.drift.items.length > 8 && (
                  <li className="opacity-80">
                    {msg("… 另 {count} 个文件", { count: driftState.drift.items.length - 8 })}
                  </li>
                )}
              </ul>
            )}
            {driftState.mixedCount > 0 && (
              <div>
                {msg("{count} 个文件同时含已暂存与未暂存修改，提交将包含整个文件改动", {
                  count: driftState.mixedCount,
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {error && <div className="git-note git-note-error">{error}</div>}

      {remotePicker && info && (
        <AnchoredMenu
          anchor={remotePicker}
          width={240}
          onClose={() => setRemotePicker(null)}
          ariaLabel={msg("选择远程")}
        >
          <RefOptionList
            options={info.remotes.map((name) => ({
              key: name,
              label: name,
              tick: name === remote,
            }))}
            activeIndex={-1}
            onPick={(option) => {
              if (option.key !== remote) {
                setRemote(option.key);
                const upstreamBranch =
                  info.upstream?.startsWith(`${option.key}/`)
                    ? info.upstream.slice(option.key.length + 1)
                    : null;
                setTarget(upstreamBranch ?? branch);
                setTrack(null);
              }
              setRemotePicker(null);
            }}
          />
        </AnchoredMenu>
      )}

      {targetPicker && remote && (
        <AnchoredMenu
          anchor={targetPicker}
          width={300}
          onClose={() => setTargetPicker(null)}
          ariaLabel={msg("选择远程分支")}
        >
          <TargetPickerList
            options={targetOptions}
            onPick={(name) => {
              if (name !== target) {
                setTarget(name);
                setTrack(null);
              }
              setTargetPicker(null);
            }}
          />
        </AnchoredMenu>
      )}
    </GitModal>
  );
}

function TargetPickerList({
  options,
  onPick,
}: {
  options: RefOption[];
  onPick: (name: string) => void;
}) {
  const [query, setQuery] = useState("");
  const trimmed = query.trim();
  const filtered = useRefFilter(options, query);
  const exact = options.some((o) => o.label === trimmed);
  const keys = useOptionKeys(filtered, (option) => onPick(option.key), {
    allowNew: Boolean(trimmed) && !exact,
    onNewName: onPick,
  });
  return (
    <>
      <MenuSearch
        value={query}
        onChange={setQuery}
        onKeyDown={keys.onKeyDown}
        placeholder={msg("输入远程分支名…")}
      />
      <RefOptionList
        options={filtered}
        activeIndex={keys.activeIndex}
        onHover={keys.setActiveIndex}
        onPick={(option) => onPick(option.key)}
        emptyHint={trimmed ? msg("远程没有该分支，回车以新名称推送") : msg("没有匹配的分支")}
      />
      {trimmed && !exact && (
        <div className="git-menu-foot">
          <button
            type="button"
            data-active={keys.activeIndex === -1}
            onClick={() => onPick(trimmed)}
            className="git-menu-item"
          >
            <span className="git-menu-tick">
              <IconPlus size={11} className="text-muted" />
            </span>
            <span className="git-menu-label">{msg("以新名称 \"{name}\" 推送", { name: trimmed })}</span>
          </button>
        </div>
      )}
    </>
  );
}
