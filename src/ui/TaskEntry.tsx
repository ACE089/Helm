import { useApp } from "../app-store";
import { groupOf } from "../tasks";
import { IconList, IconBarChart } from "./Icons";

export function TaskEntry({ compact = false }: { compact?: boolean }) {
  const pending = useApp((s) => Object.values(s.tabs).reduce((n, t) => n + t.chat.pending.length, 0));
  const running = useApp((s) => Object.values(s.tabs).filter((t) => groupOf(t) === "running").length);
  const open = useApp((s) => s.tasksOpen && s.globalPage === "tasks");
  const label = `全局任务 · 待处理 ${pending} · 运行中 ${running}`;
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={open}
      onClick={() => useApp.getState().showTasks()}
      className={
        compact
          ? `flex h-7 items-center gap-1.5 rounded-md px-1.5 text-ui-sm transition-colors hover:bg-hover hover:text-ink ${
              open ? "bg-active text-ink-strong" : "text-muted"
            }`
          : `flex h-9 items-center gap-2.5 sidebar-label rounded-[8px] px-2.5 transition-colors ${
              open
                ? "bg-surface-2 text-ink-strong shadow-[var(--raised-shadow)]"
                : "text-ink hover:bg-hover hover:text-ink-strong"
            }`
      }
    >
      <IconList size={15} className={open ? "text-ink-strong" : "text-muted"} />
      {!compact && <span className="flex-1 truncate text-left">全局任务</span>}
      {pending > 0 && (
        <span className="rounded-md bg-warn-soft px-1.5 text-ui-xs font-medium tabular-nums text-warn">{pending}</span>
      )}
      {running > 0 && (
        <span className="rounded-md bg-blue-soft px-1.5 text-ui-xs font-medium tabular-nums text-blue">{running}</span>
      )}
    </button>
  );
}

export function UsageEntry({ compact = false }: { compact?: boolean }) {
  const open = useApp((s) => s.tasksOpen && s.globalPage === "usage");
  return (
    <button
      type="button"
      title="用量"
      aria-label="用量"
      aria-pressed={open}
      onClick={() => useApp.getState().showUsage()}
      className={
        compact
          ? `flex h-7 items-center gap-1.5 rounded-md px-1.5 text-ui-sm transition-colors hover:bg-hover hover:text-ink ${
              open ? "bg-active text-ink-strong" : "text-muted"
            }`
          : `flex h-9 items-center gap-2.5 sidebar-label rounded-[8px] px-2.5 transition-colors ${
              open
                ? "bg-surface-2 text-ink-strong shadow-[var(--raised-shadow)]"
                : "text-ink hover:bg-hover hover:text-ink-strong"
            }`
      }
    >
      <IconBarChart size={15} className={open ? "text-ink-strong" : "text-muted"} />
      {!compact && <span className="flex-1 truncate text-left">用量</span>}
    </button>
  );
}
