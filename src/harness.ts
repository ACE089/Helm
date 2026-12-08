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
