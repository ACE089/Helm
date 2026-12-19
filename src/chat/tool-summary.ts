import { displayPath } from "../format";
import { msg } from "../locale";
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
      const steps = msg("{count} 步", { count: tool.childCount });
      return description ? `${description} · ${steps}` : steps;
    }
    return description;
  }
  return firstStringField(input);
}

export interface DiffLine {
  kind: "add" | "remove";
  text: string;
}

const MAX_MYERS_LINES = 25_000;
const MAX_MYERS_EDIT_DISTANCE = 1_600;

function fallbackDiff(a: readonly string[], b: readonly string[]): DiffLine[] {
  const out: DiffLine[] = new Array(a.length + b.length);
  let pos = 0;
  for (let i = 0; i < a.length; i += 1) {
    out[pos++] = { kind: "remove", text: a[i] };
  }
  for (let i = 0; i < b.length; i += 1) {
    out[pos++] = { kind: "add", text: b[i] };
  }
  return out;
}

function myersDiff(a: readonly string[], b: readonly string[]): DiffLine[] {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  if (max > MAX_MYERS_LINES) {
    return fallbackDiff(a, b);
  }

  const limit = Math.min(max, MAX_MYERS_EDIT_DISTANCE);
  const trace: Int32Array[] = [];

  // d = 0 (prefix/suffix were trimmed, so a[0] !== b[0], snake length is 0)
  let x0 = 0;
  while (x0 < n && x0 < m && a[x0] === b[x0]) x0 += 1;
  trace.push(Int32Array.of(x0));
  if (x0 === n && x0 === m) return [];

  let solvedD = -1;
  for (let d = 1; d <= limit; d += 1) {
    const prev = trace[d - 1];
    const curr = new Int32Array(d + 1);
    curr.fill(-1);

    for (let k = -d; k <= d; k += 2) {
      const leftX = k > -d ? prev[(k + d - 2) >> 1] : -1;
      const rightX = k < d ? prev[(k + d) >> 1] : -1;

      const candRightX = leftX >= 0 && leftX < n ? leftX + 1 : -1;
      const candDownX = rightX >= 0 && rightX - k <= m ? rightX : -1;

      if (candRightX < 0 && candDownX < 0) continue;

      let x = candDownX >= candRightX ? candDownX : candRightX;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      curr[(k + d) >> 1] = x;

      if (x === n && y === m) {
        solvedD = d;
        break;
      }
    }

    trace.push(curr);
    if (solvedD >= 0) break;
  }

  if (solvedD < 0) {
    return fallbackDiff(a, b);
  }

  const reversed: DiffLine[] = [];
  let x = n;
  let y = m;

  for (let d = solvedD; d >= 1; d -= 1) {
    const prev = trace[d - 1];
    const k = x - y;
    const leftX = k > -d ? prev[(k + d - 2) >> 1] : -1;
    const rightX = k < d ? prev[(k + d) >> 1] : -1;

    const candRightX = leftX >= 0 && leftX < n ? leftX + 1 : -1;
    const candDownX = rightX >= 0 && rightX - k <= m ? rightX : -1;
    const down = candDownX >= candRightX;

    const prevX = down ? rightX : leftX;
    const prevK = down ? k + 1 : k - 1;
    const prevY = prevX - prevK;

    if (down) {
      reversed.push({ kind: "add", text: b[prevY] });
    } else {
      reversed.push({ kind: "remove", text: a[prevX] });
    }
    x = prevX;
    y = prevY;
  }

  reversed.reverse();
  return reversed;
}

export function lineDiff(oldText: string, newText: string): DiffLine[] {
  if (oldText === newText) return [];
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
  const a = before.slice(start, endBefore);
  const b = after.slice(start, endAfter);
  if (a.length === 0) return b.map((text): DiffLine => ({ kind: "add", text }));
  if (b.length === 0) return a.map((text): DiffLine => ({ kind: "remove", text }));
  return myersDiff(a, b);
}

export function diffCounts(lines: readonly DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.kind === "add") added += 1;
    else removed += 1;
  }
  return { added, removed };
}
