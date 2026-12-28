import { describe, expect, it } from "vitest";
import { recentSteps } from "../tasks";
import { resolveSideChatLiveStatus } from "../ui/side-chat-state";
import { createChatState, reduceChat, type ChatEvent } from "./reducer";
import { retryLabel } from "./retry";

const user = { kind: "local_user", text: "hello", images: [] } as const;
const running = () => reduceChat(createChatState(), { ...user, images: [] }, 1);
const retry: ChatEvent = { kind: "cli", value: {
  type: "system", subtype: "api_retry", attempt: 2, max_retries: 4,
  retry_delay_ms: 3200, error_status: 503, error: "private diagnostic",
} };
const acpRetry: ChatEvent = { kind: "acp_update", update: {
  sessionUpdate: "api_retry", attempt: 2, maxAttempts: 5, error: "connection",
} };

describe("live retry status", () => {
  it("reports a safe countdown and keeps a single live status until model output resumes", () => {
    let chat = reduceChat(running(), retry, 100);
    expect(retryLabel(chat.retry!, 200)).toBe("模型服务繁忙 · HTTP 503 · 4 秒后重试 · 2/4");
    expect(retryLabel(chat.retry!, 3500)).toContain("正在重试请求");
    expect(JSON.stringify(chat.retry)).not.toContain("private diagnostic");
    chat = reduceChat(chat, { kind: "cli", value: { type: "system", subtype: "api_retry", attempt: 3 } }, 4000);
    expect(chat.items).toHaveLength(1);
    expect(recentSteps(chat, "").current).toContain("第 3 次");
    expect(resolveSideChatLiveStatus(chat)).toEqual({ label: "正在重试请求 · 第 3 次", waiting: true });
    chat = reduceChat(chat, { kind: "cli", value: { type: "assistant", message: {
      id: "answer", content: [{ type: "text", text: "hello" }],
    } } }, 4100);
    expect(chat.retry).toBeUndefined();
    chat = reduceChat(chat, { kind: "cli", value: { type: "result", is_error: false } }, 4200);
    expect(chat.items.at(-1)).toMatchObject({ kind: "turn_end", retried: true });
    expect(chat.retried).toBeUndefined();
  });

  it("distinguishes progress from usage updates and ignores replay, idle and late retry events", () => {
    const active = reduceChat(createChatState({ harness: "antigravity", status: "running" }), acpRetry, 1);
    expect(resolveSideChatLiveStatus(active)?.label).toContain("2/5");
    const usage = reduceChat(active, { kind: "acp_update", update: { sessionUpdate: "usage_update", used: 3, size: 50 } }, 2);
    expect(usage.retry).toBe(active.retry);
    const reply = reduceChat(usage, { kind: "acp_update", update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Reconnecting... 2/5" },
    } }, 3);
    expect(reply.retry).toBeUndefined();
    const done = reduceChat(reply, { kind: "acp_turn_end", stopReason: "end_turn", usage: null }, 4);
    expect(done.items.at(-1)).toMatchObject({ kind: "turn_end", retried: true });
    expect(reduceChat(done, acpRetry, 5).retry).toBeUndefined();
    const replay = reduceChat(running(), { kind: "local_acp_replay" }, 2);
    expect(reduceChat(replay, acpRetry, 3).retry).toBeUndefined();
  });

  it("clears retry on stop, process exit or prompt failure without misreading a tool or a subagent", () => {
    const base = running();
    expect(reduceChat(base, { kind: "cli", value: { ...retry.value, parent_tool_use_id: "child" } }, 2).retry).toBeUndefined();
    const chat = reduceChat(base, { kind: "stderr", line: "API error (attempt 3): unexpected EOF" }, 3);
    expect(chat.retry).toMatchObject({ attempt: 3, reason: "connection" });
    expect(chat.stderrTail).toEqual([]);
    const events: ChatEvent[] = [
      { kind: "local_interrupt" }, { kind: "exit", code: 1 }, { kind: "local_cancel" },
      { kind: "acp_error", during: "prompt", code: null, message: "failed", authRequired: false },
    ];
    for (const event of events) expect(reduceChat(chat, event, 4).retry).toBeUndefined();
  });

  it("records a brief outage without showing a stale retry when the response has already resumed", () => {
    const resumed = reduceChat(running(), { kind: "acp_update", update: {
      sessionUpdate: "api_retry", attempt: 1, recovered: true,
    } }, 10);
    expect(resumed.retry).toBeUndefined();
    const done = reduceChat(resumed, { kind: "acp_turn_end", stopReason: "end_turn", usage: null }, 15);
    expect(done.items.at(-1)).toMatchObject({ kind: "turn_end", retried: true });
  });
});
