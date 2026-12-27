import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { Bridge, PluginInfo, RouterCall } from "../bridge/types";
import { createMockBridge } from "../bridge/mock";
import { dateInput, localTime } from "../schedule";
import { useSchedules } from "../scheduled-messages";
import { canRunWorker, prepareWorker, useApp } from "../app-store";
import { hasCapability, registerPlugins, type HarnessId } from "../harness";
import { catalog, workspaces } from "./catalog";
import { addRequest, configure, useRouter } from "./ledger";
import { decideProposal, runTool } from "./tools";

const mock = createMockBridge("default");
vi.mock("../bridge", () => ({ bridge: new Proxy({} as Bridge, { get: (_, key) => mock[key as keyof Bridge] }) }));
const plugin: PluginInfo = {
  id: "plugin.worker", name: "Worker", enabled: true, status: "ready", message: "",
  version: "0.1.0", apiVersion: "1.0.0", root: "/example", source: "/example",
  capabilities: ["session.resume"], settings: [], values: {},
};
const cwd = "/path/to/workspace/app";
const start = vi.spyOn(mock, "acpStart");
const prompt = vi.spyOn(mock, "acpPrompt");
const app = useApp.getState;
const request = (text: string) => {
  const id = crypto.randomUUID();
  addRequest({ id, harness: "codex", prompt: text, at: Date.now(), refs: [], jobs: [], answer: "" });
  return id;
};
const call = (id: string, tool: string, args: Record<string, string>) => runTool(id, {
  tool, arguments: args, tabId: "router:test", requestId: crypto.randomUUID(),
} as RouterCall);
const entry = (id: string) => useRouter.getState().entries.find(e => e.id === id)!;

beforeAll(async () => {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => data.set(k, v), removeItem: (k: string) => data.delete(k) });
  vi.stubGlobal("window", { location: { search: "" }, matchMedia: () => ({ matches: false }) });
  vi.stubGlobal("document", { visibilityState: "hidden", documentElement: { dataset: {} } });
  mock.pluginManage = async () => [plugin];
  await app().boot();
  useApp.setState({ recentProjects: [cwd], tasksOpen: true });
});
afterAll(async () => {
  for (const tab of Object.values(app().tabs)) await app().stopProcess(tab.id);
  registerPlugins([]);
  vi.unstubAllGlobals();
});

it("lists all ready Worker environments independently of Router eligibility", async () => {
  const id = request("查找工作区");
  const result = await call(id, "list_workspaces", {}) as { agents: { id: string }[] };
  for (const harness of ["pi", "opencode", "kimi", plugin.id] as HarnessId[]) {
    expect(result.agents.some(h => h.id === harness)).toBe(true);
    expect(hasCapability(harness, "router")).toBe(false);
  }
});

it("stages each schedule once, with the requested workspace and Agent, without creating a Worker", async () => {
  const id = request("在 app 每个工作日 09:00 让 Antigravity 总结昨天的提交");
  const workspaceId = workspaces().find(w => w.cwd === cwd)!.workspaceId;
  const args = { workspaceId, harness: "antigravity", message: "总结昨天的提交",
    frequency: "weekly", time: "09:00", weekdays: "1,2,3,4,5" };
  const calls = start.mock.calls.length;
  const plans = useSchedules.getState().plans;
  expect(await call(id, "list_workspaces", {})).toMatchObject({ localNow: expect.stringContaining(dateInput(new Date())) });
  await expect(call(id, "create_worker", { workspaceId, harness: args.harness, message: args.message })).rejects.toThrow("schedule_message");
  await expect(call(id, "schedule_message", args)).resolves.toMatchObject({ sent: false, status: "awaiting_confirmation" });
  await call(id, "schedule_message", { ...args, weekdays: "5,4,3,2,1" });
  expect(entry(id).proposals).toHaveLength(1);
  expect(entry(id).proposals![0]).toMatchObject({
    target: { cwd, harness: "antigravity" }, message: args.message,
    schedule: { frequency: "weekly", time: "09:00", weekdays: [1, 2, 3, 4, 5] },
  });
  const daily = { workspaceId, harness: "kimi", message: "检查代码", frequency: "daily", time: "16:00" };
  const date = dateInput(new Date(Date.now() + 86_400_000));
  await call(id, "schedule_message", daily);
  await call(id, "schedule_message", { ...daily, harness: "codex", frequency: "once", date });
  await call(id, "schedule_message", { ...daily, harness: plugin.id, frequency: "monthly", day: "31" });
  expect(entry(id).proposals!.slice(1).map(p => p.schedule)).toEqual([
    { frequency: "daily", time: "16:00" }, { frequency: "once", at: localTime(date, "16:00") },
    { frequency: "monthly", time: "16:00", day: 31 },
  ]);
  useRouter.setState({ busy: undefined });
  decideProposal(id, true);
  expect(entry(id).jobs).toEqual([]);
  expect(start.mock.calls).toHaveLength(calls);
  expect(useSchedules.getState().plans).toBe(plans);
  decideProposal(id, false);
  expect(entry(id).proposals).toBeUndefined();
});

it("rejects unavailable schedule targets, unsafe messages and inconsistent or past rules", async () => {
  const id = request("每天 09:00 在 app 创建定时消息");
  const workspaceId = workspaces().find(w => w.cwd === cwd)!.workspaceId;
  const args = { workspaceId, harness: "antigravity", message: "总结", frequency: "daily", time: "09:00" };
  const invalidArgs: Record<string, string>[] = [
    { workspaceId: "missing" }, { harness: "" }, { harness: "plugin.missing" }, { model: "unavailable" },
    { message: "/usage" }, { time: "12:78" }, { frequency: "weekly" }, { frequency: "weekly", weekdays: "7,8" },
    { frequency: "once", date: "2000-01-01" }, { frequency: "monthly", day: "32" }, { day: "5" },
  ];
  for (const invalid of invalidArgs) {
    await expect(call(id, "schedule_message", { ...args, ...invalid })).rejects.toThrow();
  }
  expect(entry(id).proposals).toBeUndefined();
  const query = request("只查进度，不要创建定时消息");
  await expect(call(query, "schedule_message", args)).rejects.toThrow("请勿派发");
  await expect(call(id, "schedule_message", args)).rejects.toThrow("当前轮次");
  useRouter.setState({ busy: undefined });
});

it.each(["pi", "opencode", "kimi", "plugin.worker"] as HarnessId[])("creates, observes and follows up a %s Worker without selecting it", async harness => {
  const active = app().activeTabId;
  const id = request(`在 ${cwd} 新建会话检查文件`);
  const workspaceId = workspaces().find(w => w.cwd === cwd)!.workspaceId;
  await call(id, "create_worker", { workspaceId, harness, message: "检查文件", title: `${harness} task` });
  const job = entry(id).jobs[0];
  expect(job.harness).toBe(harness);
  await vi.waitFor(() => expect(entry(id).jobs[0].status).toBe("done"), { timeout: 5000 });
  expect(app().activeTabId).toBe(active);
  expect(app().tasksOpen).toBe(true);
  const launch = [...start.mock.calls].reverse().find(([args]) => args.tabId === job.tabId)![0];
  expect(launch.harness).toBe(harness);
  expect(launch.router).not.toBe(true);
  expect(launch.dangerouslySkipPermissions).not.toBe(true);
  const target = catalog().find(c => c.ref.tabId === job.tabId)!.ref;
  configure({ bound: target });
  expect((await call(id, "get_task", { sessionId: target.id })) as object).toHaveProperty("harness", harness);
  const followup = request("继续检查");
  await call(followup, "send_message", { sessionId: target.id, message: "继续检查" });
  await vi.waitFor(() => expect(entry(followup).jobs[0].status).toBe("done"), { timeout: 5000 });
  expect(entry(followup).jobs[0].tabId).toBe(job.tabId);
  expect(prompt).toHaveBeenCalledWith(job.tabId, "继续检查", []);
  await app().stopProcess(job.tabId!);
});

it("rechecks plugin readiness when confirming a pending Worker", async () => {
  const id = request("新建一个会话");
  const workspaceId = workspaces().find(w => w.cwd === cwd)!.workspaceId;
  await call(id, "create_worker", { workspaceId, harness: plugin.id, message: "检查文件" });
  expect(entry(id).proposals).toHaveLength(1);
  useRouter.setState({ busy: undefined });
  const calls = start.mock.calls.length;
  useApp.setState({ plugins: [{ ...plugin, enabled: false }] });
  registerPlugins([{ ...plugin, enabled: false }]);
  decideProposal(id, true);
  expect(entry(id).jobs).toEqual([]);
  expect(start.mock.calls).toHaveLength(calls);
  expect(useRouter.getState().issue).toContain("不可用");
  expect(canRunWorker(app(), plugin.id)).toBe(false);
  expect(() => prepareWorker({ id: "missing", harness: "plugin.missing", cwd, title: "missing" })).toThrow("不可用");
  useApp.setState({ plugins: [plugin] });
  registerPlugins([plugin]);
  decideProposal(id, false);
});
