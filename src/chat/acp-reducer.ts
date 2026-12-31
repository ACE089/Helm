import { observeExternalTool } from "./external-subagents";
import { planSteps } from "./plan";
import type { AcpConfigOption, SessionEvent } from "../bridge/types";
import { codexMode } from "../codex";
import { harnessLabel, hasCapability, isPluginId } from "../harness";
import { msg } from "../locale";
import { mapAcpToolCall } from "./acp-tool-mapping";
import { acpOptionCategory } from "./acp-thought";
import { parseImageAnchor } from "./composer-model";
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

// Track only unfinished blocks. Immutable updates can share the index until
// a stream opens or closes. Arrays created outside the reducer are indexed lazily.
const EMPTY_INDICES: readonly number[] = Object.freeze([]);

interface ItemsMeta {
  readonly length: number;
  readonly openThinking: readonly number[];
  readonly openText: readonly number[];
}

const itemsMeta = new WeakMap<readonly Item[], ItemsMeta>();

function addIndex(indices: readonly number[], index: number): readonly number[] {
  if (indices.includes(index)) return indices;
  return [...indices, index].sort((a, b) => a - b);
}

function removeIndex(indices: readonly number[], index: number): readonly number[] {
  return indices.filter(i => i !== index);
}

function setItemsMeta(items: readonly Item[], openThinking: readonly number[], openText: readonly number[]): void {
  itemsMeta.set(items, { length: items.length, openThinking, openText });
}

function getItemsMeta(items: readonly Item[]): ItemsMeta {
  const cached = itemsMeta.get(items);
  if (cached && cached.length === items.length) return cached;
  const openThinking: number[] = [];
  const openText: number[] = [];
  items.forEach((item, i) => {
    if (item.kind !== "assistant") return;
    if (hasOpenThinkingBlock(item.blocks)) openThinking.push(i);
    if (hasOpenTextBlock(item.blocks)) openText.push(i);
  });
  const meta = { length: items.length, openThinking, openText };
  itemsMeta.set(items, meta);
  return meta;
}

function hasOpenThinkingBlock(blocks: readonly Block[]): boolean {
  return blocks.some(block => block.kind === "thinking" && !block.done);
}

function hasOpenTextBlock(blocks: readonly Block[]): boolean {
  return blocks.some(block => block.kind === "text" && !block.done);
}

function findLastRealUser(items: readonly Item[]): UserItem | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (realUser(item)) return item;
  }
  return undefined;
}

function closeThinkingBlocks(blocks: Block[], now: number, replay: boolean, mutable = false): Block[] {
  let next: Block[] | null = null;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (block.kind === "thinking" && !block.done) {
      if (!next) next = mutable ? blocks : blocks.slice();
      next[i] = { ...block, done: true, ...(replay ? {} : { durationMs: Math.max(0, now - block.startedAt) }) };
    }
  }
  return next ?? blocks;
}

function closeThinking(items: Item[], now: number, replay = false, mutable = false): Item[] {
  const meta = getItemsMeta(items);
  if (meta.openThinking.length === 0) return items;
  let next: Item[] | null = null;
  for (let k = 0; k < meta.openThinking.length; k++) {
    const i = meta.openThinking[k];
    const item = items[i];
    if (item?.kind !== "assistant") continue;
    const blocks = closeThinkingBlocks(item.blocks, now, replay, mutable);
    if (mutable || blocks === item.blocks) continue;
    if (!next) next = items.slice();
    next[i] = { ...item, blocks };
  }
  const result = next ?? items;
  setItemsMeta(result, EMPTY_INDICES, meta.openText);
  return result;
}

function closeStreamingText(items: Item[], itemId?: string, mutable = false): Item[] {
  const meta = getItemsMeta(items);
  if (meta.openText.length === 0) return items;
  if (!itemId) {
    let next: Item[] | null = null;
    for (let k = 0; k < meta.openText.length; k++) {
      const i = meta.openText[k];
      const item = items[i];
      if (item?.kind !== "assistant") continue;
      let nextBlocks: Block[] | null = null;
      const blocks = item.blocks;
      for (let j = 0; j < blocks.length; j++) {
        const block = blocks[j];
        if (block.kind === "text" && !block.done) {
          if (!nextBlocks) nextBlocks = mutable ? blocks : blocks.slice();
          nextBlocks[j] = { ...block, done: true };
        }
      }
      if (!nextBlocks || mutable) continue;
      if (!next) next = items.slice();
      next[i] = { ...item, blocks: nextBlocks };
    }
    const result = next ?? items;
    setItemsMeta(result, meta.openThinking, EMPTY_INDICES);
    return result;
  }

  let openPtr = meta.openText.length - 1;
  for (let i = items.length - 1; i >= 0 && openPtr >= 0; i--) {
    const item = items[i];
    if (realUser(item) || item.kind === "turn_end") break;
    while (openPtr >= 0 && meta.openText[openPtr] > i) openPtr--;
    if (openPtr < 0 || meta.openText[openPtr] !== i) continue;
    if (item.kind !== "assistant") continue;
    let nextBlocks: Block[] | null = null;
    let stillOpen = false;
    const blocks = item.blocks;
    for (let j = 0; j < blocks.length; j++) {
      const block = blocks[j];
      if (block.kind === "text" && !block.done) {
        if (block.itemId === itemId) {
          if (!nextBlocks) nextBlocks = mutable ? blocks : blocks.slice();
          nextBlocks[j] = { ...block, done: true };
        } else {
          stillOpen = true;
        }
      }
    }
    if (nextBlocks) {
      const nextOpenText = stillOpen ? meta.openText : removeIndex(meta.openText, i);
      if (mutable) {
        setItemsMeta(items, meta.openThinking, nextOpenText);
        return items;
      }
      const next = items.slice();
      next[i] = { ...item, blocks: nextBlocks };
      setItemsMeta(next, meta.openThinking, nextOpenText);
      return next;
    }
  }
  return items;
}

function isActiveStreamingBlock(block: Block | undefined, replay: boolean): boolean {
  if (replay || !block) return false;
  if (block.kind === "thinking") return !block.done;
  if (block.kind === "text") return !block.done;
  return false;
}

function settle(
  items: Item[],
  status: ToolStatus,
  now: number,
  replay = false,
  shellTasks: ShellTask[] = [],
  mutable = false,
): Item[] {
  const closed = closeStreamingText(closeThinking(items, now, replay, mutable), undefined, mutable);
  let bgIds: Set<string> | undefined;
  for (let i = 0; i < shellTasks.length; i++) {
    if (shellTasks[i].backgrounded) (bgIds ??= new Set()).add(shellTasks[i].id);
  }
  let next: Item[] | null = null;
  for (let i = 0; i < closed.length; i++) {
    const item = closed[i];
    if (item.kind !== "assistant") continue;
    let nextBlocks: Block[] | null = null;
    const blocks = item.blocks;
    for (let j = 0; j < blocks.length; j++) {
      const block = blocks[j];
      if (
        block.kind === "tool" &&
        (block.status === "running" || block.status === "streaming") &&
        !bgIds?.has(block.id)
      ) {
        if (!nextBlocks) nextBlocks = mutable ? blocks : blocks.slice();
        nextBlocks[j] = { ...block, status };
      }
    }
    if (!nextBlocks || mutable) continue;
    if (!next) next = closed === items ? closed.slice() : closed;
    next[i] = { ...item, blocks: nextBlocks };
  }
  const result = next ?? closed;
  setItemsMeta(result, EMPTY_INDICES, EMPTY_INDICES);
  return result;
}

function contentUpdate(
  items: Item[],
  seq: number,
  update: Record<string, unknown>,
  now: number,
  replay: boolean,
  pluginTool: boolean,
  crossTurnTool = false,
  mutable = false,
): { items: Item[]; seq: number; touchedTool?: Tool } {
  const kind = update.sessionUpdate;
  if (kind === "codex_turn" && typeof update.turnId === "string" && update.turnId) {
    let next: Item[] | null = null;
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (item.kind === "turn_end") break;
      if (realUser(item)) {
        if (update.canRevert && !item.codexRevertId) {
          if (mutable) {
            item.codexRevertId = update.turnId;
          } else {
            if (!next) next = items.slice();
            next[i] = { ...item, codexRevertId: update.turnId };
          }
        }
        break;
      }
      if (item.kind === "assistant" && !item.acpMessageId) {
        if (mutable) {
          item.acpMessageId = update.turnId;
        } else {
          if (!next) next = items.slice();
          next[i] = { ...item, acpMessageId: update.turnId };
        }
      }
    }
    if (!next) return { items, seq };
    const prevMeta = itemsMeta.get(items);
    if (prevMeta && prevMeta.length === items.length) {
      setItemsMeta(next, prevMeta.openThinking, prevMeta.openText);
    }
    return { items: next, seq };
  }
  if (kind === "agent_message_done") {
    const itemId = typeof update.itemId === "string" && update.itemId ? update.itemId : undefined;
    return { items: closeStreamingText(items, itemId, mutable), seq };
  }
  if (kind === "agent_thought_done") {
    return { items: closeThinking(items, now, replay, mutable), seq };
  }
  const content = object(update.content);
  if (kind === "user_message_chunk") {
    if (!replay) return { items, seq };
    const text = content.type === "text" && typeof content.text === "string" ? content.text : undefined;
    const image = content.type === "image" && typeof content.mimeType === "string" &&
      /^image\/[a-z0-9.+-]+$/i.test(content.mimeType) && typeof content.data === "string" && content.data.length > 0
      ? { mediaType: content.mimeType, data: content.data }
      : undefined;
    if (text === undefined && !image) return { items, seq };
    const closed = closeStreamingText(closeThinking(items, now, replay, mutable), undefined, mutable);
    const next = mutable || closed !== items ? closed : closed.slice();
    const last = next.at(-1);
    const inlineReply = update.inlineReply ?? update.codexInlineReply;
    const separateMessage = typeof inlineReply === "boolean";
    const inline = inlineReply === true;
    if (last?.kind === "user" && !separateMessage && !last.inlineReply) {
      const images = image ? [...last.images, { ...image, id: `hist-${last.id}-${last.images.length}` }] : last.images;
      if (mutable) {
        last.text += text ?? "";
        last.images = images;
      } else next[next.length - 1] = { ...last, text: last.text + (text ?? ""), images };
    } else {
      const id = `i${++seq}`;
      next.push({ kind: "user", id, text: text ?? "", images: image ? [{ ...image, id: `hist-${id}-0` }] : [], ...(inline ? { inlineReply: true } : {}) });
    }
    setItemsMeta(next, EMPTY_INDICES, EMPTY_INDICES);
    return { items: next, seq };
  }
  const steps = kind === "plan" ? planSteps(update.entries) : undefined;
  const isTool = kind === "tool_call" || kind === "tool_call_update";
  const isChunk = kind === "agent_message_chunk" || kind === "agent_thought_chunk";
  if (!steps && !isTool && !isChunk) return { items, seq };
  if (isChunk && (content.type !== "text" || typeof content.text !== "string")) return { items, seq };
  const toolId = typeof update.toolCallId === "string" ? update.toolCallId : "";
  if (isTool) {
    if (!toolId) return { items, seq };
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (!crossTurnTool && (realUser(item) || item.kind === "turn_end")) break;
      if (item.kind !== "assistant") continue;
      const blocks = item.blocks;
      let index = -1;
      for (let j = blocks.length - 1; j >= 0; j--) {
        const block = blocks[j];
        if (block.kind === "tool" && block.id === toolId) {
          index = j;
          break;
        }
      }
      if (index >= 0) {
        const previous = blocks[index] as Tool;
        const mapped = mapAcpToolCall(update, previous);
        const updatedTool: Tool = { ...previous, ...mapped, inputJson: JSON.stringify(mapped.input) };
        if (mutable) {
          blocks[index] = updatedTool;
          return { items, seq, touchedTool: updatedTool };
        }
        const nextBlocks = blocks.slice();
        nextBlocks[index] = updatedTool;
        const next = items.slice();
        next[i] = { ...item, blocks: nextBlocks };
        const prevMeta = itemsMeta.get(items);
        if (prevMeta && prevMeta.length === items.length) {
          setItemsMeta(next, prevMeta.openThinking, prevMeta.openText);
        }
        return { items: next, seq, touchedTool: updatedTool };
      }
    }
  }
  let base = steps || kind === "agent_thought_chunk" || crossTurnTool
    ? items
    : closeThinking(items, now, replay, mutable);
  if (isTool || kind === "agent_thought_chunk") {
    base = closeStreamingText(base, undefined, mutable);
  }
  let index = -1;
  for (let i = base.length - 1; i >= 0; i--) {
    if (base[i].kind === "user" || base[i].kind === "turn_end") break;
    if (base[i].kind === "assistant") { index = i; break; }
  }
  if (index < 0 && steps?.length === 0) return { items, seq };
  const baseMeta = getItemsMeta(base);
  const next = mutable || base !== items ? base : base.slice();
  if (index < 0) {
    const id = `i${++seq}`;
    next.push({ kind: "assistant", id, messageId: id, blocks: [], streamed: true, ...(!replay ? { timestamp: now } : {}) });
    index = next.length - 1;
  }
  const assistant = next[index] as Assistant;
  const blocks = mutable ? assistant.blocks : assistant.blocks.slice();
  let acpMessageId = assistant.acpMessageId;
  let acpItemId = assistant.acpItemId;
  let openThinking = baseMeta.openThinking;
  let openText = baseMeta.openText;
  let touchedTool: Tool | undefined;
  if (steps) {
    const plan: Block = { kind: "plan", steps, description: steps.length ? strProp(update.explanation) : undefined };
    const previous = blocks.findIndex(block => block.kind === "plan");
    if (previous >= 0) blocks.splice(previous, 1);
    // Preserve a trailing stream so a concurrent plan never splits Markdown
    // or thinking chunks. Keep snapshots after earlier tool-based plans.
    const last = blocks.at(-1);
    const streaming = last?.kind === "text" || last?.kind === "thinking";
    blocks.splice(blocks.length - (streaming ? 1 : 0), 0, plan);
  } else if (isTool) {
    const mapped = mapAcpToolCall(update);
    touchedTool = { kind: "tool", id: toolId, ...mapped, ...(pluginTool ? { pluginTool } : {}), inputJson: JSON.stringify(mapped.input), childCount: 0 };
    blocks.push(touchedTool);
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
          if (chunkDone) {
            if (!candidate.done && !hasOpenTextBlock(blocks)) openText = removeIndex(openText, index);
          } else if (!candidate.done) {
            openText = addIndex(openText, index);
          }
          if (mutable) {
            if (acpMessageId) assistant.acpMessageId = acpMessageId;
            if (acpItemId) assistant.acpItemId = acpItemId;
          } else {
            next[index] = { ...assistant, blocks, ...(acpMessageId ? { acpMessageId } : {}), ...(acpItemId ? { acpItemId } : {}) };
          }
          setItemsMeta(next, openThinking, openText);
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
        if (chunkDone) {
          if (!hasOpenThinkingBlock(blocks)) openThinking = removeIndex(openThinking, index);
        } else {
          openThinking = addIndex(openThinking, index);
        }
      } else {
        blocks[blocks.length - 1] = {
          ...last,
          text: last.text + content.text,
          ...(itemId && !last.itemId ? { itemId } : {}),
          ...(chunkDone ? { done: true } : {}),
        };
        if (chunkDone) {
          if (!last.done && !hasOpenTextBlock(blocks)) openText = removeIndex(openText, index);
        } else if (!last.done) {
          openText = addIndex(openText, index);
        }
      }
    } else if (blockKind === "text") {
      blocks.push({ kind: "text", text: content.text as string, ...(itemId ? { itemId } : {}), ...(chunkDone ? { done: true } : {}) });
      if (!chunkDone) openText = addIndex(openText, index);
    } else {
      blocks.push({ kind: "thinking", text: content.text as string, done: chunkDone, startedAt: now });
      if (!chunkDone) openThinking = addIndex(openThinking, index);
    }
  }
  if (mutable) {
    if (acpMessageId) assistant.acpMessageId = acpMessageId;
    if (acpItemId) assistant.acpItemId = acpItemId;
  } else {
    next[index] = { ...assistant, blocks, ...(acpMessageId ? { acpMessageId } : {}), ...(acpItemId ? { acpItemId } : {}) };
  }
  setItemsMeta(next, openThinking, openText);
  return { items: next, seq, ...(touchedTool ? { touchedTool } : {}) };
}

type AcpReplayState = NonNullable<AcpChatState["replay"]>;

function appendAnchorTextToItems(
  items: Item[],
  seq: number,
  userId: string,
  text: string,
  mutable: boolean,
): { items: Item[]; seq: number } {
  const next = mutable ? items : items.slice();
  if (userId) {
    for (let i = next.length - 1; i >= 0; i -= 1) {
      const item = next[i];
      if (item.kind === "user" && item.id === userId) {
        if (mutable) item.text += text;
        else next[i] = { ...item, text: item.text + text };
        setItemsMeta(next, EMPTY_INDICES, EMPTY_INDICES);
        return { items: next, seq };
      }
    }
  }
  const id = `i${++seq}`;
  next.push({ kind: "user", id, text, images: [] });
  setItemsMeta(next, EMPTY_INDICES, EMPTY_INDICES);
  return { items: next, seq };
}

function flushReplayImageAnchors(
  replay: AcpReplayState,
  seq: number,
  mutable: boolean,
  options: { tentative?: boolean; pending?: boolean } = { tentative: true, pending: true },
): { replay: AcpReplayState; seq: number } {
  const flushTentative = Boolean(options.tentative && replay.tentativeFirstAnchor);
  const flushPending = Boolean(options.pending && replay.pendingImageAnchor);
  if (!flushTentative && !flushPending) return { replay, seq };

  let nextItems = replay.items;
  let nextSeq = seq;
  if (flushTentative && replay.tentativeFirstAnchor) {
    const res = appendAnchorTextToItems(
      nextItems,
      nextSeq,
      replay.tentativeFirstAnchor.userId,
      replay.tentativeFirstAnchor.text,
      mutable,
    );
    nextItems = res.items;
    nextSeq = res.seq;
  }
  if (flushPending && replay.pendingImageAnchor) {
    const res = appendAnchorTextToItems(
      nextItems,
      nextSeq,
      replay.pendingImageAnchor.userId,
      replay.pendingImageAnchor.text,
      mutable,
    );
    nextItems = res.items;
    nextSeq = res.seq;
  }
  return {
    seq: nextSeq,
    replay: {
      ...replay,
      items: nextItems,
      ...(flushTentative ? { tentativeFirstAnchor: undefined } : {}),
      ...(flushPending ? { pendingImageAnchor: undefined } : {}),
    },
  };
}

function applyContentWithTool(
  state: ChatState,
  update: Record<string, unknown>,
  now: number,
  mutable = false,
): { state: ChatState; touchedTool?: Tool } {
  let replay = state.acp?.replay;
  let seq = state.seq;

  if (replay) {
    const kind = update.sessionUpdate;
    if (kind === "user_message_chunk") {
      const content = object(update.content);
      const text = content.type === "text" && typeof content.text === "string" ? content.text : undefined;
      const image = content.type === "image" && typeof content.mimeType === "string" &&
        /^image\/[a-z0-9.+-]+$/i.test(content.mimeType) && typeof content.data === "string" && content.data.length > 0
        ? { mediaType: content.mimeType, data: content.data }
        : undefined;
      const inlineReply = update.inlineReply ?? update.codexInlineReply;
      const separateMessage = typeof inlineReply === "boolean";

      if (!separateMessage && text !== undefined && !image) {
        const anchor = parseImageAnchor(text);
        const last = replay.items.at(-1);
        const activeUser = last?.kind === "user" && !last.inlineReply ? last : undefined;
        const expectedOrdinal = activeUser ? activeUser.images.length + 1 : 1;
        if (anchor && anchor.index === expectedOrdinal) {
          let nextReplay = replay;
          let nextSeq = seq;
          if (nextReplay.pendingImageAnchor) {
            const flushed = flushReplayImageAnchors(nextReplay, nextSeq, mutable, {
              tentative: false,
              pending: true,
            });
            nextReplay = flushed.replay;
            nextSeq = flushed.seq;
          }
          const latest = nextReplay.items.at(-1);
          const targetUser = latest?.kind === "user" && !latest.inlineReply ? latest : undefined;
          return {
            state: {
              ...state,
              seq: nextSeq,
              acp: {
                ...state.acp!,
                replay: {
                  ...nextReplay,
                  pendingImageAnchor: {
                    userId: targetUser?.id ?? "",
                    text,
                    index: anchor.index,
                    hasPath: Boolean(anchor.path),
                  },
                },
              },
            },
          };
        }
        const flushed = flushReplayImageAnchors(replay, seq, mutable);
        replay = flushed.replay;
        seq = flushed.seq;
      } else if (!separateMessage && image) {
        const pending = replay.pendingImageAnchor;
        const result = contentUpdate(
          replay.items,
          seq,
          update,
          now,
          true,
          isPluginId(state.harness),
          false,
          mutable,
        );
        const target = result.items.at(-1);
        const targetUser = target?.kind === "user" ? target : undefined;
        const nextTentative =
          targetUser && targetUser.images.length >= 2
            ? undefined
            : pending && pending.index === 1 && !pending.hasPath && targetUser
              ? { userId: targetUser.id, text: pending.text }
              : pending?.hasPath
                ? undefined
                : replay.tentativeFirstAnchor;
        return {
          state: {
            ...state,
            seq: result.seq,
            acp: {
              ...state.acp!,
              replay: {
                ...replay,
                items: result.items,
                pendingImageAnchor: undefined,
                tentativeFirstAnchor: nextTentative,
              },
            },
          },
          touchedTool: result.touchedTool,
        };
      } else if (separateMessage) {
        const flushed = flushReplayImageAnchors(replay, seq, mutable);
        replay = flushed.replay;
        seq = flushed.seq;
      }
    } else if (replay.pendingImageAnchor || replay.tentativeFirstAnchor) {
      const flushed = flushReplayImageAnchors(replay, seq, mutable);
      replay = flushed.replay;
      seq = flushed.seq;
    }
  }

  const crossTurnTool = !replay && update.sessionUpdate === "tool_call_update" &&
    (object(update.rawInput).IsDaemon === true || state.shellTasks.some((task) => task.id === update.toolCallId));
  const currentItems = replay?.items ?? state.items;
  const result = contentUpdate(currentItems, seq, update, now, Boolean(replay), isPluginId(state.harness), crossTurnTool, mutable);
  if (result.items === currentItems && result.seq === state.seq && replay === state.acp?.replay) {
    return { state, touchedTool: result.touchedTool };
  }
  if (replay) {
    return {
      state: { ...state, seq: result.seq, acp: { ...state.acp!, replay: { ...replay, items: result.items } } },
      touchedTool: result.touchedTool,
    };
  }
  return { state: { ...state, seq: result.seq, items: result.items }, touchedTool: result.touchedTool };
}

function applyContent(state: ChatState, update: Record<string, unknown>, now: number, mutable = false): ChatState {
  return applyContentWithTool(state, update, now, mutable).state;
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
  const item = build(`i${seq}`);
  const nextItems = [...state.items, item];
  const prevMeta = itemsMeta.get(state.items);
  if (prevMeta && prevMeta.length === state.items.length && item.kind !== "assistant") {
    setItemsMeta(nextItems, prevMeta.openThinking, prevMeta.openText);
  }
  return { ...state, seq, items: nextItems };
}

type SubagentBlock = Extract<Block, { kind: "subagent" }>;

function appendOrUpdateSubagentBlock(
  items: Item[],
  seq: number,
  block: SubagentBlock,
  now: number,
  replay: boolean,
  mutable = false,
): { items: Item[]; seq: number } {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (realUser(item) || item.kind === "turn_end") break;
    if (item.kind !== "assistant") continue;
    let blockIdx = -1;
    for (let j = item.blocks.length - 1; j >= 0; j--) {
      const existing = item.blocks[j];
      if (existing.kind === "subagent" && existing.id === block.id) {
        blockIdx = j;
        break;
      }
    }
    if (blockIdx >= 0) {
      const prev = item.blocks[blockIdx] as SubagentBlock;
      const updatedBlock: SubagentBlock = {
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
      if (mutable) {
        item.blocks[blockIdx] = updatedBlock;
        return { items, seq };
      }
      const blocks = item.blocks.slice();
      blocks[blockIdx] = updatedBlock;
      const next = items.slice();
      next[i] = { ...item, blocks };
      const prevMeta = itemsMeta.get(items);
      if (prevMeta && prevMeta.length === items.length) {
        setItemsMeta(next, prevMeta.openThinking, prevMeta.openText);
      }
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
    const closed = closeThinking(items, now, replay, mutable);
    const closedMeta = getItemsMeta(closed);
    const next = mutable || closed !== items ? closed : closed.slice();
    const id = `i${++seq}`;
    next.push({
      kind: "assistant",
      id,
      messageId: id,
      blocks: [block],
      streamed: true,
      ...(!replay ? { timestamp: now } : {}),
    });
    setItemsMeta(next, closedMeta.openThinking, closedMeta.openText);
    return { items: next, seq };
  }
  const existingAssistant = items[index] as Assistant;
  // Preserve an active trailing text/thinking stream so a concurrent subagent
  // lifecycle event (e.g. a background subagent completing mid-sentence) never
  // splits a sentence or thinking block in half.
  const streamingTail = isActiveStreamingBlock(existingAssistant.blocks.at(-1), replay);
  const base = streamingTail ? items : closeThinking(items, now, replay, mutable);
  const baseMeta = getItemsMeta(base);
  const next = mutable || base !== items ? base : base.slice();
  const assistant = next[index] as Assistant;
  const blocks = mutable ? assistant.blocks : assistant.blocks.slice();
  blocks.splice(blocks.length - (streamingTail ? 1 : 0), 0, block);
  if (!mutable) next[index] = { ...assistant, blocks };
  setItemsMeta(next, baseMeta.openThinking, baseMeta.openText);
  return { items: next, seq };
}

function findToolInItems(items: readonly Item[], toolId: string): Tool | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind !== "assistant") continue;
    const blocks = item.blocks;
    for (let j = blocks.length - 1; j >= 0; j--) {
      const b = blocks[j];
      if (b.kind === "tool" && b.id === toolId) return b;
    }
  }
  return undefined;
}

function applySubagentUpdate(
  state: ChatState,
  update: Record<string, unknown>,
  now: number,
  mutable = false,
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
    const appended = appendOrUpdateSubagentBlock(nextItems, nextSeq, block, now, isReplay, mutable);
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
  mutable = false,
): ChatState {
  const subagentId = strProp(update.subagentId);
  const inner = object(update.innerUpdate);
  if (!subagentId || typeof inner.sessionUpdate !== "string") return state;

  const replay = state.acp?.replay;
  const currentMap = replay ? replay.subagents : state.subagents;
  const existing = currentMap?.[subagentId];
  const canMutateLive = mutable && Boolean(replay) && existing?.liveItems !== undefined && existing.inspectable;
  const nextLive = contentUpdate(
    existing?.liveItems ?? [],
    existing?.liveSeq ?? 0,
    inner,
    now,
    Boolean(replay),
    isPluginId(state.harness),
    false,
    canMutateLive,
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
  touchedTool?: Tool,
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
  const tool = touchedTool && touchedTool.id === toolId ? touchedTool : findToolInItems(targetItems, toolId);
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
  // If background local discovery already created an entry keyed by childSessionId before
  // invoke_subagent returned its conversationId, fold it into toolId and remove the duplicate key.
  const duplicateBySession = childSessionId
    ? Object.values(currentMap ?? {}).find(
        (record) =>
          !record.source &&
          record.id !== toolId &&
          (record.id === childSessionId || record.sessionId === childSessionId),
      )
    : undefined;
  const baseMap =
    duplicateBySession && currentMap
      ? Object.fromEntries(
          Object.entries(currentMap).filter(([id]) => id !== duplicateBySession.id),
        )
      : currentMap;
  const name =
    strProp(tool.input.Role) ??
    strProp(tool.input.description) ??
    strProp(tool.input.TypeName) ??
    strProp(tool.input.subagent_type);
  const role = strProp(tool.input.TypeName) ?? strProp(tool.input.subagent_type);
  const rawInputModel = strProp(tool.input.Model) ?? strProp(tool.input.model);
  const inputModel =
    rawInputModel && !/^(?:inherit|default)$/i.test(rawInputModel) ? rawInputModel : undefined;
  const model = duplicateBySession?.model ?? inputModel;
  const effort = duplicateBySession?.effort;
  const prompt = strProp(tool.input.Prompt) ?? strProp(tool.input.prompt) ?? duplicateBySession?.prompt;
  const rawOutputObj =
    update.rawOutput && typeof update.rawOutput === "object" && !Array.isArray(update.rawOutput)
      ? (update.rawOutput as Record<string, unknown>)
      : null;
  const resultText = tool.result?.text;
  const hasExplicitSyncSummary =
    rawOutputObj !== null &&
    ("summary" in rawOutputObj ||
      "result" in rawOutputObj ||
      "output" in rawOutputObj ||
      "text" in rawOutputObj);
  const isAsyncAntigravityLaunch =
    state.harness === "antigravity" &&
    tool.name === "invoke_subagent" &&
    Boolean(childSessionId) &&
    (
      (typeof resultText === "string" && /Created the following subagent/i.test(resultText)) ||
      (typeof update.rawOutput === "string" && /Created the following subagent/i.test(update.rawOutput)) ||
      (rawOutputObj !== null && !hasExplicitSyncSummary) ||
      (rawOutputObj === null && !resultText && existing?.status === "running")
    );
  const knownStatus = duplicateBySession?.status ?? existing?.status;
  const status =
    tool.status === "done"
      ? isAsyncAntigravityLaunch
        ? replay
          ? knownStatus && knownStatus !== "running"
            ? knownStatus
            : "completed"
          : knownStatus && knownStatus !== "running"
            ? knownStatus
            : "running"
        : "completed"
      : tool.status === "error" || tool.status === "denied"
        ? "failed"
        : tool.status === "interrupted"
          ? "interrupted"
          : "running";

  const summary =
    !isAsyncAntigravityLaunch && resultText ? resultText : undefined;

  let nextSubagents = upsertSubagent(
    baseMap,
    {
      id: toolId,
      sessionId: childSessionId,
      toolUseId: toolId,
      name,
      role,
      model,
      effort,
      prompt,
      summary,
      latestActivity: duplicateBySession?.latestActivity ?? existing?.latestActivity,
      status,
      ...(duplicateBySession?.createdAtMs !== undefined
        ? { createdAtMs: duplicateBySession.createdAtMs }
        : existing
          ? {}
          : !replay
            ? { createdAtMs: now }
            : {}),
      ...(duplicateBySession?.updatedAtMs !== undefined
        ? { updatedAtMs: duplicateBySession.updatedAtMs }
        : !replay
          ? { updatedAtMs: now }
          : {}),
      ...(duplicateBySession?.liveItems !== undefined && existing?.liveItems === undefined
        ? { liveItems: duplicateBySession.liveItems, liveSeq: duplicateBySession.liveSeq }
        : {}),
      inspectable: Boolean(childSessionId || existing?.inspectable || duplicateBySession?.inspectable),
    },
    existing?.events.some((e) => e.id === `${toolId}:started`)
      ? undefined
      : {
          id: `${toolId}:started`,
          kind: "started",
          ...(!replay ? { timestampMs: now } : {}),
        },
  );
  if (duplicateBySession?.events.length) {
    for (const dupEvent of duplicateBySession.events) {
      nextSubagents = upsertSubagent(nextSubagents, { id: toolId }, dupEvent);
    }
  }

  if (
    (status === "completed" || status === "failed" || status === "interrupted") &&
    (!isAsyncAntigravityLaunch || tool.status !== "done")
  ) {
    nextSubagents = upsertSubagent(
      nextSubagents,
      { id: toolId, status },
      {
        id: `${toolId}:${status}`,
        kind: status,
        ...(summary ? { detail: summary } : {}),
        ...(!replay ? { timestampMs: now } : {}),
      },
    );
  }

  if (replay) {
    return { ...state, acp: { ...state.acp!, replay: { ...replay, subagents: nextSubagents } } };
  }
  return { ...state, subagents: nextSubagents };
}

function reduceAcpUpdate(
  state: ChatState,
  update: Record<string, unknown>,
  now: number,
  mutable = false,
): ChatState {
  const acp = state.acp ?? emptyAcp();
  // Kimi 2.3 replays its date reminder as a second user text chunk.
  if (state.harness === "kimi" && acp.replay && update.sessionUpdate === "user_message_chunk" &&
      acp.replay.items.at(-1)?.kind === "user") {
    const text = object(update.content).text;
    if (typeof text === "string" && /^<system-reminder>\s*Today's date is \d{4}-\d{2}-\d{2}\.[\s\S]*<\/system-reminder>\s*$/.test(text)) return state;
  }
  switch (update.sessionUpdate) {
    case "codex_turn":
      return state.harness === "codex" ? applyContent(state, update, now, mutable) : state;
    case "plan":
    case "agent_message_chunk":
    case "agent_message_done":
    case "agent_thought_chunk":
    case "agent_thought_done":
    case "user_message_chunk":
      return applyContent(state, update, now, mutable);
    case "tool_call":
    case "tool_call_update": {
      const applied = applyContentWithTool(state, update, now, mutable);
      const next = correlateAcpToolCall(applied.state, update, now, applied.touchedTool);
      if (acp.replay || state.status === "exited") return next;
      const shellTasks = updateAcpShellTasks(state.shellTasks, update, now);
      return shellTasks === state.shellTasks ? next : { ...next, shellTasks };
    }
    case "subagent_update":
      return applySubagentUpdate(state, update, now, mutable);
    case "subagent_session_update":
      return applySubagentSessionUpdate(state, update, now, mutable);
    case "codex_question": {
      const id = update.requestId;
      if (state.harness !== "codex" || acp.replay || typeof id !== "string" || !Array.isArray(update.questions) || !update.questions.length) return state;
      const optional = acp.optionalQuestions ?? [];
      if (state.pending.some((question) => question.requestId === id) || optional.some((question) => question.requestId === id)) return state;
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
      const prevMeta = itemsMeta.get(next.items);
      if (prevMeta && prevMeta.length === next.items.length) {
        setItemsMeta(items, prevMeta.openThinking, prevMeta.openText);
      }
      next = { ...next, seq, items };
      return next;
    }
    case "context_compacted":
      return append(state, id => ({ kind: "notice", id, level: "info", text: msg("上下文已压缩"), divider: true }));
    case "usage_update": {
      if (typeof update.used !== "number" || typeof update.size !== "number") return state;
      const meta = object(update._meta);
      const agyMeta = object(meta.antigravity);
      const rawAutoCompact = [
        update.autoCompactTokens,
        update.autoCompactWindow,
        update.compactionThreshold,
        update.autoCompactionThreshold,
        agyMeta.autoCompactTokens,
        agyMeta.autoCompactWindow,
        meta.autoCompactWindow,
      ].find((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0);
      return {
        ...state,
        contextUsage: {
          inputTokens: update.used,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          contextWindow: update.size,
          ...(rawAutoCompact !== undefined ? { autoCompactWindow: rawAutoCompact } : {}),
        },
      };
    }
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
      return typeof update.currentModeId === "string" ? { ...state, acp: { ...acp, configOptions: acp.configOptions.map((option) => acpOptionCategory(option) === "mode" ? { ...option, currentValue: update.currentModeId as string } : option) } } : state;
    default:
      return state;
  }
}

export function reduceAcpEvent(state: ChatState, event: AcpEvent, now: number): ChatState {
  const acp = state.acp ?? emptyAcp();
  if (state.harness === "codex" && (event.kind === "acp_ready" || event.kind === "acp_config")) {
    event = { ...event, configOptions: event.configOptions.map(o => o.id === "mode" ? { ...codexMode, currentValue: o.currentValue } : o) };
  }
  switch (event.kind) {
    case "local_acp_replay":
      return { ...state, shellTasks: [], acp: { ...acp, optionalQuestions: [], replay: { baseCount: state.items.length, items: [], subagents: {} } } };
    case "acp_preview":
      if (state.harness !== "antigravity" || !acp.replay || state.status !== "starting" ||
          state.sessionId !== event.sessionId || state.items.length > 0) return state;
      return { ...state, acp: { ...acp, replay: { ...acp.replay, preview: event.messages } } };
    case "acp_ready": {
      const { replay, ...rest } = acp;
      const shouldSettle = event.loaded || !isPluginId(state.harness);
      const replayedSubagents = replay?.subagents && Object.keys(replay.subagents).length > 0
        ? (shouldSettle ? settleRunningSubagents(replay.subagents, "interrupted", now) ?? replay.subagents : replay.subagents)
        : undefined;
      let mergedSubagents: Record<string, SubagentRecord> | undefined = state.subagents;
      if (replayedSubagents) {
        const nextMap: Record<string, SubagentRecord> = { ...replayedSubagents };
        for (const [id, existing] of Object.entries(state.subagents ?? {})) {
          if (existing.source) {
            if (!nextMap[id]) nextMap[id] = existing;
            continue;
          }
          const matchedReplay = Object.values(nextMap).find(
            (r) =>
              !r.source &&
              (r.id === id ||
                (existing.sessionId && r.sessionId === existing.sessionId) ||
                (r.sessionId && r.sessionId === id)),
          );
          if (matchedReplay) {
            nextMap[matchedReplay.id] = upsertSubagent(
              { [matchedReplay.id]: matchedReplay },
              {
                id: matchedReplay.id,
                sessionId: matchedReplay.sessionId ?? existing.sessionId,
                model: existing.model ?? matchedReplay.model,
                effort: existing.effort ?? matchedReplay.effort,
                status:
                  state.harness === "antigravity"
                    ? existing.status
                    : matchedReplay.status,
                createdAtMs: existing.createdAtMs ?? matchedReplay.createdAtMs,
                updatedAtMs: existing.updatedAtMs ?? matchedReplay.updatedAtMs,
                latestActivity: existing.latestActivity ?? matchedReplay.latestActivity,
                inspectable: matchedReplay.inspectable || existing.inspectable,
              },
            )[matchedReplay.id];
          } else {
            nextMap[id] = existing;
          }
        }
        mergedSubagents = nextMap;
      }
      let nextItems = state.items;
      let nextSeq = state.seq;
      if (replay && shouldSettle) {
        const flushed = flushReplayImageAnchors(replay, nextSeq, false);
        nextSeq = flushed.seq;
        const settled = settle(flushed.replay.items, "interrupted", now, true);
        if (replay.baseCount < state.items.length) {
          const tail = state.items.slice(replay.baseCount);
          nextItems = [...settled, ...tail];
          if (!tail.some((item) => item.kind === "assistant")) {
            setItemsMeta(nextItems, EMPTY_INDICES, EMPTY_INDICES);
          }
        } else {
          nextItems = settled;
        }
      }
      return {
        ...state, seq: nextSeq, sessionId: event.sessionId,
        status: state.status === "starting" ? "idle" : state.status,
        items: nextItems,
        ...(mergedSubagents ? { subagents: mergedSubagents } : {}),
        acp: { ...rest, configOptions: event.configOptions, supportsImages: event.supportsImages,
          ...(event.agentName ? { agentName: event.agentName } : {}),
          ...(event.agentVersion ? { agentVersion: event.agentVersion } : {}),
          ...(event.autoCompactOverride ? { autoCompactOverride: event.autoCompactOverride } : {}) },
      };
    }
    case "acp_config":
      return { ...state, acp: { ...acp, configOptions: event.configOptions } };
    case "acp_question":
      if (acp.replay || state.status === "exited" || state.harness === "codex" || state.pending.some(item => item.requestId === event.requestId)) return state;
      return { ...state, pending: [...state.pending, { requestId: event.requestId, toolUseId: event.requestId,
        toolName: "AskUserQuestion", input: {}, question: { source: "acp", fields: event.questions,
          message: event.message, blocking: true, asyncMessage: false } }] };
    case "acp_update":
      return reduceAcpUpdate(state, object(event.update), now, false);
    case "acp_permission": {
      if (state.pending.some((request) => request.requestId === event.requestId)) return state;
      const call = object(event.toolCall);
      const toolUseId = typeof call.toolCallId === "string" ? call.toolCallId : "";
      const applied = applyContentWithTool(state, { ...call, sessionUpdate: "tool_call_update" }, now);
      const updated = applied.state;
      const shellTasks = acp.replay ? state.shellTasks : updateAcpShellTasks(state.shellTasks, { ...call, status: "pending" }, now);
      const items = updated.acp?.replay?.items ?? updated.items;
      const tool = applied.touchedTool && applied.touchedTool.id === toolUseId
        ? applied.touchedTool
        : findToolInItems(items, toolUseId);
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
      const lastUser = findLastRealUser(state.items);
      const interrupted = event.stopReason === "cancelled";
      const subagents = interrupted ? settleRunningSubagents(state.subagents, "interrupted", now) : state.subagents;
      let next = append({ ...state,
        items: settle(state.items, interrupted ? "interrupted" : "error", now, false, state.shellTasks),
        shellTasks: state.shellTasks.filter((task) => task.backgrounded),
        ...(subagents !== state.subagents ? { subagents } : {}),
        pending: [], status: "idle", interruptRequested: false,
        acp: interrupted ? { ...acp, optionalQuestions: [] } : acp,
        sessionUsage: { ...state.sessionUsage, inputTokens: state.sessionUsage.inputTokens + inputTokens,
          cacheTokens: state.sessionUsage.cacheTokens + cacheTokens, outputTokens: state.sessionUsage.outputTokens + outputTokens,
          turns: state.sessionUsage.turns + 1 } },
      (id) => ({ kind: "turn_end", id, durationMs: Math.max(0, now - (lastUser?.timestamp ?? now)),
        ...(state.retried ? { retried: true } : {}),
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
        const lastUser = findLastRealUser(state.items);
        const subagents = settleRunningSubagents(state.subagents, "failed", now);
        return append({ ...state, items: settle(state.items, "error", now, false, state.shellTasks),
          shellTasks: state.shellTasks.filter((task) => task.backgrounded),
          ...(subagents !== state.subagents ? { subagents } : {}),
          pending: [], status: "idle", interruptRequested: false,
          acp: { ...acp, optionalQuestions: [] } },
          (id) => ({ kind: "turn_end", id, durationMs: Math.max(0, now - (lastUser?.timestamp ?? now)),
            ...(state.retried ? { retried: true } : {}),
            costUsd: 0, inputTokens: 0, cacheTokens: 0, outputTokens: 0, isError: true, text: event.message }));
      }
      if (event.during === "start") {
        const { replay: _replay, ...rest } = acp;
        return append({ ...state, status: "idle", acp: rest }, (id) => ({ kind: "notice", id, level: "error",
          text: event.authRequired && (state.harness === "codex" || state.harness === "antigravity" || state.harness === "kimi")
            ? msg("{label} 尚未登录。请在终端运行 {command} 完成登录后重新发送。", {
                label: harnessLabel(state.harness),
                command: state.harness === "codex" ? "codex login" : state.harness === "kimi" ? "kimi login" : "agy",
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
  // Only this private replay owns its item arrays. Live events and main-tab
  // history must keep earlier state snapshots immutable.
  for (const update of updates) {
    state = reduceAcpUpdate(state, object(update), now, true);
  }
  const rawItems = state.acp?.replay?.items ?? [];
  const items = opts?.settleRunning === false
    ? closeThinking(rawItems, now, true, true)
    : settle(rawItems, "interrupted", now, true, [], true);
  const rawSubagents = state.acp?.replay?.subagents;
  const subagents = rawSubagents && Object.keys(rawSubagents).length > 0
    ? (opts?.settleRunning === false ? rawSubagents : settleRunningSubagents(rawSubagents, "interrupted", now))
    : undefined;
  return { items, ...(subagents ? { subagents } : {}) };
}
