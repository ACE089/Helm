import { useEffect, useState } from "react";
import { bridge } from "../bridge";
import { findToolResult, shellOutputFile, type FinishedShellTask, type ShellTask } from "../chat/shell-tasks";
import type { ChatState } from "../chat/types";

export interface TaskOutput {
  text: string;
  truncated: boolean;
  loading: boolean;
}

const POLL_MS = 1500;
/** Last output seen per command, so it survives a closed panel and a deleted log file. */
const seen = new Map<string, Omit<TaskOutput, "loading">>();

/** Drops terminal escapes and keeps only the final state of lines that redraw themselves. */
export function cleanTerminalText(text: string): string {
  return text
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/g, "")
    .replace(/\r+\n/g, "\n")
    .split("\n")
    .map((line) => line.slice(line.lastIndexOf("\r") + 1))
    .join("\n")
    .replace(/\n+$/, "");
}

export function useTaskOutput(processId: string, chat: ChatState, task: ShellTask | FinishedShellTask, running: boolean): TaskOutput {
  const key = `${processId}:${task.id}`;
  const file = shellOutputFile(chat.items, task);
  // The result of a background Bash call only says where the log is.
  const result = file ? undefined : findToolResult(chat.items, task.toolUseId);
  const claude = chat.harness === "claude";
  const [state, setState] = useState<{ key: string; output: TaskOutput }>();

  useEffect(() => {
    let disposed = false;
    let timer: number | undefined;
    const read = async () => {
      if (file && bridge.readTaskOutput) {
        try {
          return await bridge.readTaskOutput(file, task.id);
        } catch {
          // The log may be gone; the running CLI can still have it.
        }
      }
      return claude ? bridge.shellTask?.(processId, task.id, false).catch(() => undefined) : undefined;
    };
    const poll = async () => {
      const found = await read();
      if (disposed) return;
      if (found) seen.set(key, { text: cleanTerminalText(found.output ?? ""), truncated: found.truncated === true });
      const last = seen.get(key) ?? { text: "", truncated: false };
      setState((old) => old?.key === key && !old.output.loading && old.output.text === last.text && old.output.truncated === last.truncated
        ? old : { key, output: { ...last, loading: false } });
      if (running) timer = window.setTimeout(poll, POLL_MS);
    };
    void poll();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [key, processId, task.id, file, claude, running]);

  const output = state?.key === key ? state.output : { text: "", truncated: false, ...seen.get(key), loading: !seen.has(key) };
  return !output.text && result ? { ...output, text: cleanTerminalText(result), loading: false } : output;
}
