import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AcpGenerateCommitMessageParams,
  Bridge,
  GitFileDiff,
  GuardStatus,
  PermissionDecision,
  SessionEventPayload,
  StartSessionArgs,
} from "../bridge/types";
import { createMockBridge } from "../bridge/mock";
import { DEFAULT_SETTINGS } from "../settings";
import {
  allocateDiffBudget,
  buildCommitMessagePrompt,
  classifyCommitFile,
  cutPatch,
  formatGitFileDiffSnippet,
  globToRegExp,
  normalizeGeneratedCommitMessage,
  renderChangeSummary,
  resolveCommitGenModel,
  suggestScopes,
  type AllocatedCommitFile,
  type CommitFileContext,
} from "./commit-message";

let activeBridge: Bridge = createMockBridge("default");

vi.mock("../bridge", () => ({
  bridge: new Proxy({} as Bridge, {
    get(_target, prop) {
      return activeBridge[prop as keyof Bridge];
    },
  }),
}));

import { isAbortError, useApp, type TabState } from "../app-store";
import { createChatState } from "../chat/reducer";

function makeTestTab(
  overrides: Partial<TabState> & Pick<TabState, "id" | "cwd" | "harness">,
): TabState {
  const base = useApp.getState().welcomeTab;
  return {
    ...base,
    ...overrides,
    chat: overrides.chat ?? createChatState({ cwd: overrides.cwd, harness: overrides.harness }),
  };
}

function makeDiff(overrides: Partial<GitFileDiff> = {}): GitFileDiff {
  return {
    repoRelPath: ".",
    filePath: "src/app.ts",
    workspaceRelPath: "src/app.ts",
    staged: false,
    hunks: [],
    additions: 1,
    deletions: 0,
    firstChangedLine: 1,
    isBinary: false,
    isTruncated: false,
    rawSnippet: "",
    ...overrides,
  };
}

function makeFile(overrides: Partial<CommitFileContext> = {}): CommitFileContext {
  return {
    path: "src/app.ts",
    status: "modified",
    hasStaged: false,
    hasUnstaged: true,
    additions: 3,
    deletions: 1,
    ...overrides,
  };
}

describe("formatGitFileDiffSnippet", () => {
  it("prefers trimmed rawSnippet when available", () => {
    const diff = makeDiff({
      rawSnippet: "  @@ -1,2 +1,3 @@\r\n+const ok = true;\r\n  ",
    });
    expect(formatGitFileDiffSnippet(diff)).toBe("@@ -1,2 +1,3 @@\n+const ok = true;");
  });

  it("reconstructs unified lines from hunks when rawSnippet is empty", () => {
    const diff = makeDiff({
      rawSnippet: "",
      hunks: [
        {
          header: "@@ -10,3 +10,3 @@",
          sectionHeading: "",
          oldStart: 10,
          oldCount: 3,
          newStart: 10,
          newCount: 3,
          lines: [
            { type: "context", oldLine: 10, newLine: 10, text: "const x = 1;" },
            { type: "del", oldLine: 11, newLine: null, text: "return x;" },
            { type: "add", oldLine: null, newLine: 11, text: "return x + 1;" },
          ],
        },
      ],
    });
    expect(formatGitFileDiffSnippet(diff)).toBe(
      "@@ -10,3 +10,3 @@\n const x = 1;\n-return x;\n+return x + 1;",
    );
  });

  it("returns empty string for binary diffs", () => {
    const diff = makeDiff({ isBinary: true, rawSnippet: "Binary files differ" });
    expect(formatGitFileDiffSnippet(diff)).toBe("");
  });
});

describe("globToRegExp & classifyCommitFile", () => {
  it("matches CommitQuill glob patterns at root and nested paths", () => {
    expect(globToRegExp("**/pnpm-lock.yaml").test("pnpm-lock.yaml")).toBe(true);
    expect(globToRegExp("**/pnpm-lock.yaml").test("apps/web/pnpm-lock.yaml")).toBe(true);
    expect(globToRegExp("**/*.min.js").test("assets/bundle.min.js")).toBe(true);
    expect(globToRegExp("**/dist/**").test("packages/ui/dist/index.js")).toBe(true);
    expect(globToRegExp("src/?.ts").test("src/a.ts")).toBe(true);
    expect(globToRegExp("src/?.ts").test("src/ab.ts")).toBe(false);
  });

  it("classifies binary, deleted, excluded, and long-line generated files in precedence order", () => {
    expect(classifyCommitFile(makeFile({ isBinary: true, status: "deleted" }))).toBe("binary");
    expect(classifyCommitFile(makeFile({ status: "deleted", path: "pnpm-lock.yaml" }))).toBe("deleted");
    expect(classifyCommitFile(makeFile({ path: "packages/app/pnpm-lock.yaml" }))).toBe("excluded");
    expect(
      classifyCommitFile(makeFile({ path: "src/bundle.js", diffSnippet: `@@ -1 +1 @@\n+${"a".repeat(1001)}` })),
    ).toBe("minified or generated");
    expect(
      classifyCommitFile(makeFile({ path: "src/ok.ts", diffSnippet: `@@ -1 +1 @@\n ${"a".repeat(1200)}\n+ok` })),
    ).toBeNull();
  });
});

describe("cutPatch & allocateDiffBudget", () => {
  it("cuts patches on line boundaries while keeping the file and hunk header", () => {
    const patch = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,5 +1,6 @@",
      "+alpha line 00001",
      "+bravo line 00002",
      "+charlie line 003",
      "-delta line 00004",
      "+echo line 000005",
    ].join("\n");

    const cut = cutPatch(patch, 130);
    expect(cut).not.toBeNull();
    expect(cut).toContain("@@ -1,5 +1,6 @@");
    expect(cut).toContain("+alpha line 00001");
    expect(cut).toMatch(/\[\.\.\. \d+ more changed lines omitted\]$/);
    expect(cutPatch(patch, 20)).toBeNull();
  });

  it("water-fills shortest patches first and prioritizes non-test/non-doc files when over budget", () => {
    const makeEntry = (path: string, bodyLen: number, lines: number): AllocatedCommitFile => ({
      file: makeFile({ path, additions: lines, deletions: 0 }),
      patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n+${"x".repeat(bodyLen)}`,
      omitReason: null,
    });

    const entries = [
      makeEntry("docs/guide.md", 500, 100),
      makeEntry("src/core.ts", 200, 50),
      makeEntry("src/auth.ts", 900, 80),
      makeEntry("src/core.test.ts", 400, 90),
    ];

    // Budget 1200 with minShare 600 -> keeps top 2 non-test/non-doc files (`src/auth.ts`, `src/core.ts`).
    // Water-filling gives `src/core.ts` its full short patch (~290 chars) and the rest (~910 chars) to `src/auth.ts`.
    const allocated = allocateDiffBudget(entries, 1200, 600);
    expect(allocated[0].omitReason).toBe("over budget");
    expect(allocated[0].patch).toBeNull();
    expect(allocated[3].omitReason).toBe("over budget");
    expect(allocated[3].patch).toBeNull();
    expect(allocated[1].omitReason).toBeNull();
    expect(allocated[1].patch).toContain("src/core.ts");
    expect(allocated[2].omitReason).toBeNull();
    expect(allocated[2].patch).toContain("src/auth.ts");
  });

  it("caps rendered change summary at 300 lines with an overflow count", () => {
    const entries: AllocatedCommitFile[] = Array.from({ length: 305 }, (_, i) => ({
      file: makeFile({ path: `src/f${i}.ts` }),
      patch: null,
      omitReason: null,
    }));
    const summary = renderChangeSummary(entries);
    expect(summary.split("\n")).toHaveLength(301);
    expect(summary.endsWith("... and 5 more files")).toBe(true);
  });
});

describe("suggestScopes", () => {
  it("prefers history overlap, then >=30% path coverage, then up to 2 extra history scopes", () => {
    const scopes = suggestScopes(
      [
        "packages/auth/login.ts",
        "packages/auth/token.ts",
        "packages/billing/invoice.ts",
        "src/main/kotlin/com/example/orders/OrderService.kt",
      ],
      ["fix(billing): handle retry", "feat(ui): add button", "chore(ci): cache", "docs(readme): update"],
    );
    expect(scopes[0]).toBe("billing");
    expect(scopes).toContain("auth");
    expect(scopes).not.toContain("packages");
    expect(scopes).not.toContain("src");
    expect(scopes.length).toBeLessThanOrEqual(6);
  });
});

describe("buildCommitMessagePrompt", () => {
  it("uses repository language, conventions, and XML sections with explicit language taking precedence", () => {
    const input = {
      repoName: "orders",
      repoPath: "/path/to/orders",
      branch: "main",
      files: [makeFile({ path: "src/api/refund.ts", diffSnippet: "@@ -1 +1 @@\n+export const ok = true;" })],
      uiLanguage: "zh-CN",
      instructions: "Mention visible changes.",
      context: {
        recentCommits: ["fix(api): 修复校验", "feat(api): 添加退款"],
        conventions: [[".gitmessage", "Use ticket numbers."] as [string, string]],
      },
    };
    const prompt = buildCommitMessagePrompt(input);
    expect(prompt).toContain("Write the subject and the body in Simplified Chinese.");
    expect(prompt).toContain("relative to the repository root, /path/to/orders.");
    expect(prompt).toContain("<additional_instructions>\nMention visible changes.\n</additional_instructions>");
    expect(prompt).toContain('<source name=".gitmessage">\nUse ticket numbers.\n</source>');
    expect(prompt).toContain("<scope_candidates>api</scope_candidates>");
    expect(prompt).toContain("<branch>main</branch>");
    expect(prompt).toContain("<commit_message>");
    expect(prompt).toContain("STRICT CONSTRAINT — DO NOT MODIFY ANYTHING");

    expect(buildCommitMessagePrompt({ ...input, language: "en" })).toContain("body in English.");
    expect(buildCommitMessagePrompt({ ...input, language: "custom", customLanguage: "Français" })).toContain(
      "body in Français.",
    );
    expect(buildCommitMessagePrompt({ ...input, context: undefined })).toContain("body in Simplified Chinese.");
    expect(buildCommitMessagePrompt({ ...input, context: undefined, uiLanguage: "ja-JP" })).toContain(
      "body in Japanese.",
    );
    expect(buildCommitMessagePrompt({ ...input, context: undefined, uiLanguage: "en-US" })).toContain(
      "body in English.",
    );
    expect(
      buildCommitMessagePrompt({ ...input, context: { recentCommits: ["fix: validate input"], conventions: [] } }),
    ).toContain("body in English.");
  });

  it("keeps generated, lock, minified, binary, and deleted files in the summary only", () => {
    const files: CommitFileContext[] = [
      makeFile({ path: "pnpm-lock.yaml", diffSnippet: "+lock-secret" }),
      makeFile({ path: "generated/api.ts", diffSnippet: "+gen-secret" }),
      makeFile({ path: "removed.ts", status: "deleted", diffSnippet: "-deleted-secret" }),
      makeFile({ path: "logo.png", status: "added", isBinary: true, additions: null, deletions: null }),
      makeFile({ path: "src/min.js", diffSnippet: `@@ -1 +1 @@\n+${"z".repeat(1200)}` }),
    ];
    const prompt = buildCommitMessagePrompt({ repoName: "a", branch: "main", files });
    expect(prompt).not.toContain("lock-secret");
    expect(prompt).not.toContain("gen-secret");
    expect(prompt).not.toContain("deleted-secret");
    expect(prompt).toContain("M  pnpm-lock.yaml (+3 -1) [diff omitted: excluded]");
    expect(prompt).toContain("M  generated/api.ts (+3 -1) [diff omitted: excluded]");
    expect(prompt).toContain("D  removed.ts [diff omitted: deleted]");
    expect(prompt).toContain("A  logo.png [diff omitted: binary]");
    expect(prompt).toContain("M  src/min.js (+3 -1) [diff omitted: minified or generated]");
    expect(prompt).not.toContain("<diff>\n");
  });

  it("includes full CommitQuill summary and unified diffs, and marks over-budget files", () => {
    const files: CommitFileContext[] = Array.from({ length: 5 }, (_, idx) => ({
      path: `src/file-${idx + 1}.ts`,
      status: "modified",
      hasStaged: false,
      hasUnstaged: true,
      additions: 20 - idx,
      deletions: 5,
      diffSnippet: `@@ -1,3 +1,3 @@\n+${"x".repeat(400)}\n+${"y".repeat(400)}`,
    }));

    const prompt = buildCommitMessagePrompt({
      repoName: "demo",
      branch: "feat/order-validation",
      files,
      maxTotalDiffChars: 1200,
      minFileDiffShare: 600,
    });

    for (let i = 1; i <= 5; i += 1) {
      expect(prompt).toContain(`M  src/file-${i}.ts`);
    }
    expect(prompt).toContain("<diff>");
    expect(prompt).toContain("[diff omitted: over budget]");
    expect(prompt).toContain("more changed lines omitted]");
  });
});

describe("resolveCommitGenModel", () => {
  const sonnet = { value: "sonnet", displayName: "Sonnet", supportedEffortLevels: ["low", "medium", "high"] };
  const opus = { value: "opus", displayName: "Opus", supportedEffortLevels: ["low", "high", "max"] };

  it("prefers the small tier at low effort when no model or effort is pinned", () => {
    expect(resolveCommitGenModel([sonnet, opus], "opus")).toEqual({ model: "sonnet", effort: "low" });
    expect(resolveCommitGenModel([sonnet, opus], null)).toEqual({ model: "sonnet", effort: "low" });
  });

  it("honors explicit model and effort selections from settings", () => {
    expect(resolveCommitGenModel([sonnet, opus], null, "opus", "high")).toEqual({ model: "opus", effort: "high" });
    expect(resolveCommitGenModel([sonnet, opus], null, "opus", "")).toEqual({ model: "opus", effort: "low" });
    expect(resolveCommitGenModel([sonnet, opus], null, "", "medium")).toEqual({ model: "sonnet", effort: "medium" });
    expect(resolveCommitGenModel([sonnet, opus], null, "sonnet", "max")).toEqual({ model: "sonnet", effort: null });
  });

  it("falls back to the asked-for model or catalog default cleanly", () => {
    const haiku = { value: "haiku", displayName: "Haiku", supportedEffortLevels: [] };
    expect(resolveCommitGenModel([haiku], "haiku")).toEqual({ model: "haiku", effort: null });
    const fallback = { value: "default", displayName: "Default", supportedEffortLevels: ["low"] };
    expect(resolveCommitGenModel([fallback])).toEqual({ model: null, effort: "low" });
    expect(resolveCommitGenModel([])).toEqual({ model: null, effort: null });
  });
});

describe("normalizeGeneratedCommitMessage", () => {
  it("extracts the final <commit_message> block and strips <think> blocks and narration", () => {
    const raw = [
      "<think>Let me check git log first.</think>",
      "I inspected the history and callers.",
      "<commit_message>",
      "feat(review): draft earlier",
      "</commit_message>",
      "Wait, refining the scope:",
      "<commit_message>",
      "feat(git): port CommitQuill prompt and budget allocator",
      "",
      "- add water-filling diff allocation",
      "</commit_message>",
      "Done!",
    ].join("\n");

    expect(normalizeGeneratedCommitMessage(raw)).toBe(
      "feat(git): port CommitQuill prompt and budget allocator\n\n- add water-filling diff allocation",
    );

    expect(normalizeGeneratedCommitMessage("   <think>still thinking without close")).toBe("");
  });

  it("keeps clean single-line and multi-line conventional commits intact", () => {
    expect(
      normalizeGeneratedCommitMessage("  feat(review): add AI commit message button  "),
    ).toBe("feat(review): add AI commit message button");

    const multi = [
      "feat(order): add request validation",
      "",
      "- add OrderValidator for amount and currency",
      "- wire validation into OrderPlacementService",
    ].join("\n");
    expect(normalizeGeneratedCommitMessage(`\n${multi}\n`)).toBe(multi);
  });

  it("unwraps markdown code fences, prefaces, and outer quotes", () => {
    expect(
      normalizeGeneratedCommitMessage("```text\nfix(git): handle untracked files\n```"),
    ).toBe("fix(git): handle untracked files");

    expect(
      normalizeGeneratedCommitMessage(
        "Here is a suggested commit message:\n\n```gitcommit\nfeat(ui): add hover table copy menu\n```",
      ),
    ).toBe("feat(ui): add hover table copy menu");

    expect(
      normalizeGeneratedCommitMessage("Summary of your changes:\n\nfix(auth): refresh token before expiry"),
    ).toBe("fix(auth): refresh token before expiry");

    expect(
      normalizeGeneratedCommitMessage("建议提交信息：refactor(review): simplify diff batching"),
    ).toBe("refactor(review): simplify diff batching");

    expect(
      normalizeGeneratedCommitMessage('"fix(parser): handle `null` values cleanly"'),
    ).toBe("fix(parser): handle `null` values cleanly");

    expect(
      normalizeGeneratedCommitMessage("`foo` and `bar` updated"),
    ).toBe("`foo` and `bar` updated");

    expect(normalizeGeneratedCommitMessage("   \n\t  ")).toBe("");
  });
});

const OPEN_GUARD: GuardStatus = {
  reachable: true,
  gateOpen: true,
  gateCode: "open",
  reason: null,
  paused: false,
  exitCountry: "US",
  timezone: "America/Chicago",
  leaseRemainingSec: 120,
  leaseDurationSec: 120,
  guardVersion: "2.1.0",
  claudeBin: "/usr/local/bin/claude",
  canLaunch: true,
};

function makeSpyBridge(
  onSend: (
    tabId: string,
    text: string,
    emit: (payload: SessionEventPayload) => void,
  ) => void | Promise<void>,
) {
  const handlers = new Set<(payload: SessionEventPayload) => void>();
  const startedArgs: StartSessionArgs[] = [];
  const stoppedTabIds: string[] = [];
  const deletedSessionIds: string[] = [];
  const permissionReplies: {
    tabId: string;
    requestId: string;
    decision: PermissionDecision;
  }[] = [];

  const emit = (payload: SessionEventPayload) => {
    for (const h of handlers) h(payload);
  };

  const base = createMockBridge("default");
  const spyBridge: Bridge = {
    ...base,
    onSessionEvent: async (handler) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    startSession: async (args) => {
      startedArgs.push(args);
      emit({
        tabId: args.tabId,
        event: { kind: "init", response: { current_permission_mode: args.mode } },
      });
    },
    sendUserMessage: async (tabId, text) => {
      void onSend(tabId, text, emit);
    },
    respondPermission: async (tabId, requestId, decision) => {
      permissionReplies.push({ tabId, requestId, decision });
    },
    stopSession: async (tabId) => {
      stoppedTabIds.push(tabId);
      emit({ tabId, event: { kind: "exit", code: 0 } });
    },
    deleteSession: async (sessionId) => {
      deletedSessionIds.push(sessionId);
      return true;
    },
  };

  return { spyBridge, startedArgs, stoppedTabIds, deletedSessionIds, permissionReplies, handlers };
}

describe("generateCommitMessage ephemeral sessions & decoupled runtimes", () => {
  afterEach(() => {
    activeBridge = createMockBridge("default");
    useApp.setState({
      settings: { ...DEFAULT_SETTINGS },
      guard: null,
      guardEnabled: null,
      localClaudeBin: undefined,
      tabs: {},
      sideChats: {},
      rightPanels: {},
      sessions: [],
      activeTabId: null,
      lastInit: null,
      harnessStatuses: {},
    });
  });

  it("refuses cleanly when Guard cannot launch", async () => {
    vi.stubGlobal("navigator", { language: "zh-CN" });
    const spy = makeSpyBridge(() => undefined);
    activeBridge = spy.spyBridge;
    useApp.setState({ guard: { ...OPEN_GUARD, gateOpen: false, canLaunch: false, reason: "gate closed" } });

    try {
      await expect(
        useApp.getState().generateCommitMessage({
          cwd: "/repo",
          prompt: "diff",
        }),
      ).rejects.toThrow(/Guard 闸门未开放/);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(spy.startedArgs).toHaveLength(0);
  });

  it.each([true, false])(
    "runs Claude with tools enabled, allows inspection, denies edits, and cleans up with Guard enabled=%s",
    async (guardEnabled) => {
      const spy = makeSpyBridge((tabId, _text, emit) => {
        queueMicrotask(() => {
          emit({
            tabId,
            event: {
              kind: "cli",
              value: { type: "system", subtype: "init", session_id: "ephemeral-sid-1" },
            },
          });
          emit({
            tabId,
            event: {
              kind: "permission_request",
              requestId: "req-bash",
              toolName: "Bash",
              input: { command: "git log -n 5" },
              toolUseId: "toolu_1",
            },
          });
          emit({
            tabId,
            event: {
              kind: "permission_request",
              requestId: "req-edit",
              toolName: "Edit",
              input: { file_path: "src/app.ts" },
              toolUseId: "toolu_2",
            },
          });
          emit({
            tabId,
            event: {
              kind: "cli",
              value: {
                type: "assistant",
                message: {
                  id: "msg-1",
                  role: "assistant",
                  content: [
                    {
                      type: "text",
                      text: "Checked git log.\n<commit_message>\nfeat(review): add hidden commit generator\n</commit_message>",
                    },
                  ],
                },
              },
            },
          });
          emit({
            tabId,
            event: {
              kind: "cli",
              value: {
                type: "result",
                subtype: "success",
                is_error: false,
                session_id: "ephemeral-sid-1",
                duration_ms: 120,
                total_cost_usd: 0,
                usage: { input_tokens: 10, output_tokens: 8 },
                result: "",
              },
            },
          });
        });
      });
      activeBridge = spy.spyBridge;
      useApp.setState({
        guardEnabled,
        guard: guardEnabled ? OPEN_GUARD : null,
        localClaudeBin: guardEnabled ? undefined : "/opt/example/bin/claude",
        tabs: {},
        sideChats: {},
        rightPanels: {},
        sessions: [],
      });

      const msg = await useApp.getState().generateCommitMessage({
        cwd: "/repo",
        prompt: "Generate commit message",
        model: "sonnet",
      });

      expect(msg).toBe("feat(review): add hidden commit generator");
      expect(spy.startedArgs).toHaveLength(1);
      const [args] = spy.startedArgs;
      expect(args.tabId.startsWith("btw:commit-gen:")).toBe(true);
      expect(args.mode).toBe("default");
      expect(args.noSessionPersistence).toBe(true);
      expect(args.disableTools).toBe(false);
      expect(args.disableSlashCommands).toBe(true);
      expect(args.strictMcpConfig).toBe(true);
      expect(args.resumeSessionId).toBeNull();
      expect(args.model).toBe("sonnet");
      expect(args.effort).toBe("low");
      expect(args.pinEffort).toBe(true);

      // Inspection tools are approved without persistence; mutating tools are denied.
      expect(spy.permissionReplies).toEqual([
        { tabId: args.tabId, requestId: "req-bash", decision: { behavior: "allow" } },
        {
          tabId: args.tabId,
          requestId: "req-edit",
          decision: {
            behavior: "deny",
            message: "Only inspect the selected changes. Do not modify files or Git state.",
          },
        },
      ]);

      expect(spy.stoppedTabIds).toEqual([args.tabId]);
      expect(spy.deletedSessionIds).toEqual(["ephemeral-sid-1"]);
      expect(spy.handlers.size).toBe(0);

      const after = useApp.getState();
      expect(after.tabs).toEqual({});
      expect(after.sideChats).toEqual({});
      expect(after.rightPanels).toEqual({});
      expect(after.sessions).toEqual([]);
    },
  );

  it("honors pinned Claude model and effort settings and rejects unavailable pinned models", async () => {
    const spy = makeSpyBridge((tabId, _text, emit) => {
      queueMicrotask(() => {
        emit({
          tabId,
          event: {
            kind: "cli",
            value: {
              type: "result",
              subtype: "success",
              is_error: false,
              result: "<commit_message>feat: use pinned model</commit_message>",
            },
          },
        });
      });
    });
    activeBridge = spy.spyBridge;
    useApp.setState({
      guard: OPEN_GUARD,
      lastInit: {
        models: [
          { value: "sonnet", displayName: "Sonnet", supportedEffortLevels: ["low", "medium"] },
          { value: "opus", displayName: "Opus", supportedEffortLevels: ["low", "high"] },
        ],
      },
    });

    const msg = await useApp.getState().generateCommitMessage({
      cwd: "/repo",
      prompt: "diff",
      settings: { commitHarness: "claude", commitModel: "opus", commitEffort: "high" },
    });
    expect(msg).toBe("feat: use pinned model");
    expect(spy.startedArgs[0].model).toBe("opus");
    expect(spy.startedArgs[0].effort).toBe("high");
    expect(spy.startedArgs[0].pinEffort).toBe(true);

    await expect(
      useApp.getState().generateCommitMessage({
        cwd: "/repo",
        prompt: "diff",
        settings: { commitHarness: "claude", commitModel: "missing-model", commitEffort: "" },
      }),
    ).rejects.toThrow("提交信息模型不可用，请在实验性功能中重新选择");
  });

  it("reports the CLI's automatic retries and aborts/cleans up cleanly on cancel", async () => {
    const retrySpy = makeSpyBridge((tabId, _text, emit) => {
      queueMicrotask(() => {
        for (const attempt of [1, 2]) {
          emit({
            tabId,
            event: {
              kind: "cli",
              value: { type: "system", subtype: "api_retry", attempt, error: "unknown" },
            },
          });
        }
        emit({
          tabId,
          event: {
            kind: "cli",
            value: { type: "result", subtype: "success", is_error: false, result: "fix: retry" },
          },
        });
      });
    });
    activeBridge = retrySpy.spyBridge;
    useApp.setState({ guard: OPEN_GUARD });
    const onRetry = vi.fn();

    expect(await useApp.getState().generateCommitMessage({ cwd: "/repo", prompt: "diff", onRetry })).toBe("fix: retry");
    expect(onRetry.mock.calls).toEqual([[1], [2]]);

    const controller = new AbortController();
    const cancelSpy = makeSpyBridge((tabId, _text, emit) => {
      emit({
        tabId,
        event: {
          kind: "cli",
          value: { type: "system", subtype: "init", session_id: "ephemeral-abort-sid" },
        },
      });
      setTimeout(() => controller.abort(), 10);
    });
    activeBridge = cancelSpy.spyBridge;

    let caught: unknown = null;
    try {
      await useApp.getState().generateCommitMessage({
        cwd: "/repo",
        prompt: "diff",
        signal: controller.signal,
      });
    } catch (err) {
      caught = err;
    }

    expect(isAbortError(caught)).toBe(true);
    expect(cancelSpy.stoppedTabIds).toHaveLength(1);
    expect(cancelSpy.deletedSessionIds).toEqual(["ephemeral-abort-sid"]);
    expect(cancelSpy.handlers.size).toBe(0);
  });

  it("works end-to-end against createMockBridge for browser preview", async () => {
    activeBridge = createMockBridge("default");
    useApp.setState({ guard: OPEN_GUARD, tabs: {}, sideChats: {}, rightPanels: {}, sessions: [] });

    const prompt = buildCommitMessagePrompt({
      repoName: "order-core",
      repoPath: "/path/to/workspace/order-core",
      branch: "feat/order-validation",
      files: [
        {
          path: "order-service/src/order/validator.ts",
          status: "added",
          hasStaged: true,
          hasUnstaged: false,
          additions: 12,
          deletions: 0,
          diffSnippet: "@@ -0,0 +1,1 @@\n+export function validateOrderRequest() {}",
        },
      ],
    });

    const msg = await useApp.getState().generateCommitMessage({
      cwd: "/path/to/workspace/order-core",
      prompt,
    });
    expect(msg).toBe("feat(order): add order validator for amount and currency validation");
    expect(useApp.getState().sideChats).toEqual({});
    expect(useApp.getState().sessions).toEqual([]);
  });

  it("surfaces clean auth error in auth scenario", async () => {
    activeBridge = createMockBridge("auth");
    useApp.setState({ guard: OPEN_GUARD });

    await expect(
      useApp.getState().generateCommitMessage({
        cwd: "/path/to/workspace/order-core",
        prompt: "diff",
      }),
    ).rejects.toThrow(/未登录/);
  });

  it("generates on Codex and Antigravity, including decoupled selection from another runtime tab", async () => {
    const base = createMockBridge("default");
    const acpCalls: AcpGenerateCommitMessageParams[] = [];
    activeBridge = {
      ...base,
      acpGenerateCommitMessage: async (params) => {
        acpCalls.push(params);
        return "<think>inspecting</think>\n<commit_message>\nfeat(api): add decoupled commit support\n</commit_message>";
      },
      acpCancelCommitMessage: async () => undefined,
    };

    const codexTab = makeTestTab({
      id: "tab-codex",
      harness: "codex",
      cwd: "/path/to/workspace",
      acpConfig: { model: "gpt-5-codex" },
    });
    codexTab.chat.acp = {
      configOptions: [
        {
          id: "model",
          category: "model",
          name: "Model",
          type: "select",
          currentValue: "gpt-5.1-codex",
          options: [],
        },
      ],
      commands: [],
      supportsImages: false,
    };
    const kimiTab = makeTestTab({
      id: "tab-kimi",
      harness: "kimi",
      cwd: "/path/to/workspace",
    });

    useApp.setState({
      tabs: { "tab-codex": codexTab, "tab-kimi": kimiTab },
      activeTabId: "tab-codex",
      harnessStatuses: {
        codex: { id: "codex", label: "Codex", installed: true, binPath: "/usr/local/bin/codex", version: "0.1.0" },
        antigravity: {
          id: "antigravity",
          label: "Antigravity",
          installed: true,
          binPath: "/usr/local/bin/agy",
          version: "1.5.30",
        },
      },
    });

    const codexMsg = await useApp.getState().generateCommitMessage({
      tabId: "tab-codex",
      cwd: "/path/to/workspace/services/api",
      prompt: "diff",
    });
    expect(codexMsg).toBe("feat(api): add decoupled commit support");
    expect(acpCalls[0]).toMatchObject({
      harness: "codex",
      tabId: "tab-codex",
      model: "gpt-5.1-codex",
      effort: null,
    });

    // Kimi tab in auto mode asks the user to choose a runtime in Experimental features.
    await expect(
      useApp.getState().generateCommitMessage({
        tabId: "tab-kimi",
        cwd: "/path/to/workspace",
        prompt: "diff",
      }),
    ).rejects.toThrow("请在实验性功能中选择提交信息运行环境");

    // Kimi tab with Antigravity configured in Experimental features uses Antigravity with pinned model & effort.
    const agyMsg = await useApp.getState().generateCommitMessage({
      tabId: "tab-kimi",
      cwd: "/path/to/workspace",
      prompt: "diff",
      settings: { commitHarness: "antigravity", commitModel: "agy-pro", commitEffort: "high" },
    });
    expect(agyMsg).toBe("feat(api): add decoupled commit support");
    expect(acpCalls[1]).toMatchObject({
      harness: "antigravity",
      tabId: undefined,
      model: "agy-pro",
      effort: "high",
    });
  });

  it("cancels in-flight ACP commit generation on abort and maps backend cancelled errors", async () => {
    const base = createMockBridge("default");
    const cancelledIds: string[] = [];
    let release!: (text: string) => void;
    activeBridge = {
      ...base,
      acpGenerateCommitMessage: ({ requestId }) =>
        new Promise<string>((resolve) => {
          release = resolve;
          void requestId;
        }),
      acpCancelCommitMessage: async (requestId) => {
        cancelledIds.push(requestId);
      },
    };

    const agyTab = makeTestTab({
      id: "tab-agy-abort",
      harness: "antigravity",
      cwd: "/path/to/workspace",
    });
    useApp.setState({
      tabs: { "tab-agy-abort": agyTab },
      activeTabId: "tab-agy-abort",
      harnessStatuses: {
        antigravity: {
          id: "antigravity",
          label: "Antigravity",
          installed: true,
          binPath: "/usr/local/bin/agy",
          version: "1.5.30",
        },
      },
    });

    const controller = new AbortController();
    const pending = useApp.getState().generateCommitMessage({
      tabId: "tab-agy-abort",
      cwd: "/path/to/workspace",
      prompt: "diff",
      signal: controller.signal,
    });
    controller.abort();
    release("stale");

    let caught: unknown = null;
    try {
      await pending;
    } catch (err) {
      caught = err;
    }
    expect(isAbortError(caught)).toBe(true);
    expect(cancelledIds).toHaveLength(1);

    activeBridge = {
      ...base,
      acpGenerateCommitMessage: async () => {
        throw { code: "cancelled", message: "cancelled" };
      },
    };
    let backendCaught: unknown = null;
    try {
      await useApp.getState().generateCommitMessage({
        tabId: "tab-agy-abort",
        cwd: "/path/to/workspace",
        prompt: "diff",
      });
    } catch (err) {
      backendCaught = err;
    }
    expect(isAbortError(backendCaught)).toBe(true);
  });

  it("refuses unavailable Codex or Antigravity runtimes without falling back", async () => {
    const base = createMockBridge("default");
    const acpSpy = vi.fn(async () => "feat: should not run");
    const claudeSpy = vi.fn(async () => undefined);
    activeBridge = {
      ...base,
      acpGenerateCommitMessage: acpSpy,
      startSession: claudeSpy,
    };

    const codexTab = makeTestTab({
      id: "tab-codex-missing",
      harness: "codex",
      cwd: "/path/to/workspace",
    });
    useApp.setState({
      tabs: { "tab-codex-missing": codexTab },
      activeTabId: "tab-codex-missing",
      guard: OPEN_GUARD,
      harnessStatuses: {
        codex: { id: "codex", label: "Codex", installed: false, binPath: null, version: null },
        antigravity: { id: "antigravity", label: "Antigravity", installed: false, binPath: null, version: null },
      },
    });

    await expect(
      useApp.getState().generateCommitMessage({
        tabId: "tab-codex-missing",
        cwd: "/path/to/workspace",
        prompt: "diff",
      }),
    ).rejects.toThrow(/Codex|不可用|未安装/);

    await expect(
      useApp.getState().generateCommitMessage({
        tabId: "tab-codex-missing",
        cwd: "/path/to/workspace",
        prompt: "diff",
        settings: { commitHarness: "antigravity", commitModel: "", commitEffort: "" },
      }),
    ).rejects.toThrow(/Antigravity|不可用|未安装/);

    expect(acpSpy).not.toHaveBeenCalled();
    expect(claudeSpy).not.toHaveBeenCalled();
  });

  it("shows a non-blocking warning toast when background commit cleanup warns", async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
    vi.stubGlobal("window", { location: { search: "" }, matchMedia: () => ({ matches: false }) });
    vi.stubGlobal("document", { visibilityState: "hidden", documentElement: { dataset: {} } });

    let cleanupWarnHandler: ((payload: { harness: string; message: string }) => void) | null = null;
    const base = createMockBridge("default");
    activeBridge = {
      ...base,
      onCommitCleanupWarning: async (handler) => {
        cleanupWarnHandler = handler;
        return () => {};
      },
    };

    try {
      useApp.setState({ booted: false, toast: null });
      await useApp.getState().boot();
      expect(cleanupWarnHandler).not.toBeNull();
      cleanupWarnHandler!({
        harness: "antigravity",
        message: "Antigravity 临时会话清理失败，请检查会话历史",
      });
      const toast = useApp.getState().toast;
      expect(toast?.level).toBe("warn");
      expect(toast?.text).toContain("清理失败");
    } finally {
      useApp.setState({ booted: false, toast: null });
      vi.unstubAllGlobals();
    }
  });
});
