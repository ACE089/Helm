import { describe, expect, it } from "vitest";
import type { GitCommitItem } from "../bridge/types";
import {
  canRevertCommit,
  filterCommits,
  requiresConfirmation,
  resolveResetPlan,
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
      affectedCommits: [sampleHistory[0]],
      pushedAffectedCount: 0,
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
    expect(plan.pushedAffectedCount).toBe(1);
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
      affectedCommits: [rootOnly[0]],
      pushedAffectedCount: 1,
    });
  });

  it("targets the selected ancestor and counts pushed commits that will be undone", () => {
    const plan = resolveResetPlan(sampleHistory, sampleHistory[2].hash);
    expect(plan.canReset).toBe(true);
    expect(plan.isHeadSelection).toBe(false);
    expect(plan.targetHash).toBe(sampleHistory[2].hash);
    expect(plan.targetShortHash).toBe("1111111");
    expect(plan.affectedCommits).toEqual([sampleHistory[0], sampleHistory[1]]);
    expect(plan.pushedAffectedCount).toBe(1);
  });

  it("handles missing or null selection", () => {
    expect(resolveResetPlan(sampleHistory, null)).toMatchObject({
      canReset: false,
      reason: "missing",
      affectedCommits: [],
      pushedAffectedCount: 0,
    });
    expect(resolveResetPlan(sampleHistory, "missing-hash")).toMatchObject({
      canReset: false,
      reason: "missing",
      affectedCommits: [],
      pushedAffectedCount: 0,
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
});
