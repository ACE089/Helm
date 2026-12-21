import { describe, expect, it } from "vitest";
import type { WorktreeRepoInfo } from "../bridge/types";
import type { WorktreeSpace } from "../settings";
import {
  displayRef,
  nestWorktreeSpaces,
  pickDefaultBase,
  resolveRepoBases,
  validateSpaceName,
} from "./worktree-form";

function repo(partial: Partial<WorktreeRepoInfo>): WorktreeRepoInfo {
  return {
    relPath: "api",
    name: "api",
    currentBranch: "main",
    defaultBase: null,
    remoteBranches: [],
    localBranches: [],
    error: null,
    ...partial,
  };
}

describe("displayRef", () => {
  it("strips remote and head prefixes", () => {
    expect(displayRef("refs/remotes/origin/dev")).toBe("origin/dev");
    expect(displayRef("refs/heads/main")).toBe("main");
    expect(displayRef("dev")).toBe("dev");
  });
});

describe("validateSpaceName", () => {
  it("accepts normal names and trims", () => {
    expect(validateSpaceName("task-a")).toBeNull();
    expect(validateSpaceName("  task-a  ")).toBeNull();
    expect(validateSpaceName("我的空间_1")).toBeNull();
  });

  it("rejects empty, separators, traversal and leading chars", () => {
    expect(validateSpaceName("")).toBe("空间名称不能为空");
    expect(validateSpaceName("   ")).toBe("空间名称不能为空");
    expect(validateSpaceName("a/b")).toBe("空间名称不能包含路径分隔符或 ..");
    expect(validateSpaceName("a\\b")).toBe("空间名称不能包含路径分隔符或 ..");
    expect(validateSpaceName("../x")).toBe("空间名称不能包含路径分隔符或 ..");
    expect(validateSpaceName("a..b")).toBe("空间名称不能包含路径分隔符或 ..");
    expect(validateSpaceName("-x")).toBe("空间名称不能以 - 或 . 开头");
    expect(validateSpaceName(".x")).toBe("空间名称不能以 - 或 . 开头");
    expect(validateSpaceName("a".repeat(81))).toBe("空间名称过长（最多 80 个字符）");
    expect(validateSpaceName("a".repeat(80))).toBeNull();
  });
});

describe("resolveRepoBases", () => {
  const repos = [
    repo({
      relPath: "api",
      remoteBranches: ["refs/remotes/origin/dev", "refs/remotes/origin/main"],
      localBranches: ["refs/heads/main"],
    }),
    repo({
      relPath: "web",
      remoteBranches: ["refs/remotes/origin/main"],
      localBranches: ["refs/heads/main", "refs/heads/feature/x"],
    }),
  ];

  it("uses unified base when every selected repo has it", () => {
    const out = resolveRepoBases(repos, ["api", "web"], "refs/remotes/origin/main", {}, "feature/y", );
    expect(out).toEqual([
      { relPath: "api", baseRef: "refs/remotes/origin/main", error: null },
      { relPath: "web", baseRef: "refs/remotes/origin/main", error: null },
    ]);
  });

  it("errors per repo missing the unified base and honours overrides", () => {
    const out = resolveRepoBases(
      repos,
      ["api", "web"],
      "refs/remotes/origin/dev",
      { web: "refs/remotes/origin/main" },
      "feature/y",
    );
    expect(out[0]).toEqual({
      relPath: "api",
      baseRef: "refs/remotes/origin/dev",
      error: null,
    });
    expect(out[1]).toEqual({
      relPath: "web",
      baseRef: "refs/remotes/origin/main",
      error: null,
    });

    const missing = resolveRepoBases(repos, ["web"], "refs/remotes/origin/dev", {}, "feature/y");
    expect(missing[0].baseRef).toBeNull();
    expect(missing[0].error).toBe("没有 origin/dev，请单独选择基线");
  });

  it("flags an existing same-name branch", () => {
    const out = resolveRepoBases(repos, ["web"], "refs/remotes/origin/main", {}, "feature/x");
    expect(out[0].error).toBe("已存在同名分支 feature/x");
  });
});

describe("pickDefaultBase", () => {
  it("prefers a remembered ref present in some repo", () => {
    const repos = [repo({ remoteBranches: ["refs/remotes/origin/dev"] })];
    expect(pickDefaultBase(repos, "refs/heads/main")).toBe("refs/remotes/origin/dev");
    const withLocal = [
      repo({ remoteBranches: [], localBranches: ["refs/heads/main"] }),
    ];
    expect(pickDefaultBase(withLocal, "refs/heads/main")).toBe("refs/heads/main");
  });

  it("falls back to the most frequent defaultBase", () => {
    const repos = [
      repo({ relPath: "a", defaultBase: "refs/remotes/origin/dev" }),
      repo({ relPath: "b", defaultBase: "refs/remotes/origin/dev" }),
      repo({ relPath: "c", defaultBase: "refs/remotes/origin/main" }),
    ];
    expect(pickDefaultBase(repos)).toBe("refs/remotes/origin/dev");
  });

  it("prefers common remote over arbitrary first when no remembered/defaultBase, then falls back", () => {
    expect(
      pickDefaultBase([
        repo({
          remoteBranches: ["refs/remotes/origin/aaa", "refs/remotes/origin/dev", "refs/remotes/origin/main"],
          localBranches: ["refs/heads/y"],
        }),
      ]),
    ).toBe("refs/remotes/origin/main");
    expect(
      pickDefaultBase([repo({ remoteBranches: ["refs/remotes/origin/x"], localBranches: ["refs/heads/y"] })]),
    ).toBe("refs/remotes/origin/x");
    expect(pickDefaultBase([repo({ remoteBranches: [], localBranches: ["refs/heads/y"] })])).toBe(
      "refs/heads/y",
    );
    expect(pickDefaultBase([])).toBeNull();
  });
});

interface TestGroup {
  cwd: string;
  projectName: string;
  time: number;
  entries: string[];
}

function group(cwd: string, time: number, entries: string[] = []): TestGroup {
  return { cwd, projectName: cwd.split("/").pop() ?? cwd, time, entries };
}

function space(path: string, parentCwd: string): WorktreeSpace {
  return {
    path,
    parentCwd,
    name: path.split("/").pop() ?? path,
    branch: "feature/x",
    repos: [],
    createdAtMs: 0,
  };
}

const createGroup = (cwd: string): TestGroup => group(cwd, 0);

describe("nestWorktreeSpaces", () => {
  it("nests a space with sessions under its existing parent", () => {
    const parent = "/work/app";
    const spacePath = "/work/app/.worktree/task-a";
    const groups = [group(parent, 100, ["s1"]), group(spacePath, 50, ["s2"])];
    const out = nestWorktreeSpaces(groups, [space(spacePath, parent)], createGroup);
    expect(out).toHaveLength(1);
    expect(out[0].cwd).toBe(parent);
    expect(out[0].spaces).toHaveLength(1);
    expect(out[0].spaces[0].space.path).toBe(spacePath);
    expect(out[0].spaces[0].group.entries).toEqual(["s2"]);
    expect(out[0].time).toBe(100);
  });

  it("keeps a sessionless space visible via a placeholder group", () => {
    const parent = "/work/app";
    const spacePath = "/work/app/.worktree/empty";
    const groups = [group(parent, 100, ["s1"])];
    const out = nestWorktreeSpaces(groups, [space(spacePath, parent)], createGroup);
    expect(out).toHaveLength(1);
    expect(out[0].spaces[0].group.cwd).toBe(spacePath);
    expect(out[0].spaces[0].group.entries).toEqual([]);
  });

  it("creates the parent group when it has no sessions of its own", () => {
    const parent = "/work/app";
    const spacePath = "/work/app/.worktree/task-a";
    const groups = [group(spacePath, 50, ["s2"]), group("/other/proj", 10, ["s3"])];
    const out = nestWorktreeSpaces(groups, [space(spacePath, parent)], createGroup);
    const parentGroup = out.find((g) => g.cwd === parent);
    expect(parentGroup).toBeDefined();
    expect(parentGroup!.spaces[0].group.entries).toEqual(["s2"]);
    expect(parentGroup!.time).toBe(50);
    expect(out.find((g) => g.cwd === "/other/proj")).toBeDefined();
    expect(out.find((g) => g.cwd === spacePath)).toBeUndefined();
  });

  it("leaves unrelated groups untouched", () => {
    const groups = [group("/a", 5, ["x"]), group("/b", 3, ["y"])];
    const out = nestWorktreeSpaces(groups, [], createGroup);
    expect(out.map((g) => g.cwd)).toEqual(["/a", "/b"]);
    expect(out.every((g) => g.spaces.length === 0)).toBe(true);
  });
});
