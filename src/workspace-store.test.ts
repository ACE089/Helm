import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionSummary } from "./bridge/types";

const { deleteSession, acpDeleteSessions } = vi.hoisted(() => ({
  deleteSession: vi.fn(async (_id: string) => true),
  acpDeleteSessions: vi.fn(async (_harness: string, _ids: string[]) => 1),
}));
vi.mock("./bridge", () => ({ bridge: { deleteSession, acpDeleteSessions } }));

import { useApp, type TabState } from "./app-store";
import { codexIds, linkCodex } from "./codex";
import { draftSessionKey, saveMainDraft, saveSideChatDraft } from "./persistence";
import type { ScheduledMessage } from "./schedule";
import { DEFAULT_SETTINGS, DEFAULT_WORKSPACE_META, loadWorkspaceMeta } from "./settings";

const session = (id: string, harness: SessionSummary["harness"]): SessionSummary => ({
  id, harness, path: "", cwd: "/project", projectName: "project", title: id, modifiedAtMs: 1,
});

beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  deleteSession.mockReset().mockResolvedValue(true);
  acpDeleteSessions.mockReset().mockResolvedValue(1);
  linkCodex(["codex-1"]);
  useApp.setState((state) => ({
    workspace: { ...state.workspace, archivedIds: ["claude-1", "codex-1", "agy-1"] },
    sessions: [session("claude-1", "claude"), session("codex-1", "codex"), session("agy-1", "antigravity")],
    tabs: {}, activeTabId: null, toast: null,
  }));
});

afterEach(() => {
  useApp.getState().dismissToast();
  vi.unstubAllGlobals();
});

describe("bulk archived-session deletion", () => {
  it("deletes Claude, Codex, and Antigravity sessions using their respective bridges", async () => {
    expect(await useApp.getState().deleteAllArchivedSessions()).toBe(3);
    expect(deleteSession).toHaveBeenCalledExactlyOnceWith("claude-1");
    expect(acpDeleteSessions).toHaveBeenCalledWith("codex", ["codex-1"]);
    expect(acpDeleteSessions).toHaveBeenCalledWith("antigravity", ["agy-1"]);
    expect(codexIds()).toEqual([]);
    expect(useApp.getState().workspace.archivedIds).toEqual([]);
    expect(useApp.getState().toast?.text).toBe("已删除 3 个已归档会话");
  });

  it("keeps unknown sessions and reports failures without misidentifying their harness", async () => {
    useApp.setState((state) => ({ workspace: { ...state.workspace, archivedIds: ["claude-1", "codex-1", "agy-1", "unknown"] } }));
    deleteSession.mockRejectedValueOnce(new Error("delete failed"));
    expect(await useApp.getState().deleteAllArchivedSessions()).toBe(2);
    expect(useApp.getState().workspace.archivedIds).toEqual(["claude-1", "unknown"]);
    expect(useApp.getState().toast?.text).toBe("已删除 2 个已归档会话，1 个删除失败");
  });
});

it("clamps sidebar width updates and ignores non-finite values", () => {
  useApp.getState().setSidebarWidth(900);
  expect(useApp.getState().workspace.sidebarWidth).toBe(480);
  useApp.getState().setSidebarWidth(100);
  expect(useApp.getState().workspace.sidebarWidth).toBe(220);
  useApp.getState().setSidebarWidth(Number.NaN);
  expect(useApp.getState().workspace.sidebarWidth).toBe(220);
});

it("persists grouped sidebar navigation style across layout switches", () => {
  expect(loadWorkspaceMeta().sidebarNavStyle).toBe("inline");
  useApp.getState().setSidebarNavStyle("rail");
  expect(useApp.getState().workspace.sidebarNavStyle).toBe("rail");
  expect(loadWorkspaceMeta().sidebarNavStyle).toBe("rail");

  useApp.getState().setSidebarView("cards");
  expect(loadWorkspaceMeta().sidebarNavStyle).toBe("rail");
  useApp.getState().setSidebarView("grouped");
  expect(useApp.getState().workspace.sidebarNavStyle).toBe("rail");

  useApp.getState().setSidebarNavStyle("inline");
  expect(loadWorkspaceMeta().sidebarNavStyle).toBe("inline");
});

describe("archiveSessions", () => {
  const tabFor = (base: TabState, id: string, sessionId: string, patch: Partial<TabState> = {}, chat: Partial<TabState["chat"]> = {}): TabState => ({
    ...base, id, cwd: "/project", live: true, ...patch,
    chat: { ...base.chat, cwd: "/project", sessionId, status: "idle", pending: [], ...chat },
  });

  describe("automatic archiving by inactivity", () => {
    const day = 86_400_000;
    const now = 100 * day;
    const cutoff = now - 7 * day;
    const settings = { ...DEFAULT_SETTINGS, autoArchiveEnabled: true, autoArchiveDays: 7 };
    const old = (key: string) => ({ ...session(key, "claude"), modifiedAtMs: cutoff - 1 });
    const check = (plans: ScheduledMessage[] = []) => useApp.getState().archiveInactiveSessions(plans);

    beforeEach(() => {
      vi.spyOn(Date, "now").mockReturnValue(now);
      useApp.setState({ booted: true, settings, settingsOpen: false, workspace: DEFAULT_WORKSPACE_META });
    });

    afterEach(() => {
      vi.restoreAllMocks();
      useApp.setState(useApp.getInitialState(), true);
    });

    it("waits for startup and the final settings, then archives across projects and filters without deleting history", () => {
      const sessions = [
        old("old"), { ...old("hidden"), cwd: "/other", harness: "codex" as const },
        { ...old("boundary"), modifiedAtMs: cutoff }, { ...old("unknown"), modifiedAtMs: 0 },
        { ...old("recent"), modifiedAtMs: now },
      ];
      useApp.setState({
        sessions, booted: false,
        workspace: { ...DEFAULT_WORKSPACE_META, sidebarCollapsed: true, sidebarView: "cards",
          sidebarHarnessFilter: "claude", archivedIds: ["previous"] },
        sidebarProject: "/project",
      });
      check();
      useApp.setState({ booted: true, settings: DEFAULT_SETTINGS });
      check();
      useApp.setState({ settings, settingsOpen: true });
      check();
      expect(useApp.getState().workspace.archivedIds).toEqual(["previous"]);
      useApp.setState({ settingsOpen: false });
      const write = vi.spyOn(localStorage, "setItem");
      check();
      check();
      expect(write).toHaveBeenCalledTimes(1);
      expect(loadWorkspaceMeta().archivedIds).toEqual(["previous", "old", "hidden"]);
      expect(useApp.getState().sessions).toBe(sessions);
      expect(deleteSession).not.toHaveBeenCalled();
      expect(acpDeleteSessions).not.toHaveBeenCalled();
    });

    it("protects active, pinned, actionable, scheduled and drafted sessions and uses the latest real activity", () => {
      const tab = (id: string, patch: Partial<TabState> = {}, chat: Partial<TabState["chat"]> = {}) =>
        tabFor(useApp.getState().welcomeTab, id, id, { updatedAt: cutoff - 1, ...patch }, chat);
      const tabs = [
        tab("selected"), tab("unread", { unread: true }), tab("error", { lastError: true }),
        tab("queue", { queuedPrompts: ["later"] }), tab("busy", {}, { status: "running" }),
        tab("pending", {}, { pending: [{ requestId: "r1" } as TabState["chat"]["pending"][number]] }),
        tab("updated", { updatedAt: now }), tab("finished", { task: { finished: now } }),
        tab("draft", { draft: "in progress" }), tab("idle", { lastActiveAt: now }),
      ];
      useApp.setState({
        sessions: [...tabs.map(t => t.id), "pinned", "scheduled", "saved", "side"].map(old),
        workspace: { ...DEFAULT_WORKSPACE_META, pinnedIds: ["pinned"] },
        tabs: Object.fromEntries(tabs.map(t => [t.id, t])), activeTabId: "selected",
      });
      saveMainDraft(draftSessionKey("claude", "saved"), { draft: "unsent" });
      saveSideChatDraft(draftSessionKey("claude", "side"), "thread", { draft: "unsent" });
      check([{ status: "active", target: { kind: "session", sessionId: "scheduled" } } as ScheduledMessage]);
      expect(useApp.getState().workspace.archivedIds).toEqual(["idle"]);
      expect(useApp.getState().tabs.unread.unread).toBe(true);
      expect(useApp.getState().tabs.error.lastError).toBe(true);
    });

    it("starts a fresh interval after unarchiving, including after a reload", () => {
      useApp.setState({ sessions: [old("restored")] });
      check();
      expect(useApp.getState().workspace.archivedIds).toEqual(["restored"]);
      useApp.getState().toggleArchive("restored");
      useApp.setState({ workspace: loadWorkspaceMeta() });
      vi.mocked(Date.now).mockReturnValue(now + 7 * day);
      check();
      expect(useApp.getState().workspace.archivedIds).toEqual([]);
      vi.mocked(Date.now).mockReturnValue(now + 7 * day + 1);
      check();
      expect(useApp.getState().workspace.archivedIds).toEqual(["restored"]);
    });

    it("keeps new arrivals out of a pending clear-archive confirmation", async () => {
      useApp.setState({
        sessions: [old("confirmed"), old("later")],
        workspace: { ...DEFAULT_WORKSPACE_META, archivedIds: ["confirmed"] },
      });
      const confirmed = useApp.getState().workspace.archivedIds;
      check();
      expect(await useApp.getState().deleteAllArchivedSessions(confirmed)).toBe(1);
      expect(deleteSession).toHaveBeenCalledExactlyOnceWith("confirmed");
      expect(useApp.getState().workspace.archivedIds).toEqual(["later"]);
    });
  });

  it("archives idle and live-idle sessions in one write and stays idempotent", () => {
    const setItem = vi.spyOn(localStorage, "setItem");
    const listener = vi.fn();
    const unsubscribe = useApp.subscribe(listener);
    try {
      useApp.setState((s) => ({
        sessions: [session("s-plain", "claude"), session("s-live-idle", "codex")],
        tabs: { "tab-idle": tabFor(s.welcomeTab, "tab-idle", "s-live-idle") },
        workspace: { ...s.workspace, archivedIds: ["s-existing"], pinnedIds: [], sessionAliases: { "s-live-idle": "keep" } },
      }));
      setItem.mockClear();
      listener.mockClear();

      useApp.getState().archiveSessions(["s-existing", "s-plain", "s-plain", "s-live-idle", ""]);
      expect(setItem).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(useApp.getState().workspace.archivedIds).toEqual(["s-existing", "s-plain", "s-live-idle"]);
      expect(useApp.getState().workspace.sessionAliases).toEqual({ "s-live-idle": "keep" });
      expect(useApp.getState().tabs["tab-idle"].live).toBe(true);

      useApp.getState().archiveSessions(["s-plain", "s-live-idle"]);
      useApp.getState().archiveSessions([]);
      expect(setItem).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
      setItem.mockRestore();
    }
  });

  it("re-checks busy, pinned, removed, and archived sessions without expanding scope", () => {
    useApp.setState((s) => ({
      sessions: ["s-ok", "s-busy", "s-pending", "s-starting", "s-pinned", "s-archived", "s-outside"].map((id) => session(id, "claude")),
      tabs: {
        "t-run": tabFor(s.welcomeTab, "t-run", "s-busy", {}, { status: "running" }),
        "t-pend": tabFor(s.welcomeTab, "t-pend", "s-pending", {}, { pending: [{ requestId: "r1" } as TabState["chat"]["pending"][number]] }),
        "t-start": tabFor(s.welcomeTab, "t-start", "s-starting", { startingPrompt: "hello" }),
      },
      workspace: { ...s.workspace, archivedIds: ["s-archived"], pinnedIds: ["s-pinned"] },
    }));

    useApp.getState().archiveSessions(["s-ok", "s-busy", "s-pending", "s-starting", "s-pinned", "s-archived", "s-removed"]);
    expect(useApp.getState().workspace.archivedIds).toEqual(["s-archived", "s-ok"]);
  });
});
