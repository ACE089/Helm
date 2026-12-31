import { MenuPresence } from "./MenuPresence";
import { Fragment, useEffect, useRef, useState } from "react";
import { useApp } from "../app-store";
import {
  isExternalTask,
  shellTaskName,
  type FinishedShellTask,
  type ShellTask,
  type ShellTaskOutcome,
} from "../chat/shell-tasks";
import type { ChatState, Item } from "../chat/types";
import { msg, useUiLanguage } from "../locale";
import { IconAlertCircle, IconCheckCircle, IconChevronRight, IconMinus, IconStop } from "./Icons";
import { isImeComposing } from "./ime";
import { useNow } from "./use-now";

export const OUTCOME_LABELS = {
  get completed() { return msg("已完成"); },
  get failed() { return msg("失败"); },
  get stopped() { return msg("已停止"); },
  get ended() { return msg("已结束"); },
} as const;

const OUTCOME_ORDER: readonly ShellTaskOutcome[] = ["completed", "failed", "stopped", "ended"];

function singleOutcomeTitle(outcome: ShellTaskOutcome): string {
  switch (outcome) {
    case "completed": return msg("后台任务已完成");
    case "failed": return msg("后台任务执行失败");
    case "stopped": return msg("后台任务已停止");
    case "ended": return msg("后台任务已结束");
  }
}

function multiOutcomeTitle(outcome: ShellTaskOutcome, count: number): string {
  switch (outcome) {
    case "completed": return msg("{count} 个后台任务已完成", { count });
    case "failed": return msg("{count} 个后台任务执行失败", { count });
    case "stopped": return msg("{count} 个后台任务已停止", { count });
    case "ended": return msg("{count} 个后台任务已结束", { count });
  }
}

function outcomeCountLabel(outcome: ShellTaskOutcome, count: number): string {
  switch (outcome) {
    case "completed": return msg("{count} 已完成", { count });
    case "failed": return msg("{count} 失败", { count });
    case "stopped": return msg("{count} 已停止", { count });
    case "ended": return msg("{count} 已结束", { count });
  }
}

export interface BackgroundTaskSection {
  key: "running" | ShellTaskOutcome;
  label: string;
  tasks: (ShellTask | FinishedShellTask)[];
}

export type FinishedTaskGroups = Record<ShellTaskOutcome, FinishedShellTask[]>;

export function groupFinishedTasks(finished: readonly FinishedShellTask[]): FinishedTaskGroups {
  const groups: FinishedTaskGroups = { completed: [], failed: [], stopped: [], ended: [] };
  for (const task of finished) groups[task.outcome].push(task);
  return groups;
}

export function buildBackgroundTaskSections(
  running: readonly ShellTask[],
  finished: readonly FinishedShellTask[],
): BackgroundTaskSection[] {
  const groups = groupFinishedTasks(finished);
  const sections: BackgroundTaskSection[] = [];
  if (running.length > 0) sections.push({ key: "running", label: msg("运行中"), tasks: [...running] });
  for (const outcome of OUTCOME_ORDER) {
    if (groups[outcome].length > 0) {
      sections.push({ key: outcome, label: OUTCOME_LABELS[outcome], tasks: groups[outcome] });
    }
  }
  return sections;
}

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

/** One quiet line above the composer for running and finished background commands; it opens a list and, from there, their output. */
export function BackgroundTasks({ chat, tabId, threadId }: { chat: ChatState; tabId: string; threadId?: string }) {
  useUiLanguage();
  const running = chat.shellTasks.filter((task) => task.backgrounded);
  const finished = [...(chat.finishedShellTasks ?? [])].reverse();
  if (!running.length && !finished.length) return null;
  return <BackgroundTaskBar running={running} finished={finished} chat={chat} tabId={tabId} threadId={threadId} />;
}

function BackgroundTaskBar({
  running,
  finished,
  chat,
  tabId,
  threadId,
}: {
  running: ShellTask[];
  finished: FinishedShellTask[];
  chat: ChatState;
  tabId: string;
  threadId?: string;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const now = useNow(running.length ? 1000 : null);
  const groups = groupFinishedTasks(finished);
  const nonEmptyOutcomes = OUTCOME_ORDER.filter((outcome) => groups[outcome].length > 0);
  const sections = buildBackgroundTaskSections(running, finished);
  const singleRunning = running.length === 1 ? running[0] : null;
  const singleFinished = running.length === 0 && finished.length === 1 ? finished[0] : null;
  const onlyOutcome = running.length === 0 && nonEmptyOutcomes.length === 1 ? nonEmptyOutcomes[0] : null;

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
    const duration = taskDuration(task, now);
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
          {duration && (
            <span className="shrink-0 text-ui-xs tabular-nums text-muted">{duration}</span>
          )}
        </button>
        <StopTaskButton chat={chat} task={task} tabId={tabId} threadId={threadId} />
      </li>
    );
  };

  const singleRunningDuration = singleRunning ? taskDuration(singleRunning, now) : "";
  const singleFinishedDuration = singleFinished ? taskDuration(singleFinished, now) : "";

  const leadingIcon = running.length > 0 ? (
    <span className="pulse-dot shrink-0 bg-blue" aria-hidden="true" />
  ) : singleFinished ? (
    <TaskStatusIcon task={singleFinished} />
  ) : (
    <span className="flex size-4 shrink-0 items-center justify-center" aria-hidden="true">
      {groups.failed.length > 0 ? <IconAlertCircle size={14} className="text-danger" />
        : groups.completed.length > 0 ? <IconCheckCircle size={14} className="text-ok" />
          : groups.stopped.length > 0 ? <IconMinus size={14} className="text-subtle" />
            : <IconCheckCircle size={14} className="text-ok" />}
    </span>
  );

  return (
    <div ref={root} className="relative z-20 mb-2 min-w-0">
      <MenuPresence>{open && (
        <div role="dialog" data-placement="top" aria-label={msg("后台任务")} className="popover-panel absolute bottom-full left-0 mb-1.5 w-[min(440px,100%)] p-1.5">
          <div className="max-h-[min(50vh,360px)] overflow-y-auto">
            {sections.map((section, index) => (
              <Fragment key={section.key}>
                <div className={`flex items-center justify-between px-2 pb-1 text-ui-xs text-muted ${index > 0 ? "mt-1.5 border-t border-line pt-2.5" : "pt-1"}`}>
                  <span className={section.key === "failed" ? "text-danger" : undefined}>{section.label}</span>
                  <span className="tabular-nums text-subtle">{section.tasks.length}</span>
                </div>
                <ul>{section.tasks.map(row)}</ul>
              </Fragment>
            ))}
          </div>
        </div>
      )}</MenuPresence>
      <button
        type="button"
        data-mascot-perch=""
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((value) => !value)}
        className="flex max-w-full items-center gap-2 rounded-lg bg-canvas px-2 py-1 text-ui-sm text-muted transition-colors hover:bg-hover hover:text-ink"
      >
        {leadingIcon}
        {running.length > 0 ? <>
          <span className="shrink-0">{msg("{count} 个后台任务运行中", { count: running.length })}</span>
          {singleRunning && <>
            <span className="min-w-0 truncate text-ink">{shellTaskName(singleRunning)}</span>
            {singleRunningDuration && <span className="shrink-0 tabular-nums">{singleRunningDuration}</span>}
          </>}
          {nonEmptyOutcomes.length > 0 && (
            <span className="flex shrink-0 items-center gap-1.5">
              <span aria-hidden="true" className="text-subtle">·</span>
              {nonEmptyOutcomes.map((outcome, index) => (
                <Fragment key={outcome}>
                  {index > 0 && <span aria-hidden="true" className="text-subtle">·</span>}
                  <span className={outcome === "failed" ? "text-danger" : undefined}>
                    {outcomeCountLabel(outcome, groups[outcome].length)}
                  </span>
                </Fragment>
              ))}
            </span>
          )}
        </> : singleFinished ? <>
          <span className={`shrink-0 ${singleFinished.outcome === "failed" ? "text-danger" : ""}`}>
            {singleOutcomeTitle(singleFinished.outcome)}
          </span>
          <span className="min-w-0 truncate text-ink">{shellTaskName(singleFinished)}</span>
          {singleFinishedDuration && <span className="shrink-0 tabular-nums">{singleFinishedDuration}</span>}
        </> : onlyOutcome ? (
          <span className={`shrink-0 ${onlyOutcome === "failed" ? "text-danger" : ""}`}>
            {multiOutcomeTitle(onlyOutcome, finished.length)}
          </span>
        ) : <>
          <span className="shrink-0">{msg("后台任务")}</span>
          {nonEmptyOutcomes.map((outcome) => (
            <Fragment key={outcome}>
              <span aria-hidden="true" className="shrink-0 text-subtle">·</span>
              <span className={`shrink-0 ${outcome === "failed" ? "text-danger" : ""}`}>
                {outcomeCountLabel(outcome, groups[outcome].length)}
              </span>
            </Fragment>
          ))}
        </>}
        <IconChevronRight size={12} className={`shrink-0 transition-transform motion-reduce:transition-none ${open ? "rotate-90" : "-rotate-90"}`} />
      </button>
    </div>
  );
}
