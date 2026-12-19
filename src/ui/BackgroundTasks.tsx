import { useEffect, useRef, useState } from "react";
import { useApp } from "../app-store";
import { isExternalTask, shellTaskName, type FinishedShellTask, type ShellTask } from "../chat/shell-tasks";
import type { ChatState, Item } from "../chat/types";
import { msg } from "../locale";
import { IconAlertCircle, IconCheckCircle, IconChevronRight, IconMinus, IconStop } from "./Icons";
import { isImeComposing } from "./ime";
import { useNow } from "./use-now";

const RECENT = 4;

export const OUTCOME_LABELS = {
  get completed() { return msg("已完成"); },
  get failed() { return msg("失败"); },
  get stopped() { return msg("已停止"); },
  get ended() { return msg("已结束"); },
} as const;

export function taskDuration(task: ShellTask & { endedAt?: number }, now: number): string {
  if (!task.startedAt) return "";
  const seconds = Math.max(0, Math.floor(((task.endedAt ?? now) - task.startedAt) / 1000));
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) return msg("{hours} 小时 {minutes} 分", { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
  return minutes ? msg("{minutes} 分 {seconds} 秒", { minutes, seconds: seconds % 60 }) : msg("{seconds} 秒", { seconds });
}

export function TaskStatusIcon({ task }: { task: ShellTask | FinishedShellTask }) {
  const outcome = "outcome" in task ? task.outcome : null;
  return (
    <span className="flex size-4 shrink-0 items-center justify-center">
      {outcome === null ? <span className="pulse-dot bg-blue" aria-label={msg("运行中")} />
        : outcome === "failed" ? <IconAlertCircle size={14} className="text-danger" />
          : outcome === "stopped" ? <IconMinus size={14} className="text-subtle" />
            : <IconCheckCircle size={14} className="text-ok" />}
    </span>
  );
}

export function StopTaskButton({ chat, task, tabId, threadId, label = false }: {
  chat: ChatState; task: ShellTask; tabId: string; threadId?: string; label?: boolean;
}) {
  const [stopping, setStopping] = useState(false);
  if (chat.harness !== "claude" || "outcome" in task) return null;
  return (
    <button
      type="button"
      disabled={stopping}
      title={msg("停止")}
      aria-label={msg("停止 {name}", { name: shellTaskName(task) })}
      onClick={(event) => {
        event.stopPropagation();
        setStopping(true);
        void useApp.getState().stopShellTask(tabId, task.id, threadId).finally(() => setStopping(false));
      }}
      className="inline-flex h-7 min-w-7 shrink-0 items-center justify-center gap-1 rounded-md px-1.5 text-ui-sm text-muted transition-colors hover:bg-hover hover:text-danger disabled:opacity-50"
    >
      <IconStop size={12} />
      {label && <span>{stopping ? msg("停止中") : msg("停止")}</span>}
    </button>
  );
}

/** "Finished" line in the chat; it opens the command's output. */
export function TaskNotice({ item, tabId, threadId }: { item: Extract<Item, { kind: "notice" }>; tabId: string; threadId?: string }) {
  if (!item.task) return null;
  const { id, name } = item.task;
  return (
    <button
      type="button"
      onClick={() => useApp.getState().openShellTask(tabId, id, threadId)}
      title={msg("查看输出")}
      className="group -mx-2 flex max-w-full items-center gap-2 self-start rounded-lg px-2 py-1 text-left text-ui-sm text-muted transition-colors hover:bg-hover hover:text-ink"
    >
      {item.level === "error" ? <IconAlertCircle size={14} className="shrink-0 text-danger" />
        : item.level === "warn" ? <IconMinus size={14} className="shrink-0" />
          : <IconCheckCircle size={14} className="shrink-0 text-ok" />}
      <span className="shrink-0">{item.text}</span>
      <span className="min-w-0 truncate text-ink">{name}</span>
      <IconChevronRight size={12} className="shrink-0 opacity-0 transition-opacity group-hover:opacity-100" />
    </button>
  );
}

/** One quiet line above the composer while commands run; it opens a list and, from there, their output. */
export function BackgroundTasks({ chat, tabId, threadId }: { chat: ChatState; tabId: string; threadId?: string }) {
  const tasks = chat.shellTasks.filter((task) => task.backgrounded);
  if (!tasks.length) return null;
  return <RunningTasks tasks={tasks} chat={chat} tabId={tabId} threadId={threadId} />;
}

function RunningTasks({ tasks, chat, tabId, threadId }: { tasks: ShellTask[]; chat: ChatState; tabId: string; threadId?: string }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const now = useNow(1000);
  const single = tasks.length === 1 ? tasks[0] : null;
  const recent = (chat.finishedShellTasks ?? []).slice(-RECENT).reverse();

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isImeComposing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const show = (task: ShellTask) => {
    setOpen(false);
    useApp.getState().openShellTask(tabId, task.id, threadId);
  };
  const row = (task: ShellTask | FinishedShellTask) => {
    const name = shellTaskName(task);
    return (
      <li key={task.id} className="group flex items-center rounded-lg pr-1 transition-colors hover:bg-hover">
        <button type="button" onClick={() => show(task)} title={isExternalTask(task) ? undefined : task.command}
          className="flex min-w-0 flex-1 items-center gap-2.5 px-2 py-1.5 text-left">
          <TaskStatusIcon task={task} />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-ui text-ink">{name}</span>
            {task.command && !isExternalTask(task) && task.command.trim() !== name &&
              <span className="block truncate font-mono text-ui-xs text-subtle">{task.command.trim().split("\n")[0]}</span>}
          </span>
          <span className="shrink-0 text-ui-xs tabular-nums text-muted">
            {"outcome" in task && task.outcome !== "completed" ? OUTCOME_LABELS[task.outcome] : taskDuration(task, now)}
          </span>
        </button>
        <StopTaskButton chat={chat} task={task} tabId={tabId} threadId={threadId} />
      </li>
    );
  };

  return (
    <div ref={root} className="relative z-20 mb-2 min-w-0">
      {open && (
        <div role="dialog" aria-label={msg("后台任务")} className="popover-panel absolute bottom-full left-0 mb-1.5 w-[min(440px,100%)] p-1.5">
          <div className="max-h-[min(50vh,360px)] overflow-y-auto">
            <div className="px-2 pb-1 pt-1 text-ui-xs text-muted">{msg("运行中")}</div>
            <ul>{tasks.map(row)}</ul>
            {recent.length > 0 && <>
              <div className="mt-1.5 border-t border-line px-2 pb-1 pt-2.5 text-ui-xs text-muted">{msg("最近结束")}</div>
              <ul>{recent.map(row)}</ul>
            </>}
          </div>
        </div>
      )}
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((value) => !value)}
        className="flex max-w-full items-center gap-2 rounded-lg bg-canvas px-2 py-1 text-ui-sm text-muted transition-colors hover:bg-hover hover:text-ink"
      >
        <span className="pulse-dot shrink-0 bg-blue" aria-hidden="true" />
        <span className="shrink-0">{msg("{count} 个后台任务运行中", { count: tasks.length })}</span>
        {single && <>
          <span className="min-w-0 truncate text-ink">{shellTaskName(single)}</span>
          <span className="shrink-0 tabular-nums">{taskDuration(single, now)}</span>
        </>}
        <IconChevronRight size={12} className={`shrink-0 transition-transform ${open ? "rotate-90" : "-rotate-90"}`} />
      </button>
    </div>
  );
}
