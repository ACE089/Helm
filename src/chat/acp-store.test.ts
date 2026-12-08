import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createMockBridge } from "../bridge/mock";
import type { Bridge, SessionSummary } from "../bridge/types";
import { saveAcpDefaults } from "../settings";

const mockBridge = createMockBridge("guard-down");

vi.mock("../bridge", () => ({
  bridge: new Proxy({} as Bridge, {
    get(_target, property) {
      return mockBridge[property as keyof Bridge];
    },
  }),
}));

import { useApp } from "../app-store";

beforeAll(async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("window", { location: { search: "" }, matchMedia: () => ({ matches: false }) });
  vi.stubGlobal("document", { visibilityState: "hidden", documentElement: { dataset: {} } });
  vi.spyOn(mockBridge, "harnessStatus").mockResolvedValue({
    id: "antigravity", label: "Antigravity", installed: false, binPath: null, version: null,
  });
  await useApp.getState().boot();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe("ACP resumed sessions", () => {
  it("does not apply new-chat defaults and sends the user's queued prompt after loading", async () => {
    const defaults = { antigravity: { model: "gemini-carbon", mode: "plan", thought_level: "low" } };
    saveAcpDefaults(defaults);
    useApp.setState({ acpDefaults: defaults });
    const starts = vi.spyOn(mockBridge, "acpStart");
    const prompts = vi.spyOn(mockBridge, "acpPrompt");
    const summary: SessionSummary = {
      id: "agy-demo-1", path: "", cwd: "/Users/demo/app", projectName: "app",
      title: "项目探索", modifiedAtMs: 0, harness: "antigravity",
    };

    await useApp.getState().openSession(summary);
    const tabId = useApp.getState().activeTabId!;
    expect(useApp.getState().tabs[tabId].acpConfig).toEqual({});
    expect(starts).toHaveBeenCalledWith({
      tabId, harness: "antigravity", cwd: "/Users/demo/app", resumeSessionId: "agy-demo-1", initialConfig: [],
    });
    expect(useApp.getState().guard?.canLaunch).toBe(false);
    expect(useApp.getState().tabs[tabId].chat.status).toBe("starting");

    useApp.getState().setDraft("继续这个任务");
    await useApp.getState().send();
    expect(useApp.getState().tabs[tabId].queuedPrompts).toEqual(["继续这个任务"]);
    expect(prompts).not.toHaveBeenCalled();

    await vi.waitFor(() => {
      expect(prompts).toHaveBeenCalledTimes(1);
      expect(prompts).toHaveBeenCalledWith(tabId, "继续这个任务", []);
    }, { timeout: 2000 });
    await vi.waitFor(() => {
      const tab = useApp.getState().tabs[tabId];
      expect(tab.queuedPrompts).toEqual([]);
      expect(tab.chat.status).toBe("idle");
      expect(tab.chat.items.filter((item) => item.kind === "user").map((item) => item.text))
        .toEqual(["请概述这个项目", "继续这个任务"]);
      expect(tab.chat.items.some((item) => item.kind === "turn_end")).toBe(true);
    }, { timeout: 2000 });
    await useApp.getState().stopProcess(tabId);
  });
});
