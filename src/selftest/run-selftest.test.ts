import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createMockBridge } from "../bridge/mock";
import type { Bridge } from "../bridge/types";

const { reportInvoke } = vi.hoisted(() => ({
  reportInvoke: vi.fn(async (_command: string, _args: { json: string }) => undefined),
}));
const mockBridge = createMockBridge("guard-down");
const realMockList = mockBridge.acpListSessions.bind(mockBridge);
let installed = false;

vi.mock("@tauri-apps/api/core", () => ({ invoke: reportInvoke }));
vi.mock("../bridge", () => ({
  bridge: new Proxy({} as Bridge, {
    get(_target, property) {
      return mockBridge[property as keyof Bridge];
    },
  }),
}));

import { useApp } from "../app-store";
import { runSelfTest } from "./run-selftest";

beforeAll(async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("window", { location: { search: "" }, matchMedia: () => ({ matches: false }) });
  vi.stubGlobal("document", { visibilityState: "hidden", documentElement: { dataset: {} } });
  vi.spyOn(mockBridge, "harnessStatus").mockImplementation(async () => ({
    id: "antigravity", label: "Antigravity", installed, binPath: "/mock/agy", version: "1.5.21",
  }));
  vi.spyOn(mockBridge, "acpListSessions").mockImplementation(async () => {
    const tab = Object.values(useApp.getState().tabs).find((entry) => entry.harness === "antigravity" && entry.chat.sessionId);
    return tab ? [{ sessionId: tab.chat.sessionId!, cwd: tab.cwd, title: "Listed title", updatedAt: "2026-12-08T00:00:00Z" }] : [];
  });
  const prompt = mockBridge.acpPrompt.bind(mockBridge);
  vi.spyOn(mockBridge, "acpPrompt").mockImplementation(async (...args) => {
    await prompt(...args);
    installed = true;
  });
  await useApp.getState().boot();
  useApp.setState({ harnessStatuses: { antigravity: { id: "antigravity", label: "Antigravity", installed: true, binPath: "/mock/agy", version: "1.5.21" } } });
});

afterAll(() => {
  vi.unstubAllGlobals();
});

it("reports an ACP permission, listing and reopened history through the store", async () => {
  await runSelfTest({ cwd: "/Users/demo/app", prompt: "please edit file", harness: "antigravity", timeoutMs: 5000, reopen: true, extras: [], sidePrompt: "question" });
  expect(reportInvoke).toHaveBeenCalledTimes(1);
  expect(reportInvoke.mock.calls[0][0]).toBe("selftest_report");
  const report = JSON.parse((reportInvoke.mock.calls[0][1] as { json: string }).json);
  expect(report).toMatchObject({
    ok: true,
    harness: "antigravity",
    permissionsAnswered: 1,
    acpCommands: 3,
    contextUsage: { inputTokens: 12480, contextWindow: 1048576 },
    listedTitle: "Listed title",
    listedCwd: "/Users/demo/app",
    turnEnd: { isError: false, interrupted: false, inputTokens: 100, outputTokens: 45 },
    toolStatuses: [{ name: "Write", status: "done" }],
    reopened: { status: "idle", userTexts: ["please edit file"] },
    notices: [],
  });
  expect(report.acpConfigOptions.map((option: { id: string }) => option.id)).toEqual(["model", "thought_level", "mode"]);
  expect(report.reopened.sessionId).toBe(report.sessionId);
  expect(report.reopenError).toBeUndefined();
  expect(useApp.getState().settings.defaultHarness).toBe("recent");
  const reopenedId = useApp.getState().activeTabId!;
  await useApp.getState().stopProcess(reopenedId);
}, 10_000);

it("keeps the first result successful and reports a failure to reopen", async () => {
  reportInvoke.mockClear();
  installed = false;
  useApp.setState({ harnessStatuses: {} });
  const start = mockBridge.acpStart.bind(mockBridge);
  const startSpy = vi.spyOn(mockBridge, "acpStart").mockImplementation(async (args) => {
    if (args.resumeSessionId) throw new Error("forced resume failure");
    await start(args);
    useApp.setState((state) => ({
      sessions: [...state.sessions, {
        id: `agy-${args.tabId}`, path: "", cwd: args.cwd, projectName: "app",
        title: "Listed title", modifiedAtMs: 1, harness: "antigravity",
      }],
    }));
  });
  await runSelfTest({ cwd: "/Users/demo/app", prompt: "hello", harness: "antigravity", timeoutMs: 5000, reopen: true, extras: [], sidePrompt: "question" });
  const report = JSON.parse(reportInvoke.mock.calls[0][1].json);
  expect(report.ok).toBe(true);
  expect(report.turnEnd.isError).toBe(false);
  expect(report.reopenError).toContain("forced resume failure");
  expect(report.reopened).toBeUndefined();
  startSpy.mockRestore();
}, 10_000);

it("runs usage, side chat, fork and deletion extras with the mock bridge", async () => {
  reportInvoke.mockClear();
  useApp.setState({ tabs: {}, sideChats: {}, rightPanels: {}, activeTabId: null });
  vi.mocked(mockBridge.acpListSessions).mockImplementation(realMockList);
  await runSelfTest({ cwd: "/Users/demo/app", prompt: "hello", harness: "antigravity",
    timeoutMs: 10_000, reopen: false, extras: ["usage", "sidechat", "fork", "delete"], sidePrompt: "question" });
  const report = JSON.parse(reportInvoke.mock.calls[0][1].json);
  expect(report.ok).toBe(true);
  expect(report.extras.usage).toMatchObject({ ok: true, windows: expect.any(Array), error: null });
  expect(report.extras.sidechat).toMatchObject({ ok: true, recordedInMeta: true, listedInSidebar: false,
    closed: true, stillListedByAgent: false });
  expect(report.extras.sidechat.mainItemCountAfter).toBe(report.extras.sidechat.mainItemCount);
  expect(report.extras.fork).toMatchObject({ ok: true, differsFromSource: true, userTexts: ["hello"] });
  expect(report.extras.delete).toEqual({ ok: true, deleted: true, stillListedByAgent: false });
}, 15_000);

it("records a failed extra without stopping subsequent extras", async () => {
  reportInvoke.mockClear();
  useApp.setState({ tabs: {}, sideChats: {}, rightPanels: {}, activeTabId: null, harnessUsage: {} });
  const usage = vi.spyOn(mockBridge, "harnessUsage").mockRejectedValueOnce(new Error("quota offline"));
  await runSelfTest({ cwd: "/Users/demo/app", prompt: "hello again", harness: "antigravity",
    timeoutMs: 10_000, reopen: false, extras: ["usage", "fork", "delete"], sidePrompt: "question" });
  const report = JSON.parse(reportInvoke.mock.calls[0][1].json);
  expect(report.ok).toBe(true);
  expect(report.extras.usage).toMatchObject({ ok: false, error: "quota offline" });
  expect(report.extras.fork.ok).toBe(true);
  expect(report.extras.delete.ok).toBe(true);
  usage.mockRestore();
}, 15_000);

it("does not reopen a session whose old process has not exited", async () => {
  reportInvoke.mockClear();
  useApp.setState({ tabs: {}, sideChats: {}, rightPanels: {}, activeTabId: null });
  const originalStart = mockBridge.acpStart.bind(mockBridge);
  const start = vi.spyOn(mockBridge, "acpStart").mockImplementation(async (args) => {
    await originalStart(args);
    useApp.setState((state) => ({
      sessions: [...state.sessions, {
        id: `agy-${args.tabId}`, path: "", cwd: args.cwd, projectName: "app",
        title: "Listed title", modifiedAtMs: 1, harness: "antigravity",
      }],
    }));
  });
  const stop = vi.spyOn(mockBridge, "acpStopWait").mockResolvedValueOnce(false);
  await runSelfTest({ cwd: "/Users/demo/app", prompt: "hello", harness: "antigravity",
    timeoutMs: 5000, reopen: true, extras: [], sidePrompt: "question" });
  const report = JSON.parse(reportInvoke.mock.calls[0][1].json);
  expect(report.ok).toBe(true);
  expect(report.reopenError).toBe("session is still exiting");
  expect(report.reopened).toBeUndefined();
  expect(Object.values(useApp.getState().tabs).some((tab) => tab.chat.sessionId === report.sessionId)).toBe(true);
  start.mockRestore();
  stop.mockRestore();
  await useApp.getState().stopProcess(useApp.getState().activeTabId!);
}, 10_000);
