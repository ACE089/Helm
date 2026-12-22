import type { Item } from "../chat/types";

export const PIN_REATTACH_THRESHOLD_PX = 32;

export interface ScrollableElementLike {
  nodeType?: number;
  parentElement: ScrollableElementLike | null;
  scrollHeight: number;
  clientHeight: number;
  scrollTop: number;
  ownerDocument?: {
    defaultView?: {
      getComputedStyle?: (el: ScrollableElementLike) => { overflowY: string };
    } | null;
  } | null;
}

/**
 * Returns true when an ancestor between `target` (inclusive, or its parent if a Text node)
 * and `boundary` (exclusive) is a vertically scrollable container with upward scroll room.
 */
export function hasScrollableAncestorWithUpwardRoom(
  target: EventTarget | null,
  boundary: HTMLElement | ScrollableElementLike | null,
  getOverflowY?: (el: ScrollableElementLike) => string,
): boolean {
  if (!target || !boundary) return false;
  const raw = target as Partial<ScrollableElementLike>;
  let el: ScrollableElementLike | null =
    raw.nodeType === 3 ? raw.parentElement ?? null : (raw as ScrollableElementLike);

  while (el && el !== boundary) {
    if (
      typeof el.scrollHeight === "number" &&
      typeof el.clientHeight === "number" &&
      typeof el.scrollTop === "number" &&
      el.scrollHeight > el.clientHeight + 1 &&
      el.scrollTop > 0
    ) {
      const overflowY = getOverflowY
        ? getOverflowY(el)
        : (
            el.ownerDocument?.defaultView?.getComputedStyle?.(el) ??
            (typeof window !== "undefined"
              ? window.getComputedStyle?.(el as unknown as Element)
              : undefined)
          )?.overflowY ?? "";
      if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") {
        return true;
      }
    }
    el = el.parentElement ?? null;
  }
  return false;
}

export function distanceFromBottom(
  scrollHeight: number,
  scrollTop: number,
  clientHeight: number,
): number {
  if (!Number.isFinite(scrollHeight) || !Number.isFinite(scrollTop) || !Number.isFinite(clientHeight)) {
    return 0;
  }
  return Math.max(0, scrollHeight - scrollTop - clientHeight);
}

export interface ScrollFollowTransitionInput {
  currentlyPinned: boolean;
  jumpingToBottom: boolean;
  scrollTop: number;
  prevScrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export interface ScrollFollowTransitionResult {
  pinned: boolean;
  jumpingToBottom: boolean;
  showScrollButton: boolean;
}

/**
 * Resolve auto-follow state on a main chat scroll event.
 * - Never detaches when scrollHeight grows while scrollTop has not moved upward.
 * - Immediately detaches when the user scrolls upward away from the bottom.
 * - Suppresses button flicker while a programmatic smooth jump-to-bottom is in flight.
 */
export function resolveScrollFollowOnScroll(
  input: ScrollFollowTransitionInput,
): ScrollFollowTransitionResult {
  const { currentlyPinned, jumpingToBottom, scrollTop, prevScrollTop, scrollHeight, clientHeight } =
    input;
  const dist = distanceFromBottom(scrollHeight, scrollTop, clientHeight);
  const canScroll = scrollHeight > clientHeight + 4;

  if (!canScroll) {
    return { pinned: true, jumpingToBottom: false, showScrollButton: false };
  }

  if (jumpingToBottom) {
    if (dist <= PIN_REATTACH_THRESHOLD_PX) {
      return { pinned: true, jumpingToBottom: false, showScrollButton: false };
    }
    return { pinned: true, jumpingToBottom: true, showScrollButton: false };
  }

  if (currentlyPinned) {
    const movedUpward = scrollTop < prevScrollTop - 2;
    if (movedUpward && dist > 4) {
      return {
        pinned: false,
        jumpingToBottom: false,
        showScrollButton: dist > PIN_REATTACH_THRESHOLD_PX,
      };
    }
    return { pinned: true, jumpingToBottom: false, showScrollButton: false };
  }

  if (dist <= PIN_REATTACH_THRESHOLD_PX) {
    return { pinned: true, jumpingToBottom: false, showScrollButton: false };
  }

  return {
    pinned: false,
    jumpingToBottom: false,
    showScrollButton: true,
  };
}

/**
 * Lightweight tail signature of chat items so we can tell when new assistant/notice
 * content arrived while the user is scrolled up reading earlier turns.
 */
export function computeChatTailSignature(
  items: readonly Item[],
  previewCount: number,
  startingPrompt: string | null,
): string {
  const len = items.length;
  if (len === 0) {
    return `0:${previewCount}:${startingPrompt ? startingPrompt.length : 0}`;
  }
  const last = items[len - 1];
  if (last.kind === "assistant") {
    const blockCount = last.blocks.length;
    const tailBlock = blockCount > 0 ? last.blocks[blockCount - 1] : null;
    let tailDetail = "";
    if (tailBlock) {
      if (tailBlock.kind === "text" || tailBlock.kind === "thinking") {
        tailDetail = `${tailBlock.kind}:${tailBlock.text.length}`;
      } else if (tailBlock.kind === "tool") {
        tailDetail = `tool:${tailBlock.id}:${tailBlock.status}:${tailBlock.result?.text.length ?? 0}:${tailBlock.subagentLog?.length ?? 0}`;
      } else {
        tailDetail = tailBlock.kind;
      }
    }
    return `${len}:a:${last.id}:${blockCount}:${tailDetail}`;
  }
  if (last.kind === "user") {
    return `${len}:u:${last.id}:${last.text.length}`;
  }
  if (last.kind === "turn_end") {
    return `${len}:e:${last.id}:${last.isError ? 1 : 0}`;
  }
  return `${len}:n:${last.id}:${last.text.length}`;
}
