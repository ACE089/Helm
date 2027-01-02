import { useEffect, useMemo, useState } from "react";
import { useWorkflowStore } from "../../../cloud/workflow-store";
import { useCloudStore } from "../../../cloud/store";
import type {
  AgentConfigApplyRequest,
  AgentConfigScope,
  AgentConfigStatus,
  AgentReadiness,
  CloudHost,
  HostConnectionState,
  RemoteAgentId,
  RemotePermissionMode,
} from "../../../cloud/types";
import { formatTokens } from "../../../format";
import { msg, useUiLanguage } from "../../../locale";
import { useApp } from "../../../app-store";
import { Disclosure } from "../../AnimatedHeight";
import { writeClipboardText } from "../../clipboard";
import {
  HarnessIcon,
  IconAlertCircle,
  IconAlertTriangle,
  IconCheck,
  IconCheckCircle,
  IconChevronDown,
  IconCloud,
  IconCopy,
  IconPlus,
  IconRefresh,
  IconShieldQuestion,
  IconSliders,
  IconTerminal,
  IconTrash,
  IconX,
} from "../../Icons";
import { isImeComposing } from "../../ime";
import { Alert } from "../../Alert";
import { CloudList } from "../CloudList";
import { CloudModalPortal } from "../CloudModal";
import { SelectionThumb } from "../../SelectionMotion";
import { SettingSelect } from "../../SettingSelect";

function connectionBadge(state: HostConnectionState): { label: string; tone: string; dot: string } {
  switch (state) {
    case "connected":
      return { label: msg("已连接"), tone: "bg-ok-soft text-ok", dot: "bg-ok" };
    case "connecting":
      return { label: msg("连接中"), tone: "bg-blue-soft text-blue", dot: "bg-blue" };
    case "degraded":
      return { label: msg("连接降级"), tone: "bg-warn-soft text-warn", dot: "bg-warn" };
    case "error":
      return { label: msg("连接失败"), tone: "bg-danger-soft text-danger", dot: "bg-danger" };
    case "disconnected":
    default:
      return { label: msg("未连接"), tone: "bg-hover text-muted", dot: "bg-subtle" };
  }
}

function readinessBadge(readiness: AgentReadiness): { label: string; tone: string } {
  switch (readiness) {
    case "ready":
      return { label: msg("已就绪"), tone: "bg-ok-soft text-ok" };
    case "needsLogin":
      return { label: msg("需登录"), tone: "bg-warn-soft text-warn" };
    case "uncheckable":
      return { label: msg("无法检测"), tone: "bg-hover text-muted" };
    case "unsupported":
      return { label: msg("不支持"), tone: "bg-danger-soft text-danger" };
  }
}

function formatDiskFree(bytes?: number | null): string {
  if (bytes == null || bytes < 0) return "—";
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  const mb = bytes / (1024 * 1024);
  return `${Math.round(mb)} MB`;
}

function AddHostDialog({
  editing,
  onClose,
}: {
  editing?: CloudHost | null;
  onClose: () => void;
}) {
  const { addHost, updateHost } = useCloudStore.getState();
  const [label, setLabel] = useState(editing?.label ?? "");
  const [sshTarget, setSshTarget] = useState(editing?.ssh.sshTarget ?? "");
  const [user, setUser] = useState(editing?.ssh.user ?? "");
  const [port, setPort] = useState(editing?.ssh.port ? String(editing.ssh.port) : "");
  const [jumpHost, setJumpHost] = useState(editing?.ssh.jumpHost ?? "");
  const [remoteBinPath, setRemoteBinPath] = useState(editing?.ssh.remoteBinPath ?? "~/.local/bin/helm-host");
  const [ceiling, setCeiling] = useState<RemotePermissionMode>(editing?.maxPermissionCeiling ?? "acceptEdits");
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

  const canSave = !busy && label.trim().length > 0 && sshTarget.trim().length > 0;

  const submit = async () => {
    if (!canSave) return;
    setBusy(true);
    setError("");
    const trimmedPort = port.trim();
    const isValidPortString = /^\d+$/.test(trimmedPort);
    const parsedPort = isValidPortString ? Number.parseInt(trimmedPort, 10) : NaN;
    if (trimmedPort && (!isValidPortString || !Number.isInteger(parsedPort) || parsedPort <= 0 || parsedPort > 65535)) {
      setError(msg("请输入 1–65535 之间的有效端口号，或留空跟随 SSH 配置"));
      setBusy(false);
      return;
    }
    const ssh = {
      sshTarget: sshTarget.trim(),
      port: trimmedPort ? parsedPort : null,
      user: user.trim() || null,
      jumpHost: jumpHost.trim() || null,
      remoteBinPath: remoteBinPath.trim() || null,
    };
    try {
      if (editing) {
        await updateHost({ hostId: editing.hostId, label: label.trim(), ssh, maxPermissionCeiling: ceiling });
      } else {
        await addHost({
          label: label.trim(),
          ssh,
          allowSingleUserAutoPush: false,
          maxPermissionCeiling: ceiling,
        });
      }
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
          aria-label={editing ? msg("编辑主机") : msg("添加主机")}
          onMouseDown={(e) => e.stopPropagation()}
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
          className="helm-modal-panel flex max-h-[min(740px,92vh)] w-[min(480px,94vw)] flex-col overflow-hidden rounded-[18px] border border-line-strong bg-canvas shadow-2xl"
        >
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-5 py-3.5">
            <div className="flex items-center gap-2">
              <IconCloud size={16} className="text-muted" />
              <h3 className="text-[15px] font-semibold text-ink-strong">
                {editing ? msg("编辑主机") : msg("添加主机")}
              </h3>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={onClose}
              aria-label={msg("关闭")}
              className="cloud-icon-btn"
            >
              <IconX size={15} />
            </button>
          </div>

          <div data-popover-bounds className="relative min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-ui">
            <p className="text-ui-sm leading-relaxed text-muted">
              {msg("优先使用系统 OpenSSH（支持 ~/.ssh/config、局域网、VPN 或 Tailscale）。连接后以远端主机 UUID 作为唯一身份，别名可随时修改。")}
            </p>

            <div className="flex flex-col gap-3.5">
              <label className="flex min-w-0 flex-col gap-1.5">
                <span className="text-ui-xs font-medium text-muted">{msg("主机名称")}</span>
                <input
                  autoFocus
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder={msg("例如：开发机 A")}
                  className="drawer-field h-9 w-full px-3 text-ui outline-none placeholder:text-subtle"
                />
              </label>

              <label className="flex min-w-0 flex-col gap-1.5">
                <span className="text-ui-xs font-medium text-muted">{msg("SSH 主机或别名")}</span>
                <input
                  value={sshTarget}
                  onChange={(e) => setSshTarget(e.target.value)}
                  placeholder="dev-a.example.com"
                  className="drawer-field h-9 w-full px-3 font-mono text-[12.5px] outline-none placeholder:text-subtle"
                />
              </label>

              <label className="flex min-w-0 flex-col gap-1.5">
                <span className="text-ui-xs font-medium text-muted">{msg("登录用户")}</span>
                <input
                  value={user}
                  onChange={(e) => setUser(e.target.value)}
                  placeholder={msg("跟随 SSH 配置")}
                  className="drawer-field h-9 w-full px-3 font-mono text-[12.5px] outline-none placeholder:font-sans placeholder:text-subtle"
                />
              </label>

              <label className="flex min-w-0 flex-col gap-1.5">
                <span className="text-ui-xs font-medium text-muted">{msg("端口")}</span>
                <input
                  value={port}
                  onChange={(e) => setPort(e.target.value)}
                  inputMode="numeric"
                  placeholder="22"
                  title={msg("跟随 SSH 配置")}
                  className="drawer-field h-9 w-full px-3 font-mono text-[12.5px] tabular-nums outline-none placeholder:text-subtle"
                />
              </label>

              <label className="flex min-w-0 flex-col gap-1.5">
                <span className="text-ui-xs font-medium text-muted">{msg("跳板机（可选）")}</span>
                <input
                  value={jumpHost}
                  onChange={(e) => setJumpHost(e.target.value)}
                  placeholder="bastion.example.com"
                  className="drawer-field h-9 w-full px-3 font-mono text-[12.5px] outline-none placeholder:text-subtle"
                />
              </label>

              <label className="flex min-w-0 flex-col gap-1.5">
                <span className="text-ui-xs font-medium text-muted">{msg("远端 helm-host 路径")}</span>
                <input
                  value={remoteBinPath}
                  onChange={(e) => setRemoteBinPath(e.target.value)}
                  className="drawer-field h-9 w-full px-3 font-mono text-[12.5px] outline-none placeholder:text-subtle"
                />
              </label>

              <div className="flex min-w-0 flex-col gap-1.5">
                <span className="text-ui-xs font-medium text-muted">{msg("主机权限上限")}</span>
                <SettingSelect
                  fullWidth
                  size="md"
                  align="start"
                  ariaLabel={msg("主机权限上限")}
                  value={ceiling}
                  options={[
                    { value: "readOnly", label: msg("只读（禁止写入）") },
                    { value: "review", label: msg("按需审批") },
                    { value: "acceptEdits", label: msg("允许编辑任务副本") },
                  ]}
                  onChange={(v) => setCeiling(v as RemotePermissionMode)}
                />
              </div>
            </div>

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
              className="h-8 rounded-lg px-3 text-ui-sm text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              {msg("取消")}
            </button>
            <button
              type="submit"
              disabled={!canSave}
              className="h-8 rounded-lg bg-accent px-4 text-ui-sm font-medium text-accent-ink transition-opacity hover:opacity-90 disabled:opacity-45"
            >
              {busy ? msg("保存中…") : editing ? msg("保存") : msg("添加主机")}
            </button>
          </div>
        </form>
      </div>
    </CloudModalPortal>
  );
}

function AgentConfigEditor({
  host,
  status,
  scope,
}: {
  host: CloudHost;
  status: AgentConfigStatus;
  scope: AgentConfigScope;
}) {
  const { previewAgentConfig, applyAgentConfig, startAgentLogin, clearAgentOverlays } = useCloudStore.getState();
  const agentPreview = useCloudStore((s) => s.agentPreview);
  const agentLoginFlow = useCloudStore((s) => s.agentLoginFlow);

  const [binPath, setBinPath] = useState(status.binPath ?? "");
  const [model, setModel] = useState(status.selectedModel ?? "");
  const [effort, setEffort] = useState(status.selectedEffort ?? "");
  const [permMode, setPermMode] = useState<RemotePermissionMode>(status.permissionMode);
  const [commitModel, setCommitModel] = useState(status.commitGenModel ?? "");
  const [commitEffort, setCommitEffort] = useState(status.commitGenEffort ?? "");
  // Write-only secret input: never populated from status, cleared immediately on submit.
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [removeKey, setRemoveKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);

  useEffect(() => {
    setBinPath(status.binPath ?? "");
    setModel(status.selectedModel ?? "");
    setEffort(status.selectedEffort ?? "");
    setPermMode(status.permissionMode);
    setCommitModel(status.commitGenModel ?? "");
    setCommitEffort(status.commitGenEffort ?? "");
    setApiKeyDraft("");
    setRemoveKey(false);
    setError(null);
    clearAgentOverlays();
  }, [host.hostId, status.agent, status.configRevision, scope, clearAgentOverlays]);

  useEffect(() => {
    setFeedback(null);
  }, [host.hostId, status.agent, scope]);

  const selectedModelMeta = useMemo(
    () => status.availableModels.find((m) => m.id === model),
    [status.availableModels, model],
  );
  const effortOptions = useMemo(() => {
    const levels = selectedModelMeta?.thoughtLevels ?? ["low", "medium", "high"];
    return [{ value: "", label: msg("跟随默认") }, ...levels.map((l) => ({ value: l, label: l }))];
  }, [selectedModelMeta]);

  const commitModelMeta = useMemo(
    () => status.availableModels.find((m) => m.id === (commitModel || model)),
    [status.availableModels, commitModel, model],
  );
  const commitEffortOptions = useMemo(() => {
    const levels = commitModelMeta?.thoughtLevels ?? ["low", "medium", "high"];
    return [{ value: "", label: msg("跟随默认") }, ...levels.map((l) => ({ value: l, label: l }))];
  }, [commitModelMeta]);

  const buildRequest = (): AgentConfigApplyRequest => ({
    hostId: host.hostId,
    scope,
    agent: status.agent,
    expectedRevision: status.configRevision,
    binPath: binPath.trim(),
    model,
    effort,
    permissionMode: permMode,
    commitGenModel: commitModel,
    commitGenEffort: commitEffort,
    ...(apiKeyDraft.trim() ? { apiKey: apiKeyDraft.trim() } : {}),
    ...(removeKey ? { removeApiKey: true } : {}),
  });

  const handlePreview = async () => {
    setBusy(true);
    setError(null);
    try {
      await previewAgentConfig(buildRequest());
    } catch (err) {
      setError(err && typeof err === "object" && "message" in err ? String((err as { message: unknown }).message) : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleApply = async () => {
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      await applyAgentConfig(buildRequest());
      setApiKeyDraft("");
      setRemoveKey(false);
      setFeedback(msg("已保存到 {host}（对下一次新会话生效，不影响进行中任务）", { host: host.label }));
    } catch (err) {
      setError(err && typeof err === "object" && "message" in err ? String((err as { message: unknown }).message) : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleLogin = async () => {
    setBusy(true);
    setError(null);
    try {
      await startAgentLogin(host.hostId, status.agent);
    } catch (err) {
      setError(err && typeof err === "object" && "message" in err ? String((err as { message: unknown }).message) : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4 px-4 pb-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="text-ui-xs text-muted">
            {msg("目标主机：{host} · 系统账号：{user} · 作用范围：{scope}", {
              host: host.label,
              user: status.systemUser,
              scope: scope === "host" ? msg("主机默认") : scope === "project" ? msg("项目覆盖") : msg("工作流"),
            })}
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleLogin()}
            className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-line bg-canvas px-2.5 text-ui-xs font-medium text-ink transition-colors hover:bg-hover disabled:opacity-50"
          >
            <IconTerminal size={13} />
            {msg("远端登录")}
          </button>
        </div>
      </div>

      {status.servicePath && (
        <div className="rounded-lg border border-line/70 bg-canvas px-3 py-2 text-ui-xs">
          <span className="text-muted">{msg("服务实际 PATH：")}</span>
          <span className="break-all font-mono text-ink">{status.servicePath}</span>
        </div>
      )}

      {status.message && (
        <Alert variant="inline" tone="warn" compact>
          {status.message}
        </Alert>
      )}

      {status.managedProvider?.configured && (
        <div className="rounded-lg border border-line bg-canvas px-3 py-2 text-ui-xs">
          <div className="font-medium text-ink">
            {msg("受管模型来源（仅通过 provider.rs 更新）")}
          </div>
          <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 font-mono text-muted">
            <span>{status.managedProvider.profileName || "custom"}</span>
            {status.managedProvider.baseUrl && <span>{status.managedProvider.baseUrl}</span>}
            {status.managedProvider.keyTail && (
              <span>{msg("密钥尾号：••••{tail}", { tail: status.managedProvider.keyTail })}</span>
            )}
          </div>
        </div>
      )}

      <div className="flex flex-col gap-3.5">
        <label className="flex min-w-0 flex-col gap-1.5">
          <span className="text-ui-xs font-medium text-muted">{msg("可执行文件路径")}</span>
          <input
            value={binPath}
            onChange={(e) => setBinPath(e.target.value)}
            placeholder="/usr/local/bin/codex"
            className="drawer-field h-9 w-full px-3 font-mono text-[12.5px] outline-none placeholder:text-subtle"
          />
        </label>

        <div className="flex min-w-0 flex-col gap-1.5">
          <span className="text-ui-xs font-medium text-muted">{msg("权限模式")}</span>
          <SettingSelect
            fullWidth
            size="md"
            align="start"
            ariaLabel={msg("权限模式")}
            value={permMode}
            options={[
              { value: "readOnly", label: msg("只读") },
              { value: "review", label: msg("按需审批") },
              {
                value: "acceptEdits",
                label: msg("允许编辑任务副本"),
                disabled: host.maxPermissionCeiling === "readOnly",
              },
              {
                value: "default",
                label: msg("默认交互"),
                disabled: host.maxPermissionCeiling === "readOnly",
              },
            ]}
            onChange={(v) => setPermMode(v as RemotePermissionMode)}
          />
        </div>

        <div className="flex min-w-0 flex-col gap-1.5">
          <span className="text-ui-xs font-medium text-muted">{msg("默认模型")}</span>
          <SettingSelect
            fullWidth
            size="md"
            align="start"
            ariaLabel={msg("默认模型")}
            value={model}
            options={[
              { value: "", label: msg("跟随远端 CLI 默认") },
              ...status.availableModels.map((m) => ({ value: m.id, label: m.name })),
            ]}
            onChange={(nextModel) => {
              setModel(nextModel);
              const nextMeta = status.availableModels.find((m) => m.id === nextModel);
              const nextLevels = nextMeta?.thoughtLevels ?? ["low", "medium", "high"];
              if (effort && !nextLevels.includes(effort)) setEffort("");
              if (!commitModel) {
                if (commitEffort && !nextLevels.includes(commitEffort)) setCommitEffort("");
              }
            }}
          />
        </div>

        <div className="flex min-w-0 flex-col gap-1.5">
          <span className="text-ui-xs font-medium text-muted">{msg("思考强度")}</span>
          <SettingSelect
            fullWidth
            size="md"
            align="start"
            ariaLabel={msg("思考强度")}
            value={effort}
            options={effortOptions}
            onChange={setEffort}
          />
        </div>

        {status.commitGenAllowed && (
          <>
            <div className="flex min-w-0 flex-col gap-1.5">
              <span className="text-ui-xs font-medium text-muted">{msg("提交说明生成模型")}</span>
              <SettingSelect
                fullWidth
                size="md"
                align="start"
                ariaLabel={msg("提交说明生成模型")}
                value={commitModel}
                options={[
                  { value: "", label: msg("跟随默认") },
                  ...status.availableModels.map((m) => ({ value: m.id, label: m.name })),
                ]}
                onChange={(nextCommitModel) => {
                  setCommitModel(nextCommitModel);
                  const nextMeta = status.availableModels.find((m) => m.id === (nextCommitModel || model));
                  const nextLevels = nextMeta?.thoughtLevels ?? ["low", "medium", "high"];
                  if (commitEffort && !nextLevels.includes(commitEffort)) setCommitEffort("");
                }}
              />
            </div>
            <div className="flex min-w-0 flex-col gap-1.5">
              <span className="text-ui-xs font-medium text-muted">{msg("提交说明思考强度")}</span>
              <SettingSelect
                fullWidth
                size="md"
                align="start"
                ariaLabel={msg("提交说明思考强度")}
                value={commitEffort}
                options={commitEffortOptions}
                onChange={setCommitEffort}
              />
            </div>
          </>
        )}
      </div>

      {/* Write-only secret input */}
      <div className="rounded-xl border border-line bg-canvas p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-ui-xs font-medium text-ink">{msg("远端密钥（仅写入，不回显）")}</span>
          <label className="flex cursor-pointer items-center gap-1.5 text-ui-xs text-muted">
            <input
              type="checkbox"
              checked={removeKey}
              onChange={(e) => {
                setRemoveKey(e.target.checked);
                if (e.target.checked) setApiKeyDraft("");
              }}
            />
            {msg("移除已保存密钥")}
          </label>
        </div>
        <input
          type="password"
          autoComplete="new-password"
          disabled={removeKey}
          value={apiKeyDraft}
          onChange={(e) => setApiKeyDraft(e.target.value)}
          placeholder={msg("留空保持不变；输入新密钥将仅写入目标主机")}
          aria-label={msg("远端密钥")}
          className="drawer-field mt-2 h-9 w-full px-3 font-mono text-code outline-none disabled:opacity-50"
        />
        <p className="mt-1.5 text-ui-xs text-subtle">
          {msg("不会复制 Mac 本地凭据，也不会把密钥写入工作流、草稿、事件或日志。")}
        </p>
      </div>

      {/* Login flow panel */}
      {agentLoginFlow && agentLoginFlow.hostId === host.hostId && agentLoginFlow.agent === status.agent && (
        <Alert
          variant="card"
          tone="info"
          compact
          icon={<IconTerminal size={14} />}
          title={agentLoginFlow.message}
          meta={
            (agentLoginFlow.verificationUrl || agentLoginFlow.commandHint) && (
              <div className="space-y-1">
                {agentLoginFlow.verificationUrl && <div>{agentLoginFlow.verificationUrl}</div>}
                {agentLoginFlow.commandHint && <div>$ {agentLoginFlow.commandHint}</div>}
              </div>
            )
          }
        >
          {agentLoginFlow.userCode && (
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              <span className="text-ui-xs text-muted">{msg("设备验证码")}</span>
              <code className="rounded-md border border-line bg-surface px-2 py-0.5 font-mono text-[12.5px] font-semibold text-ink-strong">
                {agentLoginFlow.userCode}
              </code>
              <button
                type="button"
                onClick={async () => {
                  const ok = await writeClipboardText(agentLoginFlow.userCode!);
                  if (ok) {
                    setCopiedCode(true);
                    setTimeout(() => setCopiedCode(false), 1500);
                  }
                }}
                className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-ui-xs text-blue transition-colors hover:bg-hover"
              >
                {copiedCode ? <IconCheck size={12} /> : <IconCopy size={12} />}
                {copiedCode ? msg("已复制") : msg("复制")}
              </button>
            </div>
          )}
        </Alert>
      )}

      {/* Preview diff */}
      {agentPreview && agentPreview.hostId === host.hostId && agentPreview.agent === status.agent && (
        <div className="rounded-xl border border-line bg-canvas p-3 text-ui-xs">
          <div className="font-medium text-ink-strong">
            {msg("变更预览 · {target}", { target: agentPreview.targetDescription })}
          </div>
          {agentPreview.changes.length === 0 ? (
            <p className="mt-1 text-muted">{msg("当前没有待写入的字段变更。")}</p>
          ) : (
            <ul className="mt-1.5 space-y-1 font-mono">
              {agentPreview.changes.map((c, idx) => (
                <li key={idx} className={c.op === "+" ? "text-ok" : c.op === "-" ? "text-danger" : "text-blue"}>
                  {c.op} {c.field}: {c.before ? `${c.before} → ` : ""}
                  {c.after ?? ""}
                </li>
              ))}
            </ul>
          )}
          {agentPreview.appliesToNewSessionsOnly && (
            <p className="mt-2 text-subtle">{msg("保存后仅对新启动的会话生效，不改进行中任务。")}</p>
          )}
        </div>
      )}

      {error && <p role="alert" className="text-ui-sm text-danger">{error}</p>}
      {feedback && <p role="status" className="text-ui-sm text-ok">{feedback}</p>}

      <div className="flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => void handlePreview()}
          className="h-8 rounded-lg border border-line bg-canvas px-3 text-ui-sm text-ink transition-colors hover:bg-hover disabled:opacity-50"
        >
          {msg("变更预览")}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleApply()}
          className="h-8 rounded-lg bg-accent px-3.5 text-ui-sm font-medium text-accent-ink transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {busy ? msg("保存中…") : msg("保存到主机")}
        </button>
      </div>
    </div>
  );
}

export function HostsSection({ active }: { active: boolean }) {
  useUiLanguage();
  const hosts = useCloudStore((s) => s.hosts);
  const selectedHostId = useCloudStore((s) => s.selectedHostId);
  const doctorByHost = useCloudStore((s) => s.doctorByHost);
  const agentStatusesByHost = useCloudStore((s) => s.agentStatusesByHost);
  const lastEventSeqByHost = useCloudStore((s) => s.lastEventSeqByHost);
  const {
    selectHost,
    connectHost,
    disconnectHost,
    doctorHost,
    removeHost,
    updateHost,
    loadAgentStatuses,
    redetectAgents,
  } = useCloudStore.getState();

  const [hostModal, setHostModal] = useState<{ open: boolean; editing?: CloudHost | null }>({ open: false });
  const [scope, setScope] = useState<AgentConfigScope>("host");
  const [selectedAgent, setSelectedAgent] = useState<RemoteAgentId | null>(null);
  const [busyHostAction, setBusyHostAction] = useState(false);
  const [busyRedetect, setBusyRedetect] = useState(false);
  const [showSystemd, setShowSystemd] = useState(false);
  const [riskAckOpen, setRiskAckOpen] = useState(false);
  const [riskChecked, setRiskChecked] = useState(false);
  const [copiedUnit, setCopiedUnit] = useState(false);

  const selectedHost = useMemo(
    () => hosts.find((h) => h.hostId === selectedHostId) ?? hosts[0] ?? null,
    [hosts, selectedHostId],
  );

  useEffect(() => {
    if (!active) {
      setHostModal({ open: false });
      setRiskAckOpen(false);
    }
  }, [active]);

  useEffect(() => {
    if (!active || !selectedHost) return;
    void loadAgentStatuses(selectedHost.hostId, scope);
  }, [active, selectedHost?.hostId, scope, loadAgentStatuses]);

  const agents = selectedHost ? agentStatusesByHost[selectedHost.hostId] ?? [] : [];
  const activeAgent = agents.find((a) => a.agent === selectedAgent) ?? agents[0] ?? null;
  const doctor = selectedHost ? doctorByHost[selectedHost.hostId] : undefined;

  const toggleSingleUserAutoPush = async (host: CloudHost) => {
    if (host.allowSingleUserAutoPush) {
      setBusyHostAction(true);
      try {
        await updateHost({ hostId: host.hostId, allowSingleUserAutoPush: false });
        setRiskAckOpen(false);
        setRiskChecked(false);
      } catch (err) {
        useApp.getState().showToast(err && typeof err === "object" && "message" in err ? String(err.message) : String(err), "error");
      } finally {
        setBusyHostAction(false);
      }
      return;
    }
    setRiskChecked(false);
    setRiskAckOpen(true);
  };

  const confirmEnableSingleUserAutoPush = async (host: CloudHost) => {
    if (!riskChecked) return;
    setBusyHostAction(true);
    try {
      await updateHost({ hostId: host.hostId, allowSingleUserAutoPush: true });
      setRiskAckOpen(false);
      setRiskChecked(false);
      useApp.getState().showToast(msg("已为 {host} 开启单用户自动推送许可", { host: host.label }), "info");
    } catch (err) {
      useApp.getState().showToast(err && typeof err === "object" && "message" in err ? String(err.message) : String(err), "error");
    } finally {
      setBusyHostAction(false);
    }
  };

  return (
    <div className="cloud-split">
      {/* Left Host List */}
      <CloudList
        title={msg("主机列表")}
        count={hosts.length}
        selectedId={selectedHost?.hostId}
        action={
          <button
            type="button"
            onClick={() => setHostModal({ open: true, editing: null })}
            aria-label={msg("添加主机")}
            title={msg("添加主机")}
            className="cloud-icon-btn"
          >
            <IconPlus size={16} />
          </button>
        }
      >
        {hosts.length === 0 ? (
          <div className="px-3 py-8 text-center text-ui-sm text-muted">
            {msg("还没有配置开发主机，点击右上角添加 SSH 主机。")}
          </div>
        ) : (
          hosts.map((host) => {
            const badge = connectionBadge(host.connectionState);
            const isSelected = selectedHost?.hostId === host.hostId;
            return (
              <button
                key={host.hostId}
                type="button"
                data-active={isSelected || undefined}
                aria-current={isSelected ? "true" : undefined}
                onClick={() => {
                  selectHost(host.hostId);
                  setRiskAckOpen(false);
                }}
                className="sidebar-row flex w-full flex-col gap-1.5 px-3 py-2.5 text-left transition-colors"
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span className="truncate text-ui font-medium text-ink-strong">{host.label}</span>
                  <span className={`cloud-badge ${badge.tone}`}>
                    <span className={`size-1.5 rounded-full ${badge.dot}`} />
                    {badge.label}
                  </span>
                </div>
                <div className="flex w-full items-center justify-between gap-2 text-ui-xs text-muted">
                  <span className="truncate font-mono">{host.ssh.sshTarget}</span>
                </div>
              </button>
            );
          })
        )}
      </CloudList>

      {/* Right Host Detail & Agent Configuration */}
      <section className="cloud-detail-pane">
        {!selectedHost ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 text-center text-muted">
            <IconCloud size={28} />
            <p className="text-ui">{msg("选择或添加一台主机以管理常驻服务与智能体配置")}</p>
            <button
              type="button"
              onClick={() => setHostModal({ open: true, editing: null })}
              className="inline-flex items-center gap-2 rounded-lg bg-accent px-4 py-2 text-ui-sm font-medium text-accent-ink transition-opacity hover:opacity-90"
            >
              <IconPlus size={14} />
              {msg("添加主机")}
            </button>
          </div>
        ) : (
          <div className="cloud-content">
            {/* Host overview header */}
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="cloud-title">{selectedHost.label}</h2>
                  {(() => {
                    const badge = connectionBadge(selectedHost.connectionState);
                    return (
                      <span className={`cloud-badge ${badge.tone}`}>
                        <span className={`size-1.5 rounded-full ${badge.dot}`} />
                        {badge.label}
                      </span>
                    );
                  })()}
                  {selectedHost.capabilities && (
                    <span
                      className={`cloud-badge ${
                        selectedHost.capabilities.isolationMode === "osSandbox"
                          ? "bg-ok-soft text-ok"
                          : "bg-warn-soft text-warn"
                      }`}
                    >
                      {selectedHost.capabilities.isolationMode === "osSandbox"
                        ? msg("隔离沙箱主机")
                        : msg("单用户清理模式")}
                    </span>
                  )}
                </div>
                <p className="mt-1.5 font-mono text-ui-xs text-muted">
                  {selectedHost.ssh.user ? `${selectedHost.ssh.user}@` : ""}
                  {selectedHost.ssh.sshTarget}
                  {selectedHost.ssh.port && selectedHost.ssh.port !== 22 ? `:${selectedHost.ssh.port}` : ""}
                  {" · "}
                  {selectedHost.capabilities && `${selectedHost.capabilities.os}/${selectedHost.capabilities.arch} · `}
                  ID: {selectedHost.hostId}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {selectedHost.connectionState === "connected" ? (
                  <button
                    type="button"
                    disabled={busyHostAction}
                    onClick={async () => {
                      setBusyHostAction(true);
                      try {
                        await disconnectHost(selectedHost.hostId);
                      } catch (err) {
                        useApp.getState().showToast(err && typeof err === "object" && "message" in err ? String(err.message) : String(err), "error");
                      } finally {
                        setBusyHostAction(false);
                      }
                    }}
                    className="h-8 rounded-lg border border-line bg-canvas px-3 text-ui-xs font-medium text-ink transition-colors hover:bg-hover disabled:opacity-50"
                  >
                    {msg("断开连接")}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={busyHostAction}
                    onClick={async () => {
                      setBusyHostAction(true);
                      try {
                        await connectHost(selectedHost.hostId);
                        await useWorkflowStore.getState().refreshWorkflows();
                        useApp.getState().showToast(msg("已重连并补读远端事件"), "info");
                      } catch (err) {
                        useApp.getState().showToast(err && typeof err === "object" && "message" in err ? String(err.message) : String(err), "error");
                      } finally {
                        setBusyHostAction(false);
                      }
                    }}
                    className="h-8 rounded-lg bg-accent px-3 text-ui-xs font-medium text-accent-ink transition-opacity hover:opacity-90 disabled:opacity-50"
                  >
                    {msg("重连并补读事件")}
                  </button>
                )}

                <button
                  type="button"
                  disabled={busyHostAction}
                  onClick={async () => {
                    setBusyHostAction(true);
                    try {
                      await doctorHost(selectedHost.hostId);
                    } catch (err) {
                      useApp.getState().showToast(err && typeof err === "object" && "message" in err ? String(err.message) : String(err), "error");
                    } finally {
                      setBusyHostAction(false);
                    }
                  }}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-canvas px-3 text-ui-xs font-medium text-ink transition-colors hover:bg-hover disabled:opacity-50"
                >
                  <IconRefresh size={13} />
                  {msg("主机检测")}
                </button>

                <button
                  type="button"
                  disabled={busyHostAction}
                  title={msg("编辑主机")}
                  aria-label={msg("编辑主机")}
                  onClick={() => setHostModal({ open: true, editing: selectedHost })}
                  className="cloud-icon-btn"
                >
                  <IconSliders size={14} />
                </button>
                <button
                  type="button"
                  disabled={busyHostAction}
                  title={msg("移除主机")}
                  aria-label={msg("移除主机")}
                  onClick={async () => {
                    setBusyHostAction(true);
                    try {
                      await removeHost(selectedHost.hostId);
                    } catch (err) {
                      useApp.getState().showToast(err && typeof err === "object" && "message" in err ? String(err.message) : String(err), "warn");
                    } finally {
                      setBusyHostAction(false);
                    }
                  }}
                  className="cloud-icon-btn hover:!text-danger"
                >
                  <IconTrash size={14} />
                </button>
              </div>
            </div>

            {selectedHost.lastError && (
              <Alert
                variant="card"
                tone={selectedHost.connectionState === "error" ? "danger" : "warn"}
                compact
                role="alert"
                title={
                  selectedHost.connectionState === "error" || selectedHost.connectionState === "degraded"
                    ? connectionBadge(selectedHost.connectionState).label
                    : undefined
                }
              >
                {selectedHost.lastError}
              </Alert>
            )}

            {/* Capabilities & daemon health */}
            {selectedHost.capabilities && (
              <div className="cloud-panel-card p-4">
                <div className="grid grid-cols-2 gap-4 text-ui-sm @2xl:grid-cols-4">
                  <div>
                    <div className="text-ui-xs text-muted">{msg("常驻服务")}</div>
                    <div className="mt-0.5 font-medium text-ink-strong">
                      {selectedHost.capabilities.serviceActive
                        ? `helm-host ${selectedHost.capabilities.hostVersion}`
                        : msg("未运行")}
                    </div>
                  </div>
                  <div>
                    <div className="text-ui-xs text-muted">systemd linger</div>
                    <div
                      className={`mt-0.5 font-medium ${
                        selectedHost.capabilities.lingerEnabled === false ? "text-warn" : "text-ink-strong"
                      }`}
                    >
                      {selectedHost.capabilities.lingerEnabled === true
                        ? msg("已启用（登出不中断）")
                        : selectedHost.capabilities.lingerEnabled === false
                          ? msg("未启用")
                          : msg("未知")}
                    </div>
                  </div>
                  <div>
                    <div className="text-ui-xs text-muted">Git</div>
                    <div className="mt-0.5 font-medium text-ink-strong">
                      {selectedHost.capabilities.gitAvailable
                        ? `v${selectedHost.capabilities.gitVersion ?? ""}`
                        : msg("未安装（仅文件快照）")}
                    </div>
                  </div>
                  <div>
                    <div className="text-ui-xs text-muted">{msg("剩余磁盘")}</div>
                    <div className="mt-0.5 font-medium tabular-nums text-ink-strong">
                      {formatDiskFree(selectedHost.capabilities.diskFreeBytes)}
                    </div>
                  </div>
                </div>

                {doctor && (
                  <div className="mt-3 space-y-1.5 border-t border-line pt-3">
                    {doctor.checks.map((chk) => (
                      <div key={chk.id} className="flex items-start gap-2 text-ui-xs">
                        {chk.status === "ok" ? (
                          <IconCheckCircle size={13} className="mt-0.5 shrink-0 text-ok" />
                        ) : chk.status === "warn" ? (
                          <IconAlertTriangle size={13} className="mt-0.5 shrink-0 text-warn" />
                        ) : (
                          <IconAlertCircle size={13} className="mt-0.5 shrink-0 text-danger" />
                        )}
                        <div className="min-w-0 flex-1">
                          <span className="font-medium text-ink">{chk.label}：</span>
                          <span className="text-muted">{chk.detail}</span>
                          {chk.remediation && (
                            <div className="mt-0.5 font-mono text-subtle">{chk.remediation}</div>
                          )}
                        </div>
                      </div>
                    ))}
                    {doctor.systemdUnitSnippet && (
                      <div className="pt-1">
                        <button
                          type="button"
                          onClick={() => setShowSystemd((v) => !v)}
                          className="inline-flex items-center gap-1 text-ui-xs text-blue hover:underline"
                        >
                          <IconChevronDown size={12} className={showSystemd ? "rotate-180" : ""} />
                          {msg("查看 systemd 用户服务单元示例")}
                        </button>
                        <Disclosure>
                          {showSystemd && (
                            <div className="mt-2 rounded-lg border border-line bg-canvas p-2.5">
                              <div className="mb-1 flex justify-end">
                                <button
                                  type="button"
                                  onClick={async () => {
                                    const ok = await writeClipboardText(doctor.systemdUnitSnippet!);
                                    if (ok) {
                                      setCopiedUnit(true);
                                      setTimeout(() => setCopiedUnit(false), 1500);
                                    }
                                  }}
                                  className="inline-flex items-center gap-1 text-ui-xs text-muted hover:text-ink"
                                >
                                  {copiedUnit ? <IconCheck size={12} className="text-ok" /> : <IconCopy size={12} />}
                                  {copiedUnit ? msg("已复制") : msg("复制")}
                                </button>
                              </div>
                              <pre className="overflow-x-auto font-mono text-code-sm text-ink">
                                {doctor.systemdUnitSnippet}
                              </pre>
                            </div>
                          )}
                        </Disclosure>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Single-User Auto-Push Opt-In Policy Card (#10) */}
            <div className="cloud-panel-card p-4">
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2">
                    <IconShieldQuestion size={15} className="shrink-0 text-muted" />
                    <h3 className="text-[14px] font-semibold text-ink-strong">
                      {msg("单用户自动推送许可")}
                    </h3>
                  </div>
                  <p className="text-ui-xs leading-relaxed text-muted">
                    {selectedHost.capabilities?.isolationMode === "osSandbox"
                      ? msg("此主机已验证操作系统级发布隔离，支持在工作流中预授权自动推送新任务分支。")
                      : msg("单用户主机默认停在提交后待确认；开启后仍将剥离智能体凭据、禁用 Git 钩子并校验已测试树版本。")}
                  </p>
                </div>
                {selectedHost.capabilities?.isolationMode !== "osSandbox" && (
                  <button
                    type="button"
                    role="switch"
                    aria-label={msg("单用户自动推送许可")}
                    aria-checked={selectedHost.allowSingleUserAutoPush}
                    disabled={busyHostAction}
                    onClick={() => void toggleSingleUserAutoPush(selectedHost)}
                    className="setting-switch shrink-0"
                  >
                    <span aria-hidden="true" />
                  </button>
                )}
              </div>

              <Disclosure>
                {riskAckOpen && !selectedHost.allowSingleUserAutoPush && (
                  <Alert
                    variant="card"
                    tone="warn"
                    compact
                    className="mt-3"
                  >
                    <div className="space-y-2.5">
                      <p className="leading-relaxed text-ink">
                        {msg("在单用户 Linux 主机上，智能体和测试脚本与 helm-host 共享同一系统用户 UID。虽然 Helm 会剥离 SSH_AUTH_SOCK / GIT_SSH_COMMAND、禁用 Git 钩子并由发布执行器复核已测试树版本，但无法提供操作系统级强隔离。")}
                      </p>
                      <label className="flex cursor-pointer items-center gap-2 text-ink-strong">
                        <input
                          type="checkbox"
                          checked={riskChecked}
                          onChange={(e) => setRiskChecked(e.target.checked)}
                        />
                        <span>{msg("我已了解单用户边界风险，允许在此主机的工作流中启用「自动推送到新任务分支」")}</span>
                      </label>
                      <div className="flex items-center justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setRiskAckOpen(false)}
                          className="helm-alert-btn helm-alert-btn-ghost text-muted"
                        >
                          {msg("取消")}
                        </button>
                        <button
                          type="button"
                          disabled={!riskChecked || busyHostAction}
                          onClick={() => void confirmEnableSingleUserAutoPush(selectedHost)}
                          className="helm-alert-btn helm-alert-btn-primary"
                        >
                          {msg("确认开启")}
                        </button>
                      </div>
                    </div>
                  </Alert>
                )}
              </Disclosure>
            </div>

            {/* Remote Agents Section (§3) */}
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-[14px] font-semibold text-ink-strong">
                    {msg("远端智能体配置")}
                  </h3>
                  <p className="text-ui-xs text-muted">
                    {msg("配置作用域：主机默认 → 项目覆盖 → 工作流明确选择（不可越过主机权限上限）。")}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="seg-track p-[3px]">
                    <SelectionThumb value={scope} />
                    {(
                      [
                        ["host", msg("主机默认")],
                        ["project", msg("项目覆盖")],
                        ["workflow", msg("工作流")],
                      ] as const
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        aria-pressed={scope === id}
                        onClick={() => setScope(id)}
                        className={`h-7 rounded-[7px] px-2.5 text-ui-xs font-medium ${
                          scope === id ? "seg-thumb text-ink-strong" : "text-muted"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    disabled={busyRedetect}
                    onClick={async () => {
                      setBusyRedetect(true);
                      try {
                        await redetectAgents(selectedHost.hostId);
                        if (scope !== "host") {
                          await loadAgentStatuses(selectedHost.hostId, scope);
                        }
                      } catch (err) {
                        useApp.getState().showToast(err && typeof err === "object" && "message" in err ? String(err.message) : String(err), "error");
                      } finally {
                        setBusyRedetect(false);
                      }
                    }}
                    title={msg("重新检测")}
                    aria-label={msg("重新检测")}
                    className="cloud-icon-btn"
                  >
                    <IconRefresh size={14} />
                  </button>
                </div>
              </div>

              {agents.length > 0 && (
                <div className="cloud-panel-card divide-y divide-line" key={selectedHost.hostId}>
                  {agents.map((item) => {
                    const badge = readinessBadge(item.readiness);
                    return (
                      <details
                        key={item.agent}
                        name="cloud-agent"
                        className="cloud-disclosure"
                        onToggle={(e) => {
                          if (e.currentTarget.open) setSelectedAgent(item.agent);
                        }}
                      >
                        <summary className="flex items-center gap-3 px-4 py-3.5">
                          <HarnessIcon id={item.agent} size={16} />
                          <span className="text-ui font-medium text-ink-strong">{item.agent}</span>
                          <span className="min-w-0 flex-1 truncate font-mono text-ui-xs text-muted">
                            {item.version ? `v${item.version}` : item.binPath ?? "—"}
                          </span>
                          <span className={`cloud-badge shrink-0 ${badge.tone}`}>{badge.label}</span>
                          <IconChevronDown size={14} className="cloud-chevron" />
                        </summary>
                        {activeAgent?.agent === item.agent && (
                          <AgentConfigEditor host={selectedHost} status={item} scope={scope} />
                        )}
                      </details>
                    );
                  })}
                </div>
              )}

              <p className="text-ui-xs text-subtle">
                {msg("已接收事件序号 #{seq} · Antigravity 仅用于交互会话，不参加后台工作流与自动生成提交说明。", {
                  seq: formatTokens(
                    Math.max(selectedHost.lastEventSeq, lastEventSeqByHost[selectedHost.hostId] ?? 0),
                  ),
                })}
              </p>
            </div>
          </div>
        )}
      </section>

      {hostModal.open && (
        <AddHostDialog editing={hostModal.editing} onClose={() => setHostModal({ open: false })} />
      )}
    </div>
  );
}
