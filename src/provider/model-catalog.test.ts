import { beforeEach, describe, expect, it } from "vitest";
import type { InitResponse, ModelInfo, ProviderProfile, ProviderState } from "../bridge/types";
import {
  DEFAULT_SETTINGS,
  DEFAULT_WORKSPACE_META,
  loadInitModelCache,
  loadRecentModelPrefs,
  loadWorkspaceMeta,
  saveInitModelCache,
  saveRecentModelPrefs,
  type CachedModelInit,
  type RecentModelPref,
  type Settings,
} from "../settings";
import {
  OFFICIAL_FALLBACK_MODELS,
  activeProviderProfile,
  deriveModelsFromProfile,
  isUntouchedNewChat,
  modelSupportsFastMode,
  providerConfigFingerprint,
  providerSourceKey,
  resolveCatalogModels,
  resolveNewChatModelAndEffort,
} from "./model-catalog";

function makeProfile(overrides: Partial<ProviderProfile> = {}): ProviderProfile {
  return {
    id: "prof-1",
    name: "Zhipu GLM",
    baseUrl: "https://open.bigmodel.cn/api/anthropic",
    host: "open.bigmodel.cn",
    loopback: false,
    keyTail: "1234",
    model: "glm-4.7",
    opusModel: "glm-5",
    sonnetModel: null,
    haikuModel: "glm-4.5-air",
    subagentModel: null,
    effortLevel: null,
    modelCapabilities: null,
    apiTimeoutMs: null,
    contextWindow: null,
    autoCompactWindow: null,
    route: "direct",
    ...overrides,
  };
}

function makeProvider(activeProfileId: string | null, profiles: ProviderProfile[] = []): ProviderState {
  return {
    profiles,
    activeProfileId,
    appliedAtMs: null,
    changes: [],
    drift: [],
  };
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

describe("settings persistence helpers", () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, "localStorage", {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
  });

  it("loads WorkspaceMeta defaults and clamps rightPanelWidth >= 320", () => {
    expect(loadWorkspaceMeta()).toEqual(DEFAULT_WORKSPACE_META);

    localStorage.setItem(
      "claude-helm.workspace-meta",
      JSON.stringify({ rightPanelWidth: 180, sidebarCollapsed: true }),
    );
    expect(loadWorkspaceMeta()).toMatchObject({
      rightPanelWidth: 320,
      sidebarCollapsed: true,
    });

    localStorage.setItem(
      "claude-helm.workspace-meta",
      JSON.stringify({ rightPanelWidth: Number.NaN }),
    );
    expect(loadWorkspaceMeta()).toMatchObject({
      rightPanelWidth: 460,
      sidebarCollapsed: false,
    });
  });

  it("round-trips init model cache and recent model prefs", () => {
    const cache: Record<string, CachedModelInit> = {
      official: {
        fingerprint: "official",
        models: OFFICIAL_FALLBACK_MODELS,
        updatedAtMs: 1234,
      },
    };
    saveInitModelCache(cache);
    expect(loadInitModelCache()).toEqual(cache);

    const prefs: Record<string, RecentModelPref> = {
      "profile:prof-1": {
        model: "opus",
        effort: "high",
        updatedAtMs: 5678,
      },
    };
    saveRecentModelPrefs(prefs);
    expect(loadRecentModelPrefs()).toEqual(prefs);
  });

  it("handles corrupt storage gracefully", () => {
    localStorage.setItem("claude-helm.init-model-cache", "{bad json");
    localStorage.setItem("claude-helm.recent-model-prefs", "null");
    expect(loadInitModelCache()).toEqual({});
    expect(loadRecentModelPrefs()).toEqual({});
  });
});

describe("provider source helpers", () => {
  it("computes source key, active profile, and config fingerprint", () => {
    expect(providerSourceKey(null)).toBe("official");
    expect(activeProviderProfile(null)).toBeNull();
    expect(providerConfigFingerprint(null)).toBe("official");

    const p1 = makeProfile({ id: "p1", model: "glm-4.7" });
    const p2 = makeProfile({ id: "p1", model: "glm-5.0" });
    const state1 = makeProvider("p1", [p1]);
    const state2 = makeProvider("p1", [p2]);

    expect(providerSourceKey(state1)).toBe("profile:p1");
    expect(activeProviderProfile(state1)).toEqual(p1);
    expect(providerConfigFingerprint(state1)).not.toBe(providerConfigFingerprint(state2));

    const officialA: ProviderState = { ...makeProvider(null), settingsFingerprint: "fp-router-on" };
    const officialB: ProviderState = { ...makeProvider(null), settingsFingerprint: "fp-router-off" };
    expect(providerConfigFingerprint(officialA)).toBe("official:fp-router-on");
    expect(providerConfigFingerprint(officialA)).not.toBe("official");
    expect(providerConfigFingerprint(officialA)).not.toBe(providerConfigFingerprint(officialB));
  });
});

describe("deriveModelsFromProfile", () => {
  it("maps profile models and standard effort tiers", () => {
    const profile = makeProfile({
      model: "glm-4.7",
      opusModel: "glm-5",
      sonnetModel: null,
      haikuModel: "glm-4.5-air",
      modelCapabilities: "effort,max_effort",
    });

    const models = deriveModelsFromProfile(profile);
    expect(models).toEqual([
      {
        value: "default",
        displayName: "Default (recommended)",
        description: "Use the default model (currently glm-4.7)",
        supportedEffortLevels: ["low", "medium", "high", "max"],
      },
      {
        value: "opus",
        displayName: "glm-5",
        description: "Custom Opus model",
        supportedEffortLevels: ["low", "medium", "high", "max"],
      },
      {
        value: "sonnet",
        displayName: "glm-4.7",
        description: "Custom Sonnet model",
        supportedEffortLevels: ["low", "medium", "high", "max"],
      },
      {
        value: "haiku",
        displayName: "glm-4.5-air",
        description: "Custom Haiku model",
        supportedEffortLevels: ["low", "medium", "high", "max"],
      },
    ]);
  });

  it("extracts known tiers from custom rules and merges valid effortLevel", () => {
    const profile = makeProfile({
      modelCapabilities: "glm-5=effort,xhigh_effort;-max_effort",
      effortLevel: "max",
    });

    const models = deriveModelsFromProfile(profile);
    expect(models[0].supportedEffortLevels).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it("handles empty capabilities with valid effortLevel", () => {
    const profile = makeProfile({
      modelCapabilities: "",
      effortLevel: "high",
    });
    const models = deriveModelsFromProfile(profile);
    expect(models[0].supportedEffortLevels).toEqual(["high"]);
  });
});

describe("resolveCatalogModels", () => {
  const realOfficialModels: ModelInfo[] = [
    { value: "default", displayName: "Default (recommended)", supportedEffortLevels: ["low", "medium", "high"] },
    { value: "sonnet", displayName: "Sonnet 4.6", supportedEffortLevels: ["low", "medium", "high", "max"] },
  ];
  const realProfileModels: ModelInfo[] = [
    { value: "default", displayName: "Default (recommended)", supportedEffortLevels: ["low", "medium", "high"] },
    { value: "opus", displayName: "GLM-5 (live)", supportedEffortLevels: ["low", "medium", "high", "max"] },
  ];

  it("prioritizes tabInit over cache, profile derivation, lastInit, and fallback", () => {
    const profile = makeProfile();
    const provider = makeProvider(profile.id, [profile]);
    const tabInit: InitResponse = { models: realProfileModels };
    const lastInit: InitResponse = { models: realOfficialModels };
    const cache: Record<string, CachedModelInit> = {
      [providerSourceKey(provider)]: {
        fingerprint: providerConfigFingerprint(provider),
        models: [{ value: "default", displayName: "Cached" }],
        updatedAtMs: 1,
      },
    };

    expect(
      resolveCatalogModels({ tabInit, lastInit, initModelCache: cache, provider }),
    ).toBe(realProfileModels);

    expect(
      resolveCatalogModels({ tabInit: null, lastInit, initModelCache: cache, provider }),
    ).toEqual([{ value: "default", displayName: "Cached" }]);
  });

  it("ignores stale cache fingerprint and falls back to deriveModelsFromProfile for active profile", () => {
    const profile = makeProfile({ model: "glm-4.7" });
    const provider = makeProvider(profile.id, [profile]);
    const staleCache: Record<string, CachedModelInit> = {
      [providerSourceKey(provider)]: {
        fingerprint: "old-fingerprint",
        models: [{ value: "default", displayName: "Stale" }],
        updatedAtMs: 1,
      },
    };

    const resolved = resolveCatalogModels({
      tabInit: null,
      lastInit: { models: realOfficialModels },
      initModelCache: staleCache,
      provider,
    });
    expect(resolved[0].description).toContain("glm-4.7");
    expect(resolved.map((m) => m.value)).toEqual(["default", "opus", "sonnet", "haiku"]);
  });

  it("uses lastInit for official source when cache misses, and OFFICIAL_FALLBACK_MODELS otherwise", () => {
    const official = makeProvider(null, [makeProfile()]);
    expect(
      resolveCatalogModels({
        tabInit: null,
        lastInit: { models: realOfficialModels },
        initModelCache: {},
        provider: official,
      }),
    ).toBe(realOfficialModels);

    const fallback = resolveCatalogModels({
      tabInit: null,
      lastInit: null,
      initModelCache: {},
      provider: official,
    });
    expect(fallback).toBe(OFFICIAL_FALLBACK_MODELS);
    expect(fallback.find((m) => m.value === "haiku")?.supportedEffortLevels).toEqual([]);
    expect(fallback.find((m) => m.value === "opus")?.supportedEffortLevels).toEqual([
      "low",
      "medium",
      "high",
      "max",
    ]);
  });

  it("rejects legacy official and stale external-router cache entries when settingsFingerprint changes", () => {
    const staleRouterModels: ModelInfo[] = [
      { value: "default", displayName: "Default (recommended)", supportedEffortLevels: ["high"] },
      { value: "opus", displayName: "custom/routed-model[1m]", description: "Custom Opus model (1M context)" },
    ];
    const cleanOfficial: ProviderState = {
      ...makeProvider(null),
      settingsFingerprint: "fp-clean-official",
    };

    const legacyCache: Record<string, CachedModelInit> = {
      official: {
        fingerprint: "official",
        models: staleRouterModels,
        updatedAtMs: 1,
      },
    };
    expect(
      resolveCatalogModels({
        tabInit: null,
        lastInit: null,
        initModelCache: legacyCache,
        provider: cleanOfficial,
      }),
    ).toBe(OFFICIAL_FALLBACK_MODELS);

    const routedCache: Record<string, CachedModelInit> = {
      "local:official": {
        fingerprint: "official:fp-external-router",
        models: staleRouterModels,
        updatedAtMs: 2,
      },
    };
    expect(
      resolveCatalogModels({
        tabInit: null,
        lastInit: null,
        initModelCache: routedCache,
        provider: cleanOfficial,
        guardEnabled: false,
      }),
    ).toBe(OFFICIAL_FALLBACK_MODELS);
  });
});

describe("isUntouchedNewChat", () => {
  it("returns true only when not live, no sessionId, and no items", () => {
    expect(isUntouchedNewChat({ live: false, chat: { items: [] } })).toBe(true);
    expect(isUntouchedNewChat({ live: true, chat: { items: [] } })).toBe(false);
    expect(isUntouchedNewChat({ live: false, chat: { sessionId: "s1", items: [] } })).toBe(false);
    expect(isUntouchedNewChat({ live: false, chat: { items: [{ id: "1" }] } })).toBe(false);
  });
});

describe("resolveNewChatModelAndEffort", () => {
  const models = OFFICIAL_FALLBACK_MODELS;
  const official = makeProvider(null);

  it("follows per-source recent prefs when settings use auto-follow (null)", () => {
    const prefs: Record<string, RecentModelPref> = {
      official: { model: "sonnet", effort: "high", updatedAtMs: 10 },
      "profile:prof-1": { model: "opus", effort: "max", updatedAtMs: 20 },
    };

    expect(
      resolveNewChatModelAndEffort({
        settings: DEFAULT_SETTINGS,
        recentModelPrefs: prefs,
        provider: official,
        models,
      }),
    ).toEqual({ model: "sonnet", effort: "high" });

    const prof = makeProfile({ id: "prof-1", modelCapabilities: "effort,max_effort" });
    const customProvider = makeProvider("prof-1", [prof]);
    expect(
      resolveNewChatModelAndEffort({
        settings: DEFAULT_SETTINGS,
        recentModelPrefs: prefs,
        provider: customProvider,
        models: deriveModelsFromProfile(prof),
      }),
    ).toEqual({ model: "opus", effort: "max" });
  });

  it("respects explicit fixed defaultModel and defaultEffort settings", () => {
    const settings: Settings = {
      ...DEFAULT_SETTINGS,
      defaultModel: "default",
      defaultEffort: "default",
    };
    const prefs: Record<string, RecentModelPref> = {
      official: { model: "opus", effort: "max", updatedAtMs: 10 },
    };

    expect(
      resolveNewChatModelAndEffort({
        settings,
        recentModelPrefs: prefs,
        provider: official,
        models,
      }),
    ).toEqual({ model: null, effort: null });

    expect(
      resolveNewChatModelAndEffort({
        settings: { ...DEFAULT_SETTINGS, defaultModel: "opus", defaultEffort: "max" },
        recentModelPrefs: {},
        provider: official,
        models,
      }),
    ).toEqual({ model: "opus", effort: "max" });
  });

  it("drops unsupported model or effort values cleanly", () => {
    const prefs: Record<string, RecentModelPref> = {
      official: { model: "haiku", effort: "high", updatedAtMs: 10 },
    };
    expect(
      resolveNewChatModelAndEffort({
        settings: DEFAULT_SETTINGS,
        recentModelPrefs: prefs,
        provider: official,
        models,
      }),
    ).toEqual({ model: "haiku", effort: null });

    expect(
      resolveNewChatModelAndEffort({
        settings: { ...DEFAULT_SETTINGS, defaultModel: "nonexistent", defaultEffort: "xhigh" },
        recentModelPrefs: {},
        provider: official,
        models,
      }),
    ).toEqual({ model: null, effort: null });
  });
});

describe("modelSupportsFastMode", () => {
  it("resolves fast-mode support from explicit model flags, init /fast command, and fallback catalog", () => {
    const opus: ModelInfo = { value: "opus", displayName: "Opus 4.6", supportsFastMode: true };
    const sonnet: ModelInfo = { value: "sonnet", displayName: "Sonnet 4.6", supportsFastMode: false };
    const haiku: ModelInfo = { value: "haiku", displayName: "Haiku 4.5" };
    const custom: ModelInfo = { value: "custom-model", displayName: "Custom" };

    expect(modelSupportsFastMode(opus)).toBe(true);
    expect(modelSupportsFastMode(sonnet)).toBe(false);
    expect(modelSupportsFastMode(haiku)).toBe(false);
    expect(modelSupportsFastMode(undefined)).toBe(false);

    // When CLI omits supportsFastMode but exposes /fast command, non-haiku models are allowed
    const withFastCmd: InitResponse = { commands: [{ name: "fast", description: "Toggle fast mode" }] };
    expect(modelSupportsFastMode(custom, withFastCmd)).toBe(true);
    expect(modelSupportsFastMode(haiku, withFastCmd)).toBe(false);
    // Explicit false always wins over /fast command fallback
    expect(modelSupportsFastMode(sonnet, withFastCmd)).toBe(false);

    // Official fallback catalog marks opus as supporting fast mode
    expect(modelSupportsFastMode(OFFICIAL_FALLBACK_MODELS.find((m) => m.value === "opus"))).toBe(true);
    expect(modelSupportsFastMode(OFFICIAL_FALLBACK_MODELS.find((m) => m.value === "sonnet"))).toBe(false);
  });
});
