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
  IconJumpToSource,
  IconLayers,
  IconSearch,
  IconSparkles,
  IconTerminal,
} from "./Icons";
import { highlightCodeLines, highlightSimpleDiffLines } from "./syntax-highlight";

type ToolBlock = Extract<Block, { kind: "tool" }>;

const RESULT_PREVIEW_LINES = 40;
const SUBAGENT_TOOLS = new Set(["Task", "Agent"]);
const FILE_TARGET_TOOLS = new Set(["Read", "Edit", "Write", "MultiEdit", "NotebookEdit"]);

function getToolFileTarget(tool: ToolBlock): string | null {
  if (!FILE_TARGET_TOOLS.has(tool.name)) return null;
  const raw =
    typeof tool.input.file_path === "string"
      ? tool.input.file_path
      : typeof tool.input.path === "string"
        ? tool.input.path
        : typeof tool.input.notebook_path === "string"
          ? tool.input.notebook_path
          : "";
  const trimmed = raw.trim();
  return trimmed || null;
}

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

function EditDetail({
  input,
  cwd,
  tabId,
}: {
  input: Record<string, unknown>;
  cwd: string;
  tabId: string;
}) {
  const filePath = String(input.file_path ?? "");
  const oldText = String(input.old_string ?? "");
  const newText = String(input.new_string ?? "");
  const lines = useMemo(() => lineDiff(oldText, newText), [oldText, newText]);
  const highlighted = useMemo(
    () => highlightSimpleDiffLines(lines, filePath),
    [lines, filePath],
  );
  return (
    <pre className="hljs max-h-72 overflow-auto font-mono text-[12px] leading-[1.6] select-text">
      {filePath && (
        <button
          type="button"
          onClick={() => void useApp.getState().openFileInWorkbench(filePath, { tabId })}
          title="在右侧工作台查看文件"
          className="mb-1 inline-flex items-center gap-1 rounded px-1 py-0.5 text-muted transition-colors hover:bg-hover hover:text-blue"
        >
          <span>{displayPath(filePath, cwd)}</span>
          <IconJumpToSource size={11.5} />
        </button>
      )}
      {lines.map((line, index) => {
        const htmlLine = highlighted?.[index];
        return (
          <div
            key={index}
            className={`px-1 ${
              line.kind === "add" ? "bg-ok/10" : "bg-danger/10"
            }`}
          >
            <span className={`select-none ${line.kind === "add" ? "text-ok" : "text-danger"}`}>
              {line.kind === "add" ? "+ " : "− "}
            </span>
            {htmlLine ? (
              <span className="text-ink" dangerouslySetInnerHTML={{ __html: htmlLine }} />
            ) : (
              <span className="text-ink">{line.text}</span>
            )}
          </div>
        );
      })}
    </pre>
  );
}

function WriteDetail({ input }: { input: Record<string, unknown> }) {
  const filePath = String(input.file_path ?? input.path ?? "");
  const content = String(input.content ?? "");
  const lines = useMemo(() => content.split("\n"), [content]);
  const highlighted = useMemo(
    () => highlightCodeLines(lines, { filePath }),
    [lines, filePath],
  );
  return (
    <pre className="hljs max-h-72 overflow-auto font-mono text-[12px] leading-[1.6] text-ink select-text">
      {highlighted
        ? highlighted.map((html, idx) => (
            <div key={idx} dangerouslySetInnerHTML={{ __html: html || "\u200B" }} />
          ))
        : content}
    </pre>
  );
}

function ToolDetail({ tool, cwd, tabId }: { tool: ToolBlock; cwd: string; tabId: string }) {
  const input = tool.input;
  let body: ReactNode;
  if (tool.name === "Bash") {
    body = (
      <div className="select-text font-mono text-[12.5px] text-ink">
        $ {String(input.command ?? "")}
      </div>
    );
  } else if (tool.name === "Edit") {
    body = <EditDetail input={input} cwd={cwd} tabId={tabId} />;
  } else if (tool.name === "Write") {
    body = <WriteDetail input={input} />;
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
  const fileTarget = getToolFileTarget(tool);
  const liveSnippet = useMemo(
    () => (isRunning && !open && subagentLog?.length ? lastSubagentPreview(subagentLog) : null),
    [isRunning, open, subagentLog],
  );

  return (
    <div>
      <div className="group -mx-2 flex w-[calc(100%+16px)] items-center rounded-[8px] transition-colors hover:bg-hover">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1 text-left text-[12.5px]"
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
        {fileTarget && (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              void useApp.getState().openFileInWorkbench(fileTarget, { tabId });
            }}
            title={`在右侧打开 ${displayPath(fileTarget, cwd)}`}
            aria-label="在右侧打开文件"
            className="mr-1.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted opacity-0 transition-all hover:bg-active hover:text-ink group-hover:opacity-100 focus-visible:opacity-100"
          >
            <IconJumpToSource size={12.5} />
          </button>
        )}
      </div>

      {liveSnippet && (
        <div className="mb-1 ml-5 mt-0.5 truncate border-l-2 border-blue/35 pl-2.5 font-mono text-[11.5px] text-muted">
          {liveSnippet}
        </div>
      )}

      {open && (
        <div className="my-1.5 ml-4 flex flex-col gap-2 border-l border-line/80 pl-3">
          <div className="flex flex-col gap-2 rounded-[8px] bg-surface/65 p-2.5 select-text">
            <ToolDetail tool={tool} cwd={cwd} tabId={tabId} />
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
