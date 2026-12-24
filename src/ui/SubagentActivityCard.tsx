import { memo, useMemo, useState } from "react";
import { ExternalSubagentRow } from "./ExternalSubagent";
import { useApp } from "../app-store";
import {
  formatSubagentModelEffort,
  normalizeSubagentStatus,
  subagentStatusLabel,
  type SubagentLifecycleKind,
  type SubagentRecord,
  type SubagentStatus,
  type SubagentTimelineEvent,
} from "../chat/subagents";
import type { ProcessStep } from "../chat/turn-groups";
import type { Block, Item, SubagentEntry } from "../chat/types";
import { msg, useUiLanguage } from "../locale";
import {
  IconAlertCircle,
  IconArrowRight,
  IconChevronDown,
  IconChevronRight,
  IconSideChat,
  SubagentAvatar,
} from "./Icons";

type ToolBlock = Extract<Block, { kind: "tool" }>;

function latestClaudeSnippet(entries: readonly SubagentEntry[] | undefined): string | null {
  if (!entries || entries.length === 0) return null;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry.kind === "tool") {
      const label = entry.text.trim() || entry.toolName;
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
  return null;
}

function latestLiveItemsSnippet(items: readonly Item[] | undefined): string | null {
  if (!items || items.length === 0) return null;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item.kind !== "assistant") continue;
    for (let j = item.blocks.length - 1; j >= 0; j -= 1) {
      const block = item.blocks[j];
      if (block.kind === "tool") {
        return `↳ ${block.name}`;
      }
      if (block.kind === "text") {
        const line = block.text
          .split("\n")
          .map((s) => s.trim())
          .filter(Boolean)
          .pop();
        if (line) return line;
      }
    }
  }
  return null;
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

function firstLine(text: string | undefined, maxLen = 90): string | undefined {
  if (!text) return undefined;
  const line = text
    .split("\n")
    .map((s) => s.trim())
    .find(Boolean);
  if (!line) return undefined;
  return line.length > maxLen ? `${line.slice(0, maxLen - 1)}…` : line;
}

function deriveFromSteps(
  subagentId: string,
  steps: readonly ProcessStep[],
  record?: SubagentRecord,
): {
  name: string;
  role?: string;
  path?: string;
  model?: string;
  effort?: string;
  status: SubagentStatus;
  events: SubagentTimelineEvent[];
  liveSnippet: string | null;
} {
  let name = record?.name;
  let role = record?.role;
  let path = record?.path;
  let model = record?.model;
  let effort = record?.effort;
  let status: SubagentStatus | undefined = record?.status;
  const derivedEvents: SubagentTimelineEvent[] = [];
  let toolSnippet: string | null = null;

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
      if (!record?.status) {
        status = statusFromTool(block.status);
      }
      toolSnippet = toolSnippet ?? latestClaudeSnippet(block.subagentLog);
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
    : recordEvents.length ? recordEvents : derivedEvents;
  const latestEvent = recordEvents.at(-1);
  // Only the group containing the latest event can show an inferred end to the timeline.
  const canAppendTail = !hasLifecycleSteps || !latestEvent || events.some(({ id }) => id === latestEvent.id);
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

  const liveSnippet =
    resolvedStatus === "running"
      ? toolSnippet ??
        latestLiveItemsSnippet(record?.liveItems) ??
        (record?.latestActivity ? `↳ ${record.latestActivity}` : null)
      : null;

  return {
    name: resolvedName,
    role,
    path,
    model,
    effort,
    status: resolvedStatus,
    events: finalEvents,
    liveSnippet,
  };
}

function timelineRow(
  ev: SubagentTimelineEvent,
  name: string,
  avatarSeed: string,
  showSubagentSnippet: boolean,
) {
  switch (ev.kind) {
    case "started":
      return {
        icon: <SubagentAvatar seed={avatarSeed} size={14} className="shrink-0" />,
        text: msg("{name} 开始工作", { name }),
        detail: undefined,
        toneClass: "text-muted",
      };
    case "interacted":
      return {
        icon: <IconSideChat size={13} className="shrink-0 text-muted/85" />,
        text: msg("已向 {name} 发送消息", { name }),
        detail: showSubagentSnippet ? firstLine(ev.detail, 72) : undefined,
        toneClass: "text-muted",
      };
    case "completed":
      return {
        icon: <SubagentAvatar seed={avatarSeed} size={14} className="shrink-0" />,
        text: msg("{name} 已完成", { name }),
        detail: undefined,
        toneClass: "text-muted",
      };
    case "interrupted":
      return {
        icon: <IconAlertCircle size={13} className="shrink-0 text-warn" />,
        text: msg("{name} 已中断", { name }),
        detail: undefined,
        toneClass: "text-warn",
      };
    case "failed":
      return {
        icon: <IconAlertCircle size={13} className="shrink-0 text-danger" />,
        text: msg("{name} 执行失败", { name }),
        detail: showSubagentSnippet ? firstLine(ev.detail, 72) : undefined,
        toneClass: "text-danger",
      };
  }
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
  const { name, role, path, model, effort, status, events, liveSnippet } = useMemo(
    () => deriveFromSteps(subagentId, steps, record),
    [subagentId, steps, record, lang],
  );
  const isRunning = status === "running";
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const open = manualOpen ?? defaultOpen ?? (isRunning || !compact);
  const avatarSeed = subagentId || name;
  const statusText = isRunning ? msg("工作中…") : subagentStatusLabel(status);
  const modelEffortText = formatSubagentModelEffort(model, effort);
  const metaTitle = [path, role, modelEffortText]
    .filter(Boolean)
    .join(" · ");

  const inspect = () => {
    if (onInspect) {
      onInspect(subagentId);
      return;
    }
    useApp.getState().openSubagentsTab(tabId, subagentId);
  };

  if (record?.source) return <ExternalSubagentRow record={record} inspect={inspect} />;
  return (
    <div className="group/sub flex min-w-0 flex-col py-0.5">
      <div className="-ml-1.5 flex min-w-0 items-center gap-1">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setManualOpen((prev) => !(prev ?? open))}
          title={metaTitle || name}
          className="flex min-w-0 items-center gap-1.5 rounded-[8px] px-1.5 py-1 text-left text-ui-sm transition-colors hover:bg-hover"
        >
          <SubagentAvatar seed={avatarSeed} size={17} active={isRunning} className="shrink-0" />
          <span className="max-w-[200px] truncate font-medium text-ink">{name}</span>
          <span
            className={`shrink-0 ${
              isRunning
                ? "status-shimmer text-muted"
                : status === "failed"
                  ? "text-danger"
                  : status === "interrupted"
                    ? "text-warn"
                    : "text-muted"
            }`}
          >
            {statusText}
          </span>
          {modelEffortText && (
            <span className="max-w-[160px] truncate text-ui-xs text-subtle">
              {modelEffortText}
            </span>
          )}
          {open ? (
            <IconChevronDown size={13} className="shrink-0 text-muted opacity-70" />
          ) : (
            <IconChevronRight size={13} className="shrink-0 text-muted opacity-70" />
          )}
        </button>

        <button
          type="button"
          onClick={inspect}
          title={msg("在右侧查看 {name} 的子智能体会话", { name })}
          aria-label={msg("查看 {name} 会话", { name })}
          className="inline-flex shrink-0 items-center gap-1 rounded-[7px] px-2 py-0.5 text-ui-xs text-muted opacity-0 transition-all hover:bg-hover hover:text-ink group-hover/sub:opacity-100 focus-visible:opacity-100"
        >
          <span>{msg("查看会话")}</span>
          <IconArrowRight size={11.5} className="shrink-0" />
        </button>
      </div>

      {!open && liveSnippet && (
        <div className="ml-[10px] mt-0.5 truncate border-l border-line pl-3 text-ui-xs text-muted">
          {liveSnippet}
        </div>
      )}

      {open && (events.length > 0 || liveSnippet || record?.prompt) && (
        <div className="ml-[10px] mt-1 flex min-w-0 flex-col gap-1 border-l border-line pl-3">
          {events.map((ev) => {
            const row = timelineRow(ev, name, avatarSeed, !compact);
            return (
              <div key={ev.id} className="flex min-w-0 items-center gap-2 py-0.5 text-ui-sm">
                {row.icon}
                <span className={`shrink-0 ${row.toneClass}`}>{row.text}</span>
                {row.detail && (
                  <span className="min-w-0 flex-1 truncate text-ui-xs text-subtle">
                    {row.detail}
                  </span>
                )}
              </div>
            );
          })}
          {events.length === 0 && record?.prompt && (
            <div className="truncate py-0.5 text-ui-xs text-muted">
              {firstLine(record.prompt, 110)}
            </div>
          )}
          {liveSnippet && (
            <div className="truncate py-0.5 text-ui-xs text-muted">
              {liveSnippet}
            </div>
          )}
        </div>
      )}
    </div>
  );
});
