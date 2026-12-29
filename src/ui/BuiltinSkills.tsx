import { useEffect, useState } from "react";
import {
  bridge,
  type BuiltinSkillId,
  type SkillInstallation,
  type SkillTargetHost,
} from "../bridge";
import { useApp } from "../app-store";
import { AUTOMATION_SKILL_HOSTS, useAutomations } from "../automations-store";
import { msg } from "../locale";
import { checkRouterConfig } from "../router/controller";
import { useRouter } from "../router/ledger";
import { HarnessIcon, IconRouter, IconTerminal } from "./Icons";

function statusLabel(state: SkillInstallation["state"]): string {
  switch (state) {
    case "missing": return msg("未安装");
    case "installed": return msg("已安装");
    case "updateAvailable": return msg("可更新");
    case "conflict": return msg("目录不安全、同名或有本地修改，已保留原内容");
  }
}

function skillError(error: unknown): string {
  if (error && typeof error === "object" && "message" in error) return String(error.message);
  return typeof error === "string" ? error : msg("无法访问技能目录");
}

function SkillTarget({
  skill,
  host,
  label,
  highlighted = false,
  compact = false,
}: {
  skill: BuiltinSkillId;
  host: SkillTargetHost;
  label: string;
  highlighted?: boolean;
  compact?: boolean;
}) {
  const [info, setInfo] = useState<SkillInstallation>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    const req =
      skill === "antigravity-subagent" && (host === "claude" || host === "codex")
        ? bridge.antigravitySkill(host, "status")
        : bridge.builtinSkill(skill, host, "status");
    void req.then(
      (result) => {
        if (!active) return;
        setInfo(result);
        if (skill === "helm-automation") {
          useAutomations.getState().setSkillStatus(host, result);
        }
      },
      (err) => {
        if (active) setError(skillError(err));
      },
    );
    return () => {
      active = false;
    };
  }, [skill, host]);

  const apply = async (action: "install" | "uninstall" | "status") => {
    setBusy(true);
    setError("");
    try {
      const next =
        skill === "antigravity-subagent" && (host === "claude" || host === "codex")
          ? await bridge.antigravitySkill(host, action)
          : await bridge.builtinSkill(skill, host, action);
      setInfo(next);
      if (skill === "helm-automation") {
        useAutomations.getState().setSkillStatus(host, next);
      }
      if (action !== "status") {
        void useApp.getState().refreshExtensions();
        if (skill === "helm-automation") {
          void useAutomations.getState().refreshSkills();
        }
      }
    } catch (err) {
      setError(skillError(err));
    } finally {
      setBusy(false);
    }
  };

  const installed = info?.state === "installed" || info?.state === "updateAvailable";
  return (
    <div
      className={`flex flex-wrap items-center gap-x-4 gap-y-2 py-3 ${
        highlighted ? "-mx-2 rounded-lg bg-hover px-2" : ""
      }`}
    >
      <div className="min-w-[min(100%,12rem)] flex-1" title={compact ? info?.path : undefined}>
        <div className={`flex flex-wrap items-center gap-2 text-ink ${compact ? "text-ui" : "text-ui-sm"}`}>
          <HarnessIcon id={host} size={15} />
          <span className="font-medium">{label}</span>
          <span
            role="status"
            className={`inline-flex items-center gap-1.5 text-ui-xs ${
              installed ? "text-ok" : "text-muted"
            }`}
          >
            {installed && <span className="h-1.5 w-1.5 rounded-full bg-ok" aria-hidden="true" />}
            {busy ? msg("处理中…") : info ? statusLabel(info.state) : !error && msg("检测中…")}
          </span>
        </div>
        {info && (!compact || info.state === "conflict") && (
          <div className="mt-0.5 select-text break-all font-mono text-code-sm text-subtle">
            {info.path}
          </div>
        )}
        {error && (
          <div role="alert" className="mt-1 break-all text-ui-xs text-danger">
            {error}
          </div>
        )}
      </div>
      <div className="flex items-center gap-1.5 text-ui-xs">
        {installed && (
          <button
            type="button"
            disabled={busy}
            aria-label={msg("卸载 {label} 技能", { label })}
            onClick={() => void apply("uninstall")}
            className="rounded-lg px-2.5 py-1.5 text-muted transition-colors hover:bg-hover hover:text-danger"
          >
            {msg("卸载")}
          </button>
        )}
        {(info?.state === "missing" || info?.state === "updateAvailable") && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void apply("install")}
            aria-label={
              installed
                ? msg("更新 {label} 技能", { label })
                : msg("安装 {label} 技能", { label })
            }
            className={compact
              ? highlighted ? "automation-primary" : "automation-action text-blue"
              : "rounded-lg border border-line-default bg-canvas px-3 py-1.5 font-medium text-ink transition-colors hover:border-line-strong hover:bg-hover disabled:opacity-50"}
          >
            {installed ? msg("更新") : msg("安装")}
          </button>
        )}
        {(error || info?.state === "conflict") && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void apply("status")}
            className="rounded-lg px-2.5 py-1.5 text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            {msg("重新检测")}
          </button>
        )}
      </div>
    </div>
  );
}

const antigravitySources = {
  "SKILL.md": () => import("../../skills/antigravity-subagent/SKILL.md?raw"),
  "references/models.md": () => import("../../skills/antigravity-subagent/references/models.md?raw"),
  "scripts/agy-runner.mjs": () => import("../../skills/antigravity-subagent/scripts/agy-runner.mjs?raw"),
};

const automationSources = {
  "SKILL.md": () => import("../../skills/helm-automation/SKILL.md?raw"),
  "scripts/helm-automation.mjs": () => import("../../skills/helm-automation/scripts/helm-automation.mjs?raw"),
};

function SkillSource({
  file,
  loader,
}: {
  file: string;
  loader: () => Promise<{ default: string }>;
}) {
  const [source, setSource] = useState("");
  const [failed, setFailed] = useState(false);
  return (
    <details
      onToggle={(e) => {
        if (e.currentTarget.open && !source && !failed) {
          void loader().then(
            (module) => setSource(module.default),
            () => setFailed(true),
          );
        }
      }}
    >
      <summary className="cursor-pointer font-mono text-ui-xs text-muted hover:text-ink">
        {file}
      </summary>
      <pre className="my-2 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line bg-code-block p-3 font-mono text-ui-xs text-ink">
        {failed ? msg("无法读取内置文件") : source}
      </pre>
    </details>
  );
}

export function AutomationSkillCard({
  highlightHost,
  embedded = false,
}: {
  highlightHost?: SkillTargetHost | null;
  embedded?: boolean;
}) {
  const target = AUTOMATION_SKILL_HOSTS.find(({ id }) => id === highlightHost);
  return (
    <section
      className={
        embedded
          ? "divide-y divide-line/70"
          : "helm-card divide-y divide-line/70 px-4"
      }
    >
      <div className={embedded ? "space-y-2 pb-3.5" : "space-y-2 py-4"}>
        {!embedded && (
          <h3 className="setting-label flex items-center gap-2 text-ink">
            <IconTerminal size={16} className="text-muted" />
            Helm Automation
          </h3>
        )}
        <p className={embedded ? "text-ui text-ink" : "setting-note"}>
          {target
            ? msg("为 {host} 安装 Helm Automation 后即可继续。", { host: target.label })
            : msg("在对话中创建和修改脚本，审阅后手动运行。")}
        </p>
        <details className="text-ui-sm text-ink">
          <summary className="cursor-pointer text-ui-xs text-muted hover:text-ink">
            {msg("使用说明与源码")}
          </summary>
          <div className="mt-3 space-y-2 text-ui-xs text-muted">
            <p>
              {msg("安装 Helm Automation 后，在对话中描述脚本。新脚本会出现在「自动化」中，审阅后才能运行。")}
            </p>
            <p>
              {msg("技能只会读取项目配置并写入自动化定义文件（默认仅保存在本机应用数据目录，不污染 Git 仓库），不会提供运行接口，也不会读取历史运行输出。")}
            </p>
            {(Object.keys(automationSources) as (keyof typeof automationSources)[]).map((file) => (
              <SkillSource key={file} file={file} loader={automationSources[file]} />
            ))}
          </div>
        </details>
      </div>
      {AUTOMATION_SKILL_HOSTS.map((host) => (
        <SkillTarget
          key={host.id}
          skill="helm-automation"
          host={host.id}
          label={host.label}
          compact={embedded}
          highlighted={highlightHost === host.id}
        />
      ))}
    </section>
  );
}

function RouterSkill({ path }: { path: string }) {
  const busy = useRouter((s) => !!s.busy);
  const [result, setResult] = useState<{ files: string[]; applied: boolean }>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState<"check" | "update">();

  async function refresh(apply: boolean) {
    setPending(apply ? "update" : "check");
    setError("");
    try {
      const { updates } = await checkRouterConfig(apply);
      setResult({ files: updates, applied: apply });
    } catch (err) {
      setResult(undefined);
      setError(skillError(err));
    } finally {
      setPending(undefined);
    }
  }

  useEffect(() => {
    if (path && !busy) void refresh(false);
  }, [path, busy]);

  const available = !!result?.files.length && !result.applied;
  const status = pending === "update" ? msg("更新中…") : pending ? msg("检测中…")
    : !result ? "" : !result.files.length ? msg("当前已是最新版本")
    : available ? msg("可更新") : msg("已更新");

  return (
    <section className="helm-card flex flex-wrap items-center gap-3 px-4 py-4">
      <div className="min-w-[min(100%,12rem)] flex-1 space-y-1.5">
        <h3 className="setting-label flex flex-wrap items-center gap-2 text-ink">
          <IconRouter size={16} className="text-muted" />
          Helm Router
          <span role="status" className={`text-ui-xs ${available || pending ? "text-muted" : "text-ok"}`}>{status}</span>
        </h3>
        <p className="setting-note">
          {msg("使用 Router 前自动更新专属工作区的技能、MCP、钩子和代理配置。保留本地修改。")}
        </p>
        {path && <div className="select-text break-all font-mono text-code-sm text-subtle">{path}</div>}
        {!pending && result?.files.map((file) => (
          <div key={file} className="break-all font-mono text-code-sm text-muted">{file}</div>
        ))}
        {error && <div role="alert" className="select-text break-all text-ui-xs text-danger">{error}</div>}
      </div>
      <button
        type="button"
        disabled={busy || !!pending}
        title={busy ? msg("Router 正在回复，完成后可修改") : undefined}
        onClick={() => {
          if (path) void refresh(available);
          else useRouter.setState({ setup: true });
        }}
        className="rounded-lg px-2.5 py-1.5 text-ui-sm text-blue transition-colors hover:bg-hover disabled:opacity-50"
      >
        {!path ? msg("设置工作区") : available ? msg("更新") : msg("检查更新")}
      </button>
    </section>
  );
}

export function BuiltinSkills() {
  const routerPath = useRouter((s) => s.prefs.path);
  return (
    <div className="space-y-4">
      <section className="helm-card divide-y divide-line/70 px-4">
        <div className="space-y-2 py-4">
          <h3 className="setting-label flex items-center gap-2 text-ink">
            <HarnessIcon id="antigravity" size={18} />
            Antigravity Subagent
          </h3>
          <p className="setting-note">
            {msg("授权后，Claude 或 Codex 可把当前任务的一部分交给 Antigravity，支持并行执行和继续追问。点击聊天中的子智能体卡片可查看委派消息、执行过程和回复。")}
          </p>
          <p className="setting-note">
            {msg("建议使用 Node.js 20.3 以上版本，并先登录 agy。委派内容会发送给 Antigravity 并使用其额度。在 Helm 的 Claude 主会话中开启全放行后，子代理也会自动批准工具调用。")}
          </p>
          <details className="text-ui-sm text-ink">
            <summary className="cursor-pointer text-muted hover:text-ink">{msg("使用说明与源码")}</summary>
            <div className="mt-3 space-y-2">
              <p>
                {msg("安装到对应的用户级技能目录后，在新会话中说明希望委派的工作。可以说「请让 Antigravity 独立审查这次改动，只分析，列出需要验证的风险」。")}
              </p>
              <p>
                {msg("常规编码默认使用 High，简单分析使用 Medium，复杂调试和架构设计优先使用模型支持的最高档。也可以明确指定模型和推理强度。")}
              </p>
              <p>
                {msg("主代理须独立复核每次委派的结果。发现问题时，可在原会话里要求子代理修正，再次验证。Helm 在本机保存脱敏后的委派消息、工具名称、公开进度和结果摘要。过长的消息会截断，请勿在任务中包含密钥等敏感信息。主代理只接收精简结果。安装不会添加 Hook，卸载后保留会话历史。")}
              </p>
              {(Object.keys(antigravitySources) as (keyof typeof antigravitySources)[]).map((file) => (
                <SkillSource key={file} file={file} loader={antigravitySources[file]} />
              ))}
            </div>
          </details>
        </div>
        <SkillTarget skill="antigravity-subagent" host="claude" label="Claude Code" />
        <SkillTarget skill="antigravity-subagent" host="codex" label="Codex" />
      </section>
      <AutomationSkillCard />
      <RouterSkill key={routerPath} path={routerPath} />
    </div>
  );
}
