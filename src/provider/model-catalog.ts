import type {
  InitResponse,
  ModelInfo,
  ProviderProfile,
  ProviderState,
} from "../bridge/types";
import type { CachedModelInit, RecentModelPref, Settings } from "../settings";
import { extractKnownTiers, parseCapabilities } from "./capabilities";

const VALID_EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"] as const;
const VALID_EFFORT_SET = new Set<string>(VALID_EFFORT_ORDER);

export const OFFICIAL_FALLBACK_MODELS: ModelInfo[] = [
  {
    value: "default",
    displayName: "Default",
    supportedEffortLevels: ["low", "medium", "high", "max"],
  },
  {
    value: "opus",
    displayName: "Opus",
    supportedEffortLevels: ["low", "medium", "high", "max"],
    supportsFastMode: true,
  },
  {
    value: "sonnet",
    displayName: "Sonnet",
    supportedEffortLevels: ["low", "medium", "high", "max"],
  },
  {
    value: "haiku",
    displayName: "Haiku",
    supportedEffortLevels: [],
  },
  {
    value: "fable",
    displayName: "Fable",
    supportedEffortLevels: ["low", "medium", "high", "max"],
  },
];

export function providerSourceKey(provider: ProviderState | null): string {
  return provider?.activeProfileId ? `profile:${provider.activeProfileId}` : "official";
}

export function claudeModelCacheKey(provider: ProviderState | null, guardEnabled?: boolean | null): string {
  const source = providerSourceKey(provider);
  return guardEnabled === false ? `local:${source}` : source;
}

export function activeProviderProfile(provider: ProviderState | null): ProviderProfile | null {
  if (!provider?.activeProfileId) return null;
  return provider.profiles.find((profile) => profile.id === provider.activeProfileId) ?? null;
}

export function providerConfigFingerprint(provider: ProviderState | null): string {
  const active = activeProviderProfile(provider);
  const settingsFp = provider?.settingsFingerprint?.trim() ?? "";
  if (!active) {
    return settingsFp ? `official:${settingsFp}` : "official";
  }
  return JSON.stringify([
    active.id,
    active.model,
    active.opusModel ?? "",
    active.sonnetModel ?? "",
    active.haikuModel ?? "",
    active.effortLevel ?? "",
    active.modelCapabilities ?? "",
    ...(settingsFp ? [settingsFp] : []),
  ]);
}

function deriveSupportedEffortLevels(profile: ProviderProfile): string[] {
  const parsed = parseCapabilities(profile.modelCapabilities);
  const tiers = parsed.kind === "tiers" ? parsed.tiers : extractKnownTiers(parsed.raw);
  const supported = new Set<string>();
  if (tiers.basic) {
    supported.add("low");
    supported.add("medium");
    supported.add("high");
  }
  if (tiers.xhigh) {
    supported.add("xhigh");
  }
  if (tiers.max) {
    supported.add("max");
  }
  const profileEffort = profile.effortLevel?.trim();
  if (profileEffort && VALID_EFFORT_SET.has(profileEffort)) {
    supported.add(profileEffort);
  }
  return VALID_EFFORT_ORDER.filter((level) => supported.has(level));
}

export function profileModelAliases(profile: ProviderProfile): Record<string, string> {
  return {
    default: profile.model,
    opus: profile.opusModel?.trim() || profile.model,
    sonnet: profile.sonnetModel?.trim() || profile.model,
    haiku: profile.haikuModel?.trim() || profile.model,
  };
}

export function deriveModelsFromProfile(profile: ProviderProfile): ModelInfo[] {
  const effortLevels = deriveSupportedEffortLevels(profile);
  const aliases = profileModelAliases(profile);
  return [
    {
      value: "default",
      displayName: "Default (recommended)",
      description: `Use the default model (currently ${aliases.default})`,
      supportedEffortLevels: [...effortLevels],
    },
    {
      value: "opus",
      displayName: aliases.opus,
      description: "Custom Opus model",
      supportedEffortLevels: [...effortLevels],
    },
    {
      value: "sonnet",
      displayName: aliases.sonnet,
      description: "Custom Sonnet model",
      supportedEffortLevels: [...effortLevels],
    },
    {
      value: "haiku",
      displayName: aliases.haiku,
      description: "Custom Haiku model",
      supportedEffortLevels: [...effortLevels],
    },
  ];
}

export function resolveCatalogModels(args: {
  tabInit?: InitResponse | null;
  lastInit?: InitResponse | null;
  initModelCache: Record<string, CachedModelInit>;
  provider: ProviderState | null;
  guardEnabled?: boolean | null;
}): ModelInfo[] {
  if (args.tabInit?.models?.length) {
    return args.tabInit.models;
  }

  const sourceKey = claudeModelCacheKey(args.provider, args.guardEnabled);
  const cached = args.initModelCache[sourceKey];
  if (
    cached &&
    cached.fingerprint === providerConfigFingerprint(args.provider) &&
    cached.models.length > 0
  ) {
    return cached.models;
  }

  const activeProfile = activeProviderProfile(args.provider);
  if (activeProfile) {
    return deriveModelsFromProfile(activeProfile);
  }

  if (!activeProfile && args.lastInit?.models?.length) {
    return args.lastInit.models;
  }

  return OFFICIAL_FALLBACK_MODELS;
}

export function modelSupportsFastMode(
  model: ModelInfo | undefined,
  init?: InitResponse | null,
): boolean {
  if (!model) return false;
  if (typeof model.supportsFastMode === "boolean") {
    return model.supportsFastMode;
  }
  const hasFastCommand = Boolean(
    init?.commands?.some((c) => c.name.replace(/^\//, "").toLowerCase() === "fast"),
  );
  if (hasFastCommand) {
    return !model.value.toLowerCase().includes("haiku");
  }
  return false;
}

export function isUntouchedNewChat(tab: {
  live: boolean;
  chat: { sessionId?: string; items: unknown[] };
}): boolean {
  return !tab.live && !tab.chat.sessionId && tab.chat.items.length === 0;
}

export function resolveNewChatModelAndEffort(args: {
  settings: Settings;
  recentModelPrefs: Record<string, RecentModelPref>;
  provider: ProviderState | null;
  models: ModelInfo[];
}): { model: string | null; effort: string | null } {
  const sourceKey = providerSourceKey(args.provider);
  const recent = args.recentModelPrefs[sourceKey];

  let resolvedModel: string | null = null;
  if (args.settings.defaultModel !== null && args.settings.defaultModel !== "") {
    if (args.settings.defaultModel === "default") {
      resolvedModel = null;
    } else if (args.models.some((item) => item.value === args.settings.defaultModel)) {
      resolvedModel = args.settings.defaultModel;
    }
  } else {
    const recentModel = recent?.model ?? null;
    if (
      recentModel &&
      recentModel !== "default" &&
      args.models.some((item) => item.value === recentModel)
    ) {
      resolvedModel = recentModel;
    }
  }

  const selectedEntry =
    args.models.find((item) => item.value === (resolvedModel ?? "default")) ?? args.models[0];
  const supportedEfforts = selectedEntry?.supportedEffortLevels ?? [];

  let resolvedEffort: string | null = null;
  if (args.settings.defaultEffort !== null && args.settings.defaultEffort !== "") {
    if (
      args.settings.defaultEffort !== "default" &&
      supportedEfforts.includes(args.settings.defaultEffort)
    ) {
      resolvedEffort = args.settings.defaultEffort;
    }
  } else {
    const recentEffort = recent?.effort ?? null;
    if (recentEffort && supportedEfforts.includes(recentEffort)) {
      resolvedEffort = recentEffort;
    }
  }

  return { model: resolvedModel, effort: resolvedEffort };
}
