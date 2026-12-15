import { describe, expect, it, vi } from "vitest";
import { createMockBridge } from "../bridge/mock";
import type { Bridge, TreeFileDiff } from "../bridge/types";

const mockBridge = createMockBridge("default");
vi.mock("../bridge", () => ({
  bridge: new Proxy({} as Bridge, {
    get(_target, property) {
      return mockBridge[property as keyof Bridge];
    },
  }),
}));

import type { Block, Item } from "../chat/types";
import type { TurnRecord } from "./types";
import {
  aggregateSessionTurnFiles,
  filterActiveSessionTurns,
  isReadOnlyAssistantTurn,
  loadAggregatedSessionFileDiff,
  resolveNetSessionFiles,
  resolveTurnChanges,
  turnFilesToChangedSummaries,
} from "./session-changes";

function makeTurn(
  turnIndex: number,
  userItemId: string,
  promptPreview: string,
  files: TurnRecord["files"],
  opts: { startTree?: string; endTree?: string; status?: TurnRecord["status"] } = {},
): TurnRecord {
  const startTree = opts.startTree ?? `start-${turnIndex}`;
  const endTree = opts.endTree ?? `end-${turnIndex}`;
  return {
    key: `sess-1#${turnIndex}`,
    sessionKey: "sess-1",
    cwd: "/work",
    turnIndex,
    userItemId,
    promptHash: "",
    promptPreview,
    status: opts.status ?? "done",
    startedAtMs: 1000 + turnIndex * 100,
    endedAtMs: 1050 + turnIndex * 100,
    start: [{ relPath: ".", head: "main", tree: startTree, excludedPaths: [], error: null }],
    end: [{ relPath: ".", head: "main", tree: endTree, excludedPaths: [], error: null }],
    files,
    hunksDropped: false,
  };
}

function makeTool(id: string, name: string): Block {
  return {
    kind: "tool",
    id,
    name,
    input: {},
    inputJson: "{}",
    status: "done",
    childCount: 0,
  };
}

describe("session-changes", () => {
  it("recognizes read-only turns vs command/edit/subagent turns", () => {
    expect(
      isReadOnlyAssistantTurn([
        {
          kind: "assistant",
          id: "a1",
          messageId: "m1",
          streamed: false,
          blocks: [
            { kind: "thinking", text: "hmm", done: true, startedAt: 0 },
            makeTool("t1", "Read"),
            makeTool("t2", "Grep"),
            { kind: "text", text: "Answer" },
          ],
        },
      ]),
    ).toBe(true);

    expect(
      isReadOnlyAssistantTurn([
        {
          kind: "assistant",
          id: "a2",
          messageId: "m2",
          streamed: false,
          blocks: [makeTool("t1", "Bash"), { kind: "text", text: "Done" }],
        },
      ]),
    ).toBe(false);

    expect(
      isReadOnlyAssistantTurn([
        {
          kind: "assistant",
          id: "a3",
          messageId: "m3",
          streamed: false,
          blocks: [makeTool("sa1", "Agent")],
        },
      ]),
    ).toBe(false);
  });

  it("filters out read-only turns while retaining Bash/exec and subagent turns", () => {
    const items: Item[] = [
      { kind: "user", id: "u0", text: "Explain foo.ts", images: [] },
      {
        kind: "assistant",
        id: "a0",
        messageId: "a0",
        streamed: false,
        blocks: [makeTool("t0", "Read"), { kind: "text", text: "Explanation" }],
      },
      { kind: "user", id: "u1", text: "Edit bar.ts via exec", images: [] },
      {
        kind: "assistant",
        id: "a1",
        messageId: "a1",
        streamed: false,
        blocks: [makeTool("t1", "Bash"), { kind: "text", text: "Updated bar.ts" }],
      },
    ];

    const turns: TurnRecord[] = [
      makeTurn(0, "u0", "Explain foo.ts", [
        {
          repoRelPath: ".",
          path: "external.ts",
          workspaceRelPath: "external.ts",
          oldPath: null,
          status: "modified",
          additions: 5,
          deletions: 2,
          isBinary: false,
          diff: null,
        },
      ]),
      makeTurn(1, "u1", "Edit bar.ts via exec", [
        {
          repoRelPath: ".",
          path: "src/bar.ts",
          workspaceRelPath: "src/bar.ts",
          oldPath: null,
          status: "modified",
          additions: 12,
          deletions: 3,
          isBinary: false,
          diff: null,
        },
      ]),
    ];

    const active = filterActiveSessionTurns(turns, items);
    expect(active.map((t) => t.turnIndex)).toEqual([1]);
    expect(active[0].files[0].path).toBe("src/bar.ts");
  });

  it("aggregates multi-turn and multi-repo edits and preserves added status", () => {
    const t0 = makeTurn(
      0,
      "u0",
      "Create module",
      [
        {
          repoRelPath: "Helm",
          path: "src/new.ts",
          workspaceRelPath: "Helm/src/new.ts",
          oldPath: null,
          status: "added",
          additions: 20,
          deletions: 0,
          isBinary: false,
          diff: null,
        },
        {
          repoRelPath: "claude-guard",
          path: "src/lib.rs",
          workspaceRelPath: "claude-guard/src/lib.rs",
          oldPath: null,
          status: "modified",
          additions: 4,
          deletions: 1,
          isBinary: false,
          diff: null,
        },
      ],
      { startTree: "t0-start", endTree: "t0-end" },
    );

    const t1 = makeTurn(
      1,
      "u1",
      "Refine new.ts",
      [
        {
          repoRelPath: "Helm",
          path: "src/new.ts",
          workspaceRelPath: "Helm/src/new.ts",
          oldPath: null,
          status: "modified",
          additions: 5,
          deletions: 2,
          isBinary: false,
          diff: null,
        },
      ],
      { startTree: "t1-start", endTree: "t1-end" },
    );

    const files = aggregateSessionTurnFiles([t1, t0]);
    expect(files).toHaveLength(2);
    const helmNew = files.find((f) => f.key === "Helm::src/new.ts")!;
    expect(helmNew.status).toBe("added");
    expect(helmNew.turnCount).toBe(2);
    expect(helmNew.firstTurn.key).toBe(t0.key);
    expect(helmNew.lastTurn.key).toBe(t1.key);
    expect(helmNew.additions).toBe(23);
    expect(helmNew.deletions).toBe(0);

    const summaries = turnFilesToChangedSummaries(t0, "/work");
    expect(summaries.map((s) => s.relPath)).toEqual(["Helm/src/new.ts", "claude-guard/src/lib.rs"]);
    expect(summaries[0].added).toBe(20);
  });

  it("loads net diff from firstTurn.start to lastTurn.end when a file spans multiple turns", async () => {
    const fakeDiff: TreeFileDiff = {
      repoRelPath: ".",
      filePath: "src/app.ts",
      workspaceRelPath: "src/app.ts",
      staged: false,
      hunks: [],
      additions: 10,
      deletions: 3,
      firstChangedLine: 1,
      isBinary: false,
      isTruncated: false,
      rawSnippet: "@@ -1 +1 @@\n+net",
      targetTree: "end-1",
      status: "modified",
    };
    const spy = vi.spyOn(mockBridge, "reviewTreeFileDiff").mockResolvedValueOnce(fakeDiff);

    const t0 = makeTurn(0, "u0", "t0", [
      {
        repoRelPath: ".",
        path: "src/app.ts",
        workspaceRelPath: "src/app.ts",
        oldPath: null,
        status: "modified",
        additions: 4,
        deletions: 1,
        isBinary: false,
        diff: null,
      },
    ]);
    const t1 = makeTurn(1, "u1", "t1", [
      {
        repoRelPath: ".",
        path: "src/app.ts",
        workspaceRelPath: "src/app.ts",
        oldPath: null,
        status: "modified",
        additions: 6,
        deletions: 2,
        isBinary: false,
        diff: null,
      },
    ]);

    const [entry] = aggregateSessionTurnFiles([t0, t1]);
    const diff = await loadAggregatedSessionFileDiff(entry);

    expect(spy).toHaveBeenCalledWith("/work", ".", "start-0", "end-1", "src/app.ts", null);
    expect(diff).toEqual(fakeDiff);
    spy.mockRestore();
  });

  it("retains Bash/edit turns split by inline replies or mid-turn notices while still excluding fully read-only split turns", () => {
    const items: Item[] = [
      // Turn 0: Bash edit -> inlineReply -> text-only reply (must keep)
      { kind: "user", id: "u0", text: "run script", images: [] },
      {
        kind: "assistant",
        id: "a0",
        messageId: "a0",
        streamed: false,
        blocks: [makeTool("t0", "Bash")],
      },
      { kind: "user", id: "i0", text: "ok", images: [], inlineReply: true },
      {
        kind: "assistant",
        id: "a0b",
        messageId: "a0b",
        streamed: false,
        blocks: [{ kind: "text", text: "Done" }],
      },
      // Turn 1: text-only -> context_compacted notice -> Bash edit (must keep)
      { kind: "user", id: "u1", text: "refactor", images: [] },
      {
        kind: "assistant",
        id: "a1",
        messageId: "a1",
        streamed: false,
        blocks: [{ kind: "text", text: "Starting..." }],
      },
      { kind: "notice", id: "n1", level: "info", text: "上下文已压缩", divider: true },
      {
        kind: "assistant",
        id: "a1b",
        messageId: "a1b",
        streamed: false,
        blocks: [makeTool("t1", "Bash"), { kind: "text", text: "Finished" }],
      },
      // Turn 2: read-only -> inlineReply -> read-only (must exclude)
      { kind: "user", id: "u2", text: "explain", images: [] },
      {
        kind: "assistant",
        id: "a2",
        messageId: "a2",
        streamed: false,
        blocks: [makeTool("t2", "Read")],
      },
      { kind: "user", id: "i2", text: "more detail", images: [], inlineReply: true },
      {
        kind: "assistant",
        id: "a2b",
        messageId: "a2b",
        streamed: false,
        blocks: [{ kind: "text", text: "Here are more details." }],
      },
    ];

    const file = {
      repoRelPath: ".",
      path: "src/a.ts",
      workspaceRelPath: "src/a.ts",
      oldPath: null,
      status: "modified" as const,
      additions: 2,
      deletions: 0,
      isBinary: false,
      diff: null,
    };
    const turns: TurnRecord[] = [
      makeTurn(0, "u0", "run script", [file]),
      makeTurn(1, "u1", "refactor", [{ ...file, path: "src/b.ts", workspaceRelPath: "src/b.ts" }]),
      makeTurn(2, "u2", "explain", [{ ...file, path: "src/external.ts", workspaceRelPath: "src/external.ts" }]),
    ];

    const active = filterActiveSessionTurns(turns, items);
    expect(active.map((t) => t.turnIndex)).toEqual([0, 1]);
  });

  it("drops files added and deleted in the same session and tracks net lifecycle transitions", () => {
    const addedFile = {
      repoRelPath: ".",
      path: "tmp.ts",
      workspaceRelPath: "tmp.ts",
      oldPath: null,
      status: "added" as const,
      additions: 2,
      deletions: 0,
      isBinary: false,
      diff: null,
    };
    const t0 = makeTurn(0, "u0", "create tmp", [
      addedFile,
      {
        repoRelPath: ".",
        path: "existing.ts",
        workspaceRelPath: "existing.ts",
        oldPath: null,
        status: "modified",
        additions: 5,
        deletions: 2,
        isBinary: false,
        diff: null,
      },
      {
        repoRelPath: ".",
        path: "recreated.ts",
        workspaceRelPath: "recreated.ts",
        oldPath: null,
        status: "modified",
        additions: 3,
        deletions: 1,
        isBinary: false,
        diff: null,
      },
      {
        repoRelPath: ".",
        path: "draft.ts",
        workspaceRelPath: "draft.ts",
        oldPath: null,
        status: "added",
        additions: 4,
        deletions: 0,
        isBinary: false,
        diff: null,
      },
    ]);
    const t1 = makeTurn(1, "u1", "cleanup & rename", [
      { ...addedFile, status: "deleted", additions: 0, deletions: 2 },
      {
        repoRelPath: ".",
        path: "existing.ts",
        workspaceRelPath: "existing.ts",
        oldPath: null,
        status: "deleted",
        additions: 0,
        deletions: 13,
        isBinary: false,
        diff: null,
      },
      {
        repoRelPath: ".",
        path: "recreated.ts",
        workspaceRelPath: "recreated.ts",
        oldPath: null,
        status: "deleted",
        additions: 0,
        deletions: 10,
        isBinary: false,
        diff: null,
      },
      {
        repoRelPath: ".",
        path: "final.ts",
        workspaceRelPath: "final.ts",
        oldPath: "draft.ts",
        status: "renamed",
        additions: 1,
        deletions: 0,
        isBinary: false,
        diff: null,
      },
    ]);
    const t2 = makeTurn(2, "u2", "recreate existing", [
      {
        repoRelPath: ".",
        path: "recreated.ts",
        workspaceRelPath: "recreated.ts",
        oldPath: null,
        status: "added",
        additions: 8,
        deletions: 0,
        isBinary: false,
        diff: null,
      },
    ]);

    const files = aggregateSessionTurnFiles([t0, t1, t2]);
    expect(files.find((f) => f.path === "tmp.ts")).toBeUndefined();
    expect(files.find((f) => f.path === "draft.ts")).toBeUndefined();

    expect(files.find((f) => f.path === "existing.ts")).toMatchObject({
      status: "deleted",
      additions: 0,
      deletions: 10,
    });
    expect(files.find((f) => f.path === "recreated.ts")).toMatchObject({
      status: "modified",
    });
    expect(files.find((f) => f.path === "final.ts")).toMatchObject({
      status: "added",
      oldPath: null,
      additions: 5,
      deletions: 0,
    });
  });

  it("refines multi-turn modified files via Git tree diff and drops reverted files", async () => {
    const spy = vi.spyOn(mockBridge, "reviewTreeDiffFiles").mockResolvedValueOnce({
      repoRelPath: ".",
      baseTree: "start-0",
      targetTree: "end-1",
      truncated: false,
      files: [
        {
          path: "src/kept.ts",
          oldPath: null,
          status: "modified",
          additions: 3,
          deletions: 1,
          isBinary: false,
        },
      ],
    });

    const t0 = makeTurn(0, "u0", "edit both", [
      {
        repoRelPath: ".",
        path: "src/kept.ts",
        workspaceRelPath: "src/kept.ts",
        oldPath: null,
        status: "modified",
        additions: 10,
        deletions: 2,
        isBinary: false,
        diff: null,
      },
      {
        repoRelPath: ".",
        path: "src/reverted.ts",
        workspaceRelPath: "src/reverted.ts",
        oldPath: null,
        status: "modified",
        additions: 4,
        deletions: 0,
        isBinary: false,
        diff: null,
      },
    ]);
    const t1 = makeTurn(1, "u1", "tweak and revert", [
      {
        repoRelPath: ".",
        path: "src/kept.ts",
        workspaceRelPath: "src/kept.ts",
        oldPath: null,
        status: "modified",
        additions: 2,
        deletions: 9,
        isBinary: false,
        diff: null,
      },
      {
        repoRelPath: ".",
        path: "src/reverted.ts",
        workspaceRelPath: "src/reverted.ts",
        oldPath: null,
        status: "modified",
        additions: 0,
        deletions: 4,
        isBinary: false,
        diff: null,
      },
    ]);

    const aggregated = aggregateSessionTurnFiles([t0, t1]);
    const resolved = await resolveNetSessionFiles(aggregated);
    expect(spy).toHaveBeenCalledWith("/work", ".", "start-0", "end-1");
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({
      path: "src/kept.ts",
      status: "modified",
      additions: 3,
      deletions: 1,
    });
    spy.mockRestore();
  });

  it("prefers completed ledger turn when Edit and Bash both modify files in the same turn", () => {
    const ledgerTurn = makeTurn(0, "u0", "edit and format", [
      {
        repoRelPath: ".",
        path: "package.json",
        workspaceRelPath: "package.json",
        oldPath: null,
        status: "modified",
        additions: 1,
        deletions: 1,
        isBinary: false,
        diff: null,
      },
      {
        repoRelPath: ".",
        path: "pnpm-lock.yaml",
        workspaceRelPath: "pnpm-lock.yaml",
        oldPath: null,
        status: "modified",
        additions: 40,
        deletions: 12,
        isBinary: false,
        diff: null,
      },
    ]);
    const editingAssistants: Extract<Item, { kind: "assistant" }>[] = [
      {
        kind: "assistant",
        id: "a0",
        messageId: "a0",
        streamed: false,
        blocks: [
          {
            kind: "tool",
            id: "e0",
            name: "Edit",
            input: { file_path: "/work/package.json", old_string: '"a": 1', new_string: '"a": 2' },
            inputJson: "{}",
            status: "done",
            childCount: 0,
          },
          makeTool("b0", "Bash"),
        ],
      },
    ];

    const completed = resolveTurnChanges({
      assistants: editingAssistants,
      isLive: false,
      sessionTurns: [ledgerTurn],
      turnUser: { id: "u0", text: "edit and format" },
      turnIndex: 0,
      cwd: "/work",
      isTurnReadOnly: false,
      isLastGroupOfTurn: true,
    });
    expect(completed.turnKey).toBe(ledgerTurn.key);
    expect(completed.files.map((f) => f.relPath)).toEqual(["package.json", "pnpm-lock.yaml"]);

    // Earlier segment of an inlineReply-split turn should not render a duplicate card.
    const earlierSegment = resolveTurnChanges({
      assistants: editingAssistants,
      isLive: false,
      sessionTurns: [ledgerTurn],
      turnUser: { id: "u0", text: "edit and format" },
      turnIndex: 0,
      cwd: "/work",
      isTurnReadOnly: false,
      isLastGroupOfTurn: false,
    });
    expect(earlierSegment.files).toEqual([]);

    // While live, continue showing live tool edits before ledger capture finishes.
    const live = resolveTurnChanges({
      assistants: editingAssistants,
      isLive: true,
      sessionTurns: [ledgerTurn],
      turnUser: { id: "u0", text: "edit and format" },
      turnIndex: 0,
      cwd: "/work",
      isTurnReadOnly: false,
      isLastGroupOfTurn: true,
    });
    expect(live.turnKey).toBeUndefined();
    expect(live.files.map((f) => f.relPath)).toEqual(["package.json"]);
  });
});
