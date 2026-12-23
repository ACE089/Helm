import type { DisplayEntry } from "../chat/turn-groups";
import type { SessionSearchHit } from "./session-search";

export type MessageTarget = Omit<SessionSearchHit, "entry">;
const normalize = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();

// History turn ordinals can drift after compaction, interrupted prompts or a
// truncated replay. Confirm the text before trusting an ordinal or a timestamp.
export function locateMessage(entries: DisplayEntry[], hit: MessageTarget, truncated = false) {
  const snippet = normalize(hit.snippet.replace(/^…|…$/g, ""));
  const terms = normalize(hit.query).split(" ").filter(Boolean);
  const timestamp = hit.timestamp && (/^\d+$/.test(hit.timestamp) ? Number(hit.timestamp) : Date.parse(hit.timestamp));
  let turnIndex = -1;
  let turnId: string | undefined;
  let best: { index: number; itemId: string; process: boolean; score: number } | undefined;
  for (const [index, entry] of entries.entries()) {
    if (entry.kind === "user" && !entry.item.inlineReply) {
      turnIndex++;
      turnId = entry.item.uuid ?? entry.item.codexRevertId;
    }
    const items = entry.kind === "assistant_turn" ? entry.assistants : entry.kind === "user" ? [entry.item] : [];
    for (const item of items) {
      if (item.kind !== hit.role) continue;
      const text = normalize(item.kind === "user" ? item.text :
        item.blocks.flatMap(b => b.kind === "text" ? [b.text] : []).join(" "));
      const context = !!snippet && text.includes(snippet);
      if (!context && (!terms.length || !terms.every(term => text.includes(term)))) continue;
      const identity = item.id === hit.itemId || (!!hit.turnId && (turnId === hit.turnId || item.uuid === hit.turnId));
      const score = (identity ? 16 : 0) + (timestamp === item.timestamp && timestamp != null ? 8 : 0) +
        (context ? 4 : 0) + (!truncated && turnIndex === hit.turnIndex ? 2 : 0);
      if (!score || (best && best.score >= score)) continue;
      const process = entry.kind === "assistant_turn" && entry.processSteps.some(step =>
        step.itemId === item.id && step.block.kind === "text" &&
        terms.some(term => normalize(step.block.kind === "text" ? step.block.text : "").includes(term)));
      best = { index, itemId: item.id, process, score };
    }
  }
  return best;
}
