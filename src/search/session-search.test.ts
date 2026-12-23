import { describe, expect, it, vi } from "vitest";
import type { TabState } from "../app-store";
import type { Entry } from "../sidebar-order";
import type { HistoryTarget, RouterHistory } from "../bridge";
import { MAX_SEARCH_RESULTS, searchOpenSessions, searchSessionHistory, searchSnippet, type SessionSearchProgress } from "./session-search";

const entry = (key: string, harness: Entry["harness"] = "claude", tabId: string | null = null): Entry => ({
  key, sessionId: key, harness, tabId, title: key, cwd: "/example/project", projectName: "project", time: 1,
  summary: null, status: "idle", live: false, pinned: false, archived: false,
});
const tab = (id: string, items: TabState["chat"]["items"]): TabState => ({ id, chat: { items } }) as TabState;
const user = (id: string, text: string) => ({ kind: "user" as const, id, text, images: [] });
const empty = (): RouterHistory => ({ covered: [], unavailable: [], matches: [] });

describe("session text search", () => {
  it("matches normalized terms and retains context around the match", () => {
    expect(searchSnippet("前文。Search\n  PAGINATION 已完成。后文。", "search pagination")).toBe("前文。Search PAGINATION 已完成。后文。");
    expect(searchSnippet("first keyword and second term", "term keyword")).toBeTruthy();
    expect(searchSnippet("first keyword", "keyword absent")).toBeNull();
    expect(searchSnippet("a".repeat(100) + "target" + "b".repeat(300), "target")).toHaveLength(222);
  });

  it("searches every harness in memory while excluding hidden blocks and inline replies", () => {
    const harnesses: Entry["harness"][] = ["claude", "codex", "antigravity", "pi", "opencode", "plugin.example"];
    const entries = harnesses.map(id => entry(id, id, id));
    const tabs = Object.fromEntries(harnesses.map(id => [id, tab(id, [user(id, "Find visible needle"),
      { ...user("inline", "hidden needle"), inlineReply: true },
      { kind: "assistant", id: "answer", messageId: "m", streamed: false, blocks: [
        { kind: "text", text: "answer needle" }, { kind: "thinking", text: "secret needle", done: true, startedAt: 0 },
      ] },
    ])]));
    const hits = searchOpenSessions("needle", entries, tabs);
    expect(hits).toHaveLength(12);
    expect(hits.every(hit => !hit.snippet.includes("hidden") && !hit.snippet.includes("secret"))).toBe(true);
    expect(hits[0].itemId).toBe("answer");
  });

  it("does not surface credential-bearing lines", () => {
    expect(searchSnippet("visible needle\napi_key=example-needle", "needle")).toBe("visible needle");
    expect(searchSnippet("Authorization: Bearer example-needle", "needle")).toBeNull();
  });

  it("publishes bounded local batches and one Codex read with collision-free handles", async () => {
    const entries = [...Array.from({ length: 17 }, (_, i) => entry(String(i))),
      ...Array.from({ length: 12 }, (_, i) => entry(String(i), "codex"))];
    const read = vi.fn(async (_query: string, targets: HistoryTarget[], _recent?: boolean, _fullText?: boolean): Promise<RouterHistory> => ({
      ...empty(), covered: targets.map((target: { sessionId: string }) => target.sessionId),
      matches: targets.map((target: { sessionId: string }) => ({ sessionId: target.sessionId, role: "user", snippet: "needle", turnIndex: 2 })),
    }));
    const progress: SessionSearchProgress[] = [];
    await searchSessionHistory({ query: "needle", entries, tabs: {}, signal: new AbortController().signal, onProgress: p => progress.push(p), readHistory: read, cancelHistory: async () => {} });
    expect(read.mock.calls.map(call => call[1].length)).toEqual([8, 12, 8, 1]);
    expect(new Set(read.mock.calls.flatMap(call => call[1].map((target: { sessionId: string }) => target.sessionId))).size).toBe(29);
    expect(progress.at(-1)?.hits).toHaveLength(29);
    expect(progress.at(-1)?.hits.at(-1)).toMatchObject({ entry: { harness: "codex", key: "11" }, turnIndex: 2 });
    expect(progress.at(-1)?.searching).toBe(false);
    expect(read.mock.calls.every(call => call[3] === true)).toBe(true);
  });

  it("ignores a cancelled response and serializes the next search without dispatching stale batches", async () => {
    let release!: (value: RouterHistory) => void;
    const read = vi.fn().mockImplementationOnce(() => new Promise(resolve => { release = resolve; })).mockResolvedValue(empty());
    const oldProgress = vi.fn();
    const currentProgress = vi.fn();
    const controller = new AbortController();
    const old = searchSessionHistory({ query: "old", entries: Array.from({ length: 16 }, (_, i) => entry(String(i))), tabs: {}, signal: controller.signal, onProgress: oldProgress, readHistory: read, cancelHistory: async () => {} });
    await Promise.resolve();
    controller.abort();
    const current = searchSessionHistory({ query: "new", entries: [entry("new", "codex")], tabs: {}, signal: new AbortController().signal, onProgress: currentProgress, readHistory: read, cancelHistory: async () => {} });
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(1);
    release({ ...empty(), matches: [{ sessionId: "0", role: "user", snippet: "old" }] });
    await Promise.all([old, current]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls.map(call => call[0])).toEqual(["old", "new"]);
    expect(oldProgress).toHaveBeenCalledTimes(1);
    expect(currentProgress.mock.calls.at(-1)?.[0]).toMatchObject({ query: "new", searching: false, hits: [] });
  });

  it("reports failed, unsupported and capped history without dropping memory matches", async () => {
    const entries = [entry("open", "pi", "open"), ...Array.from({ length: 305 }, (_, i) => entry(String(i)))];
    const read = vi.fn(async (_query: string, targets: HistoryTarget[]) => {
      if (targets[0].sessionId === "0") throw new Error("unavailable");
      return { ...empty(), matches: targets.map((target: { sessionId: string }) => ({ sessionId: target.sessionId, role: "assistant" as const, snippet: "needle" })) };
    });
    const progress: SessionSearchProgress[] = [];
    await searchSessionHistory({ query: "needle", entries, tabs: { open: tab("open", [user("message", "memory needle")]) }, signal: new AbortController().signal, onProgress: p => progress.push(p), readHistory: read, cancelHistory: async () => {} });
    const last = progress.at(-1)!;
    expect(last).toMatchObject({ unavailable: 9, limited: true, searching: false });
    expect(last.hits).toHaveLength(MAX_SEARCH_RESULTS);
    expect(last.hits[0].itemId).toBe("message");
    expect(read.mock.calls.flatMap(call => call[1]).length).toBeLessThan(305);
  });

  it("searches local records beyond 300 sessions and bounds only the single Codex batch", async () => {
    const entries = [...Array.from({ length: 305 }, (_, i) => entry(String(i))),
      ...Array.from({ length: 305 }, (_, i) => entry("codex-" + i, "codex"))];
    const read = vi.fn(async (_query: string, targets: HistoryTarget[]): Promise<RouterHistory> => ({
      ...empty(), matches: targets.filter(target => target.nativeId === "304").map(target => ({
        sessionId: target.sessionId, role: "user", snippet: "oldest needle",
      })),
    }));
    const progress: SessionSearchProgress[] = [];
    await searchSessionHistory({ query: "needle", entries, tabs: {}, signal: new AbortController().signal, onProgress: p => progress.push(p), readHistory: read, cancelHistory: async () => {} });
    const calls = read.mock.calls.map(call => call[1]);
    expect(calls.filter(targets => targets[0].harness === "codex").map(targets => targets.length)).toEqual([300]);
    expect(calls.flat().filter(target => target.harness === "claude")).toHaveLength(305);
    expect(progress.at(-1)).toMatchObject({ limited: true, hits: [{ entry: { key: "304" } }] });
  });

  it("does not inspect memory or dispatch reads for empty, oversized or cancelled queries", async () => {
    const read = vi.fn();
    const entries = Object.defineProperty([], Symbol.iterator, { get() { throw new Error("must not inspect"); } });
    for (const query of [" ", "x".repeat(2049), "needle"]) {
      const controller = new AbortController();
      if (query === "needle") controller.abort();
      await searchSessionHistory({ query, entries, tabs: {}, signal: controller.signal, onProgress: vi.fn(), readHistory: read, cancelHistory: async () => {} });
    }
    expect(read).not.toHaveBeenCalled();
  });

  it("cancels the native request so a new Codex query can enter immediately", async () => {
    let release!: (value: RouterHistory) => void;
    const read = vi.fn().mockImplementationOnce(() => new Promise(resolve => { release = resolve; })).mockResolvedValue(empty());
    const cancel = vi.fn(async () => { release(empty()); });
    const controller = new AbortController();
    const old = searchSessionHistory({ query: "old", entries: [entry("saved", "codex")], tabs: {}, signal: controller.signal, onProgress: vi.fn(), readHistory: read, cancelHistory: cancel });
    await Promise.resolve();
    controller.abort();
    const next = searchSessionHistory({ query: "new", entries: [entry("saved", "codex")], tabs: {}, signal: new AbortController().signal, onProgress: vi.fn(), readHistory: read, cancelHistory: cancel });
    await Promise.all([old, next]);
    expect(cancel).toHaveBeenCalledExactlyOnceWith(read.mock.calls[0][4]);
    expect(read.mock.calls.map(call => call[0])).toEqual(["old", "new"]);
  });

  it("publishes local matches while Codex is pending and sorts both by recent activity", async () => {
    let release!: (value: RouterHistory) => void;
    const read = vi.fn(async (_query: string, targets: HistoryTarget[]): Promise<RouterHistory> => {
      if (targets[0].harness === "codex") return new Promise(resolve => { release = resolve; });
      return { ...empty(), matches: [{ sessionId: targets[0].sessionId, role: "user", snippet: "local needle" }] };
    });
    const progress: SessionSearchProgress[] = [];
    const local = entry("local");
    const codex = { ...entry("codex", "codex"), time: 2 };
    const task = searchSessionHistory({ query: "needle", entries: [local, codex], tabs: {}, signal: new AbortController().signal, onProgress: p => progress.push(p), readHistory: read, cancelHistory: async () => {} });
    await Promise.resolve();
    await Promise.resolve();
    expect(progress.at(-1)).toMatchObject({ searching: true, hits: [{ entry: { key: "local" } }] });
    const target = read.mock.calls.find(call => call[1][0].harness === "codex")![1][0];
    release({ ...empty(), matches: [{ sessionId: target.sessionId, role: "assistant", snippet: "codex needle" }] });
    await task;
    expect(progress.at(-1)?.hits.map(hit => hit.entry.key)).toEqual(["codex", "local"]);
    expect(progress.at(-1)?.searching).toBe(false);
  });
});
