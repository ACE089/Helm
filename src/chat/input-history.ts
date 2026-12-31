import { textToSegments, type AttachmentItem, type DraftSegment } from "./composer-model";
import { isInterruptedUserText } from "./reducer";
import type { Item, UserImage } from "./types";

export interface HistoryStepResult {
  index: number;
  text: string;
  savedDraft: string;
}

export interface ComposerDraftSnapshot {
  draft: string;
  segments: DraftSegment[];
  attachments: AttachmentItem[];
  images: UserImage[];
}

export interface ComposerHistoryState {
  /**
   * Cursor into the virtual prompt timeline:
   * - `0 .. history.length - 1`: viewing sent prompt `history[index]` (plain text, no attachments)
   * - `history.length`: viewing `recalledDraft` (when present) after a recall that displaced `savedDraft`
   */
  index: number;
  savedDraft: ComposerDraftSnapshot;
  recalledDraft?: ComposerDraftSnapshot;
}

export interface ComposerHistoryStepResult {
  draft: ComposerDraftSnapshot;
  history: ComposerHistoryState | null;
}

export interface SideChatQuoteSnapshot {
  id: string;
  text: string;
}

export interface SideChatDraftSnapshot {
  draft: string;
  attachments: AttachmentItem[];
  quotes: SideChatQuoteSnapshot[];
}

export interface SideChatHistoryState {
  index: number;
  savedDraft: SideChatDraftSnapshot;
}

export interface SideChatHistoryStepResult {
  draft: SideChatDraftSnapshot;
  history: SideChatHistoryState | null;
}

export function collectPromptHistory(items: Item[]): string[] {
  const out: string[] = [];
  for (const item of items) {
    if (item.kind !== "user") continue;
    const trimmed = item.text.trim();
    if (!trimmed) continue;
    if (item.images.length === 0 && isInterruptedUserText(trimmed)) continue;
    if (out[out.length - 1] === trimmed) continue;
    out.push(trimmed);
  }
  return out;
}

export function stepPromptHistory(
  history: string[],
  currentIndex: number,
  currentDraft: string,
  savedDraft: string,
  direction: "up" | "down",
): HistoryStepResult | null {
  if (direction === "up") {
    if (history.length === 0) return null;
    if (currentIndex === -1) {
      return {
        index: history.length - 1,
        text: history[history.length - 1],
        savedDraft: currentDraft,
      };
    }
    if (currentIndex > 0) {
      return {
        index: currentIndex - 1,
        text: history[currentIndex - 1],
        savedDraft,
      };
    }
    return null;
  }

  if (currentIndex === -1) return null;
  if (currentIndex < history.length - 1) {
    return {
      index: currentIndex + 1,
      text: history[currentIndex + 1],
      savedDraft,
    };
  }
  return {
    index: -1,
    text: savedDraft,
    savedDraft: "",
  };
}

export function cloneComposerDraft(snapshot: ComposerDraftSnapshot): ComposerDraftSnapshot {
  return {
    draft: snapshot.draft,
    segments: snapshot.segments.map((seg) => ({ ...seg })),
    attachments: snapshot.attachments.map((att) => ({ ...att })),
    images: snapshot.images.map((img) => ({ ...img })),
  };
}

export function textComposerDraft(text: string): ComposerDraftSnapshot {
  return {
    draft: text,
    segments: textToSegments(text),
    attachments: [],
    images: [],
  };
}

export function hasComposerDraftContent(
  snapshot: ComposerDraftSnapshot | null | undefined,
): boolean {
  if (!snapshot) return false;
  return (
    snapshot.draft.trim().length > 0 ||
    snapshot.attachments.length > 0 ||
    snapshot.images.length > 0 ||
    snapshot.segments.some(
      (seg) =>
        seg.type === "mention" ||
        seg.type === "quote" ||
        seg.type === "paste" ||
        seg.type === "codeRef",
    )
  );
}

/**
 * Keep any displaced unsent draft (including attachments/mentions) recoverable via ArrowDown
 * after a successful message recall, even when recalling the first message empties `remainingHistory`.
 */
export function preserveDisplacedDraftOnRecall(
  remainingHistory: readonly string[],
  currentHistory: ComposerHistoryState | null | undefined,
  currentDraft: ComposerDraftSnapshot,
  recalledDraft: ComposerDraftSnapshot,
): ComposerHistoryState | null {
  const displaced = currentHistory
    ? hasComposerDraftContent(currentHistory.savedDraft)
      ? currentHistory.savedDraft
      : null
    : hasComposerDraftContent(currentDraft)
      ? currentDraft
      : null;
  if (!displaced) return null;
  return {
    index: remainingHistory.length,
    savedDraft: cloneComposerDraft(displaced),
    recalledDraft: cloneComposerDraft(recalledDraft),
  };
}

export function stepComposerHistory(
  history: readonly string[],
  currentState: ComposerHistoryState | null | undefined,
  currentDraft: ComposerDraftSnapshot,
  direction: "up" | "down",
): ComposerHistoryStepResult | null {
  if (direction === "up") {
    if (history.length === 0) return null;
    if (!currentState) {
      return {
        draft: textComposerDraft(history[history.length - 1]),
        history: {
          index: history.length - 1,
          savedDraft: cloneComposerDraft(currentDraft),
        },
      };
    }
    const clampedIndex = Math.min(currentState.index, history.length);
    if (clampedIndex <= 0) return null;
    const nextIndex = clampedIndex - 1;
    return {
      draft: textComposerDraft(history[nextIndex]),
      history: {
        ...currentState,
        index: nextIndex,
      },
    };
  }

  if (!currentState) return null;
  if (currentState.index < history.length - 1) {
    const nextIndex = currentState.index + 1;
    return {
      draft: textComposerDraft(history[nextIndex]),
      history: {
        ...currentState,
        index: nextIndex,
      },
    };
  }
  if (currentState.recalledDraft && currentState.index < history.length) {
    return {
      draft: cloneComposerDraft(currentState.recalledDraft),
      history: {
        ...currentState,
        index: history.length,
      },
    };
  }
  return {
    draft: cloneComposerDraft(currentState.savedDraft),
    history: null,
  };
}

export function cloneSideChatDraft(snapshot: SideChatDraftSnapshot): SideChatDraftSnapshot {
  return {
    draft: snapshot.draft,
    attachments: snapshot.attachments.map((att) => ({ ...att })),
    quotes: snapshot.quotes.map((q) => ({ ...q })),
  };
}

export function textSideChatDraft(text: string): SideChatDraftSnapshot {
  return {
    draft: text,
    attachments: [],
    quotes: [],
  };
}

export function stepSideChatHistory(
  history: readonly string[],
  currentState: SideChatHistoryState | null | undefined,
  currentDraft: SideChatDraftSnapshot,
  direction: "up" | "down",
): SideChatHistoryStepResult | null {
  if (direction === "up") {
    if (history.length === 0) return null;
    if (!currentState) {
      return {
        draft: textSideChatDraft(history[history.length - 1]),
        history: {
          index: history.length - 1,
          savedDraft: cloneSideChatDraft(currentDraft),
        },
      };
    }
    const clampedIndex = Math.min(currentState.index, history.length);
    if (clampedIndex <= 0) return null;
    const nextIndex = clampedIndex - 1;
    return {
      draft: textSideChatDraft(history[nextIndex]),
      history: {
        ...currentState,
        index: nextIndex,
      },
    };
  }

  if (!currentState) return null;
  if (currentState.index < history.length - 1) {
    const nextIndex = currentState.index + 1;
    return {
      draft: textSideChatDraft(history[nextIndex]),
      history: {
        ...currentState,
        index: nextIndex,
      },
    };
  }
  return {
    draft: cloneSideChatDraft(currentState.savedDraft),
    history: null,
  };
}
