import { useEffect, useMemo, useRef, useState } from "react";
import { bridge } from "../../../bridge";
import { useApp } from "../../../app-store";
import { useCloudStore } from "../../../cloud/store";
import type { DiscoveredRemoteRepo, HostId, WorkspaceCopy, WorkspaceEntryMode } from "../../../cloud/types";
import { msg, useUiLanguage } from "../../../locale";
import {
  IconCloud,
  IconCloudUpload,
  IconFolder,
  IconFolderPlus,
  IconGitBranch,
  IconRefresh,
  IconX,
} from "../../Icons";
import { isImeComposing } from "../../ime";
import { SelectionThumb } from "../../SelectionMotion";
import { Alert } from "../../Alert";
import { CloudModalPortal } from "../CloudModal";
import { SettingSelect } from "../../SettingSelect";
import { collectKnownProjects, projectFolderName, WorkspacePicker } from "../../WorkspacePicker";

export interface WorkspaceCreateDialogProps {
  initialMode: WorkspaceEntryMode;
  initialLocalCwd?: string | null;
  initialHostId?: HostId | null;
  onClose: () => void;
  onCreated?: (workspace: WorkspaceCopy) => void;
}

const ENTRY_MODES: Array<{
  id: WorkspaceEntryMode;
  label: () => string;
  desc: () => string;
}> = [
  {
    id: "continueInCloud",
    label: () => msg("在云端继续"),
    desc: () => msg("从此刻本机已保存文件（含所选草稿）在服务器创建独立任务副本，原目录和暂存区不变"),
  },
  {
    id: "startFromGit",
    label: () => msg("从 Git 开始"),
    desc: () => msg("服务器直接从指定分支或提交创建独立 Worktree，适合夜间定时任务"),
  },
  {
    id: "openRemoteDir",
    label: () => msg("打开服务器目录"),
    desc: () => msg("直接管理远端已有目录与缓存，无需在本机先建副本"),
  },
  {
    id: "createFromFolder",
    label: () => msg("从文件夹创建"),
    desc: () => msg("无 Git 目录按文件快照创建独立副本，支持对比、三方合并与恢复点，不生成 .git"),
  },
];

export function WorkspaceCreateDialog({
  initialMode,
  initialLocalCwd,
  initialHostId,
  onClose,
  onCreated,
}: WorkspaceCreateDialogProps) {
  useUiLanguage();
  const hosts = useCloudStore((s) => s.hosts);
  const { createWorkspace, discoverRemoteRepos } = useCloudStore.getState();

  const recentProjects = useApp((s) => s.recentProjects);
  const managedProjects = useApp((s) => s.workspace.managedProjects);
  const sessions = useApp((s) => s.sessions);

  const [entryMode, setEntryMode] = useState<WorkspaceEntryMode>(initialMode);
  const [hostId, setHostId] = useState<HostId>(() => initialHostId ?? hosts[0]?.hostId ?? "");
  const [localRootPath, setLocalRootPath] = useState<string>(initialLocalCwd ?? "");
  const [remoteProjectRoot, setRemoteProjectRoot] = useState<string>("");
  const [remoteTaskPath, setRemoteTaskPath] = useState<string>("");
  const [projectName, setProjectName] = useState<string>(() =>
    initialLocalCwd ? projectFolderName(initialLocalCwd) : "",
  );
  const [taskTitle, setTaskTitle] = useState<string>("");
  const [gitBaseRef, setGitBaseRef] = useState<string>("origin/main");
  const [fileOnlyFallback, setFileOnlyFallback] = useState<boolean>(false);
  const [discovered, setDiscovered] = useState<DiscoveredRemoteRepo[]>([]);
  const [selectedRepos, setSelectedRepos] = useState<Set<string>>(new Set());
  const [discovering, setDiscovering] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const knownProjects = useMemo(
    () =>
      collectKnownProjects(
        recentProjects,
        managedProjects,
        sessions.map((s) => s.cwd),
        localRootPath || null,
      ),
    [recentProjects, managedProjects, sessions, localRootPath],
  );

  const selectedHost = hosts.find((h) => h.hostId === hostId) ?? null;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isImeComposing(e) || e.defaultPrevented) return;
      if (e.key === "Escape" && !busy) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const needsLocalPath = entryMode === "continueInCloud" || entryMode === "createFromFolder";
  const needsRemotePath = entryMode === "startFromGit" || entryMode === "openRemoteDir";

  useEffect(() => {
    if (needsLocalPath) {
      setProjectName(localRootPath.trim() ? projectFolderName(localRootPath.trim()) : "");
    } else {
      setProjectName(remoteProjectRoot.trim() ? projectFolderName(remoteProjectRoot.trim()) : "");
    }
  }, [needsLocalPath, localRootPath, remoteProjectRoot]);

  const discoveryId = useRef(0);
  useEffect(() => {
    if (!hostId && hosts.length) setHostId(hosts[0].hostId);
  }, [hosts, hostId]);
  useEffect(() => {
    discoveryId.current++;
    setDiscovered([]);
    setSelectedRepos(new Set());
    setDiscovering(false);
  }, [entryMode, hostId, remoteProjectRoot]);

  const runDiscover = async () => {
    if (!hostId || !remoteProjectRoot.trim()) return;
    const id = ++discoveryId.current;
    setDiscovering(true);
    setError("");
    try {
      const repos = await discoverRemoteRepos(hostId, remoteProjectRoot.trim(), 2);
      if (id !== discoveryId.current) return;
      setDiscovered(repos);
      setSelectedRepos(new Set(repos.map((r) => r.relPath)));
      if (!projectName.trim()) {
        setProjectName(projectFolderName(remoteProjectRoot.trim()));
      }
    } catch (err) {
      if (id !== discoveryId.current) return;
      setError(err && typeof err === "object" && "message" in err ? String((err as { message: unknown }).message) : String(err));
    } finally {
      if (id === discoveryId.current) setDiscovering(false);
    }
  };

  const canSubmit =
    !busy &&
    !discovering &&
    Boolean(selectedHost) &&
    (discovered.length === 0 || selectedRepos.size > 0) &&
    (!needsLocalPath || Boolean(localRootPath.trim())) &&
    (!needsRemotePath || Boolean(remoteProjectRoot.trim())) &&
    Boolean((projectName.trim() || localRootPath.trim() || remoteProjectRoot.trim()));

  const submitLabel =
    needsLocalPath
      ? msg("创建副本并预览文件")
      : entryMode === "openRemoteDir"
        ? msg("打开远端工作区")
        : msg("创建任务副本");

  const handleSubmit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError("");
    const resolvedName =
      projectName.trim() ||
      (needsLocalPath ? projectFolderName(localRootPath) : projectFolderName(remoteProjectRoot));
    try {
      const res = await createWorkspace({
        hostId,
        entryMode,
        projectName: resolvedName,
        taskTitle: taskTitle.trim() || msg("云端任务"),
        localRootPath: needsLocalPath ? localRootPath.trim() : null,
        remoteProjectRoot: remoteProjectRoot.trim() || null,
        remoteTaskPath: entryMode === "openRemoteDir" ? null : remoteTaskPath.trim() || null,
        gitBaseRef: entryMode === "startFromGit" ? gitBaseRef.trim() || "origin/main" : null,
        selectedRepoRelPaths: needsRemotePath && discovered.length > 0 ? [...selectedRepos] : undefined,
        fileOnlyFallback: entryMode === "continueInCloud" ? fileOnlyFallback : false,
      });
      if (!needsLocalPath) useApp.getState().showToast(res.receipt.detail || msg("已创建云端任务副本"), "info");
      onCreated?.(res.workspace);
      onClose();
    } catch (err) {
      setError(err && typeof err === "object" && "message" in err ? String((err as { message: unknown }).message) : String(err));
      setBusy(false);
    }
  };

  const activeMeta = ENTRY_MODES.find((m) => m.id === entryMode)!;

  return (
    <CloudModalPortal>
      <div
        className="helm-modal-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4 backdrop-blur-[2px]"
        onMouseDown={busy ? undefined : onClose}
      >
        <form
          role="dialog"
          aria-modal="true"
          aria-label={msg("新建云端工作副本")}
          onMouseDown={(e) => e.stopPropagation()}
          onSubmit={(e) => {
            e.preventDefault();
            void handleSubmit();
          }}
          className="helm-modal-panel flex max-h-[min(800px,92vh)] w-[min(540px,94vw)] flex-col overflow-hidden rounded-[18px] border border-line-strong bg-canvas shadow-2xl"
        >
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-5 py-3.5">
            <div className="flex items-center gap-2">
              <IconCloudUpload size={16} className="text-muted" />
              <h3 className="text-[15px] font-semibold text-ink-strong">{msg("决定工作从哪里开始")}</h3>
            </div>
            <button type="button" disabled={busy} onClick={onClose} aria-label={msg("关闭")} className="cloud-icon-btn">
              <IconX size={15} />
            </button>
          </div>

          <div data-popover-bounds className="relative min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-ui">
            {/* 4-entry mode selector */}
            <div className="space-y-2">
              <div className="seg-track flex flex-wrap p-[3px]">
                <SelectionThumb value={entryMode} />
                {ENTRY_MODES.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    aria-pressed={entryMode === m.id}
                    onClick={() => setEntryMode(m.id)}
                    className={`h-7 flex-1 rounded-[7px] px-2.5 text-ui-xs font-medium whitespace-nowrap ${
                      entryMode === m.id ? "seg-thumb text-ink-strong" : "text-muted"
                    }`}
                  >
                    {m.label()}
                  </button>
                ))}
              </div>
              <p className="text-ui-xs leading-relaxed text-muted">{activeMeta.desc()}</p>
            </div>

            <div className="flex flex-col gap-3.5">
              {/* Target Host */}
              <div className="flex min-w-0 flex-col gap-1.5">
                <span className="text-ui-xs font-medium text-muted">{msg("目标开发主机")}</span>
                <SettingSelect
                  fullWidth
                  size="md"
                  align="start"
                  ariaLabel={msg("目标开发主机")}
                  placeholder={msg("请先添加一台主机")}
                  value={hostId}
                  options={hosts.map((h) => ({
                    value: h.hostId,
                    label: `${h.label} (${h.ssh.sshTarget})`,
                    icon: <IconCloud size={13} className="shrink-0 text-muted" />,
                  }))}
                  onChange={setHostId}
                />
              </div>

              {/* Task Name */}
              <label className="flex min-w-0 flex-col gap-1.5">
                <span className="text-ui-xs font-medium text-muted">{msg("任务简称")}</span>
                <input
                  value={taskTitle}
                  onChange={(e) => setTaskTitle(e.target.value)}
                  placeholder={entryMode === "createFromFolder" ? msg("例如：整理产品文档") : msg("例如：修复重复退款")}
                  className="drawer-field h-9 w-full px-3 text-ui outline-none placeholder:text-subtle"
                />
              </label>

              {/* Local Source Picker (continueInCloud / createFromFolder) */}
              {needsLocalPath && (
                <div className="flex min-w-0 flex-col gap-1.5">
                  <span className="text-ui-xs font-medium text-muted">
                    {entryMode === "createFromFolder" ? msg("本机普通文件夹（无须 Git）") : msg("本机项目目录")}
                  </span>
                  <WorkspacePicker
                    className="w-full"
                    selectedCwd={localRootPath || null}
                    projects={knownProjects}
                    align="left"
                    placement="bottom"
                    triggerClassName="drawer-field flex h-9 w-full items-center gap-2 px-3 text-left text-ui font-medium outline-none"
                    onSelect={(cwd) => {
                      setLocalRootPath(cwd);
                      setProjectName(projectFolderName(cwd));
                    }}
                    onPickOther={async () => {
                      const picked = await bridge.pickDirectory();
                      if (picked) {
                        setLocalRootPath(picked);
                        setProjectName(projectFolderName(picked));
                      }
                    }}
                  />
                </div>
              )}

              {/* Server Project Root */}
              <label className="flex min-w-0 flex-col gap-1.5">
                <span className="text-ui-xs font-medium text-muted">{msg("服务器项目根目录")}</span>
                <div className="flex items-center gap-2">
                  <input
                    value={remoteProjectRoot}
                    onChange={(e) => setRemoteProjectRoot(e.target.value)}
                    placeholder="/srv/projects/shop"
                    className="drawer-field h-9 min-w-0 flex-1 px-3 font-mono text-[12.5px] outline-none placeholder:text-subtle"
                  />
                  {needsRemotePath && (
                    <button
                      type="button"
                      disabled={discovering || !hostId || !remoteProjectRoot.trim()}
                      onClick={() => void runDiscover()}
                      title={msg("扫描远端仓库（向下 2 层）")}
                      className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-[10px] border border-line bg-surface px-3 text-ui-xs font-medium text-ink transition-colors hover:bg-hover disabled:opacity-50"
                    >
                      <IconRefresh size={12.5} />
                      {msg("扫描")}
                    </button>
                  )}
                </div>
              </label>

              {/* Task Directory (optional) */}
              {entryMode !== "openRemoteDir" && (
                <label className="flex min-w-0 flex-col gap-1.5">
                  <span className="text-ui-xs font-medium text-muted">{msg("本次任务目录（可选）")}</span>
                  <input
                    value={remoteTaskPath}
                    onChange={(e) => setRemoteTaskPath(e.target.value)}
                    placeholder={msg("留空由主机自动分配")}
                    className="drawer-field h-9 w-full px-3 font-mono text-[12.5px] outline-none placeholder:font-sans placeholder:text-subtle"
                  />
                </label>
              )}

              {/* Git Base Ref */}
              {entryMode === "startFromGit" && (
                <label className="flex min-w-0 flex-col gap-1.5">
                  <span className="text-ui-xs font-medium text-muted">{msg("Git 起始分支或精确提交")}</span>
                  <input
                    value={gitBaseRef}
                    onChange={(e) => setGitBaseRef(e.target.value)}
                    placeholder="origin/main"
                    className="drawer-field h-9 w-full px-3 font-mono text-[12.5px] outline-none placeholder:text-subtle"
                  />
                </label>
              )}
            </div>

            {entryMode === "continueInCloud" && (
              <div className="space-y-2 rounded-xl border border-line bg-surface p-3 text-ui-xs">
                <div className="font-medium text-ink-strong">{msg("交接预览与保护规则")}</div>
                <p className="text-muted">
                  {msg("创建后选择要发送的文件。Git bundle 需在预览中另行确认，未确认不会传输本机历史。")}
                </p>
                <label className="flex cursor-pointer items-center gap-2 text-ink">
                  <input
                    type="checkbox"
                    checked={fileOnlyFallback}
                    onChange={(e) => setFileOnlyFallback(e.target.checked)}
                  />
                  <span>{msg("只传文件快照，不使用 Git 历史")}</span>
                </label>
              </div>
            )}

            {entryMode === "createFromFolder" && (
              <Alert variant="inline" tone="info" compact icon={<IconFolderPlus size={14} />}>
                {msg("无 Git 模式不会在本机或服务器初始化 .git，不会虚构分支或提交历史；所有差异审阅、三方合并与恢复点由 Helm 快照管理。")}
              </Alert>
            )}

            {entryMode === "openRemoteDir" && (
              <Alert variant="inline" tone="neutral" compact icon={<IconFolder size={14} />}>
                {msg("纯远端工作区将显示「未关联本机」，无需先下载到本地即可运行智能体或定时检查。")}
              </Alert>
            )}

            {discovered.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-ui-xs font-medium text-muted">
                  {msg("已发现仓库与目录（{count}）", { count: discovered.length })}
                </div>
                <div className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-surface">
                  {discovered.map((repo) => (
                    <label
                      key={repo.relPath}
                      className="flex cursor-pointer items-center justify-between gap-2 px-3 py-2 text-ui-xs"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <input
                          type="checkbox"
                          checked={selectedRepos.has(repo.relPath)}
                          onChange={() =>
                            setSelectedRepos((prev) => {
                              const next = new Set(prev);
                              if (next.has(repo.relPath)) next.delete(repo.relPath);
                              else next.add(repo.relPath);
                              return next;
                            })
                          }
                        />
                        {repo.isGit ? <IconGitBranch size={13} className="text-muted" /> : <IconFolder size={13} className="text-muted" />}
                        <span className="truncate font-mono font-medium text-ink">{repo.name}</span>
                        <span className="truncate font-mono text-subtle">{repo.remoteAbsPath}</span>
                      </span>
                      {repo.currentBranch && (
                        <span className="shrink-0 font-mono text-muted">{repo.currentBranch}</span>
                      )}
                    </label>
                  ))}
                </div>
              </div>
            )}

            {selectedHost && !selectedHost.capabilities?.gitAvailable && entryMode === "startFromGit" && (
              <Alert variant="inline" tone="warn" compact>
                {msg("所选主机未检测到 Git，建议改用「从文件夹创建」或「打开服务器目录」。")}
              </Alert>
            )}

            {error && (
              <Alert variant="inline" tone="danger" compact role="alert">
                {error}
              </Alert>
            )}
          </div>

          <div className="flex shrink-0 items-center justify-between gap-3 border-t border-line px-5 py-3">
            <span className="truncate text-ui-xs text-muted">
              {selectedHost ? `${selectedHost.label} · ${selectedHost.ssh.sshTarget}` : msg("请先添加一台主机")}
            </span>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={onClose}
                className="h-8 rounded-lg px-3 text-ui-sm text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                {msg("取消")}
              </button>
              <button
                type="submit"
                disabled={!canSubmit}
                className="h-8 rounded-lg bg-accent px-4 text-ui-sm font-medium text-accent-ink transition-opacity hover:opacity-90 disabled:opacity-45"
              >
                {busy ? msg("正在创建…") : submitLabel}
              </button>
            </div>
          </div>
        </form>
      </div>
    </CloudModalPortal>
  );
}
