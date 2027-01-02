import type { UiMode } from "./bridge/types";
import type { MisfirePolicy, OverlapPolicy } from "./cloud/types";
import type { AttachmentItem } from "./chat/composer-model";
import { ACP_TURBO_MODE, hasCapability, isHarnessId, type HarnessId } from "./harness";
import { msg } from "./locale";

export type ScheduleRule =
  | { frequency: "once"; at: number; timezone?: string; misfirePolicy?: MisfirePolicy; overlapPolicy?: OverlapPolicy }
  | { frequency: "daily"; time: string; timezone?: string; misfirePolicy?: MisfirePolicy; overlapPolicy?: OverlapPolicy }
  | { frequency: "weekly"; time: string; weekdays: number[]; timezone?: string; misfirePolicy?: MisfirePolicy; overlapPolicy?: OverlapPolicy }
  | { frequency: "monthly"; time: string; day: number; timezone?: string; misfirePolicy?: MisfirePolicy; overlapPolicy?: OverlapPolicy };

export interface ScheduleRuntime {
  harness: HarnessId;
  mode: UiMode;
  model: string | null;
  effort: string | null;
  acpConfig: Record<string, string>;
}

type SchedulePermissions = Pick<ScheduleRuntime, "harness" | "mode" | "acpConfig">;

export function unrestrictedSchedule(runtime: SchedulePermissions): boolean {
  const values = Object.values(runtime.acpConfig);
  return runtime.mode === "bypass" ||
    (runtime.harness === "codex" && runtime.acpConfig.mode === "full") ||
    (runtime.harness === "kimi" && runtime.acpConfig.mode === "auto") ||
    (runtime.harness === "antigravity" && values.includes("bypass-permissions")) ||
    values.includes(ACP_TURBO_MODE);
}

// Compare permission choices only. A model or effort change needs no new consent.
export function schedulePermissionsMatch(
  saved: ScheduleRuntime,
  { harness, mode, modeId, permission }: { harness: HarnessId; mode: UiMode; modeId: string; permission?: string },
): boolean {
  if (saved.harness !== harness) return false;
  if (harness === "claude") return mode === saved.mode;
  const expected = saved.acpConfig[modeId] ?? saved.acpConfig.mode ?? (harness === "codex" ? "review" : "");
  if (expected) return permission === expected;
  // A plan following CLI defaults never grants unattended full access.
  return !unrestrictedSchedule({ harness, mode: "default", acpConfig: { mode: permission ?? "" } });
}

export interface ScheduleTarget {
  kind: "session";
  sessionId: string;
  tabId?: string;
  title?: string;
}

export interface ScheduleInput {
  title: string;
  message: string;
  attachments?: AttachmentItem[];
  cwd: string;
  runtime: ScheduleRuntime;
  rule: ScheduleRule;
  target?: ScheduleTarget;
}

export interface ScheduleRun {
  id?: string;
  at: number;
  tabId: string;
  cwd: string;
  harness: HarnessId;
  sessionId?: string;
  status: "running" | "completed" | "failed" | "interrupted";
  error?: string;
  issue?: "attachment" | "uncertain";
}

export interface ScheduledMessage extends ScheduleInput {
  id: string;
  // Only an explicit save may opt a plan into unattended Antigravity sends.
  antigravityAutoSend?: true;
  status: "active" | "paused" | "completed";
  // The last activation or claimed occurrence. Calculate recurring times in
  // the current local time zone, including after a restart or clock change.
  cursor: number;
  runs: ScheduleRun[];
}

export const WEEKDAYS = [1, 2, 3, 4, 5, 6, 0];

export function dateInput(date: Date): string {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
}

export function timeInput(date: Date): string {
  return [date.getHours(), date.getMinutes()].map(n => String(n).padStart(2, "0")).join(":");
}

export function localTime(date: string, time: string): number {
  const value = new Date(`${date}T${time}:00`);
  // Reject invalid dates and times in a spring-forward gap for one-off sends.
  return dateInput(value) === date && timeInput(value) === time ? value.getTime() : NaN;
}

function timestamp(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= 8.64e15;
}

export function validRule(rule: ScheduleRule): boolean {
  if (!rule) return false;
  if (rule.frequency === "once") return timestamp(rule.at);
  if (typeof rule.time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(rule.time)) return false;
  switch (rule.frequency) {
    case "daily": return true;
    case "weekly": return Array.isArray(rule.weekdays) && rule.weekdays.length > 0 &&
      rule.weekdays.every(day => WEEKDAYS.includes(day));
    case "monthly": return Number.isInteger(rule.day) && rule.day >= 1 && rule.day <= 31;
    default: return false;
  }
}

/** First occurrence strictly after the cursor. Calendar arithmetic keeps the
 * chosen wall time across DST and never lets a short month shift the next one. */
export function nextOccurrence(rule: ScheduleRule, after: number): number | null {
  if (!validRule(rule) || !timestamp(after)) return null;
  if (rule.frequency === "once") return rule.at > after ? rule.at : null;
  const [hour, minute] = rule.time.split(":").map(Number);
  const now = new Date(after);
  const year = now.getFullYear();
  const month = now.getMonth();
  if (rule.frequency === "monthly") {
    for (const m of [month, month + 1]) {
      const day = Math.min(rule.day, new Date(year, m + 1, 0).getDate());
      const candidate = new Date(year, m, day, hour, minute).getTime();
      if (candidate > after) return candidate;
    }
  } else {
    for (let delta = 0; delta <= 7; delta++) {
      const candidate = new Date(year, month, now.getDate() + delta, hour, minute);
      if (rule.frequency === "weekly" && !rule.weekdays.includes(candidate.getDay())) continue;
      if (candidate.getTime() > after) return candidate.getTime();
    }
  }
  return null;
}

export function dueAt(plan: ScheduledMessage): number | null {
  return plan.status === "active" ? nextOccurrence(plan.rule, plan.cursor) : null;
}

export function supportsScheduling(harness: unknown): harness is HarnessId {
  return isHarnessId(harness);
}

/**
 * Antigravity is strictly user-initiated and forbidden in unattended remote
 * background workflows or automated commit-message generation (AGENTS.md §4.7).
 */
export function supportsRemoteBackgroundWorkflow(harness: unknown): harness is Exclude<HarnessId, "antigravity"> {
  return isHarnessId(harness) && harness !== "antigravity";
}

export function isRemoteWorkflowRuntimeAllowed(runtime: Pick<ScheduleRuntime, "harness" | "mode" | "acpConfig">): boolean {
  if (!supportsRemoteBackgroundWorkflow(runtime.harness)) return false;
  if (unrestrictedSchedule(runtime)) return false;
  return true;
}

function validAttachment(item: AttachmentItem): boolean {
  return !!item && typeof item.id === "string" && !!item.id && typeof item.name === "string" &&
    Number.isSafeInteger(item.index) && item.index > 0 &&
    (item.path === undefined || (typeof item.path === "string" && item.path.startsWith("/") && !item.path.includes("\0"))) &&
    (item.kind === "image" ? typeof item.mediaType === "string" && /^image\/[\w.+-]+$/.test(item.mediaType)
      : !!item.path && ["code", "file", "doc", "video"].includes(item.kind));
}

export function scheduleAttachmentIssue(harness: HarnessId, items: AttachmentItem[] = []): string | undefined {
  for (const item of items) {
    if (item.kind === "image") {
      if (!hasCapability(harness, "chat.images")) return msg("此运行环境不支持图片");
      if (typeof item.data !== "string" || !item.data || !item.mediaType) return msg("无法读取图片：{name}", { name: item.name });
    } else {
      if (!hasCapability(harness, "chat.files")) return msg("此运行环境不支持文件引用");
      if (!item.path) return msg("请选择带本地路径的文件");
    }
  }
}

export function isSessionSchedule<T extends Pick<ScheduleInput, "target">>(
  input: T,
): input is T & { target: ScheduleTarget } {
  return input.target?.kind === "session";
}

export function validTarget(target: unknown): target is ScheduleTarget {
  if (!target || typeof target !== "object" || Array.isArray(target)) return false;
  const candidate = target as Partial<ScheduleTarget>;
  if (candidate.kind !== "session") return false;
  if (typeof candidate.sessionId !== "string" || !candidate.sessionId.trim()) return false;
  if (
    candidate.tabId !== undefined &&
    (typeof candidate.tabId !== "string" || !candidate.tabId.trim() || candidate.tabId === "__welcome__")
  ) {
    return false;
  }
  if (candidate.title !== undefined && typeof candidate.title !== "string") return false;
  return true;
}

export function validInput(input: ScheduleInput): boolean {
  const runtime = input?.runtime;
  return !!runtime && supportsScheduling(runtime.harness) &&
    ["default", "acceptEdits", "plan", "auto", "bypass"].includes(runtime.mode) &&
    (runtime.model === null || typeof runtime.model === "string") &&
    (runtime.effort === null || typeof runtime.effort === "string") &&
    !!runtime.acpConfig && typeof runtime.acpConfig === "object" && !Array.isArray(runtime.acpConfig) &&
    Object.values(runtime.acpConfig).every(value => typeof value === "string") &&
    typeof input.title === "string" && !!input.title.trim() &&
    (input.attachments === undefined || (Array.isArray(input.attachments) && input.attachments.every(validAttachment))) &&
    typeof input.message === "string" && (!!input.message.trim() || !!input.attachments?.length) &&
    !/^\/(btw|compact|usage|fork|rewind)(\s|$)/i.test(input.message.trim()) &&
    typeof input.cwd === "string" && input.cwd.startsWith("/") && !input.cwd.includes("\0") &&
    (input.target === undefined || validTarget(input.target)) &&
    validRule(input.rule);
}

export function validPlan(plan: ScheduledMessage): boolean {
  return validInput(plan) && typeof plan.id === "string" && !!plan.id &&
    (plan.runtime.harness !== "antigravity" || plan.antigravityAutoSend === true) &&
    ["active", "paused", "completed"].includes(plan.status) && timestamp(plan.cursor) &&
    (plan.status !== "active" || dueAt(plan) !== null) &&
    Array.isArray(plan.runs) && plan.runs.every(run =>
      run && (!run.id || typeof run.id === "string") && timestamp(run.at) && typeof run.tabId === "string" && typeof run.cwd === "string" &&
      supportsScheduling(run.harness) && (!run.sessionId || typeof run.sessionId === "string") &&
      (!run.error || typeof run.error === "string") &&
      (!run.issue || run.issue === "attachment" || run.issue === "uncertain") &&
      ["running", "completed", "failed", "interrupted"].includes(run.status));
}
