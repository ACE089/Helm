import { useLayoutEffect, useRef, useState } from "react";
import {
  computeSubagentDurationMs, formatSubagentDuration, formatSubagentModelEffort,
  subagentStatusLabel, type SubagentRecord,
} from "../chat/subagents";
import { harnessLabel, type HarnessId } from "../harness";
import { sanitizeTruncatedMarkdown, summaryHeadline } from "../tasks";
import { HarnessIcon, IconAlertCircle, IconCheck, IconChevronDown, IconChevronRight } from "./Icons";
import { Markdown } from "./Markdown";
import { useNow } from "./use-now";

type Step = NonNullable<SubagentRecord["steps"]>[number];

const tools = new Map([
  ["read_file", "读取文件"], ["edit_file", "编辑文件"], ["write_file", "写入文件"],
  ["run_command", "执行命令"], ["list_dir", "浏览目录"], ["grep_search", "搜索内容"],
  ["find_by_name", "查找文件"],
]);

function stepLabel(step: Step) {
  return step.tool ? tools.get(step.tool) ?? step.tool : "工具调用";
}

function Status({ record, duration }: { record: SubagentRecord; duration?: string }) {
  const { status } = record;
  const color = status === "failed" ? "text-danger" : status === "interrupted" ? "text-warn" : "text-muted";
  return (
    <span className={`inline-flex shrink-0 items-center gap-1.5 text-ui-xs ${color}`}>
      {status === "running" ? <span className="pulse-dot bg-blue" /> :
        status === "completed" ? <IconCheck size={13} className="text-ok" /> :
        status === "failed" ? <IconAlertCircle size={13} /> : null}
      {subagentStatusLabel(status)}
      {duration && <span className="tabular-nums text-muted">· {duration}</span>}
    </span>
  );
}

export function ExternalSubagentRow({ record, inspect }: { record: SubagentRecord; inspect: () => void }) {
  const running = record.status === "running";
  const now = useNow(running ? 1000 : null);
  const duration = formatSubagentDuration(computeSubagentDurationMs({ isRunning: running, nowMs: now, record }));
  const model = formatSubagentModelEffort(record.model, record.effort);
  const title = (
    <span className="flex min-w-0 items-center gap-2 text-ui-sm">
      <HarnessIcon id={record.harness ?? "antigravity"} size={17} className="shrink-0" />
      <span className="min-w-0 truncate font-medium text-ink">{record.name}</span>
      {model && <span className="hidden max-w-[35%] truncate text-ui-xs text-muted @[420px]:block">{model}</span>}
      <span className="ml-auto flex"><Status record={record} duration={duration} /></span>
      {record.source === "runner" && <IconChevronRight size={13} className="shrink-0 text-subtle group-hover/external:text-ink" />}
    </span>
  );
  if (record.source === "direct") return <div className="min-w-0 py-1.5">{title}</div>;

  const last = record.steps?.at(-1);
  const preview = summaryHeadline(record.summary || last?.text || "", "") || (last && stepLabel(last));
  return (
    <button type="button" onClick={inspect} aria-label={`查看 ${record.name} 会话`}
      title={[record.name, model].filter(Boolean).join(" · ")}
      className="group/external @container -mx-1.5 min-w-0 rounded-lg px-1.5 py-1.5 text-left transition-colors hover:bg-hover">
      {title}
      {preview && <span className="mt-1 block truncate pl-6 pr-5 text-ui-sm text-muted">{preview}</span>}
    </button>
  );
}

function TaskMessage({ text, parent }: { text: string; parent?: HarnessId }) {
  const body = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  useLayoutEffect(() => {
    const node = body.current;
    if (!node || open) return;
    const observer = new ResizeObserver(() => setLong(node.scrollHeight > node.clientHeight + 1));
    observer.observe(node);
    return () => observer.disconnect();
  }, [open, text]);

  return (
    <div className="mb-5 flex flex-col items-end gap-1.5">
      <div className="flex items-center gap-1.5 text-ui-sm text-muted">
        {parent && <HarnessIcon id={parent} size={14} />}
        {parent ? harnessLabel(parent) : "主智能体"} 委派
      </div>
      <div className="max-w-[92%] rounded-2xl rounded-tr-md bg-user-bubble px-3.5 py-2.5 text-ui text-user-bubble-ink">
        <div ref={body} className={`select-text whitespace-pre-wrap leading-[1.65] [overflow-wrap:anywhere] ${open ? "" : "line-clamp-3"}`}>
          {text}
        </div>
        {long && (
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
            className="mt-1 flex items-center gap-1 rounded text-ui-xs text-muted hover:text-ink">
            {open ? "收起" : "展开全文"}
            <IconChevronDown size={12} className={`transition-transform ${open ? "rotate-180" : ""}`} />
          </button>
        )}
      </div>
    </div>
  );
}

function groupSteps(steps: Step[]) {
  const groups: (Step & { count: number })[] = [];
  for (const step of steps) {
    const prev = groups.at(-1);
    if (step.tool && !step.text && step.status === "completed" &&
        prev?.tool === step.tool && !prev.text && prev.status === "completed") {
      prev.count++;
    } else {
      groups.push({ ...step, count: 1 });
    }
  }
  return groups;
}

function Activity({ record }: { record: SubagentRecord }) {
  const [expanded, setExpanded] = useState<boolean>();
  const steps = (record.steps ?? []).filter(step => !step.text || step.text.trim() !== record.summary?.trim());
  if (!steps.length) return null;
  const failed = steps.filter(step => step.status === "failed").length;
  const running = record.status === "running";
  const groups = groupSteps(steps);
  const open = expanded ?? (!record.summary && (!running || groups.length <= 3));
  const preview = running && expanded === undefined && !open;
  const visible = open ? groups : preview ? groups.slice(-3) : [];
  const counts = new Map<string, number>();
  for (const { tool } of steps) {
    if (tool) counts.set(tool, (counts.get(tool) ?? 0) + 1);
  }
  const totals = [["read_file", "读取"], ["edit_file", "编辑"], ["run_command", "命令"]]
    .filter(([key]) => counts.has(key)).map(([key, name]) => `${name} ${counts.get(key)}`).join(" · ");

  return (
    <div className="mt-2 text-ui-sm text-muted">
      <button type="button" aria-expanded={open} onClick={() => setExpanded(!open)}
        className="-mx-1.5 flex w-[calc(100%+0.75rem)] items-center gap-2 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-hover hover:text-ink">
        <IconChevronRight size={13} className={`shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />
        <span className="shrink-0">{preview ? "最近动态" : "执行过程"} · 共 {steps.length} 步</span>
        {failed > 0 ? <span className="ml-auto truncate text-danger">{failed} 步失败</span> :
          <span className="ml-auto truncate text-ui-xs">{totals}</span>}
      </button>
      {visible.length > 0 && (
        <ol className="ml-1.5 mt-1 space-y-1.5 border-l border-line py-1 pl-3">
          {visible.map((step, i) => (
            <li key={step.index ?? `step-${i}`} className="flex min-w-0 items-start gap-2">
              {step.status === "failed" ? <><span className="sr-only">失败</span><IconAlertCircle size={14} className="mt-0.5 shrink-0 text-danger" /></> :
                step.status === "completed" ? <IconCheck size={14} className="mt-0.5 shrink-0" /> :
                <span className={`mx-1 mt-1.5 size-1.5 shrink-0 rounded-full ${running ? "pulse-dot bg-blue" : "bg-muted"}`} />}
              {step.text ? <Markdown text={sanitizeTruncatedMarkdown(step.text)} hideImages /> :
                <span title={step.tool} className={`select-text [overflow-wrap:anywhere] ${step.status === "failed" ? "text-danger" : ""}`}>
                  {stepLabel(step)}{step.count > 1 && <span className="ml-1.5 tabular-nums text-subtle">×{step.count}</span>}
                </span>}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

export function ExternalSubagentDetail({ record, parent, duration }: {
  record: SubagentRecord; parent?: HarnessId; duration?: string;
}) {
  if (record.source === "direct") return <Status record={record} duration={duration} />;
  const model = formatSubagentModelEffort(record.model, record.effort) || "Antigravity";
  return (
    <div className="min-w-0 [&_.prose-chat]:text-ui [&_.prose-chat]:leading-[1.7] [&_.prose-chat>:first-child]:mt-0">
      {record.prompt && <TaskMessage text={record.prompt} parent={parent} />}
      <div className="flex items-center gap-2">
        <HarnessIcon id={record.harness ?? "antigravity"} size={17} className="shrink-0" />
        <span title={model} className="min-w-0 flex-1 truncate text-ui-sm font-medium text-ink">{model}</span>
        <Status record={record} duration={duration} />
      </div>
      <Activity record={record} />
      {record.summary && (
        <div className="mt-3 border-t border-line pt-3">
          <Markdown text={sanitizeTruncatedMarkdown(record.summary)} hideImages />
        </div>
      )}
    </div>
  );
}
