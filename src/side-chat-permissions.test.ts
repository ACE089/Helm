import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createMockBridge } from "./bridge/mock";
import type { AcpConfigOption, Bridge, SessionEventPayload, UiMode } from "./bridge/types";
import { sideChatOptions, sideChatPermissionOptions, useApp } from "./app-store";
import { createChatState } from "./chat/reducer";
import type { HarnessId } from "./harness";
import { SideChatPermissionPill } from "./ui/SideChatPane";

const mock = createMockBridge("default");
vi.mock("./bridge", () => ({ bridge: new Proxy({} as Bridge, { get: (_, key) => mock[key as keyof Bridge] }) }));
const app = useApp.getState;
let emit: (payload: SessionEventPayload) => void;
const nativeMode = (value: string, id = "mode"): AcpConfigOption => ({
  id, category: "mode", name: "Mode", currentValue: value,
  options: ["default", "plan", "auto", "ask", "review", "full", "custom"].map(value => ({ value, name: value })),
});

beforeAll(async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("window", { location: { search: "" }, matchMedia: () => ({ matches: false }) });
  vi.stubGlobal("document", { visibilityState: "hidden", documentElement: { dataset: {} } });
  vi.spyOn(mock, "onSessionEvent").mockImplementation(async handler => { emit = handler; return () => {}; });
  await app().boot();
});
afterAll(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
beforeEach(() => {
  vi.restoreAllMocks();
  useApp.setState({ tabs: {}, activeTabId: null, sideChats: {}, rightPanels: {},
    guardEnabled: false, localClaudeBin: "/example/claude", toast: null,
  });
  vi.spyOn(mock, "acpStart").mockResolvedValue(undefined);
  vi.spyOn(mock, "acpPrompt").mockResolvedValue(undefined);
  vi.spyOn(mock, "acpSetConfig").mockResolvedValue(undefined);
  vi.spyOn(mock, "acpStopWait").mockResolvedValue(true);
  vi.spyOn(mock, "setPermissionMode").mockResolvedValue(undefined);
  vi.spyOn(mock, "sendUserMessage").mockResolvedValue(undefined);
  vi.spyOn(mock, "startSession").mockImplementation(async args => {
    queueMicrotask(() => emit({ tabId: args.tabId, event: { kind: "init", response: { models: [] } } }));
  });
});

function makeMain(harness: HarnessId, value: string, live = true, id = "mode") {
  app().setHarness(harness);
  app().newChat("/path/to/workspace");
  const main = app().activeTabId!;
  const native = harness !== "claude";
  useApp.setState(state => ({ tabs: { ...state.tabs, [main]: {
    ...state.tabs[main], harness, live, mode: native ? "default" : value as UiMode,
    acpSkipPermissions: native && value === "bypass", acpConfig: { [id]: live ? "default" : value },
    chat: createChatState({ harness, status: "idle", cliMode: native || value === "bypass" ? "default" : value as UiMode,
      ...(native ? { acp: { commands: [], supportsImages: true, configOptions: [nativeMode(value === "bypass" ? "default" : value, id)] } } : {}),
    }),
  } } }));
  return main;
}
const thread = (main: string, side: string) => app().sideChats[main].threads.find(t => t.id === side)!;
function markLive(main: string, side: string, value = "default", id = "mode") {
  useApp.setState(state => ({ sideChats: { ...state.sideChats, [main]: {
    ...state.sideChats[main], threads: state.sideChats[main].threads.map(t => t.id === side ? {
      ...t, live: true, acpReady: true, startToken: 42, acpSessionId: "side-session",
      acpSkipPermissions: value === "bypass",
      chat: { ...t.chat, acp: { commands: [], supportsImages: true, configOptions: [nativeMode(value === "bypass" ? "default" : value, id)] } },
    } : t),
  } } }));
}

it.each(["default", "auto", "acceptEdits", "plan", "bypass"] as const)("inherits Claude %s at creation and keeps the selection independent", async value => {
  const main = makeMain("claude", value);
  const side = app().createSideChatThread(main)!;
  expect(thread(main, side).mode).toBe(value);
  useApp.setState(state => ({ tabs: { ...state.tabs, [main]: { ...state.tabs[main], mode: "default", live: false } } }));
  expect(sideChatPermissionOptions(app(), app().tabs[main], thread(main, side)).claudeMode).toBe(value);
  await app().sendSideChat("hello", main, side);
  expect(mock.startSession).toHaveBeenCalledWith(expect.objectContaining({ tabId: `btw:${main}:${side}`, mode: value }));
});

it.each(["codex", "antigravity", "pi", "opencode", "kimi"] as const)("inherits the live %s permission and its native config ID", async harness => {
  const main = makeMain(harness, "plan", true, "permission");
  const side = app().createSideChatThread(main)!;
  const expected = [{ configId: "permission", value: "plan" }];
  expect(thread(main, side).acpConfig).toEqual({ permission: "plan" });
  expect(sideChatOptions(app(), app().tabs[main], thread(main, side)).initial).toEqual(expect.arrayContaining(expected));
  await app().sendSideChat("hello", main, side);
  expect(mock.acpStart).toHaveBeenCalledWith(expect.objectContaining({ tabId: `btw:${main}:${side}`, initialConfig: expect.arrayContaining(expected) }));
});

it.each(["open", "launcher", "quote", "draft", "btw"] as const)("inherits permissions through the %s creation entry point", async entry => {
  const main = makeMain("claude", "bypass");
  if (entry === "open") app().openSideChat(main);
  if (entry === "launcher") app().chooseLauncherEntry("side_chat", main);
  if (entry === "quote") app().askInSideChat("quoted text", main);
  if (entry === "draft") app().setSideChatDraft("draft", main);
  if (entry === "btw") { app().setDraft("/btw hello"); await app().send(); }
  expect(app().sideChats[main].threads.every(t => t.mode === "bypass")).toBe(true);
});

it("switches Claude permission only on the side process and reflects it in the input toolbar", async () => {
  const main = makeMain("claude", "default");
  const side = app().createSideChatThread(main)!;
  markLive(main, side);
  await app().setSidePermission(main, side, "bypass");
  expect(mock.setPermissionMode).toHaveBeenCalledExactlyOnceWith(`btw:${main}:${side}`, "bypass");
  expect(thread(main, side).mode).toBe("bypass");
  expect(app().tabs[main].mode).toBe("default");
  expect(renderToStaticMarkup(React.createElement(SideChatPermissionPill, { tab: app().tabs[main], thread: thread(main, side) }))).toContain("全放行");
});

it.each(["codex", "antigravity", "pi", "opencode", "kimi"] as const)("changes live %s permission without stopping the main or side conversation", async harness => {
  const main = makeMain(harness, "default", true, "permission");
  const side = app().createSideChatThread(main)!;
  markLive(main, side, "default", "permission");
  await app().setSidePermission(main, side, "plan");
  expect(mock.acpSetConfig).toHaveBeenCalledExactlyOnceWith(`btw:${main}:${side}`, "permission", "plan");
  expect(mock.acpStopWait).not.toHaveBeenCalled();
  expect(sideChatPermissionOptions(app(), app().tabs[main], thread(main, side)).value).toBe("plan");
  expect(app().tabs[main].chat.acp?.configOptions[0].currentValue).toBe("default");
});

it("inherits Antigravity Turbo at launch without sending a synthetic ACP mode", async () => {
  const main = makeMain("antigravity", "bypass");
  const side = app().createSideChatThread(main)!;
  await app().sendSideChat("hello", main, side);
  expect(mock.acpStart).toHaveBeenCalledWith(expect.objectContaining({ dangerouslySkipPermissions: true }));
  expect(vi.mocked(mock.acpStart).mock.calls[0][0].initialConfig).not.toEqual(expect.arrayContaining([
    expect.objectContaining({ value: "bypass" }),
  ]));
});

it("inherits Codex full access as a native permission without enabling Turbo", async () => {
  const main = makeMain("codex", "full");
  const side = app().createSideChatThread(main)!;
  await app().sendSideChat("hello", main, side);
  const launch = vi.mocked(mock.acpStart).mock.calls[0][0];
  expect(launch.initialConfig).toContainEqual({ configId: "mode", value: "full" });
  expect(launch.dangerouslySkipPermissions).not.toBe(true);
});

it("inherits a permission selected after the main process stopped using its native option ID", () => {
  const main = makeMain("antigravity", "plan", false, "permission");
  const side = app().createSideChatThread(main)!;
  expect(thread(main, side).acpConfig).toEqual({ permission: "plan" });
  expect(sideChatOptions(app(), app().tabs[main], thread(main, side)).initial)
    .toContainEqual({ configId: "permission", value: "plan" });
});

it("recycles only an idle Antigravity side process when entering Turbo and preserves its session", async () => {
  const main = makeMain("antigravity", "default");
  const side = app().createSideChatThread(main)!;
  markLive(main, side);
  await app().setSidePermission(main, side, "bypass");
  expect(mock.acpStopWait).toHaveBeenCalledExactlyOnceWith(`btw:${main}:${side}`);
  expect(thread(main, side)).toMatchObject({ live: false, acpSessionId: "side-session" });
  await app().sendSideChat("next", main, side);
  expect(mock.acpStart).toHaveBeenCalledWith(expect.objectContaining({
    resumeSessionId: "side-session", resumeWithoutReplay: true, dangerouslySkipPermissions: true,
  }));
  expect(app().tabs[main].live).toBe(true);
});

it("keeps the previous permission after a failed change and never resurrects a closed side thread", async () => {
  const main = makeMain("claude", "default");
  const side = app().createSideChatThread(main)!;
  markLive(main, side);
  vi.mocked(mock.setPermissionMode).mockRejectedValueOnce(new Error("change failed"));
  await app().setSidePermission(main, side, "bypass");
  expect(thread(main, side).mode).toBe("default");
  let finish!: () => void;
  vi.mocked(mock.setPermissionMode).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const changing = app().setSidePermission(main, side, "bypass");
  app().closeSideChatThread(side, main);
  finish();
  await changing;
  expect(app().sideChats[main].threads.find(t => t.id === side)).toBeUndefined();
});

it.each(["codex", "antigravity"] as const)("blocks a busy %s change that requires an idle session", async harness => {
  const main = makeMain(harness, "default");
  const side = app().createSideChatThread(main)!;
  markLive(main, side, harness === "antigravity" ? "bypass" : "default");
  useApp.setState(state => ({ sideChats: { ...state.sideChats, [main]: {
    ...state.sideChats[main], threads: state.sideChats[main].threads.map(t => ({ ...t, chat: { ...t.chat, status: "running" } })),
  } } }));
  await app().setSidePermission(main, side, "plan");
  expect(mock.acpSetConfig).not.toHaveBeenCalled();
  expect(mock.acpStopWait).not.toHaveBeenCalled();
});
