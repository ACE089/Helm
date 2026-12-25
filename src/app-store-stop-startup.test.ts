import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { useApp } from "./app-store";
import { createMockBridge } from "./bridge/mock";
import type { Bridge, SessionEventPayload } from "./bridge/types";
import type { HarnessId } from "./harness";
import { useReviewStore } from "./review/store";
import { createChatState, reduceChat } from "./chat/reducer";

const mock = createMockBridge("default");
vi.mock("./bridge", () => ({
  bridge: new Proxy({} as Bridge, { get: (_, key) => mock[key as keyof Bridge] }),
}));
const app = useApp.getState;
let emit: (payload: SessionEventPayload) => void;
const flush = () => new Promise(resolve => setTimeout(resolve, 30));
function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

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
  useApp.setState({ tabs: {}, activeTabId: null, guardEnabled: false, localClaudeBin: "/example/claude" });
  vi.spyOn(mock, "stopSession").mockResolvedValue(undefined);
  vi.spyOn(mock, "acpStopWait").mockResolvedValue(true);
  vi.spyOn(mock, "sendUserMessage").mockResolvedValue(undefined);
  vi.spyOn(mock, "acpPrompt").mockResolvedValue(undefined);
  vi.spyOn(useReviewStore.getState(), "beginTurnCapture").mockResolvedValue(null);
});

function makeTab(harness: HarnessId) {
  app().setHarness(harness);
  app().newChat("/path/to/workspace");
  app().setDraft("first message");
  const id = app().activeTabId!;
  return { id, tab: () => app().tabs[id] };
}

it.each(["claude", "codex", "antigravity"] as const)(
  "%s cancels immediately before launch completes and serializes an immediate resend",
  async harness => {
    const { id, tab } = makeTab(harness);
    const gate = deferred();
    const start = harness === "claude"
      ? vi.spyOn(mock, "startSession").mockImplementationOnce(() => gate.promise).mockResolvedValue(undefined)
      : vi.spyOn(mock, "acpStart").mockImplementationOnce(() => gate.promise).mockResolvedValue(undefined);
    const interrupt = vi.spyOn(mock, "interrupt");
    const cancel = vi.spyOn(mock, "acpCancel");
    const first = app().send();
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    const stopping = app().stop(id);
    expect(tab().chat.status).toBe("idle");
    expect(tab().chat.items.at(-1)).toMatchObject({ kind: "turn_end", interrupted: true });
    expect(tab().draft).toBe("first message");
    expect(tab().lastError).toBe(false);
    await app().stop(id);
    expect(interrupt).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();

    app().setDraft("second message");
    const second = app().send();
    await flush();
    expect(start).toHaveBeenCalledTimes(1);
    emit({ tabId: id, event: { kind: "acp_error", during: "start", message: "late startup failure", code: null, authRequired: false } });
    await flush();
    expect(tab().lastError).toBe(false);
    gate.resolve();
    await Promise.all([first, stopping, second]);
    expect(start).toHaveBeenCalledTimes(2);
    const send = harness === "claude" ? mock.sendUserMessage : mock.acpPrompt;
    expect(send).toHaveBeenCalledExactlyOnceWith(id, "second message", []);
    expect(tab().chat.items.filter(item => item.kind === "notice" && item.level === "error")).toEqual([]);
    expect(tab().chat.items.filter(item => item.kind === "turn_end")).toHaveLength(1);
    await app().stopProcess(id);
  },
);

it("suppresses a launch rejection after cancellation and preserves a newer draft", async () => {
  const { id, tab } = makeTab("claude");
  const gate = deferred();
  const start = vi.spyOn(mock, "startSession").mockImplementationOnce(() => gate.promise);
  const sending = app().send();
  await vi.waitFor(() => expect(start).toHaveBeenCalled());
  app().setDraft("new draft");
  const stopping = app().stop(id);
  gate.reject({ code: "not_running", message: "session is not running" });
  await Promise.all([sending, stopping]);
  expect(tab()).toMatchObject({ live: false, draft: "new draft", lastError: false });
  expect(tab().chat.status).toBe("idle");
  expect(tab().chat.items.filter(item => item.kind === "notice")).toEqual([]);
  expect(mock.sendUserMessage).not.toHaveBeenCalled();
});

it("cancels preparation on a warm process without sending after its snapshot completes", async () => {
  const { id, tab } = makeTab("claude");
  useApp.setState(s => ({ tabs: { ...s.tabs, [id]: { ...s.tabs[id], live: true } } }));
  const gate = deferred();
  vi.mocked(useReviewStore.getState().beginTurnCapture).mockImplementationOnce(async () => {
    await gate.promise;
    return null;
  });
  const sending = app().send();
  await vi.waitFor(() => expect(tab().chat.items.at(-1)?.kind).toBe("user"));
  const stopping = app().stop(id);
  expect(tab().chat.items.at(-1)).toMatchObject({ kind: "turn_end", interrupted: true });
  gate.resolve();
  await Promise.all([sending, stopping]);
  expect(mock.sendUserMessage).not.toHaveBeenCalled();
  expect(tab().draft).toBe("first message");
});

it("treats an already stopped process as successful cancellation", async () => {
  const { id, tab } = makeTab("claude");
  useApp.setState(s => ({ tabs: { ...s.tabs, [id]: {
    ...s.tabs[id], live: true,
    chat: reduceChat(s.tabs[id].chat, { kind: "local_user", text: "message", images: [] }, 100),
  } } }));
  vi.spyOn(mock, "interrupt").mockRejectedValue({ code: "not_running", message: "session is not running" });
  await app().stop(id);
  expect(tab().chat.items.at(-1)).toMatchObject({ kind: "turn_end", interrupted: true });
  expect(tab().chat.status).toBe("idle");
  expect(tab().lastError).toBe(false);
});

it("ignores an old waiting ACP prompt rejection after the next message starts", async () => {
  const { id, tab } = makeTab("antigravity");
  vi.spyOn(mock, "acpStart").mockResolvedValue(undefined);
  const gate = deferred();
  vi.mocked(mock.acpPrompt).mockImplementationOnce(() => gate.promise);
  const first = app().send();
  await vi.waitFor(() => expect(mock.acpPrompt).toHaveBeenCalledTimes(1));
  emit({ tabId: id, event: {
    kind: "acp_ready", sessionId: "session-main", loaded: false,
    agentName: "Mock", agentVersion: null, configOptions: [], supportsImages: true,
  } });
  await flush();
  await app().stop(id);
  expect(tab().chat.status).toBe("idle");
  app().setDraft("next message");
  await app().send();
  gate.reject({ code: "not_running", message: "session is not running" });
  await first;
  expect(tab().lastError).toBe(false);
  expect(tab().chat.status).toBe("running");
  expect(tab().chat.items.filter(item => item.kind === "notice")).toEqual([]);
  expect(mock.acpPrompt).toHaveBeenLastCalledWith(id, "next message", []);
  await app().stopProcess(id);
});

it("returns a cancelled queued prompt to its queue without automatically sending it", async () => {
  const { id, tab } = makeTab("claude");
  app().enqueuePrompt("queued message", id);
  const gate = deferred();
  const start = vi.spyOn(mock, "startSession").mockImplementationOnce(() => gate.promise);
  const sending = app().continueQueue(id);
  await vi.waitFor(() => expect(start).toHaveBeenCalled());
  const stopping = app().stop(id);
  expect(tab().chat.status).toBe("idle");
  expect(tab().queuedPrompts).toEqual(["queued message"]);
  gate.resolve();
  await Promise.all([sending, stopping]);
  expect(mock.sendUserMessage).not.toHaveBeenCalled();
  expect(tab().queuedPrompts).toEqual(["queued message"]);
});

it("keeps a completed result intact when cancelling session startup without a new turn", () => {
  let chat = reduceChat(createChatState(), { kind: "local_user", text: "old message", images: [] }, 100);
  chat = reduceChat(chat, { kind: "cli", value: { type: "result", duration_ms: 10, result: "done" } }, 110);
  const result = chat.items.at(-1);
  chat = reduceChat(chat, { kind: "local_status", status: "starting" }, 120);
  chat = reduceChat(chat, { kind: "local_cancel" }, 130);
  expect(chat.status).toBe("idle");
  expect(chat.items.at(-2)).toEqual(result);
  expect(chat.items.at(-1)).toMatchObject({ kind: "notice", level: "info", text: "用户已取消执行" });
});
