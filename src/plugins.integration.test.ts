import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createMockBridge } from "./bridge/mock";
import type { Bridge, PluginInfo } from "./bridge/types";
import { canLaunchTab, useApp } from "./app-store";
import { HARNESSES, registerPlugins } from "./harness";

const mock = createMockBridge("default");
vi.mock("./bridge", () => ({
  bridge: new Proxy({} as Bridge, { get: (_, key) => mock[key as keyof Bridge] }),
}));

const row: PluginInfo = {
  id: "plugin.example", name: "Example", status: "ready", enabled: true,
  version: "0.1.2", apiVersion: "1.0.0", root: "/example", source: "/example",
  message: "", capabilities: ["session.list", "session.resume", "session.fork"],
  settings: [], values: {},
};
const app = useApp.getState;
beforeAll(async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("window", { location: { search: "" }, matchMedia: () => ({ matches: false }) });
  vi.stubGlobal("document", { visibilityState: "hidden", documentElement: { dataset: {} } });
  mock.pluginManage = async () => [row];
  const list = mock.acpListSessions;
  mock.acpListSessions = async harness => harness === row.id
    ? [{ sessionId: "native", cwd: "/example", title: "Plugin chat", updatedAt: null }]
    : list(harness);
  await app().boot();
});
afterAll(() => {
  registerPlugins([]);
  vi.unstubAllGlobals();
});

it("opens and forks external history with native IDs, then isolates an incompatible plugin", async () => {
  const start = vi.spyOn(mock, "acpStart");
  const fork = vi.spyOn(mock, "acpForkSession").mockResolvedValue("branch");
  const claude = vi.spyOn(mock, "startSession");
  await vi.waitFor(() => expect(app().sessions.some(s => s.id === "plugin.example:native")).toBe(true), { timeout: 3000 });
  const history = app().sessions.find(s => s.id === "plugin.example:native")!;
  await app().openSession(history);
  const main = app().activeTabId!;
  const tab = () => app().tabs[main];
  await vi.waitFor(() => expect(tab().chat.status).toBe("idle"));
  expect(start).toHaveBeenCalledWith(expect.objectContaining({ harness: row.id, resumeSessionId: "native" }));
  expect(tab().chat.sessionId).toBe(history.id);
  expect(app().createSideChatThread(main)).toBeNull();
  const send = vi.spyOn(mock, "acpPrompt");
  await app().compactContext(main);
  expect(send).not.toHaveBeenCalled();
  await app().forkAcpSession(main);
  expect(fork).toHaveBeenCalledWith(row.id, "native", history.cwd);
  const branch = app().activeTabId!;
  await vi.waitFor(() => expect(app().tabs[branch].chat.status).toBe("idle"));
  expect(app().tabs[branch].chat.sessionId).toBe("plugin.example:branch");
  await app().stopProcess(branch);
  await app().stopProcess(main);
  mock.pluginManage = async () => [{ ...row, status: "incompatible", message: "需要更新" }];
  await app().managePlugins();
  await vi.waitFor(() => expect(app().plugins[0].status).toBe("incompatible"));
  expect(canLaunchTab(app(), tab())).toBe(false);
  expect(tab().chat.sessionId).toBe(history.id);
  expect(HARNESSES.some(h => h.id === row.id)).toBe(false);
  expect(HARNESSES.some(h => h.id === "codex")).toBe(true);
  expect(claude).not.toHaveBeenCalled();
});
