import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { diffCounts, lineDiff, toolSummary } from "../chat/tool-summary";
import type { Block, SubagentEntry } from "../chat/types";
import { useApp } from "../app-store";
import { displayPath } from "../format";
import {
  IconAlertCircle,
  IconChevronDown,
  IconChevronRight,
  IconClock,
  IconFile,
  IconFileDiff,
  IconLayers,
  IconSearch,
  IconSparkles,
  IconTerminal,
} from "./Icons";

type ToolBlock = Extract<Block, { kind: "tool" }>;

const RESULT_PREVIEW_LINES = 40;
const SUBAGENT_TOOLS = new Set(["Task", "Agent"]);

function toolCategoryIcon(name: string) {
  const props = { size: 13.5, className: "shrink-0 text-muted/85" };
  switch (name) {
    case "Bash":
      return <IconTerminal {...props} />;
    case "Grep":
    case "Glob":
    case "WebSearch":
      return <IconSearch {...props} />;
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit":
      return <IconFileDiff {...props} />;
    case "Read":
      return <IconFile {...props} />;
    case "Task":
    case "Agent":
      return <IconSparkles {...props} />;
    default:
      return <IconLayers {...props} />;
  }
}

function toolActionLabel(name: string, isRunning: boolean): string {
  switch (name) {
    case "Bash":
      return isRunning ? "正在运行" : "已运行";
    case "Read":
      return isRunning ? "正在读取" : "已读取";
    case "Edit":
    case "MultiEdit":
      return isRunning ? "正在编辑" : "已编辑";
    case "Write":
    case "NotebookEdit":
      return isRunning ? "正在写入" : "已写入";
    case "Grep":
    case "Glob":
    case "WebSearch":
      return isRunning ? "正在搜索" : "已搜索";
    case "Task":
    case "Agent":
      return "子任务";
    default:
      return name;
  }
}

function lastSubagentPreview(entries: SubagentEntry[]): string | null {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry.kind === "tool") {
      const label = entry.toolName || entry.text.trim();
      if (label) return `↳ ${label}`;
    } else if (entry.kind === "text") {
      const line = entry.text
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean)
        .pop();
      if (line) return line;
    }
  }
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const line = entries[i].text
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean)
      .pop();
    if (line) return line;
  }
  return null;
}

function SubagentLogView({ entries, running }: { entries: SubagentEntry[]; running: boolean }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);

  useEffect(() => {
    if (!running || !pinnedRef.current) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [entries, running]);

  return (
    <div className="flex flex-col gap-1.5 border-t border-line/70 pt-2">
      <div className="flex items-center justify-between text-[11px] font-medium text-muted">
        <span>子 Agent 实时轨迹</span>
        <span className="font-mono text-subtle">{entries.length} 条记录</span>
      </div>
      <div
        ref={scrollRef}
        onScroll={(event) => {
          const el = event.currentTarget;
          pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
        className="flex max-h-64 flex-col gap-1.5 overflow-y-auto rounded-[8px] border border-line/70 bg-canvas p-2.5 text-[12px] leading-[1.55] select-text"
      >
        {entries.map((entry, idx) => {
          if (entry.kind === "tool") {
            return (
              <div key={idx} className="flex items-center gap-1.5 font-mono text-[11.5px]">
                <span className="rounded bg-blue-soft px-1.5 py-0.5 font-medium text-blue">
                  {entry.toolName || "Tool"}
                </span>
                {entry.text && entry.text !== entry.toolName && (
                  <span className="min-w-0 flex-1 truncate text-muted">{entry.text}</span>
                )}
              </div>
            );
          }
          if (entry.kind === "thinking") {
            return (
              <div
                key={idx}
                className="select-text whitespace-pre-wrap border-l-2 border-line-strong pl-2 text-[11.5px] text-subtle"
              >
                {entry.text}
              </div>
            );
          }
          return (
            <div key={idx} className="select-text whitespace-pre-wrap text-ink/90">
              {entry.text}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function StatusMark({ status }: { status: ToolBlock["status"] }) {
  if (status === "streaming" || status === "running") {
    return <span className="spinner" aria-label="运行中" />;
  }
  if (status === "error") {
    return <IconAlertCircle size={13.5} className="text-danger" />;
  }
  if (status === "interrupted") {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] text-subtle">
        <IconClock size={11.5} />
        <span>未完成</span>
      </span>
    );
  }
  if (status === "denied") {
    return <span className="text-[11px] font-medium text-warn">已拒绝</span>;
  }
  return null;
}

function EditDetail({ input, cwd }: { input: Record<string, unknown>; cwd: string }) {
  const oldText = String(input.old_string ?? "");
  const newText = String(input.new_string ?? "");
  const lines = useMemo(() => lineDiff(oldText, newText), [oldText, newText]);
  return (
    <pre className="max-h-72 overflow-auto font-mono text-[12px] leading-[1.6] select-text">
      <div className="mb-1 text-muted">{displayPath(String(input.file_path ?? ""), cwd)}</div>
      {lines.map((line, index) => (
        <div key={index} className={line.kind === "add" ? "text-ok" : "text-danger"}>
          {line.kind === "add" ? "+ " : "− "}
          {line.text}
        </div>
      ))}
    </pre>
  );
}

function ToolDetail({ tool, cwd }: { tool: ToolBlock; cwd: string }) {
  const input = tool.input;
  let body: ReactNode;
  if (tool.name === "Bash") {
    body = (
      <div className="select-text font-mono text-[12.5px] text-ink">
        $ {String(input.command ?? "")}
      </div>
    );
  } else if (tool.name === "Edit") {
    body = <EditDetail input={input} cwd={cwd} />;
  } else if (tool.name === "Write") {
    body = (
      <pre className="max-h-72 overflow-auto font-mono text-[12px] text-ink select-text">
        {String(input.content ?? "")}
      </pre>
    );
  } else {
    body = (
      <pre className="max-h-72 overflow-auto font-mono text-[12px] text-muted select-text">
        {JSON.stringify(input, null, 2)}
      </pre>
    );
  }
  return <div className="flex flex-col gap-2">{body}</div>;
}

function ToolResult({ text, isError }: { text: string; isError: boolean }) {
  const [showAll, setShowAll] = useState(false);
  const lines = text.split("\n");
  const truncated = !showAll && lines.length > RESULT_PREVIEW_LINES;
  const shown = truncated ? lines.slice(0, RESULT_PREVIEW_LINES).join("\n") : text;
  return (
    <div className="flex flex-col gap-1 border-t border-line/70 pt-2">
      <pre
        className={`max-h-80 overflow-auto font-mono text-[12px] leading-[1.55] select-text ${
          isError ? "text-danger" : "text-muted"
        }`}
      >
        {shown || "(无输出)"}
      </pre>
      {truncated && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="self-start font-mono text-[11px] text-muted transition-colors hover:text-ink"
        >
          显示全部（{lines.length} 行）
        </button>
      )}
    </div>
  );
}

export const ToolRow = memo(function ToolRow({ tool, tabId }: { tool: ToolBlock; tabId: string }) {
  const [open, setOpen] = useState(false);
  const cwd = useApp((state) => state.tabs[tabId]?.cwd ?? "");
  const summary = toolSummary(tool, cwd);
  const counts =
    tool.name === "Edit"
      ? diffCounts(lineDiff(String(tool.input.old_string ?? ""), String(tool.input.new_string ?? "")))
      : null;

  const isSubagent = SUBAGENT_TOOLS.has(tool.name);
  const showStepBadge =
    isSubagent && tool.childCount > 0 && !summary.includes(`${tool.childCount} 步`);
  const subagentLog = tool.subagentLog;
  const isRunning = tool.status === "running" || tool.status === "streaming";
  const actionLabel = toolActionLabel(tool.name, isRunning);
  const liveSnippet = useMemo(
    () => (isRunning && !open && subagentLog?.length ? lastSubagentPreview(subagentLog) : null),
    [isRunning, open, subagentLog],
  );

  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="group -mx-2 flex w-[calc(100%+16px)] items-center gap-2 rounded-[8px] px-2 py-1 text-left text-[12.5px] transition-colors hover:bg-hover"
      >
        {toolCategoryIcon(tool.name)}
        <span
          className={`shrink-0 ${
            isRunning ? "status-shimmer font-medium text-ink" : "text-muted"
          }`}
        >
          {actionLabel}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-muted/90 group-hover:text-ink">
          {summary}
        </span>
        {showStepBadge && (
          <span className="shrink-0 font-mono text-[11px] text-subtle">
            {tool.childCount} 步
          </span>
        )}
        {counts && (
          <span className="shrink-0 font-mono text-[11.5px] text-muted">
            <span className="text-ok">+{counts.added}</span>{" "}
            <span className="text-danger">−{counts.removed}</span>
          </span>
        )}
        <StatusMark status={tool.status} />
        <span className="shrink-0 text-subtle/75 transition-colors group-hover:text-ink">
          {open ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
        </span>
      </button>

      {liveSnippet && (
        <div className="mb-1 ml-5 mt-0.5 truncate border-l-2 border-blue/35 pl-2.5 font-mono text-[11.5px] text-muted">
          {liveSnippet}
        </div>
      )}

      {open && (
        <div className="my-1.5 ml-4 flex flex-col gap-2 border-l border-line/80 pl-3">
          <div className="flex flex-col gap-2 rounded-[8px] bg-surface/65 p-2.5 select-text">
            <ToolDetail tool={tool} cwd={cwd} />
            {subagentLog && subagentLog.length > 0 && (
              <SubagentLogView entries={subagentLog} running={isRunning} />
            )}
            {tool.result && <ToolResult text={tool.result.text} isError={tool.result.isError} />}
          </div>
        </div>
      )}
    </div>
  );
});
