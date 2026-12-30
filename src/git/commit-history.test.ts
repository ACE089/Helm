import { describe, expect, it } from "vitest";
import type { GitCommitItem } from "../bridge/types";
import {
  canRevertCommit,
  EMPTY_TREE_SHA1,
  EMPTY_TREE_SHA256,
  filterCommits,
  requiresConfirmation,
  resolveCommitDiffBase,
  resolveCommitDisplayRef,
  resolveResetPlan,
  resolveSmartCommitActions,
} from "./commit-history";

function makeCommit(overrides: Partial<GitCommitItem> & Pick<GitCommitItem, "hash" | "shortHash" | "subject">): GitCommitItem {
  return {
    body: "",
    authorName: "Alex",
    authoredAtMs: 1_700_000_000_000,
    parents: [],
    refs: [],
    pushed: false,
    isHead: false,
    ...overrides,
  };
}

const sampleHistory: GitCommitItem[] = [
  makeCommit({
    hash: "3333333333333333333333333333333333333333",
    shortHash: "3333333",
    subject: "feat: add unpushed validation rule",
    authorName: "Alex",
    parents: ["2222222222222222222222222222222222222222"],
    refs: [{ name: "feat/order", kind: "local" }],
    pushed: false,
    isHead: true,
  }),
  makeCommit({
    hash: "2222222222222222222222222222222222222222",
    shortHash: "2222222",
    subject: "fix: retry timeout on checkout",
    authorName: "Sam",
    parents: ["1111111111111111111111111111111111111111"],
    refs: [{ name: "origin/feat/order", kind: "remote" }],
    pushed: true,
  }),
  makeCommit({
    hash: "1111111111111111111111111111111111111111",
    shortHash: "1111111",
    subject: "chore: initial repository scaffold",
    authorName: "Jordan",
    parents: [],
    refs: [{ name: "v0.1.0", kind: "tag" }],
    pushed: true,
  }),
];

describe("resolveResetPlan", () => {
  it("undoes the latest commit by targeting its parent when HEAD is selected", () => {
    const plan = resolveResetPlan(sampleHistory, sampleHistory[0].hash);
    expect(plan).toEqual({
      canReset: true,
      reason: null,
      isHeadSelection: true,
      targetHash: sampleHistory[1].hash,
      targetShortHash: "2222222",
    });
  });

  it("falls back to first 7 chars of parent hash when parent is outside the loaded page", () => {
    const headOnly = [
      makeCommit({
        hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        shortHash: "aaaaaaa",
        subject: "head commit",
        parents: ["bbbbbbbccccccccccccccccccccccccccccccccc"],
        pushed: true,
        isHead: true,
      }),
    ];
    const plan = resolveResetPlan(headOnly, headOnly[0].hash);
    expect(plan.canReset).toBe(true);
    expect(plan.targetHash).toBe("bbbbbbbccccccccccccccccccccccccccccccccc");
    expect(plan.targetShortHash).toBe("bbbbbbb");
  });

  it("disables reset when HEAD is the root commit", () => {
    const rootOnly = [sampleHistory[2]];
    const plan = resolveResetPlan(rootOnly, rootOnly[0].hash);
    expect(plan).toEqual({
      canReset: false,
      reason: "root",
      isHeadSelection: true,
      targetHash: null,
      targetShortHash: null,
    });
  });

  it("targets the selected ancestor", () => {
    const plan = resolveResetPlan(sampleHistory, sampleHistory[2].hash);
    expect(plan.canReset).toBe(true);
    expect(plan.isHeadSelection).toBe(false);
    expect(plan.targetHash).toBe(sampleHistory[2].hash);
    expect(plan.targetShortHash).toBe("1111111");
  });

  it("handles missing or null selection", () => {
    expect(resolveResetPlan(sampleHistory, null)).toMatchObject({
      canReset: false,
      reason: "missing",
    });
    expect(resolveResetPlan(sampleHistory, "missing-hash")).toMatchObject({
      canReset: false,
      reason: "missing",
    });
  });
});

describe("requiresConfirmation", () => {
  it("requires confirmation for hard reset or when any pushed commit is affected", () => {
    expect(requiresConfirmation("soft", 0)).toBe(false);
    expect(requiresConfirmation("mixed", 0)).toBe(false);
    expect(requiresConfirmation("hard", 0)).toBe(true);
    expect(requiresConfirmation("soft", 1)).toBe(true);
    expect(requiresConfirmation("mixed", 2)).toBe(true);
    expect(requiresConfirmation("hard", 3)).toBe(true);
  });
});

describe("canRevertCommit", () => {
  it("allows single-parent commits and rejects root or merge commits", () => {
    expect(canRevertCommit({ parents: ["aaa"] })).toEqual({ ok: true });
    expect(canRevertCommit({ parents: [] })).toEqual({ ok: false, reason: "root" });
    expect(canRevertCommit({ parents: ["aaa", "bbb"] })).toEqual({ ok: false, reason: "merge" });
  });
});

describe("filterCommits", () => {
  it("returns all commits when query is empty or whitespace", () => {
    expect(filterCommits(sampleHistory, "")).toEqual(sampleHistory);
    expect(filterCommits(sampleHistory, "   ")).toEqual(sampleHistory);
  });

  it("matches subject, short hash, full hash, author, and ref names case-insensitively", () => {
    expect(filterCommits(sampleHistory, "VALIDATION")).toEqual([sampleHistory[0]]);
    expect(filterCommits(sampleHistory, "2222222")).toEqual([sampleHistory[1]]);
    expect(filterCommits(sampleHistory, "111111111111")).toEqual([sampleHistory[2]]);
    expect(filterCommits(sampleHistory, "sam")).toEqual([sampleHistory[1]]);
    expect(filterCommits(sampleHistory, "V0.1.0")).toEqual([sampleHistory[2]]);
    expect(filterCommits(sampleHistory, "origin/feat/order")).toEqual([sampleHistory[1]]);
    expect(filterCommits(sampleHistory, "nonexistent")).toEqual([]);
  });

  it("filters by unpushed scope without losing query filtering", () => {
    const interleaved: GitCommitItem[] = [
      sampleHistory[0],
      sampleHistory[1],
      makeCommit({
        hash: "4444444444444444444444444444444444444444",
        shortHash: "4444444",
        subject: "fix: second unpushed commit below a merged remote commit",
        authorName: "Alex",
        pushed: false,
      }),
      sampleHistory[2],
    ];
    expect(filterCommits(interleaved, "", "unpushed").map((c) => c.shortHash)).toEqual([
      "3333333",
      "4444444",
    ]);
    expect(filterCommits(interleaved, "second", "unpushed").map((c) => c.shortHash)).toEqual([
      "4444444",
    ]);
    expect(filterCommits(interleaved, "", "all")).toHaveLength(4);
  });

  it("composes onlyMine, onlyUnpushed, and text query independently", () => {
    const items: GitCommitItem[] = [
      makeCommit({ hash: "a".repeat(40), shortHash: "aaaaaaa", subject: "feat: mine unpushed", authorName: "Alex", pushed: false, isMine: true }),
      makeCommit({ hash: "b".repeat(40), shortHash: "bbbbbbb", subject: "fix: teammate unpushed", authorName: "Sam", pushed: false, isMine: false }),
      makeCommit({ hash: "c".repeat(40), shortHash: "ccccccc", subject: "chore: mine pushed", authorName: "Alex", pushed: true, isMine: true }),
    ];
    expect(filterCommits(items, "", { onlyMine: true }).map((c) => c.shortHash)).toEqual(["aaaaaaa", "ccccccc"]);
    expect(filterCommits(items, "", { onlyMine: true, onlyUnpushed: true }).map((c) => c.shortHash)).toEqual(["aaaaaaa"]);
    expect(filterCommits(items, "pushed", { onlyMine: true }).map((c) => c.shortHash)).toEqual(["aaaaaaa", "ccccccc"]);
    expect(filterCommits(items, "chore", { onlyMine: true }).map((c) => c.shortHash)).toEqual(["ccccccc"]);
  });
});

describe("resolveCommitDisplayRef", () => {
  const local = { name: "feat/order", kind: "local" } as const;
  const remote = { name: "origin/main", kind: "remote" } as const;
  const tag = { name: "v0.1.0", kind: "tag" } as const;

  it.each(["refs/heads/main", "refs/heads/feat/order", "HEAD"])("hides local tips when reviewing %s", target => {
    expect(resolveCommitDisplayRef([local], target)).toBeUndefined();
    expect(resolveCommitDisplayRef([local, remote], target)).toBe(remote);
    expect(resolveCommitDisplayRef([local, remote, tag], target)).toBe(tag);
  });

  it("skips the reviewed remote even when a local branch points to the same commit", () => {
    const other = { name: "upstream/main", kind: "remote" } as const;
    expect(resolveCommitDisplayRef([local, remote], "refs/remotes/origin/main")).toBeUndefined();
    expect(resolveCommitDisplayRef([local, remote, other], "refs/remotes/origin/main")).toBe(other);
  });
});

describe("resolveCommitDiffBase", () => {
  it("uses the first parent for normal and merge commits", () => {
    expect(
      resolveCommitDiffBase({
        hash: "3333333333333333333333333333333333333333",
        parents: ["2222222222222222222222222222222222222222"],
      }),
    ).toBe("2222222222222222222222222222222222222222");

    expect(
      resolveCommitDiffBase({
        hash: "4444444444444444444444444444444444444444",
        parents: [
          "1111111111111111111111111111111111111111",
          "2222222222222222222222222222222222222222",
        ],
      }),
    ).toBe("1111111111111111111111111111111111111111");
  });

  it("uses the canonical empty tree OID matching hash length for root commits", () => {
    expect(
      resolveCommitDiffBase({
        hash: "1111111111111111111111111111111111111111",
        parents: [],
      }),
    ).toBe(EMPTY_TREE_SHA1);

    expect(
      resolveCommitDiffBase({
        hash: "a".repeat(64),
        parents: [],
      }),
    ).toBe(EMPTY_TREE_SHA256);
  });
});

describe("resolveSmartCommitActions", () => {
  it("recommends keep-edits reset for unpushed commits and hides hard reset behind confirmation", () => {
    const plan = resolveResetPlan(sampleHistory, sampleHistory[0].hash);
    const result = resolveSmartCommitActions(sampleHistory[0], plan, {
      head: sampleHistory[0].hash,
      target: sampleHistory[1].hash,
      count: 1,
      pushedCount: 0,
    });
    expect(result.includesPushed).toBe(false);
    expect(result.revertBlockedReason).toBeNull();
    expect(result.actions).toEqual([
      { kind: "reset-mixed", recommended: true, requiresConfirm: false, danger: false, forcePush: false },
      { kind: "reset-hard", recommended: false, requiresConfirm: true, danger: true, forcePush: false },
      { kind: "revert", recommended: false, requiresConfirm: false, danger: false, forcePush: false },
    ]);
  });

  it("recommends non-rewriting revert when the commit is already pushed", () => {
    const plan = resolveResetPlan(sampleHistory, sampleHistory[1].hash);
    const result = resolveSmartCommitActions(sampleHistory[1], plan, {
      head: sampleHistory[0].hash,
      target: sampleHistory[1].hash,
      count: 1,
      pushedCount: 0,
    });
    expect(result.includesPushed).toBe(true);
    expect(result.actions[0]).toEqual({
      kind: "revert",
      recommended: true,
      requiresConfirm: false,
      danger: false,
      forcePush: false,
    });
    expect(result.actions.map((a) => a.kind)).toEqual(["revert", "reset-mixed", "reset-hard"]);
  });

  it("marks resets as forcePush + confirmation when pushed commits would be removed", () => {
    const plan = resolveResetPlan(sampleHistory, sampleHistory[2].hash);
    const result = resolveSmartCommitActions(sampleHistory[2], plan, {
      head: sampleHistory[0].hash,
      target: sampleHistory[2].hash,
      count: 2,
      pushedCount: 1,
    });
    expect(result.includesPushed).toBe(true);
    expect(result.revertBlockedReason).toBe("root");
    expect(result.actions).toEqual([
      { kind: "reset-mixed", recommended: false, requiresConfirm: true, danger: false, forcePush: true },
      { kind: "reset-hard", recommended: false, requiresConfirm: true, danger: true, forcePush: true },
    ]);
  });

  it("reports merge revert block while still offering confirmed reset options", () => {
    const mergeCommit = makeCommit({
      hash: "4444444444444444444444444444444444444444",
      shortHash: "4444444",
      subject: "Merge branch 'fix/a'",
      parents: [sampleHistory[1].hash, sampleHistory[2].hash],
      pushed: true,
    });
    const history = [sampleHistory[0], mergeCommit, sampleHistory[1]];
    const plan = resolveResetPlan(history, mergeCommit.hash);
    const result = resolveSmartCommitActions(mergeCommit, plan, {
      head: sampleHistory[0].hash,
      target: mergeCommit.hash,
      count: 1,
      pushedCount: 0,
    });
    expect(result.revertBlockedReason).toBe("merge");
    expect(result.actions.some((a) => a.kind === "revert")).toBe(false);
    expect(result.actions.map((a) => a.kind)).toEqual(["reset-mixed", "reset-hard"]);
  });

  it("returns no actions when HEAD is the root commit", () => {
    const rootOnly = [sampleHistory[2]];
    const plan = resolveResetPlan(rootOnly, rootOnly[0].hash);
    const result = resolveSmartCommitActions(rootOnly[0], plan, undefined);
    expect(result.actions).toEqual([]);
    expect(result.revertBlockedReason).toBe("root");
  });
});
