import { describe, expect, it } from "vitest";
import type { AcpConfigOption, HarnessModelCapability } from "../bridge/types";
import {
  buildAntigravityOptions,
  clampThoughtLevel,
  findModelSupportsFast,
  findModelThoughtLevels,
  isAcpFastConfigId,
  mergeCatalogAcpOptions,
  orderAcpInitialConfig,
  resolveAcpFastState,
  resolveAcpThoughtChoices,
  resolveEffectiveAcpOptions,
} from "./acp-thought";

const CAPABILITIES: HarnessModelCapability[] = [
  { id: "gemini-4-neon", name: "Gemini 4 Neon", thoughtLevels: ["low", "medium", "high", "xhigh"] },
  { id: "gemini-4-carbon", name: "Gemini 4 Carbon", thoughtLevels: ["low", "medium", "high"] },
  { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", thoughtLevels: [] },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", thoughtLevels: ["low", "medium", "high"] },
];

const RAW_THOUGHT_4: AcpConfigOption = {
  id: "thought_level",
  name: "思考程度",
  category: "thought_level",
  type: "select",
  currentValue: "high",
  options: [
    { value: "low", name: "Low" },
    { value: "medium", name: "Medium" },
    { value: "high", name: "High" },
    { value: "xhigh", name: "XHigh" },
  ],
};

describe("acp-thought", () => {
  it("resolves per-model thought levels by exact ID or display name", () => {
    expect(
      resolveAcpThoughtChoices({
        modelValue: "gemini-4-carbon",
        rawThoughtOption: RAW_THOUGHT_4,
        modelCapabilities: CAPABILITIES,
      }).map((o) => o.value),
    ).toEqual(["low", "medium", "high"]);

    // Falls back to display name when ACP uses a shorter alias ID
    expect(
      resolveAcpThoughtChoices({
        modelValue: "gemini-carbon",
        modelName: "Gemini 4 Carbon",
        rawThoughtOption: RAW_THOUGHT_4,
        modelCapabilities: CAPABILITIES,
      }).map((o) => o.value),
    ).toEqual(["low", "medium", "high"]);

    // Orchestrator has no thought levels -> empty choices (hides slider)
    expect(
      resolveAcpThoughtChoices({
        modelValue: "gemini-pro-orchestrator-neon",
        modelName: "Orchestrator (Neon)",
        rawThoughtOption: RAW_THOUGHT_4,
        modelCapabilities: CAPABILITIES,
      }),
    ).toEqual([]);
  });

  it("synthesizes missing levels when catalog was cached from a 3-level model and switched to a 4-level model", () => {
    const raw3: AcpConfigOption = {
      ...RAW_THOUGHT_4,
      options: RAW_THOUGHT_4.options.slice(0, 3),
    };
    const choices = resolveAcpThoughtChoices({
      modelValue: "gemini-4-neon",
      rawThoughtOption: raw3,
      modelCapabilities: CAPABILITIES,
    });
    expect(choices.map((o) => o.value)).toEqual(["low", "medium", "high", "xhigh"]);
  });

  it("falls back to raw options for unknown models not present in capabilities", () => {
    expect(
      findModelThoughtLevels({
        modelValue: "future-model-9",
        modelCapabilities: CAPABILITIES,
      }),
    ).toBeNull();
    expect(
      resolveAcpThoughtChoices({
        modelValue: "future-model-9",
        rawThoughtOption: RAW_THOUGHT_4,
        modelCapabilities: CAPABILITIES,
      }).map((o) => o.value),
    ).toEqual(["low", "medium", "high", "xhigh"]);
  });

  it("clamps unsupported thought levels downward to the nearest valid level", () => {
    expect(clampThoughtLevel("xhigh", ["low", "medium", "high"])).toBe("high");
    expect(clampThoughtLevel("max", ["low", "medium", "high"])).toBe("high");
    expect(clampThoughtLevel("high", ["low", "medium", "high"])).toBe("high");
    expect(clampThoughtLevel("high", [])).toBeUndefined();
  });

  it("orders initialConfig with model first and clamps or omits thought_level", () => {
    expect(
      orderAcpInitialConfig(
        { mode: "plan", thought_level: "xhigh", model: "gemini-4-carbon" },
        ["low", "medium", "high"],
      ),
    ).toEqual([
      { configId: "model", value: "gemini-4-carbon" },
      { configId: "thought_level", value: "high" },
      { configId: "mode", value: "plan" },
    ]);

    expect(
      orderAcpInitialConfig(
        { thought_level: "high", model: "gemini-pro-orchestrator-neon", mode: "default" },
        [],
      ),
    ).toEqual([
      { configId: "model", value: "gemini-pro-orchestrator-neon" },
      { configId: "mode", value: "default" },
    ]);

    // Synthetic Turbo mode ("bypass") is omitted from initialConfig (applied via --dangerously-skip-permissions)
    expect(
      orderAcpInitialConfig(
        { mode: "bypass", thought_level: "high", model: "gemini-4-carbon" },
        ["low", "medium", "high"],
      ),
    ).toEqual([
      { configId: "model", value: "gemini-4-carbon" },
      { configId: "thought_level", value: "high" },
    ]);
  });

  it("synthesizes and repairs Antigravity model and thought options from capabilities", () => {
    const modeOnly: AcpConfigOption = {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: "auto",
      options: [
        { value: "default", name: "Default" },
        { value: "auto", name: "Auto" },
      ],
    };

    const repaired = buildAntigravityOptions({
      capabilities: CAPABILITIES,
      existingOptions: [modeOnly],
      preferredModel: "gemini-4-carbon",
      preferredThought: "medium",
    });
    expect(repaired.map((o) => o.id)).toEqual(["model", "thought_level", "mode"]);
    expect(repaired[0].currentValue).toBe("gemini-4-carbon");
    expect(repaired[0].options.map((o) => o.value)).toEqual([
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-pro-orchestrator-neon",
      "claude-opus-5-5",
    ]);
    expect(repaired[1].currentValue).toBe("medium");
    expect(repaired[1].options.map((o) => o.value)).toEqual(["low", "medium", "high", "xhigh"]);
    expect(repaired[2]).toEqual(modeOnly);

    // Preserves non-overlapping alias model options instead of clobbering them
    const aliasModel: AcpConfigOption = {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "gemini-neon",
      options: [{ value: "gemini-neon", name: "Gemini 4 Neon" }],
    };
    const preserved = buildAntigravityOptions({
      capabilities: CAPABILITIES,
      existingOptions: [aliasModel],
      preferCapabilities: true,
    });
    expect(preserved[0]).toEqual(aliasModel);
  });

  it("preserves catalog model and thought options when an ACP update omits them", () => {
    const modeOnly: AcpConfigOption = {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: "plan",
      options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }],
    };
    const previous = buildAntigravityOptions({
      capabilities: CAPABILITIES,
      existingOptions: [{ ...modeOnly, currentValue: "default" }],
    });

    // Transient backend failure emits only mode -> keep model and thought_level, update mode
    const afterFailure = mergeCatalogAcpOptions({
      incoming: [modeOnly],
      previous,
      capabilities: CAPABILITIES,
    });
    expect(afterFailure.map((o) => o.id)).toEqual(["model", "thought_level", "mode"]);
    expect(afterFailure[2].currentValue).toBe("plan");

    // Switching to Orchestrator omits thought_level -> keep thought_level in catalog for Settings/new chats
    const orchestratorModel: AcpConfigOption = {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "gemini-pro-orchestrator-neon",
      options: CAPABILITIES.map((c) => ({ value: c.id, name: c.name })),
    };
    const afterOrchestrator = mergeCatalogAcpOptions({
      incoming: [orchestratorModel, modeOnly],
      previous,
      capabilities: CAPABILITIES,
    });
    expect(afterOrchestrator.map((o) => o.id)).toEqual(["model", "thought_level", "mode"]);
    expect(afterOrchestrator[0].currentValue).toBe("gemini-pro-orchestrator-neon");
  });

  it("resolves live missing-model fallback without faking thought_level for Orchestrator", () => {
    const modeOnly: AcpConfigOption = {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: "auto",
      options: [{ value: "default", name: "Default" }, { value: "auto", name: "Auto" }],
    };
    const orchestratorModel: AcpConfigOption = {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "gemini-pro-orchestrator-neon",
      options: CAPABILITIES.map((c) => ({ value: c.id, name: c.name })),
    };

    const brokenLive = resolveEffectiveAcpOptions({
      harness: "antigravity",
      live: true,
      liveOptions: [modeOnly],
      catalogConfigOptions: [modeOnly],
      modelCapabilities: CAPABILITIES,
      defaults: { model: "gemini-4-neon", thought_level: "xhigh" },
    });
    expect(brokenLive.liveHasModel).toBe(false);
    expect(brokenLive.liveHasThought).toBe(false);
    expect(brokenLive.options.map((o) => o.id)).toEqual(["model", "thought_level", "mode"]);
    expect(brokenLive.options[2].currentValue).toBe("auto");

    const orchestratorLive = resolveEffectiveAcpOptions({
      harness: "antigravity",
      live: true,
      liveOptions: [orchestratorModel, modeOnly],
      catalogConfigOptions: buildAntigravityOptions({ capabilities: CAPABILITIES }),
      modelCapabilities: CAPABILITIES,
    });
    expect(orchestratorLive.liveHasModel).toBe(true);
    expect(orchestratorLive.liveHasThought).toBe(false);
    expect(orchestratorLive.options.map((o) => o.id)).toEqual(["model", "mode"]);
  });

  it("identifies fast-mode ACP options and resolves per-model fast support & values", () => {
    expect(isAcpFastConfigId("service_tier")).toBe(true);
    expect(isAcpFastConfigId("fast_mode")).toBe(true);
    expect(isAcpFastConfigId("speed")).toBe(true);
    expect(isAcpFastConfigId("thought_level")).toBe(false);

    const caps: HarnessModelCapability[] = [
      { id: "gpt-fast", name: "GPT Fast", thoughtLevels: ["low", "high"], supportsFast: true },
      { id: "gpt-std", name: "GPT Std", thoughtLevels: ["low", "high"], supportsFast: false },
    ];
    expect(findModelSupportsFast({ modelValue: "gpt-fast", modelCapabilities: caps })).toBe(true);
    expect(findModelSupportsFast({ modelValue: "gpt-std", modelCapabilities: caps })).toBe(false);
    expect(findModelSupportsFast({ modelValue: "unknown", modelCapabilities: caps })).toBeNull();

    const fastOpt: AcpConfigOption = {
      id: "service_tier",
      name: "快速模式",
      category: "service_tier",
      type: "select",
      currentValue: "fast",
      options: [
        { value: "default", name: "标准" },
        { value: "fast", name: "快速" },
      ],
    };

    const enabled = resolveAcpFastState({
      harness: "codex",
      live: false,
      modelValue: "gpt-fast",
      modelCapabilities: caps,
      rawFastOption: fastOpt,
      acpConfig: { service_tier: "fast" },
    });
    expect(enabled).toEqual({
      supported: true,
      active: true,
      configId: "service_tier",
      onValue: "fast",
      offValue: "default",
    });

    // Switching to an unsupported model hides the fast toggle even if rawFastOption was cached
    const unsupported = resolveAcpFastState({
      harness: "codex",
      live: false,
      modelValue: "gpt-std",
      modelCapabilities: caps,
      rawFastOption: fastOpt,
      acpConfig: { service_tier: "fast" },
    });
    expect(unsupported.supported).toBe(false);
    expect(unsupported.active).toBe(false);

    // Pre-start catalog fallback without rawFastOption still works when capability declares supportsFast
    const catalogOnly = resolveAcpFastState({
      harness: "codex",
      live: false,
      modelValue: "gpt-fast",
      modelCapabilities: caps,
      rawFastOption: undefined,
      acpConfig: {},
    });
    expect(catalogOnly.supported).toBe(true);
    expect(catalogOnly.active).toBe(false);
    expect(catalogOnly.configId).toBe("service_tier");
  });
});
