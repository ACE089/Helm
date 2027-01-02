import { beforeEach, describe, expect, it } from "vitest";
import {
  buildCommitMessagePrompt,
  COMMIT_PROMPT_TEMPLATE,
  normalizeGeneratedCommitMessage,
  resolveCommitRuntime,
} from "../git/commit-message";
import { commitDraftKey, draftSessionKey, draftWelcomeKey } from "../persistence";
import {
  isFileSnapshotRef,
  repoTreeSnapshotId,
  scopedReviewKey,
  useReviewStore,
  type RepoTreeRef,
  type TurnRecord,
} from "../review/store";
import {
  isRemoteWorkflowRuntimeAllowed,
  supportsRemoteBackgroundWorkflow,
  validRule,
  type ScheduleRule,
} from "../schedule";

describe("decoupled persistence & review scoping across hosts", () => {
  beforeEach(() => {
    useReviewStore.getState().resetForTest();
  });

  it("namespaces draft keys so identical local and remote paths never collide", () => {
    const localSession = draftSessionKey("codex", "sess-1");
    const remoteSession = draftSessionKey("codex", "sess-1", {
      hostId: "host-a",
      workspaceCopyId: "copy-1",
    });
    expect(localSession).not.toBe(remoteSession);
    expect(remoteSession).toBe("remote:host-a:copy-1:codex:sess-1");

    expect(draftWelcomeKey("/srv/app")).not.toBe(
      draftWelcomeKey("/srv/app", { hostId: "host-a", workspaceCopyId: "copy-1" }),
    );
    expect(commitDraftKey("/srv/app", "orders")).not.toBe(
      commitDraftKey("/srv/app", "orders", { hostId: "host-a", workspaceCopyId: "copy-1" }),
    );
  });

  it("isolates host-owned offline turns, repo order, and Mac-local read progress by scope", () => {
    const store = useReviewStore.getState();
    store.setRepoOrder("/srv/shop", ["orders", "payments"]);
    store.setRepoOrder("/srv/shop", ["payments", "orders"], {
      hostId: "host-a",
      workspaceCopyId: "copy-042",
    });
    expect(useReviewStore.getState().getRepoOrder("/srv/shop")).toEqual(["orders", "payments"]);
    expect(
      useReviewStore.getState().getRepoOrder("/srv/shop", {
        hostId: "host-a",
        workspaceCopyId: "copy-042",
      }),
    ).toEqual(["payments", "orders"]);

    const fileSnapRef: RepoTreeRef = {
      relPath: ".",
      head: null,
      tree: null,
      excludedPaths: [],
      error: null,
      snapshotSource: { kind: "file_snapshot", snapshotId: "snap-s19" },
    };
    expect(isFileSnapshotRef(fileSnapRef)).toBe(true);
    expect(repoTreeSnapshotId(fileSnapRef)).toBe("snap-s19");

    const hostTurn: TurnRecord = {
      key: "sess-remote#0",
      sessionKey: "sess-remote",
      cwd: "/srv/tasks/handbook-019",
      turnIndex: 0,
      userItemId: "u-0",
      promptHash: "abcd1234",
      promptPreview: "整理文档链接",
      status: "done",
      startedAtMs: 1_700_000_000_000,
      endedAtMs: 1_700_000_010_000,
      start: [fileSnapRef],
      end: [{ ...fileSnapRef, snapshotSource: { kind: "file_snapshot", snapshotId: "snap-s20" } }],
      files: [],
      hunksDropped: false,
    };

    const scope = { hostId: "host-b", workspaceCopyId: "copy-handbook" };
    useReviewStore.getState().hydrateHostTurns("sess-remote", [hostTurn], scope);
    expect(useReviewStore.getState().getScopedTurns("sess-remote", scope)).toHaveLength(1);
    expect(useReviewStore.getState().getScopedTurns("sess-remote", scope)[0].hostOwned).toBe(true);
    // Local turns map remains untouched
    expect(useReviewStore.getState().getSessionTurns("sess-remote")).toHaveLength(0);

    // Client-side read progress stays scoped locally without colliding
    useReviewStore.getState().markScopedFileRead({
      sessionKey: "sess-remote",
      scope,
      workspaceRelPath: "guide/intro.md",
      read: true,
    });
    const scopedKey = scopedReviewKey("sess-remote", scope);
    expect(useReviewStore.getState().readProgressBySession[scopedKey]?.["guide/intro.md"]?.fileRead).toBe(true);
  });
});

describe("decoupled schedule rules & remote background policy", () => {
  it("rejects antigravity and unrestricted modes for unattended remote workflows", () => {
    expect(supportsRemoteBackgroundWorkflow("codex")).toBe(true);
    expect(supportsRemoteBackgroundWorkflow("claude")).toBe(true);
    expect(supportsRemoteBackgroundWorkflow("antigravity")).toBe(false);

    expect(
      isRemoteWorkflowRuntimeAllowed({ harness: "codex", mode: "default", acpConfig: { mode: "review" } }),
    ).toBe(true);
    expect(
      isRemoteWorkflowRuntimeAllowed({ harness: "antigravity", mode: "default", acpConfig: {} }),
    ).toBe(false);
    expect(
      isRemoteWorkflowRuntimeAllowed({ harness: "claude", mode: "bypass", acpConfig: {} }),
    ).toBe(false);
    expect(
      isRemoteWorkflowRuntimeAllowed({ harness: "codex", mode: "default", acpConfig: { mode: "full" } }),
    ).toBe(false);
  });

  it("validates schedule rules extended with timezone, misfirePolicy, and overlapPolicy", () => {
    const rule: ScheduleRule = {
      frequency: "weekly",
      weekdays: [1, 2, 3, 4, 5],
      time: "01:00",
      timezone: "Asia/Shanghai",
      misfirePolicy: "catchUpOnce",
      overlapPolicy: "skip",
    };
    expect(validRule(rule)).toBe(true);
  });
});

describe("decoupled commit-message runtime & golden prompt parity", () => {
  it("resolves commit runtime cleanly without AppState and blocks antigravity in background workflows", () => {
    const ok = resolveCommitRuntime({
      choice: "codex",
      availability: { claudeAvailable: false, codexAvailable: true },
      backgroundWorkflow: true,
    });
    expect(ok).toEqual({ harness: "codex", unavailableReason: null });

    const blocked = resolveCommitRuntime({
      choice: "antigravity",
      availability: { claudeAvailable: true, codexAvailable: true, antigravityAvailable: true },
      backgroundWorkflow: true,
    });
    expect(blocked.unavailableReason).toBeTruthy();
  });

  it("produces deterministic golden prompt and extraction matching commit-prompt.md", () => {
    expect(COMMIT_PROMPT_TEMPLATE).toContain("{{language}}");
    const prompt = buildCommitMessagePrompt({
      repoName: "orders",
      repoPath: "/srv/tasks/refund-042/orders",
      branch: "helm/refund-042",
      language: "en",
      context: {
        recentCommits: ["fix(refund): guard concurrent retry window"],
        conventions: [["AGENTS.md", "Use Conventional Commits."]],
      },
      files: [
        {
          path: "src/refund.ts",
          status: "modified",
          hasStaged: true,
          hasUnstaged: false,
          additions: 1,
          deletions: 1,
          diffSnippet: "@@ -1,1 +1,1 @@\n-export const MAX_RETRIES = 2;\n+export const MAX_RETRIES = 4;",
        },
        {
          path: "pnpm-lock.yaml",
          status: "modified",
          hasStaged: true,
          hasUnstaged: false,
          additions: 100,
          deletions: 50,
          diffSnippet: "@@ -1 +1 @@\n+lock",
        },
      ],
    });
    expect(prompt).toContain("English");
    expect(prompt).toContain("<scope_candidates>refund</scope_candidates>");
    expect(prompt).toContain("M  pnpm-lock.yaml (+100 -50) [diff omitted: excluded]");
    expect(prompt).toContain("diff --git a/src/refund.ts b/src/refund.ts");

    const extracted = normalizeGeneratedCommitMessage(
      "<think>analyzing</think>\nHere is the commit message:\n```\n<commit_message>\nfix(refund): increase retry limit to 4\n</commit_message>\n```",
    );
    expect(extracted).toBe("fix(refund): increase retry limit to 4");
  });
});
