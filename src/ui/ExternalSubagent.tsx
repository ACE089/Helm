import type { ReactNode } from "react";
import {
  computeSubagentDurationMs, formatSubagentDuration, formatSubagentModelEffort,
  subagentStatusLabel, type SubagentRecord,
} from "../chat/subagents";
import { HarnessIcon, IconArrowRight, IconCheck, IconAlertCircle } from "./Icons";
import { useNow } from "./use-now";

function StatusLine({ record, children }: { record: SubagentRecord; children?: ReactNode }) {
  const running = record.status === "running";
  const now = useNow(running ? 1000 : null);
  const duration = formatSubagentDuration(computeSubagentDurationMs({ isRunning: running, nowMs: now, record }));
  return <>
    <HarnessIcon id={record.harness ?? "antigravity"} size={17} className="shrink-0" />
    <span className="min-w-0 truncate font-medium text-ink">{record.name}</span>
    <span className={`shrink-0 ${running ? "status-shimmer text-muted" : record.status === "failed" ? "text-danger" : "text-muted"}`}>
      {subagentStatusLabel(record.status)}
    </span>
    {duration && <span className="shrink-0 text-ui-xs tabular-nums text-subtle">{duration}</span>}
    {children}
  </>;
}

export function ExternalSubagentRow({ record, inspect }: { record: SubagentRecord; inspect: () => void }) {
  const style = "flex min-w-0 items-center gap-2 rounded-lg py-1.5 text-left text-ui-sm";
  if (record.source === "direct") {
    return <div className={style}><StatusLine record={record} /></div>;
  }
  const last = record.steps?.at(-1);
  const preview = record.summary || last?.text || last?.tool;
  const model = formatSubagentModelEffort(record.model, record.effort);
  return <button type="button" onClick={inspect} aria-label={`查看 ${record.name} 会话`}
    className="group/external -mx-1.5 flex min-w-0 flex-col rounded-lg px-1.5 text-left hover:bg-hover">
    <span className={style + " w-full"}>
      <StatusLine record={record}>
        <IconArrowRight size={13} className="shrink-0 text-muted opacity-0 group-hover/external:opacity-100 group-focus-visible/external:opacity-100" />
      </StatusLine>
    </span>
    {(model || preview) && <span className="flex w-full gap-2 pb-1 pl-6 text-ui-xs text-muted">
      {model && <span className="max-w-[60%] shrink-0 truncate">{model}</span>}
      {preview && <span className="truncate">{preview}</span>}
    </span>}
  </button>;
}

export function ExternalSubagentDetail({ record }: { record: SubagentRecord }) {
  if (record.source === "direct") return <StatusLine record={record} />;
  return <div className="space-y-4 text-ui-sm">
    <div className="flex items-center gap-2 text-muted">Antigravity · {subagentStatusLabel(record.status)}</div>
    <ol className="space-y-2">
      {record.steps?.map((step, i) => {
        if (step.text && step.text === record.summary) return null;
        return <li key={step.index ?? `step-${i}`} className="flex items-start gap-2">
          {step.status === "failed" ? <IconAlertCircle size={14} className="mt-0.5 shrink-0 text-danger" /> :
            step.status === "completed" ? <IconCheck size={14} className="mt-0.5 shrink-0 text-muted" /> :
            <span className={`mx-1 mt-1.5 size-1.5 shrink-0 rounded-full ${record.status === "running" ? "pulse-dot bg-blue" : "bg-muted"}`} />}
          <span className="min-w-0 select-text whitespace-pre-wrap break-words text-ink">{step.text || step.tool || "工具调用"}</span>
        </li>;
      })}
    </ol>
    {record.summary && <div className="select-text whitespace-pre-wrap break-words border-t border-line pt-3 leading-relaxed text-ink">{record.summary}</div>}
  </div>;
}
