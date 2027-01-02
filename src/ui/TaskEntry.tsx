import { useApp } from "../app-store";
import { useAutomations } from "../automations-store";
import { countActiveCloudRuns, countPendingCloudApprovals, useCloudStore } from "../cloud/store";
import { groupOf } from "../tasks";
import { msg } from "../locale";
import { IconAutomation, IconClock, IconCloud, IconTasks, IconUsage } from "./Icons";
import { RailTooltip } from "./RailTooltip";

export type RailVariant = boolean | "compact";

function entryClass(rail: RailVariant): string {
  if (rail === "compact") {
    return "nav-row relative flex size-9 shrink-0 items-center justify-center";
  }
  return rail
    ? "nav-row relative flex size-10 shrink-0 items-center justify-center"
    : "nav-row sidebar-label flex min-h-[34px] min-w-0 items-center gap-2.5 px-2";
}

function RailBadge({
  count,
  position,
  tone,
  compact = false,
}: {
  count: number;
  position: string;
  tone: string;
  compact?: boolean;
}) {
  return (
    <span
      aria-hidden="true"
      className={`pointer-events-none absolute ${compact ? "-right-1" : "-right-1.5"} ${position} inline-flex min-h-[15px] min-w-[15px] items-center justify-center rounded-full bg-desk ring-2 ring-desk`}
    >
      <span
        className={`inline-flex min-h-[15px] min-w-[15px] items-center justify-center rounded-full px-1 py-px text-[10px] font-semibold leading-[13px] tabular-nums ${tone}`}
      >
        {count > 99 ? "99+" : count}
      </span>
    </span>
  );
}

export function TaskEntry({ rail = false }: { rail?: RailVariant }) {
  const pending = useApp((s) => Object.values(s.tabs).reduce((n, t) => n + t.chat.pending.length, 0));
  const running = useApp((s) => Object.values(s.tabs).filter((t) => groupOf(t) === "running").length);
  const open = useApp((s) => s.tasksOpen && s.globalPage === "tasks");
  const isRail = Boolean(rail);
  const compact = rail === "compact";
  const ariaLabel = msg("全局任务 · 待处理 {pending} · 运行中 {running}", { pending, running });
  const detailParts: string[] = [];
  if (pending > 0) detailParts.push(`${msg("待处理")} ${pending}`);
  if (running > 0) detailParts.push(`${msg("运行中")} ${running}`);
  const detail = detailParts.length > 0 ? detailParts.join(" · ") : undefined;
  const button = (
    <button
      type="button"
      title={isRail ? undefined : ariaLabel}
      aria-label={ariaLabel}
      aria-pressed={open}
      onClick={() => useApp.getState().showTasks()}
      className={entryClass(rail)}
    >
      <IconTasks size={isRail ? 16 : 15} />
      {isRail ? (
        <>
          {pending > 0 && <RailBadge count={pending} position="-top-0.5" tone="bg-warn-soft text-warn" compact={compact} />}
          {running > 0 && (
            <RailBadge
              count={running}
              position={pending > 0 ? "-bottom-0.5" : "-top-0.5"}
              tone="bg-blue-soft text-blue"
              compact={compact}
            />
          )}
        </>
      ) : (
        <>
          <span className="flex-1 truncate text-left">{msg("全局任务")}</span>
          {pending > 0 && (
            <span className="rounded-md bg-warn-soft px-1.5 text-ui-xs font-medium tabular-nums text-warn">{pending > 99 ? "99+" : pending}</span>
          )}
          {running > 0 && (
            <span className="rounded-md bg-blue-soft px-1.5 text-ui-xs font-medium tabular-nums text-blue">{running > 99 ? "99+" : running}</span>
          )}
        </>
      )}
    </button>
  );
  return isRail ? <RailTooltip label={msg("全局任务")} detail={detail}>{button}</RailTooltip> : button;
}

export function ScheduleEntry({ rail = false }: { rail?: RailVariant }) {
  const open = useApp(s => s.tasksOpen && s.globalPage === "schedules");
  const isRail = Boolean(rail);
  const label = msg("定时消息");
  const button = (
    <button type="button" title={isRail ? undefined : label} aria-label={label} aria-pressed={open}
      onClick={() => useApp.getState().showSchedules()} className={entryClass(rail)}>
      <IconClock size={isRail ? 16 : 15} />
      {!isRail && <span className="flex-1 truncate text-left">{label}</span>}
    </button>
  );
  return isRail ? <RailTooltip label={label}>{button}</RailTooltip> : button;
}

export function UsageEntry({ rail = false }: { rail?: RailVariant }) {
  const open = useApp((s) => s.tasksOpen && s.globalPage === "usage");
  const isRail = Boolean(rail);
  const label = msg("用量");
  const button = (
    <button
      type="button"
      title={isRail ? undefined : label}
      aria-label={label}
      aria-pressed={open}
      onClick={() => useApp.getState().showUsage()}
      className={entryClass(rail)}
    >
      <IconUsage size={isRail ? 16 : 15} />
      {!isRail && <span className="flex-1 truncate text-left">{label}</span>}
    </button>
  );
  return isRail ? <RailTooltip label={label}>{button}</RailTooltip> : button;
}

export function AutomationEntry({ rail = false }: { rail?: RailVariant }) {
  const running = useAutomations((s) => Object.keys(s.liveRuns).length);
  const open = useApp((s) => s.tasksOpen && s.globalPage === "automations");
  const isRail = Boolean(rail);
  const compact = rail === "compact";
  const title = running > 0 ? msg("自动化 · 运行中 {running}", { running }) : msg("自动化");
  const button = (
    <button
      type="button"
      title={isRail ? undefined : title}
      aria-label={title}
      aria-pressed={open}
      onClick={() => useApp.getState().showAutomations()}
      className={entryClass(rail)}
    >
      <IconAutomation size={isRail ? 16 : 15} />
      {isRail ? (
        running > 0 && <RailBadge count={running} position="-top-0.5" tone="bg-blue-soft text-blue" compact={compact} />
      ) : (
        <>
          <span className="flex-1 truncate text-left">{msg("自动化")}</span>
          {running > 0 && (
            <span className="rounded-md bg-blue-soft px-1.5 text-ui-xs font-medium tabular-nums text-blue">
              {running > 99 ? "99+" : running}
            </span>
          )}
        </>
      )}
    </button>
  );
  return isRail ? (
    <RailTooltip label={msg("自动化")} detail={running > 0 ? `${msg("运行中")} ${running}` : undefined}>
      {button}
    </RailTooltip>
  ) : button;
}

export function CloudEntry({ rail = false }: { rail?: RailVariant }) {
  const pending = useCloudStore((s) => countPendingCloudApprovals(s.approvals));
  const running = useCloudStore((s) => countActiveCloudRuns(s.runs));
  const open = useApp((s) => s.tasksOpen && s.globalPage === "cloud");
  const isRail = Boolean(rail);
  const compact = rail === "compact";
  const label = msg("云端");
  const ariaLabel =
    pending > 0
      ? msg("云端 · 待审批 {pending}", { pending })
      : running > 0
        ? msg("云端 · 运行中 {running}", { running })
        : label;
  const detailParts: string[] = [];
  if (pending > 0) detailParts.push(`${msg("待审批")} ${pending}`);
  if (running > 0) detailParts.push(`${msg("运行中")} ${running}`);
  const detail = detailParts.length > 0 ? detailParts.join(" · ") : undefined;
  const button = (
    <button
      type="button"
      title={isRail ? undefined : ariaLabel}
      aria-label={ariaLabel}
      aria-pressed={open}
      onClick={() => useApp.getState().showCloud()}
      className={entryClass(rail)}
    >
      <IconCloud size={isRail ? 16 : 15} />
      {isRail ? (
        <>
          {pending > 0 && <RailBadge count={pending} position="-top-0.5" tone="bg-warn-soft text-warn" compact={compact} />}
          {running > 0 && (
            <RailBadge
              count={running}
              position={pending > 0 ? "-bottom-0.5" : "-top-0.5"}
              tone="bg-blue-soft text-blue"
              compact={compact}
            />
          )}
        </>
      ) : (
        <>
          <span className="flex-1 truncate text-left">{label}</span>
          {pending > 0 && (
            <span className="rounded-md bg-warn-soft px-1.5 text-ui-xs font-medium tabular-nums text-warn">
              {pending > 99 ? "99+" : pending}
            </span>
          )}
          {running > 0 && (
            <span className="rounded-md bg-blue-soft px-1.5 text-ui-xs font-medium tabular-nums text-blue">
              {running > 99 ? "99+" : running}
            </span>
          )}
        </>
      )}
    </button>
  );
  return isRail ? <RailTooltip label={label} detail={detail}>{button}</RailTooltip> : button;
}
