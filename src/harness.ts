import type { AcpConfigOption, PluginInfo } from "./bridge/types";

import builtinSpecs from "./harnesses.json";

export type BuiltinHarnessId = keyof typeof builtinSpecs;
export type PluginId = `plugin.${string}`;
export type HarnessId = BuiltinHarnessId | PluginId;

export const capabilityLabels = {
  "session.list": "会话列表", "session.resume": "恢复会话", "session.fork": "末尾分叉",
  "session.forkAt": "中途分叉", "chat.side": "侧边会话", "chat.compact": "压缩上下文",
  "chat.subagents": "子智能体", "chat.plan": "计划进度", "chat.questions": "结构化提问", "chat.usage": "本轮用量", "usage.history": "用量历史", "model.switch": "切换模型", "chat.images": "图片",
  "chat.files": "文件引用", "chat.steer": "插入追问", "router": "Router", "quota": "额度", "updates": "更新检测",
} as const;
type Capability = keyof typeof capabilityLabels;
interface Harness {
  id: HarnessId;
  label: string;
  protocol: "claude" | "acp" | "app-server";
  capabilities: readonly string[];
}

export const BUILTINS = (Object.keys(builtinSpecs) as BuiltinHarnessId[]).map(id => {
  const spec = builtinSpecs[id];
  return { id, label: spec.name, protocol: spec.protocol as Harness["protocol"], capabilities: spec.capabilities };
});

export let HARNESSES: readonly Harness[] = BUILTINS;
let plugins: readonly PluginInfo[] = [];

export function registerPlugins(rows: readonly PluginInfo[]) {
  plugins = rows;
  HARNESSES = [...BUILTINS, ...rows.filter(p => p.enabled && p.status === "ready" && isPluginId(p.id))
    .map(p => ({ id: p.id, label: p.name, protocol: "acp" as const, capabilities: p.capabilities }))];
}

export function hasCapability(id: HarnessId, capability: Capability): boolean {
  const caps = HARNESSES.find(h => h.id === id)?.capabilities;
  if (!caps?.includes(capability)) return false;
  if (!isPluginId(id)) return true;
  // Host-only operations never become available through a manifest declaration.
  if (["router", "chat.steer"].includes(capability)) return false;
  if (["session.list", "session.fork", "chat.side", "session.forkAt"].includes(capability)
      && !caps.includes("session.resume")) return false;
  return !["chat.side", "session.forkAt"].includes(capability) || caps.includes("session.fork");
}

export function harnessLabel(id: HarnessId): string {
  return HARNESSES.find(h => h.id === id)?.label ?? plugins.find(p => p.id === id)?.name ?? id;
}

export function supportsCompact(id: HarnessId, commands: readonly { name: string }[] = []) {
  return hasCapability(id, "chat.compact") || (id === "antigravity" &&
    commands.some(c => c.name.replace(/^\//, "") === "compact"));
}

export function supportsUsage(id: HarnessId, commands: readonly { name: string }[] = []) {
  return id === "antigravity" &&
    commands.some(c => c.name.replace(/^\//, "").toLowerCase() === "usage");
}

export const ACP_TURBO_MODE = "bypass";

export function isPluginId(value: unknown): value is PluginId {
  return typeof value === "string" && /^plugin\.[a-z0-9][a-z0-9_-]{0,95}$/.test(value);
}

export function isHarnessId(value: unknown): value is HarnessId {
  return isPluginId(value) || BUILTINS.some(h => h.id === value);
}

export function isExternalAcp(id: string): id is "pi" | "opencode" | PluginId {
  return id === "pi" || id === "opencode" || isPluginId(id);
}

export function removesLocally(id: HarnessId) {
  return id === "codex" || isExternalAcp(id);
}

export function isAcp(id: HarnessId): boolean {
  return id === "codex" || id === "antigravity" || isExternalAcp(id);
}

// Native IDs are only unique inside a single plugin. Keep the namespace in
// sidebar keys, aliases, checkpoints and task history, never on the ACP wire.
export function sessionKeyFor(id: HarnessId, nativeId: string) {
  return isPluginId(id) ? id + ":" + nativeId : nativeId;
}

export function nativeSessionId(id: HarnessId, key: string) {
  return isPluginId(id) && key.startsWith(id + ":") ? key.slice(id.length + 1) : key;
}

export const EFFORT_LABELS: Record<string, string> = {
  none: "关",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "超高",
  max: "最大",
  ultra: "极高",
  persistent: "持续",
};

export function acpOptionValueLabel(option: AcpConfigOption, value: string): string {
  const labels: Record<string, Record<string, string>> = {
    mode: {
      default: "询问",
      "accept-edits": "自动编辑",
      acceptEdits: "自动编辑",
      auto: "自动",
      plan: "计划",
      bypass: "全放行",
      "bypass-permissions": "全放行",
    },
    thought_level: EFFORT_LABELS,
  };
  return labels[option.category ?? option.id]?.[value] ??
    option.options.find((item) => item.value === value)?.name ?? value;
}

export function acpOptionValueDescription(option: AcpConfigOption, value: string): string | undefined {
  const descriptions: Record<string, Record<string, string>> = {
    mode: {
      default: "执行修改或命令前询问确认",
      "accept-edits": "自动允许文件编辑，命令仍需确认",
      acceptEdits: "自动允许文件编辑，命令仍需确认",
      auto: "自动允许编辑与安全命令，不可逆操作前询问",
      plan: "执行任务前先进行只读分析与规划",
      bypass: "自动允许所有工具调用（Turbo），请谨慎使用",
      "bypass-permissions": "自动允许所有工具调用（Turbo），请谨慎使用",
    },
  };
  const mapped = descriptions[option.category ?? option.id]?.[value];
  if (mapped) return mapped;
  return option.options.find((item) => item.value === value)?.description ?? undefined;
}

export function acpOptionLabel(option: AcpConfigOption): string {
  return ({ mode: "模式", model: "模型", thought_level: "思考强度" } as Record<string, string>)[option.category ?? option.id] ?? option.name;
}
