import { msg } from "../locale";
import { attachmentDisplayLabel, segmentsToPlainText } from "./composer-model";
import type { DisplayEntry, UserItem } from "./turn-groups";

export interface NavigationTurn {
  id: string;
  question: string;
  answer: string;
}

function questionText(item: UserItem): string {
  const text = item.segments?.length ? segmentsToPlainText(item.segments) : item.text;
  return text.trim() || item.attachments?.map(attachmentDisplayLabel).join(msg("、")) ||
    (item.images.length ? msg("图片 × {count}", { count: item.images.length }) : msg("用户消息"));
}

// Use the displayed questions so interruption markers and notices never shift the anchors.
export function navigationTurns(entries: DisplayEntry[]): NavigationTurn[] {
  const turns: NavigationTurn[] = [];
  for (const entry of entries) {
    if (entry.kind === "user" && !entry.item.inlineReply) {
      turns.push({ id: entry.item.id, question: questionText(entry.item), answer: "" });
    } else if (entry.kind === "assistant_turn") {
      const current = turns.at(-1);
      if (!current || current.answer) continue;
      for (const { block } of entry.finalTextBlocks) {
        const text = block.text.trimStart();
        if (text) {
          current.answer = text.slice(0, 500);
          break;
        }
      }
    }
  }
  return turns.length > 3 ? turns : [];
}

// Find the last question above the reading line, even when only its answer is visible.
export function readingTurn(count: number, topAt: (index: number) => number, line: number): number {
  let low = 0;
  let high = count;
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    if (topAt(mid) <= line) low = mid;
    else high = mid;
  }
  return low;
}
