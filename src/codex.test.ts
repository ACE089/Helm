import { beforeAll, afterAll, expect, it, vi } from "vitest";
import { createMockBridge } from "./bridge/mock";
import type { Bridge } from "./bridge/types";
import type { SessionEventPayload } from "./bridge/types";
import { codexIds, codexMode, codexOptions, linkCodex, mergeCodex } from "./codex";
import { removesLocally } from "./harness";
import { loadAcpDefaults } from "./settings";
import { useApp } from "./app-store";
import { useReviewStore } from "./review/store";

const mock = createMockBridge("codex");
let sessionListener: (payload: SessionEventPayload) => void;
vi.mock("./bridge", () => ({
  bridge: new Proxy({} as Bridge, { get: (_, key) => mock[key as keyof Bridge] }),
}));

beforeAll(async () => {
  const listen = mock.onSessionEvent.bind(mock);
  vi.spyOn(mock, "onSessionEvent").mockImplementation(async handler => {
    sessionListener = handler;
    return listen(handler);
  });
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

it("links only selected IDs, keeps archive local to Helm, and permanently deletes Codex sessions", async () => {
  expect(removesLocally("codex")).toBe(false);
  expect(removesLocally("kimi")).toBe(true);
  const {data} = await mock.codexHistory({ recent: true });
  const id = data[0].id;
  expect(mergeCodex([], data)).toEqual([]);
  linkCodex([id, id]);
  expect(codexIds()).toEqual([id]);
  useApp.setState(state => ({ sessions: mergeCodex(state.sessions, data) }));
  await useApp.getState().refreshSessions();
  const sessions = useApp.getState().sessions.filter(s => s.harness === "codex");
  expect(sessions.map(s => s.id)).toEqual([id]);
  const start = vi.spyOn(mock, "acpStart");
  const remove = vi.spyOn(mock, "acpDeleteSessions");
  const original = vi.spyOn(mock, "deleteSession");
  await useApp.getState().openSession(sessions[0]);
  expect(start).toHaveBeenCalledWith(expect.objectContaining({ harness: "codex", resumeSessionId: id }));
  const active = useApp.getState().activeTabId!;
  await vi.waitFor(() => expect(useApp.getState().tabs[active].chat.status).toBe("idle"));
  useApp.getState().toggleArchive(id);
  expect(useApp.getState().workspace.archivedIds).toContain(id);
  expect(codexIds()).toContain(id);

  remove.mockRejectedValueOnce(new Error("delete failed"));
  expect(await useApp.getState().deleteArchivedSession(id)).toBe(false);
  expect(codexIds()).toContain(id);
  expect(useApp.getState().workspace.archivedIds).toContain(id);
  expect(useApp.getState().toast?.text).toContain("delete failed");

  useApp.getState().toggleArchive(id);
  expect(useApp.getState().workspace.archivedIds).not.toContain(id);
  expect(await useApp.getState().deleteArchivedSession(id)).toBe(true);
  expect(remove).toHaveBeenLastCalledWith("codex", [id]);
  expect(original).not.toHaveBeenCalled();
  expect(codexIds()).not.toContain(id);
  expect(useApp.getState().toast?.text).toBe("已永久删除会话");
  expect((await mock.codexHistory({ recent: true })).data.some(t => t.id === id)).toBe(false);
  expect(mergeCodex([], data)).toEqual([]);
});

it("offers exactly four modes and never silently carries full access to another session", async () => {
  expect(codexMode.options.map(o => o.name)).toEqual(["请求批准", "帮我批准", "完全访问权限", "自定义 (config.toml)"]);
  expect(codexMode.currentValue).toBe("review");
  expect(codexOptions([]).map(o => o.id)).toEqual(["mode", "collaboration"]);
  expect(codexOptions([])[1].currentValue).toBe("default");
  expect(codexOptions([{ id: "gpt-fast", name: "GPT Fast", thoughtLevels: ["low", "high"], supportsFast: true }]).map(o => o.id))
    .toEqual(["mode", "model", "thought_level", "collaboration", "service_tier"]);
  expect(codexOptions([{ id: "gpt-std", name: "GPT Std", thoughtLevels: ["low", "high"], supportsFast: false }]).map(o => o.id))
    .toEqual(["mode", "model", "thought_level", "collaboration"]);
  useApp.setState({ activeTabId: null });
  useApp.getState().setHarness("codex");
  await useApp.getState().setAcpConfig("mode", "full");
  expect(useApp.getState().welcomeTab.acpConfig.mode).toBe("full");
  expect(loadAcpDefaults().codex?.mode).toBeUndefined();
  useApp.getState().setAcpDefault("codex", "mode", "ask");
  useApp.getState().newChat("/tmp/helm-demo");
  const tab = useApp.getState().tabs[useApp.getState().activeTabId!];
  expect(tab.harness).toBe("codex");
  expect(tab.acpConfig.mode).toBe("ask");
});

it("reconnects on permission changes without Turbo, keeps side threads temporary, and links explicit forks", async () => {
  const app = useApp.getState;
  useApp.setState({ activeTabId: null });
  app().setHarness("codex");
  app().newChat("/tmp/helm-mode-test");
  const main = app().activeTabId!;
  const tab = () => app().tabs[main];
  const starts = vi.spyOn(mock, "acpStart");
  const fork = vi.spyOn(mock, "acpForkSession");
  const remove = vi.spyOn(mock, "acpDeleteSessions");
  useApp.setState({ guard: null });
  app().setDraft("hello");
  await app().send();
  await vi.waitFor(() => expect(tab().chat.items.some(item => item.kind === "turn_end")).toBe(true), {timeout: 3000});
  const session = tab().chat.sessionId!;
  expect(codexIds()).toContain(session);
  await app().setAcpConfig("mode", "review");
  await vi.waitFor(() => expect(tab().chat.status).toBe("idle"));
  expect(starts).toHaveBeenLastCalledWith(expect.objectContaining({
    harness: "codex", resumeSessionId: session, dangerouslySkipPermissions: false,
    initialConfig: expect.arrayContaining([{configId:"mode", value:"review"}]),
  }));
  expect(tab().chat.items.filter(item => item.kind === "user")).toHaveLength(1);
  const side = app().createSideChatThread(main)!;
  app().setSideChoice(main, side, "model", "gpt-small");
  app().setSideChoice(main, side, "effort", "low");
  await app().sendSideChat("question", main, side);
  expect(starts).toHaveBeenLastCalledWith(expect.objectContaining({
    harness: "codex", resumeSessionId: session, initialConfig: expect.arrayContaining([
      { configId: "model", value: "gpt-small" }, { configId: "thought_level", value: "low" },
    ]),
  }));
  expect(tab().acpConfig.model).not.toBe("gpt-small");
  await vi.waitFor(() => expect(app().sideChats[main].threads.find(t => t.id === side)?.chat.status).toBe("idle"), {timeout: 3000});
  expect(fork).not.toHaveBeenCalled();
  expect(starts).toHaveBeenLastCalledWith(expect.objectContaining({harness:"codex",resumeSessionId:session,tabId:expect.stringMatching(/^btw:/)}));
  expect(app().workspace.acpSideSessionIds).not.toContain(session);
  app().clearSideChat(main, side);
  expect(remove).not.toHaveBeenCalled();
  await app().forkAcpSession(main);
  expect(fork).toHaveBeenCalledWith("codex", session, "/tmp/helm-mode-test");
  const forkTab = app().activeTabId!;
  await vi.waitFor(() => expect(app().tabs[forkTab].chat.status).toBe("idle"));
  expect(codexIds()).toContain(app().tabs[forkTab].chat.sessionId);
  await app().stopProcess(forkTab);
  await app().stopProcess(main);
});

it("keeps collaboration per chat without reconnecting or leaking into defaults", async () => {
  const app = useApp.getState;
  useApp.setState({ activeTabId: null });
  app().setHarness("codex");
  await app().setAcpConfig("collaboration", "plan");
  expect(app().welcomeTab.acpConfig.collaboration).toBe("plan");
  expect(loadAcpDefaults().codex?.collaboration).toBeUndefined();
  const starts = vi.spyOn(mock, "acpStart");
  const sets = vi.spyOn(mock, "acpSetConfig");
  starts.mockClear();
  app().setDraft("hello");
  await app().send();
  const tabId = app().activeTabId!;
  await vi.waitFor(() => expect(app().tabs[tabId].chat.status).toBe("idle"), { timeout: 3000 });
  expect(starts).toHaveBeenCalledWith(expect.objectContaining({
    initialConfig: expect.arrayContaining([{ configId: "collaboration", value: "plan" }]),
  }));
  const startCount = starts.mock.calls.length;
  await app().setAcpConfig("collaboration", "default");
  expect(sets).toHaveBeenCalledWith(tabId, "collaboration", "default");
  expect(starts.mock.calls.length).toBe(startCount);
  expect(app().tabs[tabId].acpConfig.collaboration).toBe("default");
  await app().stopProcess(tabId);
  app().newChat("/tmp/helm-collaboration-new");
  expect(app().tabs[app().activeTabId!].acpConfig.collaboration).toBeUndefined();
  await app().stopProcess(app().activeTabId!);
});

it("answers blocking Codex questions by question id through the explicitly owned tab", async () => {
  const app = useApp.getState;
  app().newChat("/tmp/helm-codex-question-test");
  app().setHarness("codex");
  const tabId = app().activeTabId!;
  const answer = vi.spyOn(mock, "codexAnswer");
  answer.mockClear();
  app().setDraft("/mock-question");
  await app().send();
  await vi.waitFor(() => expect(app().tabs[tabId].chat.pending[0]?.question?.blocking).toBe(true), { timeout: 3000 });
  const requestId = app().tabs[tabId].chat.pending[0].requestId;
  app().newChat("/tmp/helm-other-tab");
  expect(app().activeTabId).not.toBe(tabId);
  const answers = { "mock-q-scope": "[推荐] 完整接入", "mock-q-note": "补充" };
  await app().answerQuestion(tabId, requestId, { action: "accept", content: answers });
  expect(answer).toHaveBeenCalledWith(tabId, requestId, answers, false);
  await vi.waitFor(() => expect(app().tabs[tabId].chat.items.some((item) => item.kind === "turn_end")).toBe(true), { timeout: 3000 });
  expect(app().tabs[tabId].chat.pending).toEqual([]);
  expect(app().tabs[tabId].chat.items.some((item) => item.id === `codex-answer-${requestId}`)).toBe(true);
  await app().stopProcess(tabId);
  await app().stopProcess(app().activeTabId!);
  answer.mockRestore();
});

it("keeps optional Codex questions nonblocking, preserves the draft, and follows up while idle", async () => {
  const app = useApp.getState;
  app().newChat("/tmp/helm-codex-async-test");
  app().setHarness("codex");
  const tabId = app().activeTabId!;
  const answer = vi.spyOn(mock, "codexAnswer");
  answer.mockClear();
  const capture = vi.spyOn(useReviewStore.getState(), "beginTurnCapture");
  capture.mockClear();
  app().setDraft("/mock-async");
  await app().send();
  await vi.waitFor(() => {
    const chat = app().tabs[tabId].chat;
    expect(chat.status).toBe("idle");
    expect(chat.pending).toEqual([]);
    expect(chat.acp?.optionalQuestions).toHaveLength(1);
  }, { timeout: 3000 });
  expect(capture).toHaveBeenCalledWith(expect.objectContaining({ turnIndex: 0 }));
  capture.mockClear();
  const requestId = app().tabs[tabId].chat.acp!.optionalQuestions![0].requestId;
  app().setDraft("未发送草稿");
  const answers = { "mock-q-scope": "基础聊天", "mock-q-note": "之后继续" };
  await app().answerCodex(tabId, requestId, answers);
  expect(answer).toHaveBeenCalledWith(tabId, requestId, answers, true);
  expect(capture).toHaveBeenCalledWith(expect.objectContaining({ turnIndex: 1, userItemId: `codex-answer-${requestId}` }));
  expect(app().tabs[tabId].chat.status).toBe("running");
  await vi.waitFor(() => expect(app().tabs[tabId].chat.status).toBe("idle"), { timeout: 3000 });
  expect(app().tabs[tabId].draft).toBe("未发送草稿");
  expect(app().tabs[tabId].chat.acp?.optionalQuestions).toEqual([]);
  expect(app().tabs[tabId].chat.items.filter((item) => item.kind === "turn_end").length).toBeGreaterThanOrEqual(2);
  await app().stopProcess(tabId);
  answer.mockRestore();
  capture.mockRestore();
});

it("routes Codex side-chat answers and tool approvals to the side process", async () => {
  const app = useApp.getState;
  app().newChat("/tmp/helm-codex-side-question");
  app().setHarness("codex");
  const mainId = app().activeTabId!;
  app().setDraft("hello");
  await app().send();
  await vi.waitFor(() => expect(app().tabs[mainId].chat.status).toBe("idle"), { timeout: 3000 });
  const threadId = app().createSideChatThread(mainId)!;
  await app().sendSideChat("/mock-question", mainId, threadId);
  await vi.waitFor(() => {
    const thread = app().sideChats[mainId].threads.find((item) => item.id === threadId)!;
    expect(thread.chat.pending[0]?.question?.blocking).toBe(true);
  }, { timeout: 3000 });
  const sideChat = () => app().sideChats[mainId].threads.find((item) => item.id === threadId)!.chat;
  const requestId = sideChat().pending[0].requestId;
  const answer = vi.spyOn(mock, "codexAnswer");
  const permission = vi.spyOn(mock, "acpRespondPermission");
  answer.mockClear();
  permission.mockClear();
  await app().answerQuestion(mainId, requestId, { action: "accept", content: { "mock-q-scope": "基础聊天", "mock-q-note": "侧边" } }, threadId);
  expect(answer).toHaveBeenCalledWith(expect.stringMatching(/^btw:/), requestId, expect.any(Object), false);
  expect(answer.mock.calls[0][0]).toContain(threadId);
  await vi.waitFor(() => expect(sideChat().status).toBe("idle"), { timeout: 3000 });

  await app().sendSideChat("edit", mainId, threadId);
  await vi.waitFor(() => expect(sideChat().pending[0]?.acpOptions).toBeDefined(), { timeout: 3000 });
  const toolRequest = sideChat().pending[0];
  expect(permission).not.toHaveBeenCalled();
  expect(app().tabs[mainId].chat.pending).toEqual([]);
  await app().respondAcp(toolRequest.requestId, "allow", mainId, threadId);
  expect(permission).toHaveBeenCalledWith(`btw:${mainId}:${threadId}`, toolRequest.requestId, "allow");
  await vi.waitFor(() => {
    expect(sideChat().status).toBe("idle");
    expect(sideChat().pending).toEqual([]);
  }, { timeout: 3000 });
  useApp.getState().closeSideChatThread(threadId, mainId);
  await app().stopProcess(mainId);
  answer.mockRestore();
  permission.mockRestore();
});

it("adapts Claude multi-select responses and routes explicit side-chat tool decisions", async () => {
  const app = useApp.getState;
  app().newChat("/path/to/workspace");
  app().setHarness("claude");
  const tabId = app().activeTabId!;
  useApp.setState(state => ({ tabs: { ...state.tabs, [tabId]: { ...state.tabs[tabId], live: true } } }));
  const answer = vi.spyOn(mock, "respondPermission").mockResolvedValue();
  const input = { questions: [{ question: "Features?", multiSelect: true, options: [{ label: "A" }] }] };
  sessionListener({ tabId, event: { kind: "permission_request", requestId: "claude-q", toolName: "AskUserQuestion", toolUseId: "tool-q", input } });
  await app().answerQuestion(tabId, "claude-q", { action: "accept", content: { "Features?": ["A", "Other"] } });
  expect(answer).toHaveBeenCalledWith(tabId, "claude-q", {
    behavior: "allow", updatedInput: { ...input, answers: { "Features?": "A, Other" } },
  }, false);
  answer.mockClear();
  const threadId = app().createSideChatThread(tabId)!;
  useApp.setState(state => ({ sideChats: { ...state.sideChats, [tabId]: { ...state.sideChats[tabId],
    threads: state.sideChats[tabId].threads.map(thread => thread.id === threadId ? { ...thread, live: true } : thread) } } }));
  const sideId = `btw:${tabId}:${threadId}`;
  const allowInput = { command: "pwd" };
  sessionListener({ tabId: sideId, event: { kind: "permission_request", requestId: "side-allow", toolName: "Bash", toolUseId: "tool-a", input: allowInput } });
  sessionListener({ tabId: sideId, event: { kind: "permission_request", requestId: "side-deny", toolName: "Bash", toolUseId: "tool-b", input: {} } });
  sessionListener({ tabId: sideId, event: { kind: "permission_request", requestId: "side-q", toolName: "AskUserQuestion", toolUseId: "tool-q", input } });
  const sidePending = () => app().sideChats[tabId].threads.find((item) => item.id === threadId)!.chat.pending;
  await vi.waitFor(() => expect(sidePending().map((request) => request.requestId)).toEqual(["side-allow", "side-deny", "side-q"]));
  expect(app().tabs[tabId].chat.pending).toEqual([]);
  expect(answer).not.toHaveBeenCalled();
  await app().respond("side-allow", { behavior: "allow", updatedInput: allowInput }, false, tabId, threadId);
  await app().respond("side-deny", { behavior: "deny", message: "Denied by user" }, false, tabId, threadId);
  await app().answerQuestion(tabId, "side-q", { action: "cancel" }, threadId);
  expect(answer).toHaveBeenCalledWith(sideId, "side-allow", { behavior: "allow", updatedInput: allowInput }, false);
  expect(answer).toHaveBeenCalledWith(sideId, "side-deny", { behavior: "deny", message: "Denied by user" }, false);
  expect(answer).toHaveBeenCalledWith(sideId, "side-q", expect.objectContaining({ behavior: "deny" }), false);
  expect(sidePending()).toEqual([]);
  useApp.getState().closeSideChatThread(threadId, tabId);
  await app().stopProcess(tabId);
  answer.mockRestore();
});

it("routes ACP form replies to the side process and permits retry after invalid input", async () => {
  const app = useApp.getState;
  app().newChat("/path/to/workspace");
  app().setHarness("antigravity");
  const mainId = app().activeTabId!;
  app().setDraft("hello");
  await app().send();
  await vi.waitFor(() => expect(app().tabs[mainId].chat.status).toBe("idle"), { timeout: 3000 });
  const threadId = app().createSideChatThread(mainId)!;
  await app().sendSideChat("/mock-form", mainId, threadId);
  await vi.waitFor(() => expect(app().sideChats[mainId].threads.find(item => item.id === threadId)?.chat.pending[0]?.question?.source).toBe("acp"), { timeout: 3000 });
  const requestId = app().sideChats[mainId].threads.find(item => item.id === threadId)!.chat.pending[0].requestId;
  const answer = vi.spyOn(mock, "acpAnswerForm");
  await app().answerQuestion(mainId, requestId, { action: "accept", content: { enabled: false } }, threadId);
  expect(app().sideChats[mainId].threads.find(item => item.id === threadId)!.chat.pending).toHaveLength(1);
  await app().answerQuestion(mainId, requestId, { action: "accept", content: { enabled: false, count: 0 } }, threadId);
  expect(answer).toHaveBeenLastCalledWith(expect.stringMatching(/^btw:/), requestId, { action: "accept", content: { enabled: false, count: 0 } });
  expect(app().tabs[mainId].chat.pending).toEqual([]);
  expect(app().sideChats[mainId].threads.find(item => item.id === threadId)!.chat.pending).toHaveLength(0);
  useApp.getState().closeSideChatThread(threadId, mainId);
  await app().stopProcess(mainId);
  answer.mockRestore();
});

it("forks through a completed Codex turn and reverts only after server success", async () => {
  const app = useApp.getState;
  useApp.setState({ activeTabId: null });
  app().setHarness("codex");
  app().newChat("/tmp/helm-history");
  const main = app().activeTabId!;
  const chat = () => app().tabs[main].chat;
  for (const prompt of ["first", "second", "third"]) {
    app().setDraft(prompt);
    await app().send();
    await vi.waitFor(() => expect(chat().status).toBe("idle"), { timeout: 3000 });
  }
  const users = chat().items.filter(i => i.kind === "user");
  const first = chat().items.find(i => i.kind === "assistant")!;
  expect(first.acpMessageId).toBe(users[0].codexRevertId);
  expect(first.acpMessageId).toBeTruthy();
  await app().forkAcpSession(main, first.id);
  const fork = app().activeTabId!;
  await vi.waitFor(() => expect(app().tabs[fork].chat.status).toBe("idle"));
  const forked = app().tabs[fork].chat.items.filter(i => i.kind === "user");
  expect(forked.map(i => i.text)).toEqual(["first"]);
  expect(forked[0].codexRevertId).toBe(first.acpMessageId);
  const revert = vi.spyOn(mock, "codexRevert").mockRejectedValueOnce(new Error("busy"));
  await app().recallMessage(main, users[1].id);
  expect(chat().items.filter(i => i.kind === "user")).toHaveLength(3);
  await app().recallMessage(main, users[1].id);
  expect(revert).toHaveBeenCalledWith(main, chat().sessionId, users[1].codexRevertId);
  expect(chat().items.filter(i => i.kind === "user").map(i => i.text)).toEqual(["first"]);
  expect(app().tabs[main].draft).toBe("second");
  await app().stopProcess(fork);
  await app().stopProcess(main);
});

it.each(["pi", "opencode", "kimi", "antigravity"] as const)("keeps %s model and effort local to one side thread", async harness => {
  const app = useApp.getState;
  useApp.setState({ activeTabId: null });
  app().setHarness(harness);
  app().newChat("/tmp/helm-side");
  const main = app().activeTabId!;
  app().setDraft("main");
  await app().send();
  await vi.waitFor(() => expect(app().tabs[main].chat.status).toBe("idle"), { timeout: 3000 });
  const firstModel = harness === "kimi" ? "default" : harness === "pi" ? "demo:balanced" : harness === "opencode" ? "demo/balanced" : "gemini-carbon";
  const nextModel = harness === "kimi" ? "flash" : harness === "pi" ? "demo:fast" : harness === "opencode" ? "demo/fast" : "claude-sonnet";
  const thoughtId = harness === "kimi" ? "thinking" : harness === "opencode" ? "effort" : "thought_level";
  if (harness !== "antigravity") {
    // The external CLI only advertises effort values after it loads each model.
    await app().setAcpConfig("model", firstModel);
    await app().setAcpConfig("model", nextModel);
  }
  const mainChat = app().tabs[main].chat;
  const first = app().createSideChatThread(main)!;
  const second = app().createSideChatThread(main)!;
  const thread = (id: string) => app().sideChats[main].threads.find(t => t.id === id)!;
  const starts = vi.spyOn(mock, "acpStart");
  app().setSideChoice(main, first, "model", firstModel);
  app().setSideChoice(main, first, "effort", "low");
  await app().sendSideChat("one", main, first);
  await vi.waitFor(() => expect(thread(first).chat.status).toBe("idle"), {timeout: 3000});
  expect(starts).toHaveBeenLastCalledWith(expect.objectContaining({
    harness, resumeWithoutReplay: true, initialConfig: expect.arrayContaining([
      { configId: "model", value: firstModel }, { configId: thoughtId, value: "low" },
    ]),
  }));
  expect(thread(second).model).toBeUndefined();
  expect(thread(first).chat.sessionId).not.toBe(mainChat.sessionId);
  const config = vi.spyOn(mock, "acpSetConfig");
  app().setSideChoice(main, first, "model", nextModel);
  await app().sendSideChat("two", main, first);
  expect(config).toHaveBeenCalledWith("btw:" + main + ":" + first, "model", nextModel);
  await vi.waitFor(() => expect(thread(first).chat.status).toBe("idle"), {timeout: 3000});
  expect(app().tabs[main].chat.acp?.configOptions).toEqual(mainChat.acp?.configOptions);
  expect(thread(first).chat.items.filter(i => i.kind === "user")).toHaveLength(2);
  app().closeSideChatThread(first, main);
  await app().stopProcess(main);
});

it("keeps Kimi approval changes local to the chat and remembers model-specific thinking", async () => {
  const app = useApp.getState;
  useApp.setState({ activeTabId: null });
  app().setHarness("kimi");
  app().newChat("/project");
  app().setDraft("hello");
  await app().send();
  const id = app().activeTabId!;
  await vi.waitFor(() => expect(app().tabs[id].chat.status).toBe("idle"), { timeout: 3000 });
  await app().setAcpConfig("mode", "yolo");
  expect(app().tabs[id].acpConfig.mode).toBe("yolo");
  expect(loadAcpDefaults().kimi?.mode).toBeUndefined();
  await app().setAcpConfig("thinking", "high");
  await app().setAcpConfig("model", "default");
  await app().setAcpConfig("thinking", "low");
  await app().setAcpConfig("model", "flash");
  expect(loadAcpDefaults().kimi).toEqual({ model: "flash", thinking: "high" });
  await app().stopProcess(id);
});

it("launches a temporary Claude side chat with its own choices and access to configured tools", async () => {
  const app = useApp.getState;
  useApp.setState({ activeTabId: null, guard: await mock.guardStatus() });
  app().setHarness("claude");
  app().newChat("/tmp/helm-side-claude");
  const main = app().activeTabId!;
  const model = app().tabs[main].model;
  const side = app().createSideChatThread(main)!;
  const start = vi.spyOn(mock, "startSession");
  app().setSideChoice(main, side, "model", "sonnet");
  app().setSideChoice(main, side, "effort", "high");
  await app().sendSideChat("side", main, side);
  expect(start).toHaveBeenCalledWith(expect.objectContaining({
    tabId: "btw:" + main + ":" + side, model: "sonnet", effort: "high",
    pinEffort: true, mode: "default", noSessionPersistence: true,
  }));
  const launch = start.mock.lastCall?.[0];
  expect(launch?.disableTools ?? false).toBe(false);
  expect(launch?.strictMcpConfig ?? false).toBe(false);
  expect(app().tabs[main].model).toBe(model);
  app().setHarness("opencode");
  expect(app().tabs[main].harness).toBe("claude");
  app().closeSideChatThread(side, main);
  start.mockRestore();
});

it("runs manual compaction separately from an unsent draft and its attachments", async () => {
  const app = useApp.getState;
  app().newChat("/tmp/helm-compact");
  app().setHarness("codex");
  app().setDraft("first");
  await app().send();
  const id = app().activeTabId!;
  const tab = () => app().tabs[id];
  await vi.waitFor(() => expect(tab().chat.status).toBe("idle"), { timeout: 3000 });
  app().setDraft("do not send");
  app().addAttachments([{ id: "note", index: 1, name: "note.md", kind: "file" }]);
  const prompt = vi.spyOn(mock, "acpPrompt").mockClear();
  await app().compactContext(id);
  expect(prompt).toHaveBeenCalledWith(id, "/compact", []);
  await app().compactContext(id);
  expect(prompt).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => expect(tab().chat.status).toBe("idle"), { timeout: 3000 });
  expect(tab().draft).toBe("do not send");
  expect(tab().attachments.map(a => a.id)).toEqual(["note"]);
  await app().stopProcess(id);
});

it("shows a late Codex title without replacing a local rename or changing another session", async () => {
  const app = useApp.getState;
  app().newChat("/path/to/workspace");
  app().setHarness("codex");
  app().setDraft("please check the login flow");
  await app().send();
  const tabId = app().activeTabId!;
  const tab = () => app().tabs[tabId];
  const summary = () => app().sessions.find(s => s.id === tab().chat.sessionId);
  await vi.waitFor(() => expect(summary()).toBeDefined(), { timeout: 3000 });
  const id = tab().chat.sessionId!;
  const notify = (sessionId: string, title: string) => sessionListener({
    tabId, event: { kind: "acp_update", update: { sessionUpdate: "session_info_update", sessionId, title } },
  });
  notify(id, "Login review");
  notify("unrelated", "Wrong title");
  await vi.waitFor(() => expect(tab().title).toBe("Login review"));
  expect(summary()).toMatchObject({ title: "Login review", customTitle: true });
  app().renameSession(id, "My title");
  notify(id, "New native title");
  await vi.waitFor(() => expect(summary()?.title).toBe("New native title"));
  expect(tab().title).toBe("My title");
  expect(tab().chat.status).toBe("idle");
  await app().stopProcess(tabId);
});
