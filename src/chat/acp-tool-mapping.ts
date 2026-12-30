import type { Block, ToolStatus } from "./types";

type ToolBlock = Extract<Block, { kind: "tool" }>;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function string(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string");
}

export function mapAcpToolCall(call: Record<string, unknown>, previous?: ToolBlock): {
  name: string;
  input: Record<string, unknown>;
  status: ToolStatus;
  result?: { text: string; isError: boolean };
} {
  const raw = record(call.rawInput);
  const content = Array.isArray(call.content) ? call.content.map(record) : [];
  const diffs = content.filter((item) => item.type === "diff");
  const diff = diffs[0];
  const location = Array.isArray(call.locations) ? record(call.locations[0]).path : undefined;
  const title = string(call.title);
  const toolKind = string(call.kind) ?? ({ Bash: "execute", Write: "edit", Edit: "edit", Read: "read", Grep: "search", WebFetch: "fetch" } as Record<string, string>)[previous?.name ?? ""];
  const oldInput = previous?.input ?? {};
  let name = string(call.name) ?? previous?.name ?? "tool";
  let input = oldInput;
  if (toolKind === "execute") {
    name = "Bash";
    input = { ...oldInput, command: string(raw.CommandLine, raw.command_line, raw.commandLine, raw.command, oldInput.command, title) ?? "" };
    const description = string(raw.toolSummary, oldInput.description);
    if (description !== undefined) input.description = description;
  } else if (toolKind === "edit") {
    const path = string(diff?.path, location, raw.Path, raw.path, oldInput.file_path) ?? "";
    const newText = string(diff?.newText, raw.Content, raw.content);
    if (diff) {
      const oldText = string(diff.oldText) ?? "";
      name = oldText ? "Edit" : "Write";
      input = oldText
        ? { file_path: path, old_string: oldText, new_string: string(diff.newText) ?? "" }
        : { file_path: path, content: string(diff.newText) ?? "" };
    } else if (newText !== undefined) {
      name = "Write";
      input = { ...oldInput, file_path: path, content: newText };
    } else {
      name = previous?.name === "Write" ? "Write" : "Edit";
      input = { ...oldInput, file_path: path };
    }
    if (diffs.length > 0) {
      input.fileChanges = diffs;
    } else if (Array.isArray(raw.fileChanges)) {
      input.fileChanges = raw.fileChanges;
    }
  } else if (toolKind === "read") {
    name = "Read";
    input = { ...oldInput, file_path: string(location, raw.Path, raw.path, oldInput.file_path, title) ?? "" };
  } else if (toolKind === "search") {
    name = "Grep";
    input = { ...oldInput, pattern: string(raw.Query, raw.query, raw.pattern, oldInput.pattern, title) ?? "" };
  } else if (toolKind === "fetch") {
    name = "WebFetch";
    input = {
      ...oldInput,
      url: string(raw.Url, raw.url, raw.URI, raw.uri, raw.target_url, raw.targetUrl, oldInput.url, title) ?? "",
    };
  } else {
    input = { ...oldInput, ...(title !== undefined ? { title } : {}), ...raw };
  }
  const textParts = content.filter((item) => item.type === "content")
    .map((item) => record(item.content)).filter((item) => item.type === "text")
    .map((item) => string(item.text) ?? "");
  const rawOutput = record(call.rawOutput);
  let text = textParts.length > 0 ? textParts.join("\n") :
    string(call.rawOutput, rawOutput.output, rawOutput.combinedOutput, rawOutput.stdout) ?? "";
  if (toolKind === "execute") {
    const header = text.match(/^Created At: .*\nCompleted At: .*\n(Command exited with code \d+\.)\n\nCommand output:\n/);
    if (header) text = text.slice(header[0].length) || header[1];
  }
  const state = string(call.status);
  const failed = state === "failed" || (state === "completed" && toolKind === "execute" &&
    typeof rawOutput.exit_code === "number" && rawOutput.exit_code !== 0);
  const cancelled = state === "cancelled" || state === "canceled";
  const status: ToolStatus = cancelled ? "interrupted" :
    failed ? (text.toLowerCase().includes("denied permission") ? "denied" : "error") :
    state === "completed" ? "done" :
    state === "pending" || state === "in_progress" ? "running" : previous?.status ?? "running";
  const result = state === "completed" || failed || (cancelled && text) ? { text, isError: failed } : previous?.result;
  return { name, input, status, ...(result ? { result } : {}) };
}
