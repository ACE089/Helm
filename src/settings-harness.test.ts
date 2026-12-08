import { beforeEach, describe, expect, it } from "vitest";
import { loadAcpDefaults, loadHarnessCatalog, loadRecentHarness, loadSettings, saveAcpDefaults, saveHarnessCatalog, saveRecentHarness } from "./settings";

describe("harness persistence", () => {
  beforeEach(() => {
    const data = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
      removeItem: (key: string) => data.delete(key),
    } });
  });

  it("sanitizes and persists harness defaults and catalog", () => {
    localStorage.setItem("claude-helm.settings", JSON.stringify({ defaultHarness: "unknown" }));
    expect(loadSettings().defaultHarness).toBe("recent");
    localStorage.setItem("claude-helm.recent-harness", "unknown");
    expect(loadRecentHarness()).toBe("claude");
    saveRecentHarness("antigravity");
    expect(loadRecentHarness()).toBe("antigravity");
    saveAcpDefaults({ antigravity: { mode: "plan" } });
    expect(loadAcpDefaults()).toEqual({ antigravity: { mode: "plan" } });
    localStorage.setItem("claude-helm.acp-defaults", JSON.stringify({ antigravity: { mode: "plan", bad: 5 }, unknown: { mode: "x" } }));
    expect(loadAcpDefaults()).toEqual({ antigravity: { mode: "plan" } });
    const catalog = { antigravity: { configOptions: [{ id: "mode", name: "Mode", currentValue: "plan", options: [{ value: "plan", name: "Plan" }] }], updatedAtMs: 1 } };
    saveHarnessCatalog(catalog);
    expect(loadHarnessCatalog()).toEqual(catalog);
    localStorage.setItem("claude-helm.harness-catalog", JSON.stringify({ antigravity: { configOptions: [{ id: 1 }], updatedAtMs: 1 } }));
    expect(loadHarnessCatalog()).toEqual({ antigravity: { configOptions: [], updatedAtMs: 1 } });
  });
});
