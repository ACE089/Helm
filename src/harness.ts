import type { AcpConfigOption } from "./bridge/types";

export type HarnessId = "claude" | "antigravity" | "codex";

export const HARNESSES: { id: HarnessId; label: string; protocol: "claude" | "acp" | "app-server" }[] = [
  { id: "claude", label: "Claude", protocol: "claude" },
  { id: "codex", label: "Codex", protocol: "app-server" },
  { id: "antigravity", label: "Antigravity", protocol: "acp" },
];

export function harnessLabel(id: HarnessId): string {
  return HARNESSES.find((harness) => harness.id === id)?.label ?? id;
}

export const ACP_TURBO_MODE = "bypass";

// Both backends use the same normalized ACP events and bridge commands in Helm.
export function isAcp(id: HarnessId): boolean {
  return id === "antigravity" || id === "codex";
}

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
    thought_level: { low: "低", medium: "中", high: "高", xhigh: "超高", max: "最大", ultra: "极高" },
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
