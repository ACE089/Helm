import { beforeAll, afterAll, beforeEach, expect, it, vi } from "vitest";
import { createMockBridge } from "./bridge/mock";
import type { Bridge, SessionEvent, SessionEventPayload } from "./bridge/types";
import { useApp, type TabState } from "./app-store";
import {
  formatTaskSummary,
  groupOf,
  readTasks,
  sanitizeTruncatedMarkdown,
  sortTasks,
  summaryHeadline,
  TASK_STORAGE,
  taskKey,
} from "./tasks";
import { taskNotifications } from "./task-notifications";
import { createChatState } from "./chat/reducer";

const mock = createMockBridge("default");
vi.mock("./bridge", () => ({ bridge: new Proxy({} as Bridge, { get: (_, key) => mock[key as keyof Bridge] }) }));
let handle: (payload: SessionEventPayload) => void;
const emit = (event: SessionEvent, tabId = "b") => handle({ tabId, event });
const flush = () => new Promise((resolve) => setTimeout(resolve, 45));
const state = useApp.getState;
const target = () => state().tabs.b;
const request = {
  kind: "permission_request",
  requestId: "1",
  toolUseId: "tool",
  toolName: "Bash",
  input: { command: "pnpm test" },
} as const;
const result = { kind: "cli", value: { type: "result", duration_ms: 1000, result: "ok", num_turns: 1 } } as const;
function tab(id: string): TabState {
  return {
    ...state().welcomeTab,
    id,
    cwd: "/demo",
    harness: "claude",
    draft: "保留草稿",
    live: true,
    chat: createChatState({ cwd: "/demo", harness: "claude", sessionId: "s" + id, status: "running" }),
  };
}
beforeAll(async () => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  });
  vi.stubGlobal("window", { location: { search: "" }, matchMedia: () => ({ matches: false }) });
  vi.stubGlobal("document", { visibilityState: "hidden", documentElement: { dataset: {} } });
  const listen = mock.onSessionEvent.bind(mock);
  vi.spyOn(mock, "onSessionEvent").mockImplementation(async (cb) => {
    handle = cb;
    return listen(cb);
  });
  await state().boot();
  vi.spyOn(mock, "sendUserMessage").mockResolvedValue(undefined);
  vi.spyOn(mock, "acpPrompt").mockResolvedValue(undefined);
  vi.spyOn(mock, "interrupt").mockResolvedValue(undefined);
  vi.spyOn(mock, "respondPermission").mockResolvedValue(undefined);
  vi.spyOn(mock, "acpRespondPermission").mockResolvedValue(undefined);
});
afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
beforeEach(() => {
  vi.clearAllMocks();
  useApp.setState({
    completedTasks: {}, tabs: { a: tab("a"), b: tab("b") }, activeTabId: "a", tasksOpen: true,
    workspace: { ...state().workspace, archivedIds: [] },
  });
});
it("groups each session once and sorts by the start of the turn, not streaming activity", () => {
  const a = state().tabs.a,
    b = target();
  expect(groupOf({ ...a, unread: true, lastError: true, queuedPrompts: ["1"] })).toBe("running");
  expect(
    sortTasks(
      [
        { ...a, task: { started: 300, activity: 400 } },
        { ...b, task: { started: 100, activity: 500 } },
      ],
      "running",
    ).map((t) => t.id),
  ).toEqual(["b", "a"]);
  const idle = { ...b, chat: createChatState({ cwd: "/demo" }), queuedPrompts: ["1"], unread: true, lastError: true };
  expect(groupOf(idle)).toBe("error");
  expect(groupOf({ ...idle, lastError: false })).toBe("unread");
  expect(groupOf({ ...idle, lastError: false, unread: false })).toBe("queued");
});
it("scopes simultaneous requests with identical IDs and rejects duplicate submissions", async () => {
  const prev = state();
  emit(request, "a");
  emit(request);
  emit(request);
  await flush();
  expect(taskNotifications(state(), prev)).toHaveLength(2);
  expect(groupOf(target())).toBe("pending");
  await Promise.all([
    state().respond("1", { behavior: "allow" }, true, "b"),
    state().respond("1", { behavior: "allow" }, true, "b"),
  ]);
  expect(mock.respondPermission).toHaveBeenCalledExactlyOnceWith("b", "1", { behavior: "allow" }, true);
  expect(state().tabs.a.chat.pending).toHaveLength(1);
  expect(target().chat.pending).toHaveLength(0);
  expect(state().activeTabId).toBe("a");
});
it("does not respond to a cancelled request", async () => {
  emit(request);
  emit({ kind: "permission_cancelled", requestId: "1" });
  await state().respond("1", { behavior: "allow" }, false, "b");
  expect(mock.respondPermission).not.toHaveBeenCalled();
});
it("routes ACP approval to the requested session", async () => {
  const b = target();
  useApp.setState({ tabs: { ...state().tabs, b: { ...b, harness: "codex", chat: { ...b.chat, harness: "codex" } } } });
  emit({
    kind: "acp_permission",
    requestId: "1",
    toolCall: { toolCallId: "t", kind: "execute" },
    options: [{ optionId: "accept", kind: "allow_once", name: "允许" }],
  });
  await state().respondAcp("1", "accept", "b");
  expect(mock.acpRespondPermission).toHaveBeenCalledExactlyOnceWith("b", "1", "accept");
});
it("keeps the queue and draft after a targeted stop and never treats it as a failure", async () => {
  state().enqueuePrompt("later", "b");
  await state().stop("b");
  emit({ ...result, value: { ...result.value, terminal_reason: "interrupted" } });
  await flush();
  expect(mock.interrupt).toHaveBeenCalledExactlyOnceWith("b");
  expect(groupOf(target())).toBe("queued");
  expect(target().draft).toBe("保留草稿");
  expect(mock.sendUserMessage).not.toHaveBeenCalled();
  expect(state().activeTabId).toBe("a");
});
it("opening Review keeps results unread until the original session becomes visible", async () => {
  emit(result, "a");
  emit(result);
  await flush();
  expect(target().unread).toBe(true);
  expect(state().tabs.a.unread).toBe(true);
  state().openReviewInWorkbench({ tabId: "b" });
  expect(target().unread).toBe(true);
  state().leaveTasks();
  expect(state().tabs.a.unread).toBe(false);
  expect(target().unread).toBe(true);
  state().selectTab("b");
  expect(target().unread).toBe(false);
});
it("retains failed tasks until dismissed and preserves queued work", async () => {
  state().enqueuePrompt("later", "b");
  emit({ kind: "exit", code: null });
  await flush();
  expect(groupOf(target())).toBe("error");
  state().selectTab("b");
  expect(groupOf(target())).toBe("error");
  state().ignoreTaskError("b");
  expect(groupOf(target())).toBe("queued");
});
it("clears failed reminders on archive and does not flag new errors on archived sessions", async () => {
  emit({ kind: "exit", code: null });
  await flush();
  expect(groupOf(target())).toBe("error");
  expect(target().lastError).toBe(true);
  state().toggleArchive("sb");
  expect(target().lastError).toBe(false);
  expect(target().task?.error).toBeUndefined();
  expect(groupOf(target())).toBeUndefined();
  expect(readTasks().some((t) => t.id === "b")).toBe(false);

  // Archiving a running session suppresses error flags if it subsequently exits abnormally.
  state().toggleArchive("sa");
  emit({ kind: "exit", code: 1 }, "a");
  await flush();
  expect(state().tabs.a.lastError).toBe(false);
  expect(groupOf(state().tabs.a)).toBeUndefined();
});
it("ignores unread results without opening the session, losing queued work or muting future results", async () => {
  emit(result);
  await flush();
  const completed = state().completedTasks["claude:sb"];
  state().enqueuePrompt("later", "b");
  expect(groupOf(target())).toBe("unread");
  state().markTaskRead("b");
  expect(state().tasksOpen).toBe(true);
  expect(state().activeTabId).toBe("a");
  expect(groupOf(target())).toBe("queued");
  expect(readTasks().find((t) => t.id === "b")).toMatchObject({ unread: false, queuedPrompts: ["later"] });
  expect(state().completedTasks["claude:sb"]).toBe(completed);
  expect(mock.sendUserMessage).not.toHaveBeenCalled();
  state().removeQueuedPrompt(0, "b");
  expect(readTasks().some((t) => t.id === "b")).toBe(false);
  emit(result);
  await flush();
  expect(groupOf(target())).toBe("unread");
  expect(target().task?.completed).toHaveLength(1);
});
it("clears only archived reminders on bulk archive and does not revive them on unarchive", async () => {
  emit(result, "a");
  emit(result);
  await flush();
  state().archiveSessions(["sb"]);
  expect(groupOf(target())).toBeUndefined();
  expect(groupOf(state().tabs.a)).toBe("unread");
  expect(readTasks().map((t) => t.id)).toEqual(["a"]);
  state().toggleArchive("sb");
  expect(target().unread).toBe(false);
  expect(state().completedTasks["claude:sb"]).toBeDefined();
});
it("keeps a running session visible but does not flag its result after archiving by tab ID", async () => {
  state().toggleArchive("b");
  expect(groupOf(target())).toBe("running");
  emit(result);
  await flush();
  expect(groupOf(target())).toBeUndefined();
  expect(state().completedTasks["claude:sb"]).toBeDefined();
});
it("does not revive a reminder archived while its history was loading", async () => {
  const history = vi.spyOn(mock, "loadSession").mockRejectedValueOnce(new Error("read failed"));
  try {
    const b = {
      ...target(), live: false, unread: true, task: { restored: true },
      chat: createChatState({ cwd: "/demo", sessionId: "sb", harness: "claude" }),
    };
    useApp.setState({
      tabs: { ...state().tabs, b },
      sessions: [{ id: "sb", path: "/demo/b.jsonl", cwd: "/demo", projectName: "demo", title: "B", harness: "claude", modifiedAtMs: 1 }],
    });
    state().selectTab("b");
    state().toggleArchive("sb");
    await flush();
    expect(history).toHaveBeenCalledOnce();
    expect(target().unread).toBe(false);
    expect(readTasks().some((t) => t.id === "b")).toBe(false);
  } finally {
    history.mockRestore();
    state().dismissToast();
  }
});
it("stores queues and interruptions without serializing live approvals, drafts or command input", async () => {
  state().enqueuePrompt("later", "b");
  emit(request);
  await flush();
  const saved = readTasks().find((t) => t.id === "b");
  expect(saved?.task.error).toContain("中断");
  expect(saved?.queuedPrompts).toEqual(["later"]);
  expect(localStorage.getItem(TASK_STORAGE)).not.toMatch(/pnpm test|保留草稿|requestId/);
});
it("waits for ACP history before continuing a recovered queue and never sends on startup alone", async () => {
  const b = {
    ...target(),
    harness: "antigravity" as const,
    live: false,
    chat: createChatState({ cwd: "/demo", sessionId: "sb", harness: "antigravity" }),
    task: { restored: true, paused: true },
    queuedPrompts: ["first", "second"],
  };
  useApp.setState({ tabs: { ...state().tabs, b } });
  expect(mock.acpPrompt).not.toHaveBeenCalled();
  await state().continueQueue("b");
  expect(mock.acpPrompt).toHaveBeenCalledExactlyOnceWith("b", "first", []);
  expect(target().queuedPrompts).toEqual(["second"]);
  expect(state().activeTabId).toBe("a");
});
it("keeps consecutive results, notifies only at the end and restores failed sends", async () => {
  state().enqueuePrompt("second", "b");
  const prev = state();
  emit(result);
  await flush();
  expect(taskNotifications(state(), prev)).toEqual([]);
  await vi.waitFor(() => expect(mock.sendUserMessage).toHaveBeenCalledWith("b", "second", []));
  const mid = state();
  emit(result);
  await flush();
  expect(target().task?.completed).toHaveLength(2);
  expect(taskNotifications(state(), mid)).toEqual([{ key: taskKey(target()), title: "Claude · 任务完成" }]);
  vi.mocked(mock.sendUserMessage).mockRejectedValueOnce(new Error("offline"));
  state().enqueuePrompt("third", "b");
  await state().continueQueue("b");
  expect(target().queuedPrompts).toEqual(["third"]);
  expect(groupOf(target())).toBe("error");
});
it("holds an unconfirmed delivery across later results until the user explicitly retries", async () => {
  const image = { id: "retry-image", mediaType: "image/png", data: "AAAA" };
  state().enqueuePrompt("retry", "b", [image]);
  vi.mocked(mock.sendUserMessage).mockRejectedValueOnce({ code: "io", message: "delivery unknown" });
  emit(result);
  await vi.waitFor(() => expect(target().queueHold).toBe("uncertain"));
  expect(target().queuedPrompts).toEqual(["retry"]);
  expect(readTasks().find(t => t.id === "b")?.queueHold).toBe("uncertain");
  emit(result);
  await flush();
  expect(mock.sendUserMessage).toHaveBeenCalledTimes(1);
  await state().continueQueue("b");
  expect(mock.sendUserMessage).toHaveBeenCalledTimes(2);
  expect(mock.sendUserMessage).toHaveBeenLastCalledWith("b", "retry", [image]);
  expect(target().queuedPrompts).toEqual([]);
  expect(target().queueHold).toBeUndefined();
});

it("suppresses intermediate completion notifications even before the next send starts", async () => {
  state().enqueuePrompt("next", "b");
  const notices: string[] = [];
  const off = useApp.subscribe((next, prev) => notices.push(...taskNotifications(next, prev).map((n) => n.title)));
  emit(result);
  await flush();
  off();
  expect(notices).toEqual([]);
});
it("preserves the independent task draft through approval and flags an unexpected interruption", async () => {
  state().setTaskDraft("b", "待追加");
  emit(request);
  await flush();
  await state().respond("1", { behavior: "allow" }, false, "b");
  expect(target().task?.draft).toBe("待追加");
  expect(target().draft).toBe("保留草稿");
  emit({ ...result, value: { ...result.value, terminal_reason: "interrupted" } });
  await flush();
  expect(groupOf(target())).toBe("error");
});
it("leaves recovered work paused when only opening the original session", async () => {
  const b = {
    ...target(),
    harness: "antigravity" as const,
    live: false,
    chat: createChatState({ cwd: "/demo", sessionId: "sb", harness: "antigravity" }),
    task: { restored: true, paused: true },
    queuedPrompts: ["still queued"],
  };
  useApp.setState({ tabs: { ...state().tabs, b } });
  state().selectTab("b");
  await vi.waitFor(() => expect(target().task?.restored).toBe(false));
  expect(mock.acpPrompt).not.toHaveBeenCalled();
  expect(target().queuedPrompts).toEqual(["still queued"]);
});
it("keeps the latest successful result per session independently from unread state", async () => {
  state().leaveTasks();
  emit(result, "a");
  emit(result);
  await flush();
  expect(Object.keys(state().completedTasks).sort()).toEqual(["claude:sa", "claude:sb"]);
  expect(state().tabs.a.unread).toBe(false);
  expect(target().unread).toBe(true);
  const first = state().completedTasks["claude:sb"];
  state().selectTab("b");
  expect(groupOf(target())).toBeUndefined();
  expect(state().completedTasks["claude:sb"]).toBe(first);
  emit(result);
  await flush();
  const latest = state().completedTasks["claude:sb"];
  expect(latest.result.at).toBeGreaterThan(first.result.at);
  expect(Object.keys(state().completedTasks)).toHaveLength(2);
  emit({ ...result, value: { ...result.value, is_error: true, result: "failure" } });
  await flush();
  expect(state().completedTasks["claude:sb"]).toBe(latest);
  emit({ ...result, value: { ...result.value, terminal_reason: "interrupted" } });
  await flush();
  expect(state().completedTasks["claude:sb"]).toBe(latest);
});

it("queues and delivers follow-up images from Task Center and preserves them across queue edits", async () => {
  const imgA = { id: "img-a", mediaType: "image/png", data: "AAAA" };
  const imgB = { id: "img-b", mediaType: "image/jpeg", data: "BBBB" };
  vi.spyOn(mock, "readImageFile")
    .mockResolvedValueOnce({ name: "a.png", mediaType: "image/png", data: "AAAA" })
    .mockRejectedValueOnce(new Error("not an image"));

  await state().addTaskImagePaths("b", ["/tmp/a.png", "/tmp/notes.txt"]);
  expect(target().task?.draftImages).toHaveLength(1);
  expect(target().task?.draftImages?.[0]).toMatchObject({ mediaType: "image/png", data: "AAAA" });

  state().enqueuePrompt("", "b", [imgA]);
  state().enqueuePrompt("看第二张", "b", [imgB]);
  expect(target().queuedPrompts).toEqual(["", "看第二张"]);
  expect(target().task?.queuedImages).toEqual([[imgA], [imgB]]);
  expect(readTasks().find((t) => t.id === "b")?.queuedPrompts).toEqual(["", "看第二张"]);

  // Auto-drains image-only first queued message when running turn finishes
  emit(result);
  await flush();
  await vi.waitFor(() =>
    expect(mock.sendUserMessage).toHaveBeenCalledWith("b", "", [imgA]),
  );
  expect(target().queuedPrompts).toEqual(["看第二张"]);
  expect(target().task?.queuedImages).toEqual([[imgB]]);

  // Removing or continuing delivers remaining image payload cleanly
  state().enqueuePrompt("第三条", "b");
  expect(target().task?.queuedImages).toEqual([[imgB], []]);
  state().updateQueuedPrompt(0, "", "b", [imgB]);
  expect(target().queuedPrompts).toEqual(["", "第三条"]);
  state().removeQueuedPrompt(0, "b");
  expect(target().queuedPrompts).toEqual(["第三条"]);
  expect(target().task?.queuedImages).toEqual([[]]);
});
it("edits queued messages with images and files, persists file refs, and delivers serialized payloads", async () => {
  const img = {
    id: "att-img",
    kind: "image" as const,
    index: 1,
    name: "ui.png",
    mediaType: "image/png",
    data: "UklGRg==",
  };
  const doc = {
    id: "att-doc",
    kind: "doc" as const,
    index: 1,
    name: "spec.pdf",
    path: "/demo/docs/spec.pdf",
    size: 512,
  };

  // Start with a plain queued message and edit it to attach both an image and a file.
  state().enqueuePrompt("支持这些运行环境", "b");
  state().updateQueuedPrompt(0, "支持这些运行环境（附截图和文档）", "b", undefined, [img, doc]);
  expect(target().queuedPrompts).toEqual(["支持这些运行环境（附截图和文档）"]);
  expect(target().task?.queuedAttachments?.[0]).toMatchObject([
    { id: "att-img", kind: "image", data: "UklGRg==" },
    { id: "att-doc", kind: "doc", path: "/demo/docs/spec.pdf" },
  ]);
  expect(target().task?.queuedImages?.[0]).toEqual([
    { id: "att-img", mediaType: "image/png", data: "UklGRg==" },
  ]);

  // Add a file-only queued item (empty text) and ensure both persist file metadata without base64 images.
  state().enqueuePrompt("待清空", "b");
  state().updateQueuedPrompt(1, "", "b", undefined, [doc]);
  expect(target().queuedPrompts).toEqual(["支持这些运行环境（附截图和文档）", ""]);
  const savedB = readTasks().find((t) => t.id === "b");
  expect(savedB?.queuedPrompts).toEqual(["支持这些运行环境（附截图和文档）", ""]);
  expect(JSON.stringify(savedB)).not.toContain(img.data);
  expect(savedB?.task.queuedAttachments).toEqual([
    [{ id: "att-img", kind: "image", index: 1, name: "ui.png", mediaType: "image/png" },
      { id: "att-doc", kind: "doc", index: 1, name: "spec.pdf", path: "/demo/docs/spec.pdf", size: 512 }],
    [{ id: "att-doc", kind: "doc", index: 1, name: "spec.pdf", path: "/demo/docs/spec.pdf", size: 512 }],
  ]);

  // Auto-drain delivers serialized @path + text and image payload, keeping the local bubble clean.
  emit(result);
  await flush();
  await vi.waitFor(() =>
    expect(mock.sendUserMessage).toHaveBeenCalledWith(
      "b",
      "@docs/spec.pdf\n\n支持这些运行环境（附截图和文档）",
      [{ id: "att-img", mediaType: "image/png", data: "UklGRg==" }],
    ),
  );
  const lastUser = [...target().chat.items].reverse().find((item) => item.kind === "user");
  expect(lastUser).toMatchObject({
    kind: "user",
    text: "支持这些运行环境（附截图和文档）",
    images: [{ id: "att-img", mediaType: "image/png", data: "UklGRg==" }],
    attachments: [
      expect.objectContaining({ id: "att-img", kind: "image" }),
      expect.objectContaining({ id: "att-doc", kind: "doc", path: "/demo/docs/spec.pdf" }),
    ],
  });

  // Next item is the file-only queued prompt; draining sends `@docs/spec.pdf` with empty displayText.
  expect(target().queuedPrompts).toEqual([""]);
  expect(target().task?.queuedAttachments).toEqual([[expect.objectContaining({ id: "att-doc" })]]);
  emit(result);
  await flush();
  await vi.waitFor(() =>
    expect(mock.sendUserMessage).toHaveBeenLastCalledWith("b", "@docs/spec.pdf", []),
  );
  expect(target().queuedPrompts).toEqual([]);
});
it("queues composer file and image attachments cleanly while busy and supports immediate steer", async () => {
  state().selectTab("b");
  state().setDraft("顺便看一下这个文件");
  state().addAttachments([
    { id: "c-doc", kind: "code", index: 1, name: "main.ts", path: "/demo/src/main.ts" },
    { id: "c-img", kind: "image", index: 1, name: "err.png", mediaType: "image/png", data: "ERR==" },
  ]);
  await state().send();

  expect(target().queuedPrompts).toEqual(["顺便看一下这个文件"]);
  expect(target().task?.queuedAttachments?.[0]).toMatchObject([
    { id: "c-doc", kind: "code", path: "/demo/src/main.ts" },
    { id: "c-img", kind: "image", data: "ERR==" },
  ]);

  // Steer immediately while Claude is running -> sends wire @src/main.ts + text + image and tracks injectedAttachments.
  await state().sendQueuedNow(0, "b");
  expect(mock.sendUserMessage).toHaveBeenLastCalledWith(
    "b",
    "@src/main.ts\n\n顺便看一下这个文件",
    [{ mediaType: "image/png", data: "ERR==" }],
  );
  expect(target().queuedPrompts).toEqual([]);
  expect(target().injectedPrompts).toEqual(["顺便看一下这个文件"]);
  expect(target().injectedAttachments?.[0]).toHaveLength(2);

  // Echoed user message with serialized wire text clears injectedPrompts & injectedAttachments cleanly.
  emit({
    kind: "cli",
    value: {
      type: "user",
      message: {
        role: "user",
        content: "@src/main.ts\n\n顺便看一下这个文件",
      },
    },
  });
  await flush();
  expect(target().injectedPrompts).toEqual([]);
  expect(target().injectedAttachments).toBeUndefined();
});
it("retains archived completions and removes only the session that was deleted", async () => {
  emit(result, "a");
  emit(result);
  await flush();
  state().toggleArchive("sb");
  expect(groupOf(target())).toBeUndefined();
  expect(readTasks().some((t) => t.id === "b")).toBe(false);
  expect(state().completedTasks["claude:sb"]).toBeDefined();
  const remove = vi.spyOn(mock, "deleteSession").mockRejectedValueOnce(new Error("failed")).mockResolvedValueOnce(true);
  expect(await state().deleteArchivedSession("sb")).toBe(false);
  expect(state().completedTasks["claude:sb"]).toBeDefined();
  expect(await state().deleteArchivedSession("sb")).toBe(true);
  expect(Object.keys(state().completedTasks)).toEqual(["claude:sa"]);
  remove.mockRestore();
});
it("preserves Markdown links when summarizing and closes Task Center when jumping to a task file", async () => {
  const long = "说明文本\n- 查看 [TaskCenter.tsx](file:///Users/demo/src/TaskCenter.tsx#L10-L20)";
  expect(formatTaskSummary(long, 32)).toBe("说明文本\n- 查看…");
  expect(formatTaskSummary("第一行内容很长很长很长很长很长\n第二行 [a](file:///b)", 22)).toBe("第一行内容很长很长很长很长很长…");
  expect(sanitizeTruncatedMarkdown("文本 [snapshot](file:///Users/demo/H")).toBe("文本 snapshot…");
  expect(sanitizeTruncatedMarkdown("```ts\nconst x = 1;")).toBe("```ts\nconst x = 1;\n```");
  expect(sanitizeTruncatedMarkdown("分析完成\n\n<details>\n<sum…")).toBe("分析完成…");
  expect(sanitizeTruncatedMarkdown("分析完成\n\n<det…")).toBe("分析完成…");
  expect(summaryHeadline("---\n<details>\n<summary>相关代码位置</summary>\n- a")).toBe("相关代码位置");

  expect(state().tasksOpen).toBe(true);
  expect(state().activeTabId).toBe("a");
  const jumped = await state().openFileInWorkbench("src/App.tsx", {
    tabId: "b",
    knownRelative: true,
  });
  expect(jumped).toBe(true);
  expect(state().tasksOpen).toBe(false);
  expect(state().activeTabId).toBe("b");
  const panel = state().rightPanels.b;
  expect(panel.open).toBe(true);
  expect(panel.tabs.find((t) => t.id === panel.activeId)?.fileRevealRequest?.path).toBe("src/App.tsx");
});

it("re-indexes main composer images, updates mention labels on remove, and restores image mentions on recall", async () => {
  state().selectTab("a");
  state().addAttachments(
    [1, 2, 3, 4, 5].map((n) => ({
      id: `shot-${n}`,
      kind: "image" as const,
      index: 1,
      name: `shot-${n}.png`,
      mediaType: "image/png",
      data: `DATA-${n}`,
    })),
  );
  state().setDraftSegments([
    { type: "text", text: "看 " },
    { type: "mention", attachmentId: "shot-2", label: "图片 2", kind: "image" },
    { type: "text", text: " 和 " },
    { type: "mention", attachmentId: "shot-4", label: "图片 4", kind: "image" },
  ]);

  // Removing image 1 re-indexes remaining 4 to 1..4 and updates inline mention chips to 图片 1 / 图片 3
  state().removeAttachment("shot-1");
  const tabA = state().tabs.a;
  expect(tabA.attachments.map((att) => `${att.id}:${att.index}`)).toEqual([
    "shot-2:1",
    "shot-3:2",
    "shot-4:3",
    "shot-5:4",
  ]);
  expect(tabA.segments).toEqual([
    { type: "text", text: "看 " },
    { type: "mention", attachmentId: "shot-2", label: "图片 1", kind: "image" },
    { type: "text", text: " 和 " },
    { type: "mention", attachmentId: "shot-4", label: "图片 3", kind: "image" },
  ]);
  expect(tabA.draft).toBe("看 @图片 1 和 @图片 3");

  // Reloaded history user message recalled back into composer restores interactive image mentions
  emit(result, "a");
  await flush();
  useApp.setState((s) => ({
    tabs: {
      ...s.tabs,
      a: {
        ...s.tabs.a,
        draft: "",
        segments: [],
        attachments: [],
        images: [],
        chat: {
          ...s.tabs.a.chat,
          status: "idle",
          items: [
            {
              kind: "user",
              id: "hist-u-1",
              uuid: "uuid-u-1",
              text: "参考 [图片 1] 和 [图片 2]",
              images: [
                { id: "hist-img-0", mediaType: "image/png", data: "AAA" },
                { id: "hist-img-1", mediaType: "image/png", data: "BBB" },
              ],
            },
          ],
        },
      },
    },
  }));
  const rewindSpy = vi.spyOn(mock, "rewindSession").mockResolvedValueOnce({ sessionId: "sa-rewound", path: null });
  try {
    await state().recallMessage("a", "hist-u-1");
    const recalled = state().tabs.a;
    expect(recalled.attachments.map((att) => `${att.id}:${att.index}`)).toEqual([
      "hist-img-0:1",
      "hist-img-1:2",
    ]);
    expect(recalled.segments).toEqual([
      { type: "text", text: "参考 " },
      { type: "mention", attachmentId: "hist-img-0", label: "图片 1", kind: "image" },
      { type: "text", text: " 和 " },
      { type: "mention", attachmentId: "hist-img-1", label: "图片 2", kind: "image" },
    ]);
  } finally {
    rewindSpy.mockRestore();
  }
});
