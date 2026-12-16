import { describe, expect, it } from "vitest";
import { groupEntriesByProject, projectNameOf, resolveProjectLocation, resolveTopLevelProjectCwd, type Entry } from "../sidebar-order";

function makeEntry(key: string, cwd: string, time: number): Entry {
  return {
    key, cwd, time, title: key, projectName: projectNameOf(cwd), harness: "claude",
    sessionId: key, tabId: null, summary: null, status: "idle", live: false, pinned: false, archived: true,
  };
}

describe("worktree project resolution", () => {
  const registered = [{ path: "/p/custom-space", parentCwd: "/p/custom-root", name: "Custom" }];

  it("infers the Helm worktree convention for unregistered paths", () => {
    for (const cwd of ["/p/root/.worktree/topic", "/p/root/.worktree/topic/modules/lib"]) {
      expect(resolveProjectLocation(cwd, [])).toEqual({ projectCwd: "/p/root", spaceName: "topic" });
    }
  });

  it("leaves non-space paths unchanged", () => {
    for (const cwd of ["/p/topic", "/p/.worktrees/topic", "/p/.worktree", "/p/.worktree/.."]) {
      expect(resolveProjectLocation(cwd, [])).toEqual({ projectCwd: cwd, spaceName: undefined });
    }
  });

  it("prefers registrations and respects subpath boundaries", () => {
    expect(resolveProjectLocation("/p/custom-space", registered)).toEqual({
      projectCwd: "/p/custom-root",
      spaceName: "Custom",
    });
    expect(resolveProjectLocation("/p/custom-space/sub", registered).projectCwd).toBe("/p/custom-root");
    expect(resolveProjectLocation("/p/custom-space-2", registered).projectCwd).toBe("/p/custom-space-2");
  });

  it("groups registered, unregistered and parent entries under one project", () => {
    const spaces = [...registered, { path: "/p/root/.worktree/live", parentCwd: "/p/root" }];
    const parent = makeEntry("parent", "/p/root", 100);
    const live = makeEntry("live", "/p/root/.worktree/live", 300);
    const removed = makeEntry("removed", "/p/root/.worktree/gone/modules/lib", 200);
    const custom = makeEntry("custom", "/p/custom-space/sub", 50);
    const other = makeEntry("other", "/p/other/.worktree/gone", 10);
    const groups = groupEntriesByProject([parent, live, removed, custom, other], {
      sidebarSort: "recent",
      manualOrder: [],
      projectCwd: (cwd) => resolveTopLevelProjectCwd(cwd, spaces),
    });
    expect(groups.map((g) => [g.cwd, g.projectName])).toEqual([
      ["/p/root", "root"],
      ["/p/custom-root", "custom-root"],
      ["/p/other", "other"],
    ]);
    expect(groups[0].entries.map((e) => e.key)).toEqual(["live", "removed", "parent"]);
    expect(groups[0].entries[1]).toBe(removed);
    expect(removed.cwd).toBe("/p/root/.worktree/gone/modules/lib");
  });

  it("keeps groups separate without the project callback", () => {
    const groups = groupEntriesByProject(
      [makeEntry("a", "/p/root", 2), makeEntry("b", "/p/root/.worktree/gone", 1)],
      { sidebarSort: "recent", manualOrder: [] },
    );
    expect(groups.map((g) => g.cwd).sort()).toEqual(["/p/root", "/p/root/.worktree/gone"]);
  });

  it("dedupes project options across history and live paths", () => {
    const cwds = ["/p/root", "/p/root/.worktree/gone", "/p/custom-space", "/p/custom-root"];
    const roots = new Set(cwds.map((cwd) => resolveProjectLocation(cwd, registered).projectCwd));
    expect([...roots].sort()).toEqual(["/p/custom-root", "/p/root"]);
  });
});
