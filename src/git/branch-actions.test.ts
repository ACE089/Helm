import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bridge, GitBranchInfo } from "../bridge/types";
import {
  COMMON_BASE_BRANCH_NAMES,
  createSelectedBranches,
  defaultNewBranchBase,
  defaultPullSource,
  defaultPushSelection,
  defaultTrackForTarget,
  orderedBaseRefs,
  orderedPushTargets,
  orderedSwitchRefs,
  rankRemoteRefs,
  resolveUnifiedNewBranchBase,
  type BranchRowState,
} from "./branch-actions";
import { filterRefOptions, menuPlacement } from "../ui/GitControls";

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

describe("defaultNewBranchBase", () => {
  it("honors valid defaultBase first, then origin defaultBranches, then other defaults", () => {
    // Valid defaultBase wins even when it belongs to upstream and origin also has a default.
    expect(
      defaultNewBranchBase(
        info({
          remotes: ["origin", "upstream"],
          defaultBase: "refs/remotes/upstream/main",
          defaultBranches: ["refs/remotes/upstream/main", "refs/remotes/origin/develop"],
          remoteBranches: [
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/develop",
            "refs/remotes/upstream/main",
          ],
        }),
      ),
    ).toBe("refs/remotes/upstream/main");

    // When defaultBase is null/stale, prefer origin among valid defaultBranches, else other default.
    expect(
      defaultNewBranchBase(
        info({
          remotes: ["origin", "upstream"],
          defaultBase: "refs/remotes/origin/deleted",
          defaultBranches: [
            "refs/remotes/origin/HEAD",
            "refs/remotes/upstream/main",
            "refs/remotes/origin/develop",
          ],
          remoteBranches: [
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/develop",
            "refs/remotes/upstream/main",
          ],
        }),
      ),
    ).toBe("refs/remotes/origin/develop");

    expect(
      defaultNewBranchBase(
        info({
          remotes: ["origin", "upstream"],
          defaultBase: null,
          defaultBranches: ["refs/remotes/upstream/release"],
          remoteBranches: ["refs/remotes/origin/main", "refs/remotes/upstream/release"],
        }),
      ),
    ).toBe("refs/remotes/upstream/release");
  });

  it("falls back to remote main/master/dev/pre/develop/me (origin preferred), else HEAD", () => {
    expect(COMMON_BASE_BRANCH_NAMES).toEqual(["main", "master", "dev", "pre", "develop", "me"]);
    for (let i = 0; i < COMMON_BASE_BRANCH_NAMES.length; i += 1) {
      const rem = COMMON_BASE_BRANCH_NAMES.slice(i);
      expect(
        defaultNewBranchBase(
          info({
            defaultBase: null,
            defaultBranches: [],
            remoteBranches: rem.map((n) => `refs/remotes/origin/${n}`),
          }),
        ),
      ).toBe(`refs/remotes/origin/${rem[0]}`);
    }

    expect(
      defaultNewBranchBase(
        info({
          remotes: ["backup", "origin"],
          defaultBase: null,
          defaultBranches: [],
          remoteBranches: ["refs/remotes/backup/main", "refs/remotes/origin/dev"],
        }),
      ),
    ).toBe("refs/remotes/origin/dev");

    expect(
      defaultNewBranchBase(
        info({
          remotes: ["fork", "upstream"],
          pushRemote: null,
          defaultBase: null,
          defaultBranches: [],
          remoteBranches: ["refs/remotes/fork/dev", "refs/remotes/upstream/main"],
        }),
      ),
    ).toBe("refs/remotes/upstream/main");

    expect(
      defaultNewBranchBase(
        info({ defaultBase: null, defaultBranches: [], remoteBranches: ["refs/remotes/origin/topic"] }),
      ),
    ).toBe("HEAD");
  });
});

describe("resolveUnifiedNewBranchBase", () => {
  it("returns shared default for single/multi repo and null when mixed or loading", () => {
    const a = info({ relPath: "a", defaultBase: "refs/remotes/origin/main", remoteBranches: ["refs/remotes/origin/main"] });
    const b = info({ relPath: "b", defaultBase: "refs/remotes/origin/main", remoteBranches: ["refs/remotes/origin/main"] });
    const c = info({ relPath: "c", defaultBase: "refs/remotes/origin/dev", remoteBranches: ["refs/remotes/origin/dev"] });

    expect(resolveUnifiedNewBranchBase({}, [])).toBeNull();
    expect(resolveUnifiedNewBranchBase({ a }, ["a"])).toBe("refs/remotes/origin/main");
    expect(resolveUnifiedNewBranchBase({ a, b }, ["a", "b"])).toBe("refs/remotes/origin/main");
    expect(resolveUnifiedNewBranchBase({ a, c }, ["a", "c"])).toBeNull();
    expect(resolveUnifiedNewBranchBase({ a }, ["a", "b"])).toBeNull();
  });
});

describe("orderedBaseRefs and base picker search", () => {
  it("orders relevant remote branches ahead of long local lists with no duplicates or */HEAD", () => {
    const locals = Array.from({ length: 70 }, (_, i) => `refs/heads/local-${String(i).padStart(2, "0")}`);
    const repo = info({
      currentBranch: "feat/cur",
      defaultBase: "refs/remotes/origin/release",
      defaultBranches: ["refs/remotes/origin/release", "refs/remotes/origin/HEAD"],
      localBranches: [...locals, "refs/heads/feat/cur", "refs/heads/local-00"],
      remoteBranches: [
        "refs/remotes/origin/HEAD",
        "refs/remotes/origin/zzz",
        "refs/remotes/origin/me",
        "refs/remotes/origin/develop",
        "refs/remotes/origin/pre",
        "refs/remotes/origin/dev",
        "refs/remotes/origin/master",
        "refs/remotes/origin/main",
        "refs/remotes/origin/release",
        "refs/remotes/origin/release",
      ],
    });

    const ordered = orderedBaseRefs([repo], "feat/cur");
    expect(new Set(ordered).size).toBe(ordered.length);
    expect(ordered.every((ref) => !ref.endsWith("/HEAD"))).toBe(true);
    expect(ordered.slice(0, 9)).toEqual([
      "refs/remotes/origin/pre",
      "refs/remotes/origin/dev",
      "refs/remotes/origin/main",
      "refs/remotes/origin/master",
      "refs/remotes/origin/develop",
      "refs/remotes/origin/release",
      "refs/remotes/origin/me",
      "refs/remotes/origin/zzz",
      "refs/heads/feat/cur",
    ]);
  });

  it("prioritizes checked repo defaults in multi-repo mode and ranks exact remote short names first on search", () => {
    const a = info({
      relPath: "a",
      defaultBase: "refs/remotes/origin/beta",
      remoteBranches: ["refs/remotes/origin/beta", "refs/remotes/origin/main"],
      localBranches: ["refs/heads/main"],
    });
    const b = info({
      relPath: "b",
      defaultBase: "refs/remotes/upstream/main",
      remoteBranches: ["refs/remotes/upstream/main", "refs/remotes/origin/main-backup"],
      localBranches: ["refs/heads/main"],
    });

    const ordered = orderedBaseRefs([a, b], undefined, [b]);
    expect(ordered).toEqual([
      "refs/remotes/upstream/main",
      "refs/remotes/origin/main",
      "refs/remotes/origin/beta",
      "refs/remotes/origin/main-backup",
      "refs/heads/main",
    ]);

    const options = ordered.map((key) => ({
      key,
      group: key.startsWith("refs/remotes/") ? "remote" : "local",
      label: key.replace(/^refs\/(heads|remotes)\//, ""),
    }));
    expect(filterRefOptions(options, "main").map((o) => o.label)).toEqual([
      "upstream/main", "origin/main", "origin/main-backup", "main",
    ]);
  });

  it("pins only full branch names in each group, even when the current branch differs", () => {
    const names = ["feature/pre", "master", "prefix", "main", "pre", "dev", "aaa"];
    const repo = info({
      remoteBranches: names.map((name) => `refs/remotes/origin/${name}`),
      localBranches: names.map((name) => `refs/heads/${name}`),
    });
    const ordered = orderedBaseRefs([repo], "prefix");
    expect(ordered.slice(0, 4)).toEqual(["pre", "dev", "main", "master"].map((name) => `refs/remotes/origin/${name}`));
    expect(ordered.slice(names.length, names.length + 5)).toEqual(
      ["pre", "dev", "main", "master", "prefix"].map((name) => `refs/heads/${name}`),
    );
    expect(defaultNewBranchBase(repo)).toBe("refs/remotes/origin/main");
  });

  it("promotes other common names without pinning prefixes or nested names", () => {
    const names = ["aaa", "feature/test", "release/1", "production", "staging", "test", "develop", "prod", "release", "dev"];
    const repo = info({
      remoteBranches: names.map((name) => `refs/remotes/origin/${name}`),
      localBranches: names.map((name) => `refs/heads/${name}`),
    });
    const expected = ["dev", "develop", "test", "staging", "release", "prod", "production", "aaa", "feature/test", "release/1"];
    expect(orderedBaseRefs([repo])).toEqual(
      ["refs/remotes/origin/", "refs/heads/"].flatMap((prefix) => expected.map((name) => prefix + name)),
    );
    expect(orderedPushTargets(repo, "origin", "aaa").map(({ name }) => name)).toEqual(expected);
  });

  it("keeps long lists reachable and filters by contiguous text with exact names first", () => {
    const options = Array.from({ length: 85 }, (_, i) => ({
      key: `refs/remotes/origin/preview-${i}`, label: `origin/preview-${i}`, group: "remote",
    }));
    options.push(
      { key: "refs/remotes/origin/pair-test", label: "origin/pair-test", group: "remote" },
      { key: "refs/remotes/origin/pre", label: "origin/pre", group: "remote" },
      { key: "refs/heads/pre", label: "pre", group: "local" },
    );
    expect(filterRefOptions(options, "")).toHaveLength(88);
    const filtered = filterRefOptions(options, " PRE ");
    expect(filtered).toHaveLength(87);
    expect(filtered[0].label).toBe("origin/pre");
    expect(filtered.at(-1)?.label).toBe("pre");
    expect(filterRefOptions(options, "refs/heads/pre").map((o) => o.label)).toEqual(["pre"]);
    expect(filterRefOptions(options, "origin/pre")[0].label).toBe("origin/pre");
    expect(filterRefOptions(options.filter((o) => o.label !== "origin/pre"), "pre")[0].label).toBe("pre");
  });

  it("ranks common remotes via shared rankRemoteRefs helper", () => {
    expect(
      rankRemoteRefs(
        ["refs/remotes/origin/aaa", "refs/remotes/origin/HEAD", "refs/remotes/origin/dev", "refs/remotes/origin/main"],
      ),
    ).toEqual(["refs/remotes/origin/dev", "refs/remotes/origin/main", "refs/remotes/origin/aaa"]);
  });
});

describe("branch menu placement", () => {
  it("keeps the trigger accessible in short windows and clamps the menu to the viewport", () => {
    expect(menuPlacement({ left: 440, top: 205, bottom: 239 }, 300, 600, 500))
      .toEqual({ left: 292, width: 300, top: 243, maxHeight: 249 });
    expect(menuPlacement({ left: 0, top: 290, bottom: 324 }, 440, 400, 500))
      .toEqual({ left: 8, width: 384, bottom: 214, maxHeight: 278 });
  });
});

describe("orderedPushTargets", () => {
  it("pins common targets, keeps existing branches together and preserves the publication target", () => {
    const repo = info({
      defaultBase: "refs/remotes/origin/release",
      defaultBranches: ["refs/remotes/origin/release", "refs/remotes/origin/HEAD"],
      remoteBranches: [
        "refs/remotes/origin/HEAD",
        "refs/remotes/origin/zzz",
        "refs/remotes/origin/develop",
        "refs/remotes/origin/me",
        "refs/remotes/origin/main",
        "refs/remotes/origin/master",
        "refs/remotes/origin/dev",
        "refs/remotes/origin/pre",
        "refs/remotes/origin/release",
        "refs/remotes/origin/aaa",
      ],
    });

    const targets = orderedPushTargets(repo, "origin", "feat/new");
    expect(targets.map((t) => t.name)).toEqual([
      "pre", "dev", "main", "master", "develop", "release", "me", "aaa", "zzz", "feat/new",
    ]);
    expect(targets.at(-1)).toEqual({ name: "feat/new", exists: false, isSameName: true, isDefault: false });
    expect(targets[5]).toEqual({ name: "release", exists: true, isSameName: false, isDefault: true });
    expect(defaultPushSelection(repo, "feat/new").target).toBe("feat/new");

    const existing = orderedPushTargets(repo, "origin", "main");
    expect(existing.slice(0, 4).map((t) => t.name)).toEqual(["pre", "dev", "main", "master"]);
    expect(existing.filter((t) => t.isSameName).map((t) => t.name)).toEqual(["main"]);
    expect(orderedPushTargets(repo, "origin", "HEAD", true).map((t) => t.name)[0]).toBe("pre");
  });
});

describe("orderedSwitchRefs", () => {
  it("puts local branches ahead of remote branches, keeps current and pinned on top, and sorts rest by recency", () => {
    const repo = info({
      currentBranch: "feat/current",
      defaultBase: "refs/remotes/origin/release",
      defaultBranches: ["refs/remotes/origin/release", "refs/remotes/origin/HEAD"],
      occupied: ["refs/heads/feat/wt-active"],
      localBranches: [
        "refs/heads/aaa-old",
        "refs/heads/feat/current",
        "refs/heads/feat/mid",
        "refs/heads/feat/recent",
        "refs/heads/feat/wt-active",
        "refs/heads/main",
        "refs/heads/dev",
        "refs/heads/pre",
        "refs/heads/zzz-untouched",
      ],
      remoteBranches: [
        "refs/remotes/origin/HEAD",
        "refs/remotes/origin/aaa-old",
        "refs/remotes/origin/zzz-fresh",
        "refs/remotes/origin/dev",
        "refs/remotes/origin/main",
        "refs/remotes/origin/release",
      ],
      refActivityMs: {
        "refs/heads/feat/wt-active": 9_000_000,
        "refs/heads/feat/recent": 8_000_000,
        "refs/heads/feat/mid": 5_000_000,
        "refs/heads/aaa-old": 1_000_000,
        "refs/heads/main": 2_000_000,
        "refs/remotes/origin/zzz-fresh": 7_000_000,
        "refs/remotes/origin/aaa-old": 1_000_000,
      },
    });

    const ordered = orderedSwitchRefs(repo);
    expect(ordered).toEqual([
      // Local: current -> pinned -> recency desc -> alphabetical -> occupied at bottom
      "refs/heads/feat/current",
      "refs/heads/pre",
      "refs/heads/dev",
      "refs/heads/main",
      "refs/heads/feat/recent",
      "refs/heads/feat/mid",
      "refs/heads/aaa-old",
      "refs/heads/zzz-untouched",
      "refs/heads/feat/wt-active",
      // Remote: pinned -> recency desc -> alphabetical (no */HEAD)
      "refs/remotes/origin/dev",
      "refs/remotes/origin/main",
      "refs/remotes/origin/release",
      "refs/remotes/origin/zzz-fresh",
      "refs/remotes/origin/aaa-old",
    ]);

    // Searching preserves local-first on exact-match ties and recency within partial matches.
    const options = ordered.map((key) => ({
      key,
      group: key.startsWith("refs/remotes/") ? "remote" : "local",
      label: key.replace(/^refs\/(heads|remotes)\//, ""),
    }));
    expect(filterRefOptions(options, "main").map((o) => o.label)).toEqual([
      "main",
      "origin/main",
    ]);
    expect(filterRefOptions(options, "feat").map((o) => o.label)).toEqual([
      "feat/current",
      "feat/recent",
      "feat/mid",
      "feat/wt-active",
    ]);
  });

  it("handles detached HEAD cleanly without promoting an unrelated local branch", () => {
    const repo = info({
      currentBranch: "HEAD (detached)",
      localBranches: ["refs/heads/feat/old", "refs/heads/feat/new", "refs/heads/main"],
      remoteBranches: ["refs/remotes/origin/main"],
      refActivityMs: {
        "refs/heads/feat/new": 5_000_000,
        "refs/heads/feat/old": 1_000_000,
      },
    });
    expect(orderedSwitchRefs(repo)).toEqual([
      "refs/heads/main",
      "refs/heads/feat/new",
      "refs/heads/feat/old",
      "refs/remotes/origin/main",
    ]);
  });
});
