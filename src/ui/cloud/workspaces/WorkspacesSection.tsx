import { useEffect, useMemo, useState } from "react";
import { useApp } from "../../../app-store";
import { useCloudStore } from "../../../cloud/store";
import type {
  HostId,
  SyncDirection,
  WorkspaceCopy,
  WorkspaceEntryMode,
} from "../../../cloud/types";
import { msg, useUiLanguage } from "../../../locale";
import { Alert } from "../../Alert";
import { writeClipboardText } from "../../clipboard";
import {
  IconArrowLeftRight,
  IconCheck,
  IconChevronDown,
  IconCloud,
  IconCloudDownload,
  IconCloudUpload,
  IconCopy,
  IconDiagram,
  IconFolder,
  IconGitBranch,
  IconHistory,
  IconPlus,
  IconSliders,
  IconTrash,
  IconX,
} from "../../Icons";
import { isImeComposing } from "../../ime";
import { CloudList } from "../CloudList";
import { CloudModalPortal } from "../CloudModal";
import { SyncDrawer } from "../sync/SyncDrawer";
import { WorkspaceCreateDialog } from "./WorkspaceEntryDialogs";

function CopyablePath({ value }: { value?: string | null }) {
  const [copied, setCopied] = useState(false);
  if (!value) {
    return <span className="text-ui-xs text-subtle">{msg("未关联本机")}</span>;
  }
  return (
    <span className="cloud-path-chip">
      <span className="truncate" title={value}>
        {value}
      </span>
      <button
        type="button"
        title={copied ? msg("已复制") : msg("复制路径")}
        aria-label={copied ? msg("已复制") : msg("复制路径")}
        onClick={async () => {
          const ok = await writeClipboardText(value);
          if (ok) {
            setCopied(true);
            setTimeout(() => setCopied(false), 1400);
          }
        }}
        className="cloud-icon-btn !h-6 !w-6 shrink-0"
      >
        {copied ? <IconCheck size={12} className="text-ok" /> : <IconCopy size={12} />}
      </button>
    </span>
  );
}

function RepoMappingModal({
  workspace,
  onClose,
}: {
  workspace: WorkspaceCopy;
  onClose: () => void;
}) {
  const { updateWorkspaceMappings } = useCloudStore.getState();
  const [rows, setRows] = useState(() =>
    workspace.repos.map((r) => ({
      repoId: r.repoId,
      name: r.name,
      localAbsPath: r.localAbsPath ?? "",
      remoteAbsPath: r.remoteAbsPath,
      pushTargetRemote: r.pushTargetRemote ?? "",
    })),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isImeComposing(e) || e.defaultPrevented) return;
      if (e.key === "Escape" && !busy) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const canSave = !busy && rows.every((r) => r.remoteAbsPath.trim().length > 0);

  const save = async () => {
    if (!canSave) return;
    setBusy(true);
    setError("");
    try {
      await updateWorkspaceMappings({
        workspaceCopyId: workspace.workspaceCopyId,
        mappings: rows.map((r) => ({
          repoId: r.repoId,
          localAbsPath: r.localAbsPath.trim() || null,
          remoteAbsPath: r.remoteAbsPath.trim(),
          pushTargetRemote: r.pushTargetRemote.trim() || null,
        })),
      });
      onClose();
    } catch (err) {
      setError(err && typeof err === "object" && "message" in err ? String((err as { message: unknown }).message) : String(err));
      setBusy(false);
    }
  };

  return (
    <CloudModalPortal>
      <div
        className="helm-modal-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4 backdrop-blur-[2px]"
        onMouseDown={busy ? undefined : onClose}
      >
        <form
          role="dialog"
          aria-modal="true"
          aria-label={msg("编辑仓库路径映射")}
          onMouseDown={(e) => e.stopPropagation()}
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
          className="helm-modal-panel flex max-h-[min(720px,90vh)] w-[min(540px,94vw)] flex-col overflow-hidden rounded-[18px] border border-line-strong bg-canvas shadow-2xl"
        >
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-5 py-3.5">
            <h3 className="text-[15px] font-semibold text-ink-strong">{msg("编辑仓库路径映射")}</h3>
            <button type="button" disabled={busy} onClick={onClose} aria-label={msg("关闭")} className="cloud-icon-btn">
              <IconX size={15} />
            </button>
          </div>
          <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto px-5 py-4 text-ui-xs">
            <p className="text-ui-sm leading-relaxed text-muted">
              {msg("仓库默认沿用相对路径，可逐仓调整映射。禁止两个仓库映射到同一服务器真实目录。")}
            </p>
            {rows.map((row, idx) => (
              <div key={row.repoId} className="cloud-panel-card space-y-3 p-3.5">
                <div className="font-mono text-ui-sm font-semibold text-ink-strong">{row.name}</div>
                <div className="flex flex-col gap-3">
                  <label className="flex min-w-0 flex-col gap-1.5">
                    <span className="font-medium text-muted">{msg("本机路径（可选）")}</span>
                    <input
                      value={row.localAbsPath}
                      onChange={(e) =>
                        setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, localAbsPath: e.target.value } : r)))
                      }
                      className="drawer-field h-9 w-full px-3 font-mono text-[12.5px] outline-none"
                    />
                  </label>
                  <label className="flex min-w-0 flex-col gap-1.5">
                    <span className="font-medium text-muted">{msg("服务器目录")}</span>
                    <input
                      value={row.remoteAbsPath}
                      onChange={(e) =>
                        setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, remoteAbsPath: e.target.value } : r)))
                      }
                      className="drawer-field h-9 w-full px-3 font-mono text-[12.5px] outline-none"
                    />
                  </label>
                </div>
              </div>
            ))}
            {error && (
              <Alert variant="inline" tone="danger" compact role="alert">
                {error}
              </Alert>
            )}
          </div>
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-line px-5 py-3">
            <button
              type="button"
              disabled={busy}
              onClick={onClose}
              className="h-8 rounded-lg px-3 text-ui-sm text-muted hover:bg-hover hover:text-ink"
            >
              {msg("取消")}
            </button>
            <button
              type="submit"
              disabled={!canSave}
              className="h-8 rounded-lg bg-accent px-4 text-ui-sm font-medium text-accent-ink hover:opacity-90 disabled:opacity-45"
            >
              {busy ? msg("保存中…") : msg("保存映射")}
            </button>
          </div>
        </form>
      </div>
    </CloudModalPortal>
  );
}

export function WorkspacesSection({
  active,
  pendingEntryRequest,
  onClearPendingEntry,
  pendingSyncDirection,
  onClearPendingSync,
  onOpenWorkflowForWorkspace,
  onOpenRuns,
}: {
  active: boolean;
  pendingEntryRequest?: { mode: WorkspaceEntryMode; localCwd?: string; hostId?: HostId } | null;
  onClearPendingEntry?: () => void;
  pendingSyncDirection?: SyncDirection | null;
  onClearPendingSync?: () => void;
  onOpenWorkflowForWorkspace: (workspace: WorkspaceCopy) => void;
  onOpenRuns: () => void;
}) {
  useUiLanguage();
  const workspaces = useCloudStore((s) => s.workspaces);
  const selectedWorkspaceId = useCloudStore((s) => s.selectedWorkspaceId);
  const hosts = useCloudStore((s) => s.hosts);
  const { selectWorkspace, deleteWorkspace } = useCloudStore.getState();

  const [createDialog, setCreateDialog] = useState<{
    mode: WorkspaceEntryMode;
    localCwd?: string;
    hostId?: HostId;
  } | null>(null);
  const [syncModal, setSyncModal] = useState<{ workspace: WorkspaceCopy; direction: SyncDirection } | null>(null);
  const [mappingModal, setMappingModal] = useState<WorkspaceCopy | null>(null);

  const selected = useMemo(
    () => workspaces.find((w) => w.workspaceCopyId === selectedWorkspaceId) ?? workspaces[0] ?? null,
    [workspaces, selectedWorkspaceId],
  );

  useEffect(() => {
    if (!active) {
      setCreateDialog(null);
      setSyncModal(null);
      setMappingModal(null);
    }
  }, [active]);

  useEffect(() => {
    if (!active || !pendingEntryRequest) return;
    setCreateDialog(pendingEntryRequest);
    onClearPendingEntry?.();
  }, [active, pendingEntryRequest, onClearPendingEntry]);

  useEffect(() => {
    if (!active || !pendingSyncDirection || !selected) return;
    setSyncModal({ workspace: selected, direction: pendingSyncDirection });
    onClearPendingSync?.();
  }, [active, pendingSyncDirection, selected, onClearPendingSync]);

  const hasLocalMapping = Boolean(
    selected &&
      selected.repos.length &&
      selected.repos.every((r) => Boolean(r.localAbsPath || selected.localRootPath)),
  );
  const selectedHost = selected ? hosts.find((h) => h.hostId === selected.hostId) ?? null : null;

  const connected = selectedHost?.connectionState === "connected";

  return (
    <div className="cloud-split">
      {/* Left Workspace List */}
      <CloudList
        title={msg("工作副本")}
        count={workspaces.length}
        selectedId={selected?.workspaceCopyId}
        action={
          <button
            type="button"
            onClick={() => setCreateDialog({ mode: "continueInCloud" })}
            aria-label={msg("新建云端工作副本")}
            title={msg("新建云端工作副本")}
            className="cloud-icon-btn"
          >
            <IconPlus size={16} />
          </button>
        }
      >
        {workspaces.length === 0 ? (
          <div className="px-3 py-8 text-center text-ui-sm text-muted">
            {msg("还没有云端工作副本")}
          </div>
        ) : (
          workspaces.map((ws) => {
            const isSelected = selected?.workspaceCopyId === ws.workspaceCopyId;
            const conflicts = ws.repos.reduce((sum, r) => sum + r.conflictCount, 0);
            return (
              <button
                key={ws.workspaceCopyId}
                type="button"
                data-active={isSelected || undefined}
                aria-current={isSelected ? "true" : undefined}
                onClick={() => selectWorkspace(ws.workspaceCopyId)}
                className="sidebar-row flex w-full flex-col gap-1.5 px-3 py-2.5 text-left transition-colors"
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span className="truncate text-ui font-medium text-ink-strong">
                    {ws.projectName} · {ws.taskTitle}
                  </span>
                  {conflicts > 0 && (
                    <span className="cloud-badge bg-warn-soft text-warn">
                      {msg("冲突 {count}", { count: conflicts })}
                    </span>
                  )}
                </div>
                <div className="flex w-full items-center justify-between gap-2 text-ui-xs text-muted">
                  <span className="truncate">{ws.hostLabel}</span>
                  <span className="shrink-0">{ws.isGit ? "Git" : msg("无 Git")}</span>
                </div>
              </button>
            );
          })
        )}
      </CloudList>

      {/* Right Workspace Detail matching V4 §1 */}
      <section className="cloud-detail-pane">
        {!selected ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 text-center text-muted">
            <IconCloud size={28} />
            <button
              type="button"
              onClick={() => setCreateDialog({ mode: "continueInCloud" })}
              className="inline-flex items-center gap-2 rounded-lg bg-accent px-4 py-2 text-ui-sm font-medium text-accent-ink"
            >
              <IconPlus size={14} />
              {msg("新建云端工作副本")}
            </button>
          </div>
        ) : (
          <div key={selected.workspaceCopyId} className="cloud-content">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-1 basis-48">
                <h2 className="cloud-title">{selected.projectName} / {selected.taskTitle}</h2>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-ui-sm text-muted">
                  <span className="inline-flex items-center gap-1.5">
                    <span className={`size-1.5 rounded-full ${connected ? "bg-ok" : "bg-subtle"}`} />
                    {selected.hostLabel} · {connected ? msg("已连接") : msg("未连接")}
                  </span>
                  <span>{msg("起点")}：{selected.originLabel}</span>
                  {!selected.isGit && <span>{msg("普通文件夹 · 无 Git")}</span>}
                </div>
              </div>

              <button
                type="button"
                disabled={!hasLocalMapping}
                onClick={() => setSyncModal({ workspace: selected, direction: "toLocal" })}
                className="inline-flex h-9 items-center gap-2 rounded-[10px] bg-accent px-4 text-ui-sm font-medium text-accent-ink transition-opacity hover:opacity-90 disabled:opacity-45"
              >
                <IconArrowLeftRight size={14} />
                {msg("对比两端")}
              </button>
            </div>

            {selected.inputPinned && (
              <Alert variant="inline" tone="warn" compact>
                {msg("活动任务运行中，任务输入已固定；期间本机保存不会自动注入该任务。")}
              </Alert>
            )}

            <section>
              <div className="cloud-section-heading">
                <h3>{msg("文件同步")}</h3>
                <div className="flex flex-wrap gap-1">
                  <button
                    type="button"
                    disabled={!hasLocalMapping}
                    onClick={() => setSyncModal({ workspace: selected, direction: "toRemote" })}
                    className="cloud-action"
                  >
                    <IconCloudUpload size={14} />
                    {msg("发送到服务器")}
                  </button>
                  <button
                    type="button"
                    disabled={!hasLocalMapping}
                    onClick={() => setSyncModal({ workspace: selected, direction: "toLocal" })}
                    className="cloud-action"
                  >
                    <IconCloudDownload size={14} />
                    {msg("带回本机")}
                  </button>
                </div>
              </div>
              <div className="cloud-panel-card cloud-kv-grid px-4 py-3">
                <span>{msg("本机项目")}</span>
                <CopyablePath value={selected.localRootPath} />
                <span>{msg("服务器项目")}</span>
                <CopyablePath value={selected.remoteProjectRoot} />
                <span>{msg("本次任务目录")}</span>
                <CopyablePath value={selected.remoteTaskPath} />
              </div>
            </section>

            <section>
              <div className="cloud-section-heading">
                <h3>{msg("仓库与目录映射")} <span className="ml-1 font-normal text-muted">{selected.repos.length}</span></h3>
                <button
                  type="button"
                  title={msg("编辑仓库路径映射")}
                  aria-label={msg("编辑仓库路径映射")}
                  onClick={() => setMappingModal(selected)}
                  className="cloud-icon-btn"
                >
                  <IconSliders size={14} />
                </button>
              </div>
              <div className="cloud-panel-card divide-y divide-line">
                <div className="cloud-repo-grid cloud-repo-heading text-ui-xs text-muted" aria-hidden="true">
                  <span>{msg("仓库")}</span>
                  <span>{msg("本机变更")}</span>
                  <span>{msg("服务器变更")}</span>
                  <span>{msg("状态")}</span>
                </div>
                {selected.repos.map((repo) => (
                  <details key={repo.repoId} className="cloud-disclosure">
                    <summary className="cloud-repo-grid text-ui-sm">
                      <span className="flex min-w-0 items-center gap-2 font-medium text-ink-strong">
                        {repo.isGit ? <IconGitBranch size={14} className="shrink-0 text-muted" /> : <IconFolder size={14} className="shrink-0 text-muted" />}
                        <span className="truncate" title={repo.name}>{repo.name}</span>
                      </span>
                      <span>
                        <span className="cloud-repo-label">{msg("本机变更")} </span>
                        {repo.localChangedCount}
                      </span>
                      <span>
                        <span className="cloud-repo-label">{msg("服务器变更")} </span>
                        {repo.remoteChangedCount}
                      </span>
                      <span>
                        {repo.conflictCount > 0 ? (
                          <span className="cloud-badge bg-warn-soft text-warn">{msg("冲突 {count}", { count: repo.conflictCount })}</span>
                        ) : repo.localChangedCount || repo.remoteChangedCount ? (
                          msg("有变更")
                        ) : (
                          <span className="inline-flex items-center gap-1 text-ok"><IconCheck size={13} />{msg("一致")}</span>
                        )}
                      </span>
                      <IconChevronDown className="cloud-chevron" size={14} />
                    </summary>
                    <div className="cloud-kv-grid px-4 pt-1 pb-4">
                      {repo.isGit ? (
                        <>
                          <span>{msg("本机")}</span>
                          <code>{repo.localBranch ?? "—"}</code>
                          <span>{msg("任务分支")}</span>
                          <code>{repo.remoteTaskBranch ?? "—"}</code>
                        </>
                      ) : (
                        <>
                          <span>{msg("普通文件夹")}</span>
                          <code>{repo.baselineSnapshotId ?? "—"}</code>
                        </>
                      )}
                      <span>{msg("开发服务器")}</span>
                      <CopyablePath value={repo.taskAbsPath ?? repo.remoteAbsPath} />
                      <span>{msg("代码托管仓库")}</span>
                      <code>
                        {repo.isGit
                          ? repo.gitRemoteUrl
                            ? `${repo.pushTargetRemote ?? repo.gitRemoteName ?? "origin"} (${repo.gitRemoteUrl})`
                            : msg("未配置远端")
                          : msg("无 Git（仅快照同步）")}
                      </code>
                    </div>
                  </details>
                ))}
              </div>
              <p className="mt-2 text-ui-xs text-muted">{msg("文件同步不会触发 Git 推送。")}</p>
            </section>

            <div className="flex flex-wrap items-center gap-2">
              <button type="button" onClick={() => onOpenWorkflowForWorkspace(selected)} className="cloud-action">
                <IconDiagram size={14} />
                {msg("编排工作流")}
              </button>
              <button type="button" onClick={onOpenRuns} className="cloud-action">
                <IconHistory size={14} />
                {msg("查看运行记录")}
              </button>
              <button
                type="button"
                title={msg("移除副本")}
                aria-label={msg("移除副本")}
                onClick={async () => {
                  try {
                    await deleteWorkspace(selected.workspaceCopyId, false);
                  } catch (err) {
                    const text =
                      err && typeof err === "object" && "message" in err
                        ? String((err as { message: unknown }).message)
                        : String(err);
                    useApp.getState().showToast(text, "warn");
                  }
                }}
                className="cloud-icon-btn ml-auto hover:!text-danger"
              >
                <IconTrash size={14} />
              </button>
            </div>
          </div>
        )}
      </section>

      {createDialog && (
        <WorkspaceCreateDialog
          initialMode={createDialog.mode}
          initialLocalCwd={createDialog.localCwd}
          initialHostId={createDialog.hostId}
          onCreated={(workspace) => {
            if (workspace.entryMode === "createFromFolder" || workspace.entryMode === "continueInCloud") {
              setSyncModal({ workspace, direction: "toRemote" });
            }
          }}
          onClose={() => setCreateDialog(null)}
        />
      )}

      {syncModal && (
        <SyncDrawer
          workspace={syncModal.workspace}
          initialDirection={syncModal.direction}
          onClose={() => setSyncModal(null)}
        />
      )}

      {mappingModal && (
        <RepoMappingModal workspace={mappingModal} onClose={() => setMappingModal(null)} />
      )}
    </div>
  );
}
