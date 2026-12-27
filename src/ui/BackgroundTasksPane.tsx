import { memo, useLayoutEffect, useMemo, useRef } from "react";
import { sideChatProcessId, useApp, type TabState } from "../app-store";
import { isExternalTask, shellTaskName, type FinishedShellTask, type ShellTask } from "../chat/shell-tasks";
import type { ChatState } from "../chat/types";
import { msg, useUiLanguage } from "../locale";
import { OUTCOME_LABELS, StopTaskButton, TaskStatusIcon, taskDuration } from "./BackgroundTasks";
import { IconTerminal } from "./Icons";
import { CopyButton } from "./MessageList";
import { highlightCodeLines } from "./syntax-highlight";
import { useTaskOutput } from "./task-output";
import { useNow } from "./use-now";

/** Enough to read without making the panel slow on chatty logs. */
const MAX_LINES = 3000;

export function BackgroundTasksPane({ tab, taskId, threadId }: { tab: TabState; taskId?: string; threadId?: string }) {
  useUiLanguage();
  const thread = useApp((state) => threadId ? state.sideChats[tab.id]?.threads.find((entry) => entry.id === threadId) : undefined);
  const chat = threadId ? thread?.chat : tab.chat;
  const running = chat?.shellTasks.filter((task) => task.backgrounded) ?? [];
  const finished = [...(chat?.finishedShellTasks ?? [])].reverse();
  const tasks: (ShellTask | FinishedShellTask)[] = [...running, ...finished];
  const selected = tasks.find((task) => task.id === taskId) ?? tasks[0];
  const now = useNow(running.length ? 1000 : null);

  if (!chat || !selected) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2.5 text-muted">
        <IconTerminal size={18} className="text-subtle" />
        <p className="text-ui">{msg("没有后台任务")}</p>
      </div>
    );
  }
  return (
    <div className="@container flex min-h-0 flex-1">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col @2xl:flex-row-reverse">
        {tasks.length > 1 && (
          <nav aria-label={msg("后台任务")} className="max-h-[30%] shrink-0 overflow-y-auto border-b border-line p-1.5 @2xl:max-h-none @2xl:w-56 @2xl:border-b-0 @2xl:border-l">
            {tasks.map((task) => (
              <button key={task.id} type="button" aria-current={task === selected || undefined} title={isExternalTask(task) ? undefined : task.command}
                onClick={() => useApp.getState().openShellTask(tab.id, task.id, threadId)}
                className={`flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-ui-sm transition-colors ${
                  task === selected ? "bg-active text-ink-strong" : "text-muted hover:bg-hover hover:text-ink"}`}>
                <TaskStatusIcon task={task} />
                <span className="min-w-0 flex-1 truncate">{shellTaskName(task)}</span>
                <span className="shrink-0 text-ui-xs tabular-nums text-subtle">
                  {taskDuration(task, now) || ("outcome" in task ? OUTCOME_LABELS[task.outcome] : "")}
                </span>
              </button>
            ))}
          </nav>
        )}
        {isExternalTask(selected) ? (
          <div className="flex items-center gap-2 self-start px-4 py-3 text-ui-sm text-muted">
            <TaskStatusIcon task={selected} />
            Antigravity · {"outcome" in selected ? OUTCOME_LABELS[(selected as FinishedShellTask).outcome] : msg("运行中")}{selected.startedAt ? ` · ${taskDuration(selected, now)}` : ""}
            <StopTaskButton chat={chat} task={selected} tabId={tab.id} threadId={threadId} label />
          </div>
        ) : <TaskDetail key={selected.id} chat={chat} task={selected} tabId={tab.id} threadId={threadId} now={now} />}
      </div>
    </div>
  );
}

function TaskDetail({ chat, task, tabId, threadId, now }: {
  chat: ChatState; task: ShellTask | FinishedShellTask; tabId: string; threadId?: string; now: number;
}) {
  useUiLanguage();
  const running = !("outcome" in task);
  const output = useTaskOutput(threadId ? sideChatProcessId(tabId, threadId) : tabId, chat, task, running);
  const duration = taskDuration(task, now);
  const name = shellTaskName(task);
  const command = task.command?.trim();
  const highlighted = useMemo(() => command ? highlightCodeLines(command.split("\n"), { language: "bash" }) : null, [command]);
  const scroller = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element && following.current) element.scrollTop = element.scrollHeight;
  }, [output.text]);

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex shrink-0 items-center gap-2 px-4 pb-2 pt-3">
        <TaskStatusIcon task={task} />
        <h3 className="min-w-0 flex-1 truncate text-ui font-medium text-ink" title={name}>{name}</h3>
        <span className="shrink-0 text-ui-sm tabular-nums text-muted">
          {"outcome" in task ? OUTCOME_LABELS[task.outcome] : msg("运行中")}{duration && ` · ${duration}`}
        </span>
        <StopTaskButton chat={chat} task={task} tabId={tabId} threadId={threadId} label />
      </header>
      {command && (
        <div className="relative mx-4 mb-3 shrink-0 rounded-[10px] bg-code-block">
          <pre className="hljs max-h-36 select-text overflow-auto whitespace-pre-wrap !bg-transparent py-2.5 pl-3 pr-10 font-mono text-code leading-[1.55] [overflow-wrap:anywhere]">
            {highlighted ? <code dangerouslySetInnerHTML={{ __html: highlighted.join("\n") }} /> : <code>{command}</code>}
          </pre>
          <div className="absolute right-1 top-1"><CopyButton text={command} title={msg("复制命令")} /></div>
        </div>
      )}
      <div className="flex h-8 shrink-0 items-center gap-2 border-t border-line px-4 text-ui-xs text-muted">
        <span className="flex-1">{output.truncated ? msg("输出 · 仅显示末尾部分") : msg("输出")}</span>
        {output.text && <CopyButton text={output.text} title={msg("复制输出")} />}
      </div>
      <div ref={scroller} tabIndex={0} aria-label={msg("任务输出")}
        onScroll={(event) => {
          const element = event.currentTarget;
          following.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
        }}
        className="min-h-0 flex-1 overflow-auto pb-3 outline-none">
        {output.text ? <OutputLines text={output.text} truncated={output.truncated} />
          : <p className="px-4 py-3 text-ui-sm text-subtle">{output.loading ? msg("正在读取…") : running ? msg("还没有输出") : msg("没有可显示的输出")}</p>}
      </div>
    </section>
  );
}

const OutputLines = memo(function OutputLines({ text, truncated }: { text: string; truncated: boolean }) {
  useUiLanguage();
  const all = text.split("\n");
  const first = Math.max(0, all.length - MAX_LINES);
  return (
    <div className="select-text font-mono text-code leading-[1.55] text-ink">
      {first > 0 && <p className="px-4 pb-1 text-ui-xs text-subtle">{msg("已省略前 {count} 行", { count: first })}</p>}
      {all.slice(first).map((line, index) => (
        <div key={first + index} className="flex hover:bg-hover/50">
          {/* The start of a truncated log is unknown, so its line numbers would be wrong. */}
          {!truncated && <span aria-hidden="true" className="w-12 shrink-0 select-none pr-3 text-right tabular-nums text-subtle">{first + index + 1}</span>}
          <span className={`min-w-0 flex-1 whitespace-pre-wrap pr-4 [overflow-wrap:anywhere] ${truncated ? "pl-4" : ""}`}>{line || "\u00a0"}</span>
        </div>
      ))}
    </div>
  );
});
