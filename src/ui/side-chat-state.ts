import type { Block, ChatState, Item } from "../chat/types";
import { retryLabel } from "../chat/retry";
import { msg } from "../locale";

export function isVisibleSideChatBlock(block: Block): boolean {
  switch (block.kind) {
    case "thinking":
      return !block.done || block.text.length > 0;
    case "text":
      return block.text.length > 0;
    case "tool":
      return true;
    case "plan":
      return block.steps.length > 0 || Boolean(block.description);
    default:
      return false;
  }
}

export function hasVisibleAssistantOutput(item: Extract<Item, { kind: "assistant" }>): boolean {
  return item.blocks.some(isVisibleSideChatBlock);
}

export function turnHasAssistantBefore(items: readonly Item[], index: number): boolean {
  for (let i = index - 1; i >= 0; i -= 1) {
    const prev = items[i];
    if (prev.kind === "assistant" && hasVisibleAssistantOutput(prev)) return true;
    if ((prev.kind === "user" && !prev.inlineReply) || prev.kind === "turn_end") return false;
  }
  return false;
}

export function turnHasAssistantTextBefore(items: readonly Item[], index: number): boolean {
  for (let i = index - 1; i >= 0; i -= 1) {
    const prev = items[i];
    if (
      prev.kind === "assistant" &&
      prev.blocks.some((block) => block.kind === "text" && block.text.trim().length > 0)
    ) {
      return true;
    }
    if ((prev.kind === "user" && !prev.inlineReply) || prev.kind === "turn_end") return false;
  }
  return false;
}

export function turnHasDeniedToolBefore(items: readonly Item[], index: number): boolean {
  for (let i = index - 1; i >= 0; i -= 1) {
    const prev = items[i];
    if (
      prev.kind === "assistant" &&
      prev.blocks.some((block) => block.kind === "tool" && block.status === "denied")
    ) {
      return true;
    }
    if ((prev.kind === "user" && !prev.inlineReply) || prev.kind === "turn_end") return false;
  }
  return false;
}

function currentTurnHasLiveVisual(items: readonly Item[]): boolean {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if ((item.kind === "user" && !item.inlineReply) || item.kind === "turn_end") return false;
    if (item.kind !== "assistant") continue;
    for (let j = item.blocks.length - 1; j >= 0; j -= 1) {
      const block = item.blocks[j];
      if (block.kind === "thinking" && !block.done) return true;
      if (block.kind === "text" && !block.done && block.text.length > 0) return true;
      if (block.kind === "tool" && (block.status === "running" || block.status === "streaming")) return true;
    }
  }
  return false;
}

export interface SideChatLiveStatus {
  label: string;
  waiting: boolean;
}

export function resolveSideChatLiveStatus(
  chat: ChatState | undefined,
  hasInjected = false,
): SideChatLiveStatus | null {
  if (!chat) return null;
  if (chat.status === "starting") {
    return { label: msg("正在启动"), waiting: false };
  }
  const pending = chat.pending[0];
  if (pending) {
    return {
      label: pending.question
        ? msg("等待你的回答")
        : pending.toolName === "ExitPlanMode"
          ? msg("等待批准计划")
          : msg("等待确认 · {toolName}", { toolName: pending.toolName }),
      waiting: true,
    };
  }
  if (chat.status !== "running") {
    return hasInjected ? { label: msg("正在思考"), waiting: false } : null;
  }
  if (chat.retry) return { label: retryLabel(chat.retry), waiting: true };
  if (currentTurnHasLiveVisual(chat.items)) return null;
  return { label: msg("正在思考"), waiting: false };
}
