import { describe, expect, it } from "vitest";
import type { AcpConfigOption } from "../bridge/types";
import type { HarnessCatalogEntry } from "../settings";
import { acpRouterInitialConfig, effortOptionsFor, resolveRouterEffort, type RouterEffortState } from "./effort";

function state(catalog?: HarnessCatalogEntry): RouterEffortState {
  return {
    harnessCatalog: catalog ? { antigravity: catalog } : {},
    lastInit: null,
    initModelCache: {},
    provider: null,
  };
}

const capabilities = [
  { id: "gemini-4-neon", name: "Gemini 4 Neon", thoughtLevels: ["low", "medium", "high", "xhigh"] },
  { id: "gemini-4-carbon", name: "Gemini 4 Carbon", thoughtLevels: ["low", "medium", "high"] },
  { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", thoughtLevels: [] },
];

const modelConfig: AcpConfigOption = {
  id: "model",
  name: "模型",
  category: "model",
  type: "select",
  currentValue: "gemini-4-neon",
  options: capabilities.map((item) => ({ value: item.id, name: item.name })),
};

describe("Router effort options", () => {
  it("uses model-specific Antigravity levels even before ACP config is cached", () => {
    const current = state({ configOptions: [], modelCapabilities: capabilities, updatedAtMs: 1 });
    expect(effortOptionsFor(current, "antigravity", "gemini-4-neon").map((option) => option.value))
      .toEqual(["low", "medium", "high", "xhigh"]);
    expect(effortOptionsFor(current, "antigravity", "gemini-4-carbon").map((option) => option.value))
      .toEqual(["low", "medium", "high"]);
    expect(effortOptionsFor(current, "antigravity", "gemini-pro-orchestrator-neon")).toEqual([]);
  });

  it("clamps a remembered effort to the selected model instead of passing an invalid value", () => {
    const current = state({ configOptions: [], modelCapabilities: capabilities, updatedAtMs: 1 });
    expect(resolveRouterEffort(current, "antigravity", "gemini-4-neon", "xhigh")).toBe("xhigh");
    expect(resolveRouterEffort(current, "antigravity", "gemini-4-carbon", "xhigh")).toBe("high");
    expect(resolveRouterEffort(current, "antigravity", "gemini-pro-orchestrator-neon", "high")).toBe("");
    expect(resolveRouterEffort(current, "antigravity", "gemini-4-neon", "")).toBe("");
  });

  it("orders ACP model before effort and preserves the agent's effort config id", () => {
    const thoughtConfig: AcpConfigOption = {
      id: "reasoning_effort",
      name: "推理强度",
      category: "thought_level",
      type: "select",
      currentValue: "high",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    };
    const current = state({ configOptions: [modelConfig, thoughtConfig], modelCapabilities: capabilities, updatedAtMs: 1 });
    expect(acpRouterInitialConfig(current, "antigravity", "gemini-4-carbon", "xhigh")).toEqual([
      { configId: "model", value: "gemini-4-carbon" },
      { configId: "reasoning_effort", value: "high" },
    ]);
  });

  it("resolves Claude effort levels from the selected catalog model", () => {
    const current = state();
    expect(effortOptionsFor(current, "claude", "sonnet").map((option) => option.value))
      .toEqual(["low", "medium", "high", "max"]);
    expect(resolveRouterEffort(current, "claude", "sonnet", "max")).toBe("max");
    expect(resolveRouterEffort(current, "claude", "sonnet", "xhigh")).toBe("high");
    expect(resolveRouterEffort(current, "claude", "haiku", "high")).toBe("");
  });
});
