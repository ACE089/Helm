import { useId, useState, type ReactNode } from "react";
import type { TurnPlan } from "../chat/plan";
import { t } from "../locale";
import { IconCheckCircle, IconChevronDown, IconChevronRight, IconCircle, IconClock, IconMinus } from "./Icons";
import { Markdown } from "./Markdown";

const statusIcons = {
  completed: IconCheckCircle,
  pending: IconCircle,
  in_progress: IconClock,
  cancelled: IconMinus,
} as const;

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
  const label = total ? t("planSteps", undefined, { done, total }) : t("planTitle");
  const Chevron = open ? IconChevronDown : IconChevronRight;
  return (
    <div className="mb-2 min-w-0">
      <div className="flex flex-wrap items-baseline gap-x-2">
        {children}
        <button
          type="button"
          className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-ui font-medium text-ink hover:bg-hover"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen(!open)}
        >
          {total > 0 && (
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden>
              <circle cx="8" cy="8" r="6" opacity=".2" />
              <circle cx="8" cy="8" r="6" transform="rotate(-90 8 8)" pathLength="1" strokeDasharray={`${done / total} 1`} />
            </svg>
          )}
          <span aria-live="polite" className="tabular-nums">{label}</span>
          <Chevron size={13} className="text-muted" />
        </button>
      </div>
      <div hidden={!open} id={id} className="mt-1.5 rounded-xl border border-line px-3.5 py-2.5 select-text">
        {description && (total ? (
          <details className="mb-2 text-ui text-muted">
            <summary className="cursor-pointer">{t("planTitle")}</summary>
            <Markdown text={description} />
          </details>
        ) : <Markdown text={description} />)}
        {total > 0 && (
          <ol className="flex flex-col gap-2 text-ui leading-5">
            {steps.map(({ title, status }, index) => {
              const Icon = statusIcons[status];
              const active = status === "in_progress" && live;
              const state = status === "in_progress" && !live ? "unfinished" : status;
              return (
                <li key={index} className={`flex items-start gap-2.5 ${active ? "font-medium text-ink" : "text-muted"}`}>
                  <span title={t(state)} className={`mt-0.5 shrink-0 ${active ? "text-blue" : ""}`}>
                    <Icon size={16} />
                    <span className="sr-only">{t(state)}</span>
                  </span>
                  <span className={`min-w-0 [overflow-wrap:anywhere] ${status === "cancelled" ? "line-through" : ""}`}>{title}</span>
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </div>
  );
}
