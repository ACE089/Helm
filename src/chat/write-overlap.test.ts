import { describe, expect, it } from "vitest";
import type { AppState, SideChatThread, TabState } from "../app-store";
import { mapAcpToolCall } from "./acp-tool-mapping";
import { createChatState } from "./reducer";
import type { Block, ChatState, Item, ToolStatus } from "./types";
import { activeWritePaths, resolveWritePath, selectWriteOverlaps, writeOverlapSessionId } from "./write-overlap";

type Tool = Extract<Block, { kind: "tool" }>;
const root = "/path/to/workspace";
const user = (id = "u", inlineReply = false): Item => ({ kind: "user", id, text: "Update the file", images: [], inlineReply });
const assistant = (...blocks: Block[]): Item => ({ kind: "assistant", id: "a", messageId: "a", streamed: true, blocks });
const edit = (path: string, status: ToolStatus = "done", name = "Edit"): Tool => ({
  kind: "tool", id: "edit", name, status, input: { file_path: path }, inputJson: "{}", childCount: 0,
});
const chat = (...items: Item[]): ChatState => createChatState({ cwd: root, status: "running", items });
const tab = (id: string, state: ChatState, cwd = root): TabState => ({
  id, cwd, title: id, projectName: "workspace", live: true, chat: state,
} as TabState);
const workspace = (tabs: TabState[], sideChats: AppState["sideChats"] = {}): Pick<AppState, "tabs" | "sideChats"> => ({
  tabs: Object.fromEntries(tabs.map(value => [value.id, value])), sideChats,
});

describe("write overlap", () => {
  it("matches actual normalized paths across single and multi-repository roots", () => {
    const state = workspace([
      tab("workspace", chat(user(), assistant(edit("repo/src/./file.ts")))),
      tab("repo", { ...chat(user(), assistant(edit("src/temp/../file.ts"))), cwd: `${root}/repo` }, `${root}/repo`),
      tab("other-repo", { ...chat(user(), assistant(edit("src/file.ts"))), cwd: `${root}/other` }, `${root}/other`),
    ]);
    const overlaps = selectWriteOverlaps(state);
    expect(overlaps.get("workspace")).toEqual({ paths: [`${root}/repo/src/file.ts`], peers: [{ id: "repo", title: "repo" }] });
    expect(overlaps.has("repo")).toBe(true);
    expect(overlaps.has("other-repo")).toBe(false);
  });

  it("keeps independent worktrees separate but detects an explicitly shared absolute file", () => {
    const first = tab("main", chat(user(), assistant(edit("src/file.ts"))));
    const second = tab("feature", { ...chat(user(), assistant(edit("src/file.ts"))), cwd: "/path/to/feature" }, "/path/to/feature");
    expect(selectWriteOverlaps(workspace([first, second])).size).toBe(0);
    second.chat = chat(user(), assistant(edit(`${root}/src/file.ts`)));
    expect(selectWriteOverlaps(workspace([first, second])).size).toBe(2);
  });

  it("includes side threads even with an idle parent, and de-duplicates peers and paths", () => {
    const side = { id: "side", title: "Side task", live: true, chat: chat(user(), assistant(edit("file.ts"), edit("./file.ts", "running", "Write"))) } as SideChatThread;
    const main = tab("main", chat(user(), assistant(edit("file.ts"))));
    const idle = tab("parent", { ...chat(), status: "idle" });
    const result = selectWriteOverlaps(workspace([main, idle], {
      parent: { open: false, fullscreen: false, activeId: side.id, threads: [side] },
    }));
    expect(result.size).toBe(2);
    expect(result.get("main")).toEqual({ paths: [`${root}/file.ts`], peers: [{ id: writeOverlapSessionId("parent", "side"), title: "Side task" }] });
    expect(result.has(writeOverlapSessionId("parent", "side"))).toBe(true);
    expect(result.has("parent")).toBe(false);
  });

  it("excludes reads, guessed shell writes, failures, denial and incomplete input", () => {
    const tools = [
      edit("read", "done", "Read"),
      { ...edit("shell", "running", "Bash"), input: { command: "printf hello > file.ts", fileChanges: [{ path: "file.ts" }] } },
      ...(["error", "denied", "interrupted", "streaming"] as ToolStatus[]).map(status => edit(status, status)),
      { ...edit("failed-result"), result: { text: "failed", isError: true } },
      { ...edit("plugin"), pluginTool: true },
      edit("good", "running", "MultiEdit"),
    ];
    expect(activeWritePaths(chat(user(), assistant(...tools)), true, root)).toEqual([`${root}/good`]);
  });

  it("uses normalized Codex change lists and Antigravity edit locations", () => {
    const codex: Tool = { ...edit("first.ts"), ...mapAcpToolCall({
      kind: "edit", status: "completed", rawInput: { path: "first.ts", fileChanges: [
        { path: "first.ts", kind: { type: "update", move_path: "renamed.ts" }, diff: "" },
        { path: "second.ts", kind: { type: "add" }, diff: "hello" },
        null,
      ] },
    }) };
    const agy: Tool = { ...edit(""), ...mapAcpToolCall({
      kind: "edit", status: "in_progress", locations: [{ path: `${root}/agy.ts` }],
      rawInput: { Path: `${root}/agy.ts`, Content: "hello" },
    }) };
    expect([...activeWritePaths(chat(user(), assistant(codex, agy)), true, root)].sort()).toEqual([
      `${root}/agy.ts`, `${root}/first.ts`, `${root}/renamed.ts`, `${root}/second.ts`,
    ]);
  });

  it("retains inline answers in the current turn and drops paths after a new prompt", () => {
    const current = chat(user(), assistant(edit("first.ts")), user("answer", true), assistant(edit("second.ts")));
    expect([...activeWritePaths(current, true, root)].sort()).toEqual([`${root}/first.ts`, `${root}/second.ts`]);
    const next = { ...current, items: [...current.items, user("next"), assistant(edit("next.ts"))] };
    expect(activeWritePaths(next, true, root)).toEqual([`${root}/next.ts`]);
  });

  it("ignores settled history, process restarts, replay and inactive sessions", () => {
    const current = chat(user(), assistant(edit("file.ts")));
    for (const status of ["starting", "idle", "exited"] as const) {
      expect(activeWritePaths({ ...current, status }, true, root)).toEqual([]);
    }
    expect(activeWritePaths(current, false, root)).toEqual([]);
    expect(activeWritePaths({ ...current, acp: { configOptions: [], commands: [], supportsImages: false, replay: { baseCount: 0, items: [] } } }, true, root)).toEqual([]);
    const turnEnd: Item = { kind: "turn_end", id: "end", durationMs: 1, costUsd: 0, inputTokens: 0, cacheTokens: 0, outputTokens: 0, isError: false };
    expect(activeWritePaths({ ...current, items: [...current.items, turnEnd] }, true, root)).toEqual([]);
    expect(activeWritePaths(chat(assistant(edit("orphan.ts"))), true, root)).toEqual([]);
    expect(activeWritePaths(chat(user(), turnEnd, assistant(edit("late.ts"))), true, root)).toEqual([]);
    const state = workspace([tab("one", current), tab("two", current)]);
    expect(selectWriteOverlaps(state).size).toBe(2);
    expect(selectWriteOverlaps({ ...state, tabs: { ...state.tabs, two: { ...state.tabs.two, chat: { ...current, status: "idle" } } } }).size).toBe(0);
  });

  it("does not scan old turns and shares cached results for unchanged histories", () => {
    const historical = assistant();
    Object.defineProperty(historical, "blocks", { get: () => { throw new Error("Old history was scanned"); } });
    const current = chat(historical, user(), assistant(edit("file.ts")));
    const state = workspace([tab("one", current), tab("two", current)]);
    const first = selectWriteOverlaps(state);
    expect(selectWriteOverlaps(state)).toBe(first);
    expect(activeWritePaths(current, true, root)).toEqual([`${root}/file.ts`]);
  });
});

describe("write path resolution", () => {
  it("requires concrete local paths and a known base for relative paths", () => {
    expect(resolveWritePath("../shared/file.ts", root)).toBe("/path/to/shared/file.ts");
    expect(resolveWritePath("/path/to/file.ts", "")).toBe("/path/to/file.ts");
    for (const value of ["", "~/.config/file", "https://example.com/file", "file:///path/to/file", "bad\npath", null]) {
      expect(resolveWritePath(value, root)).toBeUndefined();
    }
    expect(resolveWritePath("file.ts", "")).toBeUndefined();
  });
});
