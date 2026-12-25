import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  GitFileStatus,
  RepoFileChange,
  WorkspaceGitFileStatuses,
  WorkspaceGitSnapshot,
} from "../bridge/types";

const harness = vi.hoisted(() => ({
  effects: [] as Array<() => void | (() => void)>,
  updates: [] as unknown[],
  fileStatuses: vi.fn() as ReturnType<typeof vi.fn>,
  snapshot: vi.fn() as ReturnType<typeof vi.fn>,
  indexStamps: vi.fn() as ReturnType<typeof vi.fn>,
  bridgeObj: {} as Record<string, unknown>,
  slots: [] as Array<{
    value?: unknown;
    deps?: unknown[];
    cleanup?: () => void;
  }>,
  cursor: 0,
}));

vi.mock("react", () => ({
  useEffect: (effect: () => void | (() => void), deps: unknown[]) => {
    const index = harness.cursor++;
    const slot = (harness.slots[index] ??= {});
    if (slot.deps && deps.every((value, i) => Object.is(value, slot.deps![i]))) return;
    slot.deps = deps;
    harness.effects.push(() => {
      slot.cleanup?.();
      slot.cleanup = effect() || undefined;
    });
  },
  useState: (initial: unknown) => {
    const index = harness.cursor++;
    const slot = (harness.slots[index] ??= {
      value: typeof initial === "function" ? (initial as () => unknown)() : initial,
    });
    return [
      slot.value,
      (value: unknown) => {
        slot.value =
          typeof value === "function" ? (value as (prev: unknown) => unknown)(slot.value) : value;
        harness.updates.push(slot.value);
      },
    ];
  },
  useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps: unknown[]): T => {
    const index = harness.cursor++;
    const slot = (harness.slots[index] ??= {});
    if (!slot.deps || !deps.every((value, i) => Object.is(value, slot.deps![i]))) {
      slot.deps = deps;
      slot.value = fn;
    }
    return slot.value as T;
  },
}));

vi.mock("../bridge", () => ({ bridge: harness.bridgeObj }));

let cleanups: Array<() => void>;
let doc: EventTarget & { hidden: boolean };
let win: EventTarget;

async function mount(cwd: string | null | undefined, opts?: { active?: boolean }) {
  const { useWorkspaceGitFileStatuses } = await import("./file-statuses");
  const slots: typeof harness.slots = [];
  const render = (nextCwd: string | null | undefined, nextOpts?: { active?: boolean }) => {
    harness.slots = slots;
    harness.cursor = 0;
    const result = useWorkspaceGitFileStatuses(nextCwd, nextOpts);
    for (const effect of harness.effects.splice(0)) effect();
    return result;
  };
  cleanups.push(() => {
    for (const slot of slots) slot.cleanup?.();
  });
  const initial = render(cwd, opts);
  return { render, initial };
}

function makeChange(
  workspaceRelPath: string,
  status: GitFileStatus,
  staged: boolean,
): RepoFileChange {
  return {
    path: workspaceRelPath,
    oldPath: null,
    workspaceRelPath,
    status,
    staged,
    additions: null,
    deletions: null,
  };
}

function makeSnapshot(
  repos: Array<{
    relPath: string;
    indexStamp?: string;
    staged?: RepoFileChange[];
    unstaged?: RepoFileChange[];
  }>,
): WorkspaceGitSnapshot {
  return {
    cwd: "/path/to/workspace",
    repos: repos.map((repo) => ({
      relPath: repo.relPath,
      indexStamp: repo.indexStamp,
      name: repo.relPath === "." ? "workspace" : repo.relPath,
      absPath: `/path/to/workspace/${repo.relPath}`,
      branch: "main",
      detached: false,
      upstream: null,
      ahead: 0,
      behind: 0,
      unpushedCommits: 0,
      hasHead: true,
      staged: repo.staged ?? [],
      unstaged: repo.unstaged ?? [],
      totalChanged: (repo.staged?.length ?? 0) + (repo.unstaged?.length ?? 0),
      additions: 0,
      deletions: 0,
      error: null,
    })),
    totalChangedFiles: 0,
    totalAdditions: 0,
    totalDeletions: 0,
    scannedAtMs: 0,
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(0);
  harness.fileStatuses.mockReset().mockResolvedValue({
    files: { "src/App.ts": "modified" },
    repoStamps: { ".": "stamp-1" },
  } satisfies WorkspaceGitFileStatuses);
  harness.snapshot.mockReset().mockResolvedValue(makeSnapshot([]));
  harness.indexStamps.mockReset().mockResolvedValue(["stamp-1"]);
  harness.bridgeObj.gitWorkspaceFileStatuses = harness.fileStatuses;
  harness.bridgeObj.gitWorkspaceSnapshot = harness.snapshot;
  harness.bridgeObj.gitIndexStamps = harness.indexStamps;
  harness.effects = [];
  harness.updates = [];
  cleanups = [];
  doc = Object.assign(new EventTarget(), { hidden: false });
  win = Object.assign(new EventTarget(), {
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  });
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", win);
});

afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Git file status pure helpers", () => {
  it("normalizes workspace relative paths", async () => {
    const { normalizeWorkspaceRelPath } = await import("./file-statuses");
    expect(normalizeWorkspaceRelPath("./repo-a\\src\\App.ts")).toBe("repo-a/src/App.ts");
    expect(normalizeWorkspaceRelPath("/src/ui/Pane.tsx/")).toBe("src/ui/Pane.tsx");
    expect(normalizeWorkspaceRelPath("././com/example/Foo.java")).toBe("com/example/Foo.java");
    expect(normalizeWorkspaceRelPath(".")).toBe("");
    expect(normalizeWorkspaceRelPath("")).toBe("");
  });

  it("merges file statuses using exact IntelliJ priority order", async () => {
    const { mergeGitFileStatus } = await import("./file-statuses");
    // conflicted > added > renamed > copied > modified > untracked > deleted
    expect(mergeGitFileStatus(undefined, "modified")).toBe("modified");
    expect(mergeGitFileStatus("added", "modified")).toBe("added"); // AM -> added
    expect(mergeGitFileStatus("modified", "added")).toBe("added");
    expect(mergeGitFileStatus("deleted", "untracked")).toBe("untracked"); // git rm --cached -> untracked
    expect(mergeGitFileStatus("untracked", "deleted")).toBe("untracked");
    expect(mergeGitFileStatus("renamed", "modified")).toBe("renamed");
    expect(mergeGitFileStatus("copied", "modified")).toBe("copied");
    expect(mergeGitFileStatus("renamed", "copied")).toBe("renamed");
    expect(mergeGitFileStatus("added", "conflicted")).toBe("conflicted");
    expect(mergeGitFileStatus("conflicted", "added")).toBe("conflicted");
  });

  it("extracts statuses and repo stamps from single-repo and multi-repo snapshots", async () => {
    const { extractFileStatusesFromSnapshot } = await import("./file-statuses");
    const snap = makeSnapshot([
      {
        relPath: "repo-a",
        indexStamp: "s-a",
        staged: [
          makeChange("repo-a/src/new.ts", "added", true),
          makeChange("repo-a/src/uncached.ts", "deleted", true),
        ],
        unstaged: [
          makeChange("repo-a/src/new.ts", "modified", false),
          makeChange("repo-a/src/uncached.ts", "untracked", false),
        ],
      },
      {
        relPath: "repo-b",
        indexStamp: "s-b",
        staged: [makeChange("repo-b/com/example/Foo.java", "renamed", true)],
        unstaged: [makeChange("repo-b/conflict.md", "conflicted", false)],
      },
    ]);

    expect(extractFileStatusesFromSnapshot(snap)).toEqual({
      files: {
        "repo-a/src/new.ts": "added",
        "repo-a/src/uncached.ts": "untracked",
        "repo-b/com/example/Foo.java": "renamed",
        "repo-b/conflict.md": "conflicted",
      },
      repoStamps: {
        "repo-a": "s-a",
        "repo-b": "s-b",
      },
    });
  });

  it("computes ancestor directory statuses with directory priority", async () => {
    const { computeDirGitStatuses } = await import("./file-statuses");
    const dirs = computeDirGitStatuses({
      "repo-a/src/ui/Foo.tsx": "modified",
      "repo-a/src/ui/New.tsx": "untracked",
      "repo-a/src/added/Bar.ts": "added",
      "repo-a/src/added/Extra.ts": "untracked",
      "repo-b/only-untracked/a.txt": "untracked",
      "repo-b/only-deleted/b.txt": "deleted",
      "repo-c/merge/c.ts": "conflicted",
      "repo-c/merge/d.ts": "modified",
      "README.md": "modified",
    });

    expect(dirs).toEqual({
      "repo-a/src/ui": "modified",
      "repo-a/src/added": "added",
      "repo-a/src": "modified",
      "repo-a": "modified",
      "repo-b/only-untracked": "untracked",
      "repo-b/only-deleted": "deleted",
      "repo-b": "untracked",
      "repo-c/merge": "conflicted",
      "repo-c": "conflicted",
    });
  });
});

describe("useWorkspaceGitFileStatuses store and polling", () => {
  it("shares one initial fetch across consumers and avoids re-renders when unchanged", async () => {
    const cwd = "/path/to/workspace";
    const c1 = await mount(cwd);
    const c2 = await mount(cwd);
    await vi.advanceTimersByTimeAsync(0);

    expect(harness.fileStatuses).toHaveBeenCalledTimes(1);
    expect(harness.updates).toHaveLength(2);
    expect(c1.render(cwd).fileStatuses).toEqual({ "src/App.ts": "modified" });
    expect(c2.render(cwd).dirStatuses).toEqual({ src: "modified" });

    harness.updates = [];
    // 3s, 6s, 9s: only cheap gitIndexStamps runs (unchanged), zero gitWorkspaceFileStatuses calls.
    await vi.advanceTimersByTimeAsync(9_000);
    expect(harness.indexStamps).toHaveBeenCalledTimes(3);
    expect(harness.fileStatuses).toHaveBeenCalledTimes(1);
    expect(harness.updates).toHaveLength(0);

    // 12s: periodic full poll runs, returns identical statuses -> ZERO re-renders!
    await vi.advanceTimersByTimeAsync(3_000);
    expect(harness.fileStatuses).toHaveBeenCalledTimes(2);
    expect(harness.updates).toHaveLength(0);
  });

  it("refetches immediately when cheap index stamp changes at 3s", async () => {
    const cwd = "/path/to/workspace";
    const { render } = await mount(cwd);
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.fileStatuses).toHaveBeenCalledTimes(1);

    harness.indexStamps.mockResolvedValueOnce(["stamp-2"]);
    harness.fileStatuses.mockResolvedValueOnce({
      files: {
        "src/App.ts": "modified",
        "src/New.ts": "added",
      },
      repoStamps: { ".": "stamp-2" },
    });

    await vi.advanceTimersByTimeAsync(3_000);
    expect(harness.indexStamps).toHaveBeenCalledWith(cwd, ["."]);
    expect(harness.fileStatuses).toHaveBeenCalledTimes(2);
    expect(render(cwd).fileStatuses).toEqual({
      "src/App.ts": "modified",
      "src/New.ts": "added",
    });
  });

  it("publishes ReviewPane snapshots immediately and discards stale in-flight fetches", async () => {
    const cwd = "/path/to/workspace";
    let finish!: (res: WorkspaceGitFileStatuses) => void;
    harness.fileStatuses.mockImplementationOnce(
      () => new Promise<WorkspaceGitFileStatuses>((resolve) => { finish = resolve; }),
    );
    const { render } = await mount(cwd);
    await vi.advanceTimersByTimeAsync(0);

    const { publishGitFileStatusesFromSnapshot } = await import("./file-statuses");
    publishGitFileStatusesFromSnapshot(
      cwd,
      makeSnapshot([
        {
          relPath: "repo-a",
          indexStamp: "s-fresh",
          staged: [makeChange("repo-a/src/App.ts", "added", true)],
          unstaged: [],
        },
      ]),
    );

    // Resolve older slower request with stale data -> must be ignored.
    finish({
      files: { "repo-a/src/Old.ts": "modified" },
      repoStamps: { "repo-a": "s-stale" },
    });
    await Promise.resolve();

    const current = render(cwd);
    expect(current.fileStatuses).toEqual({ "repo-a/src/App.ts": "added" });
    expect(current.dirStatuses).toEqual({
      "repo-a/src": "added",
      "repo-a": "added",
    });
  });

  it("coalesces invalidations and manual refresh calls", async () => {
    const cwd = "/path/to/workspace";
    const { render } = await mount(cwd);
    await vi.advanceTimersByTimeAsync(0);
    harness.fileStatuses.mockClear();

    const { invalidateWorkspaceGitFileStatuses } = await import("./file-statuses");
    invalidateWorkspaceGitFileStatuses(cwd);
    invalidateWorkspaceGitFileStatuses(cwd);
    render(cwd).refresh();

    await vi.advanceTimersByTimeAsync(0);
    expect(harness.fileStatuses).toHaveBeenCalledTimes(1);
  });

  it("falls back to gitWorkspaceSnapshot when gitWorkspaceFileStatuses is undefined", async () => {
    delete harness.bridgeObj.gitWorkspaceFileStatuses;
    harness.snapshot.mockResolvedValueOnce(
      makeSnapshot([
        {
          relPath: ".",
          indexStamp: "s-1",
          staged: [],
          unstaged: [makeChange("src/fallback.ts", "untracked", false)],
        },
      ]),
    );
    const cwd = "/path/to/workspace";
    const { render } = await mount(cwd);
    await vi.advanceTimersByTimeAsync(0);

    expect(harness.snapshot).toHaveBeenCalledWith(cwd);
    expect(render(cwd).fileStatuses).toEqual({ "src/fallback.ts": "untracked" });
    expect(render(cwd).dirStatuses).toEqual({ src: "untracked" });
  });

  it("stops polling when inactive or unmounted and resumes on focus/visibility", async () => {
    const cwd = "/path/to/workspace";
    const { render } = await mount(cwd, { active: false });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.fileStatuses).not.toHaveBeenCalled();

    render(cwd, { active: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.fileStatuses).toHaveBeenCalledTimes(1);

    // Deactivate -> releases entry and stops timers + window listeners.
    render(cwd, { active: false });
    harness.fileStatuses.mockClear();
    harness.indexStamps.mockClear();
    win.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.fileStatuses).not.toHaveBeenCalled();
    expect(harness.indexStamps).not.toHaveBeenCalled();

    // Reactivate while hidden -> waits for visibilitychange.
    doc.hidden = true;
    render(cwd, { active: true });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(harness.fileStatuses).not.toHaveBeenCalled();

    doc.hidden = false;
    doc.dispatchEvent(new Event("visibilitychange"));
    win.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.fileStatuses).toHaveBeenCalledTimes(1);
  });

  it("returns empty immediately when switching workspaces", async () => {
    let finish!: (res: WorkspaceGitFileStatuses) => void;
    harness.fileStatuses.mockImplementationOnce(
      () => new Promise<WorkspaceGitFileStatuses>((resolve) => { finish = resolve; }),
    );
    const { render } = await mount("/path/to/first");
    await vi.advanceTimersByTimeAsync(0);

    const switched = render("/path/to/second");
    expect(switched.fileStatuses).toEqual({});
    expect(switched.dirStatuses).toEqual({});

    await vi.advanceTimersByTimeAsync(0);
    finish({ files: { "first.ts": "modified" }, repoStamps: { ".": "s1" } });
    await Promise.resolve();

    expect(render("/path/to/second").fileStatuses).toEqual({ "src/App.ts": "modified" });
  });
});
