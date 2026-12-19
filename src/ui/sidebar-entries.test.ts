import { describe, expect, it } from "vitest";
import { collectProjectGroupEntries, summarizeGroupStatus } from "./sidebar-entries";
import type { EntryStatus } from "../sidebar-order";

const withStatus = (...statuses: EntryStatus[]) => statuses.map((status) => ({ status }));

describe("summarizeGroupStatus", () => {
  it("returns null when no entries are pending, error, or running", () => {
    expect(summarizeGroupStatus([])).toBeNull();
    expect(summarizeGroupStatus(withStatus("idle", "live", "unread"))).toBeNull();
  });

  it("prioritizes pending over error and running and counts only the winning status", () => {
    expect(
      summarizeGroupStatus(withStatus("running", "error", "pending", "running", "pending")),
    ).toEqual({ status: "pending", count: 2 });
  });

  it("prioritizes error over running when there are no pending entries", () => {
    expect(
      summarizeGroupStatus(withStatus("running", "error", "idle", "error", "error", "running")),
    ).toEqual({ status: "error", count: 3 });
  });

  it("returns running with its count when it is the highest active status", () => {
    expect(
      summarizeGroupStatus(withStatus("idle", "unread", "running", "live", "running")),
    ).toEqual({ status: "running", count: 2 });
  });
});

describe("collectProjectGroupEntries", () => {
  it("returns direct entries when a project has no worktree spaces", () => {
    const entries = [{ id: "a", status: "idle" as EntryStatus }];
    expect(collectProjectGroupEntries({ entries })).toEqual(entries);
    expect(collectProjectGroupEntries({ entries, spaces: [] })).toEqual(entries);
  });

  it("includes entries from all nested worktree spaces in the matching set", () => {
    const direct = [{ id: "main-1", status: "running" as EntryStatus }];
    const spaceA = [{ id: "wt-a-1", status: "pending" as EntryStatus }];
    const spaceB = [
      { id: "wt-b-1", status: "pending" as EntryStatus },
      { id: "wt-b-2", status: "error" as EntryStatus },
    ];
    const combined = collectProjectGroupEntries({
      entries: direct,
      spaces: [{ group: { entries: spaceA } }, { group: { entries: spaceB } }],
    });
    expect(combined.map((item) => item.id)).toEqual(["main-1", "wt-a-1", "wt-b-1", "wt-b-2"]);
    expect(summarizeGroupStatus(combined)).toEqual({ status: "pending", count: 2 });
  });
});
