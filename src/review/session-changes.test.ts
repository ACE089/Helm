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
    expect(helmNew.additions).toBe(25);
    expect(helmNew.deletions).toBe(2);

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
});
