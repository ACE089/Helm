import { useEffect, useState } from "react";
import { findShellCommand } from "../chat/shell-tasks";
import type { ChatState } from "../chat/types";
import { IconChevronRight, IconTerminal } from "./Icons";

export function BackgroundTasks({ chat }: { chat: ChatState }) {
  const tasks = chat.shellTasks.filter((task) => task.backgrounded);
  if (!tasks.length) return null;
  return <TaskDetails tasks={tasks} items={chat.items} />;
}

function TaskDetails({
  tasks,
  items,
}: {
  tasks: ChatState["shellTasks"];
  items: ChatState["items"];
}) {
  const [expanded, setExpanded] = useState(false);
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    if (!expanded) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [expanded]);

  return (
    <details
      className="group mb-2 min-w-0"
      onToggle={(event) => {
        const open = event.currentTarget.open;
        if (open) setNow(Date.now());
        setExpanded(open);
      }}
    >
      <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-md px-2 py-1.5 text-[12px] text-muted transition-colors hover:bg-hover hover:text-ink [&::-webkit-details-marker]:hidden">
        <IconChevronRight size={12} className="shrink-0 transition-transform group-open:rotate-90" />
        <IconTerminal size={13} className="shrink-0" />
        <span>正在运行 {tasks.length} 个后台任务</span>
      </summary>
      {expanded && (
        <ul className="mt-1 max-h-40 divide-y divide-line overflow-y-auto rounded-lg border border-line bg-surface">
          {tasks.map((task) => {
            const command = findShellCommand(items, task.toolUseId) ?? task.command;
            const elapsed = Math.max(0, Math.floor((now - task.startedAt) / 1000));
            const minutes = Math.floor(elapsed / 60);
            const duration = minutes ? `${minutes} 分 ${elapsed % 60} 秒` : `${elapsed} 秒`;
            return (
              <li key={task.id} className="flex min-w-0 items-start gap-3 px-2.5 py-2">
                {command ? (
                  <code className="min-w-0 flex-1 select-text whitespace-pre-wrap [overflow-wrap:anywhere] text-[12px] leading-relaxed text-ink">{command}</code>
                ) : (
                  <span className="min-w-0 flex-1 select-text break-words text-[12px] text-ink">{task.description || task.id}</span>
                )}
                <span className="shrink-0 text-[11px] tabular-nums text-muted" aria-label={`已运行 ${duration}`}>{duration}</span>
              </li>
            );
          })}
        </ul>
      )}
    </details>
  );
}
