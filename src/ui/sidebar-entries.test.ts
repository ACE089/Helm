import { describe, expect, it } from "vitest";
import type { TabState } from "../app-store";
import { collectProjectGroupEntries, planProjectArchive, summarizeGroupStatus } from "./sidebar-entries";
import type { EntryStatus } from "../sidebar-order";

const withStatus = (...statuses: EntryStatus[]) => statuses.map((status) => ({ status }));

const makeTab = (id: string, sessionId: string | null, patch: Partial<TabState> = {}, chat: Partial<TabState["chat"]> = {}) =>
  ({ id, live: true, unread: false, lastError: false, queuedPrompts: [], injectedPrompts: [], ...patch,
    chat: { sessionId, status: "idle", items: [], pending: [], ...chat } }) as TabState;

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

describe("planProjectArchive", () => {
  it("separates busy tabs from idle/live-idle tabs and deduplicates keys", () => {
    const cases: Array<[string, Partial<TabState>, Partial<TabState["chat"]>]> = [
      ["live-idle", { live: true }, {}],
      ["exited", { live: false }, { status: "exited" }],
      ["error", { lastError: true }, {}],
      ["unread", { unread: true }, {}],
      ["queued", { queuedPrompts: ["later"] }, {}],
      ["running", {}, { status: "running" }],
      ["starting", {}, { status: "starting" }],
      ["pending", {}, { pending: [{ requestId: "r1" } as TabState["chat"]["pending"][number]] }],
      ["prompt", { startingPrompt: "go" }, {}],
      ["injected", { injectedPrompts: ["ping"] }, {}],
    ];
    const tabs = Object.fromEntries(cases.map(([n, p, c]) => [`t-${n}`, makeTab(`t-${n}`, `s-${n}`, p, c)]));
    const entries = [
      { key: "s-no-tab", tabId: null },
      ...cases.map(([n]) => ({ key: `s-${n}`, tabId: `t-${n}` })),
      { key: "s-live-idle", tabId: "t-live-idle" },
    ];
    expect(planProjectArchive(entries, tabs)).toEqual({
      idleKeys: ["s-no-tab", "s-live-idle", "s-exited", "s-error", "s-unread", "s-queued"],
      busyCount: 5,
    });
  });

  it("handles all-busy and all-idle projects", () => {
    expect(planProjectArchive([{ key: "s-1", tabId: "t-1" }], { "t-1": makeTab("t-1", "s-1", {}, { status: "running" }) })).toEqual({ idleKeys: [], busyCount: 1 });
    expect(planProjectArchive([{ key: "s-2", tabId: "t-2" }], { "t-2": makeTab("t-2", "s-2") })).toEqual({ idleKeys: ["s-2"], busyCount: 0 });
  });
});
