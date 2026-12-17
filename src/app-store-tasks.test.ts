import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useApp } from "./app-store";
import { createMockBridge } from "./bridge/mock";
import { createChatState } from "./chat/reducer";

const bridge = vi.hoisted(() => ({})) as ReturnType<typeof createMockBridge>;
vi.mock("./bridge", () => ({ bridge }));
Object.assign(bridge, createMockBridge("default"));

const shell = { id: "dev", command: "pnpm dev", startedAt: 1000, backgrounded: true };

beforeEach(() => {
  const tab = { ...useApp.getState().welcomeTab, id: "main", chat: createChatState({ shellTasks: [shell] }) };
  useApp.setState({ tabs: { main: tab }, rightPanels: {}, sideChats: {}, activeTabId: "main", harnessUsage: {}, booted: true });
});
afterEach(() => vi.restoreAllMocks());

it("opens background commands in one workbench tab", () => {
  useApp.getState().openShellTask("main", "dev");
  useApp.getState().openShellTask("main", "other");
  const panel = useApp.getState().rightPanels.main;
  expect(panel.open).toBe(true);
  expect(panel.tabs.filter((tab) => tab.kind === "tasks")).toMatchObject([{ shellTask: { id: "other" } }]);
});

it("moves a stopped command to the finished list and keeps it running when stopping fails", async () => {
  const stop = vi.fn().mockRejectedValueOnce(new Error("busy")).mockResolvedValue({});
  bridge.shellTask = stop;
  await useApp.getState().stopShellTask("main", "dev");
  expect(useApp.getState().tabs.main.chat.shellTasks).toHaveLength(1);
  await useApp.getState().stopShellTask("main", "dev");
  const { chat } = useApp.getState().tabs.main;
  expect(chat.shellTasks).toEqual([]);
  expect(chat.finishedShellTasks).toMatchObject([{ id: "dev", outcome: "stopped" }]);
});

it("asks for Claude quota at most once a minute, keeps old numbers on failure, and retries on demand", async () => {
  const usage = vi.spyOn(bridge, "harnessUsage");
  const refresh = useApp.getState().refreshHarnessUsage;
  await refresh("claude");
  const first = useApp.getState().harnessUsage.claude!;
  expect(first.windows.length).toBeGreaterThan(0);
  await refresh("claude");
  await refresh("claude", "background");
  expect(usage).toHaveBeenCalledTimes(1);

  usage.mockRejectedValueOnce(new Error("gate closed"));
  const failing = refresh("claude", "force");
  expect(useApp.getState().harnessUsage.claude).toMatchObject({ loading: true, windows: first.windows });
  await failing;
  expect(useApp.getState().harnessUsage.claude).toMatchObject({
  loading: false, error: "gate closed", windows: first.windows, fetchedAtMs: first.fetchedAtMs,
  });
});
