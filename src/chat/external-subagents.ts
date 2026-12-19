import type { ExternalSubagentUpdate } from "../bridge/types";
import type { SubagentRecord, SubagentStatus } from "./subagents";
import type { Block, ChatState, Item } from "./types";

type Tool = Extract<Block, { kind: "tool" }>;
type Records = Record<string, SubagentRecord>;

// Only classify the executable at the start of a shell invocation. A mention of
// agy in a prompt, script body, grep command or a plugin title isn't a launch.
export function externalToolId(tool: Tool): string | undefined {
  if (tool.pluginTool || tool.name !== "Bash" || typeof tool.input.command !== "string") return;
  return externalCommandId(tool.input.command, tool.id);
}

export function externalCommandId(command: string, id: string): string | undefined {
  const cmd = command.trim()
    .replace(/^(?:\/[^\s]+\/)?(?:zsh|bash|sh) -l?c (['"])([\s\S]+)\1$/, "$2")
    .replace(/^RUNNER=(?:"[^"\n]*agy-runner\.mjs"|'[^'\n]*agy-runner\.mjs'|[^\s;]+agy-runner\.mjs)[;\n]\s*/, "");
  const direct = /^(?:(?:[^\s'";&|]+\/)?agy|"[^"\n]*\/agy"|'[^'\n]*\/agy')\s+(.+)$/s.exec(cmd);
  if (direct && /^-(?!-?(?:help|version)\b)/.test(direct[1]) &&
    /(?:^|\s)(?:-p|--print|--prompt|--input-format)(?:\s|=|$)/.test(direct[1])) {
    return `direct:agy:${id}`;
  }
  const runner = /^(?:[^\s]+\/)?node\s+(?:"[^"\n]*agy-runner\.mjs"|'[^'\n]*agy-runner\.mjs'|[^\s]*agy-runner\.mjs|"?\$RUNNER"?)\s+(?:run|resume)\s+--run-id[=\s]+["']?([\w-]{1,64})["']?(?=\s|$)/.exec(cmd);
  if (runner) return `external:agy:${runner[1]}`;
}

export function observeExternalTool(
  records: Records | undefined, tool: Tool, now?: number,
): Records | undefined {
  const id = externalToolId(tool);
  if (!id) return records;
  const prev = records?.[id];
  if (prev?.source === "runner") return records;
  const status = tool.status === "error" || tool.status === "denied" ? "failed"
    : tool.status === "interrupted" ? "interrupted"
    : tool.status === "done" ? "completed" : "running";
  if (prev?.status === status) return records;
  return {
    ...records,
    [id]: {
      id, source: "direct", harness: "antigravity", toolUseId: tool.id, name: "Antigravity", status,
      createdAtMs: prev?.createdAtMs ?? now, updatedAtMs: now, inspectable: false, events: [],
    },
  };
}

export function setDirectToolStatus(state: ChatState, toolId: string | undefined, status: SubagentStatus, now: number) {
  if (!toolId || !state.subagents) return state;
  const record = Object.values(state.subagents).find(sub => sub.source === "direct" && sub.toolUseId === toolId);
  if (!record || record.status === status) return state;
  return { ...state, subagents: { ...state.subagents, [record.id]: { ...record, status, updatedAtMs: now } } };
}

export function receiveExternal(state: ChatState, event: ExternalSubagentUpdate, replay = false): ChatState {
  if (!event || event.version !== 1 || event.harness !== "antigravity" ||
      (event.parentSessionId && event.parentSessionId !== state.sessionId)) return state;
  const id = `external:agy:${event.runId}`;
  const prev = state.subagents?.[id];
  const timestampMs = event.timestampMs;
  if (prev?.source === "runner" &&
      (prev.status !== "running" || timestampMs < (prev.updatedAtMs ?? 0))) return state;
  const status = event.status === "started" ? "running" : event.status;
  const priorTurn = event.conversationId && !event.model && !prev?.model
    ? Object.values(state.subagents ?? {}).reverse().find(sub => sub.source === "runner" && sub.sessionId === event.conversationId)
    : undefined;
  const record: SubagentRecord = {
    ...prev, id, source: "runner", harness: event.harness, name: event.name || prev?.name || "Antigravity",
    model: event.model ?? prev?.model ?? priorTurn?.model,
    effort: event.effort ?? prev?.effort ?? (event.model ? undefined : priorTurn?.effort),
    sessionId: event.conversationId ?? prev?.sessionId,
    createdAtMs: prev?.source === "runner" ? prev.createdAtMs : timestampMs,
    updatedAtMs: timestampMs, status, inspectable: true, events: prev?.events ?? [],
    prompt: event.taskMessage ?? prev?.prompt,
    summary: event.summary ?? prev?.summary,
  };
  if (event.toolName || event.text || event.activity === "tool") {
    const steps = [...(prev?.steps ?? [])];
    const step = { index: event.stepIndex, tool: event.toolName, text: event.text, status: event.stepStatus };
    const index = step.index == null ? -1 : steps.findIndex(entry => entry.index === step.index);
    if (index < 0) steps.push(step);
    else steps[index] = { ...step, tool: step.tool ?? steps[index].tool, text: step.text ?? steps[index].text };
    record.steps = steps.slice(-200);
  }
  const subagents = { ...state.subagents, [id]: record };
  // Normal runs already have a shell block. Unwrapped calls can still report
  // directly, but never insert a historical launch into the current turn.
  if (prev || replay) return { ...state, subagents };
  const seq = state.seq + 1;
  const item: Item = {
    kind: "assistant", id: `i${seq}`, messageId: id, streamed: false, timestamp: timestampMs,
    blocks: [{ kind: "subagent", id, subagentId: id, name: record.name, action: "started", timestampMs }],
  };
  return { ...state, seq, subagents, items: [...state.items, item] };
}

export function restoreExternal(state: ChatState, events: ExternalSubagentUpdate[]): ChatState {
  let next = state;
  for (const event of events) {
    if (!event) continue;
    const current = state.subagents?.[`external:agy:${event.runId}`];
    if (current?.source === "runner" || current?.status === "running") continue;
    next = receiveExternal(next, event, true);
  }
  if (next !== state && next.subagents) {
    for (const sub of Object.values(next.subagents)) {
      if (sub.source === "runner" && sub.status === "running" && sub !== state.subagents?.[sub.id]) {
        next.subagents[sub.id] = { ...sub, status: "interrupted" };
      }
    }
  }
  return next;
}
