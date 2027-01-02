import { syncDeletesTarget, syncWritesTarget } from "../../../cloud/sync-actions";
import { useEffect, useMemo, useRef, useState } from "react";
import { useApp } from "../../../app-store";
import type { MergeConflict, MergeResolution, RepoSummary } from "../../../bridge/types";
import { useCloudStore } from "../../../cloud/store";
import type {
  SyncDiffItem,
  SyncDiffKind,
  SyncDirection,
  SyncResolutionAction,
  SyncRestorePoint,
  SyncItemSelection,
  SyncPreviewResult,
  WorkspaceCopy,
} from "../../../cloud/types";
import { relativeTime } from "../../../format";
import { msg, useUiLanguage } from "../../../locale";
import { Alert } from "../../Alert";
import { Disclosure } from "../../AnimatedHeight";
import {
  IconAlertTriangle,
  IconArrowLeftRight,
  IconChevronDown,
  IconCloudDownload,
  IconCloudUpload,
  IconFileDiff,
  IconGitBranch,
  IconHistory,
  IconRefresh,
  IconRotateCcw,
  IconX,
} from "../../Icons";
import { isImeComposing } from "../../ime";
import { MergeEditor, type MergeConflictSource } from "../../MergeEditor";
import { SelectionThumb } from "../../SelectionMotion";
import { SettingSelect } from "../../SettingSelect";
import { CloudModalPortal } from "../CloudModal";

function diffKindMeta(kind: SyncDiffKind): { label: string; tone: string; isConflict: boolean } {
  switch (kind) {
    case "serverOnly":
      return { label: msg("仅服务器修改"), tone: "bg-blue-soft text-blue", isConflict: false };
    case "localOnly":
      return { label: msg("仅本机修改"), tone: "bg-hover text-muted", isConflict: false };
    case "identical":
      return { label: msg("一致"), tone: "bg-ok-soft text-ok", isConflict: false };
    case "autoMergeable":
      return { label: msg("可自动合并"), tone: "bg-ok-soft text-ok", isConflict: false };
    case "textConflict":
      return { label: msg("文本冲突"), tone: "bg-warn-soft text-warn", isConflict: true };
    case "deleteModifyConflict":
      return { label: msg("删改冲突"), tone: "bg-danger-soft text-danger", isConflict: true };
    case "binaryConflict":
      return { label: msg("二进制冲突"), tone: "bg-danger-soft text-danger", isConflict: true };
    case "caseCollision":
      return { label: msg("大小写路径冲突"), tone: "bg-danger-soft text-danger", isConflict: true };
    case "ambiguousRename":
      return { label: msg("重命名不明"), tone: "bg-warn-soft text-warn", isConflict: true };
  }
}

function actionLabel(action: SyncResolutionAction, direction: SyncDirection): string {
  switch (action) {
    case "apply":
      return direction === "toRemote" ? msg("发送到服务器") : msg("带回本机");
    case "skip":
      return msg("跳过");
    case "keepLocal":
      return msg("保留本机");
    case "keepRemote":
      return msg("保留服务器");
    case "saveCopy":
      return msg("另存副本");
    case "useMerged":
      return msg("采用合并结果");
    case "confirmDelete":
      return msg("确认删除");
  }
}

function itemFullPath(item: SyncDiffItem): string {
  return item.repoRelPath === "." ? item.relPath : `${item.repoRelPath}/${item.relPath}`;
}

const EMPTY_RESTORE_POINTS: SyncRestorePoint[] = [];

function buildSyntheticRepoSummary(workspace: WorkspaceCopy, item: SyncDiffItem): RepoSummary {
  const repo = workspace.repos.find((r) => r.repoId === item.repoId);
  return {
    relPath: item.repoRelPath,
    name: repo?.name ?? item.repoName,
    absPath: `${workspace.workspaceCopyId}:${item.repoRelPath}`,
    branch: repo?.remoteTaskBranch ?? (workspace.isGit ? "HEAD" : "snapshot"),
    detached: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    unpushedCommits: 0,
    hasHead: workspace.isGit,
    staged: [],
    unstaged: [],
    totalChanged: 1,
    additions: item.additions ?? 0,
    deletions: item.deletions ?? 0,
    error: null,
  };
}

export function SyncDrawer({
  workspace,
  initialDirection,
  onClose,
}: {
  workspace: WorkspaceCopy;
  initialDirection: SyncDirection;
  onClose: () => void;
}) {
  useUiLanguage();
  const cached = useCloudStore((s) => s.syncComparisonByCopy[workspace.workspaceCopyId]);
  const [preview, setPreview] = useState<{ selections: SyncItemSelection[]; result: SyncPreviewResult } | null>(null);
  const restorePoints = useCloudStore(
    (s) => s.restorePointsByCopy[workspace.workspaceCopyId] ?? EMPTY_RESTORE_POINTS,
  );
  const [success, setSuccess] = useState("");
  const {
    compareSync,
    previewSync,
    applySync,
    resolveSyncConflict,
    loadRestorePoints,
    restoreSyncPoint,
    openInLocalWorktree,
  } = useCloudStore.getState();

  const [direction, setDirection] = useState<SyncDirection>(initialDirection);
  const comparison = cached?.direction === direction ? cached : undefined;
  const [accountingTab, setAccountingTab] = useState<"task" | "commit" | "push">("task");
  const [importMode, setImportMode] = useState<"applyFiles" | "newWorktree">("applyFiles");
  const [worktreeName, setWorktreeName] = useState(`cloud-${workspace.workspaceCopyId.slice(-6)}`);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [actionsByItem, setActionsByItem] = useState<Record<string, SyncResolutionAction>>({});
  const [deleteConfirmedIds, setDeleteConfirmedIds] = useState<Set<string>>(new Set());
  const [expandedItemIds, setExpandedItemIds] = useState<Record<string, boolean>>({});
  const [allowBundle, setAllowBundle] = useState(false);
  const loadId = useRef(0);
  const [showRestorePoints, setShowRestorePoints] = useState<boolean>(false);
  const [mergeItem, setMergeItem] = useState<SyncDiffItem | null>(null);
  const [mergeBusy, setMergeBusy] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(false);
  const [applying, setApplying] = useState<boolean>(false);
  const [error, setError] = useState<string>("");

  const loadAll = async (dir: SyncDirection) => {
    const id = ++loadId.current;
    setLoading(true);
    setError("");
    setSuccess("");
    setPreview(null);
    setSelectedIds(new Set());
    setAllowBundle(false);
    try {
      const [cmp] = await Promise.all([
        compareSync(workspace.workspaceCopyId, dir),
        loadRestorePoints(workspace.workspaceCopyId),
      ]);
      if (loadId.current !== id) return;
      // Pre-select safe unidirectional / auto-mergeable items; never auto-confirm deletes or conflicts
      const initialSel = new Set<string>();
      const initialAct: Record<string, SyncResolutionAction> = {};
      for (const item of cmp.items) {
        initialAct[item.itemId] = item.recommendedAction;
        const meta = diffKindMeta(item.kind);
        if (!meta.isConflict && !item.isDelete && item.kind !== "identical") {
          const isIncoming = dir === "toLocal" ? item.kind === "serverOnly" : item.kind === "localOnly";
          if (isIncoming || item.kind === "autoMergeable") {
            initialSel.add(item.itemId);
          }
        }
      }
      setSelectedIds(initialSel);
      setActionsByItem(initialAct);
      setDeleteConfirmedIds(new Set());
    } catch (err) {
      if (loadId.current !== id) return;
      setError(err && typeof err === "object" && "message" in err ? String((err as { message: unknown }).message) : String(err));
    } finally {
      if (loadId.current === id) setLoading(false);
    }
  };

  useEffect(() => {
    void loadAll(direction);
    return () => { loadId.current++; };
  }, [workspace.workspaceCopyId, direction]);

  useEffect(() => {
    if (mergeItem) return;
    const onKey = (e: KeyboardEvent) => {
      if (isImeComposing(e) || e.defaultPrevented) return;
      if (e.key === "Escape" && !applying) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [applying, mergeItem, onClose]);

  const items = comparison?.items ?? [];

  const selections = useMemo(
    () =>
      items.map((item) => {
        const checked = selectedIds.has(item.itemId);
        const chosen = actionsByItem[item.itemId] ?? item.recommendedAction;
        if (!checked) return { itemId: item.itemId, action: "skip" as const };
        if (syncDeletesTarget(item, direction, chosen) && !deleteConfirmedIds.has(item.itemId)) {
          return { itemId: item.itemId, action: "skip" as const };
        }
        return {
          itemId: item.itemId,
          action: chosen,
          mergedText: chosen === "useMerged" ? item.mergedPreview ?? null : null,
        };
      }),
    [items, selectedIds, actionsByItem, deleteConfirmedIds, direction],
  );
  const syncPreview = preview?.selections === selections ? preview.result : null;
  const openWorktree = workspace.isGit && direction === "toLocal" && importMode === "newWorktree";

  const pendingDeleteConfirmCount = useMemo(
    () =>
      items.filter(
        (item) =>
          selectedIds.has(item.itemId) &&
          syncDeletesTarget(item, direction, actionsByItem[item.itemId] ?? item.recommendedAction) &&
          !deleteConfirmedIds.has(item.itemId),
      ).length,
    [items, selectedIds, actionsByItem, deleteConfirmedIds, direction],
  );

  const activeSelectionCount = useMemo(
    () => selections.filter((s) => syncWritesTarget(s.action, direction)).length,
    [selections, direction],
  );

  const handlePreview = async () => {
    setError("");
    try {
      const result = await previewSync({
        workspaceCopyId: workspace.workspaceCopyId,
        direction,
        selections,
        importMode: "applyFiles",
      });
      setPreview({ selections, result });
    } catch (err) {
      setError(err && typeof err === "object" && "message" in err ? String((err as { message: unknown }).message) : String(err));
    }
  };

  const handleApply = async () => {
    if (!comparison) return;
    setApplying(true);
    setError("");
    try {
      if (openWorktree) {
        const res = await openInLocalWorktree({
          workspaceCopyId: workspace.workspaceCopyId,
          repoIds: workspace.repos.filter((r) => r.isGit).map((r) => r.repoId),
          worktreeName: worktreeName.trim() || `cloud-${workspace.workspaceCopyId.slice(-6)}`,
        });
        useApp.getState().showToast(res.receipt.detail || msg("已在新 Worktree 打开远端成果"), "info");
      } else {
        const res = await applySync({
          workspaceCopyId: workspace.workspaceCopyId,
          direction,
          expectedLocalRevision: comparison.localRevision,
          expectedRemoteRevision: comparison.remoteRevision,
          importMode: "applyFiles",
          selections,
          includeBundleRepoIds:
            allowBundle && direction === "toRemote"
              ? comparison.bundlePlans.map((b) => b.repoId)
              : [],
          allowUnpushedBundle: allowBundle && direction === "toRemote",
        });
        await loadAll(direction);
        if (res.staleDetected) {
          setError(msg("预览后文件已发生变化，请刷新差异后重新确认"));
        } else if (res.receipt.status !== "confirmed" || res.warnings.length) {
          setError([res.receipt.detail, ...res.warnings].filter(Boolean).join(" · "));
        } else {
          setSuccess(res.receipt.detail || msg("已应用所选变更并创建恢复点"));
        }
      }
    } catch (err) {
      setError(err && typeof err === "object" && "message" in err ? String((err as { message: unknown }).message) : String(err));
    } finally {
      setApplying(false);
    }
  };

  // Generalized MergeEditor conflict source for BOTH Git and no-Git 3-way text conflicts!
  const mergeConflictSource = useMemo<MergeConflictSource | undefined>(() => {
    if (!mergeItem || !comparison) return undefined;
    const conflictItems = comparison.items.filter(
      (i) => i.itemId === mergeItem.itemId || (!i.isBinary &&
        (i.kind === "textConflict" || i.kind === "deleteModifyConflict") &&
        (!selectedIds.has(i.itemId) || (actionsByItem[i.itemId] ?? "skip") === "skip")),
    );
    const byFullPath = new Map(conflictItems.map((i) => [itemFullPath(i), i]));
    return {
      pendingPaths: conflictItems.map(itemFullPath),
      backLabel: msg("返回两端对比"),
      resolvedToast: msg("冲突已保存至本次交接预览"),
      hideAskAi: true,
      read: async (targetPath: string): Promise<MergeConflict | null> => {
        const item = byFullPath.get(targetPath) ?? mergeItem;
        return {
          version: `${comparison.localRevision}:${comparison.remoteRevision}:${item.itemId}`,
          base: item.baseContent ?? null,
          ours: item.localContent ?? null,
          theirs: item.remoteContent ?? null,
          hasOurs: item.localExists,
          hasTheirs: item.remoteExists,
          working: item.conflictMarkers ?? item.mergedPreview ?? item.localContent ?? null,
          binary: item.isBinary,
        };
      },
      resolve: async (targetPath: string, _version: string, result: MergeResolution) => {
        const item = byFullPath.get(targetPath) ?? mergeItem;
        const resolution =
          result.kind === "text"
            ? ({ kind: "mergedText", text: result.text } as const)
            : result.kind === "ours"
              ? ({ kind: "keepLocal" } as const)
              : ({ kind: "keepRemote" } as const);
        const updated = await resolveSyncConflict({
          workspaceCopyId: workspace.workspaceCopyId,
          itemId: item.itemId,
          direction,
          expectedLocalRevision: comparison.localRevision,
          expectedRemoteRevision: comparison.remoteRevision,
          resolution,
        });
        setSelectedIds((prev) => new Set(prev).add(updated.itemId));
        setActionsByItem((prev) => ({ ...prev, [updated.itemId]: updated.recommendedAction }));
      },
    };
  }, [mergeItem, comparison, resolveSyncConflict, workspace.workspaceCopyId, selectedIds, actionsByItem]);

  // Render full-bleed 3-pane MergeEditor overlay when resolving a conflict!
  if (mergeItem && mergeConflictSource) {
    const syntheticRepo = buildSyntheticRepoSummary(workspace, mergeItem);
    return (
      <CloudModalPortal>
        <div
          className="helm-modal-backdrop fixed inset-0 z-[60] flex items-center justify-center bg-black/45 p-3 backdrop-blur-[2px]"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !mergeBusy) setMergeItem(null);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={msg("三方合并")}
            className="helm-modal-panel flex h-[min(860px,94vh)] w-[min(1180px,96vw)] flex-col overflow-hidden rounded-[18px] border border-line-strong bg-canvas shadow-2xl"
          >
            <MergeEditor
              cwd={workspace.localRootPath ?? workspace.remoteTaskPath}
              repo={syntheticRepo}
              path={itemFullPath(mergeItem)}
              open={(nextPath) => {
                const found = items.find((i) => itemFullPath(i) === nextPath);
                if (found) setMergeItem(found);
              }}
              close={() => setMergeItem(null)}
              ask={() => {}}
              // The merged text is a draft. Rescanning unchanged disks would discard it.
              refresh={async () => {}}
              busy={mergeBusy}
              setBusy={setMergeBusy}
              conflictSource={mergeConflictSource}
            />
          </div>
        </div>
      </CloudModalPortal>
    );
  }

  const effectiveAccountingTab = workspace.isGit ? accountingTab : "task";
  const accounting =
    effectiveAccountingTab === "task"
      ? comparison?.taskDiff
      : effectiveAccountingTab === "commit"
        ? comparison?.commitDiff
        : comparison?.pushDiff;

  return (
    <CloudModalPortal>
      <div
        className="helm-modal-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-3 backdrop-blur-[2px]"
        onMouseDown={applying ? undefined : onClose}
      >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={msg("对比两端")}
        onMouseDown={(e) => e.stopPropagation()}
        className="helm-modal-panel flex max-h-[min(860px,94vh)] w-[min(980px,96vw)] flex-col overflow-hidden rounded-[18px] border border-line-strong bg-canvas shadow-2xl"
      >
        {/* Top Bar */}
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <IconArrowLeftRight size={16} className="shrink-0 text-muted" />
              <h3 className="truncate text-[15px] font-semibold text-ink-strong">
                {workspace.projectName} / {workspace.taskTitle}
              </h3>
              <span className="cloud-badge bg-hover text-muted">{workspace.hostLabel}</span>
              {!workspace.isGit && (
                <span className="cloud-badge bg-blue-soft text-blue">{msg("普通文件夹 · 无 Git")}</span>
              )}
            </div>
            <p className="mt-0.5 text-ui-xs text-muted">
              {comparison?.hasCommonBaseline && comparison.baselineLabel
                ? msg("共同基线：{base} · 自动找差异，确认后才写入目标端", { base: comparison.baselineLabel })
                : msg("暂无共同基线，禁止自动删除或覆盖，请逐项确认")}
            </p>
          </div>

          <div className="flex items-center gap-2">
            <div className="seg-track p-[3px]">
              <SelectionThumb value={direction} />
              <button
                type="button"
                aria-pressed={direction === "toLocal"}
                disabled={applying}
                onClick={() => { setImportMode("applyFiles"); setDirection("toLocal"); }}
                className={`inline-flex h-7 items-center gap-1 rounded-[7px] px-2.5 text-ui-xs font-medium ${
                  direction === "toLocal" ? "seg-thumb text-ink-strong" : "text-muted"
                }`}
              >
                <IconCloudDownload size={13} />
                {msg("带回本机")}
              </button>
              <button
                type="button"
                aria-pressed={direction === "toRemote"}
                disabled={applying}
                onClick={() => { setImportMode("applyFiles"); setDirection("toRemote"); }}
                className={`inline-flex h-7 items-center gap-1 rounded-[7px] px-2.5 text-ui-xs font-medium ${
                  direction === "toRemote" ? "seg-thumb text-ink-strong" : "text-muted"
                }`}
              >
                <IconCloudUpload size={13} />
                {msg("发送到服务器")}
              </button>
            </div>
            <button
              type="button"
              title={msg("刷新差异")}
              aria-label={msg("刷新差异")}
              disabled={loading || applying}
              onClick={() => void loadAll(direction)}
              className="cloud-icon-btn"
            >
              <IconRefresh size={14} />
            </button>
            <button
              type="button"
              title={msg("关闭 (Esc)")}
              aria-label={msg("关闭")}
              disabled={applying}
              onClick={onClose}
              className="cloud-icon-btn"
            >
              <IconX size={15} />
            </button>
          </div>
        </header>

        {/* Scroll Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-ui">
          {/* Pinned-Input Banner when an active write task is running (§2.2) */}
          {(comparison?.activeWriteBlocked || workspace.inputPinned) && (
            <Alert variant="card" tone="warn" compact>
              {msg("当前任务副本有活动写入任务运行中，输入已固定。运行期间禁止后台注入文件；如需使用另一版输入，请等待停在可交接状态或另开副本。")}
            </Alert>
          )}

          {/* Separate Task / Commit / Push Accounting Tabs (§2.1); plain folders show task snapshot diff only */}
          {comparison && (
            <div className="cloud-panel-card flex flex-wrap items-center justify-between gap-3 p-3">
              {workspace.isGit ? (
                <div className="seg-track p-[3px]">
                  <SelectionThumb value={effectiveAccountingTab} />
                  {(
                    [
                      ["task", msg("本次任务改动")],
                      ["commit", msg("拟提交范围")],
                      ["push", msg("准备推送范围")],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      aria-pressed={effectiveAccountingTab === id}
                      onClick={() => setAccountingTab(id)}
                      className={`h-7 rounded-[7px] px-2.5 text-ui-xs font-medium ${
                        effectiveAccountingTab === id ? "seg-thumb text-ink-strong" : "text-muted"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              ) : (
                <span className="inline-flex h-7 items-center rounded-[7px] bg-surface-2 px-2.5 text-ui-xs font-medium text-ink-strong">
                  {msg("本次任务改动")}
                </span>
              )}
              {accounting && (
                <div className="flex flex-wrap items-center gap-3 text-ui-xs">
                  <span className="text-muted">{accounting.label}</span>
                  <span className="font-mono font-medium text-ink">
                    {msg("{count} 个文件", { count: accounting.changedFiles })}
                  </span>
                  <span className="change-add font-mono">+{accounting.additions}</span>
                  <span className="change-del font-mono">-{accounting.deletions}</span>
                </div>
              )}
            </div>
          )}

          {/* Git Import Mode Choice (toLocal on Git workspaces) */}
          {workspace.isGit && direction === "toLocal" && (
            <div className="cloud-panel-card flex flex-wrap items-center justify-between gap-3 p-3 text-ui-xs">
              <div className="flex flex-wrap items-center gap-3">
                <label className="flex cursor-pointer items-center gap-1.5 font-medium text-ink">
                  <input
                    type="radio"
                    name="sync-import-mode"
                    checked={importMode === "applyFiles"}
                    onChange={() => setImportMode("applyFiles")}
                  />
                  {msg("将所选改动带回当前目录")}
                </label>
                <label className="flex cursor-pointer items-center gap-1.5 font-medium text-ink">
                  <input
                    type="radio"
                    name="sync-import-mode"
                    checked={importMode === "newWorktree"}
                    onChange={() => setImportMode("newWorktree")}
                  />
                  <IconGitBranch size={13} className="text-ok" />
                  {msg("在新 Worktree 打开")}
                </label>
              </div>
              {importMode === "newWorktree" && (
                <input
                  value={worktreeName}
                  onChange={(e) => setWorktreeName(e.target.value)}
                  aria-label={msg("新 Worktree 名称")}
                  placeholder="cloud-refund-042"
                  className="drawer-field h-7 w-[200px] px-2 font-mono text-code-sm outline-none"
                />
              )}
            </div>
          )}

          {/* Git Bundle Transfer Plan (toRemote when unpushed local commits exist) */}
          {direction === "toRemote" && comparison && comparison.bundlePlans.length > 0 && (
            <div className="cloud-panel-card space-y-2 p-3 text-ui-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-ink-strong">{msg("Git 历史包传输")}</span>
                <label className="flex cursor-pointer items-center gap-1.5 text-ink">
                  <input
                    type="checkbox"
                    checked={allowBundle}
                    onChange={(e) => setAllowBundle(e.target.checked)}
                  />
                  <span>{allowBundle ? msg("随 Git bundle 传递未推送提交") : msg("改选只传文件")}</span>
                </label>
              </div>
              {comparison.bundlePlans.map((plan) => (
                <div key={plan.repoId} className="flex flex-wrap items-center justify-between gap-2 font-mono text-muted">
                  <span>
                    {plan.repoName} · {plan.commitRange} ({plan.unpushedCommitCount} commits)
                  </span>
                  <span>~{Math.max(1, Math.round(plan.estimatedBytes / 1024))} KB</span>
                </div>
              ))}
            </div>
          )}

          {/* Excluded & Special File Warnings (§2.2) */}
          {comparison && (comparison.excludedCount > 0 || comparison.excludedWarnings.length > 0) && (
            <div className="rounded-xl border border-line bg-surface px-3.5 py-2.5 text-ui-xs text-muted">
              <div>
                {msg("默认已排除 {count} 项（{cats}），排除项不代表删除。", {
                  count: comparison.excludedCount,
                  cats: comparison.excludedCategories.join(" / "),
                })}
              </div>
              {comparison.excludedWarnings.map((w, idx) => (
                <div key={idx} className="mt-1 flex items-center gap-1.5 text-warn">
                  <IconAlertTriangle size={12.5} className="shrink-0" />
                  <span>{w}</span>
                </div>
              ))}
            </div>
          )}

          {/* Diff Items List */}
          {loading ? (
            <div className="py-12 text-center text-ui-sm text-muted">{msg("正在比对两端文件快照…")}</div>
          ) : !comparison ? null : items.length === 0 ? (
            <div className="py-12 text-center text-ui-sm text-muted">
              {msg("两端相对共同快照完全一致，没有需要传输的文件。")}
            </div>
          ) : (
            <div className="divide-y divide-line rounded-2xl border border-line bg-surface">
              {items.map((item) => {
                const meta = diffKindMeta(item.kind);
                const checked = selectedIds.has(item.itemId);
                const action = actionsByItem[item.itemId] ?? item.recommendedAction;
                const expanded = Boolean(expandedItemIds[item.itemId]);
                const fullPath = itemFullPath(item);
                const needsDeleteConfirm = checked && syncDeletesTarget(item, direction, action);

                return (
                  <div key={item.itemId} className="space-y-2 px-4 py-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5">
                        <input
                          type="checkbox"
                          aria-label={fullPath}
                          checked={checked}
                          onChange={() =>
                            setSelectedIds((prev) => {
                              const next = new Set(prev);
                              if (next.has(item.itemId)) next.delete(item.itemId);
                              else next.add(item.itemId);
                              return next;
                            })
                          }
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="truncate font-mono text-code font-medium text-ink-strong" title={fullPath}>
                              {fullPath}
                            </span>
                            <span className={`cloud-badge ${meta.tone}`}>{meta.label}</span>
                            {item.isDelete && (
                              <span className="cloud-badge bg-danger-soft text-danger">{msg("删除")}</span>
                            )}
                          </div>
                          {item.warning && (
                            <p className="mt-0.5 text-ui-xs text-warn">{item.warning}</p>
                          )}
                        </div>
                      </label>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {!item.isBinary &&
                          (item.kind === "textConflict" ||
                            item.kind === "deleteModifyConflict" ||
                            item.kind === "autoMergeable") && (
                            <button
                              type="button"
                              onClick={() => setMergeItem(item)}
                              className="inline-flex h-8 items-center gap-1 rounded-lg border border-line bg-canvas px-2.5 text-ui-xs font-medium text-ink hover:bg-hover"
                            >
                              <IconFileDiff size={13} />
                              {msg("三方合并")}
                            </button>
                          )}

                        <SettingSelect
                          ariaLabel={msg("{path} 的处理方式", { path: fullPath })}
                          value={action}
                          menuWidth="w-[170px]"
                          options={item.availableActions.map((act) => ({
                            value: act,
                            label: actionLabel(act, direction),
                          }))}
                          onChange={(val) => {
                            const nextAct = val as SyncResolutionAction;
                            setActionsByItem((prev) => ({ ...prev, [item.itemId]: nextAct }));
                            setDeleteConfirmedIds((prev) => {
                              const next = new Set(prev);
                              next.delete(item.itemId);
                              return next;
                            });
                            setSelectedIds((prev) => {
                              const next = new Set(prev);
                              if (nextAct === "skip") next.delete(item.itemId);
                              else next.add(item.itemId);
                              return next;
                            });
                          }}
                        />

                        {(item.baseContent || item.localContent || item.remoteContent || item.mergedPreview) ? (
                          <button
                            type="button"
                            aria-label={msg("展开差异预览")}
                            onClick={() =>
                              setExpandedItemIds((prev) => ({ ...prev, [item.itemId]: !prev[item.itemId] }))
                            }
                            className="cloud-icon-btn"
                          >
                            <IconChevronDown size={13.5} className={expanded ? "rotate-180" : ""} />
                          </button>
                        ) : (
                          <span className="inline-block w-7 shrink-0" aria-hidden="true" />
                        )}
                      </div>
                    </div>

                    {/* Explicit delete confirmation checkbox (§2.2 / M4) */}
                    {needsDeleteConfirm && (
                      <div className="ml-6">
                        <Alert variant="accent" tone="danger" compact indicator="none">
                          <label className="flex cursor-pointer items-center gap-2 text-ink">
                            <input
                              type="checkbox"
                              className="accent-[var(--danger)]"
                              checked={deleteConfirmedIds.has(item.itemId)}
                              onChange={() =>
                                setDeleteConfirmedIds((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(item.itemId)) next.delete(item.itemId);
                                  else next.add(item.itemId);
                                  return next;
                                })
                              }
                            />
                            <span>{msg("我确认在目标端删除文件 {path}（写入前会保留恢复点）", { path: fullPath })}</span>
                          </label>
                        </Alert>
                      </div>
                    )}

                    {/* Inline 3-way snapshot preview (发送时 / 本机 / 服务器) */}
                    <Disclosure>
                      {expanded && (
                        <div className="cloud-diff-preview pt-1">
                          <div className="cloud-diff-col">
                            <div className="border-b border-line px-2.5 py-1 text-ui-xs font-medium text-muted">
                              {msg("共同快照（发送时）")}
                            </div>
                            <pre>{item.baseContent ?? msg("（无共同版本）")}</pre>
                          </div>
                          <div className="cloud-diff-col">
                            <div className="border-b border-line px-2.5 py-1 text-ui-xs font-medium text-muted">
                              {msg("本机")}
                            </div>
                            <pre>{item.localContent ?? msg("（本机不存在）")}</pre>
                          </div>
                          <div className="cloud-diff-col">
                            <div className="border-b border-line px-2.5 py-1 text-ui-xs font-medium text-muted">
                              {workspace.hostLabel}
                            </div>
                            <pre>{item.remoteContent ?? msg("（服务器不存在）")}</pre>
                          </div>
                        </div>
                      )}
                    </Disclosure>
                  </div>
                );
              })}
            </div>
          )}

          {/* Pre-Apply Preview Summary */}
          {!openWorktree && syncPreview && syncPreview.workspaceCopyId === workspace.workspaceCopyId && (
            <div className="cloud-panel-card space-y-2 p-3.5 text-ui-xs">
              <div className="font-semibold text-ink-strong">
                {msg("交接预览清单（{writes} 个写入 · {deletes} 个删除 · {copies} 个另存副本）", {
                  writes: syncPreview.writePaths.length,
                  deletes: syncPreview.deletePaths.length,
                  copies: syncPreview.saveCopyPaths.length,
                })}
              </div>
              {syncPreview.writePaths.length > 0 && (
                <div className="font-mono text-muted">
                  {msg("写入：")}
                  {syncPreview.writePaths.join(", ")}
                </div>
              )}
              {syncPreview.deletePaths.length > 0 && (
                <div className="font-mono text-danger">
                  {msg("删除：")}
                  {syncPreview.deletePaths.join(", ")}
                </div>
              )}
              {syncPreview.saveCopyPaths.length > 0 && (
                <p>{msg("另存副本")} · {syncPreview.saveCopyPaths.join(", ")}</p>
              )}
              {syncPreview.unresolvedConflicts.length > 0 && (
                <div className="text-warn">
                  {msg("未勾选的冲突文件将保留待处理：")}
                  {syncPreview.unresolvedConflicts.join(", ")}
                </div>
              )}
              {syncPreview.willCreateRestorePoint && (
                <div className="text-ok">{msg("写入前将在目标端自动保留恢复点，支持一键恢复。")}</div>
              )}
            </div>
          )}

          {/* Restore Points Section */}
          <div className="cloud-panel-card overflow-hidden">
            <button
              type="button"
              onClick={() => setShowRestorePoints((v) => !v)}
              className="flex w-full items-center justify-between gap-2 px-4 py-2.5 text-left text-ui-xs font-semibold text-ink-strong hover:bg-hover/60"
            >
              <span className="inline-flex items-center gap-1.5">
                <IconHistory size={13.5} className="text-muted" />
                {msg("恢复点")} ({restorePoints.length})
              </span>
              <IconChevronDown size={13} className={`text-muted ${showRestorePoints ? "rotate-180" : ""}`} />
            </button>
            <Disclosure>
              {showRestorePoints && (
                <div className="divide-y divide-line border-t border-line">
                  {restorePoints.length === 0 ? (
                    <div className="px-4 py-3 text-ui-xs text-muted">{msg("暂无恢复点")}</div>
                  ) : (
                    restorePoints.map((rp) => (
                      <div key={rp.restorePointId} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-ui-xs">
                        <div className="min-w-0">
                          <div className="font-medium text-ink-strong">{rp.label}</div>
                          <div className="mt-0.5 text-subtle">
                            {rp.side === "local" ? msg("本机端") : workspace.hostLabel} · {relativeTime(rp.createdAtMs, Date.now())} · {rp.paths.join(", ")}
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={applying}
                          onClick={async () => {
                            setApplying(true);
                            setError("");
                            try {
                              const res = await restoreSyncPoint(workspace.workspaceCopyId, rp.restorePointId);
                              useApp.getState().showToast(res.receipt.detail || msg("已恢复至写入前状态"), "info");
                              await loadAll(direction);
                            } catch (err) {
                              setError(err && typeof err === "object" && "message" in err ? String((err as { message: unknown }).message) : String(err));
                            } finally {
                              setApplying(false);
                            }
                          }}
                          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-line bg-canvas px-2.5 text-ui-xs text-ink hover:bg-hover"
                        >
                          <IconRotateCcw size={12} />
                          {msg("从恢复点恢复")}
                        </button>
                      </div>
                    ))
                  )}
                </div>
              )}
            </Disclosure>
          </div>

          {success && (
            <Alert variant="inline" tone="ok" compact role="status">
              {success}
            </Alert>
          )}

          {error && (
            <Alert variant="inline" tone="danger" compact role="alert">
              {error}
            </Alert>
          )}
        </div>

        {/* Footer */}
        <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-5 py-3">
          <div className="min-w-0 text-ui-xs text-muted">
            {pendingDeleteConfirmCount > 0 ? (
              <span className="font-medium text-danger">
                {msg("有 {count} 个删除项需先勾选确认删除", { count: pendingDeleteConfirmCount })}
              </span>
            ) : (
              <span>
                {workspace.isGit
                  ? msg("本次仅应用勾选的增量文件（不会自动提交、推送或修改原暂存区）")
                  : msg("本次仅按文件快照应用勾选的增量改动（写入前自动创建恢复点，不创建 .git）")}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {!openWorktree && (
              <button
                type="button"
                disabled={loading || applying || activeSelectionCount === 0}
                onClick={() => void handlePreview()}
                className="h-8 rounded-lg border border-line bg-canvas px-3 text-ui-xs font-medium text-ink hover:bg-hover disabled:opacity-45"
              >
                {msg("预览写入清单")}
              </button>
            )}
            <button
              type="button"
              disabled={
                loading ||
                applying ||
                !comparison || comparison.activeWriteBlocked || workspace.inputPinned ||
                (!openWorktree && (pendingDeleteConfirmCount > 0 ||
                  (activeSelectionCount === 0 && !(direction === "toRemote" && allowBundle && comparison.bundlePlans.length > 0))))
              }
              onClick={() => void handleApply()}
              className="h-8 rounded-lg bg-accent px-4 text-ui-xs font-medium text-accent-ink transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              {applying
                ? msg("正在应用…")
                : workspace.isGit && direction === "toLocal" && importMode === "newWorktree"
                  ? msg("在新 Worktree 打开")
                  : direction === "toLocal"
                    ? msg("确认带回本机")
                    : msg("确认发送到服务器")}
            </button>
          </div>
        </footer>
      </div>
    </div>
    </CloudModalPortal>
  );
}
