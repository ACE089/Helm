import { confirm } from "@tauri-apps/plugin-dialog";
import type { AcpConfigOption, CodexThread, HarnessModelCapability, SessionSummary } from "./bridge/types";

export async function confirmCodexRevert() {
  const message = "将从 Codex 会话历史中移除这轮对话及后续所有轮次，并把提问放回输入框。文件改动会保留。";
  if (!("__TAURI_INTERNALS__" in window)) return window.confirm(message);
  return confirm(message, { title: "撤回这轮及后续对话？", kind: "warning", okLabel: "撤回", cancelLabel: "取消" });
}

export async function confirmCodexFullAccess(asDefault: boolean): Promise<boolean> {
  const message = asDefault
    ? "将完全访问权限设为默认值？后续 Codex 会话可不受限制地访问互联网和电脑上的任何文件。"
    : "允许 Codex 不受限制地访问互联网和电脑上的任何文件？此设置仅对本次会话生效。";
  if (!("__TAURI_INTERNALS__" in window)) return window.confirm(message);
  return confirm(message, { title: "完全访问权限", kind: "warning", okLabel: "允许", cancelLabel: "取消" });
}

export const codexMode: AcpConfigOption = {
  id: "mode", name: "权限", currentValue: "review",
  options: [
    { value: "ask", name: "请求批准", description: "编辑外部文件和使用互联网时询问" },
    { value: "review", name: "帮我批准", description: "由 Codex 自动审查，仅在需要时询问" },
    { value: "full", name: "完全访问权限", description: "可不受限制地访问互联网和你电脑上的任何文件" },
    { value: "custom", name: "自定义 (config.toml)", description: "使用 config.toml 中定义的权限" },
  ],
};

export const codexCollaboration: AcpConfigOption = {
  id: "collaboration", name: "协作模式", currentValue: "default",
  options: [
    { value: "default", name: "默认", description: "直接处理任务" },
    { value: "plan", name: "规划", description: "先澄清需求并制订计划" },
  ],
};

export function codexOptions(models: HarnessModelCapability[]): AcpConfigOption[] {
  if (!models.length) return [codexMode, codexCollaboration];
  return [
    codexMode,
    { id: "model", name: "模型", currentValue: models[0].id, options: models.map(m => ({ value: m.id, name: m.name })) },
    { id: "thought_level", name: "推理强度", currentValue: models[0].defaultEffort ?? "", options: models[0].thoughtLevels.map(value => ({ value, name: value })) },
    codexCollaboration,
  ];
}

const key = "helm.codex.thread-ids";
export function codexIds(): string[] {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(data) ? data.filter((id) => typeof id === "string" && id) : [];
  } catch { return []; }
}

export function linkCodex(ids: string[]) {
  localStorage.setItem(key, JSON.stringify([...new Set([...codexIds(), ...ids])]));
}

export function unlinkCodex(id: string) {
  localStorage.setItem(key, JSON.stringify(codexIds().filter(other => other !== id)));
}

export function codexSummary(thread: CodexThread): SessionSummary {
  return {
    harness: "codex", id: thread.id, path: "", cwd: thread.cwd,
    projectName: thread.cwd.split("/").filter(Boolean).at(-1) ?? thread.cwd,
    title: thread.title || "新会话", modifiedAtMs: thread.modifiedAtMs,
  };
}

export function mergeCodex(sessions: SessionSummary[], threads: CodexThread[]): SessionSummary[] {
  const linked = new Set(codexIds());
  const rows = new Map(threads.filter(t => linked.has(t.id)).map(t => [t.id, codexSummary(t)]));
  return [...sessions.filter(s => s.harness !== "codex" || (linked.has(s.id) && !rows.has(s.id))), ...rows.values()];
}
