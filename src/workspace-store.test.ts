import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionSummary } from "./bridge/types";

const { deleteSession, acpDeleteSessions } = vi.hoisted(() => ({
  deleteSession: vi.fn(async (_id: string) => true),
  acpDeleteSessions: vi.fn(async (_harness: string, _ids: string[]) => 1),
}));
vi.mock("./bridge", () => ({ bridge: { deleteSession, acpDeleteSessions } }));

import { useApp, type TabState } from "./app-store";
import { codexIds, linkCodex } from "./codex";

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

describe("archiveSessions", () => {
  const tabFor = (base: TabState, id: string, sessionId: string, patch: Partial<TabState> = {}, chat: Partial<TabState["chat"]> = {}): TabState => ({
    ...base, id, cwd: "/project", live: true, ...patch,
    chat: { ...base.chat, cwd: "/project", sessionId, status: "idle", pending: [], ...chat },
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
