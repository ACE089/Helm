import { useEffect, useMemo, useState } from "react";
import type {
  CloudHost,
  HostId,
  WorkflowTemplateId,
  WorkspaceCopy,
  WorkspaceCopyId,
} from "../../../cloud/types";
import { msg } from "../../../locale";
import {
  IconClock,
  IconFolder,
  IconGrid,
  IconSparkles,
  IconX,
} from "../../Icons";
import { isImeComposing } from "../../ime";
import { Alert } from "../../Alert";
import { CloudModalPortal } from "../CloudModal";
import { SettingSelect } from "../../SettingSelect";

export interface WorkflowTemplateChoice {
  templateId: WorkflowTemplateId;
  hostId: HostId;
  workspaceCopyId?: WorkspaceCopyId | null;
  noGitMode: boolean;
  name?: string;
}

export interface WorkflowTemplateDialogProps {
  open: boolean;
  hosts: readonly CloudHost[];
  workspaces: readonly WorkspaceCopy[];
  defaultHostId?: HostId | null;
  defaultWorkspaceCopyId?: WorkspaceCopyId | null;
  onClose: () => void;
  onCreate: (choice: WorkflowTemplateChoice) => Promise<void>;
}

const TEMPLATES: Array<{
  id: WorkflowTemplateId;
  title: () => string;
  desc: () => string;
  icon: (size: number) => React.ReactNode;
}> = [
  {
    id: "overnightDev",
    title: () => msg("夜间开发"),
    desc: () => msg("定时从 Git 创建独立空间，交给智能体开发、跑受信任测试并逐仓提交"),
    icon: (s) => <IconSparkles size={s} className="text-blue" />,
  },
  {
    id: "scheduledCheck",
    title: () => msg("定时检查"),
    desc: () => msg("按周期运行检查脚本并由智能体只读汇总风险，不改动代码"),
    icon: (s) => <IconClock size={s} className="text-ok" />,
  },
  {
    id: "folderProcess",
    title: () => msg("目录处理"),
    desc: () => msg("面向无 Git 普通文件夹，基于文件快照处理并保存结果快照待带回"),
    icon: (s) => <IconFolder size={s} className="text-warn" />,
  },
  {
    id: "blank",
    title: () => msg("空白画布"),
    desc: () => msg("从触发条件与运行报告开始，按需自由添加与连接步骤"),
    icon: (s) => <IconGrid size={s} className="text-muted" />,
  },
];

export function WorkflowTemplateDialog({
  open,
  hosts,
  workspaces,
  defaultHostId,
  defaultWorkspaceCopyId,
  onClose,
  onCreate,
}: WorkflowTemplateDialogProps) {
  const [templateId, setTemplateId] = useState<WorkflowTemplateId>("overnightDev");
  const [hostId, setHostId] = useState<string>(defaultHostId ?? hosts[0]?.hostId ?? "");
  const [workspaceCopyId, setWorkspaceCopyId] = useState<string>(defaultWorkspaceCopyId ?? "");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    const initialWs = workspaces.find((w) => w.workspaceCopyId === defaultWorkspaceCopyId);
    const resolvedHost = initialWs?.hostId ?? defaultHostId ?? hosts[0]?.hostId ?? "";
    setHostId(resolvedHost);
    setWorkspaceCopyId(initialWs?.workspaceCopyId ?? "");
    setTemplateId(initialWs && !initialWs.isGit ? "folderProcess" : "overnightDev");
    setName("");
    setError("");
    setBusy(false);
  }, [open, defaultHostId, defaultWorkspaceCopyId, hosts, workspaces]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (isImeComposing(event) || event.defaultPrevented) return;
      if (event.key === "Escape" && !busy) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, busy, onClose]);

  const hostWorkspaces = useMemo(
    () => workspaces.filter((w) => !hostId || w.hostId === hostId),
    [workspaces, hostId],
  );
  const selectedWorkspace = useMemo(
    () => workspaces.find((w) => w.workspaceCopyId === workspaceCopyId) ?? null,
    [workspaces, workspaceCopyId],
  );
  const selectedHost = useMemo(
    () => hosts.find((h) => h.hostId === hostId) ?? null,
    [hosts, hostId],
  );

  const effectiveNoGit =
    templateId === "folderProcess" ||
    Boolean(selectedWorkspace && !selectedWorkspace.isGit) ||
    Boolean(selectedHost?.capabilities && !selectedHost.capabilities.gitAvailable);

  if (!open) return null;

  const canSubmit = !busy && Boolean(hostId);

  const handleSubmit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError("");
    try {
      await onCreate({
        templateId,
        hostId,
        workspaceCopyId: workspaceCopyId || null,
        noGitMode: effectiveNoGit,
        name: name.trim() || undefined,
      });
      onClose();
    } catch (err) {
      setError(
        err && typeof err === "object" && "message" in err
          ? String((err as { message: unknown }).message)
          : String(err),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <CloudModalPortal>
      <div
        className="helm-modal-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4 backdrop-blur-[2px]"
        onMouseDown={() => !busy && onClose()}
      >
        <form
          role="dialog"
          aria-modal="true"
          aria-label={msg("新建工作流")}
          onMouseDown={(e) => e.stopPropagation()}
          onSubmit={(e) => {
            e.preventDefault();
            void handleSubmit();
          }}
          className="helm-modal-panel flex max-h-[min(760px,92vh)] w-[min(520px,94vw)] flex-col overflow-hidden rounded-[18px] border border-line-strong bg-canvas text-ink shadow-2xl"
        >
          <header className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-5 py-3.5">
            <div>
              <h2 className="text-[15px] font-semibold text-ink-strong">{msg("新建工作流")}</h2>
              <p className="mt-0.5 text-[12px] text-muted">
                {msg("选一个起点模板，无需手动连线即可直接编辑并运行")}
              </p>
            </div>
            <button
              type="button"
              disabled={busy}
              aria-label={msg("关闭")}
              onClick={onClose}
              className="wf-icon-btn"
            >
              <IconX size={16} />
            </button>
          </header>

          <div data-popover-bounds className="relative min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <div className="flex flex-col gap-2">
              {TEMPLATES.map((tpl) => {
                const active = templateId === tpl.id;
                return (
                  <button
                    key={tpl.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setTemplateId(tpl.id)}
                    className={`helm-card flex items-start gap-3 rounded-[14px] border p-3 text-left transition-colors ${
                      active
                        ? "border-blue bg-blue-soft/35"
                        : "border-line bg-surface hover:border-line-strong"
                    }`}
                  >
                    <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-canvas">
                      {tpl.icon(17)}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-[13px] font-semibold text-ink-strong">
                        {tpl.title()}
                      </span>
                      <span className="mt-0.5 block text-[12px] leading-relaxed text-muted">
                        {tpl.desc()}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="flex flex-col gap-3.5">
              <div className="flex min-w-0 flex-col gap-1.5">
                <span className="text-[12px] font-medium text-muted">{msg("目标主机")}</span>
                <SettingSelect
                  fullWidth
                  size="md"
                  ariaLabel={msg("目标主机")}
                  placeholder={msg("请先添加一台主机")}
                  value={hostId}
                  align="start"
                  options={hosts.map((h) => ({
                    value: h.hostId,
                    label: h.label,
                    hint: h.ssh.sshTarget,
                  }))}
                  onChange={(nextHost) => {
                    setHostId(nextHost);
                    const stillMatches = workspaces.some(
                      (w) => w.workspaceCopyId === workspaceCopyId && w.hostId === nextHost,
                    );
                    if (!stillMatches) setWorkspaceCopyId("");
                  }}
                />
              </div>

              <div className="flex min-w-0 flex-col gap-1.5">
                <span className="text-[12px] font-medium text-muted">{msg("关联工作副本（可选）")}</span>
                <SettingSelect
                  fullWidth
                  size="md"
                  ariaLabel={msg("关联工作副本")}
                  value={workspaceCopyId}
                  align="start"
                  options={[
                    { value: "", label: msg("不预先绑定副本") },
                    ...hostWorkspaces.map((w) => ({
                      value: w.workspaceCopyId,
                      label: `${w.projectName} · ${w.taskTitle}`,
                      hint: w.remoteTaskPath,
                    })),
                  ]}
                  onChange={(nextId) => {
                    setWorkspaceCopyId(nextId);
                    const ws = workspaces.find((w) => w.workspaceCopyId === nextId);
                    if (ws && !ws.isGit) setTemplateId("folderProcess");
                  }}
                />
              </div>

              {selectedWorkspace && (
                <div className="drawer-group px-3 py-2 text-[12px] text-muted">
                  <div className="truncate font-mono text-[11.5px] text-ink">
                    {selectedWorkspace.remoteTaskPath}
                  </div>
                  <div className="mt-0.5 text-[11.5px]">
                    {selectedWorkspace.isGit
                      ? msg("已继承工作副本与仓库映射（共 {count} 项）", { count: selectedWorkspace.repos.length })
                      : msg("普通文件夹（无 Git）· 自动使用快照流程并隐藏提交与推送步骤")}
                  </div>
                </div>
              )}

              {effectiveNoGit && !selectedWorkspace && (
                <Alert variant="inline" tone="warn" compact>
                  {msg("当前选择为无 Git 模式，将隐藏分支、Git 提交与推送节点，并以保存结果快照结束。")}
                </Alert>
              )}

              <label className="flex min-w-0 flex-col gap-1.5">
                <span className="text-[12px] font-medium text-muted">{msg("工作流名称（可选）")}</span>
                <input
                  type="text"
                  value={name}
                  maxLength={100}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={msg("留空则使用模板默认名称")}
                  className="drawer-field h-9 w-full px-3 text-[13px] outline-none placeholder:text-subtle"
                />
              </label>
            </div>

            {error && (
              <Alert variant="inline" tone="danger" compact role="alert">
                {error}
              </Alert>
            )}
          </div>

          <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-line px-5 py-3">
            <button
              type="button"
              disabled={busy}
              onClick={onClose}
              className="h-8 rounded-lg px-3 text-[13px] text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              {msg("取消")}
            </button>
            <button
              type="submit"
              disabled={!canSubmit}
              className="h-8 rounded-lg bg-accent px-4 text-[13px] font-medium text-accent-ink transition-opacity hover:opacity-90 disabled:opacity-45"
            >
              {busy ? msg("创建中…") : msg("创建并编辑")}
            </button>
          </footer>
        </form>
      </div>
    </CloudModalPortal>
  );
}
