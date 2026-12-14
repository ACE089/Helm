import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionSummary } from "./bridge/types";

const { deleteSession, acpDeleteSessions } = vi.hoisted(() => ({
  deleteSession: vi.fn(async (_id: string) => true),
  acpDeleteSessions: vi.fn(async (_harness: string, _ids: string[]) => 1),
}));
vi.mock("./bridge", () => ({ bridge: { deleteSession, acpDeleteSessions } }));

import { useApp } from "./app-store";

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
  useApp.setState((state) => ({
    workspace: { ...state.workspace, archivedIds: ["claude-1", "agy-1"] },
    sessions: [session("claude-1", "claude"), session("agy-1", "antigravity")],
    tabs: {}, activeTabId: null, toast: null,
  }));
});

afterEach(() => {
  useApp.getState().dismissToast();
  vi.unstubAllGlobals();
});

describe("bulk archived-session deletion", () => {
  it("deletes Claude and Antigravity sessions using their respective bridges", async () => {
    expect(await useApp.getState().deleteAllArchivedSessions()).toBe(2);
    expect(deleteSession).toHaveBeenCalledExactlyOnceWith("claude-1");
    expect(acpDeleteSessions).toHaveBeenCalledExactlyOnceWith("antigravity", ["agy-1"]);
    expect(useApp.getState().workspace.archivedIds).toEqual([]);
    expect(useApp.getState().toast?.text).toBe("已删除 2 个已归档会话");
  });

  it("keeps unknown sessions and reports failures without misidentifying their harness", async () => {
    useApp.setState((state) => ({ workspace: { ...state.workspace, archivedIds: ["claude-1", "agy-1", "unknown"] } }));
    deleteSession.mockRejectedValueOnce(new Error("delete failed"));
    expect(await useApp.getState().deleteAllArchivedSessions()).toBe(1);
    expect(useApp.getState().workspace.archivedIds).toEqual(["claude-1", "unknown"]);
    expect(useApp.getState().toast?.text).toBe("已删除 1 个已归档会话，1 个删除失败");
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
