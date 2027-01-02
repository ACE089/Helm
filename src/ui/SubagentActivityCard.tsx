import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ExternalSubagentRow } from "./ExternalSubagent";
import { useApp } from "../app-store";
import {
  computeSubagentDurationMs,
  formatSubagentDuration,
  formatSubagentModelEffort,
  normalizeSubagentStatus,
  subagentStatusLabel,
  type SubagentLifecycleKind,
  type SubagentRecord,
  type SubagentStatus,
  type SubagentTimelineEvent,
} from "../chat/subagents";
import type { ProcessPart, ProcessStep } from "../chat/turn-groups";
import type { Block, Item, SubagentEntry } from "../chat/types";
import { msg, useUiLanguage } from "../locale";
import {
  IconAlertCircle,
  IconArrowRight,
  IconChevronDown,
  IconChevronRight,
  IconFile,
  IconSideChat,
  SubagentAvatar,
  subagentAccentColor,
} from "./Icons";
import { useNow } from "./use-now";

type ToolBlock = Extract<Block, { kind: "tool" }>;

type ToolCategory = "read" | "edit" | "write" | "search" | "run" | "other";

interface SubagentToolChip {
  key: string;
  toolName: string;
  category: ToolCategory;
  target: string;
  rawFilePath?: string;
  line?: number;
  endLine?: number;
}

type HeadlinePart =
  | { kind: "tool"; verb: string; chip: SubagentToolChip }
  | { kind: "text"; text: string };

export function isInternalSubagentId(
  subagentId: string,
  subagents?: Record<string, SubagentRecord>,
): boolean {
  if (subagentId.startsWith("external:") || subagentId.startsWith("direct:")) {
    return false;
  }
  return !subagents?.[subagentId]?.source;
}

export type TimelineRenderPart =
  | Exclude<ProcessPart, { kind: "subagent_group" }>
  | { kind: "external_subagent"; subagentId: string; start: number; steps: ProcessStep[] }
  | {
      kind: "internal_subagent_cluster";
      start: number;
      items: { subagentId: string; steps: ProcessStep[] }[];
    };

/**
 * Coalesces consecutive internal `subagent_group` parts by `subagentId` into a
 * single parallel cluster while leaving external subagents (`ExternalSubagentRow`),
 * visible main-turn text, and main-turn `details` untouched.
 */
export function coalesceTimelineParts(
  parts: readonly ProcessPart[],
  subagents?: Record<string, SubagentRecord>,
): TimelineRenderPart[] {
  const out: TimelineRenderPart[] = [];
  let activeCluster: Extract<TimelineRenderPart, { kind: "internal_subagent_cluster" }> | null = null;

  for (const part of parts) {
    if (part.kind !== "subagent_group") {
      activeCluster = null;
      out.push(part);
      continue;
    }
    if (!isInternalSubagentId(part.subagentId, subagents)) {
      activeCluster = null;
      out.push({
        kind: "external_subagent",
        subagentId: part.subagentId,
        start: part.start,
        steps: part.steps,
      });
      continue;
    }
    if (!activeCluster) {
      activeCluster = {
        kind: "internal_subagent_cluster",
        start: part.start,
        items: [],
      };
      out.push(activeCluster);
    }
    const existing = activeCluster.items.find((item) => item.subagentId === part.subagentId);
    if (existing) {
      existing.steps.push(...part.steps);
    } else {
      activeCluster.items.push({
        subagentId: part.subagentId,
        steps: [...part.steps],
      });
    }
  }
  return out;
}

export type CollapsedSubagentFooterPart =
  | { kind: "external"; subagentId: string }
  | { kind: "internal_cluster"; subagentIds: string[] };

export function groupCollapsedSubagentIds(
  subagentIds: readonly string[],
  subagents?: Record<string, SubagentRecord>,
): CollapsedSubagentFooterPart[] {
  const out: CollapsedSubagentFooterPart[] = [];
  let activeInternal: Extract<CollapsedSubagentFooterPart, { kind: "internal_cluster" }> | null = null;
  for (const id of subagentIds) {
    if (!isInternalSubagentId(id, subagents)) {
      activeInternal = null;
      out.push({ kind: "external", subagentId: id });
      continue;
    }
    if (!activeInternal) {
      activeInternal = { kind: "internal_cluster", subagentIds: [] };
      out.push(activeInternal);
    }
    if (!activeInternal.subagentIds.includes(id)) {
      activeInternal.subagentIds.push(id);
    }
  }
  return out;
}

function strVal(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function statusFromTool(status: ToolBlock["status"]): Exclude<SubagentStatus, "waiting"> {
  if (status === "done") return "completed";
  if (status === "error" || status === "denied") return "failed";
  if (status === "interrupted") return "interrupted";
  return "running";
}

function firstLine(text: string | undefined, maxLen = 96): string | undefined {
  if (!text) return undefined;
  const line = text
    .split("\n")
    .map((s) => s.trim())
    .find(Boolean);
  if (!line) return undefined;
  return line.length > maxLen ? `${line.slice(0, maxLen - 1)}…` : line;
}

function isLaunchReceiptOrJson(raw: string | undefined): boolean {
  if (!raw) return true;
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (/^Created the following subagent\b/i.test(trimmed)) return true;
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    return true;
  }
  return false;
}

function cleanSummarySnippet(raw: string | undefined, maxLen = 220): string | undefined {
  if (!raw || isLaunchReceiptOrJson(raw)) return undefined;
  const lines = raw
    .split("\n")
    .map((line) => line.trim().replace(/^#{1,6}\s+/, ""))
    .filter((line) => Boolean(line) && !line.startsWith("```"));
  if (lines.length === 0) return undefined;
  const joined = lines.slice(0, 3).join(" ");
  return joined.length > maxLen ? `${joined.slice(0, maxLen - 1)}…` : joined;
}

function classifyToolCategory(toolName: string): ToolCategory {
  const lower = toolName.trim().toLowerCase();
  if (lower === "read" || lower === "read_file" || lower === "view" || lower === "view_file" || lower === "notebookread") {
    return "read";
  }
  if (lower === "edit" || lower === "edit_file" || lower === "multiedit" || lower === "notebookedit") {
    return "edit";
  }
  if (lower === "write" || lower === "write_file") {
    return "write";
  }
  if (
    lower === "grep" ||
    lower === "grep_search" ||
    lower === "glob" ||
    lower === "find_by_name" ||
    lower === "list_dir" ||
    lower === "ls" ||
    lower === "websearch" ||
    lower === "search_web"
  ) {
    return "search";
  }
  if (lower === "bash" || lower === "run_command" || lower === "execute") {
    return "run";
  }
  return "other";
}

function categoryVerb(category: ToolCategory, toolName: string, running: boolean): string {
  switch (category) {
    case "read":
      return running ? msg("正在读取") : msg("已读取");
    case "edit":
      return running ? msg("正在编辑") : msg("已编辑");
    case "write":
      return running ? msg("正在写入") : msg("已写入");
    case "search":
      return running ? msg("正在搜索") : msg("已搜索");
    case "run":
      return running ? msg("正在执行命令") : msg("已运行");
    case "other":
      return running ? msg("正在运行") : toolName;
  }
}

function parseFileTarget(
  target: string,
  category: ToolCategory,
): { rawFilePath: string; line?: number; endLine?: number } | null {
  const trimmed = target.trim().replace(/^`+|`+$/g, "");
  if (!trimmed || /\s/.test(trimmed) || trimmed.includes("://")) return null;
  const match = /^(.+?)(?::(\d+)(?:-(\d+))?)?$/.exec(trimmed);
  const candidate = match?.[1] ?? trimmed;
  const line = match?.[2] ? Number(match[2]) : undefined;
  const endLine = match?.[3] ? Number(match[3]) : undefined;

  if (category === "read" || category === "edit" || category === "write") {
    if (candidate.length > 1 && /[A-Za-z0-9]/.test(candidate)) {
      return { rawFilePath: candidate, line, endLine };
    }
  }
  if (/^(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.[A-Za-z]{1,8}$/.test(candidate) && !/^\d+\.\d+$/.test(candidate)) {
    return { rawFilePath: candidate, line, endLine };
  }
  return null;
}

function formatRelativeChipPath(rawPath: string, cwd?: string): string {
  let clean = rawPath.trim();
  if (cwd) {
    const base = cwd.replace(/\/+$/, "");
    if (base && clean.startsWith(`${base}/`)) {
      clean = clean.slice(base.length + 1);
    }
  }
  if (clean.length <= 42) return clean;
  const parts = clean.split("/").filter(Boolean);
  if (parts.length >= 3) {
    const tail = parts.slice(-2).join("/");
    if (tail.length <= 38) return `…/${tail}`;
  }
  return `…${clean.slice(-37)}`;
}

function buildToolChip(
  key: string,
  toolName: string,
  rawTarget: string | undefined,
  cwd?: string,
): SubagentToolChip {
  const category = classifyToolCategory(toolName);
  const cleanTarget = (rawTarget ?? "").split("\n")[0]?.trim() ?? "";
  const fileParsed = cleanTarget ? parseFileTarget(cleanTarget, category) : null;
  if (fileParsed) {
    const rel = formatRelativeChipPath(fileParsed.rawFilePath, cwd);
    const lineSuffix = fileParsed.line
      ? fileParsed.endLine
        ? `:${fileParsed.line}-${fileParsed.endLine}`
        : `:${fileParsed.line}`
      : "";
    return {
      key,
      toolName,
      category,
      target: `${rel}${lineSuffix}`,
      rawFilePath: fileParsed.rawFilePath,
      line: fileParsed.line,
      endLine: fileParsed.endLine,
    };
  }
  const fallback = cleanTarget || toolName;
  const capped = fallback.length > 48 ? `${fallback.slice(0, 47)}…` : fallback;
  return {
    key,
    toolName,
    category,
    target: capped,
  };
}

function parseSubagentLogTool(entry: SubagentEntry, idx: number, cwd?: string): SubagentToolChip {
  const toolName = entry.toolName || "Tool";
  let detail = entry.text.trim();
  const prefix = `${toolName} · `;
  if (detail.startsWith(prefix)) {
    detail = detail.slice(prefix.length).trim();
  } else if (detail === toolName) {
    detail = "";
  }
  return buildToolChip(`log-${idx}-${toolName}`, toolName, detail, cwd);
}

function extractToolInputTarget(input: Record<string, unknown> | undefined): string {
  if (input) {
    for (const k of ["file_path", "path", "Path", "TargetFile", "pattern", "Query", "query", "command", "CommandLine", "description", "toolSummary", "title"]) {
      const val = input[k];
      if (typeof val === "string" && val.trim()) return val.trim();
    }
  }
  return "";
}

function parseLatestActivityAsTool(activity: string | undefined, cwd?: string): SubagentToolChip | null {
  if (!activity) return null;
  const trimmed = activity.trim().replace(/^↳\s*/, "");
  if (!trimmed) return null;
  const dotMatch = /^([A-Za-z_][A-Za-z0-9_-]*)\s*(?:·|:)\s*(.+)$/.exec(trimmed);
  if (dotMatch) {
    const [, toolName, rest] = dotMatch;
    if (classifyToolCategory(toolName) !== "other") {
      return buildToolChip("latest-activity", toolName, rest, cwd);
    }
  }
  const spaceMatch = /^(Read|read_file|Edit|edit_file|Write|write_file|Grep|grep_search|Glob|find_by_name|Bash|run_command)\s+(.+)$/.exec(trimmed);
  if (spaceMatch) {
    return buildToolChip("latest-activity", spaceMatch[1], spaceMatch[2], cwd);
  }
  const fileOnly = parseFileTarget(trimmed, "other");
  if (fileOnly) {
    return buildToolChip("latest-file", "Read", trimmed, cwd);
  }
  return null;
}

function collectToolChips(
  steps: readonly ProcessStep[],
  liveItems: readonly Item[] | undefined,
  latestActivity: string | undefined,
  cwd?: string,
): SubagentToolChip[] {
  const chips: SubagentToolChip[] = [];
  const pushDedup = (chip: SubagentToolChip) => {
    const prev = chips.at(-1);
    if (prev && prev.toolName === chip.toolName && prev.target === chip.target) return;
    if (prev && prev.toolName === chip.toolName && prev.target === prev.toolName && chip.target !== chip.toolName) {
      chips[chips.length - 1] = chip;
      return;
    }
    chips.push(chip);
  };

  for (const step of steps) {
    if (step.block.kind === "tool" && step.block.subagentLog?.length) {
      step.block.subagentLog.forEach((entry, idx) => {
        if (entry.kind === "tool") {
          pushDedup(parseSubagentLogTool(entry, idx, cwd));
        }
      });
    }
  }

  if (chips.length === 0 && liveItems?.length) {
    liveItems.forEach((item, itemIdx) => {
      if (item.kind !== "assistant") return;
      item.blocks.forEach((block, blockIdx) => {
        if (block.kind === "tool") {
          pushDedup(
            buildToolChip(
              `live-${itemIdx}-${blockIdx}`,
              block.name,
              extractToolInputTarget(block.input),
              cwd,
            ),
          );
        }
      });
    });
  }

  const latestChip = parseLatestActivityAsTool(latestActivity, cwd);
  if (latestChip) {
    pushDedup(latestChip);
  }

  return chips;
}

function latestTextFromEntriesOrItems(
  steps: readonly ProcessStep[],
  liveItems: readonly Item[] | undefined,
): string | undefined {
  for (let s = steps.length - 1; s >= 0; s -= 1) {
    const block = steps[s].block;
    if (block.kind === "tool" && block.subagentLog?.length) {
      for (let i = block.subagentLog.length - 1; i >= 0; i -= 1) {
        const entry = block.subagentLog[i];
        if (entry.kind === "text") {
          const clean = cleanSummarySnippet(entry.text, 200);
          if (clean) return clean;
        }
      }
    }
  }
  if (liveItems?.length) {
    for (let i = liveItems.length - 1; i >= 0; i -= 1) {
      const item = liveItems[i];
      if (item.kind !== "assistant") continue;
      for (let j = item.blocks.length - 1; j >= 0; j -= 1) {
        const block = item.blocks[j];
        if (block.kind === "text") {
          const clean = cleanSummarySnippet(block.text, 200);
          if (clean) return clean;
        }
      }
    }
  }
  return undefined;
}

function deriveSubagentView(
  subagentId: string,
  steps: readonly ProcessStep[],
  record: SubagentRecord | undefined,
  cwd?: string,
) {
  let name = record?.name;
  let role = record?.role;
  let path = record?.path;
  let model = record?.model;
  let effort = record?.effort;
  let status: SubagentStatus | undefined = record?.status;
  let stepPrompt: string | undefined;
  let toolResultText: string | undefined;
  const derivedEvents: SubagentTimelineEvent[] = [];

  for (const step of steps) {
    const block = step.block;
    if (block.kind === "subagent") {
      if (!name || name === "子智能体" || name === msg("子智能体")) name = block.name;
      role = role ?? block.role;
      path = path ?? block.path;
      model = model ?? block.model;
      effort = effort ?? block.effort;
      if (!record?.status) {
        status = normalizeSubagentStatus(
          block.action === "started" || block.action === "interacted"
            ? "running"
            : block.action === "failed"
              ? "failed"
              : block.action === "interrupted"
                ? "interrupted"
                : "completed",
          status ?? "running",
        );
      }
      if (
        block.action === "started" ||
        block.action === "interacted" ||
        block.action === "completed" ||
        block.action === "interrupted" ||
        block.action === "failed"
      ) {
        derivedEvents.push({
          id: block.id,
          kind: block.action,
          ...(block.detail ? { detail: block.detail } : {}),
          ...(block.timestampMs !== undefined ? { timestampMs: block.timestampMs } : {}),
        });
      }
    } else if (block.kind === "tool") {
      const input = block.input ?? {};
      if (!name || name === "子智能体" || name === msg("子智能体")) {
        name =
          strVal(input.name) ??
          strVal(input.Role) ??
          strVal(input.description) ??
          strVal(input.TypeName) ??
          strVal(input.subagent_type);
      }
      role = role ?? strVal(input.TypeName) ?? strVal(input.subagent_type);
      model = model ?? strVal(input.Model) ?? strVal(input.model);
      stepPrompt = stepPrompt ?? strVal(input.Prompt) ?? strVal(input.prompt);
      if (block.result?.text) {
        toolResultText = block.result.text;
      }
      if (!record?.status) {
        status = statusFromTool(block.status);
      }
      derivedEvents.push({
        id: `${block.id}:started`,
        kind: "started",
      });
      const tStatus = statusFromTool(block.status);
      if (tStatus !== "running") {
        derivedEvents.push({
          id: `${block.id}:${tStatus}`,
          kind: tStatus,
          ...(block.result?.text ? { detail: block.result.text } : {}),
        });
      }
    }
  }

  const recordEvents = record?.events ?? [];
  const hasLifecycleSteps = steps.some((step) => step.block.kind === "subagent");
  const events = hasLifecycleSteps
    ? derivedEvents.map((event) => recordEvents.find(({ id }) => id === event.id) ?? event)
    : recordEvents.length
      ? recordEvents
      : derivedEvents;
  const latestEvent = recordEvents.at(-1);
  const canAppendTail =
    !hasLifecycleSteps || !latestEvent || events.some(({ id }) => id === latestEvent.id);
  const resolvedStatus = status ?? "running";
  const resolvedName = name?.trim() || msg("子智能体");
  const terminalKind: SubagentLifecycleKind | undefined =
    resolvedStatus === "completed" || resolvedStatus === "interrupted" || resolvedStatus === "failed"
      ? resolvedStatus
      : undefined;
  const finalEvents =
    terminalKind &&
    canAppendTail &&
    events.length > 0 &&
    !(recordEvents.length ? recordEvents : events).some(
      (ev) => ev.kind === "completed" || ev.kind === "interrupted" || ev.kind === "failed",
    )
      ? [
          ...events,
          {
            id: `${subagentId}:${resolvedStatus}:tail`,
            kind: terminalKind,
          } satisfies SubagentTimelineEvent,
        ]
      : events;

  const isRunning = resolvedStatus === "running";
  const interactionEvents = finalEvents.filter((ev) => ev.kind === "interacted");
  const interactionCount = interactionEvents.length;
  const interactionNotes: string[] = [];
  for (const ev of interactionEvents) {
    const snippet = firstLine(ev.detail, 110);
    if (snippet && !interactionNotes.includes(snippet)) {
      interactionNotes.push(snippet);
    }
  }
  const visibleInteractionNotes = interactionNotes.slice(-3);

  const toolChips = collectToolChips(steps, record?.liveItems, record?.latestActivity, cwd);
  const latestTool = toolChips.at(-1);
  const recentTools = toolChips.slice(-3);

  const promptText = record?.prompt ?? stepPrompt;
  const promptHeadline = firstLine(promptText, 78);
  const latestStreamText = latestTextFromEntriesOrItems(steps, record?.liveItems);
  const plainActivityText =
    !parseLatestActivityAsTool(record?.latestActivity, cwd)
      ? firstLine(record?.latestActivity, 78)
      : undefined;

  let headline: HeadlinePart | null = null;
  if (latestTool) {
    headline = {
      kind: "tool",
      verb: categoryVerb(latestTool.category, latestTool.toolName, isRunning),
      chip: latestTool,
    };
  } else if (isRunning && (plainActivityText || latestStreamText)) {
    headline = {
      kind: "text",
      text: firstLine(plainActivityText ?? latestStreamText, 78)!,
    };
  } else if (
    promptHeadline &&
    promptHeadline.toLowerCase() !== resolvedName.toLowerCase()
  ) {
    headline = {
      kind: "text",
      text: promptHeadline,
    };
  }

  let noteText: string | undefined;
  let noteTone: "neutral" | "warn" | "danger" = "neutral";
  if (canAppendTail) {
    if (resolvedStatus === "failed" || resolvedStatus === "interrupted") {
      const errEvent = [...finalEvents]
        .reverse()
        .find((ev) => (ev.kind === "failed" || ev.kind === "interrupted") && ev.detail);
      noteText =
        cleanSummarySnippet(errEvent?.detail, 220) ??
        cleanSummarySnippet(record?.summary, 220) ??
        cleanSummarySnippet(toolResultText, 220);
      noteTone = resolvedStatus === "failed" ? "danger" : "warn";
    } else if (!isRunning) {
      const doneEvent = [...finalEvents].reverse().find((ev) => ev.kind === "completed" && ev.detail);
      noteText =
        cleanSummarySnippet(record?.summary, 220) ??
        cleanSummarySnippet(doneEvent?.detail, 220) ??
        cleanSummarySnippet(toolResultText, 220) ??
        latestStreamText;
      noteTone = "neutral";
    }
  }

  return {
    name: resolvedName,
    role,
    path,
    model,
    effort,
    status: resolvedStatus,
    interactionCount,
    interactionNotes: visibleInteractionNotes,
    headline,
    recentTools,
    noteText,
    noteTone,
  };
}

function ToolChipPill({
  chip,
  tabId,
  cwd,
}: {
  chip: SubagentToolChip;
  tabId: string;
  cwd?: string;
}) {
  if (chip.rawFilePath) {
    const targetPath = chip.rawFilePath;
    return (
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          const isMac = typeof navigator === "undefined" || /Mac|iPhone|iPad/.test(navigator.platform);
          const newTab = isMac ? event.metaKey : event.ctrlKey;
          void useApp.getState().openFileInWorkbench(targetPath, {
            tabId,
            ...(cwd ? { cwd } : {}),
            ...(chip.line ? { line: chip.line } : {}),
            ...(chip.endLine ? { endLine: chip.endLine } : {}),
            ...(newTab ? { newTab: true } : {}),
          });
        }}
        title={msg("在右侧打开 {path}", { path: chip.target })}
        className="inline-flex max-w-[240px] shrink-0 items-center gap-1 rounded-[5px] border border-line/85 bg-surface/80 px-1.5 py-0.5 font-mono text-ui-xs text-ink/90 transition-colors hover:border-line-strong hover:bg-hover hover:text-blue"
      >
        <IconFile size={11} className="shrink-0 text-muted" />
        <span className="truncate">{chip.target}</span>
      </button>
    );
  }
  const label =
    chip.target && chip.target !== chip.toolName
      ? `${chip.toolName} ${chip.target}`
      : chip.toolName;
  return (
    <span
      title={label}
      className="inline-flex max-w-[230px] shrink-0 items-center truncate rounded-[5px] border border-line/75 bg-surface/70 px-1.5 py-0.5 font-mono text-ui-xs text-muted"
    >
      <span className="truncate">{label}</span>
    </span>
  );
}

export const SubagentActivityCard = memo(function SubagentActivityCard({
  subagentId,
  steps = [],
  record,
  tabId,
  compact = false,
  defaultOpen,
  onInspect,
}: {
  subagentId: string;
  steps?: readonly ProcessStep[];
  record?: SubagentRecord;
  tabId: string;
  compact?: boolean;
  defaultOpen?: boolean;
  onInspect?: (subagentId: string) => void;
}) {
  const lang = useUiLanguage();
  const cwd = useApp((s) => s.tabs[tabId]?.cwd);

  const inspect = () => {
    if (onInspect) {
      onInspect(subagentId);
      return;
    }
    useApp.getState().openSubagentsTab(tabId, subagentId);
  };

  if (record?.source) return <ExternalSubagentRow record={record} inspect={inspect} />;

  const {
    name,
    role,
    path,
    model,
    effort,
    status,
    interactionCount,
    interactionNotes,
    headline,
    recentTools,
    noteText,
    noteTone,
  } = useMemo(
    () => deriveSubagentView(subagentId, steps, record, cwd),
    [subagentId, steps, record, cwd, lang],
  );

  const isRunning = status === "running";
  const now = useNow(isRunning ? 1000 : null);
  const durationMs = useMemo(
    () =>
      computeSubagentDurationMs({
        isRunning,
        nowMs: now,
        record,
        items: record?.liveItems,
      }),
    [isRunning, now, record],
  );
  const durationText = formatSubagentDuration(durationMs);

  const hasToolStreamRow = recentTools.length > 1;
  const hasBody = Boolean(
    interactionNotes.length > 0 || noteText || hasToolStreamRow,
  );
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const autoOpen =
    defaultOpen !== undefined
      ? defaultOpen && hasBody
      : !compact &&
        hasBody &&
        (status === "failed" ||
          status === "interrupted" ||
          interactionNotes.length > 0 ||
          Boolean(noteText) ||
          (isRunning && hasToolStreamRow));
  const open = hasBody ? (manualOpen ?? autoOpen) : false;
  const showRecentToolsInBody =
    hasToolStreamRow && (isRunning || manualOpen === true || (!noteText && interactionNotes.length === 0));

  const avatarSeed = subagentId || name;
  const statusText = isRunning ? msg("工作中…") : subagentStatusLabel(status);
  const modelEffortText = formatSubagentModelEffort(model, effort);
  const distinctRole =
    !modelEffortText && role && role !== name && role !== "self" ? role : undefined;
  const metaBadge = modelEffortText || distinctRole;
  const metaTitle = [path, role, modelEffortText].filter(Boolean).join(" · ");

  const surfaceClass =
    status === "failed"
      ? "border-danger/30 bg-danger/[0.045]"
      : status === "interrupted"
        ? "border-warn/30 bg-warn/[0.04]"
        : isRunning
          ? "border-blue/25 bg-gradient-to-r from-blue/[0.07] via-surface-2/35 to-transparent"
          : "border-line/70 bg-surface-2/25 hover:border-line-strong/80";

  const handlePrimaryClick = () => {
    if (hasBody) {
      setManualOpen((prev) => !(prev ?? open));
    } else {
      inspect();
    }
  };

  return (
    <div
      data-subagent-card={subagentId}
      className={`group/sub flex min-w-0 flex-col gap-1.5 rounded-[10px] border px-2.5 py-1.5 transition-colors ${surfaceClass}`}
    >
      <div
        data-subagent-head={subagentId}
        className="flex min-w-0 items-center gap-1.5 text-ui-sm"
      >
        <button
          type="button"
          aria-expanded={hasBody ? open : undefined}
          onClick={handlePrimaryClick}
          title={metaTitle || name}
          className="flex min-w-0 shrink items-center gap-1.5 rounded-[6px] py-0.5 text-left transition-colors hover:text-ink-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue/40"
        >
          <SubagentAvatar seed={avatarSeed} size={17} active={isRunning} className="shrink-0" />
          <span className="max-w-[190px] truncate font-medium text-ink">{name}</span>
          {interactionCount > 0 && (
            <span className="shrink-0 rounded-[5px] border border-line/85 bg-surface/75 px-1.5 py-0.2 text-ui-xs text-muted">
              {msg("追问 {count} 次", { count: interactionCount })}
            </span>
          )}
          {headline?.kind === "tool" && (
            <span className="shrink-0 text-ui-xs text-muted">{headline.verb}</span>
          )}
          {headline?.kind === "text" && (
            <span className="max-w-[260px] truncate text-ui-xs text-muted">{headline.text}</span>
          )}
        </button>

        {headline?.kind === "tool" && (
          <ToolChipPill chip={headline.chip} tabId={tabId} cwd={cwd} />
        )}

        <div className="min-w-1 flex-1" />

        <div className="flex shrink-0 items-center gap-1.5 text-ui-xs">
          {metaBadge && (
            <span className="hidden max-w-[140px] truncate text-subtle sm:inline">
              {metaBadge}
            </span>
          )}
          {durationText && (
            <span className="tabular-nums text-subtle">{durationText}</span>
          )}
          <span
            className={`shrink-0 ${
              isRunning
                ? "status-shimmer font-medium text-muted"
                : status === "failed"
                  ? "font-medium text-danger"
                  : status === "interrupted" || status === "waiting"
                    ? "font-medium text-warn"
                    : "text-muted"
            }`}
          >
            {statusText}
          </span>

          {hasBody && (
            <button
              type="button"
              aria-expanded={open}
              aria-label={open ? msg("收起") : msg("展开全文")}
              onClick={() => setManualOpen((prev) => !(prev ?? open))}
              className="flex h-5 w-5 items-center justify-center rounded text-muted opacity-75 transition-colors hover:bg-hover hover:text-ink"
            >
              {open ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
            </button>
          )}

          <button
            type="button"
            onClick={inspect}
            title={msg("在右侧查看 {name} 的子智能体会话", { name })}
            aria-label={msg("查看 {name} 会话", { name })}
            className="inline-flex shrink-0 items-center gap-0.5 rounded-[6px] px-1.5 py-0.5 text-ui-xs text-muted opacity-0 transition-all hover:bg-hover hover:text-ink group-hover/sub:opacity-100 focus-visible:opacity-100"
          >
            <span className="hidden md:inline">{msg("查看会话")}</span>
            <IconArrowRight size={11.5} className="shrink-0" />
          </button>
        </div>
      </div>

      {open && hasBody && (
        <div className="ml-[23px] flex min-w-0 flex-col gap-1.5">
          {interactionNotes.map((note, idx) => (
            <div
              key={`interact-${idx}`}
              className="flex min-w-0 items-center gap-1.5 text-ui-xs text-muted"
            >
              <IconSideChat size={12.5} className="shrink-0 text-muted/80" />
              <span className="min-w-0 flex-1 truncate">{note}</span>
            </div>
          ))}

          {showRecentToolsInBody && (
            <div className="flex flex-wrap items-center gap-1.5 text-ui-xs text-subtle">
              <span className="shrink-0">{msg("最近动作")}</span>
              {recentTools.map((chip) => (
                <ToolChipPill key={chip.key} chip={chip} tabId={tabId} cwd={cwd} />
              ))}
            </div>
          )}

          {noteText && (
            <div
              className={`flex min-w-0 items-start gap-1.5 rounded-[7px] border-l-2 px-2.5 py-1.5 text-ui-xs leading-[1.55] ${
                noteTone === "danger"
                  ? "border-danger/65 bg-danger/[0.06] text-danger"
                  : noteTone === "warn"
                    ? "border-warn/65 bg-warn/[0.06] text-warn"
                    : "border-line-strong bg-surface/60 text-muted"
              }`}
            >
              {noteTone !== "neutral" && (
                <IconAlertCircle size={13} className="mt-0.5 shrink-0" />
              )}
              <span className="line-clamp-3 min-w-0 flex-1 break-words">{noteText}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
});

interface MeasuredLaneMetric {
  yDot: number;
  yEnd: number;
}

function resolveItemStatus(
  steps: readonly ProcessStep[],
  record?: SubagentRecord,
): SubagentStatus {
  if (record?.status) return record.status;
  let resolved: SubagentStatus = "running";
  for (const step of steps) {
    const block = step.block;
    if (block.kind === "subagent") {
      resolved = normalizeSubagentStatus(
        block.action === "started" || block.action === "interacted"
          ? "running"
          : block.action === "failed"
            ? "failed"
            : block.action === "interrupted"
              ? "interrupted"
              : "completed",
        resolved,
      );
    } else if (block.kind === "tool") {
      resolved = statusFromTool(block.status);
    }
  }
  return resolved;
}

/**
 * Local parallel fork & merge rail wrapping 2+ consecutive internal subagents.
 * Automatically stops before main-turn prose or tool blocks so lanes never cut across paragraphs.
 */
export const SubagentParallelCluster = memo(function SubagentParallelCluster({
  items,
  subagents,
  tabId,
  compact = false,
  defaultOpen,
  onInspect,
}: {
  items: readonly { subagentId: string; steps: readonly ProcessStep[] }[];
  subagents?: Record<string, SubagentRecord>;
  tabId: string;
  compact?: boolean;
  defaultOpen?: boolean;
  onInspect?: (subagentId: string) => void;
}) {
  const cardsRef = useRef<HTMLDivElement>(null);
  const itemCount = items.length;
  const itemIdsKey = items.map((item) => item.subagentId).join("\0");
  const maxLanes = Math.min(Math.max(itemCount, 2), 4);
  const railWidth = maxLanes === 2 ? 32 : maxLanes === 3 ? 38 : 42;

  const fallbackMetrics = useMemo<{ height: number; lanes: MeasuredLaneMetric[] }>(() => {
    const rowStride = compact ? 38 : 44;
    return {
      height: Math.max(48, itemCount * rowStride),
      lanes: Array.from({ length: itemCount }, (_, idx) => ({
        yDot: idx * rowStride + 18,
        yEnd: idx * rowStride + rowStride - 4,
      })),
    };
  }, [itemCount, compact]);

  const [measured, setMeasured] = useState<{ height: number; lanes: MeasuredLaneMetric[] } | null>(null);

  useLayoutEffect(() => {
    const cardsEl = cardsRef.current;
    if (!cardsEl) return;

    const measure = () => {
      const cardsRect = cardsEl.getBoundingClientRect();
      if (cardsRect.height <= 0) return;
      const cards = cardsEl.querySelectorAll<HTMLElement>("[data-subagent-card]");
      const nextLanes: MeasuredLaneMetric[] = [];
      cards.forEach((cardEl) => {
        const headEl = cardEl.querySelector<HTMLElement>("[data-subagent-head]") ?? cardEl;
        const headRect = headEl.getBoundingClientRect();
        const cardRect = cardEl.getBoundingClientRect();
        nextLanes.push({
          yDot: Math.max(12, headRect.top + headRect.height / 2 - cardsRect.top),
          yEnd: Math.max(18, cardRect.bottom - cardsRect.top - 1),
        });
      });
      if (nextLanes.length !== itemCount) return;
      const nextHeight = Math.max(24, Number(cardsRect.height.toFixed(1)));
      setMeasured((prev) => {
        if (
          prev &&
          Math.abs(prev.height - nextHeight) <= 0.5 &&
          prev.lanes.length === nextLanes.length &&
          prev.lanes.every(
            (ln, i) =>
              Math.abs(ln.yDot - nextLanes[i].yDot) <= 0.5 &&
              Math.abs(ln.yEnd - nextLanes[i].yEnd) <= 0.5,
          )
        ) {
          return prev;
        }
        return { height: nextHeight, lanes: nextLanes };
      });
    };

    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(cardsEl);
    cardsEl.querySelectorAll<HTMLElement>("[data-subagent-card]").forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [itemIdsKey, itemCount]);

  const geometry = measured && measured.lanes.length === itemCount ? measured : fallbackMetrics;
  const laneXFor = (idx: number) => {
    const slot = idx % maxLanes;
    if (maxLanes === 2) return slot === 0 ? 14 : 24;
    if (maxLanes === 3) return 13 + slot * 9;
    return 12 + slot * 7.5;
  };

  return (
    <div
      data-subagent-cluster="true"
      className="grid min-w-0 items-stretch gap-1.5 py-0.5"
      style={{ gridTemplateColumns: `${railWidth}px minmax(0, 1fr)` }}
    >
      <div aria-hidden="true" className="relative min-h-0">
        <svg
          aria-hidden="true"
          viewBox={`0 0 ${railWidth} ${geometry.height}`}
          preserveAspectRatio="xMinYMin meet"
          className="subagent-cluster-rail pointer-events-none absolute inset-0 h-full w-full overflow-visible"
        >
          <circle cx={5} cy={6} r={2.7} fill="var(--color-subtle)" opacity={0.8} />
          {items.map((item, idx) => {
            const record = subagents?.[item.subagentId];
            const status = resolveItemStatus(item.steps, record);
            const seed = item.subagentId || record?.name || `sub-${idx}`;
            const color =
              status === "failed"
                ? "var(--color-danger)"
                : status === "interrupted"
                  ? "var(--color-warn)"
                  : subagentAccentColor(seed);
            const metric = geometry.lanes[idx] ?? fallbackMetrics.lanes[idx];
            const x = laneXFor(idx);
            const yDot = Number(metric.yDot.toFixed(1));
            const yEnd = Number(metric.yEnd.toFixed(1));
            const bendEndY = Number(Math.min(yDot, 26).toFixed(1));
            const ctrl1Y = Number(Math.min(18, Math.max(11, bendEndY - 7)).toFixed(1));
            const ctrl2Y = Number(Math.min(18, Math.max(11, bendEndY - 8)).toFixed(1));
            const forkStem =
              yDot > bendEndY + 0.5
                ? `M5 8.5 C5 ${ctrl1Y} ${x} ${ctrl2Y} ${x} ${bendEndY} V${yDot}`
                : `M5 8.5 C5 ${ctrl1Y} ${x} ${ctrl2Y} ${x} ${yDot}`;

            if (status === "completed") {
              const stemTailY = Number(Math.max(yDot + 3, yEnd - 8).toFixed(1));
              const mergeY = Number(Math.min(geometry.height + 1.5, yEnd + 2.5).toFixed(1));
              const mergeCtrlY = Number((yEnd - 1.5).toFixed(1));
              return (
                <g key={`lane-${item.subagentId}`}>
                  <path
                    d={`${forkStem} V${stemTailY} C${x} ${mergeCtrlY} 5 ${mergeCtrlY} 5 ${mergeY}`}
                    fill="none"
                    stroke={color}
                    strokeOpacity={0.58}
                    strokeWidth={1.55}
                    strokeLinecap="round"
                  />
                  <circle cx={x} cy={yDot} r={3.2} fill={color} />
                  <circle cx={5} cy={mergeY} r={2.3} fill={color} opacity={0.75} />
                </g>
              );
            }

            const isRunning = status === "running";
            return (
              <g key={`lane-${item.subagentId}`}>
                <path
                  d={forkStem}
                  fill="none"
                  stroke={color}
                  strokeOpacity={isRunning ? 0.82 : 0.7}
                  strokeWidth={1.6}
                  strokeLinecap="round"
                />
                {(isRunning || status === "waiting") && (
                  <circle
                    cx={x}
                    cy={yDot}
                    r={6.2}
                    fill={color}
                    opacity={0.22}
                    className={isRunning ? "subagent-rail-pulse" : undefined}
                  />
                )}
                <circle cx={x} cy={yDot} r={3.5} fill={color} />
              </g>
            );
          })}
        </svg>
      </div>

      <div ref={cardsRef} className="flex min-w-0 flex-col gap-1.5">
        {items.map((item) => (
          <SubagentActivityCard
            key={item.subagentId}
            subagentId={item.subagentId}
            steps={item.steps}
            record={subagents?.[item.subagentId]}
            tabId={tabId}
            compact={compact}
            defaultOpen={defaultOpen}
            onInspect={onInspect}
          />
        ))}
      </div>
    </div>
  );
});
