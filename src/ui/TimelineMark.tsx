import { IconAlertTriangle, IconCheck, IconClock, IconMinus } from "./Icons";

export type TimelineMarkState = "completed" | "current" | "pending" | "cancelled" | "waiting" | "failed";

export function TimelineMark({
  state,
  className = "",
}: {
  state: TimelineMarkState;
  className?: string;
}) {
  if (state === "completed") {
    return (
      <span className={`flex h-4 w-4 items-center justify-center rounded-full bg-ok/12 text-ok ${className}`} aria-hidden="true">
        <IconCheck size={11} />
      </span>
    );
  }
  if (state === "current") {
    return (
      <span className={`flex h-4 w-4 items-center justify-center rounded-full bg-blue/10 ring-2 ring-blue/15 ${className}`} aria-hidden="true">
        <span className="h-1.5 w-1.5 rounded-full bg-blue" />
      </span>
    );
  }
  if (state === "cancelled") {
    return (
      <span className={`flex h-4 w-4 items-center justify-center rounded-full bg-surface-3 text-subtle ${className}`} aria-hidden="true">
        <IconMinus size={11} />
      </span>
    );
  }
  if (state === "waiting") {
    return (
      <span className={`flex h-4 w-4 items-center justify-center rounded-full bg-warn/10 text-warn ${className}`} aria-hidden="true">
        <IconClock size={11} />
      </span>
    );
  }
  if (state === "failed") {
    return (
      <span className={`flex h-4 w-4 items-center justify-center rounded-full bg-danger/10 text-danger ${className}`} aria-hidden="true">
        <IconAlertTriangle size={11} />
      </span>
    );
  }
  return (
    <span className={`flex h-4 w-4 items-center justify-center rounded-full ${className}`} aria-hidden="true">
      <span className="h-2.5 w-2.5 rounded-full border border-line-strong bg-surface" />
    </span>
  );
}
