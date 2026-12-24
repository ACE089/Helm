import type { AcpConfigChoice, AcpConfigOption, HarnessModelCapability } from "../bridge/types";
import type { HarnessId } from "../harness";
import { msg } from "../locale";

export type AcpConfigChoiceOption = AcpConfigOption["options"][number];

export const THOUGHT_LEVEL_ORDER = ["none", "off", "low", "medium", "high", "xhigh", "max", "ultra"] as const;

const THOUGHT_LEVEL_INDEX = new Map<string, number>(
  THOUGHT_LEVEL_ORDER.map((level, index) => [level, index]),
);

function defaultThoughtName(level: string): string | undefined {
  switch (level.toLowerCase()) {
    case "off": return msg("关");
    case "none": return msg("无");
    case "low": return msg("低");
    case "medium": return msg("中");
    case "high": return msg("高");
    case "xhigh": return msg("超高");
    case "max": return msg("最大");
    case "ultra": return msg("极高");
    default: return undefined;
  }
}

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
      name: defaultThoughtName(level) ?? level,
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
    if (configId === "thought_level" || configId === "thinking") return 1;
    if (configId === "mode") return 2;
    return 3;
  };

  const entries: AcpConfigChoice[] = [];
  for (const [configId, value] of Object.entries(config)) {
    if (!value) continue;
    // "bypass" is Helm's synthetic Turbo mode applied via --dangerously-skip-permissions at launch, not via ACP set_config_option.
    if (configId === "mode" && value === "bypass") continue;
    if ((configId === "thought_level" || configId === "thinking") && supportedThoughtLevels !== undefined && supportedThoughtLevels !== null) {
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

export function acpOptionCategory(option: AcpConfigOption): string {
  const raw = (option.category ?? option.id).trim().toLowerCase();
  return raw === "reasoning_effort" || raw === "effort" ? "thought_level" : raw;
}

export function findAcpConfigOption(
  options: readonly AcpConfigOption[] | undefined,
  category: string,
): AcpConfigOption | undefined {
  return options?.find((option) => acpOptionCategory(option) === category);
}

function orderConfigOptions(options: readonly AcpConfigOption[]): AcpConfigOption[] {
  const rank = (option: AcpConfigOption): number => {
    const category = acpOptionCategory(option);
    if (category === "model") return 0;
    if (category === "thought_level") return 1;
    if (category === "mode") return 2;
    return 3;
  };
  return options
    .map((option, index) => ({ option, index }))
    .sort((a, b) => rank(a.option) - rank(b.option) || a.index - b.index)
    .map((entry) => entry.option);
}

function mergeMissingOptions(
  primary: readonly AcpConfigOption[],
  fallback: readonly AcpConfigOption[],
  categories: readonly string[],
): AcpConfigOption[] {
  const next = primary.filter((option) => {
    const category = acpOptionCategory(option);
    return !categories.includes(category) || option.options.length > 0;
  });
  for (const category of categories) {
    if (next.some((option) => acpOptionCategory(option) === category)) continue;
    const candidate = findAcpConfigOption(fallback, category);
    if (candidate && candidate.options.length > 0) next.push(candidate);
  }
  return orderConfigOptions(next);
}

/**
 * Builds or repairs Antigravity `model` and `thought_level` ACP config options from CLI
 * capabilities while preserving `mode` and any server-supplied labels or extra options.
 */
export function buildAntigravityOptions(params: {
  capabilities?: readonly HarnessModelCapability[];
  existingOptions?: readonly AcpConfigOption[];
  preferredModel?: string;
  preferredThought?: string;
  preferCapabilities?: boolean;
}): AcpConfigOption[] {
  const existing = params.existingOptions ?? [];
  const capabilities = params.capabilities ?? [];
  if (capabilities.length === 0) return [...existing];

  const existingModel = findAcpConfigOption(existing, "model");
  const existingThought = findAcpConfigOption(existing, "thought_level");
  const shouldBuildModel =
    !existingModel ||
    existingModel.options.length === 0 ||
    (Boolean(params.preferCapabilities) &&
      existingModel.options.some((item) => capabilities.some((cap) => cap.id === item.value)));

  let modelOption = existingModel;
  if (shouldBuildModel) {
    const currentModel =
      (existingModel?.currentValue &&
        capabilities.some((cap) => cap.id === existingModel.currentValue) &&
        existingModel.currentValue) ||
      (params.preferredModel &&
        capabilities.some((cap) => cap.id === params.preferredModel) &&
        params.preferredModel) ||
      capabilities[0].id;
    modelOption = {
      id: existingModel?.id ?? "model",
      name: existingModel?.name ?? msg("模型"),
      category: existingModel?.category ?? "model",
      type: existingModel?.type ?? "select",
      currentValue: currentModel,
      options: capabilities.map((cap) => ({ value: cap.id, name: cap.name })),
    };
  }

  const allLevels = sortThoughtLevels(capabilities.flatMap((cap) => cap.thoughtLevels));
  const shouldBuildThought =
    allLevels.length > 0 &&
    (!existingThought ||
      existingThought.options.length === 0 ||
      (Boolean(params.preferCapabilities) &&
        existingThought.options.some((item) => allLevels.includes(item.value))));

  let thoughtOption = existingThought;
  if (shouldBuildThought) {
    const labelByValue = new Map<string, AcpConfigChoiceOption>();
    for (const item of existingThought?.options ?? []) {
      labelByValue.set(item.value.toLowerCase(), item);
    }
    const currentThought =
      (existingThought?.currentValue &&
        allLevels.includes(existingThought.currentValue) &&
        existingThought.currentValue) ||
      (params.preferredThought &&
        allLevels.includes(params.preferredThought) &&
        params.preferredThought) ||
      (allLevels.includes("high") ? "high" : allLevels[0]);
    thoughtOption = {
      id: existingThought?.id ?? "thought_level",
      name: existingThought?.name ?? msg("思考程度"),
      category: existingThought?.category ?? "thought_level",
      type: existingThought?.type ?? "select",
      currentValue: currentThought,
      options: allLevels.map(
        (level) =>
          labelByValue.get(level.toLowerCase()) ?? {
            value: level,
            name: defaultThoughtName(level) ?? level,
          },
      ),
    };
  }

  const next = existing.filter((option) => {
    const category = acpOptionCategory(option);
    return category !== "model" && category !== "thought_level";
  });
  if (modelOption && modelOption.options.length > 0) next.push(modelOption);
  if (thoughtOption && thoughtOption.options.length > 0) next.push(thoughtOption);
  return orderConfigOptions(next);
}

/**
 * Merges incoming session `configOptions` into the persisted harness catalog without dropping
 * `model`, `thought_level`, or `mode` when a transient error or model omits them.
 */
export function mergeCatalogAcpOptions(params: {
  incoming: readonly AcpConfigOption[];
  previous?: readonly AcpConfigOption[];
  capabilities?: readonly HarnessModelCapability[];
  preferredModel?: string;
  preferredThought?: string;
}): AcpConfigOption[] {
  const fallback = buildAntigravityOptions({
    capabilities: params.capabilities,
    existingOptions: params.previous,
    preferredModel: params.preferredModel,
    preferredThought: params.preferredThought,
  });
  return mergeMissingOptions(params.incoming, fallback, ["model", "thought_level", "mode"]);
}

export function resolveEffectiveAcpOptions(params: {
  harness: HarnessId;
  live: boolean;
  liveOptions?: readonly AcpConfigOption[];
  catalogConfigOptions?: readonly AcpConfigOption[];
  modelCapabilities?: readonly HarnessModelCapability[];
  defaults?: Readonly<Record<string, string>>;
}): {
  options: AcpConfigOption[];
  liveHasModel: boolean;
  liveHasThought: boolean;
} {
  const catalogOptions =
    params.harness === "antigravity"
      ? buildAntigravityOptions({
          capabilities: params.modelCapabilities,
          existingOptions: params.catalogConfigOptions,
          preferredModel: params.defaults?.model,
          preferredThought: params.defaults?.thought_level,
        })
      : [...(params.catalogConfigOptions ?? [])];

  if (!params.live) {
    return { options: catalogOptions, liveHasModel: false, liveHasThought: false };
  }

  const live = params.liveOptions ?? [];
  const liveModel = findAcpConfigOption(live, "model");
  const liveThought = findAcpConfigOption(live, "thought_level");
  const liveHasModel = Boolean(liveModel && liveModel.options.length > 0);
  const liveHasThought = Boolean(liveThought && liveThought.options.length > 0);

  const options = liveHasModel
    ? mergeMissingOptions(live, catalogOptions, ["mode"])
    : mergeMissingOptions(live, catalogOptions, ["model", "thought_level", "mode"]);

  return { options, liveHasModel, liveHasThought };
}
