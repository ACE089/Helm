import type { AcpConfigChoice, AcpConfigOption, HarnessModelCapability } from "../bridge/types";

export type AcpConfigChoiceOption = AcpConfigOption["options"][number];

export const THOUGHT_LEVEL_ORDER = ["none", "low", "medium", "high", "xhigh", "max"] as const;

const THOUGHT_LEVEL_INDEX = new Map<string, number>(
  THOUGHT_LEVEL_ORDER.map((level, index) => [level, index]),
);

const DEFAULT_THOUGHT_NAMES: Record<string, string> = {
  none: "None",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

function normalizeKey(value: string | undefined | null): string {
  return (value ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

export function sortThoughtLevels(levels: readonly string[]): string[] {
  const unique = Array.from(new Set(levels.map((v) => v.trim()).filter(Boolean)));
  return unique.sort((a, b) => {
    const ia = THOUGHT_LEVEL_INDEX.get(a.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
    const ib = THOUGHT_LEVEL_INDEX.get(b.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
    if (ia !== ib) return ia - ib;
    return a.localeCompare(b);
  });
}

export function findModelThoughtLevels(params: {
  modelValue?: string;
  modelName?: string;
  modelCapabilities?: readonly HarnessModelCapability[];
  thoughtLevelsByModel?: Readonly<Record<string, readonly string[]>>;
}): string[] | null {
  const normId = normalizeKey(params.modelValue);
  const normName = normalizeKey(params.modelName);

  if (params.modelCapabilities && params.modelCapabilities.length > 0) {
    if (normId) {
      const byId = params.modelCapabilities.find((cap) => normalizeKey(cap.id) === normId);
      if (byId) return sortThoughtLevels(byId.thoughtLevels);
    }
    if (normName) {
      const byName = params.modelCapabilities.find((cap) => normalizeKey(cap.name) === normName);
      if (byName) return sortThoughtLevels(byName.thoughtLevels);
    }
  }

  if (params.thoughtLevelsByModel && normId) {
    for (const [key, levels] of Object.entries(params.thoughtLevelsByModel)) {
      if (normalizeKey(key) === normId) {
        return sortThoughtLevels(levels);
      }
    }
  }

  return null;
}

export function resolveAcpThoughtChoices(params: {
  modelValue?: string;
  modelName?: string;
  rawThoughtOption?: AcpConfigOption;
  modelCapabilities?: readonly HarnessModelCapability[];
  thoughtLevelsByModel?: Readonly<Record<string, readonly string[]>>;
}): AcpConfigChoiceOption[] {
  const knownLevels = findModelThoughtLevels({
    modelValue: params.modelValue,
    modelName: params.modelName,
    modelCapabilities: params.modelCapabilities,
    thoughtLevelsByModel: params.thoughtLevelsByModel,
  });

  const rawChoices = params.rawThoughtOption?.options ?? [];
  if (knownLevels === null) {
    return rawChoices;
  }
  if (knownLevels.length === 0) {
    return [];
  }

  const byValue = new Map<string, AcpConfigChoiceOption>();
  for (const choice of rawChoices) {
    byValue.set(choice.value.toLowerCase(), choice);
  }

  return knownLevels.map((level) => {
    const existing = byValue.get(level.toLowerCase());
    if (existing) return existing;
    return {
      value: level,
      name: DEFAULT_THOUGHT_NAMES[level.toLowerCase()] ?? level,
    };
  });
}

export function clampThoughtLevel(
  requested: string | undefined,
  supportedValues: readonly string[],
  fallbackDefault?: string,
): string | undefined {
  if (supportedValues.length === 0) return undefined;
  if (requested && supportedValues.includes(requested)) return requested;

  if (requested) {
    const reqIdx = THOUGHT_LEVEL_INDEX.get(requested.toLowerCase());
    if (reqIdx !== undefined) {
      // Walk downward first so e.g. xhigh -> high when switching to a 3-level model.
      let bestLower: { value: string; idx: number } | null = null;
      let bestHigher: { value: string; idx: number } | null = null;
      for (const candidate of supportedValues) {
        const idx = THOUGHT_LEVEL_INDEX.get(candidate.toLowerCase());
        if (idx === undefined) continue;
        if (idx < reqIdx && (!bestLower || idx > bestLower.idx)) {
          bestLower = { value: candidate, idx };
        } else if (idx > reqIdx && (!bestHigher || idx < bestHigher.idx)) {
          bestHigher = { value: candidate, idx };
        }
      }
      if (bestLower) return bestLower.value;
      if (bestHigher) return bestHigher.value;
    }
  }

  if (fallbackDefault && supportedValues.includes(fallbackDefault)) return fallbackDefault;
  if (supportedValues.includes("high")) return "high";
  if (supportedValues.includes("medium")) return "medium";
  return supportedValues[supportedValues.length - 1];
}

export function orderAcpInitialConfig(
  config: Readonly<Record<string, string>>,
  supportedThoughtLevels?: readonly string[] | null,
): AcpConfigChoice[] {
  const priority = (configId: string): number => {
    if (configId === "model") return 0;
    if (configId === "thought_level") return 1;
    if (configId === "mode") return 2;
    return 3;
  };

  const entries: AcpConfigChoice[] = [];
  for (const [configId, value] of Object.entries(config)) {
    if (!value) continue;
    // "bypass" is Helm's synthetic Turbo mode applied via --dangerously-skip-permissions at launch, not via ACP set_config_option.
    if (configId === "mode" && value === "bypass") continue;
    if (configId === "thought_level" && supportedThoughtLevels !== undefined && supportedThoughtLevels !== null) {
      if (supportedThoughtLevels.length === 0) continue;
      const clamped = clampThoughtLevel(value, supportedThoughtLevels);
      if (!clamped) continue;
      entries.push({ configId, value: clamped });
      continue;
    }
    entries.push({ configId, value });
  }

  entries.sort((a, b) => priority(a.configId) - priority(b.configId));
  return entries;
}
