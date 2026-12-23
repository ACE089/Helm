import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  Bridge,
  GitFileDiff,
  GuardStatus,
  PermissionDecision,
  SessionEventPayload,
  StartSessionArgs,
} from "../bridge/types";
import { createMockBridge } from "../bridge/mock";
import {
  buildCommitMessagePrompt,
  formatGitFileDiffSnippet,
  normalizeGeneratedCommitMessage,
  resolveCommitGenModel,
  truncateDiffSnippet,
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

describe("truncateDiffSnippet", () => {
  it("returns unchanged text when within budget", () => {
    expect(truncateDiffSnippet("line1\r\nline2", 100)).toEqual({
      text: "line1\nline2",
      truncated: false,
    });
  });

  it("cuts cleanly on a newline boundary past 60% of the budget", () => {
    const lines = [
      "+alpha line 00001",
      "+bravo line 00002",
      "+charlie line 003",
      "+delta line 00004",
      "+echo line 000005",
    ].join("\n");
    const res = truncateDiffSnippet(lines, 75);
    expect(res.truncated).toBe(true);
    expect(res.text.endsWith("\n... (truncated)")).toBe(true);
    expect(res.text.length).toBeLessThanOrEqual(75);
    expect(res.text).toContain("+alpha line 00001");
    expect(res.text).not.toContain("+echo line 000005");
  });

  it("handles zero budget gracefully", () => {
    expect(truncateDiffSnippet("abc", 0)).toEqual({ text: "", truncated: true });
    expect(truncateDiffSnippet("   ", 0)).toEqual({ text: "", truncated: false });
  });
});

describe("buildCommitMessagePrompt", () => {
  it("uses repository language and conventions, with explicit language taking precedence", () => {
    const input = {
      repoName: "orders", branch: "main", files: [], uiLanguage: "zh-CN",
      instructions: "Mention visible changes.",
      context: { recentCommits: ["fix(api): 修复校验", "feat(api): 添加退款"], conventions: [[".gitmessage", "Use ticket numbers."] as [string, string]] },
    };
    const prompt = buildCommitMessagePrompt(input);
    expect(prompt).toContain("body in Simplified Chinese");
    expect(prompt).toContain('Scope candidates: ["api"]');
    expect(prompt).toContain("Use ticket numbers.");
    expect(prompt).toContain("Mention visible changes.");
    expect(buildCommitMessagePrompt({ ...input, language: "en" })).toContain("body in English");
    expect(buildCommitMessagePrompt({ ...input, language: "custom", customLanguage: "Français" })).toContain("body in Français");
    expect(buildCommitMessagePrompt({ ...input, context: undefined })).toContain("body in zh-CN");
    expect(buildCommitMessagePrompt({ ...input, context: { recentCommits: ["fix: validate input"], conventions: [] } })).toContain("body in English");
  });

  it("keeps generated, lock and deleted files in the summary only", () => {
    const files: CommitFileContext[] = ["pnpm-lock.yaml", "generated/api.ts", "removed.ts"].map((path) => ({
      path, status: path === "removed.ts" ? "deleted" : "modified",
      hasStaged: true, hasUnstaged: false, additions: 0, deletions: 5, diffSnippet: "-internal-content",
    }));
    const prompt = buildCommitMessagePrompt({ repoName: "a", branch: "main", files });
    expect(prompt).not.toContain("internal-content");
    for (const file of files) expect(prompt).toContain(file.path);
  });

  it("includes repo metadata, full file summary, and diff excerpts", () => {
    const files: CommitFileContext[] = [
      {
        path: "src/validator.ts",
        status: "added",
        hasStaged: true,
        hasUnstaged: false,
        additions: 12,
        deletions: 0,
        diffSnippet: "+export function validate() { return true; }",
      },
      {
        path: "src/new-name.ts",
        oldPath: "src/old-name.ts",
        status: "renamed",
        hasStaged: true,
        hasUnstaged: true,
        additions: 3,
        deletions: 1,
        diffSnippet: "-old\n+new",
      },
      {
        path: "assets/logo.png",
        status: "added",
        hasStaged: false,
        hasUnstaged: true,
        additions: null,
        deletions: null,
        isBinary: true,
      },
    ];

    const prompt = buildCommitMessagePrompt({
      repoName: "order-core",
      branch: "feat/order-validation",
      files,
    });

    expect(prompt).toContain("Repository: order-core");
    expect(prompt).toContain("Branch: feat/order-validation");
    expect(prompt).toContain("Selected files (3):");
    expect(prompt).toContain("- [A] src/validator.ts (+12) [staged]");
    expect(prompt).toContain(
      "- [R] src/old-name.ts -> src/new-name.ts (+3 -1) [staged+unstaged]",
    );
    expect(prompt).toContain("- [A] assets/logo.png [binary]");
    expect(prompt).toContain("### src/validator.ts\n+export function validate() { return true; }");
    expect(prompt).toContain("### src/new-name.ts\n-old\n+new");
    expect(prompt).not.toContain("### assets/logo.png");
    expect(prompt).toContain("Output ONLY the raw commit message text");
  });

  it("enforces per-file and total diff character budgets while keeping full file list", () => {
    const files: CommitFileContext[] = Array.from({ length: 5 }, (_, idx) => ({
      path: `src/file-${idx + 1}.ts`,
      status: "modified",
      hasStaged: false,
      hasUnstaged: true,
      additions: 20,
      deletions: 5,
      diffSnippet: `+${"x".repeat(400)}`,
    }));

    const prompt = buildCommitMessagePrompt({
      repoName: "demo",
      branch: "main",
      files,
      maxFileDiffChars: 140,
      maxTotalDiffChars: 280,
    });

    // All 5 files appear in summary list
    for (let i = 1; i <= 5; i += 1) {
      expect(prompt).toContain(`- [M] src/file-${i}.ts (+20 -5)`);
    }
    // Diff excerpts are capped and remaining files reported as omitted
    expect(prompt).toContain("### src/file-1.ts");
    expect(prompt).toContain("... (truncated)");
    expect(prompt).toContain("omitted due to length limit");
    expect(prompt).not.toContain("### src/file-5.ts");
  });
});

describe("resolveCommitGenModel", () => {
  const sonnet = { value: "sonnet", displayName: "Sonnet", supportedEffortLevels: ["low", "high"] };

  it("prefers the small tier at its lowest effort, whatever model is asked for", () => {
    expect(resolveCommitGenModel([sonnet], "opus")).toEqual({ model: "sonnet", effort: "low" });
    expect(resolveCommitGenModel([sonnet], null)).toEqual({ model: "sonnet", effort: "low" });
    expect(resolveCommitGenModel([sonnet], "default")).toEqual({ model: "sonnet", effort: "low" });
  });

  it("falls back to the asked-for model when the catalog has no small tier", () => {
    const haiku = { value: "haiku", displayName: "Haiku", supportedEffortLevels: [] };
    expect(resolveCommitGenModel([haiku], "haiku")).toEqual({ model: "haiku", effort: null });
    const opus = { value: "opus", displayName: "Opus", supportedEffortLevels: ["low"] };
    expect(resolveCommitGenModel([opus], "opus")).toEqual({ model: "opus", effort: "low" });
  });

  it("asks for the catalog default when nothing more specific exists", () => {
    const fallback = { value: "default", displayName: "Default", supportedEffortLevels: ["low"] };
    expect(resolveCommitGenModel([fallback])).toEqual({ model: null, effort: "low" });
    expect(resolveCommitGenModel([])).toEqual({ model: null, effort: null });
  });

  it("does not pin an effort the small tier does not support", () => {
    expect(resolveCommitGenModel([{ value: "sonnet", displayName: "S", supportedEffortLevels: ["high"] }])).toEqual({
      model: "sonnet",
      effort: null,
    });
  });
});

describe("normalizeGeneratedCommitMessage", () => {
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

  it("unwraps markdown code fences with or without language labels", () => {
    expect(
      normalizeGeneratedCommitMessage("```text\nfix(git): handle untracked files\n```"),
    ).toBe("fix(git): handle untracked files");

    expect(
      normalizeGeneratedCommitMessage("```\nchore: bump deps\n\n- update vitest\n```"),
    ).toBe("chore: bump deps\n\n- update vitest");
  });

  it("strips English and Chinese preambles and inline prefixes", () => {
    expect(
      normalizeGeneratedCommitMessage(
        "Here is a suggested commit message:\n\n```gitcommit\nfeat(ui): add hover table copy menu\n```",
      ),
    ).toBe("feat(ui): add hover table copy menu");

    expect(
      normalizeGeneratedCommitMessage("Commit message: fix(store): clean up ephemeral session"),
    ).toBe("fix(store): clean up ephemeral session");

    expect(
      normalizeGeneratedCommitMessage("提交信息：\n\nfeat(git): 支持临时后台会话生成提交信息"),
    ).toBe("feat(git): 支持临时后台会话生成提交信息");

    expect(
      normalizeGeneratedCommitMessage("建议提交信息：refactor(review): simplify diff batching"),
    ).toBe("refactor(review): simplify diff batching");
  });

  it("unwraps outer matching quotes without breaking interior inline backticks", () => {
    expect(
      normalizeGeneratedCommitMessage('"fix(parser): handle `null` values cleanly"'),
    ).toBe("fix(parser): handle `null` values cleanly");

    expect(
      normalizeGeneratedCommitMessage("`chore: tidy formatting`"),
    ).toBe("chore: tidy formatting");

    expect(
      normalizeGeneratedCommitMessage("`foo` and `bar` updated"),
    ).toBe("`foo` and `bar` updated");

    expect(
      normalizeGeneratedCommitMessage("“feat(git): 自动生成提交信息”"),
    ).toBe("feat(git): 自动生成提交信息");
  });

  it("collapses excess blank lines, trims line tails, and handles empty input", () => {
    expect(
      normalizeGeneratedCommitMessage("feat: subject   \r\n\r\n\r\n\r\n- item 1  \r\n"),
    ).toBe("feat: subject\n\n- item 1");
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

describe("generateCommitMessage ephemeral btw session", () => {
  afterEach(() => {
    activeBridge = createMockBridge("default");
    useApp.setState({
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

  it.each([true, false])("runs and cleans up commit generation with Guard enabled=%s", async (guardEnabled) => {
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
            requestId: "req-1",
            toolName: "Bash",
            input: { command: "git status" },
            toolUseId: "toolu_1",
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
                content: [{ type: "text", text: "```text\nfeat(review): add hidden commit generator\n```" }],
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
      guardEnabled, guard: guardEnabled ? OPEN_GUARD : null,
      localClaudeBin: guardEnabled ? undefined : "/opt/example/bin/claude",
      tabs: {}, sideChats: {}, rightPanels: {}, sessions: [],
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
    // Not `plan`: with no tools, plan mode only makes the model deliberate instead of answering.
    expect(args.mode).toBe("default");
    // Nothing of the session is kept or can act: transcript, tools, slash commands, MCP servers.
    expect(args.noSessionPersistence).toBe(true);
    expect(args.disableTools).toBe(true);
    expect(args.disableSlashCommands).toBe(true);
    expect(args.strictMcpConfig).toBe(true);
    expect(args.resumeSessionId).toBeNull();
    expect(args.model).toBe("sonnet");
    expect(args.effort).toBe("low");
    // `--effort low` alone is overridden by CLAUDE_CODE_EFFORT_LEVEL in settings.json.
    expect(args.pinEffort).toBe(true);

    // Permission request was automatically denied
    expect(spy.permissionReplies).toHaveLength(1);
    expect(spy.permissionReplies[0].decision.behavior).toBe("deny");

    // Process stopped, observed session deleted, event listener detached
    expect(spy.stoppedTabIds).toEqual([args.tabId]);
    expect(spy.deletedSessionIds).toEqual(["ephemeral-sid-1"]);
    expect(spy.handlers.size).toBe(0);

    // Zero side-effects on tabs, sideChats, rightPanels, or sidebar sessions
    const after = useApp.getState();
    expect(after.tabs).toEqual({});
    expect(after.sideChats).toEqual({});
    expect(after.rightPanels).toEqual({});
    expect(after.sessions).toEqual([]);
  });

  it("uses the small tier even when the tab is on a larger model", async () => {
    const spy = makeSpyBridge((tabId, _text, emit) => {
      queueMicrotask(() => {
        emit({
          tabId,
          event: { kind: "cli", value: { type: "result", subtype: "success", is_error: false, result: "chore: quick update" } },
        });
      });
    });
    // The tab's model is `opus`; the catalog also has a `sonnet` tier.
    activeBridge = spy.spyBridge;
    useApp.setState({ guard: OPEN_GUARD });

    await useApp.getState().generateCommitMessage({ cwd: "/repo", prompt: "diff", model: "opus" });
    expect(spy.startedArgs[0].model).toBe("sonnet");
    expect(spy.startedArgs[0].effort).toBe("low");
    expect(spy.startedArgs[0].pinEffort).toBe(true);
  });

  it("omits and does not pin effort for a catalog without a low-effort model", async () => {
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
              result: "chore: quick update",
            },
          },
        });
      });
    });
    activeBridge = spy.spyBridge;
    // A catalog whose only tier is haiku, which has no effort levels.
    useApp.setState({
      guard: OPEN_GUARD,
      lastInit: { models: [{ value: "haiku", displayName: "Haiku", supportedEffortLevels: [] }] },
    });

    const msg = await useApp.getState().generateCommitMessage({
      cwd: "/repo",
      prompt: "diff",
      model: "haiku",
    });
    expect(msg).toBe("chore: quick update");
    expect(spy.startedArgs[0].model).toBe("haiku");
    expect(spy.startedArgs[0].effort).toBeNull();
    expect(spy.startedArgs[0].pinEffort).toBe(false);
  });

  it("reports the CLI's automatic retries to the caller", async () => {
    const spy = makeSpyBridge((tabId, _text, emit) => {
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
    activeBridge = spy.spyBridge;
    useApp.setState({ guard: OPEN_GUARD });
    const onRetry = vi.fn();

    const msg = await useApp.getState().generateCommitMessage({
      cwd: "/repo",
      prompt: "diff",
      onRetry,
    });
    expect(msg).toBe("fix: retry");
    expect(onRetry.mock.calls).toEqual([[1], [2]]);
  });

  it("aborts cleanly and stops/deletes the ephemeral session on cancel", async () => {
    const controller = new AbortController();
    const spy = makeSpyBridge((tabId, _text, emit) => {
      emit({
        tabId,
        event: {
          kind: "cli",
          value: { type: "system", subtype: "init", session_id: "ephemeral-abort-sid" },
        },
      });
      setTimeout(() => controller.abort(), 10);
    });
    activeBridge = spy.spyBridge;
    useApp.setState({ guard: OPEN_GUARD });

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
    expect(spy.stoppedTabIds).toHaveLength(1);
    expect(spy.deletedSessionIds).toEqual(["ephemeral-abort-sid"]);
    expect(spy.handlers.size).toBe(0);
  });

  it("works end-to-end against createMockBridge for browser preview", async () => {
    activeBridge = createMockBridge("default");
    useApp.setState({ guard: OPEN_GUARD, tabs: {}, sideChats: {}, rightPanels: {}, sessions: [] });

    const prompt = buildCommitMessagePrompt({
      repoName: "order-core",
      branch: "feat/order-validation",
      files: [
        {
          path: "order-service/src/order/validator.ts",
          status: "added",
          hasStaged: true,
          hasUnstaged: false,
          additions: 12,
          deletions: 0,
          diffSnippet: "+export function validateOrderRequest() {}",
        },
      ],
    });

    const msg = await useApp.getState().generateCommitMessage({
      cwd: "/Users/demo/workspace/order-core",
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
        cwd: "/Users/demo/workspace/order-core",
        prompt: "Repository: order-core",
      }),
    ).rejects.toThrow(/未登录/);
  });

  it("generates and normalizes commit messages on Codex tabs with resolved model", async () => {
    const base = createMockBridge("default");
    const codexCalls: Array<{
      requestId: string;
      tabId?: string;
      cwd: string;
      prompt: string;
      model?: string | null;
    }> = [];
    activeBridge = {
      ...base,
      codexGenerateCommitMessage: async (params) => {
        codexCalls.push(params);
        return "```text\nfeat(api): add codex commit support\n```";
      },
      codexCancelCommitMessage: async () => undefined,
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

    useApp.setState({
      tabs: { "tab-codex": codexTab },
      activeTabId: "tab-codex",
      harnessStatuses: {
        codex: {
          id: "codex",
          label: "Codex",
          installed: true,
          binPath: "/usr/local/bin/codex",
          version: "0.1.0",
        },
      },
    });

    const msg = await useApp.getState().generateCommitMessage({
      tabId: "tab-codex",
      cwd: "/path/to/workspace/services/api",
      prompt: "Repository: api",
    });

    expect(msg).toBe("feat(api): add codex commit support");
    expect(codexCalls).toHaveLength(1);
    expect(codexCalls[0]).toMatchObject({
      tabId: "tab-codex",
      cwd: "/path/to/workspace/services/api",
      prompt: "Repository: api",
      model: "gpt-5.1-codex",
    });
  });

  it("cancels in-flight Codex commit generation on abort and maps backend cancelled errors", async () => {
    const base = createMockBridge("default");
    const cancelledIds: string[] = [];
    let release!: (text: string) => void;
    activeBridge = {
      ...base,
      codexGenerateCommitMessage: ({ requestId }) =>
        new Promise<string>((resolve) => {
          release = resolve;
          void requestId;
        }),
      codexCancelCommitMessage: async (requestId) => {
        cancelledIds.push(requestId);
      },
    };

    const codexTab = makeTestTab({
      id: "tab-codex-abort",
      harness: "codex",
      cwd: "/path/to/workspace",
    });
    useApp.setState({
      tabs: { "tab-codex-abort": codexTab },
      activeTabId: "tab-codex-abort",
      harnessStatuses: {
        codex: {
          id: "codex",
          label: "Codex",
          installed: true,
          binPath: "/usr/local/bin/codex",
          version: "0.1.0",
        },
      },
    });

    const controller = new AbortController();
    const pending = useApp.getState().generateCommitMessage({
      tabId: "tab-codex-abort",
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

    // Backend returning `{ code: "cancelled" }` is also normalized to AbortError.
    activeBridge = {
      ...base,
      codexGenerateCommitMessage: async () => {
        throw { code: "cancelled", message: "cancelled" };
      },
    };
    let backendCaught: unknown = null;
    try {
      await useApp.getState().generateCommitMessage({
        tabId: "tab-codex-abort",
        cwd: "/path/to/workspace",
        prompt: "diff",
      });
    } catch (err) {
      backendCaught = err;
    }
    expect(isAbortError(backendCaught)).toBe(true);
  });

  it("refuses unavailable Codex tabs and strictly blocks Antigravity commit generation", async () => {
    const base = createMockBridge("default");
    const codexSpy = vi.fn(async () => "feat: should not run");
    const claudeSpy = vi.fn(async () => undefined);
    activeBridge = {
      ...base,
      codexGenerateCommitMessage: codexSpy,
      startSession: claudeSpy,
    };

    const codexTab = makeTestTab({
      id: "tab-codex-missing",
      harness: "codex",
      cwd: "/path/to/workspace",
    });
    const agyTab = makeTestTab({
      id: "tab-agy",
      harness: "antigravity",
      cwd: "/path/to/workspace",
    });

    useApp.setState({
      tabs: { "tab-codex-missing": codexTab, "tab-agy": agyTab },
      activeTabId: "tab-codex-missing",
      guard: OPEN_GUARD,
      harnessStatuses: {
        codex: {
          id: "codex",
          label: "Codex",
          installed: false,
          binPath: null,
          version: null,
        },
        antigravity: {
          id: "antigravity",
          label: "Antigravity",
          installed: true,
          binPath: "/usr/local/bin/agy",
          version: "1.0.0",
        },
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
        tabId: "tab-agy",
        cwd: "/path/to/workspace",
        prompt: "diff",
      }),
    ).rejects.toThrow("此运行环境不支持生成提交信息");

    expect(codexSpy).not.toHaveBeenCalled();
    expect(claudeSpy).not.toHaveBeenCalled();
  });
});
