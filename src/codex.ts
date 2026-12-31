import { confirm } from "@tauri-apps/plugin-dialog";
import type { AcpConfigOption, CodexThread, HarnessModelCapability, SessionSummary } from "./bridge/types";
import { msg } from "./locale";

export async function confirmCodexFullAccess(asDefault: boolean): Promise<boolean> {
  const message = asDefault
    ? msg("将完全访问权限设为默认值？后续 Codex 会话可不受限制地访问互联网和电脑上的任何文件。")
    : msg("允许 Codex 不受限制地访问互联网和电脑上的任何文件？此设置仅对本次会话生效。");
  if (!("__TAURI_INTERNALS__" in window)) return window.confirm(message);
  return confirm(message, { title: msg("完全访问权限"), kind: "warning", okLabel: msg("允许"), cancelLabel: msg("取消") });
}

export const codexMode: AcpConfigOption = {
  id: "mode",
  get name() { return msg("权限"); },
  currentValue: "review",
  get options() {
    return [
      { value: "ask", name: msg("请求批准"), description: msg("编辑外部文件和使用互联网时询问") },
      { value: "review", name: msg("帮我批准"), description: msg("由 Codex 自动审查，仅在需要时询问") },
      { value: "full", name: msg("完全访问权限"), description: msg("可不受限制地访问互联网和你电脑上的任何文件") },
      { value: "custom", name: msg("自定义 (config.toml)"), description: msg("使用 config.toml 中定义的权限") },
    ];
  },
};

export const codexCollaboration: AcpConfigOption = {
  id: "collaboration",
  get name() { return msg("协作模式"); },
  currentValue: "default",
  get options() {
    return [
      { value: "default", name: msg("默认"), description: msg("直接处理任务") },
      { value: "plan", name: msg("规划"), description: msg("先澄清需求并制订计划") },
    ];
  },
};

export function codexOptions(models: HarnessModelCapability[]): AcpConfigOption[] {
  if (!models.length) return [codexMode, codexCollaboration];
  const options: AcpConfigOption[] = [
    codexMode,
    { id: "model", name: msg("模型"), currentValue: models[0].id, options: models.map(m => ({ value: m.id, name: m.name })) },
    { id: "thought_level", name: msg("推理强度"), currentValue: models[0].defaultEffort ?? "", options: models[0].thoughtLevels.map(value => ({ value, name: value })) },
    codexCollaboration,
  ];
  if (models[0].supportsFast) {
    options.push({
      id: "service_tier",
      name: msg("快速模式"),
      category: "service_tier",
      currentValue: "default",
      options: [
        { value: "default", name: msg("标准") },
        { value: "fast", name: msg("快速") },
      ],
    });
  }
  return options;
}

const key = "helm.codex.thread-ids";
export function codexIds(): string[] {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(data) ? data.filter((id) => typeof id === "string" && id) : [];
  } catch { return []; }
}

export function linkCodex(ids: string[]) {
  try { localStorage.setItem(key, JSON.stringify([...new Set([...codexIds(), ...ids])])); } catch { return; }
}

export function unlinkCodex(id: string) {
  try { localStorage.setItem(key, JSON.stringify(codexIds().filter(other => other !== id))); } catch { return; }
}

export function codexSummary(thread: CodexThread): SessionSummary {
  return {
    harness: "codex", id: thread.id, path: "", cwd: thread.cwd,
    projectName: thread.cwd.split("/").filter(Boolean).at(-1) ?? thread.cwd,
    customTitle: thread.customTitle, title: thread.title || msg("新会话"), modifiedAtMs: thread.modifiedAtMs,
  };
}

export function mergeCodex(sessions: SessionSummary[], threads: CodexThread[]): SessionSummary[] {
  const linked = new Set(codexIds());
  const rows = new Map(threads.filter(t => linked.has(t.id)).map(t => [t.id, codexSummary(t)]));
  return [...sessions.filter(s => s.harness !== "codex" || (linked.has(s.id) && !rows.has(s.id))), ...rows.values()];
}
