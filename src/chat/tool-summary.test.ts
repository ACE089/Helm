import { describe, expect, it } from "vitest";
import { mapAcpToolCall } from "./acp-tool-mapping";
import { diffCounts, lineDiff } from "./tool-summary";
import type { Block, Item } from "./types";
import { resolveTurnChanges } from "../review/session-changes";
import type { TurnRecord } from "../review/types";
import { extractChangedFiles } from "../ui/ChangesDrawer";

function lcsLength(a: readonly string[], b: readonly string[]): number {
  const n = a.length;
  const m = b.length;
  const dp = new Int32Array(m + 1);
  for (let i = 1; i <= n; i += 1) {
    let prevDiag = 0;
    for (let j = 1; j <= m; j += 1) {
      const saved = dp[j];
      if (a[i - 1] === b[j - 1]) {
        dp[j] = prevDiag + 1;
      } else {
        dp[j] = dp[j] >= dp[j - 1] ? dp[j] : dp[j - 1];
      }
      prevDiag = saved;
    }
  }
  return dp[m];
}

describe("lineDiff (Myers)", () => {
  it("counts only truly changed lines when distant hunks change in a large file", () => {
    const original = Array.from({ length: 1500 }, (_, i) => `line_${i}`);
    const updated = [...original];
    updated.splice(5, 0, "import_added_1", "import_added_2");
    updated[1492] = "line_1490_modified";
    updated.splice(1495, 1);
    updated.push("tail_new_1", "tail_new_2", "tail_new_3");

    const diff = lineDiff(original.join("\n"), updated.join("\n"));
    const counts = diffCounts(diff);

    // +2 imports, -1/+1 modified line, -1 deleted line, +3 tail lines => +6 -2
    expect(counts).toEqual({ added: 6, removed: 2 });
    expect(diff).toHaveLength(8);
  });

  it("matches exact optimal LCS edit distance across randomized line sequences", () => {
    let seed = 0x12345678;
    const nextInt = (max: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % max;
    };
    const alphabet = ["A", "B", "C", "D", "E", "F"];

    for (let trial = 0; trial < 150; trial += 1) {
      const lenA = nextInt(24);
      const lenB = nextInt(24);
      const a = Array.from({ length: lenA }, () => alphabet[nextInt(alphabet.length)]);
      const b = Array.from({ length: lenB }, () => alphabet[nextInt(alphabet.length)]);
      const oldText = a.join("\n");
      const newText = b.join("\n");
      const linesA = oldText.split("\n");
      const linesB = newText.split("\n");

      const diff = lineDiff(oldText, newText);
      const counts = diffCounts(diff);
      const expectedTotalEdits = linesA.length + linesB.length - 2 * lcsLength(linesA, linesB);

      expect(counts.added + counts.removed).toBe(expectedTotalEdits);
      expect(linesA.length - counts.removed + counts.added).toBe(linesB.length);
    }
  });

  it("returns empty diff for identical text and puts removals before additions on replacement", () => {
    expect(lineDiff("same\nfile", "same\nfile")).toEqual([]);
    expect(lineDiff("old", "new")).toEqual([
      { kind: "remove", text: "old" },
      { kind: "add", text: "new" },
    ]);
  });

  it("falls back gracefully without hanging when edit distance exceeds Myers budget", () => {
    const a = Array.from({ length: 2000 }, (_, i) => `old_${i}`).join("\n");
    const b = Array.from({ length: 2000 }, (_, i) => `new_${i}`).join("\n");
    const diff = lineDiff(a, b);
    expect(diffCounts(diff)).toEqual({ added: 2000, removed: 2000 });
  });
});

describe("extractChangedFiles & ChatChangesCard net diff alignment", () => {
  it("deduplicates chained full-file ACP edits on the same file into net counts", () => {
    const base = Array.from({ length: 200 }, (_, i) => `row_${i}`);
    const v1 = [...base];
    v1.splice(10, 0, "temp_helper_1", "temp_helper_2");
    const v2 = [...v1];
    v2.splice(10, 2, "final_helper"); // replaces the 2 temp lines with 1 final line
    v2.splice(190, 0, "bottom_note");

    const edit1: Block = {
      kind: "tool",
      id: "e1",
      inputJson: "{}",
      childCount: 0,
      ...mapAcpToolCall({
        kind: "edit",
        status: "completed",
        content: [{ type: "diff", path: "src/acp.rs", oldText: base.join("\n"), newText: v1.join("\n") }],
      }),
    };
    const edit2: Block = {
      kind: "tool",
      id: "e2",
      inputJson: "{}",
      childCount: 0,
      ...mapAcpToolCall({
        kind: "edit",
        status: "completed",
        content: [{ type: "diff", path: "src/acp.rs", oldText: v1.join("\n"), newText: v2.join("\n") }],
      }),
    };

    const items: Item[] = [
      { kind: "assistant", id: "a1", messageId: "m1", streamed: false, blocks: [edit1, edit2] },
    ];
    const files = extractChangedFiles(items, "/repo");
    expect(files).toHaveLength(1);
    // Net diff base -> v2 is just +2 ("final_helper", "bottom_note") -0, not (+2 +2 -2)
    expect(files[0]).toMatchObject({ relPath: "src/acp.rs", added: 2, removed: 0 });
    expect(files[0].operations).toHaveLength(2);
  });

  it("prefers Git ledger net counts on completed turns and falls back when live or read-only", () => {
    const ledgerTurn: TurnRecord = {
      key: "s1#0",
      sessionKey: "s1",
      cwd: "/repo",
      turnIndex: 0,
      userItemId: "u1",
      promptHash: "",
      promptPreview: "Update acp",
      status: "done",
      startedAtMs: 1,
      endedAtMs: 2,
      start: [],
      end: [],
      hunksDropped: false,
      files: [
        {
          repoRelPath: ".",
          path: "src/acp.rs",
          workspaceRelPath: "src/acp.rs",
          oldPath: null,
          status: "modified",
          additions: 12,
          deletions: 3,
          isBinary: false,
          diff: null,
        },
      ],
    };

    const editingAssistant: Extract<Item, { kind: "assistant" }> = {
      kind: "assistant",
      id: "a1",
      messageId: "m1",
      streamed: false,
      blocks: [
        {
          kind: "tool",
          id: "e1",
          name: "Edit",
          input: { file_path: "/repo/src/acp.rs", old_string: "a\nb\nc\nd\ne", new_string: "x\ny" },
          inputJson: "{}",
          status: "done",
          childCount: 0,
        },
        { kind: "text", text: "Done updating acp." },
      ],
    };

    // Completed non-read-only turn in Git repo prefers Git ledger (+12 -3)
    const completed = resolveTurnChanges({
      assistants: [editingAssistant],
      isLive: false,
      sessionTurns: [ledgerTurn],
      turnUser: { id: "u1", text: "Update acp" },
      turnIndex: 0,
      cwd: "/repo",
    });
    expect(completed.turnKey).toBe("s1#0");
    expect(completed.files).toMatchObject([{ relPath: "src/acp.rs", added: 12, removed: 3 }]);

    // Live turn falls back to tool edit extraction (+2 -5)
    const live = resolveTurnChanges({
      assistants: [editingAssistant],
      isLive: true,
      sessionTurns: [ledgerTurn],
      turnUser: { id: "u1", text: "Update acp" },
      turnIndex: 0,
      cwd: "/repo",
    });
    expect(live.turnKey).toBeUndefined();
    expect(live.files).toMatchObject([{ relPath: "src/acp.rs", added: 2, removed: 5 }]);

    // Read-only turn overlapping an external workspace edit returns empty
    const readOnly = resolveTurnChanges({
      assistants: [{ kind: "assistant", id: "a2", messageId: "m2", streamed: false, blocks: [{ kind: "text", text: "Explanation" }] }],
      isLive: false,
      sessionTurns: [ledgerTurn],
      turnUser: { id: "u1", text: "Update acp" },
      turnIndex: 0,
      cwd: "/repo",
    });
    expect(readOnly.files).toEqual([]);
  });
});
