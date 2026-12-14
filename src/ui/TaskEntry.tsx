import { useApp } from "../app-store";
import { groupOf } from "../tasks";
import { IconList } from "./Icons";

export function TaskEntry({ compact = false }: { compact?: boolean }) {
  const pending = useApp((s) => Object.values(s.tabs).reduce((n, t) => n + t.chat.pending.length, 0));
  const running = useApp((s) => Object.values(s.tabs).filter((t) => groupOf(t) === "running").length);
  const open = useApp((s) => s.tasksOpen);
  const label = `全局任务 · 待处理 ${pending} · 运行中 ${running}`;
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={open}
      onClick={() => useApp.getState().showTasks()}
      className={`flex items-center gap-2.5 sidebar-label rounded-lg hover:bg-hover hover:text-ink ${compact ? "px-1 py-1.5 text-muted" : "h-9 px-2.5 text-ink"} ${open ? "bg-active" : ""}`}
    >
      <IconList size={15} className="text-muted" />
      {!compact && <span className="flex-1 truncate text-left">全局任务</span>}
      {pending > 0 && (
        <span className="rounded-md bg-warn/10 px-1.5 text-[12px] tabular-nums text-warn">{pending}</span>
      )}
      {running > 0 && (
        <span className="rounded-md bg-blue-soft px-1.5 text-[12px] tabular-nums text-blue">{running}</span>
      )}
    </button>
  );
}
