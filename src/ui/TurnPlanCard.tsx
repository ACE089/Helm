import { useId, useState, type ReactNode } from "react";
import type { TurnPlan } from "../chat/plan";
import { msg } from "../locale";
import { IconChevronDown, IconChevronRight } from "./Icons";
import { Markdown } from "./Markdown";
import { TimelineMark } from "./TimelineMark";

function planStepStateLabel(state: "pending" | "completed" | "in_progress" | "cancelled" | "unfinished"): string {
  switch (state) {
    case "pending": return msg("待处理");
    case "completed": return msg("已完成");
    case "in_progress": return msg("进行中");
    case "cancelled": return msg("已取消");
    case "unfinished": return msg("未完成");
  }
}

export function TurnPlanCard({ plan, live, children }: {
  plan?: TurnPlan;
  live: boolean;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  const id = useId();
  if (!plan) return children;
  const { steps, description } = plan;
  const done = steps.filter(step => step.status === "completed").length;
  const total = steps.length;
  const label = total ? msg("{done}/{total} 步", { done, total }) : msg("执行计划");
  const Chevron = open ? IconChevronDown : IconChevronRight;
  const progressColor = done === total && total > 0 ? "text-ok" : live ? "text-blue" : "text-muted";
  return (
    <div className="mb-2 min-w-0 rounded-xl border border-line bg-surface-2/40 select-text">
      <div className={`flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-3 ${open ? "pb-1 pt-2.5" : "py-1.5"}`}>
        {children && <div className="min-w-0">{children}</div>}
        <button
          type="button"
          className="inline-flex min-w-0 items-center gap-2 rounded-lg px-1.5 py-1 text-ui font-medium text-ink transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue/40"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen(!open)}
        >
          {total > 0 ? (
            <>
              <span className="text-muted">{msg("执行计划")}</span>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.5" className={progressColor} aria-hidden="true">
                <circle cx="8" cy="8" r="6" className="opacity-20" />
                <circle cx="8" cy="8" r="6" transform="rotate(-90 8 8)" pathLength="1" strokeDasharray={`${done / total} 1`} />
              </svg>
              <span aria-live="polite" className={`tabular-nums ${progressColor}`}>{label}</span>
            </>
          ) : (
            <span aria-live="polite" className={`tabular-nums ${progressColor}`}>{label}</span>
          )}
          <Chevron size={13} className="text-muted" />
        </button>
      </div>
      <div hidden={!open} id={id} className="min-w-0 px-0 pb-2.5 pt-2">
        {total > 0 && (
          <div className="flex gap-1 px-3 pb-2" aria-hidden="true">
            {steps.map((step, index) => (
              <span
                key={`${index}-${step.title}`}
                className={`h-[3px] flex-1 rounded-full ${
                  step.status === "completed"
                    ? "bg-ok/70"
                    : step.status === "in_progress" && live
                      ? "bg-blue/70"
                      : step.status === "cancelled"
                        ? "bg-line-strong/60"
                        : "bg-line"
                }`}
              />
            ))}
          </div>
        )}
        {description && (total > 0 ? (
          <details className="mb-2 px-3 text-ui-sm text-muted">
            <summary className="cursor-pointer">{msg("计划说明")}</summary>
            <div className="mt-1 min-w-0"><Markdown text={description} /></div>
          </details>
        ) : (
          <div className="min-w-0 px-3 text-ui-sm text-muted">
            <Markdown text={description} />
          </div>
        ))}
        {total > 0 && (
          <ol className="flex min-w-0 flex-col text-ui leading-5">
            {steps.map(({ title, status }, index) => {
              const active = status === "in_progress" && live;
              const state = status === "in_progress" && !live ? "unfinished" : status;
              const markState = status === "completed"
                ? "completed"
                : status === "cancelled"
                  ? "cancelled"
                  : active
                    ? "current"
                    : "pending";
              const showState = status === "in_progress" || status === "cancelled";
              return (
                <li
                  key={index}
                  className={`relative grid min-w-0 grid-cols-[16px_minmax(0,1fr)_auto] items-start gap-x-2.5 px-3 py-1.5 ${
                    active ? "bg-blue/5 font-medium text-ink" : "text-muted"
                  }`}
                >
                  {index + 1 < total && (
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute bottom-[-7px] left-[20px] top-[22px] w-px bg-line"
                    />
                  )}
                  <TimelineMark state={markState} className="relative z-[1]" />
                  <span className={`min-w-0 [overflow-wrap:anywhere] ${status === "cancelled" ? "line-through" : ""}`}>
                    {title}
                  </span>
                  <span className={`shrink-0 pl-2 text-ui-xs ${
                    showState
                      ? active ? "text-blue" : "text-subtle"
                      : "sr-only"
                  }`}>
                    {planStepStateLabel(state)}
                  </span>
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </div>
  );
}
