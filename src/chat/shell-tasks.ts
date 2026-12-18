import { externalCommandId } from "./external-subagents";
import type { Item } from "./types";

export interface ShellTask {
  id: string;
  toolUseId?: string;
  command?: string;
  description?: string;
  startedAt: number;
  backgrounded: boolean;
}

export type ShellTaskOutcome = "completed" | "failed" | "stopped" | "ended";

export interface FinishedShellTask extends ShellTask {
  outcome: ShellTaskOutcome;
  /** Missing when the task came from saved history. */
  endedAt?: number;
  outputFile?: string;
}

const MAX_FINISHED = 30;

export function shellTaskOutcome(status: unknown): ShellTaskOutcome {
  if (status === "completed" || status === "failed") return status;
  return isTerminalTaskStatus(status) ? "stopped" : "ended";
}

/** Adds the task, or fills in details that arrive after it already left the running list. */
export function recordFinishedTask(tasks: FinishedShellTask[] = [], task: FinishedShellTask): FinishedShellTask[] {
  const known = tasks.find((entry) => entry.id === task.id);
  if (!known) return [...tasks, task].slice(-MAX_FINISHED);
  const merged: FinishedShellTask = {
    ...known,
    outcome: task.outcome === "ended" ? known.outcome : task.outcome,
    outputFile: task.outputFile ?? known.outputFile,
  };
  return tasks.map((entry) => entry === known ? merged : entry);
}

export function isExternalTask(task: ShellTask): boolean {
  return Boolean(task.command && externalCommandId(task.command, task.toolUseId ?? task.id));
}

export function shellTaskName(task: ShellTask): string {
  if (isExternalTask(task)) return "Antigravity";
  const firstLine = task.command?.split("\n").find((line) => line.trim())?.trim();
  return task.description?.trim() || firstLine || task.id;
}

/** Claude names the log file in the result of the call that started the command. */
export function shellOutputFile(items: Item[], task: ShellTask & { outputFile?: string }): string | undefined {
  if (task.outputFile) return task.outputFile;
  const text = findToolResult(items, task.toolUseId);
  return text && /written to:?\s+(\/.*?\.output)\b/.exec(text)?.[1];
}

export function findToolResult(items: Item[], toolUseId?: string): string | undefined {
  if (!toolUseId) return undefined;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind !== "assistant") continue;
    for (const block of item.blocks) {
      if (block.kind === "tool" && block.id === toolUseId) return block.result?.text;
    }
  }
  return undefined;
}

export function isTerminalTaskStatus(status: unknown): boolean {
  return status === "completed" || status === "failed" || status === "stopped" ||
    status === "killed" || status === "cancelled" || status === "canceled";
}

export function removeShellTask(tasks: ShellTask[], id: unknown): ShellTask[] {
  return tasks.some((task) => task.id === id) ? tasks.filter((task) => task.id !== id) : tasks;
}

export function reduceShellTasks(
  tasks: ShellTask[],
  message: Record<string, unknown>,
  now: number,
  items: Item[],
): ShellTask[] {
  if (message.subtype === "background_tasks_changed") {
    if (!Array.isArray(message.tasks)) return tasks;
    const pending = new Map(tasks.map((task) => [task.id, task]));
    const running: ShellTask[] = [];
    for (const entry of message.tasks) {
      if (entry?.task_type !== "local_bash" || typeof entry.task_id !== "string") continue;
      running.push(shellTask(entry, entry.task_id, true, now, items, pending.get(entry.task_id)));
      pending.delete(entry.task_id);
    }
    const next = [...pending.values()].filter((task) => !task.backgrounded).concat(running);
    return next.length === 0 && tasks.length === 0 ? tasks : next;
  }

  const id = message.task_id;
  if (typeof id !== "string" || !id) return tasks;
  const index = tasks.findIndex((task) => task.id === id);
  const known = tasks[index];
  if (message.subtype === "task_started" && message.task_type === "local_bash") {
    const task = shellTask(message, id, message.is_backgrounded === true || known?.backgrounded === true, now, items, known);
    return index < 0 ? [...tasks, task] : tasks.map((entry) => entry.id === id ? task : entry);
  }
  if (message.subtype === "task_updated" && known) {
    const patch = message.patch as { status?: unknown; is_backgrounded?: unknown } | undefined;
    if (isTerminalTaskStatus(patch?.status)) return removeShellTask(tasks, id);
    const backgrounded = patch?.is_backgrounded;
    if (typeof backgrounded === "boolean" && backgrounded !== known.backgrounded) {
      return tasks.map((entry) => entry.id === id ? { ...entry, backgrounded } : entry);
    }
  }
  return tasks;
}

function shellTask(
  source: Record<string, unknown>,
  id: string,
  backgrounded: boolean,
  now: number,
  items: Item[],
  known?: ShellTask,
): ShellTask {
  const toolUseId = typeof source.tool_use_id === "string" ? source.tool_use_id : known?.toolUseId;
  return {
    id,
    toolUseId,
    command: findShellCommand(items, toolUseId) ?? known?.command,
    description: typeof source.description === "string" ? source.description : known?.description,
    startedAt: typeof source.start_time === "number" && Number.isFinite(source.start_time)
      ? source.start_time : known?.startedAt ?? now,
    backgrounded,
  };
}

export function findShellCommand(items: Item[], toolUseId?: string): string | undefined {
  if (!toolUseId) return undefined;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind !== "assistant") continue;
    for (const block of item.blocks) {
      if (block.kind !== "tool") continue;
      if (block.id === toolUseId && block.name === "Bash" && typeof block.input.command === "string") {
        return block.input.command;
      }
      const childCall = block.subagentLog?.find((entry) => entry.toolUseId === toolUseId);
      if (childCall?.command) return childCall.command;
    }
  }
  return undefined;
}
