export interface EffortTiers {
  basic: boolean;
  xhigh: boolean;
  max: boolean;
}

export type ParsedCapabilities =
  | { kind: "tiers"; tiers: EffortTiers }
  | { kind: "custom"; raw: string };

const EMPTY_TIERS: EffortTiers = { basic: false, xhigh: false, max: false };
const KNOWN_TOKENS = new Set(["effort", "xhigh_effort", "max_effort"]);

/** Parse `CLAUDE_CODE_MODEL_CAPABILITIES` into standard effort tiers or mark as custom rule. */
export function parseCapabilities(raw: string | null | undefined): ParsedCapabilities {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) {
    return { kind: "tiers", tiers: { ...EMPTY_TIERS } };
  }
  if (trimmed.includes("=") || trimmed.includes(";")) {
    return { kind: "custom", raw: trimmed };
  }
  const tokens = trimmed
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (tokens.length === 0 || tokens.some((token) => !KNOWN_TOKENS.has(token))) {
    return { kind: "custom", raw: trimmed };
  }
  const basic = tokens.includes("effort");
  const xhigh = tokens.includes("xhigh_effort");
  const max = tokens.includes("max_effort");
  if ((xhigh || max) && !basic) {
    return { kind: "custom", raw: trimmed };
  }
  return { kind: "tiers", tiers: { basic, xhigh, max } };
}

/** Serialize checked thinking tiers back into `CLAUDE_CODE_MODEL_CAPABILITIES` syntax. */
export function serializeEffortTiers(tiers: EffortTiers): string {
  if (!tiers.basic && !tiers.xhigh && !tiers.max) {
    return "";
  }
  const parts = ["effort"];
  if (tiers.xhigh) parts.push("xhigh_effort");
  if (tiers.max) parts.push("max_effort");
  return parts.join(",");
}

/** Toggle one thinking tier pill while keeping `basic` implied by `xhigh`/`max`. */
export function toggleEffortTier(current: EffortTiers, tier: keyof EffortTiers): EffortTiers {
  if (tier === "basic") {
    return current.basic
      ? { basic: false, xhigh: false, max: false }
      : { basic: true, xhigh: false, max: false };
  }
  const nextVal = !current[tier];
  return {
    ...current,
    basic: nextVal ? true : current.basic,
    [tier]: nextVal,
  };
}

/** Extract recognized standard effort tiers when converting a custom string back to pill mode. */
export function extractKnownTiers(raw: string): EffortTiers {
  const segments = raw.split(";");
  let basic = false;
  let xhigh = false;
  let max = false;

  for (const segment of segments) {
    const eq = segment.indexOf("=");
    const capList = eq === -1 ? segment : segment.slice(eq + 1);
    for (const part of capList.split(",")) {
      const token = part.trim();
      if (!token || token.startsWith("-")) continue;
      if (token === "effort") basic = true;
      else if (token === "xhigh_effort") xhigh = true;
      else if (token === "max_effort") max = true;
    }
  }

  if (xhigh || max) basic = true;
  return { basic, xhigh, max };
}
