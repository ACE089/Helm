import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bridge, GitBranchInfo } from "../bridge/types";
import {
  createSelectedBranches,
  defaultPullSource,
  defaultPushSelection,
  defaultTrackForTarget,
  type BranchRowState,
} from "./branch-actions";

const gitPrepareBranch = vi.fn<(cwd: string, rel: string, plan: unknown) => Promise<string>>();
const gitCreateBranch =
  vi.fn<(cwd: string, rel: string, plan: unknown, oid: string) => Promise<void>>();

vi.mock("../bridge", () => ({
  bridge: {
    get gitPrepareBranch() {
      return gitPrepareBranch;
    },
    get gitCreateBranch() {
      return gitCreateBranch;
    },
  } as Partial<Bridge>,
}));

const CWD = "/ws";

function plan(branch: string, baseRef: string, checkout = true) {
  return { branch, baseRef, checkout };
}

function collect(states: Map<string, BranchRowState[]>) {
  return (relPath: string, state: BranchRowState, message?: string) => {
    const list = states.get(relPath) ?? [];
    list.push(state);
    states.set(relPath, list);
    void message;
  };
}

function info(overrides: Partial<GitBranchInfo> = {}): GitBranchInfo {
  return {
    relPath: ".",
    name: "repo",
    currentBranch: "main",
    defaultBase: "refs/remotes/origin/main",
    error: null,
    upstream: null,
    remotes: ["origin"],
    pushRemote: "origin",
    occupied: [],
    defaultBranches: ["refs/remotes/origin/HEAD"],
    localBranches: ["refs/heads/main"],
    remoteBranches: ["refs/remotes/origin/main", "refs/remotes/origin/HEAD"],
    ...overrides,
  };
}

beforeEach(() => {
  gitPrepareBranch.mockReset();
  gitCreateBranch.mockReset();
});

describe("defaultPullSource", () => {
  it("keeps publication independent of the default remote branch", () => {
    const base = "refs/remotes/origin/develop";
    const branch = info({ currentBranch: "topic", defaultBase: base, remoteBranches: [base] });
    expect(defaultPullSource(branch)).toBe(base);
    expect(defaultPushSelection(branch, "topic")).toEqual({ remote: "origin", target: "topic" });
  });

  it("allows main on a sole remote without a symbolic HEAD and avoids guessing between remotes", () => {
    expect(defaultPullSource(info({ defaultBase: null }))).toBe("refs/remotes/origin/main");
    expect(defaultPullSource(info({ defaultBase: null, remotes: ["origin", "fork"] }))).toBeNull();
    expect(defaultPullSource(info({ remoteBranches: [] }))).toBeNull();
  });
});

describe("createSelectedBranches", () => {
  it("creates only the selected rows with their exact plans and pinned oids", async () => {
    gitPrepareBranch
      .mockResolvedValueOnce("oid-a")
      .mockResolvedValueOnce("oid-c");
    const states = new Map<string, BranchRowState[]>();
    const rows = [
      { relPath: "a", plan: plan("feature", "refs/heads/base-a") },
      { relPath: "c", plan: plan("feature", "refs/remotes/origin/dev", false) },
    ];

    const ok = await createSelectedBranches(CWD, rows, collect(states));

    expect(ok).toBe(true);
    expect(gitPrepareBranch).toHaveBeenCalledTimes(2);
    expect(gitCreateBranch).toHaveBeenCalledTimes(2);
    expect(gitCreateBranch).toHaveBeenNthCalledWith(1, CWD, "a", rows[0].plan, "oid-a");
    expect(gitCreateBranch).toHaveBeenNthCalledWith(2, CWD, "c", rows[1].plan, "oid-c");
    // repo "b" was never selected and is never touched
    expect(states.get("a")).toEqual(["checking", "ready", "creating", "done"]);
    expect(states.get("c")).toEqual(["checking", "ready", "creating", "done"]);
  });

  it("aborts before any create when one prepare fails", async () => {
    gitPrepareBranch
      .mockResolvedValueOnce("oid-a")
      .mockRejectedValueOnce(new Error("基线已被占用"));
    const states = new Map<string, BranchRowState[]>();

    const ok = await createSelectedBranches(
      CWD,
      [
        { relPath: "a", plan: plan("feature", "HEAD") },
        { relPath: "b", plan: plan("feature", "HEAD") },
      ],
      collect(states),
    );

    expect(ok).toBe(false);
    expect(gitCreateBranch).not.toHaveBeenCalled();
    expect(states.get("a")).toEqual(["checking", "ready"]);
    expect(states.get("b")).toEqual(["checking", "error"]);
  });

  it("continues after a create failure and reports done/error per row", async () => {
    gitPrepareBranch.mockResolvedValue("oid-x");
    gitCreateBranch
      .mockRejectedValueOnce(new Error("分支已存在"))
      .mockResolvedValueOnce();
    const states = new Map<string, BranchRowState[]>();

    const ok = await createSelectedBranches(
      CWD,
      [
        { relPath: "a", plan: plan("feature", "HEAD") },
        { relPath: "b", plan: plan("feature", "HEAD") },
      ],
      collect(states),
    );

    expect(ok).toBe(false);
    expect(gitCreateBranch).toHaveBeenCalledTimes(2);
    expect(states.get("a")).toEqual(["checking", "ready", "creating", "error"]);
    expect(states.get("b")).toEqual(["checking", "ready", "creating", "done"]);
  });
});

describe("defaultPushSelection", () => {
  it("defaults to the upstream branch on the push remote", () => {
    const sel = defaultPushSelection(
      info({ upstream: "origin/release", remotes: ["origin", "backup"], pushRemote: "origin" }),
      "main",
    );
    expect(sel).toEqual({ remote: "origin", target: "release" });
  });

  it("falls back to the branch name when the upstream lives on another remote", () => {
    const sel = defaultPushSelection(
      info({ upstream: "backup/main", remotes: ["origin", "backup"], pushRemote: "origin" }),
      "main",
    );
    expect(sel).toEqual({ remote: "origin", target: "main" });
  });

  it("returns no remote when several are configured and none is preferred", () => {
    const sel = defaultPushSelection(
      info({ remotes: ["origin", "backup"], pushRemote: null }),
      "main",
    );
    expect(sel).toEqual({ remote: null, target: "main" });
  });

  it("uses the only remote implicitly", () => {
    const sel = defaultPushSelection(info({ upstream: null }), "main");
    expect(sel).toEqual({ remote: "origin", target: "main" });
  });
});

describe("defaultTrackForTarget", () => {
  it("tracks first publication under the same name without upstream", () => {
    expect(
      defaultTrackForTarget({
        targetExists: false,
        target: "main",
        branch: "main",
        upstream: null,
      }),
    ).toBe(true);
  });

  it("does not track a renamed target", () => {
    expect(
      defaultTrackForTarget({
        targetExists: false,
        target: "other",
        branch: "main",
        upstream: null,
      }),
    ).toBe(false);
  });

  it("does not track when an upstream already exists or the target exists", () => {
    expect(
      defaultTrackForTarget({
        targetExists: false,
        target: "main",
        branch: "main",
        upstream: "origin/main",
      }),
    ).toBe(false);
    expect(
      defaultTrackForTarget({
        targetExists: true,
        target: "main",
        branch: "main",
        upstream: null,
      }),
    ).toBe(false);
  });
});
