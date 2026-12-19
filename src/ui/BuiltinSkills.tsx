import { useEffect, useState } from "react";
import { bridge, type SkillHost, type SkillInstallation } from "../bridge";
import { useApp } from "../app-store";
import { msg } from "../locale";
import { HarnessIcon } from "./Icons";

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

function SkillTarget({ host }: { host: SkillHost }) {
  const [info, setInfo] = useState<SkillInstallation>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const label = host === "claude" ? "Claude Code" : "Codex";
  useEffect(() => {
    let active = true;
    void bridge.antigravitySkill(host, "status").then(
      result => { if (active) setInfo(result); },
      err => { if (active) setError(skillError(err)); },
    );
    return () => { active = false; };
  }, [host]);

  const apply = async (action: "install" | "uninstall" | "status") => {
    setBusy(true);
    setError("");
    try {
      setInfo(await bridge.antigravitySkill(host, action));
      if (action !== "status") void useApp.getState().refreshExtensions();
    } catch (err) {
      setError(skillError(err));
    } finally {
      setBusy(false);
    }
  };
  const installed = info?.state === "installed" || info?.state === "updateAvailable";
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 py-4">
      <div className="min-w-[min(100%,12rem)] flex-1">
        <div className="flex flex-wrap items-center gap-2 text-ui-sm text-ink">
          <HarnessIcon id={host} size={16} /> {label}
          <span role="status" className="text-ui-xs text-muted">
            {busy ? msg("处理中…") : info ? statusLabel(info.state) : !error && msg("检测中…")}
          </span>
        </div>
        {info && <div className="setting-note mt-1 select-text break-all">{info.path}</div>}
        {error && <div role="alert" className="mt-1 break-all text-ui-sm text-danger">{error}</div>}
      </div>
      <div className="flex items-center gap-2 text-ui-sm">
        {installed && <button disabled={busy} aria-label={msg("卸载 {label} 技能", { label })} onClick={() => void apply("uninstall")}
          className="rounded-lg px-3 py-1.5 text-muted hover:bg-hover hover:text-danger">{msg("卸载")}</button>}
        {(info?.state === "missing" || info?.state === "updateAvailable") &&
          <button disabled={busy} onClick={() => void apply("install")}
            aria-label={installed ? msg("更新 {label} 技能", { label }) : msg("安装 {label} 技能", { label })}
            className="rounded-lg bg-blue px-3 py-1.5 text-white hover:opacity-90 disabled:opacity-50">
            {installed ? msg("更新") : msg("安装")}
          </button>}
        {(error || info?.state === "conflict") && <button disabled={busy} onClick={() => void apply("status")}
          className="rounded-lg px-3 py-1.5 text-muted hover:bg-hover hover:text-ink">{msg("重新检测")}</button>}
      </div>
    </div>
  );
}

const sources = {
  "SKILL.md": () => import("../../skills/antigravity-subagent/SKILL.md?raw"),
  "references/models.md": () => import("../../skills/antigravity-subagent/references/models.md?raw"),
  "scripts/agy-runner.mjs": () => import("../../skills/antigravity-subagent/scripts/agy-runner.mjs?raw"),
};

function SkillSource({ file }: { file: keyof typeof sources }) {
  const [source, setSource] = useState("");
  const [failed, setFailed] = useState(false);
  return <details onToggle={e => {
    if (e.currentTarget.open && !source && !failed) {
      void sources[file]().then(module => setSource(module.default), () => setFailed(true));
    }
  }}>
    <summary className="cursor-pointer text-ui-xs text-muted hover:text-ink">{file}</summary>
    <pre className="my-2 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-canvas p-3 text-ui-xs text-ink">{failed ? msg("无法读取内置文件") : source}</pre>
  </details>;
}

export function BuiltinSkills() {
  return <section className="helm-card divide-y divide-line/70 px-4">
    <div className="space-y-2 py-4">
      <h3 className="setting-label flex items-center gap-2 text-ink">
        <HarnessIcon id="antigravity" size={18} />Antigravity Subagent
      </h3>
      <p className="setting-note">{msg("授权后，Claude 或 Codex 可把当前任务的一部分交给 Antigravity，支持并行执行和继续追问。点击聊天中的子智能体卡片可查看委派消息、执行过程和回复。")}</p>
      <p className="setting-note">{msg("建议使用 Node.js 20.3 以上版本，并先登录 agy。委派内容会发送给 Antigravity 并使用其额度。在 Helm 的 Claude 主会话中开启全放行后，子代理也会自动批准工具调用。")}</p>
      <details className="text-ui-sm text-ink">
        <summary className="cursor-pointer text-muted hover:text-ink">{msg("使用说明与源码")}</summary>
        <div className="mt-3 space-y-2">
          <p>{msg("安装到对应的用户级技能目录后，在新会话中说明希望委派的工作。可以说「请让 Antigravity 独立审查这次改动，只分析，列出需要验证的风险」。")}</p>
          <p>{msg("常规编码默认使用 High，简单分析使用 Medium，复杂调试和架构设计优先使用模型支持的最高档。也可以明确指定模型和推理强度。")}</p>
          <p>{msg("主代理须独立复核每次委派的结果。发现问题时，可在原会话里要求子代理修正，再次验证。Helm 在本机保存脱敏后的委派消息、工具名称、公开进度和结果摘要。过长的消息会截断，请勿在任务中包含密钥等敏感信息。主代理只接收精简结果。安装不会添加 Hook，卸载后保留会话历史。")}</p>
          {(Object.keys(sources) as (keyof typeof sources)[]).map(file => <SkillSource key={file} file={file} />)}
        </div>
      </details>
    </div>
    <SkillTarget host="claude" />
    <SkillTarget host="codex" />
  </section>;
}
