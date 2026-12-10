import { describe, expect, it } from "vitest";
import type { AcpConfigOption, HarnessModelCapability } from "../bridge/types";
import {
  clampThoughtLevel,
  findModelThoughtLevels,
  orderAcpInitialConfig,
  resolveAcpThoughtChoices,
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
});
