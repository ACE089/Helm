import { describe, expect, it } from "vitest";
import {
  computeMinimalRevealDelta,
  findLatestVisibleTarget,
  reorderInlineExpanded,
  reviewFileKey,
  syncWidthChange,
  type ReviewTarget,
  type VisibleTreeRepo,
} from "./review-pane-sync";

const repo = (
  relPath: string,
  files: Array<{ path: string; status?: string; staged?: boolean }>,
): VisibleTreeRepo => ({
  repo: { relPath },
  visibleFiles: files.map((f) => ({
    path: f.path,
    file: { status: f.status ?? "modified", staged: f.staged ?? false },
  })),
});

const sync = (overrides: Partial<Parameters<typeof syncWidthChange>[0]>) =>
  syncWidthChange({
    isWide: true,
    selected: null,
    selectedExists: false,
    inlineExpandedOrder: [],
    suppressAutoPromote: false,
    repoEntries: [repo(".", [{ path: "a.ts" }, { path: "b.ts" }, { path: "c.ts" }])],
    collapsedRepos: {},
    collapsedUntrackedRepos: {},
    ...overrides,
  });

describe("review-pane-sync", () => {
  it("promotes inline preview on narrow->wide and continues it on wide->narrow with revealKey", () => {
    const wide = sync({ isWide: true, inlineExpandedOrder: [".::a.ts"] });
    expect(wide).toEqual({
      selected: { repoRelPath: ".", filePath: "a.ts", staged: false },
      focused: { repoRelPath: ".", filePath: "a.ts", staged: false },
      revealKey: ".::a.ts",
    });

    const narrow = sync({
      isWide: false,
      selected: wide!.selected!,
      selectedExists: true,
      inlineExpandedOrder: [".::a.ts"],
    });
    expect(narrow).toEqual({
      inlineExpandedOrder: [".::a.ts"],
      selected: null,
      focused: { repoRelPath: ".", filePath: "a.ts", staged: false },
      revealKey: ".::a.ts",
    });
  });

  it("picks the most recent visible file across multi-repo same-name, collapsed, untracked, and conflicted items", () => {
    const entries = [
      repo("repo-a", [{ path: "src/index.ts" }]),
      repo("repo-b", [
        { path: "src/index.ts" },
        { path: "src/new.ts", status: "untracked" },
        { path: "src/conflict.ts", status: "conflicted" },
      ]),
    ];
    const order = [
      reviewFileKey("repo-a", "src/index.ts"),
      reviewFileKey("repo-b", "src/index.ts"),
      reviewFileKey("repo-b", "src/new.ts"),
      reviewFileKey("repo-b", "src/conflict.ts"),
    ];

    // Skips conflicted -> picks untracked (most recent visible).
    expect(findLatestVisibleTarget(order, entries, {}, {})).toEqual({
      repoRelPath: "repo-b",
      filePath: "src/new.ts",
      staged: false,
    });
    // Collapsed untracked -> falls back to repo-b/src/index.ts.
    expect(findLatestVisibleTarget(order, entries, {}, { "repo-b": true })).toEqual({
      repoRelPath: "repo-b",
      filePath: "src/index.ts",
      staged: false,
    });
    // Collapsed repo-b in multi-repo -> falls back to repo-a/src/index.ts.
    expect(findLatestVisibleTarget(order, entries, { "repo-b": true }, {})).toEqual({
      repoRelPath: "repo-a",
      filePath: "src/index.ts",
      staged: false,
    });
    // Single repo ignores collapsedRepos.
    expect(
      findLatestVisibleTarget(["repo-a::src/index.ts"], [entries[0]], { "repo-a": true }, {}),
    ).toEqual({ repoRelPath: "repo-a", filePath: "src/index.ts", staged: false });
  });

  it("preserves staged flag for staged-only files and supports snapshot entries", () => {
    const entries = [
      repo(".", [{ path: "staged.ts", staged: true }]),
      repo("apps/web", [{ path: "page.tsx", staged: false }]),
    ];
    expect(
      sync({ isWide: true, repoEntries: entries, inlineExpandedOrder: [".::staged.ts"] })?.selected,
    ).toEqual({ repoRelPath: ".", filePath: "staged.ts", staged: true });

    expect(
      sync({ isWide: true, repoEntries: entries, inlineExpandedOrder: ["apps/web::page.tsx"] })
        ?.selected,
    ).toEqual({ repoRelPath: "apps/web", filePath: "page.tsx", staged: false });
  });

  it("handles wide switching, preserving other expanded items and ordering active file last", () => {
    // Narrow opened repo-2 then repo-1 -> wide switched to repo-2 -> narrow keeps both and reveals repo-2.
    const narrow = sync({
      isWide: false,
      selected: { repoRelPath: "repo-2", filePath: "b.ts", staged: false },
      selectedExists: true,
      inlineExpandedOrder: ["repo-2::b.ts", "repo-1::a.ts"],
    });
    expect(narrow).toEqual({
      inlineExpandedOrder: ["repo-1::a.ts", "repo-2::b.ts"],
      selected: null,
      focused: { repoRelPath: "repo-2", filePath: "b.ts", staged: false },
      revealKey: "repo-2::b.ts",
    });

    // Direct wide click with no prior inline items expands it on narrow.
    expect(
      sync({
        isWide: false,
        selected: { repoRelPath: ".", filePath: "c.ts", staged: false },
        selectedExists: true,
        inlineExpandedOrder: [],
      }),
    ).toMatchObject({ inlineExpandedOrder: [".::c.ts"], selected: null, revealKey: ".::c.ts" });
  });

  it("keeps narrow standalone diffs across resizes and respects collapse-all / manual-close suppression", () => {
    const standalone: ReviewTarget = {
      repoRelPath: ".",
      filePath: "b.ts",
      staged: false,
      standalone: true,
    };

    // Standalone narrow->wide reveals row in left list without changing selection; wide->narrow stays standalone.
    expect(sync({ isWide: true, selected: standalone, selectedExists: true })).toEqual({
      revealKey: ".::b.ts",
    });
    expect(sync({ isWide: false, selected: standalone, selectedExists: true })).toBeNull();

    // All collapsed or suppressed after wide manual close -> never reopens.
    expect(
      sync({ isWide: true, inlineExpandedOrder: reorderInlineExpanded([".::a.ts"], ".::a.ts", false) }),
    ).toBeNull();
    expect(
      sync({ isWide: true, inlineExpandedOrder: [".::a.ts"], suppressAutoPromote: true }),
    ).toBeNull();
  });

  it("clears vanished selections safely without re-adding them to inline expansions", () => {
    const stale: ReviewTarget = { repoRelPath: ".", filePath: "gone.ts", staged: false };
    expect(
      sync({ isWide: false, selected: stale, selectedExists: false, inlineExpandedOrder: [".::a.ts"] }),
    ).toEqual({ selected: null });
    expect(
      sync({ isWide: true, selected: stale, selectedExists: false, inlineExpandedOrder: [".::a.ts"] }),
    ).toMatchObject({ selected: { repoRelPath: ".", filePath: "a.ts", staged: false } });
    expect(
      sync({
        isWide: true,
        selected: stale,
        selectedExists: false,
        inlineExpandedOrder: [".::a.ts"],
        suppressAutoPromote: true,
      }),
    ).toEqual({ selected: null });
  });

  it("computes minimal scroll delta for offscreen rows, async preview growth, and oversized previews", () => {
    // Already visible -> no scroll.
    expect(
      computeMinimalRevealDelta({ containerTop: 100, containerHeight: 500, rowTop: 140, itemBottom: 420 }),
    ).toBe(0);

    // Pushed below viewport by earlier expanded preview (e.g. rowTop=761) -> scrolls minimally to show row + preview.
    expect(
      computeMinimalRevealDelta({ containerTop: 100, containerHeight: 500, rowTop: 761, itemBottom: 980 }),
    ).toBe(380);

    // Earlier preview grows asynchronously by +200px after initial scroll -> re-adjusts by +200px.
    expect(
      computeMinimalRevealDelta({ containerTop: 100, containerHeight: 500, rowTop: 581, itemBottom: 800 }),
    ).toBe(200);

    // Oversized card taller than viewport -> caps scroll so row header stays pinned at top edge.
    expect(
      computeMinimalRevealDelta({ containerTop: 100, containerHeight: 500, rowTop: 340, itemBottom: 1040 }),
    ).toBe(240);

    // Row above viewport -> scrolls minimally upward to top edge.
    expect(
      computeMinimalRevealDelta({ containerTop: 100, containerHeight: 500, rowTop: 60, itemBottom: 300 }),
    ).toBe(-40);
  });
});
