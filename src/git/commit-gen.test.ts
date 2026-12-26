import { afterEach, describe, expect, it, vi } from "vitest";
import type { GitFileDiff } from "../bridge/types";
import {
  cancelCommitGeneration,
  cancelCommitGenerations,
  disposeCommitGen,
  resetCommitGenForTest,
  setCommitDraft,
  startCommitGeneration,
  useCommitGenStore,
  type CommitGenDeps,
  type CommitGenFile,
  type CommitGenRequest,
} from "./commit-gen";

const FILE = {
  path: "src/app.ts",
  oldPath: null,
  status: "modified",
  hasStaged: false,
  hasUnstaged: true,
  additions: 3,
  deletions: 1,
} as const satisfies CommitGenFile;

function request(overrides: Partial<CommitGenRequest> = {}): CommitGenRequest {
  return {
    tabId: "tab-1",
    cwd: "/ws",
    repo: { relPath: "app", name: "app", absPath: "/ws/app", branch: "main" },
    files: [{ ...FILE }],
    ...overrides,
  };
}

function makeDiff(rawSnippet: string, overrides: Partial<GitFileDiff> = {}): GitFileDiff {
  return {
    repoRelPath: "app",
    filePath: "src/app.ts",
    workspaceRelPath: "app/src/app.ts",
    staged: false,
    hunks: [],
    additions: 3,
    deletions: 1,
    firstChangedLine: 1,
    isBinary: false,
    isTruncated: false,
    rawSnippet,
    ...overrides,
  };
}

type GenerateCall = Parameters<CommitGenDeps["generate"]>[0] & {
  resolve: (text: string) => void;
  reject: (err: unknown) => void;
};

/**
 * Dependencies whose `generate` never settles on its own: each call is parked and the test
 * resolves, rejects or retries it. Like the real one, an abort signal rejects with an AbortError.
 */
function parkedDiffs(diffFor: (filePath: string, staged: boolean) => GitFileDiff = () => makeDiff("-old\n+new")) {
  const generateCalls: GenerateCall[] = [];
  const fetched: unknown[][] = [];
  const notify = vi.fn();
  const tabCwds = new Map<string, string | null>([["tab-1", "/ws"], ["tab-2", "/ws"]]);

  const deps: CommitGenDeps = {
    fetchContext: async () => ({ recentCommits: [], conventions: [] }),
    fetchFileDiff: vi.fn(async (...args: unknown[]) => {
      fetched.push(args);
      const [, , filePath, staged] = args as [string, string, string, boolean, boolean];
      return diffFor(filePath, staged);
    }),
    generate: (params) => {
      return new Promise<string>((resolve, reject) => {
        generateCalls.push({ ...params, resolve, reject });
        params.signal.addEventListener(
          "abort",
          () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          },
          { once: true },
        );
      });
    },
    tabCwd: (tabId) => tabCwds.get(tabId) ?? null,
    notify,
  };

  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  return { deps, generateCalls, fetched, notify, tabCwds, settle };
}

const taskOf = (tabId: string, repoRelPath: string) =>
  useCommitGenStore.getState().tasks[tabId]?.[repoRelPath];
const draftOf = (tabId: string, repoRelPath: string) =>
  useCommitGenStore.getState().drafts[tabId]?.[repoRelPath];

describe("commit generation task", () => {
  afterEach(() => {
    resetCommitGenForTest();
  });

  it("is running at once, then writes the message into the tab's draft and stops", async () => {
    const h = parkedDiffs();
    startCommitGeneration(request(), h.deps);

    expect(taskOf("tab-1", "app")).toMatchObject({ cwd: "/ws", phase: "collecting", retries: 0 });
    await h.settle();

    expect(taskOf("tab-1", "app")).toMatchObject({ phase: "generating" });
    expect(h.generateCalls[0].cwd).toBe("/ws/app");
    h.generateCalls[0].resolve("feat: add thing");
    await h.settle();

    expect(draftOf("tab-1", "app")).toBe("feat: add thing");
    expect(taskOf("tab-1", "app")).toBeUndefined();
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("builds the prompt from the selected files' diffs, read relative to the workspace", async () => {
    const h = parkedDiffs();
    const settings = {
      commitHarness: "antigravity" as const,
      commitModel: "agy-pro",
      commitEffort: "low",
      commitLanguage: "en" as const,
      commitCustomLanguage: "",
      commitInstructions: "Keep it concise.",
    };
    startCommitGeneration(request({ settings }), h.deps);
    await h.settle();

    expect(h.fetched).toEqual([["/ws", "app", "src/app.ts", false, false]]);
    expect(h.generateCalls[0].prompt).toContain("relative to the repository root, /ws/app.");
    expect(h.generateCalls[0].prompt).toContain("<branch>main</branch>");
    expect(h.generateCalls[0].prompt).toContain("M  src/app.ts (+3 -1)");
    expect(h.generateCalls[0].prompt).toContain("diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n-old\n+new");
    expect(h.generateCalls[0].settings).toEqual(settings);
    expect(h.generateCalls[0].tabId).toBe("tab-1");
  });

  it("reads staged and untracked files the way git needs", async () => {
    const h = parkedDiffs((filePath, staged) =>
      filePath === "notes.txt" ? makeDiff("+note", { filePath }) : makeDiff(staged ? "+staged" : "+unstaged", { staged }),
    );
    startCommitGeneration(
      request({
        files: [
          { ...FILE, hasStaged: true },
          { ...FILE, path: "notes.txt", status: "untracked", oldPath: null, additions: 2, deletions: 0 },
        ],
      }),
      h.deps,
    );
    await h.settle();

    // Files are read concurrently, so only the set of reads is defined, not their order.
    expect(h.fetched).toHaveLength(3);
    expect(h.fetched).toContainEqual(["/ws", "app", "src/app.ts", true, false]);
    expect(h.fetched).toContainEqual(["/ws", "app", "src/app.ts", false, false]);
    expect(h.fetched).toContainEqual(["/ws", "app", "notes.txt", false, true]);
    const prompt = h.generateCalls[0].prompt;
    expect(prompt).toContain("diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n[staged]\n+staged\n\n[unstaged]\n+unstaged");
    expect(prompt).toContain("U  notes.txt (+2)");
  });

  it("keeps a file as a summary line when its diff cannot be read", async () => {
    const h = parkedDiffs();
    (h.deps.fetchFileDiff as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("no such path"));
    startCommitGeneration(request(), h.deps);
    await h.settle();

    expect(h.generateCalls[0].prompt).toContain("M  src/app.ts (+3 -1)");
    expect(h.generateCalls[0].prompt).not.toContain("<diff>\n");
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("shows the CLI's retries while it waits", async () => {
    const h = parkedDiffs();
    startCommitGeneration(request(), h.deps);
    await h.settle();

    h.generateCalls[0].onRetry?.(1);
    expect(taskOf("tab-1", "app")).toMatchObject({ phase: "generating", retries: 1 });
    h.generateCalls[0].onRetry?.(3);
    expect(taskOf("tab-1", "app")).toMatchObject({ retries: 3 });
  });

  it("replaces a generation for the same repo and drops the replaced one's result", async () => {
    const h = parkedDiffs();
    startCommitGeneration(request(), h.deps);
    await h.settle();
    startCommitGeneration(request(), h.deps);
    await h.settle();

    expect(h.generateCalls).toHaveLength(2);
    expect(h.generateCalls[0].signal.aborted).toBe(true);
    h.generateCalls[1].resolve("feat: second");
    await h.settle();

    expect(draftOf("tab-1", "app")).toBe("feat: second");
    expect(taskOf("tab-1", "app")).toBeUndefined();
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("cancels quietly: the CLI process is aborted, nothing is written and nobody is told", async () => {
    const h = parkedDiffs();
    setCommitDraft("tab-1", "app", "wip");
    startCommitGeneration(request(), h.deps);
    await h.settle();

    expect(cancelCommitGeneration("tab-1", "app")).toBe(true);
    await h.settle();

    expect(h.generateCalls[0].signal.aborted).toBe(true);
    expect(taskOf("tab-1", "app")).toBeUndefined();
    // A draft the user typed before generating is theirs, not the generation's.
    expect(draftOf("tab-1", "app")).toBe("wip");
    expect(h.notify).not.toHaveBeenCalled();
    expect(cancelCommitGeneration("tab-1", "app")).toBe(false);
  });

  it("cancels generation silently when the user edits the draft while collecting", async () => {
    const h = parkedDiffs();
    let releaseDiff!: (diff: GitFileDiff) => void;
    (h.deps.fetchFileDiff as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () => new Promise<GitFileDiff>((resolve) => { releaseDiff = resolve; }),
    );
    startCommitGeneration(request(), h.deps);

    expect(taskOf("tab-1", "app")).toMatchObject({ phase: "collecting" });
    setCommitDraft("tab-1", "app", "feat: manual during collect");
    releaseDiff(makeDiff("-a\n+b"));
    await h.settle();

    expect(h.generateCalls).toHaveLength(0);
    expect(taskOf("tab-1", "app")).toBeUndefined();
    expect(draftOf("tab-1", "app")).toBe("feat: manual during collect");
    expect(useCommitGenStore.getState().focusRequests["tab-1"]).toBeUndefined();
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("cancels generation silently when the user edits the draft while generating", async () => {
    const h = parkedDiffs();
    startCommitGeneration(request(), h.deps);
    await h.settle();

    expect(taskOf("tab-1", "app")).toMatchObject({ phase: "generating" });
    setCommitDraft("tab-1", "app", "fix: typed by user");
    await h.settle();

    expect(h.generateCalls[0].signal.aborted).toBe(true);
    expect(taskOf("tab-1", "app")).toBeUndefined();
    expect(draftOf("tab-1", "app")).toBe("fix: typed by user");
    expect(useCommitGenStore.getState().focusRequests["tab-1"]).toBeUndefined();
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("never overwrites manual text or steals focus if a generation resolves or fails late", async () => {
    const lateCalls: Array<{ resolve: (text: string) => void; reject: (err: unknown) => void }> = [];
    const h = parkedDiffs();
    h.deps.generate = () => new Promise<string>((resolve, reject) => {
      // Intentionally ignore AbortSignal to simulate a resolution racing with cancellation.
      lateCalls.push({ resolve, reject });
    });

    startCommitGeneration(request(), h.deps);
    await h.settle();
    setCommitDraft("tab-1", "app", "chore: keep my draft");
    lateCalls[0].resolve("feat: stale generated message");
    await h.settle();

    expect(draftOf("tab-1", "app")).toBe("chore: keep my draft");
    expect(useCommitGenStore.getState().focusRequests["tab-1"]).toBeUndefined();
    expect(h.notify).not.toHaveBeenCalled();

    startCommitGeneration(request(), h.deps);
    await h.settle();
    setCommitDraft("tab-1", "app", "chore: edited before failure");
    lateCalls[1].reject(new Error("late failure"));
    await h.settle();

    expect(draftOf("tab-1", "app")).toBe("chore: edited before failure");
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("keeps another repo's in-flight generation running when editing a sibling repo draft", async () => {
    const h = parkedDiffs();
    startCommitGeneration(
      request({ repo: { relPath: "services/a", name: "a", absPath: "/ws/services/a", branch: "main" } }),
      h.deps,
    );
    startCommitGeneration(
      request({ repo: { relPath: "services/b", name: "b", absPath: "/ws/services/b", branch: "main" } }),
      h.deps,
    );
    await h.settle();

    setCommitDraft("tab-1", "services/a", "feat(a): manual");
    await h.settle();

    expect(h.generateCalls[0].signal.aborted).toBe(true);
    expect(h.generateCalls[1].signal.aborted).toBe(false);
    expect(taskOf("tab-1", "services/a")).toBeUndefined();
    expect(taskOf("tab-1", "services/b")).toMatchObject({ phase: "generating" });

    h.generateCalls[1].resolve("feat(b): generated");
    await h.settle();

    expect(draftOf("tab-1", "services/a")).toBe("feat(a): manual");
    expect(draftOf("tab-1", "services/b")).toBe("feat(b): generated");
    expect(useCommitGenStore.getState().focusRequests["tab-1"]).toEqual({
      repoRelPath: "services/b",
      seq: 1,
    });
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("drops a result that arrives after the tab moved to another workspace", async () => {
    const h = parkedDiffs();
    startCommitGeneration(request(), h.deps);
    await h.settle();

    h.tabCwds.set("tab-1", "/other-ws");
    h.generateCalls[0].resolve("feat: too late");
    await h.settle();

    expect(draftOf("tab-1", "app")).toBeUndefined();
    expect(taskOf("tab-1", "app")).toBeUndefined();
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("reports a failure, unless the tab is already gone", async () => {
    const h = parkedDiffs();
    startCommitGeneration(request(), h.deps);
    await h.settle();
    h.generateCalls[0].reject(new Error("生成提交信息超时，请重试"));
    await h.settle();

    expect(h.notify).toHaveBeenCalledWith("生成提交信息失败：生成提交信息超时，请重试", "error");
    expect(taskOf("tab-1", "app")).toBeUndefined();

    const gone = parkedDiffs();
    startCommitGeneration(request(), gone.deps);
    await gone.settle();
    gone.tabCwds.set("tab-1", null);
    gone.generateCalls[0].reject(new Error("临时生成会话异常退出（退出码 143）"));
    await gone.settle();

    expect(gone.notify).not.toHaveBeenCalled();
    expect(taskOf("tab-1", "app")).toBeUndefined();
  });

  it("cancels only the generations of the given tab", async () => {
    const h = parkedDiffs();
    startCommitGeneration(request(), h.deps);
    startCommitGeneration(request({ tabId: "tab-2" }), h.deps);
    await h.settle();

    cancelCommitGenerations("tab-2");
    await h.settle();

    expect(h.generateCalls[0].signal.aborted).toBe(false);
    expect(h.generateCalls[1].signal.aborted).toBe(true);
    expect(taskOf("tab-1", "app")).toBeDefined();
    expect(taskOf("tab-2", "app")).toBeUndefined();
  });

  it("forgets a closed tab: its generations stop and its drafts go with it", async () => {
    const h = parkedDiffs();
    startCommitGeneration(request(), h.deps);
    await h.settle();
    setCommitDraft("tab-1", "app", "wip");

    disposeCommitGen("tab-1");
    await h.settle();

    expect(h.generateCalls[0].signal.aborted).toBe(true);
    expect(useCommitGenStore.getState()).toEqual({
      drafts: {},
      generatedBaselines: {},
      tasks: {},
      focusRequests: {},
    });
  });

  it("ignores a request with no files or no workspace", () => {
    const h = parkedDiffs();
    startCommitGeneration(request({ files: [] }), h.deps);
    startCommitGeneration(request({ cwd: "" }), h.deps);
    expect(useCommitGenStore.getState()).toEqual({
      drafts: {},
      generatedBaselines: {},
      tasks: {},
      focusRequests: {},
    });
  });

  it("records per-repo generated baselines and clears them on manual edit, commit clear, or dispose", async () => {
    const h = parkedDiffs();
    startCommitGeneration(
      request({
        repo: { relPath: "services/a", name: "a", absPath: "/ws/services/a", branch: "main" },
        files: [{ ...FILE, worktreeHash: "hash-a1" }],
      }),
      h.deps,
    );
    startCommitGeneration(
      request({
        repo: { relPath: "services/b", name: "b", absPath: "/ws/services/b", branch: "main" },
        files: [{ ...FILE, path: "src/b.ts", worktreeHash: "hash-b1" }],
      }),
      h.deps,
    );
    await h.settle();

    h.generateCalls[0].resolve("feat(a): update app");
    h.generateCalls[1].resolve("feat(b): update b");
    await h.settle();

    expect(useCommitGenStore.getState().generatedBaselines["tab-1"]?.["services/a"]).toEqual({
      cwd: "/ws",
      repoRelPath: "services/a",
      branch: "main",
      detached: false,
      files: [{ ...FILE, worktreeHash: "hash-a1" }],
    });
    expect(useCommitGenStore.getState().generatedBaselines["tab-1"]?.["services/b"]?.files[0].worktreeHash).toBe("hash-b1");

    // Editing repo A clears only repo A's baseline; repo B stays intact.
    setCommitDraft("tab-1", "services/a", "feat(a): manual edit");
    expect(useCommitGenStore.getState().generatedBaselines["tab-1"]?.["services/a"]).toBeUndefined();
    expect(useCommitGenStore.getState().generatedBaselines["tab-1"]?.["services/b"]).toBeDefined();

    // Clearing repo B's draft (as commit success does) clears repo B's baseline.
    setCommitDraft("tab-1", "services/b", "");
    expect(useCommitGenStore.getState().generatedBaselines["tab-1"]).toBeUndefined();
  });

  it("does not start a generation while diff collection is cancelled", async () => {
    const h = parkedDiffs();
    (h.deps.fetchFileDiff as ReturnType<typeof vi.fn>).mockImplementationOnce(() => new Promise<GitFileDiff>(() => {}));
    startCommitGeneration(request(), h.deps);

    cancelCommitGeneration("tab-1", "app");
    await h.settle();

    expect(h.generateCalls).toHaveLength(0);
    expect(taskOf("tab-1", "app")).toBeUndefined();
  });

  it("keeps drafts per tab and per repo, and drops an emptied draft", () => {
    setCommitDraft("tab-1", "app", "one");
    setCommitDraft("tab-1", "lib", "two");
    setCommitDraft("tab-2", "app", "other tab");

    expect(useCommitGenStore.getState().drafts).toEqual({
      "tab-1": { app: "one", lib: "two" },
      "tab-2": { app: "other tab" },
    });

    setCommitDraft("tab-1", "app", "");
    expect(useCommitGenStore.getState().drafts).toEqual({
      "tab-1": { lib: "two" },
      "tab-2": { app: "other tab" },
    });
  });
});
