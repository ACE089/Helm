import { describe, expect, it } from "vitest";
import { moveRepoCard, orderRepoCards } from "./repo-order";

const cards = (...paths: string[]) => paths.map((relPath) => ({ repo: { relPath } }));

describe("Git repository card order", () => {
  it("preserves discovery order until the first move and leaves a single repo alone", () => {
    const initial = cards("b", "a");
    const single = cards(".");
    expect(orderRepoCards(initial)).toBe(initial);
    expect(orderRepoCards(single, ["a", "b"])).toBe(single);
  });

  it("keeps same-named repositories distinct when changed files alter scan order", () => {
    const scanned = cards("packages/web", "apps/web", "docs");
    expect(orderRepoCards(scanned, ["apps/web", "docs", "packages/web"]))
      .toEqual(cards("apps/web", "docs", "packages/web"));
    expect(scanned).toEqual(cards("packages/web", "apps/web", "docs"));
  });

  it("ignores removed repositories and appends newly discovered ones in scan order", () => {
    expect(orderRepoCards(cards("d", "b", "c", "a"), ["a", "gone", "b"]))
      .toEqual(cards("a", "b", "d", "c"));
  });

  it("moves up or down without displacing repositories hidden by filters", () => {
    const all = ["a", "b", "c", "d", "e"];
    const visible = ["a", "c", "d"];
    expect(moveRepoCard(all, visible, 2, 0)).toEqual(["d", "b", "a", "c", "e"]);
    expect(moveRepoCard(all, visible, 0, 2)).toEqual(["c", "b", "d", "a", "e"]);
  });

  it("supports session cards before a live snapshot is available", () => {
    expect(moveRepoCard([], ["a", "b"], 1, 0)).toEqual(["b", "a"]);
  });
});
