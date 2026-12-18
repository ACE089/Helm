import { TurnPlanBuilder, type TurnPlan } from "./plan";
import { isInterruptedUserText } from "./reducer";
import { externalToolId } from "./external-subagents";
import { isSubagentToolName } from "./subagents";
import type { Block, Item } from "./types";

export type UserItem = Extract<Item, { kind: "user" }>;
export type AssistantItem = Extract<Item, { kind: "assistant" }>;
export type TurnEndItem = Extract<Item, { kind: "turn_end" }>;
export type NoticeItem = Extract<Item, { kind: "notice" }>;
export type TextBlock = Extract<Block, { kind: "text" }>;

export interface ProcessStep {
  itemId: string;
  block: Block;
  isStreamLive: boolean;
}

export interface FinalTextStep {
  itemId: string;
  block: TextBlock;
  isStreamLive: boolean;
}

export interface AssistantTurnGroup {
  kind: "assistant_turn";
  id: string;
  assistants: AssistantItem[];
  turnEnd: TurnEndItem | null;
  plan?: TurnPlan;
  processSteps: ProcessStep[];
  finalTextBlocks: FinalTextStep[];
  toolCount: number;
  thinkingDurationMs: number;
  subagentIds: string[];
  isLive: boolean;
  isInterrupted: boolean;
  isSingleThinking: boolean;
  lastAssistant: AssistantItem | null;
}

export function acpForkItemId(group: AssistantTurnGroup): string | null {
  for (let i = group.assistants.length - 1; i >= 0; i -= 1) {
    if (group.assistants[i].acpMessageId) return group.assistants[i].id;
  }
  return null;
}

export type ProcessPart =
  | { kind: "text"; step: FinalTextStep; start: number }
  | { kind: "subagent_group"; subagentId: string; start: number; steps: ProcessStep[] }
  | { kind: "details"; steps: ProcessStep[]; start: number; tools: number; thoughts: number };

function stepSubagentId(block: Block): string | null {
  if (block.kind === "subagent") return block.subagentId;
  if (block.kind === "tool" && !block.pluginTool && isSubagentToolName(block.name)) return block.id;
  return block.kind === "tool" ? externalToolId(block) ?? null : null;
}

export function processParts(steps: readonly ProcessStep[]): ProcessPart[] {
  const parts: ProcessPart[] = [];
  let currentDetails: Extract<ProcessPart, { kind: "details" }> | null = null;
  let currentSubagent: Extract<ProcessPart, { kind: "subagent_group" }> | null = null;
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    const block = step.block;
    if (block.kind === "text") {
      if (!block.text.trim()) continue;
      currentDetails = null;
      currentSubagent = null;
      parts.push({ kind: "text", step: step as FinalTextStep, start: index });
      continue;
    }
    const subId = stepSubagentId(block);
    if (subId) {
      currentDetails = null;
      if (!currentSubagent || currentSubagent.subagentId !== subId) {
        currentSubagent = { kind: "subagent_group", subagentId: subId, start: index, steps: [] };
        parts.push(currentSubagent);
      }
      currentSubagent.steps.push(step);
      continue;
    }
    if (block.kind === "thinking" && !block.text.trim()) continue;
    if (block.kind === "tool" || block.kind === "thinking") {
      currentSubagent = null;
      if (!currentDetails) {
        currentDetails = { kind: "details", steps: [], start: index, tools: 0, thoughts: 0 };
        parts.push(currentDetails);
      }
      currentDetails.steps.push(step);
      if (block.kind === "tool") currentDetails.tools += 1;
      else currentDetails.thoughts += 1;
    }
  }
  return parts;
}

export type DisplayEntry =
  | { kind: "user"; item: UserItem }
  | { kind: "notice"; item: NoticeItem }
  | AssistantTurnGroup;

function buildAssistantTurnGroup(
  assistants: AssistantItem[],
  turnEnd: TurnEndItem | null,
  isLive: boolean,
): AssistantTurnGroup {
  const plan = new TurnPlanBuilder();
  const flatBlocks: ProcessStep[] = [];
  const subagentIdSet = new Set<string>();
  let toolCount = 0;
  let thinkingDurationMs = 0;

  for (let assistantIdx = 0; assistantIdx < assistants.length; assistantIdx += 1) {
    const assistant = assistants[assistantIdx];
    const isLastAssistant = assistantIdx === assistants.length - 1;
    for (let blockIdx = 0; blockIdx < assistant.blocks.length; blockIdx += 1) {
      const block = assistant.blocks[blockIdx];
      if (block.kind === "other" || plan.consume(block)) continue;
      const subId = stepSubagentId(block);
      if (subId?.startsWith("external:agy:") && subagentIdSet.has(subId)) continue;
      if (subId) subagentIdSet.add(subId);
      if (block.kind === "tool") toolCount += 1;
      if (block.kind === "thinking" && typeof block.durationMs === "number") {
        thinkingDurationMs += block.durationMs;
      }
      const isStreamLive =
        isLive &&
        isLastAssistant &&
        assistant.streamed &&
        blockIdx === assistant.blocks.length - 1;
      flatBlocks.push({
        itemId: assistant.id,
        block,
        isStreamLive,
      });
    }
  }

  let lastProcessIdx = -1;
  for (let i = flatBlocks.length - 1; i >= 0; i -= 1) {
    const kind = flatBlocks[i].block.kind;
    if (kind === "tool" || kind === "thinking" || kind === "subagent") {
      lastProcessIdx = i;
      break;
    }
  }

  let processSteps: ProcessStep[];
  let finalTextBlocks: FinalTextStep[];

  if (lastProcessIdx === -1) {
    processSteps = [];
    finalTextBlocks = flatBlocks.filter(
      (step): step is FinalTextStep => step.block.kind === "text",
    );
  } else {
    processSteps = flatBlocks.slice(0, lastProcessIdx + 1);
    finalTextBlocks = flatBlocks
      .slice(lastProcessIdx + 1)
      .filter((step): step is FinalTextStep => step.block.kind === "text");
  }

  const id = assistants[0]?.id ?? turnEnd?.id ?? "turn-empty";
  const lastAssistant = assistants.length > 0 ? assistants[assistants.length - 1] : null;
  const subagentIds = [...subagentIdSet];

  return {
    kind: "assistant_turn",
    id,
    assistants,
    turnEnd,
    plan: plan.build(),
    processSteps,
    finalTextBlocks,
    toolCount,
    thinkingDurationMs,
    subagentIds,
    isLive,
    isInterrupted: Boolean(turnEnd?.interrupted),
    isSingleThinking:
      processSteps.length === 1 &&
      processSteps[0].block.kind === "thinking" &&
      subagentIds.length === 0,
    lastAssistant,
  };
}

// Items are immutable, so a turn built from the same `turnEnd` item (or, while still
// live, the same last assistant item) is the same turn. Reusing the group object keeps
// `memo` effective for every finished turn while a later one streams. The reducer can
// replace any assistant item (a tool result settling in an earlier message), so every
// assistant identity is compared, not just the first and last.
const groupCache = new WeakMap<Item, AssistantTurnGroup>();
const entryCache = new WeakMap<
  UserItem | NoticeItem,
  { kind: "user"; item: UserItem } | { kind: "notice"; item: NoticeItem }
>();
const interruptedTurnEndCache = new WeakMap<UserItem, TurnEndItem>();
const mergedTurnEndCache = new WeakMap<TurnEndItem, TurnEndItem>();

function cachedEntry(
  item: UserItem | NoticeItem,
): { kind: "user"; item: UserItem } | { kind: "notice"; item: NoticeItem } {
  let entry = entryCache.get(item);
  if (!entry) {
    entry = item.kind === "user" ? { kind: "user", item } : { kind: "notice", item };
    entryCache.set(item, entry);
  }
  return entry;
}

function interruptedTurnEndFor(item: UserItem): TurnEndItem {
  let turnEnd = interruptedTurnEndCache.get(item);
  if (!turnEnd) {
    turnEnd = {
      kind: "turn_end",
      id: item.id,
      durationMs: 0,
      costUsd: 0,
      inputTokens: 0,
      cacheTokens: 0,
      outputTokens: 0,
      isError: false,
      interrupted: true,
    };
    interruptedTurnEndCache.set(item, turnEnd);
  }
  return turnEnd;
}

function cachedTurnGroup(assistants: AssistantItem[], turnEnd: TurnEndItem | null, isLive: boolean) {
  const key = turnEnd ?? assistants[assistants.length - 1];
  if (!key) return buildAssistantTurnGroup(assistants, turnEnd, isLive);
  const cached = groupCache.get(key);
  if (
    cached &&
    cached.turnEnd === turnEnd &&
    cached.isLive === isLive &&
    cached.assistants.length === assistants.length &&
    cached.assistants.every((assistant, idx) => assistant === assistants[idx])
  ) {
    return cached;
  }
  const group = buildAssistantTurnGroup(assistants, turnEnd, isLive);
  groupCache.set(key, group);
  return group;
}

export function groupChatItems(items: Item[], liveRunning: boolean): DisplayEntry[] {
  const rawGroups: (
    | { kind: "user"; item: UserItem }
    | { kind: "notice"; item: NoticeItem }
    | { kind: "turn"; assistants: AssistantItem[]; turnEnd: TurnEndItem | null }
  )[] = [];

  let pendingAssistants: AssistantItem[] = [];

  const flushPending = () => {
    if (pendingAssistants.length === 0) return;
    rawGroups.push({
      kind: "turn",
      assistants: pendingAssistants,
      turnEnd: null,
    });
    pendingAssistants = [];
  };

  for (const item of items) {
    if (item.kind === "user") {
      if (item.images.length === 0 && isInterruptedUserText(item.text)) {
        const prev = rawGroups[rawGroups.length - 1];
        if (pendingAssistants.length === 0 && prev && prev.kind === "turn" && prev.turnEnd?.interrupted) {
          continue;
        }
        rawGroups.push({
          kind: "turn",
          assistants: pendingAssistants,
          turnEnd: interruptedTurnEndFor(item),
        });
        pendingAssistants = [];
        continue;
      }
      flushPending();
      rawGroups.push(cachedEntry(item));
    } else if (item.kind === "notice") {
      if (!item.taskNotification) flushPending();
      rawGroups.push(cachedEntry(item));
    } else if (item.kind === "assistant") {
      pendingAssistants.push(item);
    } else if (item.kind === "turn_end") {
      const prev = rawGroups[rawGroups.length - 1];
      if (
        pendingAssistants.length === 0 &&
        prev &&
        prev.kind === "turn" &&
        prev.turnEnd?.interrupted &&
        (item.interrupted || (item.isError && (!item.text || isInterruptedUserText(item.text))))
      ) {
        let merged = mergedTurnEndCache.get(item);
        if (!merged) {
          merged = { ...item, isError: false, interrupted: true, text: undefined };
          mergedTurnEndCache.set(item, merged);
        }
        prev.turnEnd = merged;
        continue;
      }
      rawGroups.push({
        kind: "turn",
        assistants: pendingAssistants,
        turnEnd: item,
      });
      pendingAssistants = [];
    }
  }

  flushPending();

  return rawGroups.map((entry, idx) => {
    if (entry.kind === "user" || entry.kind === "notice") {
      return entry;
    }
    const isLast = idx === rawGroups.length - 1;
    const isLive = isLast && liveRunning && entry.turnEnd === null;
    return cachedTurnGroup(entry.assistants, entry.turnEnd, isLive);
  });
}
