import type { Item } from "./types";

export interface ShellTask {
  id: string;
  toolUseId?: string;
  command?: string;
  description?: string;
  startedAt: number;
  backgrounded: boolean;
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
