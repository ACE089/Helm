import type { AcpConfigOption, PluginInfo } from "./bridge/types";
import { msg } from "./locale";

import builtinSpecs from "./harnesses.json";

export type BuiltinHarnessId = keyof typeof builtinSpecs;
export type PluginId = `plugin.${string}`;
export type HarnessId = BuiltinHarnessId | PluginId;

export const capabilityLabels = {
  get "session.list"() { return msg("会话列表"); },
  get "session.resume"() { return msg("恢复会话"); },
  get "session.fork"() { return msg("末尾分叉"); },
  get "session.forkAt"() { return msg("中途分叉"); },
  get "chat.side"() { return msg("侧边会话"); },
  get "chat.compact"() { return msg("压缩上下文"); },
  get "chat.subagents"() { return msg("子智能体"); },
  get "chat.plan"() { return msg("计划进度"); },
  get "chat.questions"() { return msg("结构化提问"); },
  get "chat.usage"() { return msg("本轮用量"); },
  get "usage.history"() { return msg("用量历史"); },
  get "model.switch"() { return msg("切换模型"); },
  get "chat.images"() { return msg("图片"); },
  get "chat.files"() { return msg("文件引用"); },
  get "chat.steer"() { return msg("插入追问"); },
  router: "Router",
  get "quota"() { return msg("额度"); },
  get "updates"() { return msg("更新检测"); },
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
  return (id === "antigravity" || id === "kimi") &&
    commands.some(c => c.name.replace(/^\//, "").toLowerCase() === "usage");
}

export const ACP_TURBO_MODE = "bypass";
export const KIMI_MODE_ORDER: readonly string[] = ["default", "plan", "yolo", "auto"];

export function fallbackAcpMode(harness: HarnessId, defaultMode?: string): AcpConfigOption | undefined {
  const modes = harness === "kimi" ? KIMI_MODE_ORDER
    : harness === "antigravity" ? ["default", "accept-edits", "auto", "plan"]
      : undefined;
  if (!modes) return undefined;
  return {
    id: "mode",
    name: msg("模式"),
    category: "mode",
    type: "select",
    currentValue: defaultMode ?? "",
    options: modes.map((value) => ({ value, name: modeLabel(harness, value) ?? value })),
  };
}

export function isPluginId(value: unknown): value is PluginId {
  return typeof value === "string" && /^plugin\.[a-z0-9][a-z0-9_-]{0,95}$/.test(value);
}

export function isHarnessId(value: unknown): value is HarnessId {
  return isPluginId(value) || BUILTINS.some(h => h.id === value);
}

export function isExternalAcp(id: string): id is "pi" | "opencode" | "kimi" | PluginId {
  return id === "pi" || id === "opencode" || id === "kimi" || isPluginId(id);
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

export function formatSessionIdForCopy(id: HarnessId, sessionId: string): string {
  const raw = nativeSessionId(id, sessionId).trim();
  if (!raw) return "";
  const prefix = id === "kimi" ? "kimi-code" : id;
  return `${prefix}-session:${raw}`;
}

export function harnessInstallHint(message: string): string {
  switch (message) {
    case "未找到 Claude Code CLI":
      return msg("未找到 Claude Code CLI");
    case "未找到 codex，请先安装 Codex CLI 并运行 codex login":
      return msg("未找到 codex，请先安装 Codex CLI 并运行 codex login");
    case "未找到 agy，请先安装 Antigravity CLI 并完成登录":
      return msg("未找到 agy，请先安装 Antigravity CLI 并完成登录");
    case "请安装 Pi CLI 和 pi-acp 适配器，并在 pi 中完成登录":
      return msg("请安装 Pi CLI 和 pi-acp 适配器，并在 pi 中完成登录");
    case "请安装 Kimi Code CLI 并运行 kimi login":
      return msg("请安装 Kimi Code CLI 并运行 kimi login");
    case "请安装 OpenCode CLI 并运行 opencode auth login":
      return msg("请安装 OpenCode CLI 并运行 opencode auth login");
    default:
      return message;
  }
}

export const EFFORT_LABELS: Record<string, string> = {
  get off() { return msg("关"); },
  get none() { return msg("关"); },
  get low() { return msg("低"); },
  get medium() { return msg("中"); },
  get high() { return msg("高"); },
  get xhigh() { return msg("超高"); },
  get max() { return msg("最大"); },
  get ultra() { return msg("极高"); },
  get persistent() { return msg("持续"); },
};

function modeLabel(harness: HarnessId, value: string): string | undefined {
  if (harness === "kimi") {
    switch (value) {
      case "manual":
      case "default": return msg("询问");
      case "plan": return msg("计划");
      case "yolo": return msg("按需询问");
      case "auto": return msg("全放行");
    }
  }
  if (harness === "antigravity") {
    switch (value) {
      case "default": return msg("询问");
      case "accept-edits":
      case "acceptEdits": return msg("自动编辑");
      case "auto": return msg("自动");
      case "plan": return msg("计划");
      case "bypass":
      case "bypass-permissions": return msg("全放行");
    }
  }
}

export function acpOptionValueLabel(option: AcpConfigOption, value: string, harness?: HarnessId): string {
  const category = option.category ?? option.id;
  if (category === "thought_level") {
    return EFFORT_LABELS[value] ?? option.options.find((item) => item.value === value)?.name ?? value;
  }
  if (category === "mode" && harness) {
    if (!value) return msg("跟随 CLI");
    return modeLabel(harness, value) ?? option.options.find((item) => item.value === value)?.name ?? value;
  }
  return option.options.find((item) => item.value === value)?.name ?? value;
}

export function acpOptionValueDescription(option: AcpConfigOption, value: string, harness: HarnessId): string | undefined {
  const isMode = (option.category ?? option.id) === "mode";
  if (isMode && harness === "kimi") {
    switch (value) {
      case "manual":
      case "default": return msg("执行修改或命令前询问确认");
      case "plan": return msg("先进行只读分析与规划，确认计划后再执行");
      case "yolo": return msg("常规操作自动放行，敏感操作仍需确认。旧版可能也会放行敏感操作。");
      case "auto": return msg("敏感操作也自动放行，执行计划仍需确认。请谨慎使用。");
    }
  }
  if (isMode && harness === "antigravity") {
    switch (value) {
      case "default": return msg("执行修改或命令前询问确认");
      case "accept-edits":
      case "acceptEdits": return msg("自动允许文件编辑，命令仍需确认");
      case "auto": return msg("自动允许编辑与安全命令，不可逆操作前询问");
      case "plan": return msg("执行任务前先进行只读分析与规划");
      case "bypass":
      case "bypass-permissions": return msg("自动允许所有工具调用（Turbo），请谨慎使用");
    }
  }
  return option.options.find((item) => item.value === value)?.description ?? undefined;
}

export function acpOptionLabel(option: AcpConfigOption, harness?: HarnessId): string {
  switch (option.category ?? option.id) {
    case "mode": return harness === "opencode" ? msg("智能体") : msg("模式");
    case "model": return msg("模型");
    case "thought_level": return msg("思考强度");
    default: return option.name;
  }
}
