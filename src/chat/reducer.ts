import type { SessionEvent, UiMode } from "../bridge/types";
import { harnessLabel } from "../harness";
import { msg } from "../locale";
import { reduceAcpEvent } from "./acp-reducer";
import { isImageAnchorBlockAt } from "./composer-model";
import { requestRetry } from "./retry";
import { normalizeQuestions } from "./questions";
import { setDirectToolStatus, observeExternalTool, receiveExternal } from "./external-subagents";
import { isExternalTask, findShellCommand, isTerminalTaskStatus, recordFinishedTask, reduceShellTasks, removeShellTask, shellTaskName, shellTaskOutcome } from "./shell-tasks";
import { extractChildSessionId, mergeDiscoveredSubagents, settleRunningSubagents, upsertSubagent } from "./subagents";
import type { Block, ChatState, ContextUsage, Item, LocalAction, RateLimitWindow, SessionUsage, SubagentEntry, UserImage } from "./types";

export type ChatEvent = SessionEvent | LocalAction;

const COMPACT_SUMMARY_PREFIX =
  "This session is being continued from a previous conversation that ran out of context.";
const STREAM_RECOVERY_PROMPT =
  "Your response above was cut off mid-stream. Resume directly from where it stops — no apology, no recap. If none of it survived, answer the request from the start.";
const HIDDEN_USER_PREFIXES = [
  "<local-command",
  "<system-reminder",
  "<command-",
  COMPACT_SUMMARY_PREFIX,
];
export const INTERRUPTED_TURN_LABEL = "用户已取消执行";
const INTERRUPTED_USER_MARKER_RE = /^\[Request interrupted by user(?:\b[^\]]*)?\]$/i;
const INTERRUPTED_TERMINAL_REASONS = new Set([
  "interrupted",
  "cancelled",
  "canceled",
  "user_cancelled",
  "user_canceled",
  "aborted",
  "aborted_tools",
  "aborted_streaming",
]);

export function isInterruptedUserText(text: string): boolean {
  return INTERRUPTED_USER_MARKER_RE.test(text.trim());
}

function isInterruptedTerminalReason(reason: unknown): boolean {
  if (typeof reason !== "string") return false;
  const normalized = reason.trim().toLowerCase();
  if (!normalized) return false;
  return (
    INTERRUPTED_TERMINAL_REASONS.has(normalized) ||
    normalized.startsWith("aborted_") ||
    normalized.startsWith("interrupt")
  );
}

function isAbortErrorText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (isInterruptedUserText(trimmed)) return true;
  return /^(?:request\s+(?:was\s+)?aborted|operation\s+(?:was\s+)?aborted|aborted|cancelled|canceled)\.?$/i.test(
    trimmed,
  );
}

function isInterruptedResult(message: Record<string, unknown>, state: ChatState): boolean {
  if (isInterruptedTerminalReason(message.terminal_reason)) return true;
  if (typeof message.subtype === "string" && isInterruptedTerminalReason(message.subtype)) return true;
  const resultText = typeof message.result === "string" ? message.result : "";
  if (resultText && isInterruptedUserText(resultText)) return true;
  if (state.interruptRequested && !state.authRequired) {
    const completed =
      typeof message.terminal_reason === "string" &&
      message.terminal_reason.trim().toLowerCase() === "completed";
    if (!completed) return true;
  }
  return false;
}
const DEFAULT_CONTEXT_WINDOW = 200_000;
const EXTENDED_CONTEXT_WINDOW = 1_000_000;
const MAX_STDERR_LINES = 12;
const MAX_SUBAGENT_LOG = 40;

export const EMPTY_SESSION_USAGE: SessionUsage = {
  totalCostUsd: 0,
  inputTokens: 0,
  cacheTokens: 0,
  outputTokens: 0,
  turns: 0,
};

export function createChatState(overrides: Partial<ChatState> = {}): ChatState {
  return {
    harness: "claude",
    items: [],
    shellTasks: [],
    status: "idle",
    cliMode: "default",
    pending: [],
    authRequired: false,
    sessionUsage: { ...EMPTY_SESSION_USAGE },
    stderrTail: [],
    promptSuggestion: null,
    interruptRequested: false,
    syntheticInterruptedTurnEndId: null,
    seq: 0,
    ...overrides,
  };
}

export function toUiMode(permissionMode: unknown): UiMode {
  if (permissionMode === "acceptEdits" || permissionMode === "plan" || permissionMode === "auto") {
    return permissionMode;
  }
  return "default";
}

export function reduceChat(state: ChatState, event: ChatEvent, now: number): ChatState {
  if (state.status === "running" && !state.interruptRequested && !state.acp?.replay) {
    const retry = requestRetry(event, now);
    if (retry) return { ...state, retry: retry.recovered ? undefined : retry, retried: true };
  }
  let next = reduceEvent(state, event, now);
  if (state.retried) {
    if (next.status !== "running" || next.interruptRequested || event.kind === "local_user") {
      next = { ...next, retry: undefined, retried: undefined };
    } else if (state.retry && (next.pending.length || isModelProgress(event))) {
      next = { ...next, retry: undefined };
    }
  }
  if (next.shellTasks === state.shellTasks || event.kind === "local_history") return next;
  return keepFinishedTasks(state, next, event, now);
}

function isModelProgress(event: ChatEvent): boolean {
  if (event.kind === "cli" && event.value.parent_tool_use_id == null) {
    if (event.value.type === "assistant") return true;
    if (event.value.type !== "stream_event") return false;
    const type = (event.value.event as StreamEvent | undefined)?.type;
    return type === "message_start" || type === "content_block_start" || type === "content_block_delta";
  }
  if (event.kind !== "acp_update") return false;
  const type = (event.update as { sessionUpdate?: string } | null)?.sessionUpdate;
  return type === "agent_message_chunk" || type === "agent_thought_chunk" || type === "tool_call" ||
    type === "tool_call_update" || type === "plan";
}

/** Commands leave the running list in many ways; all of them end up in the finished list here. */
function keepFinishedTasks(previous: ChatState, next: ChatState, event: ChatEvent, now: number): ChatState {
  let finished = next.finishedShellTasks;
  for (const task of previous.shellTasks) {
    if (!task.backgrounded || next.shellTasks.some((entry) => entry.id === task.id)) continue;
    if (finished?.some((entry) => entry.id === task.id)) continue;
    const status = event.kind === "cli" ? (event.value.patch as { status?: unknown } | undefined)?.status
      : event.kind === "acp_update" ? acpFinishedStatus(event.update) : "stopped";
    finished = recordFinishedTask(finished, { ...task, outcome: shellTaskOutcome(status), endedAt: now });
  }
  return finished === next.finishedShellTasks ? next : { ...next, finishedShellTasks: finished };
}

function acpFinishedStatus(rawUpdate: unknown): unknown {
  if (!rawUpdate || typeof rawUpdate !== "object" || Array.isArray(rawUpdate)) return undefined;
  const update = rawUpdate as Record<string, unknown>;
  const status = update.status;
  const rawOutput = update.rawOutput && typeof update.rawOutput === "object" && !Array.isArray(update.rawOutput)
    ? (update.rawOutput as Record<string, unknown>)
    : undefined;
  const exitCode = typeof rawOutput?.exit_code === "number" ? rawOutput.exit_code : undefined;
  if (status === "completed" && exitCode !== undefined && exitCode !== 0) return "failed";
  if (status === "failed") {
    const output = typeof update.rawOutput === "string"
      ? update.rawOutput
      : typeof rawOutput?.output === "string"
        ? rawOutput.output
        : "";
    if (exitCode === -1 && /terminated by signal|cancel(?:ed|led)/i.test(output)) return "stopped";
  }
  return status;
}

function reduceEvent(state: ChatState, event: ChatEvent, now: number): ChatState {
  switch (event.kind) {
    case "external_subagent":
      return receiveExternal(state, event.update);
    case "acp_preview":
    case "acp_ready":
    case "acp_update":
    case "acp_config":
    case "acp_permission":
    case "acp_question":
    case "acp_turn_end":
    case "acp_error":
      return reduceAcpEvent(state, event, now);
    case "local_acp_replay":
      return reduceAcpEvent(state, event, now);
    case "cli":
      return reduceCliMessage(state, event.value, now);
    case "init":
      return { ...state, init: event.response, cliMode: toUiMode(event.response.current_permission_mode) };
    case "permission_request":
      if (state.pending.some((request) => request.requestId === event.requestId)) return state;
      return {
        ...state,
        pending: [
          ...state.pending,
          {
            requestId: event.requestId,
            toolName: event.toolName,
            input: event.input,
            ...(event.toolName === "AskUserQuestion" ? { question: { source: "claude" as const, fields: normalizeQuestions(event.input.questions, "claude"), blocking: true, asyncMessage: false } } : {}),
            toolUseId: event.toolUseId,
            description: event.description,
            ...(event.decisionReason !== undefined ? { decisionReason: event.decisionReason } : {}),
            ...(event.permissionSuggestions !== undefined ? { permissionSuggestions: event.permissionSuggestions } : {}),
            ...(event.agentId !== undefined ? { agentId: event.agentId } : {}),
          },
        ],
      };
    case "permission_cancelled":
      return {
        ...state,
        pending: state.pending.filter((request) => request.requestId !== event.requestId),
        ...(state.acp ? { acp: { ...state.acp, optionalQuestions: (state.acp.optionalQuestions ?? []).filter((request) => request.requestId !== event.requestId) } } : {}),
      };
    case "control_error":
      return appendItem(state, (id) => ({ kind: "notice", id, level: "error", text: event.error }));
    case "stderr": {
      const trimmed = event.line.trim();
      if (!trimmed) return state;
      const stderrTail =
        state.stderrTail.length >= MAX_STDERR_LINES
          ? [...state.stderrTail.slice(state.stderrTail.length - MAX_STDERR_LINES + 1), trimmed]
          : [...state.stderrTail, trimmed];
      return { ...state, stderrTail };
    }
    case "token_speed": {
      const outputTokens = Number(event.outputTokens);
      const durationMs = Number(event.durationMs);
      if (!Number.isFinite(outputTokens) || outputTokens <= 0 || !Number.isFinite(durationMs) || durationMs <= 0) {
        return state;
      }
      const lastTps = (outputTokens * 1000) / durationMs;
      if (!Number.isFinite(lastTps) || lastTps <= 0) return state;
      const prev = state.tokenSpeed;
      return {
        ...state,
        tokenSpeed: {
          lastTps,
          lastOutputTokens: outputTokens,
          lastDurationMs: durationMs,
          totalOutputTokens: (prev?.totalOutputTokens ?? 0) + outputTokens,
          totalDurationMs: (prev?.totalDurationMs ?? 0) + durationMs,
          samples: (prev?.samples ?? 0) + 1,
        },
      };
    }
    case "exit": {
      if (state.status === "exited") return state;
      const detail =
        event.code !== 0 && event.code !== null && state.stderrTail.length > 0
          ? state.stderrTail.join("\n")
          : undefined;
      const exited = {
        ...state,
        status: "exited" as const,
        shellTasks: [],
        pending: [],
        ...(state.acp ? { acp: { ...state.acp, replay: undefined, optionalQuestions: [] } } : {}),
        ...(state.subagents ? { subagents: settleRunningSubagents(state.subagents, "interrupted", now) } : {}),
        interruptRequested: false,
        syntheticInterruptedTurnEndId: null,
        items: settleItems(state.items, "interrupted", now),
      };
      if (state.harness !== "claude" && (event.code === null || event.code === 0) && state.status !== "running") {
        return exited;
      }
      return appendItem(exited, (id) => ({
        kind: "notice",
        id,
        level: "warn",
        text: msg("{label} 进程已退出（退出码 {code}）", {
          label: harnessLabel(state.harness),
          code: event.code ?? msg("未知"),
        }),
        ...(detail ? { detail } : {}),
      }));
    }
    case "local_user":
      return {
        ...appendItem(state, (id) => ({
          kind: "user",
          id,
          text: event.text,
          images: event.images,
          timestamp: event.timestamp ?? now,
          ...(event.attachments ? { attachments: event.attachments } : {}),
          ...(event.segments ? { segments: event.segments } : {}),
        })),
        status: "running",
        promptSuggestion: null,
        interruptRequested: false,
        syntheticInterruptedTurnEndId: null,
      };
    case "local_status":
      if (event.status === "starting") return { ...state, status: event.status, stderrTail: [], shellTasks: [] };
      if (event.status === "exited") return {
        ...state, status: event.status, shellTasks: [],
        ...(state.subagents ? { subagents: settleRunningSubagents(state.subagents, "interrupted", now) } : {}),
        ...(state.acp ? { acp: { ...state.acp, replay: undefined, optionalQuestions: [] } } : {}),
      };
      return { ...state, status: event.status };
    case "local_denied": {
      const updated = updateTool(state, event.toolUseId, (tool) => ({ ...tool, status: "denied" }));
      if (state.harness !== "antigravity") return setDirectToolStatus(updated, event.toolUseId, "failed", now);
      const shellTasks = removeShellTask(state.shellTasks, event.toolUseId);
      return shellTasks === state.shellTasks ? updated : { ...updated, shellTasks };
    }
    case "local_resolve":
      return { ...state, pending: state.pending.filter((request) => request.requestId !== event.requestId) };
    case "local_notice":
      return appendItem(state, (id) => ({ kind: "notice", id, level: event.level, text: event.text }));
    case "local_history": {
      const seeded = createChatState({
        sessionId: event.sessionId,
        cwd: event.cwd,
        truncatedHistory: event.truncated,
        status: "idle",
      });
      const loaded = event.lines.reduce((acc, line) => reduceCliMessage(acc, line, now), seeded);
      return {
        ...loaded,
        status: "idle",
        shellTasks: [],
        ...(loaded.subagents ? { subagents: settleRunningSubagents(loaded.subagents, "interrupted", now) } : {}),
        interruptRequested: false,
        syntheticInterruptedTurnEndId: null,
        items: settleItems(loaded.items, "interrupted"),
      };
    }
    case "local_subagents_sync": {
      const subagents = mergeDiscoveredSubagents(state.subagents, event.summaries, {
        preferDiscoveredStatus: state.harness === "antigravity",
      });
      return subagents === state.subagents ? state : { ...state, subagents };
    }
    case "local_mode":
      return { ...state, cliMode: event.mode === "bypass" ? "default" : event.mode };
    case "local_auth":
      return { ...state, authRequired: event.authRequired };
    case "local_interrupt": {
      const active = event.active ?? true;
      return {
        ...state,
        interruptRequested: active,
      };
    }
    case "local_cancel": {
      let cancelled = state;
      if (event.beforeSend) {
        cancelled = { ...state, interruptRequested: false, syntheticInterruptedTurnEndId: null };
      } else {
        const currentTurn = [...state.items].reverse().find(item => item.kind === "user" || item.kind === "turn_end");
        const interrupted = { ...state, interruptRequested: true };
        cancelled = currentTurn?.kind === "user"
          ? recordInterruptedTurn(interrupted, now)
          : appendItem(interrupted, id => ({ kind: "notice", id, level: "info", text: msg("用户已取消执行") }));
      }
      return {
        ...cancelled,
        status: "idle",
        pending: [],
        shellTasks: [],
        promptSuggestion: null,
        ...(state.subagents ? { subagents: settleRunningSubagents(state.subagents, "interrupted", now) } : {}),
        ...(state.acp ? { acp: { ...state.acp, replay: undefined, optionalQuestions: [] } } : {}),
      };
    }
    case "local_rewind": {
      const cut = state.items.findIndex((item) => item.id === event.beforeItemId);
      return {
        ...state,
        items: cut >= 0 ? state.items.slice(0, cut) : state.items,
        pending: [],
        status: "idle",
        shellTasks: [],
        promptSuggestion: null,
        interruptRequested: false,
        syntheticInterruptedTurnEndId: null,
        sessionId: event.sessionId,
        tokenSpeed: undefined,
        ...(state.harness === "codex" && state.acp ? {
          acp: { ...state.acp, optionalQuestions: [] }, contextUsage: undefined,
        } : {}),
      };
    }
  }
}

function reduceCliMessage(state: ChatState, message: Record<string, unknown>, now: number): ChatState {
  switch (message.type) {
    case "stream_event":
      if (typeof message.parent_tool_use_id === "string") {
        const updated = reduceSubagentStreamEvent(state, message.parent_tool_use_id, message.event as StreamEvent | undefined);
        return reduceClaudeSubagentLiveMessage(updated, message.parent_tool_use_id, message, now);
      }
      if (message.parent_tool_use_id != null) return state;
      return reduceStreamEvent(state, message.event as StreamEvent, now);
    case "assistant":
      return reduceAssistant(state, message, now);
    case "user":
      return reduceUser(state, message, now);
    case "result":
      return reduceResult(state, message, now);
    case "system":
      return reduceSystem(state, message, now);
    case "prompt_suggestion": {
      const raw = message.suggestion ?? message.prompt ?? message.text;
      if (typeof raw !== "string") return state;
      const trimmed = raw.trim();
      if (!trimmed) return state;
      return { ...state, promptSuggestion: trimmed };
    }
    default:
      return state;
  }
}

interface StreamEvent {
  type: string;
  message?: { id: string; model?: string; usage?: Record<string, unknown> };
  usage?: Record<string, unknown>;
  index?: number;
  content_block?: Record<string, unknown>;
  delta?: Record<string, unknown>;
}

function inferContextWindow(model?: string, existing?: number): number {
  if (model && model.toLowerCase().includes("[1m]")) return EXTENDED_CONTEXT_WINDOW;
  if (existing && existing > 0) return existing;
  return DEFAULT_CONTEXT_WINDOW;
}

function extractContextUsage(
  rawUsage: unknown,
  model: string | undefined,
  prev: ContextUsage | undefined,
): ContextUsage | undefined {
  if (!rawUsage || typeof rawUsage !== "object") return prev;
  if (model === "<synthetic>") return prev;
  const u = rawUsage as Record<string, unknown>;
  const hasInputFields =
    u.input_tokens !== undefined ||
    u.cache_read_input_tokens !== undefined ||
    u.cache_creation_input_tokens !== undefined;
  const inputTokens = hasInputFields ? (Number(u.input_tokens ?? 0) || 0) : (prev?.inputTokens ?? 0);
  const cacheReadTokens = hasInputFields ? (Number(u.cache_read_input_tokens ?? 0) || 0) : (prev?.cacheReadTokens ?? 0);
  const cacheCreationTokens = hasInputFields ? (Number(u.cache_creation_input_tokens ?? 0) || 0) : (prev?.cacheCreationTokens ?? 0);
  const outputTokens = u.output_tokens !== undefined ? (Number(u.output_tokens ?? 0) || 0) : (prev?.outputTokens ?? 0);
  if (inputTokens + cacheReadTokens + cacheCreationTokens + outputTokens === 0) return prev;
  const nextModel = model ?? prev?.model;
  return {
    inputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    outputTokens,
    contextWindow: inferContextWindow(nextModel, prev?.contextWindow),
    ...(nextModel ? { model: nextModel } : {}),
  };
}

function reduceStreamEvent(state: ChatState, event: StreamEvent, now: number): ChatState {
  switch (event.type) {
    case "message_start": {
      const messageId = event.message?.id ?? "";
      const nextUsage = extractContextUsage(
        event.message?.usage,
        typeof event.message?.model === "string" ? event.message.model : state.model,
        state.contextUsage,
      );
      if (findAssistant(state.items, messageId) >= 0) {
        return nextUsage !== state.contextUsage ? { ...state, contextUsage: nextUsage } : state;
      }
      const next = appendItem(state, (id) => ({ kind: "assistant", id, messageId, blocks: [], streamed: true }));
      return nextUsage !== state.contextUsage ? { ...next, contextUsage: nextUsage } : next;
    }
    case "message_delta": {
      const nextUsage = extractContextUsage(event.usage, state.model, state.contextUsage);
      return nextUsage !== state.contextUsage ? { ...state, contextUsage: nextUsage } : state;
    }
    case "content_block_start": {
      const block = blockFromContent(event.content_block ?? {}, now);
      const next = updateStreamedMessage(state, (item) => ({ ...item, blocks: setBlock(item.blocks, event.index ?? 0, block) }));
      return syncClaudeAgentBlocks(next, [block], now);
    }
    case "content_block_delta": {
      const at = event.index ?? 0;
      return updateStreamedMessage(state, (item) => ({ ...item, blocks: patchBlock(item.blocks, at, event.delta ?? {}) }));
    }
    case "content_block_stop": {
      const at = event.index ?? 0;
      const next = updateStreamedMessage(state, (item) => ({ ...item, blocks: finishBlock(item.blocks, at, now) }));
      const streamedIdx = findLastStreamed(next.items);
      const stoppedItem = streamedIdx >= 0 ? next.items[streamedIdx] : undefined;
      const stoppedBlock = stoppedItem?.kind === "assistant" ? stoppedItem.blocks[at] : undefined;
      return stoppedBlock ? syncClaudeAgentBlocks(next, [stoppedBlock], now) : next;
    }
    default:
      return state;
  }
}

function parseTimestamp(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : undefined;
  }
  return undefined;
}

function reduceAssistant(state: ChatState, message: Record<string, unknown>, now: number): ChatState {
  if (message.error === "authentication_failed") return { ...state, authRequired: true };
  const body = message.message as {
    id: string;
    model?: string;
    usage?: Record<string, unknown>;
    content: Record<string, unknown>[];
  };
  const parentId = message.parent_tool_use_id;
  if (typeof parentId === "string") {
    const updated = reduceSubagentAssistant(state, parentId, body?.content);
    return reduceClaudeSubagentLiveMessage(updated, parentId, message, now);
  }
  if (message.isSidechain === true) return state;

  const uuid = typeof message.uuid === "string" ? message.uuid : undefined;
  const timestamp = parseTimestamp(message.timestamp);
  const subagentTs = timestamp ?? now;
  const nextContextUsage = extractContextUsage(
    body.usage,
    typeof body.model === "string" ? body.model : state.model,
    state.contextUsage,
  );
  const baseState = nextContextUsage !== state.contextUsage ? { ...state, contextUsage: nextContextUsage } : state;

  const index = findAssistant(baseState.items, body.id);
  if (index >= 0) {
    const existing = baseState.items[index];
    if (existing.kind === "assistant" && existing.streamed) {
      const nextState = replaceItem(baseState, index, (item) =>
        item.kind === "assistant"
          ? {
              ...upsertToolBlocks(item, body.content),
              ...(uuid ? { uuid } : {}),
              ...(timestamp !== undefined ? { timestamp } : {}),
            }
          : item,
      );
      const updatedItem = nextState.items[index];
      return updatedItem?.kind === "assistant"
        ? syncClaudeAgentBlocks(nextState, updatedItem.blocks, subagentTs)
        : nextState;
    }
    const mappedBlocks = mapContent(body.content, now);
    const nextState = replaceItem(baseState, index, (item) => ({
      ...item,
      blocks: [...(item.kind === "assistant" ? item.blocks : []), ...mappedBlocks],
      ...(uuid ? { uuid } : {}),
      ...(timestamp !== undefined ? { timestamp } : {}),
    }));
    return syncClaudeAgentBlocks(nextState, mappedBlocks, subagentTs);
  }
  const mappedBlocks = mapContent(body.content, now);
  const nextState = appendItem(baseState, (id) => ({
    kind: "assistant",
    id,
    messageId: body.id,
    blocks: mappedBlocks,
    streamed: false,
    ...(uuid ? { uuid } : {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
  }));
  return syncClaudeAgentBlocks(nextState, mappedBlocks, subagentTs);
}

function isInterruptedUserMessage(message: Record<string, unknown>): boolean {
  if (message.interruptedByCancel === true) return true;
  const body = message.message as { content?: unknown } | undefined;
  if (!body) return false;
  if (typeof body.content === "string") {
    return isInterruptedUserText(body.content);
  }
  if (Array.isArray(body.content)) {
    const blocks = body.content as Record<string, unknown>[];
    const hasImage = blocks.some((b) => b.type === "image");
    const hasToolResult = blocks.some((b) => b.type === "tool_result");
    const textBlocks = blocks.filter((b) => b.type === "text");
    if (!hasImage && !hasToolResult && textBlocks.length > 0) {
      return textBlocks.every((b) => isInterruptedUserText(String(b.text ?? "")));
    }
  }
  return false;
}

function applyToolResults(
  state: ChatState,
  blocks: Record<string, unknown>[],
  message?: Record<string, unknown>,
  now?: number,
): { state: ChatState; sawInterruptedToolResult: boolean } {
  let next = state;
  let sawInterruptedToolResult = false;
  const tur =
    message?.toolUseResult && typeof message.toolUseResult === "object" && !Array.isArray(message.toolUseResult)
      ? (message.toolUseResult as Record<string, unknown>)
      : undefined;
  const msgTs = parseTimestamp(message?.timestamp) ?? now;

  for (const block of blocks) {
    if (block.type !== "tool_result") continue;
    const text = toolResultText(block.content);
    const interruptedResult = isInterruptedUserText(text);
    if (interruptedResult) sawInterruptedToolResult = true;
    const isError = block.is_error === true;
    const toolUseId = String(block.tool_use_id);
    let matchedToolName = "";
    let deniedTool = false;
    next = updateTool(next, toolUseId, (tool) => {
      matchedToolName = tool.name;
      deniedTool = tool.status === "denied";
      return {
        ...tool,
        status: interruptedResult
          ? (tool.status === "denied" ? "denied" : "interrupted")
          : isError
            ? (tool.status === "denied" ? "denied" : "error")
            : "done",
        result: { text, isError: interruptedResult ? false : isError },
      };
    });

    if (matchedToolName === "Bash" && !next.shellTasks.some(task => task.toolUseId === toolUseId && task.backgrounded)) {
      next = setDirectToolStatus(next, toolUseId, interruptedResult ? "interrupted"
        : isError || deniedTool ? "failed" : "completed", msgTs ?? Date.now());
    }
    const existingSub = next.subagents?.[toolUseId];
    if (existingSub || matchedToolName === "Agent" || matchedToolName === "Task") {
      const rawTurAgent = typeof tur?.agentId === "string" && tur.agentId.trim()
        ? tur.agentId.trim().replace(/^agent-/, "")
        : undefined;
      const agentId = rawTurAgent || extractChildSessionId("Agent", {}, text) || existingSub?.sessionId;
      const turStatus = typeof tur?.status === "string" ? tur.status.toLowerCase() : "";
      const terminalStatus =
        interruptedResult || turStatus === "interrupted" || turStatus === "cancelled" || turStatus === "stopped"
          ? "interrupted"
          : isError || deniedTool || turStatus === "error" || turStatus === "failed"
            ? "failed"
            : "completed";
      next = {
        ...next,
        subagents: upsertSubagent(
          next.subagents,
          {
            id: toolUseId,
            sessionId: agentId,
            toolUseId,
            status: terminalStatus,
            summary: text || undefined,
            ...(msgTs !== undefined ? { updatedAtMs: msgTs } : {}),
            inspectable: Boolean(agentId || existingSub?.liveItems?.length),
          },
          {
            id: `${toolUseId}:${terminalStatus}`,
            kind: terminalStatus,
            ...(text ? { detail: text } : {}),
            ...(msgTs !== undefined ? { timestampMs: msgTs } : {}),
          },
        ),
      };
    }
  }
  return { state: next, sawInterruptedToolResult };
}

function recordInterruptedTurn(state: ChatState, now?: number): ChatState {
  const settled = settleItems(state.items, "interrupted", now);
  const lastIndex = settled.length - 1;
  const last = lastIndex >= 0 ? settled[lastIndex] : null;
  if (last && last.kind === "turn_end") {
    if (last.interrupted) {
      return settled === state.items ? state : { ...state, items: settled };
    }
    if (!last.isError || isAbortErrorText(last.text ?? "")) {
      const items = settled.slice();
      items[lastIndex] = {
        ...last,
        isError: false,
        interrupted: true,
        text: undefined,
      };
      return { ...state, items };
    }
    return settled === state.items ? state : { ...state, items: settled };
  }
  // Absorb a delayed synthetic cancel marker from the previous turn that arrived right after
  // a follow-up local_user was appended (before the CLI has echoed that new user turn).
  if (
    state.status === "running" &&
    !state.interruptRequested &&
    last &&
    last.kind === "user" &&
    !last.uuid &&
    lastIndex >= 1
  ) {
    const prev = settled[lastIndex - 1];
    if (prev && prev.kind === "turn_end") {
      if (prev.interrupted) {
        return settled === state.items ? state : { ...state, items: settled };
      }
      if (prev.isError && isAbortErrorText(prev.text ?? "")) {
        const items = settled.slice();
        items[lastIndex - 1] = {
          ...prev,
          isError: false,
          interrupted: true,
          text: undefined,
        };
        return { ...state, items };
      }
    }
  }
  const seq = state.seq + 1;
  const id = `i${seq}`;
  return {
    ...state,
    seq,
    syntheticInterruptedTurnEndId: id,
    items: [
      ...settled,
      {
        kind: "turn_end",
        id,
        durationMs: 0,
        costUsd: 0,
        inputTokens: 0,
        cacheTokens: 0,
        outputTokens: 0,
        isError: false,
        interrupted: true,
      },
    ],
  };
}

function extractUserPayload(message: Record<string, unknown>): {
  text: string;
  images: { mediaType: string; data: string }[];
} {
  const body = message.message as { content?: unknown } | undefined;
  if (!body) return { text: "", images: [] };
  if (typeof body.content === "string") {
    return { text: body.content, images: [] };
  }
  if (!Array.isArray(body.content)) return { text: "", images: [] };
  const blocks = body.content as Record<string, unknown>[];
  const texts = blocks
    .filter(
      (b, idx) =>
        b.type === "text" &&
        !isImageAnchorBlockAt(
          blocks,
          idx,
          (block) => (block.type === "text" ? String(block.text ?? "") : null),
          (block) => block.type === "image",
        ),
    )
    .map((b) => String(b.text ?? ""))
    .filter((t) => !isInterruptedUserText(t));
  const images = blocks
    .filter((b) => b.type === "image")
    .map((b) => {
      const source = b.source as { media_type: string; data: string };
      return { mediaType: source.media_type, data: source.data };
    });
  return { text: texts.join("\n"), images };
}

function isStreamRecoveryPrompt(message: Record<string, unknown>): boolean {
  const origin = message.origin as { kind?: unknown } | undefined;
  const synthetic = message.isSynthetic === true && (origin == null || origin.kind === "unclassified");
  if (origin?.kind !== "auto-continuation" && !synthetic) return false;
  if (message.client_composed === true || message.tool_use_result != null) return false;
  // Inspect the original blocks so extracting text cannot hide an image or tool result.
  const content = (message.message as { content?: unknown } | undefined)?.content;
  return content === STREAM_RECOVERY_PROMPT ||
    (Array.isArray(content) && content.length === 1 && content[0]?.type === "text" && content[0].text === STREAM_RECOVERY_PROMPT);
}

function reduceUser(state: ChatState, message: Record<string, unknown>, now?: number): ChatState {
  if (typeof message.parent_tool_use_id === "string") {
    return reduceClaudeSubagentLiveMessage(state, message.parent_tool_use_id, message, now ?? Date.now());
  }
  if (message.isSidechain === true) return state;

  const origin = message.origin as { kind?: unknown } | undefined;
  if (origin?.kind === "task-notification") {
    const { text } = extractUserPayload(message);
    return addTaskNotice(
      state,
      /<task-id>\s*([^<]+)\s*<\/task-id>/.exec(text)?.[1].trim(),
      /<status>\s*([\w-]+)\s*<\/status>/.exec(text)?.[1],
      /<summary>([^<]*)<\/summary>/.exec(text)?.[1],
      typeof message.uuid === "string" ? message.uuid : undefined,
      now,
      /<tool-use-id>\s*([^<]+)\s*<\/tool-use-id>/.exec(text)?.[1].trim(),
      /<output-file>\s*([^<]+)\s*<\/output-file>/.exec(text)?.[1].trim(),
    );
  }
  if (
    message.isMeta === true ||
    message.isCompactSummary === true ||
    message.isVisibleInTranscriptOnly === true
  ) {
    return state;
  }
  // A recovery replay must never acknowledge a pending user prompt.
  if (isStreamRecoveryPrompt(message)) {
    if (state.status !== "running" || state.interruptRequested || !hasAssistantInCurrentTurn(state.items)) return state;
    return { ...state, retried: true, retry: state.retry ?? { reason: "connection" } };
  }
  if (message.isSynthetic === true) {
    const { text } = extractUserPayload(message);
    const trimmedStart = text.trimStart();
    // Claude's live stream uses isSynthetic for skill content and compaction summaries.
    if (
      trimmedStart.startsWith("Base directory for this skill:") ||
      trimmedStart.startsWith(COMPACT_SUMMARY_PREFIX)
    ) {
      return state;
    }
  }

  const uuid = typeof message.uuid === "string" ? message.uuid : undefined;
  const timestamp = parseTimestamp(message.timestamp);

  if (isInterruptedUserMessage(message)) {
    const body = message.message as { content?: unknown } | undefined;
    let next = state;
    if (body && Array.isArray(body.content)) {
      next = applyToolResults(next, body.content as Record<string, unknown>[], message, now).state;
    }
    return recordInterruptedTurn(next, now);
  }

  if (message.isReplay === true) {
    if (uuid && state.items.some((item) => item.kind === "user" && item.uuid === uuid)) {
      return state;
    }
    const { text, images } = extractUserPayload(message);
    const trimmed = text.trim();

    let matchedIndex = -1;
    let sawTurnBoundaryAfter = false;
    for (let i = state.items.length - 1; i >= 0; i -= 1) {
      const item = state.items[i];
      if (item.kind === "assistant" || item.kind === "turn_end") {
        sawTurnBoundaryAfter = true;
        continue;
      }
      if (item.kind === "user" && !item.uuid) {
        if (!sawTurnBoundaryAfter || (trimmed && item.text.trim() === trimmed)) {
          matchedIndex = i;
          break;
        }
      }
    }

    if (matchedIndex >= 0) {
      if (!uuid && timestamp === undefined) return state;
      return replaceItem(state, matchedIndex, (current) =>
        current.kind === "user"
          ? {
              ...current,
              ...(uuid ? { uuid } : {}),
              ...(timestamp !== undefined && current.timestamp === undefined ? { timestamp } : {}),
            }
          : current,
      );
    }

    // No pre-existing local_user matched -> native mid-turn or post-result stdin-injected
    // message echoed by Claude CLI at the exact chronological position it took effect.
    const settledItems = settleThinkingBlocks(state.items, now);
    const baseState = settledItems === state.items ? state : { ...state, items: settledItems };
    const appended = addHistoryUser(baseState, text, images, uuid, timestamp ?? now);
    if (appended === baseState) return state;
    return {
      ...appended,
      status: "running",
      promptSuggestion: null,
      interruptRequested: false,
      syntheticInterruptedTurnEndId: null,
    };
  }

  const body = message.message as { content: unknown } | undefined;
  if (!body) return state;
  if (typeof body.content === "string") {
    if (isInterruptedUserText(body.content)) return recordInterruptedTurn(state, now);
    return addHistoryUser(state, body.content, [], uuid, timestamp);
  }
  if (!Array.isArray(body.content)) return state;

  const { state: afterTools, sawInterruptedToolResult } = applyToolResults(
    state,
    body.content as Record<string, unknown>[],
    message,
    now,
  );
  let next = afterTools;

  const contentBlocks = body.content as Record<string, unknown>[];
  const rawTexts = contentBlocks
    .filter(
      (b, idx) =>
        b.type === "text" &&
        !isImageAnchorBlockAt(
          contentBlocks,
          idx,
          (block) => (block.type === "text" ? String(block.text ?? "") : null),
          (block) => block.type === "image",
        ),
    )
    .map((b) => String(b.text ?? ""));
  const sawInterruptedText = rawTexts.some((t) => isInterruptedUserText(t));
  const texts = rawTexts.filter((t) => !isInterruptedUserText(t));

  const images = (body.content as Record<string, unknown>[])
    .filter((b) => b.type === "image")
    .map((b) => {
      const source = b.source as { media_type: string; data: string };
      return { mediaType: source.media_type, data: source.data };
    });

  if (sawInterruptedToolResult || sawInterruptedText) {
    next = recordInterruptedTurn(next, now);
  }
  if (texts.length === 0 && images.length === 0) return next;
  return addHistoryUser(next, texts.join("\n"), images, uuid, timestamp);
}

function addHistoryUser(
  state: ChatState,
  text: string,
  images: { mediaType: string; data: string }[],
  uuid?: string,
  timestamp?: number,
): ChatState {
  const trimmed = text.trim();
  if (HIDDEN_USER_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) return state;
  if (isInterruptedUserText(trimmed) && images.length === 0) return recordInterruptedTurn(state);
  if (!trimmed && images.length === 0) return state;
  const userImages: UserImage[] = images.map((image, index) => ({ ...image, id: `hist-${state.seq}-${index}` }));
  return appendItem(state, (id) => ({
    kind: "user",
    id,
    text: trimmed,
    images: userImages,
    ...(uuid ? { uuid } : {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
  }));
}

function hasAssistantInCurrentTurn(items: readonly Item[]): boolean {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item.kind === "assistant") return true;
    if (item.kind === "user" || item.kind === "turn_end") return false;
  }
  return false;
}

function reduceResult(state: ChatState, message: Record<string, unknown>, now: number): ChatState {
  const usage = (message.usage ?? {}) as {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  const isError = message.is_error === true;
  const inputTokens = usage.input_tokens ?? 0;
  const cacheTokens = (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
  const outputTokens = usage.output_tokens ?? 0;
  const costUsd = Number(message.total_cost_usd ?? 0);
  const durationMs = Number(message.duration_ms ?? 0);
  const resultText = typeof message.result === "string" ? message.result.trim() : "";
  const numTurns = typeof message.num_turns === "number" ? message.num_turns : null;

  const lastItem = state.items[state.items.length - 1];
  const hasSyntheticInterrupted = Boolean(
    state.syntheticInterruptedTurnEndId &&
      lastItem &&
      lastItem.kind === "turn_end" &&
      lastItem.id === state.syntheticInterruptedTurnEndId,
  );
  const interrupted = hasSyntheticInterrupted || isInterruptedResult(message, state);

  // Guard against a premature empty `result` emitted by the CLI before the assistant starts
  // responding (e.g. during cold-start / fork handshake): do not flip to idle or append a
  // misleading 0.0s turn_end while the CLI is still running.
  if (
    (state.status === "running" || state.status === "starting") &&
    !isError &&
    !interrupted &&
    durationMs === 0 &&
    numTurns === 0 &&
    !resultText &&
    inputTokens === 0 &&
    cacheTokens === 0 &&
    outputTokens === 0 &&
    costUsd === 0 &&
    !hasAssistantInCurrentTurn(state.items)
  ) {
    return state;
  }

  let contextWindow = state.contextUsage?.contextWindow ?? inferContextWindow(state.model);
  let contextModel = state.contextUsage?.model ?? state.model;
  const modelUsage = message.modelUsage;
  if (modelUsage && typeof modelUsage === "object") {
    let largestWindow = 0;
    for (const [name, entry] of Object.entries(modelUsage as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object") continue;
      const win = Number((entry as { contextWindow?: unknown }).contextWindow ?? 0);
      if (win > largestWindow) {
        largestWindow = win;
        contextModel = name;
      }
    }
    if (largestWindow > 0) contextWindow = largestWindow;
  }

  let nextContextUsage = state.contextUsage;
  if (nextContextUsage) {
    if (nextContextUsage.contextWindow !== contextWindow || (contextModel && nextContextUsage.model !== contextModel)) {
      nextContextUsage = {
        ...nextContextUsage,
        contextWindow,
        ...(contextModel ? { model: contextModel } : {}),
      };
    }
  } else if (inputTokens + cacheTokens + outputTokens > 0) {
    nextContextUsage = {
      inputTokens,
      cacheReadTokens: usage.cache_read_input_tokens ?? 0,
      cacheCreationTokens: usage.cache_creation_input_tokens ?? 0,
      outputTokens,
      contextWindow,
      ...(contextModel ? { model: contextModel } : {}),
    };
  }

  const prevSession = state.sessionUsage ?? EMPTY_SESSION_USAGE;
  const nextSessionUsage: SessionUsage = {
    totalCostUsd: prevSession.totalCostUsd + costUsd,
    inputTokens: prevSession.inputTokens + inputTokens,
    cacheTokens: prevSession.cacheTokens + cacheTokens,
    outputTokens: prevSession.outputTokens + outputTokens,
    turns: prevSession.turns + 1,
  };

  const effectiveIsError = interrupted ? false : isError;

  for (const sub of Object.values(state.subagents ?? {})) {
    if (sub.source === "direct" && sub.status === "running" && !state.shellTasks.some(t => t.toolUseId === sub.toolUseId && t.backgrounded)) {
      state = setDirectToolStatus(state, sub.toolUseId, interrupted ? "interrupted" : "failed", now);
    }
  }
  const finished: ChatState = {
    ...state,
    status: "idle" as const,
    pending: [],
    authRequired: effectiveIsError ? state.authRequired : false,
    interruptRequested: false,
    syntheticInterruptedTurnEndId: null,
    items: settleItems(state.items, interrupted ? "interrupted" : "error", now),
    contextUsage: nextContextUsage,
    sessionUsage: nextSessionUsage,
  };

  if (hasSyntheticInterrupted) {
    const idx = finished.items.length - 1;
    return replaceItem(finished, idx, (current) => ({
      kind: "turn_end",
      id: current.id,
      durationMs,
      costUsd,
      inputTokens,
      cacheTokens,
      outputTokens,
      isError: false,
      interrupted: true,
      text: undefined,
    }));
  }

  return appendItem(finished, (id) => ({
    kind: "turn_end",
    ...(state.retried ? { retried: true } : {}),
    id,
    durationMs,
    costUsd,
    inputTokens,
    cacheTokens,
    outputTokens,
    isError: effectiveIsError,
    ...(interrupted ? { interrupted: true } : {}),
    text: effectiveIsError ? String(message.result ?? "") : undefined,
  }));
}

function rateLimitLabel(key: string): string | undefined {
  switch (key) {
    case "five_hour": return msg("5 小时额度");
    case "seven_day": return msg("每周额度");
    case "seven_day_sonnet": return msg("Sonnet 每周额度");
    case "seven_day_opus": return msg("Opus 每周额度");
    case "overage": return msg("超额用量");
    default: return undefined;
  }
}

function normalizeUsedPercent(raw: unknown, scale = 1): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  const pct = raw * scale;
  return Math.max(0, Math.min(100, Math.round(pct * 10) / 10));
}

function normalizeResetMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : undefined;
  }
  return undefined;
}

export function parseRateLimitEvent(message: Record<string, unknown>, now: number): RateLimitWindow[] {
  const out: RateLimitWindow[] = [];
  const pushWindow = (key: string, info: Record<string, unknown>) => {
    const usedPercent =
      normalizeUsedPercent(info.used_percentage) ??
      normalizeUsedPercent(info.usedPercentage) ??
      // Only `utilization` is a 0-1 fraction here; 1 in the percentage fields means 1%.
      normalizeUsedPercent(info.utilization, 100);
    if (usedPercent === null) return;
    const resetsAtMs = normalizeResetMs(info.resets_at ?? info.resetsAt);
    const status = typeof info.status === "string" ? info.status : undefined;
    out.push({
      key,
      label: rateLimitLabel(key) ?? key.replace(/_/g, " "),
      group: msg("Claude 订阅额度"),
      usedPercent,
      ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
      ...(status ? { status } : {}),
      updatedAtMs: now,
    });
  };

  if (message.type === "rate_limit_event" && message.rate_limit_info && typeof message.rate_limit_info === "object") {
    const info = message.rate_limit_info as Record<string, unknown>;
    const key = String(info.rateLimitType ?? info.rate_limit_type ?? "five_hour");
    pushWindow(key, info);
  }

  if (message.rate_limits && typeof message.rate_limits === "object") {
    for (const [key, entry] of Object.entries(message.rate_limits as Record<string, unknown>)) {
      if (entry && typeof entry === "object") {
        pushWindow(key, entry as Record<string, unknown>);
      }
    }
  }

  return out;
}

function reduceSystem(state: ChatState, message: Record<string, unknown>, now: number): ChatState {
  if (message.subtype === "task_notification") {
    return addTaskNotice(
      state,
      typeof message.task_id === "string" ? message.task_id : undefined,
      typeof message.status === "string" ? message.status : undefined,
      typeof message.summary === "string" ? message.summary : undefined,
      typeof message.uuid === "string" ? message.uuid : undefined,
      now,
      typeof message.tool_use_id === "string" ? message.tool_use_id : undefined,
      typeof message.output_file === "string" ? message.output_file : undefined,
    );
  }
  if (message.subtype === "init") {
    return {
      ...state,
      sessionId: String(message.session_id ?? state.sessionId ?? ""),
      model: typeof message.model === "string" ? message.model : state.model,
      cwd: typeof message.cwd === "string" ? message.cwd : state.cwd,
      cliMode: toUiMode(message.permissionMode),
    };
  }
  if (message.subtype === "status" && message.permissionMode !== undefined) {
    return { ...state, cliMode: toUiMode(message.permissionMode) };
  }
  if (message.subtype === "compact_boundary" || message.subtype === "compact") {
    const reset = { ...state, contextUsage: undefined };
    return appendItem(reset, (id) => ({
      kind: "notice",
      id,
      level: "info",
      text: msg("上下文已压缩"),
      divider: true,
    }));
  }
  if (state.status === "exited") return state;
  const shellTasks = reduceShellTasks(state.shellTasks, message, now, state.items);
  if (message.subtype === "background_tasks_changed" && shellTasks !== state.shellTasks) {
    for (const task of state.shellTasks) {
      if (task.backgrounded && !shellTasks.some(t => t.id === task.id)) {
        state = setDirectToolStatus(state, task.toolUseId, "interrupted", now);
      }
    }
    for (const task of shellTasks) {
      if (task.backgrounded) state = setDirectToolStatus(state, task.toolUseId, "running", now);
    }
  }
  if (message.subtype === "task_updated" || message.subtype === "task_started") {
    const status = (message.patch as { status?: unknown })?.status;
    const task = [...shellTasks, ...state.shellTasks].find(entry => entry.id === message.task_id);
    if (task?.backgrounded) {
      state = setDirectToolStatus(state, task.toolUseId, !isTerminalTaskStatus(status) ? "running"
        : status === "completed" ? "completed" : status === "failed" ? "failed" : "interrupted", now);
    }
  }
  return shellTasks === state.shellTasks ? state : { ...state, shellTasks };
}

function addTaskNotice(
  state: ChatState,
  taskId?: string,
  status?: string,
  summary?: string,
  uuid?: string,
  now?: number,
  toolUseId?: string,
  outputFile?: string,
): ChatState {
  // Subagents send the same notification; only shell commands have something to open here.
  const command = findShellCommand(state.items, toolUseId);
  const shell = state.shellTasks.find((entry) => entry.id === taskId) ??
    state.finishedShellTasks?.find((entry) => entry.id === taskId) ??
    (taskId && command ? { id: taskId, toolUseId, command, startedAt: 0, backgrounded: true } : undefined);
  if (shell && isTerminalTaskStatus(status)) {
    state = setDirectToolStatus(state, shell.toolUseId, status === "completed" ? "completed"
      : status === "failed" ? "failed" : "interrupted", now ?? Date.now());
    state = { ...state, finishedShellTasks: recordFinishedTask(state.finishedShellTasks, {
      ...shell, outcome: shellTaskOutcome(status), outputFile, ...(shell.startedAt ? { endedAt: now } : {}),
    }) };
  }
  const task = shell && { id: shell.id, name: shellTaskName(shell) };
  if (isTerminalTaskStatus(status)) {
    const shellTasks = removeShellTask(state.shellTasks, taskId);
    if (shellTasks !== state.shellTasks) state = { ...state, shellTasks };
  }
  if (shell && isExternalTask(shell)) return state;
  const unfinished = status === "stopped" && summary?.includes("before the previous session ended");
  let text = msg("后台任务状态已更新");
  let level: "info" | "warn" | "error" = "info";
  switch (status) {
    case "completed":
      text = msg("后台任务已完成");
      break;
    case "failed":
      text = msg("后台任务执行失败");
      level = "error";
      break;
    case "stopped":
    case "killed":
    case "cancelled":
      text = unfinished ? msg("上次会话结束时，后台任务未确认完成") : msg("后台任务已停止");
      level = "warn";
      break;
  }

  // Claude can send both a system event and a transcript notification for the same task.
  const key = taskId || uuid ? `task-notification:${taskId ?? uuid}:${status ?? ""}` : undefined;
  if (key) {
    const index = state.items.findIndex((item) => item.kind === "notice" && item.id === key);
    if (index >= 0) {
      return unfinished
        ? replaceItem(state, index, (item) => item.kind === "notice" ? { ...item, text } : item)
        : state;
    }
  }
  return appendItem(state, (id) => ({ kind: "notice", id: key ?? id, text, level, taskNotification: true, ...(task ? { task } : {}) }));
}

function appendItem(state: ChatState, build: (id: string) => Item): ChatState {
  const seq = state.seq + 1;
  return { ...state, seq, items: [...state.items, build(`i${seq}`)] };
}

function replaceItem(state: ChatState, index: number, update: (item: Item) => Item): ChatState {
  const items = state.items.slice();
  items[index] = update(items[index]);
  return { ...state, items };
}

function findAssistant(items: Item[], messageId: string): number {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item.kind === "assistant" && item.messageId === messageId) return i;
  }
  return -1;
}

function findLastStreamed(items: Item[]): number {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item.kind === "user" || item.kind === "turn_end") return -1;
    if (item.kind === "assistant" && item.streamed) return i;
  }
  return -1;
}

function updateStreamedMessage(state: ChatState, update: (item: Extract<Item, { kind: "assistant" }>) => Extract<Item, { kind: "assistant" }>): ChatState {
  const index = findLastStreamed(state.items);
  if (index < 0) return state;
  return replaceItem(state, index, (item) => (item.kind === "assistant" ? update(item) : item));
}

function blockFromContent(content: Record<string, unknown>, now: number): Block {
  switch (content.type) {
    case "text":
      return { kind: "text", text: String(content.text ?? "") };
    case "thinking":
      return { kind: "thinking", text: String(content.thinking ?? ""), done: false, startedAt: now };
    case "tool_use":
      return {
        kind: "tool",
        id: String(content.id),
        name: String(content.name),
        input: (content.input as Record<string, unknown>) ?? {},
        inputJson: "",
        status: "streaming",
        childCount: 0,
      };
    default:
      return { kind: "other" };
  }
}

function mapContent(content: Record<string, unknown>[], now: number): Block[] {
  const blocks: Block[] = [];
  for (const entry of content) {
    if (entry.type === "tool_use") {
      blocks.push({
        kind: "tool",
        id: String(entry.id),
        name: String(entry.name),
        input: (entry.input as Record<string, unknown>) ?? {},
        inputJson: JSON.stringify(entry.input ?? {}),
        status: "running",
        childCount: 0,
      });
    } else if (entry.type === "thinking") {
      blocks.push({ kind: "thinking", text: String(entry.thinking ?? ""), done: true, startedAt: now });
    } else if (entry.type === "text") {
      blocks.push({ kind: "text", text: String(entry.text ?? "") });
    } else {
      blocks.push({ kind: "other" });
    }
  }
  return blocks;
}

function upsertToolBlocks(item: Extract<Item, { kind: "assistant" }>, content: Record<string, unknown>[]): Item {
  let blocks = item.blocks;
  for (const entry of content) {
    if (entry.type !== "tool_use") continue;
    const toolId = String(entry.id);
    const index = blocks.findIndex((block) => block.kind === "tool" && block.id === toolId);
    const input = (entry.input as Record<string, unknown>) ?? {};
    if (index >= 0) {
      const existing = blocks[index];
      if (existing.kind === "tool") {
        blocks = setBlock(blocks, index, { ...existing, name: String(entry.name), input });
      }
    } else {
      blocks = [
        ...blocks,
        { kind: "tool", id: toolId, name: String(entry.name), input, inputJson: JSON.stringify(input), status: "running", childCount: 0 },
      ];
    }
  }
  return { ...item, blocks };
}

function setBlock(blocks: Block[], index: number, block: Block): Block[] {
  const next = blocks.slice();
  next[index] = block;
  return next;
}

function patchBlock(blocks: Block[], index: number, delta: Record<string, unknown>): Block[] {
  const block = blocks[index];
  if (!block) return blocks;
  if (block.kind === "text" && delta.type === "text_delta") {
    return setBlock(blocks, index, { ...block, text: block.text + String(delta.text ?? "") });
  }
  if (block.kind === "thinking" && delta.type === "thinking_delta") {
    return setBlock(blocks, index, { ...block, text: block.text + String(delta.thinking ?? "") });
  }
  if (block.kind === "tool" && delta.type === "input_json_delta") {
    return setBlock(blocks, index, { ...block, inputJson: block.inputJson + String(delta.partial_json ?? "") });
  }
  return blocks;
}

function finishBlock(blocks: Block[], index: number, now: number): Block[] {
  const block = blocks[index];
  if (!block) return blocks;
  if (block.kind === "thinking") {
    return setBlock(blocks, index, { ...block, done: true, durationMs: now - block.startedAt });
  }
  if (block.kind === "tool") {
    const input = parseInputJson(block.inputJson) ?? block.input;
    return setBlock(blocks, index, { ...block, input, status: block.status === "streaming" ? "running" : block.status });
  }
  return blocks;
}

function parseInputJson(json: string): Record<string, unknown> | null {
  if (!json.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function pushSubagentEntry(log: SubagentEntry[], entry: SubagentEntry): SubagentEntry[] {
  const next = [...log, entry];
  return next.length > MAX_SUBAGENT_LOG ? next.slice(next.length - MAX_SUBAGENT_LOG) : next;
}

function appendSubagentDelta(log: SubagentEntry[], kind: "text" | "thinking", delta: string): SubagentEntry[] {
  if (!delta) return log;
  const last = log[log.length - 1];
  if (last && last.kind === kind) {
    const next = log.slice();
    next[next.length - 1] = { ...last, text: last.text + delta };
    return next;
  }
  return pushSubagentEntry(log, { kind, text: delta });
}

function reduceSubagentStreamEvent(state: ChatState, parentId: string, event: StreamEvent | undefined): ChatState {
  if (!event) return state;
  if (event.type === "content_block_start") {
    const cb = event.content_block ?? {};
    if (cb.type === "tool_use") {
      const toolName = String(cb.name ?? "Tool");
      return updateTool(state, parentId, (tool) => ({
        ...tool,
        subagentLog: pushSubagentEntry(tool.subagentLog ?? [], { kind: "tool", text: toolName, toolName }),
      }));
    }
    if (cb.type === "text") {
      const text = String(cb.text ?? "");
      if (!text) return state;
      return updateTool(state, parentId, (tool) => ({
        ...tool,
        subagentLog: pushSubagentEntry(tool.subagentLog ?? [], { kind: "text", text }),
      }));
    }
    if (cb.type === "thinking") {
      const thinking = String(cb.thinking ?? "");
      if (!thinking) return state;
      return updateTool(state, parentId, (tool) => ({
        ...tool,
        subagentLog: pushSubagentEntry(tool.subagentLog ?? [], { kind: "thinking", text: thinking }),
      }));
    }
    return state;
  }
  if (event.type === "content_block_delta") {
    const delta = event.delta ?? {};
    if (delta.type === "text_delta") {
      const text = String(delta.text ?? "");
      if (!text) return state;
      return updateTool(state, parentId, (tool) => ({
        ...tool,
        subagentLog: appendSubagentDelta(tool.subagentLog ?? [], "text", text),
      }));
    }
    if (delta.type === "thinking_delta") {
      const thinking = String(delta.thinking ?? "");
      if (!thinking) return state;
      return updateTool(state, parentId, (tool) => ({
        ...tool,
        subagentLog: appendSubagentDelta(tool.subagentLog ?? [], "thinking", thinking),
      }));
    }
    return state;
  }
  return state;
}

function subagentToolDetail(input: Record<string, unknown> | undefined): string {
  if (!input || typeof input !== "object") return "";
  for (const key of ["description", "file_path", "path", "pattern", "command"]) {
    const val = input[key];
    if (typeof val === "string" && val.trim()) {
      const line = val.split("\n")[0].trim();
      return line.length > 60 ? `${line.slice(0, 59)}…` : line;
    }
  }
  return "";
}

function reduceSubagentAssistant(
  state: ChatState,
  parentId: string,
  content: Record<string, unknown>[] | undefined,
): ChatState {
  return updateTool(state, parentId, (tool) => {
    let log = tool.subagentLog ?? [];
    if (Array.isArray(content)) {
      for (const entry of content) {
        if (entry.type === "tool_use") {
          const toolName = String(entry.name ?? "Tool");
          const input = entry.input as Record<string, unknown> | undefined;
          const detail = subagentToolDetail(input);
          const fullText = detail ? `${toolName} · ${detail}` : toolName;
          const call: SubagentEntry = { kind: "tool", text: fullText, toolName };
          if (toolName === "Bash" && typeof entry.id === "string" && typeof input?.command === "string") {
            call.toolUseId = entry.id;
            call.command = input.command;
          }
          const tailStart = Math.max(0, log.length - 6);
          let matchedIndex = -1;
          for (let i = log.length - 1; i >= tailStart; i -= 1) {
            const item = log[i];
            if (item.kind === "tool" && item.toolName === toolName && (item.text === toolName || item.text === fullText)) {
              if (item.toolUseId && call.toolUseId && item.toolUseId !== call.toolUseId) continue;
              matchedIndex = i;
              break;
            }
          }
          if (matchedIndex >= 0) {
            if (log[matchedIndex].text !== fullText || log[matchedIndex].toolUseId !== call.toolUseId) {
              const next = log.slice();
              next[matchedIndex] = call;
              log = next;
            }
          } else {
            log = pushSubagentEntry(log, call);
          }
        } else if (entry.type === "text") {
          const text = String(entry.text ?? "").trim();
          if (!text) continue;
          const tailStart = Math.max(0, log.length - 6);
          const alreadyStreamed = log
            .slice(tailStart)
            .some((item) => item.kind === "text" && item.text.trim() === text);
          if (!alreadyStreamed) {
            log = pushSubagentEntry(log, { kind: "text", text });
          }
        }
      }
    }
    return {
      ...tool,
      childCount: tool.childCount + 1,
      ...(log.length > 0 ? { subagentLog: log } : {}),
    };
  });
}

function nonEmptyText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function syncClaudeAgentBlocks(state: ChatState, blocks: readonly Block[], now: number): ChatState {
  let subagents = state.subagents;
  let changed = false;
  for (const block of blocks) {
    if (block.kind === "tool" && block.name === "Bash") {
      const observed = observeExternalTool(subagents, block, now);
      changed ||= observed !== subagents;
      subagents = observed;
      continue;
    }
    if (block.kind !== "tool" || (block.name !== "Agent" && block.name !== "Task")) continue;
    const input = block.input ?? {};
    const existing = subagents?.[block.id];
    const name =
      nonEmptyText(input.name) ??
      nonEmptyText(input.description) ??
      nonEmptyText(input.subagent_type);
    const role = nonEmptyText(input.subagent_type);
    const model = nonEmptyText(input.model);
    const prompt = nonEmptyText(input.prompt);
    const status =
      block.status === "done"
        ? "completed"
        : block.status === "error" || block.status === "denied"
          ? "failed"
          : block.status === "interrupted"
            ? "interrupted"
            : existing?.status ?? "running";
    const seedLive =
      prompt && (!existing?.liveItems || existing.liveItems.length === 0)
        ? [{ kind: "user" as const, id: `sub-${block.id}-u0`, text: prompt, images: [], timestamp: existing?.createdAtMs ?? now }]
        : undefined;

    subagents = upsertSubagent(
      subagents,
      {
        id: block.id,
        toolUseId: block.id,
        name,
        role,
        model,
        prompt,
        status,
        ...(existing ? {} : { createdAtMs: now }),
        updatedAtMs: now,
        inspectable: Boolean(existing?.sessionId || seedLive || existing?.liveItems?.length),
        ...(seedLive ? { liveItems: seedLive, liveSeq: Math.max(1, existing?.liveSeq ?? 0) } : {}),
      },
      existing?.events.some((ev) => ev.id === `${block.id}:started`)
        ? undefined
        : { id: `${block.id}:started`, kind: "started", timestampMs: existing?.createdAtMs ?? now },
    );
    changed = true;
  }
  return changed ? { ...state, subagents } : state;
}

function reduceClaudeSubagentLiveMessage(
  state: ChatState,
  parentId: string,
  message: Record<string, unknown>,
  now: number,
): ChatState {
  const existing = state.subagents?.[parentId];
  if (!existing) return state;

  const { parent_tool_use_id: _pid, isSidechain: _sc, ...rest } = message;
  const childState: ChatState = createChatState({
    harness: "claude",
    status: "running",
    items: existing.liveItems ?? [],
    seq: existing.liveSeq ?? 0,
  });
  const nextChild = reduceCliMessage(childState, { ...rest, isSidechain: false }, now);
  if (nextChild.items === childState.items && nextChild.seq === childState.seq) {
    return state;
  }
  return {
    ...state,
    subagents: upsertSubagent(state.subagents, {
      id: parentId,
      liveItems: nextChild.items,
      liveSeq: nextChild.seq,
      inspectable: true,
      updatedAtMs: now,
    }),
  };
}

function updateTool(
  state: ChatState,
  toolId: string,
  update: (tool: Extract<Block, { kind: "tool" }>) => Extract<Block, { kind: "tool" }>,
): ChatState {
  for (let i = state.items.length - 1; i >= 0; i -= 1) {
    const item = state.items[i];
    if (item.kind !== "assistant") continue;
    const blockIndex = item.blocks.findIndex((block) => block.kind === "tool" && block.id === toolId);
    if (blockIndex < 0) continue;
    const block = item.blocks[blockIndex];
    if (block.kind !== "tool") continue;
    return replaceItem(state, i, (current) =>
      current.kind === "assistant" ? { ...current, blocks: setBlock(current.blocks, blockIndex, update(block)) } : current,
    );
  }
  return state;
}

function settleThinkingBlocks(items: Item[], now?: number): Item[] {
  let changed = false;
  const next = items.map((item) => {
    if (item.kind !== "assistant") return item;
    let blocksChanged = false;
    const blocks = item.blocks.map((block): Block => {
      if (block.kind === "thinking" && !block.done) {
        blocksChanged = true;
        return {
          ...block,
          done: true,
          ...(now !== undefined && block.durationMs === undefined
            ? { durationMs: Math.max(0, now - block.startedAt) }
            : {}),
        };
      }
      return block;
    });
    if (!blocksChanged) return item;
    changed = true;
    return { ...item, blocks };
  });
  return changed ? next : items;
}

function settleItems(items: Item[], toolStatus: "error" | "interrupted", now?: number): Item[] {
  let changed = false;
  const next = items.map((item) => {
    if (item.kind !== "assistant") return item;
    let blocksChanged = false;
    const blocks = item.blocks.map((block): Block => {
      if (block.kind === "tool" && (block.status === "streaming" || block.status === "running")) {
        blocksChanged = true;
        return { ...block, status: toolStatus };
      }
      if (block.kind === "thinking" && !block.done) {
        blocksChanged = true;
        return {
          ...block,
          done: true,
          ...(now !== undefined && block.durationMs === undefined
            ? { durationMs: Math.max(0, now - block.startedAt) }
            : {}),
        };
      }
      return block;
    });
    if (!blocksChanged) return item;
    changed = true;
    return { ...item, blocks };
  });
  return changed ? next : items;
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((part: Record<string, unknown>) => part.type === "text")
      .map((part: Record<string, unknown>) => String(part.text ?? ""))
      .join("\n");
  }
  return "";
}
