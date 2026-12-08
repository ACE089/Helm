import type { AcpConfigOption } from "./bridge/types";

export type HarnessId = "claude" | "antigravity";

export const HARNESSES: { id: HarnessId; label: string; protocol: "claude" | "acp" }[] = [
  { id: "claude", label: "Claude", protocol: "claude" },
  { id: "antigravity", label: "Antigravity", protocol: "acp" },
];

export function harnessLabel(id: HarnessId): string {
  return HARNESSES.find((harness) => harness.id === id)?.label ?? id;
}

export function isAcp(id: HarnessId): boolean {
  return id === "antigravity";
}

export function acpOptionValueLabel(option: AcpConfigOption, value: string): string {
  const labels: Record<string, Record<string, string>> = {
    mode: { default: "询问", "accept-edits": "自动接受编辑", auto: "自动", plan: "计划" },
    thought_level: { low: "低", medium: "中", high: "高", xhigh: "超高", max: "最大" },
  };
  return labels[option.category ?? option.id]?.[value] ??
    option.options.find((item) => item.value === value)?.name ?? value;
}

export function acpOptionLabel(option: AcpConfigOption): string {
  return ({ mode: "模式", model: "模型", thought_level: "思考强度" } as Record<string, string>)[option.category ?? option.id] ?? option.name;
}
