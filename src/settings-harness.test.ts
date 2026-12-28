import { beforeEach, describe, expect, it } from "vitest";
import { getHarnessCatalogEntry, loadAcpDefaults, loadHarnessCatalog, loadRecentHarness, loadSettings, loadWorkspaceMeta, saveAcpDefaults, saveHarnessCatalog, saveRecentHarness, saveWorkspaceMeta } from "./settings";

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

  it("keeps project catalogs isolated and discards past Kimi permission preferences", () => {
    const entry = { configOptions: [], updatedAtMs: 1 };
    saveHarnessCatalog({
      kimi: { ...entry, defaultMode: "auto", defaultModel: "configured" },
      pi: entry,
      workspaces: { pi: { "/path/to/one": entry }, opencode: { "/path/to/two": entry } },
    });
    const restored = loadHarnessCatalog();
    expect(restored.pi).toBeUndefined();
    expect(getHarnessCatalogEntry(restored, "pi", "/path/to/one/")).toEqual(entry);
    expect(getHarnessCatalogEntry(restored, "pi", "/path/to/two")).toBeUndefined();
    expect(getHarnessCatalogEntry(restored, "opencode", "/path/to/two")).toEqual(entry);
    expect(getHarnessCatalogEntry(restored, "kimi", "/path/to/one")).toMatchObject({ defaultMode: "auto", defaultModel: "configured" });
    saveAcpDefaults({ kimi: { mode: "yolo", model: "configured" } });
    expect(loadAcpDefaults()).toEqual({ kimi: { model: "configured" } });
  });

  it("persists and clamps the sidebar width", () => {
    expect(loadWorkspaceMeta().sidebarWidth).toBe(268);
    saveWorkspaceMeta({ ...loadWorkspaceMeta(), sidebarWidth: 350 });
    expect(loadWorkspaceMeta().sidebarWidth).toBe(350);
    saveWorkspaceMeta({ ...loadWorkspaceMeta(), sidebarWidth: 900 });
    expect(loadWorkspaceMeta().sidebarWidth).toBe(480);
    saveWorkspaceMeta({ ...loadWorkspaceMeta(), sidebarWidth: 100 });
    expect(loadWorkspaceMeta().sidebarWidth).toBe(220);
  });

  it("sanitizes the agent filter and side-session cleanup IDs", () => {
    expect(loadWorkspaceMeta().sidebarHarnessFilter).toBe("all");
    saveWorkspaceMeta({ ...loadWorkspaceMeta(), sidebarHarnessFilter: "antigravity", acpSideSessionIds: ["abc12345"] });
    expect(loadWorkspaceMeta()).toMatchObject({ sidebarHarnessFilter: "antigravity", acpSideSessionIds: ["abc12345"] });
    localStorage.setItem("claude-helm.workspace-meta", JSON.stringify({ sidebarHarnessFilter: "other", acpSideSessionIds: ["abc12345", 3] }));
    expect(loadWorkspaceMeta()).toMatchObject({ sidebarHarnessFilter: "all", acpSideSessionIds: ["abc12345"] });
  });

  it("defaults sidebarSort to manual and sanitizes manualProjectOrder and archivedCardIndex", () => {
    expect(loadWorkspaceMeta().sidebarSort).toBe("manual");
    expect(loadWorkspaceMeta().manualProjectOrder).toEqual([]);
    expect(loadWorkspaceMeta().archivedCardIndex).toBe(0);
    saveWorkspaceMeta({ ...loadWorkspaceMeta(), sidebarSort: "recent", manualProjectOrder: ["/p/a", "/p/b"], archivedCardIndex: 2 });
    expect(loadWorkspaceMeta()).toMatchObject({ sidebarSort: "recent", manualProjectOrder: ["/p/a", "/p/b"], archivedCardIndex: 2 });
    localStorage.setItem(
      "claude-helm.workspace-meta",
      JSON.stringify({
        sidebarSort: "invalid",
        manualOrder: ["s1", "", 42],
        manualProjectOrder: ["/p/a", "", 99],
        archivedCardIndex: -3,
      }),
    );
    expect(loadWorkspaceMeta()).toMatchObject({
      sidebarSort: "manual",
      manualOrder: ["s1"],
      manualProjectOrder: ["/p/a"],
      archivedCardIndex: 0,
    });
    localStorage.setItem("claude-helm.workspace-meta", JSON.stringify({ archivedCardIndex: 1.5 }));
    expect(loadWorkspaceMeta().archivedCardIndex).toBe(0);
  });

  it("persists and sanitizes commit message runtime, model, and effort preferences", () => {
    expect(loadSettings()).toMatchObject({ commitHarness: "auto", commitModel: "", commitEffort: "" });
    localStorage.setItem(
      "claude-helm.settings",
      JSON.stringify({ commitHarness: "antigravity", commitModel: " gemini-3-pro ", commitEffort: " high " }),
    );
    expect(loadSettings()).toMatchObject({
      commitHarness: "antigravity",
      commitModel: "gemini-3-pro",
      commitEffort: "high",
    });
    localStorage.setItem(
      "claude-helm.settings",
      JSON.stringify({ commitHarness: "kimi", commitModel: 123, commitEffort: null }),
    );
    expect(loadSettings()).toMatchObject({ commitHarness: "auto", commitModel: "", commitEffort: "" });
  });
});
