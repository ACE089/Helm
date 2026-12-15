export type UiLanguage = "en" | "zh-CN";

export function uiLanguage(tag: string | undefined = globalThis.navigator?.language): UiLanguage {
  const normalized = (tag ?? "").toLowerCase();
  return normalized === "en" || normalized.startsWith("en-") ? "en" : "zh-CN";
}

const zh = {
  planSteps: "{done}/{total} 步",
  planTitle: "执行计划",
  pending: "待处理",
  completed: "已完成",
  in_progress: "进行中",
  cancelled: "已取消",
  unfinished: "未完成",
  greetingMorning: "早上好，接下来想做什么？",
  greetingAfternoon: "下午好，接下来想做什么？",
  greetingEvening: "晚上好，接下来想做什么？",
  greetingNight: "夜深了，接下来想做什么？",
  chooserLabel: "选择运行环境",
  statusDetected: "已检测",
  statusNeedsCheck: "需检查",
  statusUnconfirmed: "未确认",
  statusDetecting: "检测中",
  statusMissing: "未安装",
  rescan: "重新检测",
  rescanning: "检测中…",
  missingTitle: "未检测到 {label}，请安装 {command}",
  installHint: "{label} 未安装：请安装 {command} 命令后重新检测，",
  viewSettings: "查看 {label} 设置",
  claudeSwitching: "正在切换 Claude 运行环境",
  claudeCliMissing: "未检测到 Claude Code CLI，请先安装 claude",
  claudeCliDetecting: "正在检测本机 Claude Code CLI",
  claudeInitializing: "正在初始化 Claude 运行环境",
  guardChecking: "正在检查 ClaudeGuard 状态",
  guardUnavailable: "ClaudeGuard 暂不可用",
  guardProxyIncomplete: "ClaudeGuard 未提供完整的代理环境，请重启 ClaudeGuard 后重试",
  guardPaused: "ClaudeGuard 已手动暂停外网，请在 ClaudeGuard 中恢复",
  guardSetupRequired: "ClaudeGuard 尚未完成出口设置，请打开 ClaudeGuard 选择出口节点",
  guardCoreOffline: "ClaudeGuard 独立核心未运行{detail}",
  guardExitFailed: "ClaudeGuard 出口校验未通过{detail}",
  guardGateClosed: "Guard 闸门未开放{detail}",
  acpMissing: "未检测到 {label} CLI，请安装 {command} 后点击重新检测",
} as const;

export type MessageKey = keyof typeof zh;

const en: Partial<Record<MessageKey, string>> = {
  planSteps: "{done}/{total} steps",
  planTitle: "Plan",
  pending: "Pending",
  completed: "Completed",
  in_progress: "In progress",
  cancelled: "Cancelled",
  unfinished: "Unfinished",
  greetingMorning: "Good morning. What would you like to do next?",
  greetingAfternoon: "Good afternoon. What would you like to do next?",
  greetingEvening: "Good evening. What would you like to do next?",
  greetingNight: "It's late. What would you like to do next?",
  chooserLabel: "Choose a runtime",
  statusDetected: "Detected",
  statusNeedsCheck: "Needs attention",
  statusUnconfirmed: "Unconfirmed",
  statusDetecting: "Detecting",
  statusMissing: "Not installed",
  rescan: "Detect again",
  rescanning: "Detecting…",
  missingTitle: "{label} was not found. Install {command}.",
  installHint: "{label} is not installed. Install the {command} command and detect again. ",
  viewSettings: "Open {label} settings",
  claudeSwitching: "Switching the Claude runtime",
  claudeCliMissing: "Claude Code CLI was not found. Install claude first.",
  claudeCliDetecting: "Detecting the local Claude Code CLI",
  claudeInitializing: "Initializing the Claude runtime",
  guardChecking: "Checking ClaudeGuard",
  guardUnavailable: "ClaudeGuard is unavailable",
  guardProxyIncomplete: "ClaudeGuard did not provide a complete proxy environment. Restart ClaudeGuard and try again.",
  guardPaused: "ClaudeGuard has paused outbound traffic. Resume it in ClaudeGuard.",
  guardSetupRequired: "ClaudeGuard has no exit configured. Open ClaudeGuard and choose an exit node.",
  guardCoreOffline: "The ClaudeGuard core is not running{detail}",
  guardExitFailed: "ClaudeGuard exit verification failed{detail}",
  guardGateClosed: "The Guard gate is closed{detail}",
  acpMissing: "{label} CLI was not found. Install {command}, then detect again.",
};

export function t(key: MessageKey, tag?: string, values?: Record<string, string | number>): string {
  const template = (uiLanguage(tag) === "en" ? en[key] : undefined) ?? zh[key];
  if (!values) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => (Object.hasOwn(values, name) ? String(values[name]) : match));
}
