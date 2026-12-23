import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createMockBridge } from "./bridge/mock";
import type { Bridge } from "./bridge/types";
import { useApp } from "./app-store";
import { createChatState } from "./chat/reducer";
import { loadAcpDefaults } from "./settings";

const mock = createMockBridge("default");
vi.mock("./bridge", () => ({
  bridge: new Proxy({} as Bridge, { get: (_, key) => mock[key as keyof Bridge] }),
}));

beforeAll(async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("window", { location: { search: "" }, matchMedia: () => ({ matches: false }) });
  vi.stubGlobal("document", { visibilityState: "hidden", documentElement: { dataset: {} } });
  await useApp.getState().boot();
});
afterAll(() => vi.unstubAllGlobals());

it.each([
  ["antigravity", "default", false],
  ["antigravity", "plan", false],
  ["antigravity", "bypass", true],
  ["codex", "ask", false],
  ["codex", "review", false],
  ["codex", "full", false],
  ["codex", "custom", false],
] as const)("inherits %s %s permission before starting the fork", async (harness, mode, turbo) => {
  const app = useApp.getState;
  app().newChat("/path/to/workspace");
  const sourceId = app().activeTabId!;
  useApp.setState(state => ({ tabs: { ...state.tabs, [sourceId]: {
    ...state.tabs[sourceId], harness, live: true, acpSkipPermissions: turbo,
    // The live mode must take precedence over a stale startup setting.
    acpConfig: { mode: "default" },
    chat: createChatState({ harness, sessionId: "agy-demo-1", status: "idle", acp: {
      configOptions: [{ id: "mode", currentValue: turbo ? "default" : mode, name: "Mode", options: [] }],
      commands: [], supportsImages: true,
    } }),
  } } }));
  const defaults = loadAcpDefaults();
  const starts = vi.spyOn(mock, "acpStart");
  await app().forkAcpSession(sourceId);
  const forkId = app().activeTabId!;
  expect(forkId).not.toBe(sourceId);
  expect(app().tabs[forkId].acpConfig).toEqual({ mode });
  expect(starts).toHaveBeenLastCalledWith(expect.objectContaining({
    tabId: forkId, harness,
    initialConfig: turbo ? [] : [{ configId: "mode", value: mode }],
  }));
  expect(Boolean(starts.mock.calls.at(-1)?.[0].dangerouslySkipPermissions)).toBe(turbo);
  expect(loadAcpDefaults()).toEqual(defaults);
  await vi.waitFor(() => expect(app().tabs[forkId].chat.status).toBe("idle"));
  await app().stopProcess(forkId);
  await app().stopProcess(sourceId);
  starts.mockRestore();
});

it("captures an earlier-turn fork's custom permission ID before asynchronous cloning", async () => {
  const app = useApp.getState;
  app().newChat("/path/to/workspace");
  const sourceId = app().activeTabId!;
  useApp.setState(state => ({ tabs: { ...state.tabs, [sourceId]: {
    ...state.tabs[sourceId], harness: "antigravity", live: false,
    acpConfig: { permission: "default" },
    chat: createChatState({ harness: "antigravity", sessionId: "agy-demo-1", status: "idle",
      items: [{ kind: "assistant", id: "reply", messageId: "reply", acpMessageId: "step-1", blocks: [], streamed: false }],
      acp: { configOptions: [{ id: "permission", category: "mode", name: "Mode", currentValue: "plan", options: [] }], commands: [], supportsImages: true },
    }),
  } } }));
  let resolveFork!: (id: string) => void;
  const fork = vi.spyOn(mock, "acpForkSession").mockReturnValueOnce(new Promise(resolve => { resolveFork = resolve; }));
  const starts = vi.spyOn(mock, "acpStart");
  const pending = app().forkAcpSession(sourceId, "reply");
  useApp.setState(state => ({ tabs: { ...state.tabs, [sourceId]: { ...state.tabs[sourceId], acpConfig: { permission: "default" } } } }));
  resolveFork("permission-fork");
  await pending;
  const forkId = app().activeTabId!;
  expect(fork).toHaveBeenCalledWith("antigravity", "agy-demo-1", "/path/to/workspace", "step-1");
  expect(starts).toHaveBeenLastCalledWith(expect.objectContaining({ initialConfig: [{ configId: "permission", value: "plan" }] }));
  await vi.waitFor(() => expect(app().tabs[forkId].chat.status).toBe("idle"));
  await app().stopProcess(forkId);
  fork.mockRestore();
  starts.mockRestore();
});

it.each([false, true])("preserves Claude permission when persisted history fails: %s", async (fallback) => {
  const app = useApp.getState;
  app().newChat("/path/to/workspace");
  const sourceId = app().activeTabId!;
  useApp.setState(state => ({ tabs: { ...state.tabs, [sourceId]: {
    ...state.tabs[sourceId], harness: "claude", mode: "bypass",
    chat: createChatState({ sessionId: "source", status: "idle" }),
  } } }));
  const fork = vi.spyOn(mock, "forkSession");
  if (fallback) fork.mockRejectedValueOnce(new Error("history unavailable"));
  else fork.mockResolvedValueOnce({ sessionId: "claude-fork", cwd: "/path/to/workspace", truncated: false, lines: [] });
  await app().forkFromMessage(sourceId, null);
  expect(app().tabs[app().activeTabId!].mode).toBe("bypass");
  fork.mockRestore();
});

it("inherits a permission selected after stopping the source session", async () => {
  const app = useApp.getState;
  app().newChat("/path/to/workspace");
  const sourceId = app().activeTabId!;
  useApp.setState(state => ({ tabs: { ...state.tabs, [sourceId]: {
    ...state.tabs[sourceId], harness: "antigravity", live: false, acpConfig: {},
    chat: createChatState({ harness: "antigravity", sessionId: "agy-demo-1", status: "idle", acp: {
      configOptions: [{ id: "mode", name: "Mode", currentValue: "default", options: [] }], commands: [], supportsImages: true,
    } }),
  } } }));
  const starts = vi.spyOn(mock, "acpStart");
  await app().setAcpConfig("mode", "plan");
  expect(starts).not.toHaveBeenCalled();
  await app().forkAcpSession(sourceId);
  expect(starts).toHaveBeenLastCalledWith(expect.objectContaining({ initialConfig: [{ configId: "mode", value: "plan" }] }));
  const forkId = app().activeTabId!;
  await vi.waitFor(() => expect(app().tabs[forkId].chat.status).toBe("idle"));
  await app().stopProcess(forkId);
  starts.mockRestore();
});
