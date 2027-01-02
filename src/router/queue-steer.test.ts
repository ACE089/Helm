import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createMockBridge } from "../bridge/mock";
import type { Bridge, SessionEvent, SessionEventPayload } from "../bridge/types";

let emitSessionEvent: ((payload: SessionEventPayload) => void) | undefined;
const mock = createMockBridge("default");
const origOnSessionEvent = mock.onSessionEvent.bind(mock);
mock.onSessionEvent = async (handler) => {
  emitSessionEvent = handler;
  return origOnSessionEvent(handler);
};

vi.mock("../bridge", () => ({
  bridge: new Proxy({} as Bridge, {
    get: (_, key) => mock[key as keyof Bridge],
  }),
}));

import { useApp } from "../app-store";
import { setQueueEdit } from "../chat/queue-edits";
import {
  IDLE_ROTATE,
  activePendingBoundary,
  installRouter,
  newRouterConversation,
  sendRouter,
  sendRouterQueuedNow,
  setMemoryEnabled,
  setRouterModel,
  setupWorkspace,
  stopRouter,
} from "./controller";
import {
  ROUTER_QUEUE_ID,
  addDraftQuote,
  configure,
  removeDraftQuote,
  removeRouterQueueItem,
  updateProposalMessage,
  updateRouterQueueItem,
  useRouter,
} from "./ledger";
import { workspaces } from "./catalog";
import { decideProposal, runTool, userInstructionText } from "./tools";

const wait = { timeout: 4500 };
const appPath = "/Users/demo/app";
const last = () => useRouter.getState().entries.at(-1)!;

beforeAll(async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
  });
  vi.stubGlobal("window", { location: { search: "" }, matchMedia: () => ({ matches: false }) });
  vi.stubGlobal("document", { visibilityState: "hidden", documentElement: { dataset: {} } });
  await useApp.getState().boot();
  await installRouter();
  useApp.setState({ tasksOpen: true });
  await setupWorkspace("/Users/demo", "Helm-Router");
});

afterAll(() => {
  setQueueEdit(ROUTER_QUEUE_ID, undefined);
  setRouterModel("claude");
  vi.unstubAllGlobals();
});

function emit(tabId: string, event: SessionEvent) {
  emitSessionEvent?.({ tabId, event });
}

describe("Router queueing, steering, prompt editing, boundaries, and quotes", () => {
  it("queues follow-up prompts while busy, supports edit/remove/hold, and auto-drains on turn finish", async () => {
    setRouterModel("antigravity");
    let holdTabId = "";
    let finishFirstTurn: (() => void) | undefined;
    const acpPromptSpy = vi.spyOn(mock, "acpPrompt").mockImplementationOnce(async (tabId) => {
      holdTabId = tabId;
      await new Promise<void>((resolve) => {
        finishFirstTurn = () => {
          emit(tabId, {
            kind: "acp_update",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "第一轮回复" } },
          });
          emit(tabId, { kind: "acp_turn_end", stopReason: "end_turn", usage: null });
          resolve();
        };
      });
    });

    const firstTurn = sendRouter("查找第一轮");
    await vi.waitFor(() => expect(holdTabId).toMatch(/^router:/), wait);
    expect(useRouter.getState().busy).toBeTruthy();

    // Sending while busy enqueues instead of dropping or rejecting
    useRouter.setState({ draft: "第二条待改" });
    await sendRouter("第二条待改");
    await sendRouter("第三条待删");
    expect(useRouter.getState().draft).toBe("");
    expect(useRouter.getState().queue.map((q) => q.prompt)).toEqual(["第二条待改", "第三条待删"]);

    const secondId = useRouter.getState().queue[0].id;
    const thirdId = useRouter.getState().queue[1].id;
    updateRouterQueueItem(0, "查找第二轮已修改", [], secondId);
    removeRouterQueueItem(1, thirdId);
    expect(useRouter.getState().queue.map((q) => q.prompt)).toEqual(["查找第二轮已修改"]);

    // Editing item 0 pauses auto-drain when the turn finishes
    setQueueEdit(ROUTER_QUEUE_ID, {
      index: 0,
      id: secondId,
      original: "查找第二轮已修改",
      value: "编辑中",
      attachments: [],
      token: Symbol(),
    });
    finishFirstTurn!();
    await firstTurn;
    await new Promise((r) => setTimeout(r, 20));
    expect(useRouter.getState().busy).toBeUndefined();
    expect(useRouter.getState().queue).toHaveLength(1);

    // Releasing edit and clicking send-now dispatches immediately; queued item after it auto-drains
    setQueueEdit(ROUTER_QUEUE_ID, undefined);
    acpPromptSpy.mockImplementationOnce(async (tabId) => {
      await sendRouter("查找自动接续的第三轮");
      expect(useRouter.getState().queue.map((q) => q.prompt)).toEqual(["查找自动接续的第三轮"]);
      emit(tabId, {
        kind: "acp_update",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "第二轮回复" } },
      });
      emit(tabId, { kind: "acp_turn_end", stopReason: "end_turn", usage: null });
    });

    await sendRouterQueuedNow(0, secondId);
    await vi.waitFor(() => {
      expect(useRouter.getState().busy).toBeUndefined();
      expect(useRouter.getState().queue).toEqual([]);
    }, wait);
    expect(useRouter.getState().entries.slice(-2).map((e) => e.prompt)).toEqual([
      "查找第二轮已修改",
      "查找自动接续的第三轮",
    ]);
    acpPromptSpy.mockRestore();
  });

  it.each(["antigravity", "codex"] as const)(
    "steers mid-turn in %s Router, preserves partial pre-steer output, and respects steered dispatch overrides",
    async (harness) => {
      newRouterConversation();
      setRouterModel(harness);
      let activeTabId = "";
      let resolveTurn: (() => void) | undefined;
      const steerSpy = vi.spyOn(mock, "acpSteer");
      const promptSpy = vi.spyOn(mock, "acpPrompt").mockImplementationOnce(async (tabId) => {
        activeTabId = tabId;
        emit(tabId, {
          kind: "acp_update",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "前半段思考" } },
        });
        await new Promise<void>((r) => {
          resolveTurn = r;
        });
      });

      const turn = sendRouter("帮我在 app 新建会话检查登录");
      await vi.waitFor(() => expect(activeTabId).toMatch(/^router:/), wait);
      await vi.waitFor(() => expect(last().answer).toBe("前半段思考"), wait);
      const exchangeId = last().id;

      // Queue a course-correction and steer it immediately into the running turn
      await sendRouter("算了，不要新建会话，只查进度");
      expect(useRouter.getState().queue).toHaveLength(1);
      steerSpy.mockImplementationOnce(async (tabId, text) => {
        expect(tabId).toBe(activeTabId);
        expect(text).toContain("算了，不要新建会话，只查进度");
        emit(tabId, {
          kind: "acp_update",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "已改为仅查询进度" } },
        });
      });

      await sendRouterQueuedNow(0);
      expect(steerSpy).toHaveBeenCalledTimes(1);
      expect(useRouter.getState().queue).toEqual([]);
      expect(last().followUps).toHaveLength(1);
      expect(last().followUps?.[0]).toMatchObject({
        prompt: "算了，不要新建会话，只查进度",
        beforeAnswer: "前半段思考",
      });
      expect(last().answer).toBe("已改为仅查询进度");

      // Deterministic guard in tools.ts blocks create_worker because the steered follow-up cancelled dispatch!
      const workspaceId = workspaces().find((w) => w.cwd === appPath)!.workspaceId;
      await expect(
        runTool(exchangeId, {
          tool: "create_worker",
          tabId: activeTabId,
          requestId: crypto.randomUUID(),
          arguments: { workspaceId, harness: "codex", message: "检查登录" },
        }),
      ).rejects.toThrow("请勿派发");

      emit(activeTabId, { kind: "acp_turn_end", stopReason: "end_turn", usage: null });
      resolveTurn!();
      await turn;
      expect(last().finished).toBe(true);

      promptSpy.mockRestore();
      steerSpy.mockRestore();
    },
  );

  it("steers mid-turn in Claude Router via stdin replay and handles post-result boundary promotion", async () => {
    newRouterConversation();
    setRouterModel("claude");
    let claudeTabId = "";
    const cliSpy = vi.spyOn(mock, "sendUserMessage");

    // 1) Mid-turn replay consumption
    cliSpy.mockImplementationOnce(async (tabId) => {
      claudeTabId = tabId;
      emit(tabId, { kind: "cli", value: { type: "system", subtype: "init", session_id: "claude-router-1" } });
    });
    const turn1 = sendRouter("先查一下会话");
    await vi.waitFor(() => expect(claudeTabId).toMatch(/^router:/), wait);
    await turn1;

    await sendRouter("直接派给 app 新建会话检查样式");
    expect(useRouter.getState().queue).toHaveLength(1);

    cliSpy.mockImplementationOnce(async (tabId, text, _images, routerMode) => {
      expect(tabId).toBe(claudeTabId);
      expect(routerMode).toBeUndefined();
      expect(text).toContain("直接派给 app 新建会话检查样式");
    });
    await sendRouterQueuedNow(0);
    expect(useRouter.getState().queue).toEqual([]);
    expect(useRouter.getState().injected.map((i) => i.prompt)).toEqual(["直接派给 app 新建会话检查样式"]);

    // Claude CLI echoes isReplay when consuming the message at a tool boundary
    emit(claudeTabId, {
      kind: "cli",
      value: {
        type: "user",
        isReplay: true,
        message: { role: "user", content: "直接派给 app 新建会话检查样式" },
        session_id: "claude-router-1",
        parent_tool_use_id: null,
        uuid: crypto.randomUUID(),
      },
    });
    expect(useRouter.getState().injected).toEqual([]);
    expect(last().followUps?.[0].prompt).toBe("直接派给 app 新建会话检查样式");

    // Upgrade from initial query to steered dispatch is allowed by tools.ts
    const workspaceId = workspaces().find((w) => w.cwd === appPath)!.workspaceId;
    const dispatched = await runTool(last().id, {
      tool: "create_worker",
      tabId: claudeTabId,
      requestId: crypto.randomUUID(),
      arguments: { workspaceId, harness: "codex", message: "检查样式" },
    });
    expect(dispatched).toHaveProperty("operation");

    emit(claudeTabId, {
      kind: "cli",
      value: { type: "result", result: "已按补充指令派发", num_turns: 1, duration_ms: 80, is_error: false },
    });
    expect(last().finished).toBe(true);
    expect(last().answer).toBe("已按补充指令派发");

    // 2) Post-result boundary promotion when Claude finishes Turn A right before echoing injected Turn B
    cliSpy.mockImplementationOnce(async () => undefined);
    await sendRouter("Turn A");
    await sendRouter("Turn B");
    cliSpy.mockImplementationOnce(async () => undefined);
    await sendRouterQueuedNow(0);
    expect(useRouter.getState().injected).toHaveLength(1);
    const turnAId = last().id;

    emit(claudeTabId, {
      kind: "cli",
      value: { type: "result", result: "Turn A 完成", num_turns: 1, duration_ms: 50, is_error: false },
    });
    const entriesAfterA = useRouter.getState().entries;
    expect(entriesAfterA.find((e) => e.id === turnAId)?.finished).toBe(true);
    expect(last().id).not.toBe(turnAId);
    expect(last().prompt).toBe("Turn B");
    expect(useRouter.getState().busy).toBe(last().id);

    emit(claudeTabId, {
      kind: "cli",
      value: { type: "result", result: "Turn B 完成", num_turns: 1, duration_ms: 50, is_error: false },
    });
    expect(last().finished).toBe(true);
    expect(last().answer).toBe("Turn B 完成");

    // 3) Stopping a turn holds queued items and restores unconsumed Claude injected items back to the queue
    cliSpy.mockImplementationOnce(async () => undefined);
    await sendRouter("Turn C");
    await sendRouter("待恢复的插入消息");
    await sendRouter("继续保留的排队消息");
    cliSpy.mockImplementationOnce(async () => undefined);
    await sendRouterQueuedNow(0);
    expect(useRouter.getState().injected.map((i) => i.prompt)).toEqual(["待恢复的插入消息"]);
    stopRouter();
    expect(useRouter.getState().busy).toBeUndefined();
    expect(useRouter.getState().injected).toEqual([]);
    expect(useRouter.getState().queue.map((q) => q.prompt)).toEqual([
      "待恢复的插入消息",
      "继续保留的排队消息",
    ]);

    cliSpy.mockRestore();
  });

  it("allows editing the model's proposed dispatch prompt before confirming and rejects slash commands", async () => {
    newRouterConversation();
    setRouterModel("codex");
    const workerPromptSpy = vi.spyOn(mock, "acpPrompt");

    await sendRouter("新建一个会话检查构建");
    expect(last().proposals).toHaveLength(1);
    const exchangeId = last().id;
    const targetId = last().proposals![0].target.id;

    // Slash command edit is rejected safely
    updateProposalMessage(exchangeId, targetId, "/clear");
    decideProposal(exchangeId, true);
    expect(last().jobs).toEqual([]);
    expect(useRouter.getState().issue).toContain("普通文本");

    // Edited plain-text prompt is dispatched verbatim to the Worker
    const editedPrompt = "请检查构建脚本并补齐缺失的环境变量校验（不要改动无关模块）";
    updateProposalMessage(exchangeId, targetId, `  ${editedPrompt}  `);
    const beforeCalls = workerPromptSpy.mock.calls.length;
    decideProposal(exchangeId, true);
    expect(last().proposals).toBeUndefined();
    expect(last().jobs).toHaveLength(1);
    expect(last().jobs[0].message).toBe(editedPrompt);
    const workerTabId = last().jobs[0].tabId!;
    await vi.waitFor(() => expect(last().jobs[0].status).toBe("done"), wait);
    expect(workerPromptSpy.mock.calls.slice(beforeCalls)).toContainEqual([workerTabId, editedPrompt, []]);

    workerPromptSpy.mockRestore();
  });

  it("tracks pending and committed session boundary dividers across agent switch, idle timeout, memory reset, and new topic", async () => {
    newRouterConversation();
    expect(activePendingBoundary(useRouter.getState())).toBe("new");
    setRouterModel("claude");
    await sendRouter("查找会话一");
    // First exchange after newRouterConversation (with prior entries in ledger) gets "new"
    expect(last().sessionBoundary).toBe("new");
    expect(activePendingBoundary(useRouter.getState())).toBeUndefined();

    // Switching Agent marks pending "agent" boundary immediately and commits it on next turn
    setRouterModel("antigravity");
    expect(activePendingBoundary(useRouter.getState())).toBe("agent");
    await sendRouter("查找会话二");
    expect(last().sessionBoundary).toBe("agent");
    expect(activePendingBoundary(useRouter.getState())).toBeUndefined();

    // Second turn in the same Antigravity session has NO boundary divider
    await sendRouter("查找会话三");
    expect(last().sessionBoundary).toBeUndefined();

    // Crossing IDLE_ROTATE surfaces live "idle" pending boundary and commits "idle" on next send
    const expiredAt = Date.now() - IDLE_ROTATE - 1000;
    configure({ lastActivity: expiredAt });
    expect(activePendingBoundary(useRouter.getState(), Date.now())).toBe("idle");
    await sendRouter("超时后继续查找");
    expect(last().sessionBoundary).toBe("idle");
    expect(activePendingBoundary(useRouter.getState())).toBeUndefined();

    // Toggling memory marks "memory" boundary
    setMemoryEnabled(false);
    expect(activePendingBoundary(useRouter.getState())).toBe("memory");
    await sendRouter("关闭记忆后查找");
    expect(last().sessionBoundary).toBe("memory");
    setMemoryEnabled(true);
  });

  it("composes selected quote replies into markdown quotes without letting quoted negative text block dispatch", async () => {
    newRouterConversation();
    setRouterModel("codex");

    addDraftQuote("我建议不要新建会话，只查进度即可。");
    addDraftQuote("临时引用");
    expect(useRouter.getState().draftQuotes).toHaveLength(2);
    removeDraftQuote(useRouter.getState().draftQuotes[1].id);
    expect(useRouter.getState().draftQuotes).toHaveLength(1);

    await sendRouter("不用按上面的建议，直接在 app 新建会话修复登录");
    expect(useRouter.getState().draftQuotes).toEqual([]);
    expect(last().prompt).toContain("> 我建议不要新建会话，只查进度即可。");
    expect(userInstructionText(last().prompt)).toBe("不用按上面的建议，直接在 app 新建会话修复登录");
    expect(last().jobs).toHaveLength(1);
    await vi.waitFor(() => expect(last().jobs[0].status).toBe("done"), wait);
  });
});
