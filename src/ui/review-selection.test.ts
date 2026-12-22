import { describe, expect, it } from "vitest";
import type { RepoFileChange, RepoSummary } from "../bridge/types";
import {
  buildContextMenuModel,
  clampMenuPosition,
  collectMarqueeHitKeys,
  collectVisibleSelectableItems,
  computeAutoScrollStep,
  computeMarqueeSelection,
  EMPTY_REVIEW_SELECTION,
  hasExceededDragThreshold,
  isMultiSelectModifier,
  nextMenuItemIndex,
  normalizeMarqueeRect,
  pruneRowSelection,
  rectsIntersect,
  removeRowSelectionKeys,
  resolveContextMenuTargets,
  REVIEW_ESCAPE_OVERLAY_SELECTOR,
  selectRangeSelection,
  shouldConsumeReviewEscape,
  summarizeDeleteConfirmation,
  summarizeDiscardConfirmation,
  toggleRowSelection,
  type ReviewSelectableRepoEntry,
  type ReviewSelectableSourceFile,
} from "./review-selection";

function makeRepo(relPath: string, name = relPath === "." ? "workspace" : relPath, overrides: Partial<RepoSummary> = {}): RepoSummary {
  return {
    relPath,
    name,
    absPath: relPath === "." ? "/path/to/workspace" : `/path/to/workspace/${relPath}`,
    branch: "main",
    detached: false,
    upstream: "origin/main",
    ahead: 0,
    behind: 0,
    unpushedCommits: 0,
    hasHead: true,
    staged: [],
    unstaged: [],
    totalChanged: 0,
    additions: 0,
    deletions: 0,
    error: null,
    ...overrides,
  };
}

function makeFile(
  repoRelPath: string,
  path: string,
  opts: {
    status?: RepoFileChange["status"];
    staged?: boolean;
    hasStaged?: boolean;
    hasUnstaged?: boolean;
  } = {},
): ReviewSelectableSourceFile {
  const status = opts.status ?? "modified";
  const staged = opts.staged ?? false;
  const workspaceRelPath = repoRelPath === "." ? path : `${repoRelPath}/${path}`;
  const change: RepoFileChange = {
    path,
    oldPath: null,
    workspaceRelPath,
    status,
    staged,
    additions: status === "deleted" ? 0 : 4,
    deletions: status === "untracked" ? 0 : 1,
  };
  const hasStaged = opts.hasStaged ?? staged;
  const hasUnstaged = opts.hasUnstaged ?? !staged;
  return {
    path,
    file: change,
    hasStaged,
    stagedFile: hasStaged ? { ...change, staged: true } : null,
    unstagedFile: hasUnstaged ? { ...change, staged: false } : null,
  };
}

function makeMultiRepoEntries(): ReviewSelectableRepoEntry[] {
  const repoA = makeRepo("repo-a", "repo-a");
  const repoB = makeRepo("repo-b", "repo-b");
  return [
    {
      repo: repoA,
      visibleFiles: [
        makeFile("repo-a", "src/a.ts"),
        makeFile("repo-a", "src/untracked-a.ts", { status: "untracked" }),
        makeFile("repo-a", "src/partial.ts", { hasStaged: true, hasUnstaged: true }),
      ],
    },
    {
      repo: repoB,
      visibleFiles: [
        makeFile("repo-b", "src/b.ts", { staged: true, hasStaged: true, hasUnstaged: false }),
        makeFile("repo-b", "src/deleted.ts", { status: "deleted" }),
        makeFile("repo-b", "src/conflict.ts", { status: "conflicted" }),
        makeFile("repo-b", "src/untracked-b.ts", { status: "untracked" }),
      ],
    },
  ];
}

describe("review-selection", () => {
  it("distinguishes macOS Cmd and non-macOS Ctrl multi-select modifiers", () => {
    expect(isMultiSelectModifier({ metaKey: true, ctrlKey: false }, true)).toBe(true);
    expect(isMultiSelectModifier({ metaKey: false, ctrlKey: true }, true)).toBe(false);
    expect(isMultiSelectModifier({ metaKey: true, ctrlKey: true }, true)).toBe(false);
    expect(isMultiSelectModifier({ metaKey: false, ctrlKey: true }, false)).toBe(true);
    expect(isMultiSelectModifier({ metaKey: true, ctrlKey: false }, false)).toBe(false);
  });

  it("collects visible selectable items in tracked-then-untracked order and skips collapsed or conflicted rows", () => {
    const entries = makeMultiRepoEntries();

    const allVisible = collectVisibleSelectableItems(entries, {}, {}, false);
    expect(allVisible.map((i) => i.key)).toEqual([
      "repo-a::src/a.ts",
      "repo-a::src/partial.ts",
      "repo-a::src/untracked-a.ts",
      "repo-b::src/b.ts",
      "repo-b::src/deleted.ts",
      "repo-b::src/untracked-b.ts",
    ]);

    // Collapsing repo-a's untracked group omits untracked-a.ts; collapsing repo-b omits all repo-b rows.
    const filtered = collectVisibleSelectableItems(entries, { "repo-b": true }, { "repo-a": true }, false);
    expect(filtered.map((i) => i.key)).toEqual([
      "repo-a::src/a.ts",
      "repo-a::src/partial.ts",
    ]);

    // Single-repo mode never collapses the sole repo via collapsedRepos.
    const singleRepo: ReviewSelectableRepoEntry[] = [
      { repo: makeRepo("."), visibleFiles: [makeFile(".", "src/example.ts")] },
    ];
    expect(collectVisibleSelectableItems(singleRepo, { ".": true }, {}, false).map((i) => i.key)).toEqual([
      ".::src/example.ts",
    ]);

    // Read-only tree diff or merging repo marks items as readOnly.
    const readOnlyItems = collectVisibleSelectableItems(entries, {}, {}, true);
    expect(readOnlyItems.every((item) => item.readOnly)).toBe(true);

    const mergingEntries: ReviewSelectableRepoEntry[] = [
      {
        repo: makeRepo("repo-a", "repo-a", { mergeHead: "abc123" }),
        visibleFiles: [makeFile("repo-a", "src/a.ts")],
      },
    ];
    expect(collectVisibleSelectableItems(mergingEntries, {}, {}, false)[0].readOnly).toBe(true);
  });

  it("supports Cmd+click toggling, Shift+click cross-repo range selection, and pruning", () => {
    const visibleKeys = [
      "repo-a::src/a.ts",
      "repo-a::src/partial.ts",
      "repo-a::src/untracked-a.ts",
      "repo-b::src/b.ts",
      "repo-b::src/deleted.ts",
    ];

    // Cmd+click adds & updates anchor.
    let state = toggleRowSelection(EMPTY_REVIEW_SELECTION, "repo-a::src/partial.ts");
    expect([...state.selectedKeys]).toEqual(["repo-a::src/partial.ts"]);
    expect(state.anchorKey).toBe("repo-a::src/partial.ts");

    // Shift+click selects cross-repo range from anchor to target while keeping anchor.
    state = selectRangeSelection(state, visibleKeys, "repo-b::src/b.ts", null);
    expect([...state.selectedKeys]).toEqual([
      "repo-a::src/partial.ts",
      "repo-a::src/untracked-a.ts",
      "repo-b::src/b.ts",
    ]);
    expect(state.anchorKey).toBe("repo-a::src/partial.ts");

    // Cmd+click removes one middle item without losing others.
    state = toggleRowSelection(state, "repo-a::src/untracked-a.ts");
    expect([...state.selectedKeys]).toEqual(["repo-a::src/partial.ts", "repo-b::src/b.ts"]);
    expect(state.anchorKey).toBe("repo-a::src/untracked-a.ts");

    // Shift+click with no anchor falls back to focused/open Diff key, or self.
    const fromFallback = selectRangeSelection(
      EMPTY_REVIEW_SELECTION,
      visibleKeys,
      "repo-a::src/untracked-a.ts",
      "repo-a::src/a.ts",
    );
    expect([...fromFallback.selectedKeys]).toEqual([
      "repo-a::src/a.ts",
      "repo-a::src/partial.ts",
      "repo-a::src/untracked-a.ts",
    ]);

    const fromSelf = selectRangeSelection(EMPTY_REVIEW_SELECTION, visibleKeys, "repo-b::src/b.ts", null);
    expect([...fromSelf.selectedKeys]).toEqual(["repo-b::src/b.ts"]);

    // Pruning drops disappeared files and preserves stable reference when nothing changed.
    const unchanged = pruneRowSelection(state, new Set(visibleKeys));
    expect(unchanged).toBe(state);
    const pruned = pruneRowSelection(state, new Set(["repo-a::src/partial.ts"]));
    expect([...pruned.selectedKeys]).toEqual(["repo-a::src/partial.ts"]);
    expect(pruned.anchorKey).toBeNull();

    // Removing deleted keys clears them cleanly.
    const afterRemove = removeRowSelectionKeys(pruned, new Set(["repo-a::src/partial.ts"]));
    expect(afterRemove.selectedKeys.size).toBe(0);
  });

  it("handles marquee drag threshold, content-space geometry, baseline union, and edge auto-scroll", () => {
    expect(hasExceededDragThreshold({ x: 10, y: 10 }, { x: 13, y: 13 })).toBe(false); // ~4.24px < 5px
    expect(hasExceededDragThreshold({ x: 10, y: 10 }, { x: 13, y: 14 })).toBe(true); // 5px >= 5px

    // Dragging upward-left normalizes and clamps to scroll content bounds.
    const rect = normalizeMarqueeRect({ x: 180, y: 260 }, { x: -20, y: 80 }, { width: 240, height: 400 });
    expect(rect).toEqual({ left: 0, top: 80, right: 180, bottom: 260, width: 180, height: 180 });

    // Pure vertical drag line still intersects rows horizontally aligned with it.
    const thinVertical = normalizeMarqueeRect({ x: 50, y: 20 }, { x: 50, y: 90 });
    expect(rectsIntersect(thinVertical, { left: 8, top: 32, right: 200, bottom: 64 })).toBe(true);

    const rowRects = [
      { key: "repo-a::src/a.ts", rect: { left: 8, top: 0, right: 220, bottom: 32 } },
      { key: "repo-a::src/b.ts", rect: { left: 8, top: 33, right: 220, bottom: 65 } },
      { key: "repo-b::src/c.ts", rect: { left: 8, top: 100, right: 220, bottom: 132 } },
    ];
    const hits = collectMarqueeHitKeys({ left: 10, top: 20, right: 120, bottom: 110 }, rowRects);
    expect(hits).toEqual(["repo-a::src/a.ts", "repo-a::src/b.ts", "repo-b::src/c.ts"]);

    // Baseline union keeps prior selection and drops rows when dragged away.
    const baseline = new Set(["repo-a::src/a.ts"]);
    const expanded = computeMarqueeSelection(baseline, ["repo-b::src/c.ts"]);
    expect([...expanded]).toEqual(["repo-a::src/a.ts", "repo-b::src/c.ts"]);
    const shrunk = computeMarqueeSelection(baseline, []);
    expect([...shrunk]).toEqual(["repo-a::src/a.ts"]);

    // Auto-scroll steps near top/bottom 28px edges and stays 0 in middle.
    expect(computeAutoScrollStep(105, 100, 400)).toBeLessThan(0);
    expect(computeAutoScrollStep(250, 100, 400)).toBe(0);
    expect(computeAutoScrollStep(395, 100, 400)).toBeGreaterThan(0);
  });

  it("resolves context menu targets and filters single/multi/read-only actions accurately", () => {
    const items = collectVisibleSelectableItems(makeMultiRepoEntries(), {}, {}, false);
    const multiState = {
      selectedKeys: new Set(["repo-a::src/a.ts", "repo-b::src/deleted.ts", "repo-b::src/b.ts"]),
      anchorKey: "repo-a::src/a.ts",
    };

    // Right-clicking an already selected row keeps the full multi-selection.
    const onSelected = resolveContextMenuTargets(multiState, items, "repo-b::src/b.ts");
    expect(onSelected.nextSelection).toBe(multiState);
    expect(onSelected.targets.map((i) => i.key)).toEqual([
      "repo-a::src/a.ts",
      "repo-b::src/b.ts",
      "repo-b::src/deleted.ts",
    ]);

    // Multi menu filters discard to tracked+unstaged only (excludes staged-only b.ts),
    // and filters delete to status !== deleted (excludes deleted.ts).
    const multiModel = buildContextMenuModel(onSelected.targets, (item) => item.key === "repo-a::src/a.ts");
    expect(multiModel?.mode).toBe("multi");
    expect(multiModel?.allCommitChecked).toBe(false);
    expect(multiModel?.commitTargets).toHaveLength(3);
    expect(multiModel?.discardTargets.map((i) => i.key)).toEqual([
      "repo-a::src/a.ts",
      "repo-b::src/deleted.ts",
    ]);
    expect(multiModel?.deleteTargets.map((i) => i.key)).toEqual([
      "repo-a::src/a.ts",
      "repo-b::src/b.ts",
    ]);

    // Right-clicking an unselected row switches selection to that single file.
    const onUnselected = resolveContextMenuTargets(multiState, items, "repo-a::src/untracked-a.ts");
    expect([...onUnselected.nextSelection.selectedKeys]).toEqual(["repo-a::src/untracked-a.ts"]);
    const untrackedModel = buildContextMenuModel(onUnselected.targets, () => false);
    expect(untrackedModel?.mode).toBe("single");
    expect(untrackedModel?.canJumpToSource).toBe(true);
    expect(untrackedModel?.discardTargets).toHaveLength(0); // untracked cannot discard
    expect(untrackedModel?.deleteTargets).toHaveLength(1);

    // Deleted single file hides Jump to Source and Delete.
    const deletedOnly = resolveContextMenuTargets(EMPTY_REVIEW_SELECTION, items, "repo-b::src/deleted.ts");
    const deletedModel = buildContextMenuModel(deletedOnly.targets, () => true);
    expect(deletedModel?.canJumpToSource).toBe(false);
    expect(deletedModel?.deleteTargets).toHaveLength(0);
    expect(deletedModel?.allCommitChecked).toBe(true);

    // Read-only view hides commit, discard, and delete actions completely.
    const readOnlyItems = collectVisibleSelectableItems(makeMultiRepoEntries(), {}, {}, true);
    const roModel = buildContextMenuModel([readOnlyItems[0]], () => false);
    expect(roModel?.commitTargets).toHaveLength(0);
    expect(roModel?.discardTargets).toHaveLength(0);
    expect(roModel?.deleteTargets).toHaveLength(0);
    expect(roModel?.canJumpToSource).toBe(true);
  });

  it("summarizes delete and discard confirmations with risk classification and multi-repo grouping", () => {
    const items = collectVisibleSelectableItems(makeMultiRepoEntries(), {}, {}, false);
    const trackedA = items.find((i) => i.key === "repo-a::src/a.ts")!;
    const partialA = items.find((i) => i.key === "repo-a::src/partial.ts")!;
    const untrackedA = items.find((i) => i.key === "repo-a::src/untracked-a.ts")!;
    const trackedB = items.find((i) => i.key === "repo-b::src/b.ts")!;

    const untrackedOnly = summarizeDeleteConfirmation([untrackedA], false);
    expect(untrackedOnly.riskKind).toBe("untracked_only");
    expect(untrackedOnly.showRepoGroups).toBe(false);

    const trackedOnly = summarizeDeleteConfirmation([trackedA], false);
    expect(trackedOnly.riskKind).toBe("tracked_only");

    const mixedMulti = summarizeDeleteConfirmation([trackedA, untrackedA, trackedB], true);
    expect(mixedMulti.riskKind).toBe("mixed");
    expect(mixedMulti.untrackedCount).toBe(1);
    expect(mixedMulti.trackedCount).toBe(2);
    expect(mixedMulti.showRepoGroups).toBe(true);
    expect(mixedMulti.groups.map((g) => g.repoName)).toEqual(["repo-a", "repo-b"]);
    expect(mixedMulti.groups[0].items).toHaveLength(2);
    expect(mixedMulti.groups[1].items).toHaveLength(1);

    const discardSummary = summarizeDiscardConfirmation([trackedA, partialA], false);
    expect(discardSummary.totalCount).toBe(2);
    expect(discardSummary.partialStagedCount).toBe(1);
    expect(discardSummary.showRepoGroups).toBe(false);
  });

  it("clamps floating menus inside viewport, navigates items, and respects Escape layering", () => {
    // Near bottom-right corner flips left & up inside viewport.
    expect(clampMenuPosition(780, 580, 200, 180, 800, 600)).toEqual({ left: 580, top: 400 });
    expect(clampMenuPosition(20, 30, 200, 180, 800, 600)).toEqual({ left: 20, top: 30 });

    expect(nextMenuItemIndex(-1, 4, "ArrowDown")).toBe(0);
    expect(nextMenuItemIndex(3, 4, "ArrowDown")).toBe(0);
    expect(nextMenuItemIndex(0, 4, "ArrowUp")).toBe(3);
    expect(nextMenuItemIndex(2, 4, "Home")).toBe(0);
    expect(nextMenuItemIndex(1, 4, "End")).toBe(3);
    expect(nextMenuItemIndex(1, 4, "Enter")).toBeNull();

    const makeRoot = (
      opts: {
        inert?: boolean;
        rectCount?: number;
        overlaysBySelector?: Record<string, Array<{ closest?: (s: string) => unknown; getClientRects?: () => { length: number } }>>;
        overlays?: Array<{ closest?: (s: string) => unknown; getClientRects?: () => { length: number } }>;
        activeElement?: unknown;
      } = {},
    ) => ({
      closest: (selector: string) => (selector === "[inert]" && opts.inert ? {} : null),
      getClientRects: () => ({ length: opts.rectCount ?? 1 }),
      ownerDocument: {
        querySelectorAll: (selector: string) => {
          if (opts.overlaysBySelector) {
            const matched: Array<{ closest?: (s: string) => unknown; getClientRects?: () => { length: number } }> = [];
            for (const [token, list] of Object.entries(opts.overlaysBySelector)) {
              if (selector.includes(token)) matched.push(...list);
            }
            return matched;
          }
          return opts.overlays ?? [];
        },
        activeElement: opts.activeElement ?? null,
      },
    });
    expect(shouldConsumeReviewEscape({ key: "Escape" }, makeRoot())).toBe(true);
    expect(shouldConsumeReviewEscape({ key: "Escape", isComposing: true }, makeRoot())).toBe(false);
    expect(shouldConsumeReviewEscape({ key: "Escape", defaultPrevented: true }, makeRoot())).toBe(false);
    expect(shouldConsumeReviewEscape({ key: "Escape" }, makeRoot({ inert: true }))).toBe(false);
    expect(shouldConsumeReviewEscape({ key: "Escape" }, makeRoot({ rectCount: 0 }))).toBe(false);
    expect(
      shouldConsumeReviewEscape({ key: "Escape" }, makeRoot({ overlays: [{ closest: () => null, getClientRects: () => ({ length: 1 }) }] })),
    ).toBe(false);
    expect(
      shouldConsumeReviewEscape({ key: "Escape" }, makeRoot({ overlays: [{ closest: () => ({}), getClientRects: () => ({ length: 1 }) }] })),
    ).toBe(true);
    // Hidden overlays (getClientRects().length === 0) must not block Escape.
    expect(
      shouldConsumeReviewEscape({ key: "Escape" }, makeRoot({ overlays: [{ closest: () => null, getClientRects: () => ({ length: 0 }) }] })),
    ).toBe(true);
    // Sidebar menu, Composer '+' menu, listbox, and non-modal dialogs block row-selection Escape.
    for (const token of ["[data-sidebar-menu]", ".mention-deck__menu", '[role="listbox"]', '[role="dialog"]']) {
      expect(REVIEW_ESCAPE_OVERLAY_SELECTOR).toContain(token);
      expect(
        shouldConsumeReviewEscape(
          { key: "Escape" },
          makeRoot({ overlaysBySelector: { [token]: [{ closest: () => null, getClientRects: () => ({ length: 1 }) }] } }),
          { overlaySelector: REVIEW_ESCAPE_OVERLAY_SELECTOR },
        ),
      ).toBe(false);
    }
    expect(
      shouldConsumeReviewEscape({ key: "Escape", target: { tagName: "INPUT" } }, makeRoot()),
    ).toBe(false);
  });
});
