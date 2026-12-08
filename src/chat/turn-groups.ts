import { isInterruptedUserText } from "./reducer";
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
  processSteps: ProcessStep[];
  finalTextBlocks: FinalTextStep[];
  toolCount: number;
  thinkingDurationMs: number;
  isLive: boolean;
  isInterrupted: boolean;
  isSingleThinking: boolean;
  lastAssistant: AssistantItem | null;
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
  const flatBlocks: ProcessStep[] = [];
  let toolCount = 0;
  let thinkingDurationMs = 0;

  for (let assistantIdx = 0; assistantIdx < assistants.length; assistantIdx += 1) {
    const assistant = assistants[assistantIdx];
    const isLastAssistant = assistantIdx === assistants.length - 1;
    for (let blockIdx = 0; blockIdx < assistant.blocks.length; blockIdx += 1) {
      const block = assistant.blocks[blockIdx];
      if (block.kind === "other") continue;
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
    if (kind === "tool" || kind === "thinking") {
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

  return {
    kind: "assistant_turn",
    id,
    assistants,
    turnEnd,
    processSteps,
    finalTextBlocks,
    toolCount,
    thinkingDurationMs,
    isLive,
    isInterrupted: Boolean(turnEnd?.interrupted),
    isSingleThinking: processSteps.length === 1 && processSteps[0].block.kind === "thinking",
    lastAssistant,
  };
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
          turnEnd: {
            kind: "turn_end",
            id: item.id,
            durationMs: 0,
            costUsd: 0,
            inputTokens: 0,
            cacheTokens: 0,
            outputTokens: 0,
            isError: false,
            interrupted: true,
          },
        });
        pendingAssistants = [];
        continue;
      }
      flushPending();
      rawGroups.push({ kind: "user", item });
    } else if (item.kind === "notice") {
      flushPending();
      rawGroups.push({ kind: "notice", item });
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
        prev.turnEnd = {
          ...item,
          isError: false,
          interrupted: true,
          text: undefined,
        };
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
    return buildAssistantTurnGroup(entry.assistants, entry.turnEnd, isLive);
  });
}
