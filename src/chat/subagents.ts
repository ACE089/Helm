import type { HarnessId } from "../harness";
import type { SubagentSummary } from "../bridge/types";
import { msg } from "../locale";
import type { Item } from "./types";

export type SubagentStatus = "running" | "waiting" | "completed" | "interrupted" | "failed";

export type SubagentLifecycleKind =
  | "started"
  | "interacted"
  | "interrupted"
  | "completed"
  | "failed";

export type SubagentEventKind = SubagentLifecycleKind | "status" | "metadata";

export interface SubagentTimelineEvent {
  id: string;
  kind: SubagentLifecycleKind;
  label?: string;
  detail?: string;
  timestampMs?: number;
}

export interface SubagentRecord {
  source?: "direct" | "runner";
  harness?: HarnessId;
  steps?: { index?: number; tool?: string; text?: string; status?: string }[];
  id: string;
  sessionId?: string;
  parentSubagentId?: string;
  toolUseId?: string;
  name: string;
  path?: string;
  role?: string;
  model?: string;
  effort?: string;
  status: SubagentStatus;
  createdAtMs?: number;
  updatedAtMs?: number;
  prompt?: string;
  imageCount?: number;
  imageDigests?: string[];
  summary?: string;
  latestActivity?: string;
  inspectable: boolean;
  events: SubagentTimelineEvent[];
  liveItems?: Item[];
  liveSeq?: number;
}

export const SUBAGENT_TOOL_NAMES = new Set([
  "Agent",
  "Task",
  "invoke_subagent",
  "task",
]);

export function isSubagentToolName(name: string): boolean {
  return SUBAGENT_TOOL_NAMES.has(name);
}

export function isSubagentLifecycleAction(
  action: SubagentEventKind,
): action is SubagentLifecycleKind {
  return (
    action === "started" ||
    action === "interacted" ||
    action === "interrupted" ||
    action === "completed" ||
    action === "failed"
  );
}

export function normalizeSubagentStatus(
  raw: unknown,
  fallback: SubagentStatus = "completed",
): SubagentStatus {
  switch (raw) {
    case "running":
    case "pendingInit":
    case "in_progress":
    case "streaming":
    case "pending":
    case "active":
      return "running";
    case "waiting":
    case "parked":
    case "idle":
      return "waiting";
    case "interrupted":
    case "cancelled":
    case "canceled":
    case "stopped":
      return "interrupted";
    case "failed":
    case "error":
    case "errored":
    case "denied":
    case "notFound":
    case "systemError":
      return "failed";
    case "completed":
    case "done":
      return "completed";
    default:
      return fallback;
  }
}

function pathLeaf(path?: string): string | undefined {
  if (!path) return undefined;
  const trimmed = path.trim().replace(/\/+$/, "");
  if (!trimmed) return undefined;
  const idx = trimmed.lastIndexOf("/");
  const leaf = idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
  return leaf || undefined;
}

function isGenericSubagentName(
  name: string,
  pathA?: string,
  pathB?: string,
  toolUseId?: string,
): boolean {
  const clean = name.trim();
  if (!clean) return true;
  if (clean === "子智能体" || clean === "子代理" || clean === msg("子智能体") || isSubagentToolName(clean)) {
    return true;
  }
  if (toolUseId && clean === toolUseId) return true;
  if (/^Agent\s+[a-z0-9_-]{4,}$/i.test(clean)) return true;
  const leafA = pathLeaf(pathA);
  const leafB = pathLeaf(pathB);
  if (leafA && clean === leafA) return true;
  if (leafB && clean === leafB) return true;
  return false;
}

function pickPreferredName(
  existingName: string | undefined,
  existingPath: string | undefined,
  incomingName: string | undefined,
  incomingPath: string | undefined,
  toolUseId?: string,
): string {
  const nextClean = incomingName?.trim();
  const prevClean = existingName?.trim();
  if (!prevClean) {
    return nextClean || pathLeaf(incomingPath) || msg("子智能体");
  }
  if (!nextClean) return prevClean;

  const prevGeneric = isGenericSubagentName(prevClean, existingPath, incomingPath, toolUseId);
  const nextGeneric = isGenericSubagentName(nextClean, existingPath, incomingPath, toolUseId);
  if (!prevGeneric && nextGeneric) return prevClean;
  if (prevGeneric && !nextGeneric) return nextClean;
  return nextClean === "子智能体" || nextClean === msg("子智能体") ? prevClean : nextClean;
}

function mergeTimelineEvents(
  existing: readonly SubagentTimelineEvent[],
  event: SubagentTimelineEvent | undefined,
): SubagentTimelineEvent[] {
  if (!event) return existing as SubagentTimelineEvent[];
  const idx = existing.findIndex((item) => item.id === event.id);
  if (idx >= 0) {
    const prev = existing[idx];
    const merged: SubagentTimelineEvent = {
      ...prev,
      ...event,
      label: event.label ?? prev.label,
      detail: event.detail ?? prev.detail,
      timestampMs: event.timestampMs ?? prev.timestampMs,
    };
    const copy = existing.slice();
    copy[idx] = merged;
    return copy;
  }
  return [...existing, event];
}

export function upsertSubagent(
  map: Record<string, SubagentRecord> | undefined,
  patch: Partial<SubagentRecord> & { id: string },
  event?: SubagentTimelineEvent,
): Record<string, SubagentRecord> {
  const prev = map?.[patch.id];
  const mergedPath = patch.path ?? prev?.path;
  const mergedToolUseId = patch.toolUseId ?? prev?.toolUseId;
  const name = pickPreferredName(
    prev?.name,
    prev?.path,
    patch.name,
    mergedPath,
    mergedToolUseId,
  );

  const createdAtMs =
    prev?.createdAtMs !== undefined && patch.createdAtMs !== undefined
      ? Math.min(prev.createdAtMs, patch.createdAtMs)
      : patch.createdAtMs ?? prev?.createdAtMs;

  const candidateUpdated = patch.updatedAtMs ?? event?.timestampMs;
  const updatedAtMs =
    prev?.updatedAtMs !== undefined && candidateUpdated !== undefined
      ? Math.max(prev.updatedAtMs, candidateUpdated)
      : candidateUpdated ?? prev?.updatedAtMs;

  const nextStatus: SubagentStatus =
    patch.status ?? prev?.status ?? "running";

  const nextRecord: SubagentRecord = {
    id: patch.id,
    name,
    status: nextStatus,
    inspectable: Boolean(patch.inspectable ?? prev?.inspectable ?? patch.sessionId ?? prev?.sessionId),
    events: mergeTimelineEvents(prev?.events ?? [], event),
    ...(patch.sessionId ?? prev?.sessionId ? { sessionId: patch.sessionId ?? prev?.sessionId } : {}),
    ...(patch.parentSubagentId ?? prev?.parentSubagentId
      ? { parentSubagentId: patch.parentSubagentId ?? prev?.parentSubagentId }
      : {}),
    ...(mergedToolUseId ? { toolUseId: mergedToolUseId } : {}),
    ...(mergedPath ? { path: mergedPath } : {}),
    ...(patch.role ?? prev?.role ? { role: patch.role ?? prev?.role } : {}),
    ...(patch.model ?? prev?.model ? { model: patch.model ?? prev?.model } : {}),
    ...(patch.effort ?? prev?.effort ? { effort: patch.effort ?? prev?.effort } : {}),
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
    ...(patch.prompt ?? prev?.prompt ? { prompt: patch.prompt ?? prev?.prompt } : {}),
    ...(patch.summary ?? prev?.summary ? { summary: patch.summary ?? prev?.summary } : {}),
    ...(patch.latestActivity ?? prev?.latestActivity
      ? { latestActivity: patch.latestActivity ?? prev?.latestActivity }
      : {}),
    ...(patch.liveItems !== undefined
      ? { liveItems: patch.liveItems }
      : prev?.liveItems !== undefined
        ? { liveItems: prev.liveItems }
        : {}),
    ...(patch.liveSeq !== undefined
      ? { liveSeq: patch.liveSeq }
      : prev?.liveSeq !== undefined
        ? { liveSeq: prev.liveSeq }
        : {}),
  };

  return {
    ...(map ?? {}),
    [patch.id]: nextRecord,
  };
}

function isTerminalSubagentStatus(status: SubagentStatus): boolean {
  return status === "completed" || status === "interrupted" || status === "failed";
}

function resolveDiscoveredStatus(
  matched: SubagentRecord | undefined,
  rawIncomingStatus: unknown,
  summaryUpdatedAtMs?: number | null,
): SubagentStatus {
  const incoming = normalizeSubagentStatus(rawIncomingStatus, matched?.status ?? "completed");
  if (!matched) return incoming;

  const incomingUpdated =
    typeof summaryUpdatedAtMs === "number" && Number.isFinite(summaryUpdatedAtMs)
      ? summaryUpdatedAtMs
      : undefined;
  const prevUpdated = matched.updatedAtMs;
  if (incomingUpdated !== undefined && prevUpdated !== undefined) {
    if (incomingUpdated < prevUpdated) {
      return matched.status;
    }
    if (incomingUpdated > prevUpdated) {
      return incoming;
    }
    return isTerminalSubagentStatus(matched.status) ? matched.status : incoming;
  }

  if (isTerminalSubagentStatus(matched.status)) {
    return matched.status;
  }

  return incoming;
}

function cleanModelValue(model?: string | null): string | undefined {
  const clean = model?.trim();
  if (!clean) return undefined;
  const lower = clean.toLowerCase();
  if (lower === "inherit" || lower === "default") return undefined;
  return clean;
}

function normalizedPromptMatch(a?: string | null, b?: string | null): boolean {
  const left = a?.trim();
  const right = b?.trim();
  if (!left || !right) return false;
  if (left === right) return true;
  // Backend caps discovered prompts at 4096 bytes; compare a strong shared prefix.
  const minLen = Math.min(left.length, right.length);
  if (minLen < 24) return false;
  const prefixLen = Math.min(minLen, 200);
  return left.slice(0, prefixLen) === right.slice(0, prefixLen);
}

function pickMatchedSubagent(
  current: Record<string, SubagentRecord>,
  summary: SubagentSummary,
): { primary?: SubagentRecord; duplicates: SubagentRecord[] } {
  const records = Object.values(current).filter((record) => !record.source);
  const byIdentity = records.filter(
    (record) =>
      record.id === summary.id ||
      (summary.sessionId && record.sessionId === summary.sessionId) ||
      (summary.toolUseId &&
        (record.toolUseId === summary.toolUseId || record.id === summary.toolUseId)),
  );
  if (byIdentity.length > 0) {
    // Prefer a tool-keyed record (linked to a timeline block) as primary so chat cards stay in sync.
    const primary =
      byIdentity.find((record) => Boolean(record.toolUseId)) ??
      byIdentity.find((record) => record.id === summary.id) ??
      byIdentity[0];
    const duplicates = byIdentity.filter((record) => record.id !== primary.id);
    return { primary, duplicates };
  }

  // Correlate an in-flight tool_call whose child sessionId hasn't arrived yet.
  const unlinked = records.filter((record) => !record.sessionId && Boolean(record.toolUseId));
  if (unlinked.length > 0) {
    if (summary.prompt) {
      const promptMatches = unlinked.filter((record) =>
        normalizedPromptMatch(record.prompt, summary.prompt),
      );
      if (promptMatches.length === 1) {
        return { primary: promptMatches[0], duplicates: [] };
      }
    }
    const cleanName = summary.name?.trim();
    if (cleanName && !isGenericSubagentName(cleanName)) {
      const nameRoleMatches = unlinked.filter(
        (record) =>
          record.name.trim() === cleanName &&
          (!summary.role || !record.role || record.role === summary.role),
      );
      if (nameRoleMatches.length === 1) {
        return { primary: nameRoleMatches[0], duplicates: [] };
      }
    }
  }

  return { primary: undefined, duplicates: [] };
}

export function mergeDiscoveredSubagents(
  existing: Record<string, SubagentRecord> | undefined,
  summaries: readonly SubagentSummary[],
  options: { preferDiscoveredStatus?: boolean } = {},
): Record<string, SubagentRecord> {
  if (summaries.length === 0) return existing ?? {};
  let next: Record<string, SubagentRecord> | null = null;
  for (const summary of summaries) {
    const current = next ?? existing ?? {};
    const { primary: matched, duplicates } = pickMatchedSubagent(current, summary);
    const baseMap =
      duplicates.length > 0
        ? Object.fromEntries(
            Object.entries(current).filter(
              ([id]) => !duplicates.some((dup) => dup.id === id),
            ),
          )
        : current;
    const targetId = matched?.id ?? summary.id;
    const status = options.preferDiscoveredStatus
      ? normalizeSubagentStatus(summary.status, matched?.status ?? "running")
      : resolveDiscoveredStatus(matched, summary.status, summary.updatedAtMs);
    const dupModel = duplicates.map((d) => cleanModelValue(d.model)).find(Boolean);
    const dupEffort = duplicates.map((d) => d.effort).find(Boolean);
    const dupLatestActivity = duplicates.map((d) => d.latestActivity).find(Boolean);
    const dupPrompt = duplicates.map((d) => d.prompt).find(Boolean);
    const mergedModel =
      cleanModelValue(summary.model) ?? cleanModelValue(matched?.model) ?? dupModel;
    const patch: Partial<SubagentRecord> & { id: string } = {
      id: targetId,
      sessionId: summary.sessionId || matched?.sessionId,
      parentSubagentId: summary.parentSubagentId ?? matched?.parentSubagentId,
      toolUseId: summary.toolUseId ?? matched?.toolUseId,
      name: summary.name,
      path: summary.path ?? matched?.path,
      role: summary.role ?? matched?.role,
      model: mergedModel,
      effort: summary.effort ?? matched?.effort ?? dupEffort,
      status,
      createdAtMs: summary.createdAtMs ?? matched?.createdAtMs,
      updatedAtMs: summary.updatedAtMs ?? matched?.updatedAtMs,
      prompt: summary.prompt ?? matched?.prompt ?? dupPrompt,
      latestActivity: summary.latestActivity ?? matched?.latestActivity ?? dupLatestActivity,
      inspectable:
        summary.inspectable ||
        matched?.inspectable ||
        duplicates.some((d) => d.inspectable) ||
        Boolean(matched?.liveItems?.length),
    };
    const mergedMap = upsertSubagent(baseMap, patch);
    const merged = mergedMap[targetId];
    if (
      duplicates.length === 0 &&
      matched &&
      matched.id === merged.id &&
      matched.name === merged.name &&
      matched.status === merged.status &&
      matched.inspectable === merged.inspectable &&
      matched.sessionId === merged.sessionId &&
      matched.parentSubagentId === merged.parentSubagentId &&
      matched.toolUseId === merged.toolUseId &&
      matched.path === merged.path &&
      matched.role === merged.role &&
      matched.model === merged.model &&
      matched.effort === merged.effort &&
      matched.createdAtMs === merged.createdAtMs &&
      matched.updatedAtMs === merged.updatedAtMs &&
      matched.prompt === merged.prompt &&
      matched.summary === merged.summary &&
      matched.latestActivity === merged.latestActivity
    ) {
      continue;
    }
    next = mergedMap;
  }
  return next ?? existing ?? {};
}

export function settleRunningSubagents(
  map: Record<string, SubagentRecord> | undefined,
  status: "interrupted" | "completed" | "failed" = "interrupted",
  now?: number,
): Record<string, SubagentRecord> | undefined {
  if (!map) return map;
  let changed = false;
  const next: Record<string, SubagentRecord> = {};
  for (const [id, record] of Object.entries(map)) {
    if (record.status === "running") {
      changed = true;
      next[id] = {
        ...record,
        status,
        ...(now !== undefined && (record.source || record.updatedAtMs === undefined) ? { updatedAtMs: now } : {}),
      };
    } else {
      next[id] = record;
    }
  }
  return changed ? next : map;
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

function nonEmptyId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256 || /[\s"'<>]/.test(trimmed)) return undefined;
  return trimmed;
}

function collectRawOutputTexts(rawOutput: unknown, outObj: Record<string, unknown> | null): string[] {
  const texts: string[] = [];
  if (typeof rawOutput === "string") {
    texts.push(rawOutput);
    return texts;
  }
  if (!outObj) return texts;
  for (const key of ["output", "result", "text", "message", "response", "content", "combinedOutput", "stdout"]) {
    const val = outObj[key];
    if (typeof val === "string" && val.trim()) {
      texts.push(val);
    } else if (val && typeof val === "object") {
      try {
        texts.push(JSON.stringify(val));
      } catch {
        // ignore cyclic values
      }
    }
  }
  return texts;
}

export function extractChildSessionId(
  toolName: string,
  input: Record<string, unknown>,
  rawOutput?: unknown,
): string | undefined {
  const outObj = asObject(rawOutput);
  const rawTexts = collectRawOutputTexts(rawOutput, outObj);

  if (toolName === "invoke_subagent") {
    const nestedSubagent = asObject(outObj?.subagent) ?? asObject(outObj?.data);
    const direct =
      nonEmptyId(outObj?.conversationId) ??
      nonEmptyId(outObj?.conversation_id) ??
      nonEmptyId(outObj?.sessionId) ??
      nonEmptyId(outObj?.session_id) ??
      nonEmptyId(nestedSubagent?.conversationId) ??
      nonEmptyId(nestedSubagent?.conversation_id) ??
      nonEmptyId(input.conversationId) ??
      nonEmptyId(input.conversation_id);
    if (direct) return direct;
    for (const rawText of rawTexts) {
      const m = /(?:conversationId|conversation_id|sessionId|session_id)["']?\s*[:=]\s*["']?([A-Za-z0-9_.:-]+)/.exec(rawText);
      if (m?.[1]) return m[1];
    }
    return undefined;
  }

  if (toolName === "task") {
    const direct =
      nonEmptyId(outObj?.sessionId) ??
      nonEmptyId(outObj?.session_id) ??
      nonEmptyId(outObj?.task_id) ??
      nonEmptyId(outObj?.taskId) ??
      nonEmptyId(input.sessionId) ??
      nonEmptyId(input.session_id) ??
      nonEmptyId(input.task_id) ??
      nonEmptyId(input.taskId);
    if (direct) return direct;
    for (const rawText of rawTexts) {
      const m = /(?:task_id|taskId|session_id|sessionId)["']?\s*[:=]\s*["']?([A-Za-z0-9_.:-]+)/.exec(rawText);
      if (m?.[1]) return m[1];
    }
    return undefined;
  }

  if (toolName === "Agent" || toolName === "Task") {
    const raw =
      nonEmptyId(outObj?.agentId) ??
      nonEmptyId(outObj?.agent_id) ??
      nonEmptyId(input.resume);
    if (raw) return raw.replace(/^agent-/, "");
    for (const rawText of rawTexts) {
      const m = /agentId["']?\s*[:=]\s*["']?([A-Za-z0-9_-]+)/.exec(rawText);
      if (m?.[1]) return m[1].replace(/^agent-/, "");
    }
  }

  return undefined;
}

export function findSubagentBySessionId(
  map: Record<string, SubagentRecord> | undefined,
  sessionId: string,
): SubagentRecord | undefined {
  if (!map || !sessionId) return undefined;
  if (map[sessionId]) return map[sessionId];
  return Object.values(map).find((item) => !item.source && item.sessionId === sessionId);
}

function effortLabel(effort: string): string | undefined {
  switch (effort) {
    case "low": return msg("低");
    case "medium": return msg("中");
    case "high": return msg("高");
    case "xhigh": return msg("超高");
    case "max": return msg("最大");
    case "ultra": return msg("极高");
    default: return undefined;
  }
}

export function formatSubagentModelName(model?: string): string {
  const clean = cleanModelValue(model);
  if (!clean) return "";
  const orch = /^gemini-pro-orchestrator-(helium|hydrogen|neon|carbon)$/i.exec(clean);
  if (orch) {
    const family = orch[1][0].toUpperCase() + orch[1].slice(1).toLowerCase();
    return `Orchestrator (${family})`;
  }
  if (/^gemini-(?:4-)?(?:helium|hydrogen|neon|carbon)$/i.test(clean)) {
    return clean.split("-").map(part => part[0].toUpperCase() + part.slice(1).toLowerCase()).join(" ");
  }
  if (/^gpt-/i.test(clean)) {
    const parts = clean.split("-");
    return parts
      .map((part, idx) => {
        if (idx === 0) return "GPT";
        if (idx === 1 && /^\d/.test(part)) return part;
        return part.charAt(0).toUpperCase() + part.slice(1);
      })
      .join("-")
      .replace(/^(GPT-[0-9.]+)-/, "$1 ");
  }
  return clean;
}

export function formatSubagentEffort(effort?: string): string {
  const clean = effort?.trim();
  if (!clean) return "";
  return effortLabel(clean.toLowerCase()) ?? clean;
}

export function formatSubagentModelEffort(model?: string, effort?: string): string {
  const cleanModel = cleanModelValue(model);
  let resolvedModel = cleanModel;
  let resolvedEffort = effort?.trim() || undefined;
  if (resolvedModel && /^gemini-/i.test(resolvedModel)) {
    if (resolvedEffort && resolvedModel.toLowerCase().endsWith(`-${resolvedEffort.toLowerCase()}`)) {
      resolvedModel = resolvedModel.slice(0, -resolvedEffort.length - 1);
    } else if (!resolvedEffort) {
      const suffix = /-(low|medium|high|xhigh|max|ultra)$/i.exec(resolvedModel);
      if (suffix) {
        resolvedModel = resolvedModel.slice(0, -suffix[0].length);
        resolvedEffort = suffix[1].toLowerCase();
      }
    }
  }
  const parts = [formatSubagentModelName(resolvedModel), formatSubagentEffort(resolvedEffort)].filter(Boolean);
  return parts.join(" · ");
}

function positiveMs(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function latestSubagentEventTimestampMs(
  events: readonly SubagentTimelineEvent[] | undefined,
  kinds: readonly SubagentLifecycleKind[],
): number | undefined {
  if (!events?.length) return undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (!kinds.includes(ev.kind)) continue;
    const ts = positiveMs(ev.timestampMs);
    if (ts !== undefined) return ts;
  }
  return undefined;
}

export function computeSubagentDurationMs(opts: {
  isRunning: boolean;
  nowMs: number;
  loadedDurationMs?: number | null;
  activeStartedAtMs?: number | null;
  record?: Pick<SubagentRecord, "createdAtMs" | "updatedAtMs" | "events">;
  items?: readonly Item[];
}): number | undefined {
  const { isRunning, nowMs, record, items } = opts;
  const loadedCompleted = positiveMs(opts.loadedDurationMs);
  let turnEndSum = 0;
  if (items) {
    for (const item of items) {
      if (item.kind === "turn_end" && item.durationMs > 0) turnEndSum += item.durationMs;
    }
  }

  if (isRunning) {
    const completedBase = loadedCompleted ?? (turnEndSum > 0 ? turnEndSum : 0);
    const activeStart =
      positiveMs(opts.activeStartedAtMs) ??
      (completedBase > 0
        ? latestSubagentEventTimestampMs(record?.events, ["interacted"])
        : positiveMs(record?.createdAtMs) ??
          latestSubagentEventTimestampMs(record?.events, ["interacted", "started"]));
    if (activeStart !== undefined) {
      return completedBase + Math.max(0, nowMs - activeStart);
    }
    if (completedBase > 0) return completedBase;
    if (
      record?.createdAtMs !== undefined &&
      record?.updatedAtMs !== undefined &&
      record.updatedAtMs > record.createdAtMs
    ) {
      return record.updatedAtMs - record.createdAtMs;
    }
    return undefined;
  }

  if (loadedCompleted !== undefined) {
    return loadedCompleted;
  }
  if (
    record?.createdAtMs !== undefined &&
    record?.updatedAtMs !== undefined &&
    record.updatedAtMs > record.createdAtMs
  ) {
    return record.updatedAtMs - record.createdAtMs;
  }
  return turnEndSum > 0 ? turnEndSum : undefined;
}

export function formatSubagentDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m ${secs}s`;
}

export function subagentStatusLabel(status: SubagentStatus): string {
  switch (status) {
    case "running":
      return msg("工作中");
    case "waiting":
      return msg("等待消息");
    case "completed":
      return msg("已完成");
    case "interrupted":
      return msg("已中断");
    case "failed":
      return msg("执行失败");
  }
}
