import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { useApp } from "./app-store";
import { createMockBridge } from "./bridge/mock";
import type { Bridge, SessionEventPayload } from "./bridge/types";
import type { HarnessId } from "./harness";
import { useReviewStore } from "./review/store";
import { createChatState, reduceChat } from "./chat/reducer";
import { stepComposerHistory } from "./chat/input-history";
import { loadAcpDefaults } from "./settings";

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

const image = { id: "attachment", mediaType: "image/png", data: "YWJj" };
const ready = {
  kind: "acp_ready", sessionId: "session-main", loaded: false,
  agentName: "Mock", agentVersion: null, configOptions: [], supportsImages: true,
} as const;

function warmTab() {
  const handle = makeTab("antigravity");
  const { id, tab } = handle;
  useApp.setState(s => ({ tabs: { ...s.tabs, [id]: {
    ...tab(), live: true, chat: reduceChat(tab().chat, { ...ready, configOptions: [] }, 1),
  } } }));
  return handle;
}

it("finishes an explicit send in its original tab when history loads after switching tabs", async () => {
  const { id, tab } = makeTab("antigravity");
  useApp.setState(s => ({ tabs: { ...s.tabs, [id]: {
    ...tab(), task: { paused: true, restored: true },
    chat: { ...tab().chat, sessionId: "session-main" },
  } } }));
  const start = vi.spyOn(mock, "acpStart").mockResolvedValue(undefined);
  const sending = app().send();
  await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
  app().setDraft("first message");
  app().newChat("/path/to/other");
  app().setDraft("another conversation");
  const other = app().activeTabId!;
  expect(other).not.toBe(id);
  emit({ tabId: id, event: { ...ready, loaded: true, configOptions: [] } });
  await sending;
  expect(mock.acpPrompt).toHaveBeenCalledExactlyOnceWith(id, "first message", []);
  expect(app().activeTabId).toBe(other);
  expect(app().tabs[other].draft).toBe("another conversation");
  expect(tab().draft).toBe("");
});

it("keeps the first image-only send ahead of a queued message when readiness arrives before start returns", async () => {
  const { id, tab } = makeTab("antigravity");
  app().setDraft("");
  app().addImages([image]);
  const gate = deferred();
  const start = vi.spyOn(mock, "acpStart").mockImplementation(() => gate.promise);
  const first = app().send();
  await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
  app().setDraft("follow-up");
  await app().send();
  emit({ tabId: id, event: { ...ready, configOptions: [] } });
  await flush();
  expect(tab().chat.status).toBe("starting");
  expect(tab().queuedPrompts).toEqual(["follow-up"]);
  expect(mock.acpPrompt).not.toHaveBeenCalled();
  gate.resolve();
  await first;
  expect(mock.acpPrompt).toHaveBeenCalledExactlyOnceWith(id, expect.any(String), [{ data: image.data, mediaType: image.mediaType }]);
  emit({ tabId: id, event: { kind: "acp_turn_end", stopReason: "end_turn", usage: null } });
  await vi.waitFor(() => expect(mock.acpPrompt).toHaveBeenCalledTimes(2));
  expect(mock.acpPrompt).toHaveBeenLastCalledWith(id, "follow-up", []);
  expect(tab().queuedPrompts).toEqual([]);
});

it("reconnects a stale warm session only on a pre-write rejection and keeps one visible message", async () => {
  const { id, tab } = warmTab();
  const gate = deferred();
  const start = vi.spyOn(mock, "acpStart").mockImplementation(() => gate.promise);
  vi.mocked(mock.acpPrompt).mockRejectedValueOnce({ code: "not_running" });
  const sending = app().send();
  await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
  expect(tab().sending).toBe("reconnecting");
  expect(start.mock.calls[0][0]).toMatchObject({ resumeSessionId: "session-main", resumeWithoutReplay: true });
  gate.resolve();
  await sending;
  expect(mock.acpPrompt).toHaveBeenCalledTimes(2);
  expect(mock.acpPrompt).toHaveBeenLastCalledWith(id, "first message", []);
  expect(tab().chat.items.filter(i => i.kind === "user")).toHaveLength(1);
  expect(tab().sending).toBeUndefined();
  expect(tab().chat.status).toBe("running");
});

it.each(["auth_stale", "not_running", "io"])("preserves text and attachments on %s without unbounded or ambiguous replay", async code => {
  const { tab } = warmTab();
  app().addImages([image]);
  const start = vi.spyOn(mock, "acpStart").mockResolvedValue(undefined);
  vi.mocked(mock.acpPrompt).mockRejectedValue({ code, message: "send failed" });
  await app().send();
  expect(start).toHaveBeenCalledTimes(code === "io" ? 0 : 1);
  expect(mock.acpPrompt).toHaveBeenCalledTimes(code === "io" ? 1 : 2);
  expect(tab()).toMatchObject({ draft: "first message", lastError: true, chat: { status: "idle" } });
  expect(tab().attachments[0]).toMatchObject({ data: image.data });
  expect(tab().chat.items.some(i => i.kind === "user")).toBe(false);
  expect(tab().chat.items.at(-1)).toMatchObject({ kind: "notice", level: "error" });
});

it("returns a rejected queue entry and its image to the front, ready for a manual resend", async () => {
  const { id, tab } = makeTab("antigravity");
  app().enqueuePrompt("queued", id, [image]);
  app().enqueuePrompt("later", id);
  vi.spyOn(mock, "acpStart").mockResolvedValue(undefined);
  vi.mocked(mock.acpPrompt).mockRejectedValueOnce({ code: "not_running" });
  await app().continueQueue(id);
  expect(tab().queuedPrompts).toEqual(["queued", "later"]);
  expect(tab().task?.queuedImages?.[0]?.[0]?.data).toBe(image.data);
  expect(tab().chat.items.some(i => i.kind === "user")).toBe(false);
  expect(tab().task?.paused).toBe(true);
  await app().continueQueue(id);
  expect(mock.acpPrompt).toHaveBeenLastCalledWith(id, "queued", [image]);
  expect(tab().queuedPrompts).toEqual(["later"]);
  expect(tab().chat.items.filter(i => i.kind === "user")).toHaveLength(1);
});

it("keeps a newer draft and lets the user recover a rejected prompt with images without sending it", async () => {
  const { tab, id } = warmTab();
  app().addImages([image]);
  vi.mocked(mock.acpPrompt).mockImplementationOnce(async () => {
    app().setDraft("next draft");
    throw { code: "io", message: "write failed" };
  });
  await app().send();
  expect(tab().draft).toBe("next draft");
  expect(tab().chat.items.some(item => item.kind === "user")).toBe(false);
  const notice = tab().chat.items.at(-1)!;
  expect(notice).toMatchObject({ kind: "notice", unsent: { draft: "first message" } });
  app().recoverUnsent(id, notice.id);
  expect(tab().draft).toBe("first message");
  expect(tab().images).toEqual([image]);
  expect(tab().composerHistory?.savedDraft.draft).toBe("next draft");
  expect(tab().queuedPrompts).toEqual([]);
  expect(mock.acpPrompt).toHaveBeenCalledOnce();
});

it("preserves a startup error and returns the draft when the process fails before start resolves", async () => {
  const { id, tab } = makeTab("antigravity");
  vi.spyOn(mock, "acpStart").mockImplementationOnce(async () => {
    emit({ tabId: id, event: { kind: "acp_error", during: "start", message: "start failed", code: null, authRequired: false } });
  });
  await app().send();
  expect(tab()).toMatchObject({ live: false, draft: "first message", lastError: true, startingPrompt: null });
  expect(mock.acpPrompt).not.toHaveBeenCalled();
  expect(tab().chat.items.at(-1)).toMatchObject({ kind: "notice", text: expect.stringContaining("start failed") });
});

it("shows a startup exit even when the agent exits with code zero", async () => {
  const { id, tab } = makeTab("antigravity");
  vi.spyOn(mock, "acpStart").mockImplementationOnce(async () => {
    emit({ tabId: id, event: { kind: "exit", code: 0 } });
  });
  await app().send();
  expect(tab().live).toBe(false);
  expect(tab().draft).toBe("first message");
  expect(tab().chat.items.at(-1)).toMatchObject({ kind: "notice", text: "进程意外退出" });
  expect(mock.acpPrompt).not.toHaveBeenCalled();
});

it("does not retry an already completed prompt or interfere with a deliberate identical follow-up", async () => {
  const { id, tab } = warmTab();
  const gate = deferred();
  vi.mocked(mock.acpPrompt).mockImplementationOnce(() => gate.promise);
  const first = app().send();
  await vi.waitFor(() => expect(mock.acpPrompt).toHaveBeenCalledOnce());
  emit({ tabId: id, event: { kind: "acp_turn_end", stopReason: "end_turn", usage: null } });
  await flush();
  app().setDraft("first message");
  await app().send();
  gate.reject({ code: "not_running" });
  await first;
  expect(mock.acpPrompt).toHaveBeenCalledTimes(2);
  expect(tab().chat.items.filter(item => item.kind === "user")).toHaveLength(2);
  expect(tab().chat.status).toBe("running");
  expect(tab().lastError).toBe(false);
  expect(tab().draft).toBe("");
});

it("restores the selected Turbo launch flag on history without replacing the session model", async () => {
  const start = vi.spyOn(mock, "acpStart").mockResolvedValue(undefined);
  app().setAcpDefault("antigravity", "model", "new-chat-model");
  app().setAcpDefault("antigravity", "mode", "bypass");
  await app().openSession({
    id: "session-main", cwd: "/path/to/workspace", projectName: "workspace", path: "",
    title: "Example", modifiedAtMs: 0, harness: "antigravity",
  });
  const id = app().activeTabId!;
  expect(start.mock.calls[0][0]).toMatchObject({ dangerouslySkipPermissions: true, initialConfig: [] });
  emit({ tabId: id, event: { ...ready, loaded: true, configOptions: [] } });
  await flush();
  expect(app().tabs[id].acpSkipPermissions).toBe(true);
  vi.mocked(mock.acpStopWait).mockResolvedValueOnce(false);
  await app().setAcpConfig("mode", "default");
  expect(loadAcpDefaults().antigravity?.mode).toBe("bypass");
  expect(app().tabs[id].acpSkipPermissions).toBe(true);
  await app().setAcpConfig("mode", "default");
  expect(loadAcpDefaults().antigravity?.mode).toBe("default");
  expect(app().tabs[id].acpSkipPermissions).toBe(false);
  app().setAcpDefault("antigravity", "mode", null);
  app().setAcpDefault("antigravity", "model", null);
});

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
    expect(tab().chat.items).toEqual([]);
    expect(tab().chat.interruptRequested).toBe(false);
    expect(tab().startingPrompt).toBeNull();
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
    expect(tab().chat.items).toMatchObject([{ kind: "user", text: "second message" }]);
    await app().stopProcess(id);
  },
);

it("suppresses a launch rejection after cancellation and preserves a newer draft", async () => {
  const { id, tab } = makeTab("claude");
  app().addImages([image]);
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
  expect(tab().chat.items).toEqual([]);
  expect(stepComposerHistory([], tab().composerHistory, tab(), "down")?.draft).toMatchObject({
    draft: "first message", images: [image],
  });
  expect(mock.sendUserMessage).not.toHaveBeenCalled();
});

it("cancels preparation on a warm process without sending after its snapshot completes", async () => {
  const { id, tab } = makeTab("claude");
  app().addImages([image]);
  let chat = reduceChat(tab().chat, { kind: "local_user", text: "first message", images: [] }, 100);
  chat = reduceChat(chat, { kind: "cli", value: { type: "result", duration_ms: 10, result: "done" } }, 110);
  useApp.setState(s => ({ tabs: { ...s.tabs, [id]: { ...s.tabs[id], chat, live: true } } }));
  const gate = deferred();
  vi.mocked(useReviewStore.getState().beginTurnCapture).mockImplementationOnce(async () => {
    await gate.promise;
    return null;
  });
  const sending = app().send();
  await vi.waitFor(() => expect(tab().chat.items.at(-1)?.kind).toBe("user"));
  const stopping = app().stop(id);
  expect(tab().chat.items).toEqual(chat.items);
  gate.resolve();
  await Promise.all([sending, stopping]);
  expect(mock.sendUserMessage).not.toHaveBeenCalled();
  expect(tab().draft).toBe("first message");
  expect(tab().images).toEqual([image]);
});

it.each(["claude", "codex"] as const)("keeps a %s prompt that was written before initialization was reported", async harness => {
  const { id, tab } = makeTab(harness);
  vi.spyOn(mock, "startSession").mockResolvedValue(undefined);
  vi.spyOn(mock, "acpStart").mockResolvedValue(undefined);
  await app().send();
  expect(harness === "claude" ? mock.sendUserMessage : mock.acpPrompt).toHaveBeenCalledOnce();
  await app().stop(id);
  expect(tab().draft).toBe("");
  expect(tab().chat.items).toMatchObject([
    { kind: "user", text: "first message" }, { kind: "turn_end", interrupted: true },
  ]);
});

it.each(["success", "io", "not_running", "auth_stale"])("keeps a cancelled in-flight prompt until a pre-write rejection (%s)", async outcome => {
  const { id, tab } = makeTab("codex");
  const gate = deferred();
  vi.spyOn(mock, "acpStart").mockResolvedValue(undefined);
  vi.mocked(mock.acpPrompt).mockImplementationOnce(() => gate.promise);
  const sending = app().send();
  await vi.waitFor(() => expect(mock.acpPrompt).toHaveBeenCalledOnce());
  await app().stop(id);
  const interrupted = [{ kind: "user", text: "first message" }, { kind: "turn_end", interrupted: true }];
  expect(tab().chat.items).toMatchObject(interrupted);
  if (outcome === "success") gate.resolve();
  else gate.reject({ code: outcome });
  await sending;
  if (outcome === "not_running" || outcome === "auth_stale") {
    expect(tab().chat.items).toEqual([]);
    expect(tab().draft).toBe("first message");
  } else {
    expect(tab().chat.items).toMatchObject(interrupted);
  }
  expect(mock.acpPrompt).toHaveBeenCalledOnce();
});

it("removes only the cancelled attempt's session-not-running setting warnings", async () => {
  const { id, tab } = makeTab("antigravity");
  const gate = deferred();
  const config = deferred();
  const start = vi.spyOn(mock, "acpStart").mockImplementation(() => gate.promise);
  const notRunning = { code: "not_running", message: "session is not running" };
  vi.spyOn(mock, "acpSetConfig").mockRejectedValueOnce(notRunning).mockImplementationOnce(() => config.promise);
  const sending = app().send();
  await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
  await app().setAcpConfig("thought_level", "high");
  const setting = app().setAcpConfig("thought_level", "medium");
  emit({ tabId: id, event: { kind: "acp_error", during: "config", code: null, message: "invalid option", authRequired: false } });
  const stopping = app().stop(id);
  config.reject(notRunning);
  gate.resolve();
  await Promise.all([sending, stopping, setting]);
  expect(mock.acpPrompt).not.toHaveBeenCalled();
  expect(tab().chat.items).toMatchObject([{ kind: "notice", text: expect.stringContaining("invalid option") }]);
});

it("does not treat a rejected setting as proof that the prompt was never written", async () => {
  const { id, tab } = makeTab("antigravity");
  const gate = deferred();
  vi.spyOn(mock, "acpStart").mockResolvedValue(undefined);
  vi.mocked(mock.acpPrompt).mockImplementationOnce(() => gate.promise);
  vi.spyOn(mock, "acpSetConfig").mockRejectedValue({ code: "not_running", message: "session is not running" });
  const sending = app().send();
  await vi.waitFor(() => expect(mock.acpPrompt).toHaveBeenCalledOnce());
  await app().setAcpConfig("thought_level", "high");
  await app().stop(id);
  gate.resolve();
  await sending;
  expect(tab().chat.items).toMatchObject([
    { kind: "user", text: "first message" },
    { kind: "notice", level: "warn" },
    { kind: "turn_end", interrupted: true },
  ]);
});

it("cancels reconnect after a pre-write failure without leaving a turn or retrying", async () => {
  const { id, tab } = warmTab();
  const gate = deferred();
  const start = vi.spyOn(mock, "acpStart").mockImplementation(() => gate.promise);
  vi.mocked(mock.acpPrompt).mockRejectedValueOnce({ code: "not_running" });
  const sending = app().send();
  await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
  const stopping = app().stop(id);
  gate.resolve();
  await Promise.all([sending, stopping]);
  expect(tab().chat.items).toEqual([]);
  expect(tab().draft).toBe("first message");
  expect(mock.acpPrompt).toHaveBeenCalledOnce();
});

it.each([{ repos: ["."] }, { repos: ["first", "second"] }])(
  "discards only the unsent turn's Review snapshot for $repos", async ({ repos }) => {
    const { id, tab } = makeTab("codex");
    const gate = deferred();
    const review = useReviewStore.getState();
    vi.mocked(review.beginTurnCapture).mockRestore();
    vi.spyOn(mock, "reviewCaptureTrees").mockResolvedValue({
      cwd: tab().cwd, capturedAtMs: 1000,
      repos: repos.map(relPath => ({ relPath, head: "head", tree: "tree", excludedPaths: [], error: null })),
    });
    vi.spyOn(mock, "acpStart").mockResolvedValue(undefined);
    vi.mocked(mock.acpPrompt).mockImplementationOnce(() => gate.promise);
    const sending = app().send();
    await vi.waitFor(() => expect(mock.acpPrompt).toHaveBeenCalledOnce());
    const sessionId = "capture-" + repos.length;
    emit({ tabId: id, event: { ...ready, sessionId, configOptions: [] } });
    await app().stop(id);
    expect(review.getSessionTurns(sessionId)).toHaveLength(1);
    gate.reject({ code: "not_running" });
    await sending;
    expect(review.getSessionTurns(sessionId)).toEqual([]);
    expect(useReviewStore.getState().checkpointsBySession[sessionId]).toEqual([]);
  },
);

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
  expect(tab().chat.items).toMatchObject([{ kind: "user", text: "next message" }]);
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
  expect(tab().chat.items).toEqual([]);
});

it("keeps a completed result intact when cancelling session startup without a new turn", () => {
  let chat = reduceChat(createChatState(), { kind: "local_user", text: "old message", images: [] }, 100);
  chat = reduceChat(chat, { kind: "cli", value: { type: "result", duration_ms: 10, result: "done" } }, 110);
  const history = chat.items;
  chat = reduceChat(chat, { kind: "local_status", status: "starting" }, 120);
  chat = reduceChat(chat, { kind: "local_cancel", beforeSend: true }, 130);
  expect(chat.status).toBe("idle");
  expect(chat.items).toEqual(history);
});
