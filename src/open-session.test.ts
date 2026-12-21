import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockBridge } from "./bridge/mock";
import type { Bridge, LoadedSession, SessionSummary } from "./bridge/types";
import { TASK_STORAGE } from "./tasks";

const mockBridge = createMockBridge("default");
vi.mock("./bridge", () => ({
  bridge: new Proxy({} as Bridge, { get: (_, key) => mockBridge[key as keyof Bridge] }),
}));

import { useApp } from "./app-store";

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeClaudeLines(
  sessionId: string,
  cwd: string,
  turns: readonly { user: string; assistant: string; uuidSuffix?: string }[],
): Record<string, unknown>[] {
  const lines: Record<string, unknown>[] = [];
  turns.forEach((turn, idx) => {
    const suffix = turn.uuidSuffix ?? String(idx + 1);
    lines.push({
      type: "user",
      uuid: `u-${sessionId}-${suffix}`,
      sessionId,
      cwd,
      message: { role: "user", content: turn.user },
    });
    lines.push({
      type: "assistant",
      uuid: `a-${sessionId}-${suffix}`,
      sessionId,
      cwd,
      message: {
        id: `msg-${sessionId}-${suffix}`,
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: [{ type: "text", text: turn.assistant }],
      },
    });
  });
  return lines;
}

const storage = new Map<string, string>();

beforeAll(async () => {
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("window", { location: { search: "" }, matchMedia: () => ({ matches: false }) });
  vi.stubGlobal("document", { visibilityState: "hidden", documentElement: { dataset: {} } });
  await useApp.getState().boot();
});

beforeEach(() => {
  storage.delete(TASK_STORAGE);
  useApp.setState((state) => ({
    tabs: {},
    sideChats: {},
    rightPanels: {},
    activeTabId: null,
    tasksOpen: false,
    toast: null,
    workspace: { ...state.workspace, archivedIds: [], worktreeSpaces: [] },
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  useApp.getState().dismissToast();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe("openSession — Claude history and tab focus", () => {
  const claudeSummary = (overrides: Partial<SessionSummary> = {}): SessionSummary => ({
    harness: "claude",
    id: "claude-sess-1",
    path: "/path/to/sessions/claude-sess-1.jsonl",
    cwd: "/path/to/workspace-a",
    projectName: "workspace-a",
    title: "Session One",
    modifiedAtMs: 10_000,
    ...overrides,
  });

  it("opens a tab immediately on first open, keeps focus on the latest tab and avoids recording a spurious task", async () => {
    const slowA = createDeferred<LoadedSession>();
    const summaryA = claudeSummary({ id: "claude-slow-a", path: "/path/to/claude-slow-a.jsonl" });
    const summaryB = claudeSummary({ id: "claude-fast-b", path: "/path/to/claude-fast-b.jsonl", title: "Fast B" });

    const loadSpy = vi.spyOn(mockBridge, "loadSession").mockImplementation(async (path) => {
      if (path === summaryA.path) return slowA.promise;
      return {
        sessionId: summaryB.id,
        cwd: summaryB.cwd,
        truncated: false,
        lines: makeClaudeLines(summaryB.id, summaryB.cwd, [{ user: "B question", assistant: "B answer" }]),
      };
    });

    const openA = useApp.getState().openSession(summaryA);
    const tabAId = useApp.getState().activeTabId!;
    expect(tabAId).toBeTruthy();
    expect(useApp.getState().tabs[tabAId].task?.restored).toBe(true);
    expect(useApp.getState().tabs[tabAId].chat.sessionId).toBe(summaryA.id);
    // Pure history loading must not persist an interrupted task to localStorage.
    expect(storage.get(TASK_STORAGE) ?? "[]").toBe("[]");

    // Clicking the same slow session focuses it without issuing a duplicate loadSession call.
    await useApp.getState().openSession(summaryA);
    expect(loadSpy).toHaveBeenCalledTimes(1);

    // User opens fast session B while A is still loading.
    await useApp.getState().openSession(summaryB);
    const tabBId = useApp.getState().activeTabId!;
    expect(tabBId).not.toBe(tabAId);
    expect(useApp.getState().tabs[tabBId].chat.status).toBe("idle");

    // Slow session A finally resolves — must NOT steal activeTabId from B!
    slowA.resolve({
      sessionId: summaryA.id,
      cwd: summaryA.cwd,
      truncated: false,
      lines: makeClaudeLines(summaryA.id, summaryA.cwd, [{ user: "A question", assistant: "A answer" }]),
    });
    await openA;

    expect(useApp.getState().activeTabId).toBe(tabBId);
    expect(useApp.getState().tabs[tabAId].chat.status).toBe("idle");
    expect(
      useApp.getState().tabs[tabAId].chat.items.filter((item) => item.kind === "user").map((item) => item.text),
    ).toEqual(["A question"]);
  });

  it("does not steal focus when switching to Tasks view during slow Claude open", async () => {
    const slow = createDeferred<LoadedSession>();
    const summary = claudeSummary({ id: "claude-tasks-1", path: "/path/to/claude-tasks-1.jsonl" });
    vi.spyOn(mockBridge, "loadSession").mockReturnValueOnce(slow.promise);

    const pending = useApp.getState().openSession(summary);
    const tabId = useApp.getState().activeTabId!;
    useApp.getState().showTasks();
    expect(useApp.getState().tasksOpen).toBe(true);

    slow.resolve({
      sessionId: summary.id,
      cwd: summary.cwd,
      truncated: false,
      lines: makeClaudeLines(summary.id, summary.cwd, [{ user: "Hello", assistant: "Hi" }]),
    });
    await pending;

    expect(useApp.getState().tasksOpen).toBe(true);
    expect(useApp.getState().tabs[tabId].chat.status).toBe("idle");
  });

  it("never sends new edits in place of a draft submitted during loading", async () => {
    const summary = claudeSummary();
    const slow = createDeferred<LoadedSession>();
    vi.spyOn(mockBridge, "loadSession").mockReturnValueOnce(slow.promise);
    const launch = vi.spyOn(mockBridge, "startSession");
    const prev = useApp.getState();
    useApp.setState({ guardEnabled: false, localClaudeBin: "/example/claude" });
    try {
      const opening = prev.openSession(summary);
      const id = useApp.getState().activeTabId!;
      prev.setDraft("original");
      const pending = prev.send();
      prev.setDraft("unsent edit");
      slow.resolve({ sessionId: summary.id, cwd: summary.cwd, truncated: false, lines: [] });
      await Promise.all([opening, pending]);
      expect(launch).not.toHaveBeenCalled();
      expect(useApp.getState().tabs[id].draft).toBe("unsent edit");
    } finally {
      useApp.setState(prev);
    }
  });

  it("keeps a draft and allows a retry after a failed read", async () => {
    const summary = claudeSummary();
    const slow = createDeferred<LoadedSession>();
    const load = vi.spyOn(mockBridge, "loadSession").mockReturnValueOnce(slow.promise)
      .mockResolvedValueOnce({ sessionId: summary.id, cwd: summary.cwd, truncated: false, lines: [] });
    useApp.setState({ sessions: [summary] });
    const pending = useApp.getState().openSession(summary);
    const id = useApp.getState().activeTabId!;
    useApp.getState().setDraft("draft");
    slow.reject(new Error("read failed"));
    await pending;
    expect(useApp.getState().tabs[id].draft).toBe("draft");
    useApp.getState().selectTab(id);
    await vi.waitFor(() => expect(useApp.getState().tabs[id].task?.restored).toBe(false));
    expect(load).toHaveBeenCalledTimes(2);
    expect(useApp.getState().tabs[id].draft).toBe("draft");
  });
});
