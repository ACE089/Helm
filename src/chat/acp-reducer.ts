import { observeExternalTool } from "./external-subagents";
import { planSteps } from "./plan";
import type { AcpConfigOption, SessionEvent } from "../bridge/types";
import { codexMode } from "../codex";
import { harnessLabel, hasCapability, isPluginId } from "../harness";
import { msg } from "../locale";
import { mapAcpToolCall } from "./acp-tool-mapping";
import { normalizeQuestions } from "./questions";
import { isTerminalTaskStatus, removeShellTask, type ShellTask } from "./shell-tasks";
import {
  extractChildSessionId,
  findSubagentBySessionId,
  isSubagentLifecycleAction,
  normalizeSubagentStatus,
  settleRunningSubagents,
  upsertSubagent,
  type SubagentEventKind,
  type SubagentRecord,
  type SubagentTimelineEvent,
} from "./subagents";
import type { AcpChatState, Block, ChatState, Item, LocalAction, PermissionRequest, ToolStatus } from "./types";

type AcpEvent = Extract<SessionEvent, { kind: `acp_${string}` }> | Extract<LocalAction, { kind: "local_acp_replay" }>;
type Assistant = Extract<Item, { kind: "assistant" }>;
type Tool = Extract<Block, { kind: "tool" }>;
type UserItem = Extract<Item, { kind: "user" }>;
const realUser = (item: Item): item is UserItem => item.kind === "user" && !item.inlineReply;

const emptyAcp = (): AcpChatState => ({ configOptions: [], commands: [], supportsImages: true });
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const strProp = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

function swarmChildSessionId(raw: unknown): string | undefined {
  const fromObject = (value: unknown): string | undefined => {
    const id = strProp(object(value).conversation_id);
    return id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
      ? id
      : undefined;
  };
  const direct = fromObject(raw);
  if (direct) return direct;
  const wrapped = object(raw);
  const text = typeof raw === "string"
    ? raw
    : typeof wrapped.output === "string"
      ? wrapped.output
      : "";
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    return fromObject(JSON.parse(text.slice(start, end + 1)));
  } catch {
    return undefined;
  }
}

const VALID_SUBAGENT_ACTIONS = new Set<SubagentEventKind>([
  "started",
  "interacted",
  "interrupted",
  "completed",
  "failed",
  "status",
  "metadata",
]);

function parseSubagentAction(raw: unknown): SubagentEventKind {
  return typeof raw === "string" && VALID_SUBAGENT_ACTIONS.has(raw as SubagentEventKind)
    ? (raw as SubagentEventKind)
    : "status";
}

function closeThinking(items: Item[], now: number, replay = false): Item[] {
  let changed = false;
  const next = items.map((item) => {
    if (item.kind !== "assistant") return item;
    let itemChanged = false;
    const blocks = item.blocks.map((block) => {
      if (block.kind === "thinking" && !block.done) {
        itemChanged = true;
        return { ...block, done: true, ...(replay ? {} : { durationMs: Math.max(0, now - block.startedAt) }) };
      }
      return block;
    });
    if (!itemChanged) return item;
    changed = true;
    return { ...item, blocks };
  });
  return changed ? next : items;
}

function closeStreamingText(items: Item[], itemId?: string): Item[] {
  let changed = false;
  let next: Item[] | null = null;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (itemId && (realUser(item) || item.kind === "turn_end")) break;
    if (item.kind !== "assistant") continue;
    let itemChanged = false;
    const blocks = item.blocks.map((block) => {
      if (block.kind === "text" && !block.done && (!itemId || block.itemId === itemId)) {
        itemChanged = true;
        return { ...block, done: true };
      }
      return block;
    });
    if (itemChanged) {
      if (!next) next = items.slice();
      next[i] = { ...item, blocks };
      changed = true;
      if (itemId) break;
    }
  }
  return changed && next ? next : items;
}

function isActiveStreamingBlock(block: Block | undefined, replay: boolean): boolean {
  if (replay || !block) return false;
  if (block.kind === "thinking") return !block.done;
  if (block.kind === "text") return !block.done;
  return false;
}

function settle(items: Item[], status: ToolStatus, now: number, replay = false, shellTasks: ShellTask[] = []): Item[] {
  return closeStreamingText(closeThinking(items, now, replay)).map((item) => item.kind !== "assistant" ? item : {
    ...item,
    blocks: item.blocks.map((block) => block.kind === "tool" && (block.status === "running" || block.status === "streaming") &&
      !shellTasks.some((task) => task.backgrounded && task.id === block.id)
      ? { ...block, status } : block),
  });
}

function contentUpdate(items: Item[], seq: number, update: Record<string, unknown>, now: number, replay: boolean, pluginTool: boolean, crossTurnTool = false): { items: Item[]; seq: number } {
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
  if (kind === "agent_message_done") {
    const itemId = typeof update.itemId === "string" && update.itemId ? update.itemId : undefined;
    return { items: closeStreamingText(items, itemId), seq };
  }
  if (kind === "agent_thought_done") {
    return { items: closeThinking(items, now, replay), seq };
  }
  const content = object(update.content);
  if (kind === "user_message_chunk") {
    if (!replay || content.type !== "text" || typeof content.text !== "string") return { items, seq };
    items = closeStreamingText(closeThinking(items, now, replay));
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
  const steps = kind === "plan" ? planSteps(update.entries) : undefined;
  if (!steps && !["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"].includes(String(kind))) return { items, seq };
  if ((kind === "agent_message_chunk" || kind === "agent_thought_chunk") && (content.type !== "text" || typeof content.text !== "string")) return { items, seq };
  const toolId = typeof update.toolCallId === "string" ? update.toolCallId : "";
  if ((kind === "tool_call" || kind === "tool_call_update") && toolId) {
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (!crossTurnTool && (realUser(item) || item.kind === "turn_end")) break;
      if (item.kind !== "assistant") continue;
      const index = item.blocks.findIndex((block) => block.kind === "tool" && block.id === toolId);
      if (index >= 0) {
        const previous = item.blocks[index] as Tool;
        const mapped = mapAcpToolCall(update, previous);
        const blocks = item.blocks.slice();
        blocks[index] = { ...previous, ...mapped, inputJson: JSON.stringify(mapped.input) };
        const next = items.slice();
        next[i] = { ...item, blocks };
        return { items: next, seq };
      }
    }
  }
  let next = steps || kind === "agent_thought_chunk" || crossTurnTool ? items.slice() : closeThinking(items, now, replay).slice();
  if (kind === "tool_call" || kind === "tool_call_update" || kind === "agent_thought_chunk") {
    next = closeStreamingText(next).slice();
  }
  let index = -1;
  for (let i = next.length - 1; i >= 0; i--) {
    if (next[i].kind === "user" || next[i].kind === "turn_end") break;
    if (next[i].kind === "assistant") { index = i; break; }
  }
  if (index < 0 && steps?.length === 0) return { items, seq };
  if (index < 0) {
    const id = `i${++seq}`;
    next.push({ kind: "assistant", id, messageId: id, blocks: [], streamed: true, ...(!replay ? { timestamp: now } : {}) });
    index = next.length - 1;
  }
  const assistant = next[index] as Assistant;
  const blocks = assistant.blocks.slice();
  let acpMessageId = assistant.acpMessageId;
  let acpItemId = assistant.acpItemId;
  if (steps) {
    const plan: Block = { kind: "plan", steps, description: steps.length ? strProp(update.explanation) : undefined };
    const previous = blocks.findIndex(block => block.kind === "plan");
    if (previous >= 0) blocks.splice(previous, 1);
    // Preserve a trailing stream so a concurrent plan never splits Markdown
    // or thinking chunks. Keep snapshots after earlier tool-based plans.
    const last = blocks.at(-1);
    const streaming = last?.kind === "text" || last?.kind === "thinking";
    blocks.splice(blocks.length - (streaming ? 1 : 0), 0, plan);
  } else if (kind === "tool_call" || kind === "tool_call_update") {
    if (!toolId) return { items, seq };
    const mapped = mapAcpToolCall(update);
    blocks.push({ kind: "tool", id: toolId, ...mapped, ...(pluginTool ? { pluginTool } : {}), inputJson: JSON.stringify(mapped.input), childCount: 0 });
  } else {
    if (typeof update.messageId === "string" && update.messageId) {
      acpMessageId = update.messageId;
    }
    const blockKind = kind === "agent_message_chunk" ? "text" : "thinking";
    const chunkDone = update.done === true;
    const last = blocks.at(-1);
    // Codex can send two messages back to back; without a break they read as one sentence.
    const itemId = blockKind === "text" && typeof update.itemId === "string" && update.itemId ? update.itemId : undefined;
    const newMessage = itemId !== undefined && acpItemId !== undefined && itemId !== acpItemId;
    if (itemId) acpItemId = itemId;
    if (blockKind === "text" && itemId && (last?.kind !== "text" || (last.itemId && last.itemId !== itemId))) {
      for (let i = blocks.length - 1; i >= 0; i--) {
        const candidate = blocks[i];
        if (candidate.kind === "text" && candidate.itemId === itemId) {
          blocks[i] = { ...candidate, text: candidate.text + content.text, ...(chunkDone ? { done: true } : {}) };
          next[index] = { ...assistant, blocks, ...(acpMessageId ? { acpMessageId } : {}), ...(acpItemId ? { acpItemId } : {}) };
          return { items: next, seq };
        }
      }
    }
    if (
      last?.kind === blockKind &&
      !newMessage &&
      (last.kind !== "thinking" || !last.done) &&
      (last.kind !== "text" || !last.done || (itemId !== undefined && last.itemId === itemId))
    ) {
      if (last.kind === "thinking") {
        blocks[blocks.length - 1] = {
          ...last,
          text: last.text + content.text,
          ...(chunkDone ? { done: true, ...(replay ? {} : { durationMs: Math.max(0, now - last.startedAt) }) } : {}),
        };
      } else {
        blocks[blocks.length - 1] = {
          ...last,
          text: last.text + content.text,
          ...(itemId && !last.itemId ? { itemId } : {}),
          ...(chunkDone ? { done: true } : {}),
        };
      }
    } else if (blockKind === "text") {
      blocks.push({ kind: "text", text: content.text as string, ...(itemId ? { itemId } : {}), ...(chunkDone ? { done: true } : {}) });
    } else {
      blocks.push({ kind: "thinking", text: content.text as string, done: chunkDone, startedAt: now });
    }
  }
  next[index] = { ...assistant, blocks, ...(acpMessageId ? { acpMessageId } : {}), ...(acpItemId ? { acpItemId } : {}) };
  return { items: next, seq };
}

function applyContent(state: ChatState, update: Record<string, unknown>, now: number): ChatState {
  const replay = state.acp?.replay;
  const crossTurnTool = !replay && update.sessionUpdate === "tool_call_update" &&
    (object(update.rawInput).IsDaemon === true || state.shellTasks.some((task) => task.id === update.toolCallId));
  const result = contentUpdate(replay?.items ?? state.items, state.seq, update, now, Boolean(replay), isPluginId(state.harness), crossTurnTool);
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

type SubagentBlock = Extract<Block, { kind: "subagent" }>;

function appendOrUpdateSubagentBlock(
  items: Item[],
  seq: number,
  block: SubagentBlock,
  now: number,
  replay: boolean,
): { items: Item[]; seq: number } {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (realUser(item) || item.kind === "turn_end") break;
    if (item.kind !== "assistant") continue;
    const blockIdx = item.blocks.findIndex(
      (existing) => existing.kind === "subagent" && existing.id === block.id,
    );
    if (blockIdx >= 0) {
      const prev = item.blocks[blockIdx] as SubagentBlock;
      const blocks = item.blocks.slice();
      blocks[blockIdx] = {
        ...prev,
        ...block,
        name: (block.name === "子智能体" || block.name === msg("子智能体")) && prev.name ? prev.name : block.name,
        path: block.path ?? prev.path,
        role: block.role ?? prev.role,
        model: block.model ?? prev.model,
        effort: block.effort ?? prev.effort,
        detail: block.detail ?? prev.detail,
        timestampMs: block.timestampMs ?? prev.timestampMs,
      };
      const next = items.slice();
      next[i] = { ...item, blocks };
      return { items: next, seq };
    }
  }

  let index = -1;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].kind === "user" || items[i].kind === "turn_end") break;
    if (items[i].kind === "assistant") {
      index = i;
      break;
    }
  }
  if (index < 0) {
    const next = closeThinking(items, now, replay);
    const id = `i${++seq}`;
    return {
      items: [
        ...next,
        {
          kind: "assistant",
          id,
          messageId: id,
          blocks: [block],
          streamed: true,
          ...(!replay ? { timestamp: now } : {}),
        },
      ],
      seq,
    };
  }
  const existingAssistant = items[index] as Assistant;
  // Preserve an active trailing text/thinking stream so a concurrent subagent
  // lifecycle event (e.g. a background subagent completing mid-sentence) never
  // splits a sentence or thinking block in half.
  const streamingTail = isActiveStreamingBlock(existingAssistant.blocks.at(-1), replay);
  const next = (streamingTail ? items : closeThinking(items, now, replay)).slice();
  const assistant = next[index] as Assistant;
  const blocks = assistant.blocks.slice();
  blocks.splice(blocks.length - (streamingTail ? 1 : 0), 0, block);
  next[index] = { ...assistant, blocks };
  return { items: next, seq };
}

function findToolInItems(items: readonly Item[], toolId: string): Tool | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind !== "assistant") continue;
    const found = item.blocks.find((b): b is Tool => b.kind === "tool" && b.id === toolId);
    if (found) return found;
  }
  return undefined;
}

function applySubagentUpdate(
  state: ChatState,
  update: Record<string, unknown>,
  now: number,
): ChatState {
  const subagentId = strProp(update.subagentId);
  if (!subagentId) return state;

  const replay = state.acp?.replay;
  const isReplay = Boolean(replay);
  const currentMap = replay ? replay.subagents : state.subagents;
  const existing = currentMap?.[subagentId];
  const action = parseSubagentAction(update.action);
  const defaultStatus =
    action === "started" || action === "interacted"
      ? "running"
      : action === "completed"
        ? "completed"
        : action === "failed"
          ? "failed"
          : action === "interrupted"
            ? "interrupted"
            : existing?.status ?? "completed";
  const status = normalizeSubagentStatus(update.status, defaultStatus);
  const timestampMs =
    typeof update.timestampMs === "number" && Number.isFinite(update.timestampMs)
      ? update.timestampMs
      : isReplay
        ? undefined
        : now;
  const eventId = strProp(update.eventId);
  const detail = strProp(update.detail);
  const prompt = strProp(update.prompt);
  const summary = strProp(update.summary);
  const path = strProp(update.path);
  const role = strProp(update.role);
  const model = strProp(update.model);
  const effort = strProp(update.effort);
  const sessionId = strProp(update.sessionId);
  const parentSubagentId = strProp(update.parentSubagentId);
  const inspectable =
    typeof update.inspectable === "boolean"
      ? update.inspectable
      : existing?.inspectable ?? Boolean(sessionId ?? existing?.sessionId);

  let nextSeq = state.seq;
  const resolvedEventId =
    eventId ??
    (isSubagentLifecycleAction(action) ? `${subagentId}:${action}:${++nextSeq}` : undefined);

  const timelineEvent: SubagentTimelineEvent | undefined = isSubagentLifecycleAction(action)
    ? {
        id: resolvedEventId!,
        kind: action,
        ...(detail ? { detail } : {}),
        ...(timestampMs !== undefined ? { timestampMs } : {}),
      }
    : undefined;

  const nextSubagents = upsertSubagent(
    currentMap,
    {
      id: subagentId,
      sessionId,
      parentSubagentId,
      name: strProp(update.name),
      path,
      role,
      model,
      effort,
      status,
      ...(action === "started" && timestampMs !== undefined ? { createdAtMs: timestampMs } : {}),
      ...(timestampMs !== undefined ? { updatedAtMs: timestampMs } : {}),
      prompt,
      summary,
      inspectable,
    },
    timelineEvent,
  );

  let nextItems = replay ? replay.items : state.items;

  if (isSubagentLifecycleAction(action) && resolvedEventId) {
    const resolvedName = nextSubagents[subagentId]?.name ?? strProp(update.name) ?? msg("子智能体");
    const block: SubagentBlock = {
      kind: "subagent",
      id: resolvedEventId,
      subagentId,
      action,
      name: resolvedName,
      ...(nextSubagents[subagentId]?.path ? { path: nextSubagents[subagentId].path } : {}),
      ...(nextSubagents[subagentId]?.role ? { role: nextSubagents[subagentId].role } : {}),
      ...(nextSubagents[subagentId]?.model ? { model: nextSubagents[subagentId].model } : {}),
      ...(nextSubagents[subagentId]?.effort ? { effort: nextSubagents[subagentId].effort } : {}),
      ...(detail ? { detail } : {}),
      ...(timestampMs !== undefined ? { timestampMs } : {}),
    };
    const appended = appendOrUpdateSubagentBlock(nextItems, nextSeq, block, now, isReplay);
    nextItems = appended.items;
    nextSeq = appended.seq;
  }

  if (replay) {
    return {
      ...state,
      seq: nextSeq,
      acp: {
        ...state.acp!,
        replay: {
          ...replay,
          items: nextItems,
          subagents: nextSubagents,
        },
      },
    };
  }
  return {
    ...state,
    seq: nextSeq,
    items: nextItems,
    subagents: nextSubagents,
  };
}

function applySubagentSessionUpdate(
  state: ChatState,
  update: Record<string, unknown>,
  now: number,
): ChatState {
  const subagentId = strProp(update.subagentId);
  const inner = object(update.innerUpdate);
  if (!subagentId || typeof inner.sessionUpdate !== "string") return state;

  const replay = state.acp?.replay;
  const currentMap = replay ? replay.subagents : state.subagents;
  const existing = currentMap?.[subagentId];
  const nextLive = contentUpdate(
    existing?.liveItems ?? [],
    existing?.liveSeq ?? 0,
    inner,
    now,
    Boolean(replay),
    isPluginId(state.harness),
  );
  if (nextLive.items === existing?.liveItems && nextLive.seq === existing?.liveSeq) {
    return state;
  }
  const nextSubagents = upsertSubagent(currentMap, {
    id: subagentId,
    liveItems: nextLive.items,
    liveSeq: nextLive.seq,
    inspectable: true,
    ...(!replay ? { updatedAtMs: now } : {}),
  });
  if (replay) {
    return {
      ...state,
      acp: {
        ...state.acp!,
        replay: {
          ...replay,
          subagents: nextSubagents,
        },
      },
    };
  }
  return {
    ...state,
    subagents: nextSubagents,
  };
}

function correlateAcpToolCall(
  state: ChatState,
  update: Record<string, unknown>,
  now: number,
): ChatState {
  // External plugins must report subagents via the negotiated `subagent_update`
  // protocol rather than inheriting built-in driver tool-name heuristics.
  if (isPluginId(state.harness) || !hasCapability(state.harness, "chat.subagents")) {
    return state;
  }
  const toolId = strProp(update.toolCallId);
  if (!toolId) return state;

  const replay = state.acp?.replay;
  const targetItems = replay ? replay.items : state.items;
  const tool = findToolInItems(targetItems, toolId);
  if (!tool || tool.pluginTool) return state;

  const currentMap = replay ? replay.subagents : state.subagents;
  if (tool.name === "Bash") {
    const subagents = observeExternalTool(currentMap, tool, replay ? undefined : now);
    if (subagents === currentMap) return state;
    return replay ? { ...state, acp: { ...state.acp!, replay: { ...replay, subagents } } } : { ...state, subagents };
  }

  if (
    state.harness === "antigravity" &&
    tool.name === "swarm" &&
    tool.input.action === "add"
  ) {
    if (tool.status !== "done" || tool.result?.isError === true) return state;
    const childSessionId =
      swarmChildSessionId(update.rawOutput) ??
      swarmChildSessionId(tool.result?.text);
    if (!childSessionId) return state;
    const existing = Object.values(currentMap ?? {}).find(
      (record) => record.id === childSessionId || record.sessionId === childSessionId,
    );
    const baseMap =
      existing && existing.id !== childSessionId && currentMap
        ? Object.fromEntries(
            Object.entries(currentMap).filter(([id]) => id !== existing.id),
          )
        : currentMap;
    const name = strProp(tool.input.name) ?? "worker";
    const nextSubagents = upsertSubagent(baseMap, {
      id: childSessionId,
      sessionId: childSessionId,
      toolUseId: toolId,
      name,
      role: "worker",
      status: existing?.status ?? "running",
      ...(existing?.createdAtMs === undefined && !replay ? { createdAtMs: now } : {}),
      ...(!replay ? { updatedAtMs: now } : {}),
      inspectable: true,
    });
    if (replay) {
      return { ...state, acp: { ...state.acp!, replay: { ...replay, subagents: nextSubagents } } };
    }
    return { ...state, subagents: nextSubagents };
  }

  if (tool.name === "send_message") {
    const recipient = strProp(tool.input.Recipient);
    if (!recipient) return state;
    const target = findSubagentBySessionId(currentMap, recipient);
    if (!target) return state;
    const detail = strProp(tool.input.Message);
    const nextSubagents = upsertSubagent(
      currentMap,
      {
        id: target.id,
        ...(!replay ? { updatedAtMs: now } : {}),
      },
      {
        id: `${toolId}:interacted`,
        kind: "interacted",
        ...(detail ? { detail } : {}),
        ...(!replay ? { timestampMs: now } : {}),
      },
    );
    if (replay) {
      return { ...state, acp: { ...state.acp!, replay: { ...replay, subagents: nextSubagents } } };
    }
    return { ...state, subagents: nextSubagents };
  }

  if (tool.name !== "invoke_subagent" && tool.name !== "task") {
    return state;
  }

  const existing = currentMap?.[toolId];
  const childSessionId =
    extractChildSessionId(tool.name, tool.input, update.rawOutput) ??
    extractChildSessionId(tool.name, tool.input, tool.result?.text) ??
    existing?.sessionId;
  const name =
    strProp(tool.input.Role) ??
    strProp(tool.input.description) ??
    strProp(tool.input.TypeName) ??
    strProp(tool.input.subagent_type);
  const role = strProp(tool.input.TypeName) ?? strProp(tool.input.subagent_type);
  const model = strProp(tool.input.Model) ?? strProp(tool.input.model);
  const prompt = strProp(tool.input.Prompt) ?? strProp(tool.input.prompt);
  const status =
    tool.status === "done"
      ? "completed"
      : tool.status === "error" || tool.status === "denied"
        ? "failed"
        : tool.status === "interrupted"
          ? "interrupted"
          : "running";

  let nextSubagents = upsertSubagent(
    currentMap,
    {
      id: toolId,
      sessionId: childSessionId,
      toolUseId: toolId,
      name,
      role,
      model,
      prompt,
      summary: tool.result?.text ? tool.result.text : undefined,
      status,
      ...(existing ? {} : !replay ? { createdAtMs: now } : {}),
      ...(!replay ? { updatedAtMs: now } : {}),
      inspectable: Boolean(childSessionId || existing?.inspectable),
    },
    existing?.events.some((e) => e.id === `${toolId}:started`)
      ? undefined
      : {
          id: `${toolId}:started`,
          kind: "started",
          ...(!replay ? { timestampMs: now } : {}),
        },
  );

  if (status !== "running") {
    nextSubagents = upsertSubagent(
      nextSubagents,
      { id: toolId, status },
      {
        id: `${toolId}:${status}`,
        kind: status,
        ...(tool.result?.text ? { detail: tool.result.text } : {}),
        ...(!replay ? { timestampMs: now } : {}),
      },
    );
  }

  if (replay) {
    return { ...state, acp: { ...state.acp!, replay: { ...replay, subagents: nextSubagents } } };
  }
  return { ...state, subagents: nextSubagents };
}

export function reduceAcpEvent(state: ChatState, event: AcpEvent, now: number): ChatState {
  const acp = state.acp ?? emptyAcp();
  if (state.harness === "codex" && (event.kind === "acp_ready" || event.kind === "acp_config")) {
    event = { ...event, configOptions: event.configOptions.map(o => o.id === "mode" ? { ...codexMode, currentValue: o.currentValue } : o) };
  }
  switch (event.kind) {
    case "local_acp_replay":
      return { ...state, shellTasks: [], acp: { ...acp, optionalQuestions: [], replay: { baseCount: state.items.length, items: [], subagents: {} } } };
    case "acp_ready": {
      const { replay, ...rest } = acp;
      const shouldSettle = event.loaded || !isPluginId(state.harness);
      const replayedSubagents = replay?.subagents && Object.keys(replay.subagents).length > 0
        ? (shouldSettle ? settleRunningSubagents(replay.subagents, "interrupted", now) ?? replay.subagents : replay.subagents)
        : undefined;
      const mergedSubagents = replayedSubagents
        ? { ...(state.subagents ?? {}), ...replayedSubagents }
        : state.subagents;
      return {
        ...state, sessionId: event.sessionId,
        status: state.status === "starting" ? "idle" : state.status,
        items: replay && shouldSettle ? [...settle(replay.items, "interrupted", now, true), ...state.items.slice(replay.baseCount)] : state.items,
        ...(mergedSubagents ? { subagents: mergedSubagents } : {}),
        acp: { ...rest, configOptions: event.configOptions, supportsImages: event.supportsImages,
          ...(event.agentName ? { agentName: event.agentName } : {}),
          ...(event.agentVersion ? { agentVersion: event.agentVersion } : {}) },
      };
    }
    case "acp_config":
      return { ...state, acp: { ...acp, configOptions: event.configOptions } };
    case "acp_question":
      if (acp.replay || state.status === "exited" || state.harness === "codex" || state.pending.some(item => item.requestId === event.requestId)) return state;
      return { ...state, pending: [...state.pending, { requestId: event.requestId, toolUseId: event.requestId,
        toolName: "AskUserQuestion", input: {}, question: { source: "acp", fields: event.questions,
          message: event.message, blocking: true, asyncMessage: false } }] };
    case "acp_update": {
      const update = object(event.update);
      switch (update.sessionUpdate) {
        case "codex_turn":
          return state.harness === "codex" ? applyContent(state, update, now) : state;
        case "plan":
        case "agent_message_chunk":
        case "agent_message_done":
        case "agent_thought_chunk":
        case "agent_thought_done":
        case "user_message_chunk":
          return applyContent(state, update, now);
        case "tool_call":
        case "tool_call_update": {
          const applied = applyContent(state, update, now);
          const next = correlateAcpToolCall(applied, update, now);
          if (acp.replay || state.status === "exited") return next;
          const shellTasks = updateAcpShellTasks(state.shellTasks, update, now);
          return shellTasks === state.shellTasks ? next : { ...next, shellTasks };
        }
        case "subagent_update":
          return applySubagentUpdate(state, update, now);
        case "subagent_session_update":
          return applySubagentSessionUpdate(state, update, now);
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
            question: { source: "codex", fields: normalizeQuestions(update.questions, "codex"), blocking, asyncMessage: update.asyncMessage === true },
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
          return append(state, id => ({ kind: "notice", id, level: "info", text: msg("上下文已压缩"), divider: true }));
        case "usage_update":
          if (typeof update.used !== "number" || typeof update.size !== "number") return state;
          return { ...state, contextUsage: { inputTokens: update.used, cacheReadTokens: 0, cacheCreationTokens: 0, outputTokens: 0, contextWindow: update.size } };
        case "session_info_update":
          return typeof update.title === "string" ? { ...state, acp: { ...acp, title: update.title } } : state;
        case "available_commands_update": {
          const commands = Array.isArray(update.availableCommands) ? update.availableCommands.flatMap(value => {
            const item = object(value);
            if (typeof item.name !== "string") return [];
            const hint = object(item.input).hint;
            return [{
              name: item.name,
              description: typeof item.description === "string" ? item.description : "",
              ...(typeof hint === "string" ? { argumentHint: hint } : {}),
              ...(item.kind === "skill" ? { kind: "skill" as const } : {}),
            }];
          }) : [];
          return { ...state, acp: { ...acp, commands } };
        }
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
      const subagents = interrupted ? settleRunningSubagents(state.subagents, "interrupted", now) : state.subagents;
      let next = append({ ...state,
        items: interrupted ? settle(state.items, "interrupted", now, false, state.shellTasks) : closeStreamingText(closeThinking(state.items, now)),
        shellTasks: state.shellTasks.filter((task) => task.backgrounded),
        ...(subagents !== state.subagents ? { subagents } : {}),
        pending: [], status: "idle", interruptRequested: false,
        acp: interrupted ? { ...acp, optionalQuestions: [] } : acp,
        sessionUsage: { ...state.sessionUsage, inputTokens: state.sessionUsage.inputTokens + inputTokens,
          cacheTokens: state.sessionUsage.cacheTokens + cacheTokens, outputTokens: state.sessionUsage.outputTokens + outputTokens,
          turns: state.sessionUsage.turns + 1 } },
      (id) => ({ kind: "turn_end", id, durationMs: Math.max(0, now - (lastUser?.timestamp ?? now)),
        costUsd: 0, inputTokens, cacheTokens, outputTokens, isError: false, interrupted }));
      const message = event.stopReason === "refusal"
        ? msg("模型拒绝了这次请求")
        : event.stopReason === "max_tokens"
          ? msg("已达到输出长度上限")
          : event.stopReason === "max_turn_requests"
            ? msg("已达到单轮请求上限")
            : undefined;
      if (message) next = append(next, (id) => ({ kind: "notice", id, level: "warn", text: message }));
      return next;
    }
    case "acp_error":
      if (event.during === "prompt") {
        const lastUser = [...state.items].reverse().find(realUser);
        const subagents = settleRunningSubagents(state.subagents, "failed", now);
        return append({ ...state, items: settle(state.items, "error", now, false, state.shellTasks),
          shellTasks: state.shellTasks.filter((task) => task.backgrounded),
          ...(subagents !== state.subagents ? { subagents } : {}),
          pending: [], status: "idle", interruptRequested: false,
          acp: { ...acp, optionalQuestions: [] } },
          (id) => ({ kind: "turn_end", id, durationMs: Math.max(0, now - (lastUser?.timestamp ?? now)), costUsd: 0, inputTokens: 0, cacheTokens: 0, outputTokens: 0, isError: true, text: event.message }));
      }
      if (event.during === "start") {
        const { replay: _replay, ...rest } = acp;
        return append({ ...state, status: "idle", acp: rest }, (id) => ({ kind: "notice", id, level: "error",
          text: event.authRequired && (state.harness === "codex" || state.harness === "antigravity")
            ? msg("{label} 尚未登录。请在终端运行 {command} 完成登录后重新发送。", {
                label: harnessLabel(state.harness),
                command: state.harness === "codex" ? "codex login" : "agy",
              })
            : msg("无法启动 {label}：{message}", {
                label: harnessLabel(state.harness),
                message: event.message,
              }) }));
      }
      return append(state, (id) => ({ kind: "notice", id, level: "warn", text: msg("设置未生效：{message}", { message: event.message }) }));
  }
}

export function replayAcpUpdates(
  harness: ChatState["harness"],
  updates: readonly Record<string, unknown>[],
  opts?: { settleRunning?: boolean; now?: number },
): { items: Item[]; subagents?: Record<string, SubagentRecord> } {
  const now = opts?.now ?? Date.now();
  let state: ChatState = {
    harness,
    acp: { ...emptyAcp(), replay: { baseCount: 0, items: [], subagents: {} } },
    items: [],
    shellTasks: [],
    status: "idle",
    cliMode: "default",
    pending: [],
    authRequired: false,
    sessionUsage: { totalCostUsd: 0, inputTokens: 0, cacheTokens: 0, outputTokens: 0, turns: 0 },
    stderrTail: [],
    seq: 0,
  };
  for (const update of updates) {
    state = reduceAcpEvent(state, { kind: "acp_update", update }, now);
  }
  const rawItems = state.acp?.replay?.items ?? [];
  const items = opts?.settleRunning === false
    ? closeThinking(rawItems, now, true)
    : settle(rawItems, "interrupted", now, true);
  const rawSubagents = state.acp?.replay?.subagents;
  const subagents = rawSubagents && Object.keys(rawSubagents).length > 0
    ? (opts?.settleRunning === false ? rawSubagents : settleRunningSubagents(rawSubagents, "interrupted", now))
    : undefined;
  return { items, ...(subagents ? { subagents } : {}) };
}
