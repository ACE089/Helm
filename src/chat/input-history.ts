import type { Item } from "./types";

export interface HistoryStepResult {
  index: number;
  text: string;
  savedDraft: string;
}

export function collectPromptHistory(items: Item[]): string[] {
  const out: string[] = [];
  for (const item of items) {
    if (item.kind !== "user") continue;
    const trimmed = item.text.trim();
    if (!trimmed) continue;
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
