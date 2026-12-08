import { displayPath } from "../format";
import type { Block } from "./types";

type ToolBlock = Extract<Block, { kind: "tool" }>;

const PATH_TOOLS = new Set(["Read", "Edit", "Write", "MultiEdit", "NotebookEdit"]);
const PATTERN_TOOLS = new Set(["Grep", "Glob"]);

function firstLine(text: string): string {
  return text.split("\n")[0].trim();
}

function firstStringField(input: Record<string, unknown>): string {
  const value = Object.values(input).find((entry) => typeof entry === "string");
  return typeof value === "string" ? firstLine(value) : "";
}

export function toolSummary(tool: ToolBlock, cwd: string): string {
  const input = tool.input;
  const str = (key: string) => (typeof input[key] === "string" ? (input[key] as string) : "");
  if (tool.name === "Bash") return firstLine(str("command"));
  if (PATH_TOOLS.has(tool.name)) return displayPath(str("file_path") || str("notebook_path") || str("path"), cwd);
  if (PATTERN_TOOLS.has(tool.name)) return str("pattern");
  if (tool.name === "Task" || tool.name === "Agent") {
    const description = str("description") || str("subagent_type") || firstStringField(input);
    if (tool.childCount > 0) {
      return description ? `${description} · ${tool.childCount} 步` : `${tool.childCount} 步`;
    }
    return description;
  }
  return firstStringField(input);
}

export interface DiffLine {
  kind: "add" | "remove";
  text: string;
}

export function lineDiff(oldText: string, newText: string): DiffLine[] {
  const before = oldText.split("\n");
  const after = newText.split("\n");
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore -= 1;
    endAfter -= 1;
  }
  return [
    ...before.slice(start, endBefore).map((text): DiffLine => ({ kind: "remove", text })),
    ...after.slice(start, endAfter).map((text): DiffLine => ({ kind: "add", text })),
  ];
}

export function diffCounts(lines: DiffLine[]): { added: number; removed: number } {
  return {
    added: lines.filter((line) => line.kind === "add").length,
    removed: lines.filter((line) => line.kind === "remove").length,
  };
}
