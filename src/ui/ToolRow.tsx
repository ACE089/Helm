import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { diffCounts, toolSummary } from "../chat/tool-summary";
import { toolFileEdits, type ExtractedEdit } from "../chat/tool-edits";
import type { Block, SubagentEntry } from "../chat/types";
import { useApp } from "../app-store";
import { useAutomations } from "../automations-store";
import { displayPath } from "../format";
import { msg, useUiLanguage } from "../locale";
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
import { SimpleDiffPre } from "./SimpleDiffPre";
import {
  highlightCodeLines,
  highlightContainerClass,
  highlightSimpleDiffLines,
} from "./syntax-highlight";

type ToolBlock = Extract<Block, { kind: "tool" }>;

const RESULT_PREVIEW_LINES = 40;
const SUBAGENT_TOOLS = new Set(["Task", "Agent"]);
const FILE_TARGET_TOOLS = new Set(["Read", "Edit", "Write", "MultiEdit", "NotebookEdit"]);
const AUTOMATION_WRITE_TOOLS = new Set(["Edit", "Write", "MultiEdit"]);
const NON_SAVE_INSPECT_TOOLS = new Set(["Read", "Grep", "Glob", "NotebookEdit"]);

function isAutomationDefinitionPath(target: string): boolean {
  return (
    /(?:^|[/\\])\.helm[/\\]automations[/\\][a-z0-9][a-z0-9_-]*\.json$/.test(target) ||
    /(?:^|[/\\])automations[/\\](?:global|projects[/\\][0-9a-f]+)[/\\][a-z0-9][a-z0-9_-]*\.json$/.test(target)
  );
}

function extractAutomationNameFromContent(content: unknown, fallbackSlug: string): string {
  if (typeof content === "string") {
    try {
      const parsed = JSON.parse(content) as Record<string, unknown>;
      if (typeof parsed.name === "string" && parsed.name.trim()) {
        return parsed.name.trim();
      }
    } catch {
      // Fallback to slug.
    }
  }
  return fallbackSlug;
}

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

export interface DetectedAutomationChange {
  id?: string;
  name: string;
  action: "created" | "updated";
  file?: string;
}

export function detectAutomationToolChange(tool: ToolBlock): DetectedAutomationChange | null {
  if (tool.status === "running" || tool.status === "streaming" || tool.status === "error" || tool.status === "denied") {
    return null;
  }
  if (tool.result?.isError) return null;

  // 1. Detect structured output from `node helm-automation.mjs save`
  if (!NON_SAVE_INSPECT_TOOLS.has(tool.name)) {
    const out = tool.result?.text ?? "";
    if (out.includes('"helmAutomation":true') || out.includes('"helmAutomation": true')) {
      for (const line of out.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{") || !trimmed.includes("helmAutomation")) continue;
        try {
          const parsed = JSON.parse(trimmed) as Record<string, unknown>;
          if (parsed.helmAutomation === true && typeof parsed.name === "string") {
            return {
              id: typeof parsed.id === "string" ? parsed.id : undefined,
              name: parsed.name,
              action: parsed.action === "updated" ? "updated" : "created",
              file: typeof parsed.file === "string" ? parsed.file : undefined,
            };
          }
        } catch {
          // Ignore non-JSON lines.
        }
      }
    }
  }

  // 2. Detect direct Write/Edit to `.helm/automations/<slug>.json` or `.../automations/(global|projects/...)/<slug>.json`
  if (AUTOMATION_WRITE_TOOLS.has(tool.name)) {
    const target = getToolFileTarget(tool);
    if (target && isAutomationDefinitionPath(target)) {
      const slug = target.split(/[/\\]/).pop()?.replace(/\.json$/, "") ?? "";
      return {
        name: extractAutomationNameFromContent(tool.input.content, slug),
        action: tool.name === "Edit" || tool.name === "MultiEdit" ? "updated" : "created",
        file: target,
      };
    }
  }

  // 3. Detect Codex-style fileChanges writes/edits to automation definition files
  if (Array.isArray(tool.input.fileChanges)) {
    for (const rawChange of tool.input.fileChanges) {
      if (!rawChange || typeof rawChange !== "object") continue;
      const change = rawChange as Record<string, unknown>;
      const kind = change.kind as { type?: string; move_path?: string; movePath?: string } | undefined;
      if (kind?.type === "delete") continue;
      const rawPath =
        (typeof kind?.move_path === "string" && kind.move_path) ||
        (typeof kind?.movePath === "string" && kind.movePath) ||
        (typeof change.path === "string" ? change.path : "");
      const target = rawPath.trim();
      if (!target || !isAutomationDefinitionPath(target)) continue;
      const slug = target.split(/[/\\]/).pop()?.replace(/\.json$/, "") ?? "";
      return {
        name: extractAutomationNameFromContent(change.newText, slug),
        action: kind?.type === "add" ? "created" : "updated",
        file: target,
      };
    }
  }

  return null;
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
      return isRunning ? msg("正在运行") : msg("已运行");
    case "Read":
      return isRunning ? msg("正在读取") : msg("已读取");
    case "Edit":
    case "MultiEdit":
      return isRunning ? msg("正在编辑") : msg("已编辑");
    case "Write":
    case "NotebookEdit":
      return isRunning ? msg("正在写入") : msg("已写入");
    case "Grep":
    case "Glob":
    case "WebSearch":
      return isRunning ? msg("正在搜索") : msg("已搜索");
    case "Task":
    case "Agent":
      return msg("子任务");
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
  useUiLanguage();
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);

  useEffect(() => {
    if (!running || !pinnedRef.current) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [entries, running]);

  return (
    <div className="flex min-w-0 flex-col gap-1.5 border-t border-line/70 pt-2">
      <div className="flex items-center justify-between text-ui-xs font-medium text-muted">
        <span>{msg("子 Agent 实时轨迹")}</span>
        <span className="text-code-sm text-subtle">{msg("{count} 条记录", { count: entries.length })}</span>
      </div>
      <div
        ref={scrollRef}
        onScroll={(event) => {
          const el = event.currentTarget;
          pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
        className="flex max-h-64 flex-col gap-1.5 overflow-y-auto rounded-[8px] border border-line bg-code-block p-2.5 text-ui-sm leading-[1.55] select-text"
      >
        {entries.map((entry, idx) => {
          if (entry.kind === "tool") {
            return (
              <div key={idx} className="flex items-center gap-1.5 text-code-sm">
                <span className="rounded bg-blue-soft px-1.5 py-0.5 font-medium text-blue">
                  {entry.toolName || msg("工具")}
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
                className="select-text whitespace-pre-wrap border-l-2 border-line-strong pl-2 text-ui-xs text-subtle"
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
  useUiLanguage();
  if (status === "streaming" || status === "running") {
    return <span className="spinner" aria-label={msg("运行中")} />;
  }
  if (status === "error") {
    return <IconAlertCircle size={13.5} className="text-danger" />;
  }
  if (status === "interrupted") {
    return (
      <span className="inline-flex items-center gap-1 text-ui-xs text-subtle">
        <IconClock size={11.5} />
        <span>{msg("未完成")}</span>
      </span>
    );
  }
  if (status === "denied") {
    return <span className="text-ui-xs font-medium text-warn">{msg("已拒绝")}</span>;
  }
  return null;
}

function EditDetail({
  edit: { path: filePath, lines },
  cwd,
  tabId,
}: {
  edit: ExtractedEdit;
  cwd: string;
  tabId: string;
}) {
  useUiLanguage();
  const hlClassName = useMemo(() => highlightContainerClass({ filePath }), [filePath]);
  const highlighted = useMemo(
    () => highlightSimpleDiffLines(lines, filePath),
    [lines, filePath],
  );
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {filePath && (
        <button
          type="button"
          onClick={(event) => {
            const isMac = typeof navigator === "undefined" || /Mac|iPhone|iPad/.test(navigator.platform);
            const newTab = isMac ? event.metaKey : event.ctrlKey;
            void useApp.getState().openFileInWorkbench(filePath, { tabId, ...(newTab ? { newTab: true } : {}) });
          }}
          title={msg("在右侧工作台查看文件")}
          className="inline-flex max-w-full self-start items-center gap-1 rounded px-1 py-0.5 font-mono text-code leading-[1.6] text-muted transition-colors hover:bg-hover hover:text-blue"
        >
          <span className="truncate">{displayPath(filePath, cwd)}</span>
          <IconJumpToSource size={11.5} className="shrink-0" />
        </button>
      )}
      {lines.length ? (
        <SimpleDiffPre lines={lines} highlighted={highlighted} className={`${hlClassName} max-h-72`} />
      ) : (
        <span className="text-xs text-muted">{msg("暂无可展示的行级差异")}</span>
      )}
    </div>
  );
}

function WriteDetail({ input }: { input: Record<string, unknown> }) {
  const filePath = String(input.file_path ?? input.path ?? "");
  const content = String(input.content ?? "");
  const lines = useMemo(() => content.split("\n"), [content]);
  const hlClassName = useMemo(() => highlightContainerClass({ filePath }), [filePath]);
  const highlighted = useMemo(
    () => highlightCodeLines(lines, { filePath }),
    [lines, filePath],
  );
  return (
    <pre className={`${hlClassName} max-h-72 min-w-0 overflow-auto font-mono text-code leading-[1.6] text-ink select-text`}>
      {highlighted ? (
        <div className="w-max min-w-full">
          {highlighted.map((html, idx) => (
            <div
              key={idx}
              className="whitespace-pre"
              dangerouslySetInnerHTML={{ __html: html || "\u200B" }}
            />
          ))}
        </div>
      ) : (
        content
      )}
    </pre>
  );
}

function ToolDetail({ tool }: { tool: ToolBlock }) {
  const input = tool.input;
  let body: ReactNode;
  if (tool.name === "Bash") {
    body = (
      <div className="min-w-0 select-text whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-code text-ink">
        $ {String(input.command ?? "")}
      </div>
    );
  } else if (tool.name === "Write") {
    body = <WriteDetail input={input} />;
  } else {
    body = (
      <pre className="max-h-72 min-w-0 overflow-auto font-mono text-code text-muted select-text">
        {JSON.stringify(input, null, 2)}
      </pre>
    );
  }
  return <div className="flex min-w-0 flex-col gap-2">{body}</div>;
}

function ToolResult({ text, isError }: { text: string; isError: boolean }) {
  useUiLanguage();
  const [showAll, setShowAll] = useState(false);
  const lines = useMemo(() => text.split("\n"), [text]);
  const isLong = lines.length > RESULT_PREVIEW_LINES;
  const truncated = !showAll && isLong;
  const shown = truncated ? lines.slice(0, RESULT_PREVIEW_LINES).join("\n") : text;
  return (
    <div className="flex min-w-0 flex-col gap-1 border-t border-line/70 pt-2">
      <pre
        className={`max-h-80 min-w-0 overflow-auto font-mono text-code leading-[1.55] select-text ${
          isError ? "text-danger" : "text-muted"
        }`}
      >
        {shown || msg("(无输出)")}
      </pre>
      {isLong && (
        <button
          type="button"
          onClick={() => setShowAll((prev) => !prev)}
          className="self-start text-code-sm text-muted transition-colors hover:text-ink"
        >
          {showAll ? msg("收起") : msg("显示全部（{count} 行）", { count: lines.length })}
        </button>
      )}
    </div>
  );
}

export const ToolRow = memo(function ToolRow({ tool, tabId }: { tool: ToolBlock; tabId: string }) {
  useUiLanguage();
  const [open, setOpen] = useState(false);
  const cwd = useApp((state) => state.tabs[tabId]?.cwd ?? "");
  const summary = toolSummary(tool, cwd);
  const edits = useMemo(() =>
    tool.name === "Edit" || tool.name === "MultiEdit" || (tool.name === "Write" && Array.isArray(tool.input.fileChanges))
      ? toolFileEdits(tool) : [], [tool]);
  const counts = useMemo(() => edits.length && edits.every(edit => edit.lines.length)
    ? diffCounts(edits.flatMap(edit => edit.lines)) : null, [edits]);
  const changes = tool.input.fileChanges;
  const duplicatePatch = open && counts && Array.isArray(changes) && !tool.result?.isError &&
    changes.every(change => typeof change?.diff === "string") &&
    changes.map(change => change.path + "\n" + change.diff).join("\n").trim() === tool.result?.text.trim();

  const isSubagent = SUBAGENT_TOOLS.has(tool.name);
  const showStepBadge =
    isSubagent && tool.childCount > 0 && !summary.includes(msg("{count} 步", { count: tool.childCount }));
  const subagentLog = tool.subagentLog;
  const isRunning = tool.status === "running" || tool.status === "streaming";
  const actionLabel = toolActionLabel(tool.name, isRunning);
  const fileTarget = edits[0]?.path || getToolFileTarget(tool);
  const liveSnippet = useMemo(
    () => (isRunning && !open && subagentLog?.length ? lastSubagentPreview(subagentLog) : null),
    [isRunning, open, subagentLog],
  );
  const automationChange = useMemo(() => detectAutomationToolChange(tool), [tool]);

  return (
    <div className="min-w-0">
      <div className="group -mx-2 flex w-[calc(100%+16px)] items-center rounded-[8px] transition-colors hover:bg-hover">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1 text-left text-ui-sm"
        >
          {toolCategoryIcon(tool.name)}
          <span
            className={`shrink-0 ${
              isRunning ? "status-shimmer font-medium text-ink" : "text-muted"
            }`}
          >
            {actionLabel}
          </span>
          <span className="min-w-0 flex-1 truncate font-mono text-ui-sm text-muted/90 group-hover:text-ink">
            {summary}
          </span>
          {edits.length > 1 && <span className="shrink-0 text-code-sm text-muted">{msg("{count} 个文件", { count: edits.length })}</span>}
          {showStepBadge && (
            <span className="shrink-0 text-code-sm text-subtle">
              {msg("{count} 步", { count: tool.childCount })}
            </span>
          )}
          {counts && (
            <span className="shrink-0 text-code-sm text-muted">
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
              const isMac = typeof navigator === "undefined" || /Mac|iPhone|iPad/.test(navigator.platform);
              const newTab = isMac ? event.metaKey : event.ctrlKey;
              void useApp.getState().openFileInWorkbench(fileTarget, { tabId, ...(newTab ? { newTab: true } : {}) });
            }}
            title={msg("在右侧打开 {path}", { path: displayPath(fileTarget, cwd) })}
            aria-label={msg("在右侧打开文件")}
            className="mr-1.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted opacity-0 transition-all hover:bg-active hover:text-ink group-hover:opacity-100 focus-visible:opacity-100"
          >
            <IconJumpToSource size={12.5} />
          </button>
        )}
      </div>

      {liveSnippet && (
        <div className="mb-1 ml-5 mt-0.5 truncate border-l-2 border-blue/35 pl-2.5 text-code-sm text-muted">
          {liveSnippet}
        </div>
      )}

      {automationChange && (
        <div className="helm-card my-1.5 ml-4 flex flex-wrap items-center justify-between gap-2.5 px-3 py-2 text-ui-xs">
          <div className="flex min-w-0 items-center gap-2 text-ink">
            <IconTerminal size={13.5} className="shrink-0 text-muted" />
            <span className="truncate font-medium">
              {automationChange.action === "updated"
                ? msg("已更新自动化「{name}」", { name: automationChange.name })
                : msg("已创建自动化「{name}」", { name: automationChange.name })}
            </span>
          </div>
          <button
            type="button"
            onClick={() => {
              const findMatch = (list: ReturnType<typeof useAutomations.getState>["items"]) => {
                if (automationChange.id) {
                  const byId = list.find((a) => a.id === automationChange.id);
                  if (byId) return byId;
                }
                const relFile = automationChange.file?.replace(/^\.\/+/, "");
                return list.find(
                  (a) =>
                    (automationChange.file && a.file === automationChange.file) ||
                    (relFile && a.file.endsWith(`/${relFile}`)) ||
                    a.name === automationChange.name,
                );
              };
              const state = useAutomations.getState();
              const matched = findMatch(state.items);
              if (matched) {
                useApp.getState().showAutomations(matched.id);
                return;
              }
              useApp.getState().showAutomations(automationChange.id);
              void state.refresh({ highlightNew: true }).then((list) => {
                const found = findMatch(list);
                if (found) useAutomations.getState().select(found.id);
              });
            }}
            className="shrink-0 rounded-lg bg-accent px-2.5 py-1 font-medium text-accent-ink transition-opacity hover:opacity-90"
          >
            {msg("审阅并运行")}
          </button>
        </div>
      )}

      {open && (
        <div className="my-1.5 ml-4 flex min-w-0 flex-col gap-2 border-l border-line-default pl-3">
          <div className="helm-card flex min-w-0 flex-col gap-2 bg-code-block p-2.5 select-text">
            {edits.length ? edits.map((edit, index) => (
              <EditDetail key={index} edit={edit} cwd={cwd} tabId={tabId} />
            )) : <ToolDetail tool={tool} />}
            {subagentLog && subagentLog.length > 0 && (
              <SubagentLogView entries={subagentLog} running={isRunning} />
            )}
            {tool.result && (duplicatePatch ? (
              <details className="text-xs text-muted">
                <summary className="cursor-pointer hover:text-ink">{msg("查看原始补丁")}</summary>
                <ToolResult text={tool.result.text} isError={false} />
              </details>
            ) : <ToolResult text={tool.result.text} isError={tool.result.isError} />)}
          </div>
        </div>
      )}
    </div>
  );
});
