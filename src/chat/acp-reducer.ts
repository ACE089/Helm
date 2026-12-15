import type { AcpConfigOption, SessionEvent } from "../bridge/types";
import { codexMode } from "../codex";
import { harnessLabel, isPluginId } from "../harness";
import { mapAcpToolCall } from "./acp-tool-mapping";
import { isTerminalTaskStatus, removeShellTask, type ShellTask } from "./shell-tasks";
import type { AcpChatState, Block, ChatState, Item, LocalAction, PermissionRequest, ToolStatus } from "./types";

type AcpEvent = Extract<SessionEvent, { kind: `acp_${string}` }> | Extract<LocalAction, { kind: "local_acp_replay" }>;
type Assistant = Extract<Item, { kind: "assistant" }>;
type Tool = Extract<Block, { kind: "tool" }>;
type UserItem = Extract<Item, { kind: "user" }>;
const realUser = (item: Item): item is UserItem => item.kind === "user" && !item.inlineReply;

const emptyAcp = (): AcpChatState => ({ configOptions: [], commands: [], supportsImages: true });
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

function closeThinking(items: Item[], now: number, replay = false): Item[] {
  return items.map((item) => item.kind !== "assistant" ? item : {
    ...item,
    blocks: item.blocks.map((block) => block.kind === "thinking" && !block.done
      ? { ...block, done: true, ...(replay ? {} : { durationMs: Math.max(0, now - block.startedAt) }) } : block),
  });
}

function settle(items: Item[], status: ToolStatus, now: number, replay = false, shellTasks: ShellTask[] = []): Item[] {
  return closeThinking(items, now, replay).map((item) => item.kind !== "assistant" ? item : {
    ...item,
    blocks: item.blocks.map((block) => block.kind === "tool" && (block.status === "running" || block.status === "streaming") &&
      !shellTasks.some((task) => task.backgrounded && task.id === block.id)
      ? { ...block, status } : block),
  });
}

function contentUpdate(items: Item[], seq: number, update: Record<string, unknown>, now: number, replay: boolean, crossTurnTool = false): { items: Item[]; seq: number } {
  const kind = update.sessionUpdate;
  if (kind === "codex_turn" && typeof update.turnId === "string" && update.turnId) {
    const next = items.slice();
    for (let i = next.length - 1; i >= 0; i--) {
      const item = next[i];
      if (item.kind === "turn_end") break;
      if (realUser(item)) {
        if (update.canRevert && !item.codexRevertId) next[i] = { ...item, codexRevertId: update.turnId };
        break;
      }
      if (item.kind === "assistant" && !item.acpMessageId) next[i] = { ...item, acpMessageId: update.turnId };
    }
    return { items: next, seq };
  }
  const content = object(update.content);
  if (kind === "user_message_chunk") {
    if (!replay || content.type !== "text" || typeof content.text !== "string") return { items, seq };
    items = closeThinking(items, now, replay);
    const last = items.at(-1);
    const inlineReply = update.inlineReply ?? update.codexInlineReply;
    const separateMessage = typeof inlineReply === "boolean";
    const inline = inlineReply === true;
    if (last?.kind === "user" && !separateMessage && !last.inlineReply) {
      return { items: [...items.slice(0, -1), { ...last, text: last.text + content.text }], seq };
    }
    const id = `i${++seq}`;
    return { items: [...items, { kind: "user", id, text: content.text, images: [], ...(inline ? { inlineReply: true } : {}) }], seq };
  }
  if (!["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"].includes(String(kind))) return { items, seq };
  if ((kind === "agent_message_chunk" || kind === "agent_thought_chunk") && (content.type !== "text" || typeof content.text !== "string")) return { items, seq };
  let next = kind === "agent_thought_chunk" || crossTurnTool ? items.slice() : closeThinking(items, now, replay);
  const toolId = typeof update.toolCallId === "string" ? update.toolCallId : "";
  if ((kind === "tool_call" || kind === "tool_call_update") && toolId) {
    for (let i = next.length - 1; i >= 0; i--) {
      const item = next[i];
      if (!crossTurnTool && (realUser(item) || item.kind === "turn_end")) break;
      if (item.kind !== "assistant") continue;
      const index = item.blocks.findIndex((block) => block.kind === "tool" && block.id === toolId);
      if (index >= 0) {
        const previous = item.blocks[index] as Tool;
        const mapped = mapAcpToolCall(update, previous);
        const blocks = item.blocks.slice();
        blocks[index] = { ...previous, ...mapped, inputJson: JSON.stringify(mapped.input) };
        next[i] = { ...item, blocks };
        return { items: next, seq };
      }
    }
  }
  let index = -1;
  for (let i = next.length - 1; i >= 0; i--) {
    if (next[i].kind === "user" || next[i].kind === "turn_end") break;
    if (next[i].kind === "assistant") { index = i; break; }
  }
  if (index < 0) {
    const id = `i${++seq}`;
    next.push({ kind: "assistant", id, messageId: id, blocks: [], streamed: true, ...(!replay ? { timestamp: now } : {}) });
    index = next.length - 1;
  }
  const assistant = next[index] as Assistant;
  const blocks = assistant.blocks.slice();
  let acpMessageId = assistant.acpMessageId;
  if (kind === "tool_call" || kind === "tool_call_update") {
    if (!toolId) return { items, seq };
    const mapped = mapAcpToolCall(update);
    blocks.push({ kind: "tool", id: toolId, ...mapped, inputJson: JSON.stringify(mapped.input), childCount: 0 });
  } else {
    if (typeof update.messageId === "string" && update.messageId) {
      acpMessageId = update.messageId;
    }
    const blockKind = kind === "agent_message_chunk" ? "text" : "thinking";
    const last = blocks.at(-1);
    if (last?.kind === blockKind && (last.kind !== "thinking" || !last.done)) {
      blocks[blocks.length - 1] = { ...last, text: last.text + content.text };
    } else if (blockKind === "text") {
      blocks.push({ kind: "text", text: content.text as string });
    } else {
      blocks.push({ kind: "thinking", text: content.text as string, done: false, startedAt: now });
    }
  }
  next[index] = { ...assistant, blocks, ...(acpMessageId ? { acpMessageId } : {}) };
  return { items: next, seq };
}

function applyContent(state: ChatState, update: Record<string, unknown>, now: number): ChatState {
  const replay = state.acp?.replay;
  const crossTurnTool = !replay && update.sessionUpdate === "tool_call_update" &&
    (object(update.rawInput).IsDaemon === true || state.shellTasks.some((task) => task.id === update.toolCallId));
  const result = contentUpdate(replay?.items ?? state.items, state.seq, update, now, Boolean(replay), crossTurnTool);
  if (replay) return { ...state, seq: result.seq, acp: { ...state.acp!, replay: { ...replay, items: result.items } } };
  return { ...state, seq: result.seq, items: result.items };
}

function updateAcpShellTasks(tasks: ShellTask[], update: Record<string, unknown>, now: number): ShellTask[] {
  const id = update.toolCallId;
  if (typeof id !== "string" || !id) return tasks;
  if (isTerminalTaskStatus(update.status)) return removeShellTask(tasks, id);
  if (update.status !== "pending" && update.status !== "in_progress") return tasks;

  const previous = tasks.find((task) => task.id === id);
  const input = object(update.rawInput);
  if (!previous && ((update.name !== "run_command" && update.kind !== "execute") || input.IsDaemon !== true)) {
    return tasks;
  }
  const backgrounded = update.status === "in_progress";
  const next: ShellTask = {
    id,
    toolUseId: id,
    command: typeof input.CommandLine === "string" ? input.CommandLine : previous?.command,
    description: typeof update.title === "string" ? update.title : previous?.description,
    startedAt: previous?.backgrounded ? previous.startedAt : now,
    backgrounded,
  };
  return previous ? tasks.map((task) => task.id === id ? next : task) : [...tasks, next];
}

function append(state: ChatState, build: (id: string) => Item): ChatState {
  const seq = state.seq + 1;
  return { ...state, seq, items: [...state.items, build(`i${seq}`)] };
}

export function reduceAcpEvent(state: ChatState, event: AcpEvent, now: number): ChatState {
  const acp = state.acp ?? emptyAcp();
  if (state.harness === "codex" && (event.kind === "acp_ready" || event.kind === "acp_config")) {
    event = { ...event, configOptions: event.configOptions.map(o => o.id === "mode" ? { ...codexMode, currentValue: o.currentValue } : o) };
  }
  switch (event.kind) {
    case "local_acp_replay":
      return { ...state, shellTasks: [], acp: { ...acp, optionalQuestions: [], replay: { baseCount: state.items.length, items: [] } } };
    case "acp_ready": {
      const { replay, ...rest } = acp;
      return {
        ...state, sessionId: event.sessionId,
        status: state.status === "starting" ? "idle" : state.status,
        items: replay && (event.loaded || !isPluginId(state.harness)) ? [...settle(replay.items, "interrupted", now, true), ...state.items.slice(replay.baseCount)] : state.items,
        acp: { ...rest, configOptions: event.configOptions, supportsImages: event.supportsImages,
          ...(event.agentName ? { agentName: event.agentName } : {}),
          ...(event.agentVersion ? { agentVersion: event.agentVersion } : {}) },
      };
    }
    case "acp_config":
      return { ...state, acp: { ...acp, configOptions: event.configOptions } };
    case "acp_update": {
      const update = object(event.update);
      switch (update.sessionUpdate) {
        case "codex_turn":
          return state.harness === "codex" ? applyContent(state, update, now) : state;
        case "agent_message_chunk":
        case "agent_thought_chunk":
        case "user_message_chunk":
          return applyContent(state, update, now);
        case "tool_call":
        case "tool_call_update": {
          const next = applyContent(state, update, now);
          if (acp.replay || state.status === "exited") return next;
          const shellTasks = updateAcpShellTasks(state.shellTasks, update, now);
          return shellTasks === state.shellTasks ? next : { ...next, shellTasks };
        }
        case "codex_question": {
          const id = update.requestId;
          if (state.harness !== "codex" || acp.replay || typeof id !== "string" || !Array.isArray(update.questions) || !update.questions.length) return state;
          const optional = acp.optionalQuestions ?? [];
          if ([...state.pending, ...optional].some((question) => question.requestId === id)) return state;
          const blocking = update.blocking === true;
          const request: PermissionRequest = {
            requestId: id,
            toolUseId: id,
            toolName: "AskUserQuestion",
            input: { questions: update.questions },
            codexQuestion: { blocking, asyncMessage: update.asyncMessage === true },
          };
          return blocking
            ? { ...state, pending: [...state.pending, request] }
            : { ...state, acp: { ...acp, optionalQuestions: [...optional, request] } };
        }
        case "codex_question_resolved": {
          const id = update.requestId;
          if (state.harness !== "codex" || acp.replay || typeof id !== "string") return state;
          const pending = state.pending.filter((question) => question.requestId !== id);
          const optional = (acp.optionalQuestions ?? []).filter((question) => question.requestId !== id);
          let next: ChatState = { ...state, pending, acp: { ...acp, optionalQuestions: optional } };
          if (typeof update.text !== "string" || next.items.some((item) => item.id === `codex-answer-${id}`)) return next;
          const seq = next.seq + 1;
          const followUp = update.followUp === true;
          const answer: Item = {
            kind: "user",
            id: `codex-answer-${id}`,
            text: update.text,
            images: [],
            timestamp: now,
            ...(!followUp ? { inlineReply: true } : {}),
          };
          const lateEnd = state.status === "idle" && next.items.at(-1)?.kind === "turn_end";
          const items = lateEnd
            ? [...next.items.slice(0, -1), answer, next.items[next.items.length - 1]]
            : [...next.items, answer];
          next = { ...next, seq, items };
          return next;
        }
        case "context_compacted":
          return append(state, id => ({ kind: "notice", id, level: "info", text: "上下文已压缩", divider: true }));
        case "usage_update":
          if (typeof update.used !== "number" || typeof update.size !== "number") return state;
          return { ...state, contextUsage: { inputTokens: update.used, cacheReadTokens: 0, cacheCreationTokens: 0, outputTokens: 0, contextWindow: update.size } };
        case "session_info_update":
          return typeof update.title === "string" ? { ...state, acp: { ...acp, title: update.title } } : state;
        case "available_commands_update":
          return { ...state, acp: { ...acp, commands: Array.isArray(update.availableCommands) ? update.availableCommands.map(object).filter((item) => typeof item.name === "string").map((item) => ({ name: item.name as string, description: typeof item.description === "string" ? item.description : "" })) : [] } };
        case "config_option_update":
          return Array.isArray(update.configOptions) ? { ...state, acp: { ...acp, configOptions: update.configOptions as AcpConfigOption[] } } : state;
        case "current_mode_update":
          return typeof update.currentModeId === "string" ? { ...state, acp: { ...acp, configOptions: acp.configOptions.map((option) => option.category === "mode" ? { ...option, currentValue: update.currentModeId as string } : option) } } : state;
        default:
          return state;
      }
    }
    case "acp_permission": {
      if (state.pending.some((request) => request.requestId === event.requestId)) return state;
      const call = object(event.toolCall);
      const toolUseId = typeof call.toolCallId === "string" ? call.toolCallId : "";
      const updated = applyContent(state, { ...call, sessionUpdate: "tool_call_update" }, now);
      const shellTasks = acp.replay ? state.shellTasks : updateAcpShellTasks(state.shellTasks, { ...call, status: "pending" }, now);
      const items = updated.acp?.replay?.items ?? updated.items;
      const tool = [...items].reverse().flatMap((item) => item.kind === "assistant" ? item.blocks : [])
        .find((block): block is Tool => block.kind === "tool" && block.id === toolUseId);
      const mapped = mapAcpToolCall(call, tool);
      const acpOptions = Array.isArray(event.options) ? event.options.map(object).filter((option) =>
        typeof option.optionId === "string" && typeof option.name === "string" && typeof option.kind === "string"
      ).map((option) => ({ optionId: option.optionId as string, name: option.name as string, kind: option.kind as string })) : [];
      return { ...updated, shellTasks, pending: [...updated.pending, { requestId: event.requestId, toolName: mapped.name,
        input: mapped.input, toolUseId, description: typeof call.title === "string" ? call.title : undefined, acpOptions }] };
    }
    case "acp_turn_end": {
      const usage = object(event.usage);
      const inputTokens = typeof usage.inputTokens === "number" ? usage.inputTokens : 0;
      const cacheTokens = typeof usage.cachedReadTokens === "number" ? usage.cachedReadTokens : 0;
      const outputTokens = typeof usage.outputTokens === "number" ? usage.outputTokens : 0;
      const lastUser = [...state.items].reverse().find(realUser);
      const interrupted = event.stopReason === "cancelled";
      let next = append({ ...state,
        items: interrupted ? settle(state.items, "interrupted", now, false, state.shellTasks) : closeThinking(state.items, now),
        shellTasks: state.shellTasks.filter((task) => task.backgrounded),
        pending: [], status: "idle", interruptRequested: false,
        acp: interrupted ? { ...acp, optionalQuestions: [] } : acp,
        sessionUsage: { ...state.sessionUsage, inputTokens: state.sessionUsage.inputTokens + inputTokens,
          cacheTokens: state.sessionUsage.cacheTokens + cacheTokens, outputTokens: state.sessionUsage.outputTokens + outputTokens,
          turns: state.sessionUsage.turns + 1 } },
      (id) => ({ kind: "turn_end", id, durationMs: Math.max(0, now - (lastUser?.timestamp ?? now)),
        costUsd: 0, inputTokens, cacheTokens, outputTokens, isError: false, interrupted }));
      const message = ({ refusal: "模型拒绝了这次请求", max_tokens: "已达到输出长度上限", max_turn_requests: "已达到单轮请求上限" } as Record<string, string>)[event.stopReason];
      if (message) next = append(next, (id) => ({ kind: "notice", id, level: "warn", text: message }));
      return next;
    }
    case "acp_error":
      if (event.during === "prompt") {
        const lastUser = [...state.items].reverse().find(realUser);
        return append({ ...state, items: settle(state.items, "error", now, false, state.shellTasks),
          shellTasks: state.shellTasks.filter((task) => task.backgrounded), pending: [], status: "idle", interruptRequested: false,
          acp: { ...acp, optionalQuestions: [] } },
          (id) => ({ kind: "turn_end", id, durationMs: Math.max(0, now - (lastUser?.timestamp ?? now)), costUsd: 0, inputTokens: 0, cacheTokens: 0, outputTokens: 0, isError: true, text: event.message }));
      }
      if (event.during === "start") {
        const { replay: _replay, ...rest } = acp;
        return append({ ...state, status: "idle", acp: rest }, (id) => ({ kind: "notice", id, level: "error",
          text: event.authRequired && (state.harness === "codex" || state.harness === "antigravity") ? `${harnessLabel(state.harness)} 尚未登录。请在终端运行 ${state.harness === "codex" ? "codex login" : "agy"} 完成登录后重新发送。` : `无法启动 ${harnessLabel(state.harness)}：${event.message}` }));
      }
      return append(state, (id) => ({ kind: "notice", id, level: "warn", text: `设置未生效：${event.message}` }));
  }
}
