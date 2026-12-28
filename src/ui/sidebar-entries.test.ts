import { describe, expect, it } from "vitest";
import type { TabState } from "../app-store";
import { createMockBridge } from "../bridge/mock";
import { formatSessionIdForCopy } from "../harness";
import { nextMenuItemIndex, shouldHandleSidebarMenuEscape } from "./Sidebar";
import {
  collectProjectGroupEntries,
  computeMenuPosition,
  disambiguateProjectParents,
  planProjectArchive,
  summarizeGroupStatus,
} from "./sidebar-entries";
import type { EntryStatus } from "../sidebar-order";

const withStatus = (...statuses: EntryStatus[]) => statuses.map((status) => ({ status }));

const makeTab = (id: string, sessionId: string | null, patch: Partial<TabState> = {}, chat: Partial<TabState["chat"]> = {}) =>
  ({ id, live: true, unread: false, lastError: false, queuedPrompts: [], injectedPrompts: [], ...patch,
    chat: { sessionId, status: "idle", items: [], pending: [], ...chat } }) as TabState;

describe("summarizeGroupStatus", () => {
  it("leaves idle groups quiet and keeps unread replies visible when collapsed", () => {
    expect(summarizeGroupStatus([])).toBeNull();
    expect(summarizeGroupStatus(withStatus("idle", "live"))).toBeNull();
    expect(summarizeGroupStatus(withStatus("idle", "unread"))).toEqual({ status: "unread", count: 1 });
  });

  it("shows a runtime mark only when the active sessions share one runtime", () => {
    const running = { status: "running", harness: "pi" } as const;
    expect(summarizeGroupStatus([running, running])).toEqual({ status: "running", count: 2, harness: "pi" });
    expect(summarizeGroupStatus([running, { ...running, harness: "codex" }])).toEqual({ status: "running", count: 2 });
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

describe("disambiguateProjectParents", () => {
  it("omits projects whose basenames are unique", () => {
    const hints = disambiguateProjectParents(["/work/alpha", "/work/beta"]);
    expect(hints.size).toBe(0);
  });

  it("returns shortest distinguishing parent segment for duplicate basenames", () => {
    const hints = disambiguateProjectParents([
      "/work/frontend/app",
      "/work/backend/app",
      "/work/docs",
    ]);
    expect(hints.get("/work/frontend/app")).toBe("frontend");
    expect(hints.get("/work/backend/app")).toBe("backend");
    expect(hints.has("/work/docs")).toBe(false);
  });

  it("expands parent depth when immediate parents also collide", () => {
    const hints = disambiguateProjectParents([
      "/org/team-a/web/app",
      "/org/team-b/web/app",
    ]);
    expect(hints.get("/org/team-a/web/app")).toBe("team-a/web");
    expect(hints.get("/org/team-b/web/app")).toBe("team-b/web");
  });
});

describe("computeMenuPosition", () => {
  it("places the menu below the anchor when there is room", () => {
    expect(
      computeMenuPosition(
        { top: 100, bottom: 120, left: 200, right: 220 },
        { width: 172, height: 180 },
        { width: 1200, height: 800 },
      ),
    ).toEqual({ top: 124, left: 48 });
  });

  it("flips the menu above the anchor near the bottom of the viewport", () => {
    expect(
      computeMenuPosition(
        { top: 720, bottom: 740, left: 200, right: 220 },
        { width: 172, height: 220 },
        { width: 1200, height: 800 },
      ),
    ).toEqual({ top: 496, left: 48 });
  });

  it("clamps safely inside tiny viewports and honors alignLeft for context menus", () => {
    expect(
      computeMenuPosition(
        { top: 180, bottom: 180, left: 1150, right: 1150 },
        { width: 172, height: 300 },
        { width: 1200, height: 240 },
        true,
      ),
    ).toEqual({ top: 8, left: 1020 });
  });
});

describe("nextMenuItemIndex", () => {
  it("focuses first item on ArrowDown and last item on ArrowUp when focus is on the menu container", () => {
    expect(nextMenuItemIndex(-1, 0, "ArrowDown")).toBeNull();
    expect(nextMenuItemIndex(-1, 0, "ArrowUp")).toBeNull();
    expect(nextMenuItemIndex(-1, 1, "ArrowDown")).toBe(0);
    expect(nextMenuItemIndex(-1, 1, "ArrowUp")).toBe(0);
    expect(nextMenuItemIndex(-1, 4, "ArrowDown")).toBe(0);
    expect(nextMenuItemIndex(-1, 4, "ArrowUp")).toBe(3);
  });

  it("wraps around cleanly for focused items and supports Home/End", () => {
    expect(nextMenuItemIndex(0, 1, "ArrowDown")).toBe(0);
    expect(nextMenuItemIndex(0, 1, "ArrowUp")).toBe(0);
    expect(nextMenuItemIndex(0, 4, "ArrowUp")).toBe(3);
    expect(nextMenuItemIndex(3, 4, "ArrowDown")).toBe(0);
    expect(nextMenuItemIndex(1, 4, "ArrowDown")).toBe(2);
    expect(nextMenuItemIndex(2, 4, "ArrowUp")).toBe(1);
    expect(nextMenuItemIndex(-1, 4, "Home")).toBe(0);
    expect(nextMenuItemIndex(-1, 4, "End")).toBe(3);
    expect(nextMenuItemIndex(1, 4, "Enter")).toBeNull();
  });
});

describe("shouldHandleSidebarMenuEscape", () => {
  const esc = (patch: Partial<KeyboardEvent> = {}) => ({
    key: "Escape",
    defaultPrevented: false,
    isComposing: false,
    keyCode: 27,
    ...patch,
  });
  const el = (inert: boolean) => ({ closest: (sel: string) => (inert && sel === "[inert]" ? {} : null) }) as unknown as Element;
  const doc = (dialogs: Element[]) => ({ querySelectorAll: () => dialogs }) as unknown as ParentNode;

  it("guards against defaultPrevented, IME, inert containers, and open modal dialogs", () => {
    expect(shouldHandleSidebarMenuEscape(esc(), el(false), doc([]))).toBe(true);
    expect(shouldHandleSidebarMenuEscape(esc({ defaultPrevented: true }), el(false), doc([]))).toBe(false);
    expect(shouldHandleSidebarMenuEscape(esc({ isComposing: true }), el(false), doc([]))).toBe(false);
    expect(shouldHandleSidebarMenuEscape(esc({ key: "ArrowDown" }), el(false), doc([]))).toBe(false);
    expect(shouldHandleSidebarMenuEscape(esc(), el(true), doc([]))).toBe(false);
    expect(shouldHandleSidebarMenuEscape(esc(), el(false), doc([el(false)]))).toBe(false);
    expect(shouldHandleSidebarMenuEscape(esc(), el(false), doc([el(true)]))).toBe(true);
  });
});

describe("formatSessionIdForCopy", () => {
  it("prefixes built-in harness session IDs with <runtime>-session:<id>", () => {
    expect(formatSessionIdForCopy("claude", "abc-123")).toBe("claude-session:abc-123");
    expect(formatSessionIdForCopy("codex", "00000000-0000-4000-8000-000000000001")).toBe(
      "codex-session:00000000-0000-4000-8000-000000000001",
    );
    expect(formatSessionIdForCopy("antigravity", "11111111-1111-4111-8111-111111111111")).toBe(
      "antigravity-session:11111111-1111-4111-8111-111111111111",
    );
    expect(formatSessionIdForCopy("kimi", "session_demo")).toBe("kimi-code-session:session_demo");
    expect(formatSessionIdForCopy("opencode", "ses_demo")).toBe("opencode-session:ses_demo");
    expect(formatSessionIdForCopy("pi", "pi-demo")).toBe("pi-session:pi-demo");
  });

  it("strips internal plugin namespace and ignores empty IDs", () => {
    expect(formatSessionIdForCopy("plugin.acme", "plugin.acme:native-9")).toBe("plugin.acme-session:native-9");
    expect(formatSessionIdForCopy("plugin.acme", "native-9")).toBe("plugin.acme-session:native-9");
    expect(formatSessionIdForCopy("codex", "   ")).toBe("");
  });
});

describe("mock resolveSessionPath", () => {
  it("resolves built-in paths and returns null for external plugins", async () => {
    const mock = createMockBridge("default");
    expect(await mock.resolveSessionPath!("claude", "abc", "/path/to/abc.jsonl")).toBe("/path/to/abc.jsonl");
    expect(await mock.resolveSessionPath!("codex", "demo-1", null)).toContain("rollout-");
    expect(await mock.resolveSessionPath!("antigravity", "demo-2", null)).toBe(
      "/Users/demo/.gemini/antigravity-cli/brain/demo-2",
    );
    expect(await mock.resolveSessionPath!("kimi", "session_1", null)).toBe(
      "/Users/demo/.kimi-code/sessions/wd_demo/session_1",
    );
    expect(await mock.resolveSessionPath!("pi", "pi-1", null)).toBe(
      "/Users/demo/.pi/agent/sessions/demo/pi-1.jsonl",
    );
    expect(await mock.resolveSessionPath!("plugin.acme", "native-1", null)).toBeNull();
  });
});
