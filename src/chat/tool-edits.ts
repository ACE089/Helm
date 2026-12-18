import { lineDiff, type DiffLine } from "./tool-summary";
import type { Block } from "./types";

type ToolBlock = Extract<Block, { kind: "tool" }>;

function getToolFilePath(input: Record<string, unknown>): string {
  if (typeof input.file_path === "string" && input.file_path.trim()) return input.file_path.trim();
  if (typeof input.path === "string" && input.path.trim()) return input.path.trim();
  return "";
}

function addedOrRemovedLines(text: string, kind: DiffLine["kind"]): DiffLine[] {
  return text ? text.replace(/\r?\n$/, "").split(/\r?\n/).map((line) => ({ kind, text: line })) : [];
}

export function editLines(oldText: unknown, newText: unknown): DiffLine[] {
  const before = typeof oldText === "string" ? oldText : "";
  const after = typeof newText === "string" ? newText : "";
  if (!before) return addedOrRemovedLines(after, "add");
  if (!after) return addedOrRemovedLines(before, "remove");
  return lineDiff(before, after);
}

function patchLines(patch: string): DiffLine[] {
  const lines: DiffLine[] = [];
  let inHunk = false;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("@@")) inHunk = true;
    else if (line.startsWith("diff --git ")) inHunk = false;
    else if (inHunk && (line.startsWith("+") || line.startsWith("-"))) {
      lines.push({ kind: line[0] === "+" ? "add" : "remove", text: line.slice(1) });
    }
  }
  return lines;
}

function recordedChangeLines(change: Record<string, unknown>): DiffLine[] {
  if (typeof change.diff !== "string") return editLines(change.oldText, change.newText);
  const kind = change.kind as { type?: string } | undefined;
  if (kind?.type === "add") return addedOrRemovedLines(change.diff, "add");
  if (kind?.type === "delete") return addedOrRemovedLines(change.diff, "remove");
  return patchLines(change.diff);
}

export interface ExtractedEdit {
  path: string;
  lines: DiffLine[];
  beforeText?: string;
  afterText?: string;
}

export function toolFileEdits(tool: ToolBlock): ExtractedEdit[] {
  const { input } = tool;
  if (Array.isArray(input.fileChanges) && input.fileChanges.length) {
    return input.fileChanges.flatMap((change) => {
      if (!change || typeof change.path !== "string" || !change.path.trim()) return [];
      const path = change.kind?.move_path || change.kind?.movePath || change.path;
      const hasRawPair =
        typeof change.diff !== "string" &&
        typeof change.oldText === "string" &&
        typeof change.newText === "string";
      return [{
        path,
        lines: recordedChangeLines(change),
        ...(hasRawPair ? { beforeText: change.oldText, afterText: change.newText } : {}),
      }];
    });
  }

  const path = getToolFilePath(input);
  if (!path) return [];
  if (tool.name === "MultiEdit" && Array.isArray(input.edits)) {
    const lines = input.edits.flatMap((entry) => entry ? editLines(entry.old_string, entry.new_string) : []);
    return [{ path, lines }];
  }
  if (tool.name === "Write") {
    const content = typeof input.content === "string" ? input.content : "";
    const created = tool.result?.text.startsWith("File created successfully at:");
    return [{ path, lines: created ? addedOrRemovedLines(content, "add") : [] }];
  }
  const hasRawPair = typeof input.old_string === "string" && typeof input.new_string === "string";
  return [{
    path,
    lines: editLines(input.old_string, input.new_string),
    ...(hasRawPair ? { beforeText: input.old_string as string, afterText: input.new_string as string } : {}),
  }];
}
