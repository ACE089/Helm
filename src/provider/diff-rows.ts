import type { FileChange } from "../bridge/types";
import { msg } from "../locale";

export interface DiffRow {
  kind: "add" | "del" | "back";
  sign: "+" | "−" | "↺";
  text: string;
  title?: string;
}

// FileChange lines are always oriented "without our config -> with it";
// direction decides whether we show applying (with it) or restoring (without).
export function toRows(change: FileChange, direction: "apply" | "restore"): DiffRow[] {
  const rows: DiffRow[] = [];
  for (const line of change.lines) {
    if (direction === "apply") {
      if (line.op === "+") rows.push({ kind: "add", sign: "+", text: line.text });
      else if (line.op === "-") rows.push({ kind: "del", sign: "−", text: line.text });
      else {
        if (line.was != null) rows.push({ kind: "del", sign: "−", text: line.was });
        rows.push({ kind: "add", sign: "+", text: line.text });
      }
    } else {
      if (line.op === "+") rows.push({ kind: "del", sign: "−", text: line.text });
      else if (line.op === "-") rows.push({ kind: "add", sign: "+", text: line.text });
      else rows.push({ kind: "back", sign: "↺", text: line.was ?? line.text, title: msg("当前：{text}", { text: line.text }) });
    }
  }
  return rows;
}

export function fileTag(change: FileChange, direction: "apply" | "restore"): string | null {
  const created = direction === "apply" ? change.created : change.removed;
  const removed = direction === "apply" ? change.removed : change.created;
  if (created) return msg("新建");
  if (removed) return msg("删除");
  return null;
}
