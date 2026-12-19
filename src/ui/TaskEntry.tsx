import { useApp } from "../app-store";
import { groupOf } from "../tasks";
import { msg } from "../locale";
import { IconList, IconBarChart } from "./Icons";

function entryClass(rail: boolean, open: boolean): string {
  if (rail) {
    return `relative flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] transition-colors ${
      open
        ? "bg-surface-2 text-ink-strong shadow-[var(--raised-shadow)]"
        : "text-muted hover:bg-hover hover:text-ink"
    }`;
  }
  return `flex h-9 items-center gap-2.5 sidebar-label rounded-[8px] px-2.5 transition-colors ${
    open
      ? "bg-surface-2 text-ink-strong shadow-[var(--raised-shadow)]"
      : "text-ink hover:bg-hover hover:text-ink-strong"
  }`;
}

function RailBadge({ count, position, tone }: { count: number; position: string; tone: string }) {
  return (
    <span
      aria-hidden="true"
      className={`pointer-events-none absolute -right-1.5 ${position} inline-flex min-h-[15px] min-w-[15px] items-center justify-center rounded-full bg-desk ring-2 ring-desk`}
    >
      <span
        className={`inline-flex min-h-[15px] min-w-[15px] items-center justify-center rounded-full px-1 py-px text-[10px] font-semibold leading-[13px] tabular-nums ${tone}`}
      >
        {count > 99 ? "99+" : count}
      </span>
    </span>
  );
}

export function TaskEntry({ rail = false }: { rail?: boolean }) {
  const pending = useApp((s) => Object.values(s.tabs).reduce((n, t) => n + t.chat.pending.length, 0));
  const running = useApp((s) => Object.values(s.tabs).filter((t) => groupOf(t) === "running").length);
  const open = useApp((s) => s.tasksOpen && s.globalPage === "tasks");
  const label = msg("全局任务 · 待处理 {pending} · 运行中 {running}", { pending, running });
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={open}
      onClick={() => useApp.getState().showTasks()}
      className={entryClass(rail, open)}
    >
      <IconList size={rail ? 18 : 15} className={open ? "text-ink-strong" : rail ? undefined : "text-muted"} />
      {rail ? (
        <>
          {pending > 0 && <RailBadge count={pending} position="-top-0.5" tone="bg-warn-soft text-warn" />}
          {running > 0 && (
            <RailBadge
              count={running}
              position={pending > 0 ? "-bottom-0.5" : "-top-0.5"}
              tone="bg-blue-soft text-blue"
            />
          )}
        </>
      ) : (
        <>
          <span className="flex-1 truncate text-left">{msg("全局任务")}</span>
          {pending > 0 && (
            <span className="rounded-md bg-warn-soft px-1.5 text-ui-xs font-medium tabular-nums text-warn">{pending}</span>
          )}
          {running > 0 && (
            <span className="rounded-md bg-blue-soft px-1.5 text-ui-xs font-medium tabular-nums text-blue">{running}</span>
          )}
        </>
      )}
    </button>
  );
}

export function UsageEntry({ rail = false }: { rail?: boolean }) {
  const open = useApp((s) => s.tasksOpen && s.globalPage === "usage");
  const label = msg("用量");
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={open}
      onClick={() => useApp.getState().showUsage()}
      className={entryClass(rail, open)}
    >
      <IconBarChart size={rail ? 18 : 15} className={open ? "text-ink-strong" : rail ? undefined : "text-muted"} />
      {!rail && <span className="flex-1 truncate text-left">{label}</span>}
    </button>
  );
}
