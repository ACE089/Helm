import { create } from "zustand";
import type { SessionEvent } from "./bridge/types";
import type { ChatState } from "./chat/types";
import { harnessLabel, isHarnessId, isPluginId, type HarnessId } from "./harness";
import { msg } from "./locale";
import { resolveTopLevelProjectCwd } from "./sidebar-order";
import { estimateUsageCost } from "./usage-pricing";

export type UsageBucket = {
  at: number;
  agent: HarnessId;
  tokens: number;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  requests?: number;
  model?: string;
  project?: string;
  costUsd?: number;
};

export type UsageHistory = { rows: UsageBucket[]; partial: boolean };
export type UsageRange = 1 | 7 | 30 | 90 | "all";
export type UsageUnit = "hour" | "day" | "week";
export type UsageDimension = "model" | "project" | "agent" | "type";
export type UsageTypeKey = "cacheRead" | "input" | "output" | "cacheWrite";
export type UsageFilter = { dim: UsageDimension; value: string } | null;

export type UsageBar = {
  from: number;
  to: number;
  tokens: number;
  requests: number;
  costUsd: number;
};

export type UsageAgent = {
  agent: HarnessId;
  tokens: number;
  requests: number;
  costUsd: number;
  unpricedTokens: number;
  days: number[];
};

export type UsageBreakdownItem = {
  key: string;
  label: string;
  tokens: number;
  requests: number;
  costUsd: number;
  unpricedTokens: number;
  share: number;
  agent?: HarnessId;
};

export type UsageSummary = {
  bars: UsageBar[];
  mean: number[];
  total: number;
  requests: number;
  costUsd: number;
  savedUsd: number;
  unpricedTokens: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheRate: number;
  hasBreakdown: boolean;
  firstAt: number | null;
  activeDays: number;
  activeHours: number;
  rangeDays: number;
  hours: number[];
  agents: UsageAgent[];
  breakdown: Record<UsageDimension, UsageBreakdownItem[]>;
  sparkTokens: number[];
  sparkRequests: number[];
  sparkCost: number[];
};

export const UNKNOWN_KEY = "__unknown__";

const STORAGE_KEY = "helm.usage.v1";
const QUARTER_MS = 900_000;
const DAY_MS = 86_400_000;
const MAX_HISTORY_YEARS = 10;
const MAX_HISTORY_DAYS = 3660;
const FINE_DAYS = 90;
const SAVE_DELAY_MS = 3000;

const quarter = (at: number) => Math.floor(at / QUARTER_MS) * QUARTER_MS;
const count = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const finitePos = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
const object = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

function cleanLabel(v: unknown, max: number): string | undefined {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  if (!trimmed || trimmed.length > max || trimmed === "<synthetic>") return undefined;
  return trimmed;
}

export function projectBasename(cwd?: string | null): string | undefined {
  if (!cwd) return undefined;
  const parts = cwd.trim().split(/[/\\]+/).filter(Boolean);
  const tail = parts[parts.length - 1];
  if (!tail || tail === "." || tail === "..") return undefined;
  return cleanLabel(tail, 64);
}

function optionalCount(v: unknown): number | null {
  return v === undefined || v === null ? 0 : count(v);
}

function positive(...parts: (number | null)[]): number | null {
  let sum = 0;
  for (const part of parts) {
    if (part === null) return null;
    sum += part;
  }
  return Number.isSafeInteger(sum) && sum > 0 ? sum : null;
}

function compactBucket(row: UsageBucket): UsageBucket {
  const out: UsageBucket = { at: row.at, agent: row.agent, tokens: row.tokens };
  if (row.input && row.input > 0) out.input = row.input;
  if (row.output && row.output > 0) out.output = row.output;
  if (row.cacheRead && row.cacheRead > 0) out.cacheRead = row.cacheRead;
  if (row.cacheWrite && row.cacheWrite > 0) out.cacheWrite = row.cacheWrite;
  if (row.requests && row.requests > 0) out.requests = row.requests;
  if (row.model) out.model = row.model;
  if (row.project) out.project = row.project;
  if (row.costUsd && row.costUsd > 0) out.costUsd = row.costUsd;
  return out;
}

function acpSelectedModel(chat: ChatState): string | undefined {
  const opt = chat.acp?.configOptions.find((o) => o.id === "model" || o.category === "model");
  return cleanLabel(opt?.currentValue, 128);
}

export function reportedTokens(agent: HarnessId, event: SessionEvent): number | null {
  if (agent === "claude") {
    if (event.kind !== "cli" || event.value.type !== "result") return null;
    const usage = object(event.value.usage);
    if (!usage) return null;
    return positive(
      count(usage.input_tokens),
      count(usage.output_tokens),
      optionalCount(usage.cache_read_input_tokens),
      optionalCount(usage.cache_creation_input_tokens),
    );
  }
  if (agent === "codex" || agent === "antigravity") {
    if (event.kind === "acp_turn_end") {
      const usage = object(event.usage);
      if (!usage) return null;
      return agent === "antigravity"
        ? positive(
            optionalCount(usage.inputTokens),
            optionalCount(usage.outputTokens),
            optionalCount(usage.cachedReadTokens),
            optionalCount(usage.cacheWriteTokens),
          )
        : positive(count(usage.inputTokens), count(usage.outputTokens));
    }
    if (agent === "codex") return null;
  }
  if (isPluginId(agent)) {
    return event.kind === "acp_turn_end" ? positive(count(object(event.usage)?.helmTurnTokens)) : null;
  }
  if (event.kind !== "acp_update") return null;
  const update = object(event.update);
  if (update?.sessionUpdate !== "token_usage") return null;
  const usage = object(update.usage);
  return usage ? positive(count(usage.totalTokens)) : null;
}

function reportedBuckets(
  agent: HarnessId,
  after: ChatState,
  event: SessionEvent,
  at: number,
  project?: string,
): UsageBucket[] {
  const tokens = reportedTokens(agent, event);
  if (tokens === null) return [];

  if (agent === "claude" && event.kind === "cli" && event.value.type === "result") {
    const modelUsage = object(event.value.modelUsage);
    const numTurns = count(event.value.num_turns);
    const reqs = numTurns && numTurns > 0 ? numTurns : 1;
    if (modelUsage) {
      const entries = Object.entries(modelUsage);
      const parsed: UsageBucket[] = [];
      for (const [modelName, raw] of entries) {
        const entry = object(raw);
        if (!entry) continue;
        const inp = optionalCount(entry.inputTokens) ?? 0;
        const out = optionalCount(entry.outputTokens) ?? 0;
        const cr = optionalCount(entry.cacheReadInputTokens) ?? 0;
        const cw = optionalCount(entry.cacheCreationInputTokens) ?? 0;
        const sum = inp + out + cr + cw;
        if (!(sum > 0) || !Number.isSafeInteger(sum)) continue;
        parsed.push(
          compactBucket({
            at,
            agent,
            tokens: sum,
            input: inp,
            output: out,
            cacheRead: cr,
            cacheWrite: cw,
            requests: parsed.length === 0 ? reqs : 0,
            model: cleanLabel(modelName, 128),
            project,
            costUsd: finitePos(entry.costUSD) ?? undefined,
          }),
        );
      }
      if (parsed.length > 0) return parsed;
    }

    const usage = object(event.value.usage);
    const inp = count(usage?.input_tokens) ?? 0;
    const out = count(usage?.output_tokens) ?? 0;
    const cr = optionalCount(usage?.cache_read_input_tokens) ?? 0;
    const cw = optionalCount(usage?.cache_creation_input_tokens) ?? 0;
    const model = cleanLabel(after.contextUsage?.model ?? after.model, 128);
    const costUsd = finitePos(event.value.total_cost_usd) ?? undefined;
    return [
      compactBucket({
        at,
        agent,
        tokens,
        input: inp,
        output: out,
        cacheRead: cr,
        cacheWrite: cw,
        requests: reqs,
        model,
        project,
        costUsd,
      }),
    ];
  }

  if ((agent === "codex" || agent === "antigravity") && event.kind === "acp_turn_end") {
    const usage = object(event.usage);
    const rawIn = count(usage?.inputTokens) ?? 0;
    const out = count(usage?.outputTokens) ?? 0;
    const cr = optionalCount(usage?.cachedReadTokens) ?? 0;
    const cw = optionalCount(usage?.cacheWriteTokens) ?? 0;
    const inp = agent === "codex" ? Math.max(0, rawIn - cr - cw) : rawIn;
    const total = agent === "antigravity" ? inp + out + cr + cw : tokens;
    const reqs = count(usage?.requests);
    const model = acpSelectedModel(after);
    return [
      compactBucket({
        at,
        agent,
        tokens: total,
        input: inp,
        output: out,
        cacheRead: cr,
        cacheWrite: cw,
        requests: reqs && reqs > 0 ? reqs : 1,
        model,
        project,
      }),
    ];
  }

  if (isPluginId(agent)) {
    return [compactBucket({ at, agent, tokens, requests: 1, model: acpSelectedModel(after), project })];
  }

  if (event.kind === "acp_update") {
    const update = object(event.update);
    const usage = object(update?.usage);
    const inp = optionalCount(usage?.input ?? usage?.inputTokens) ?? 0;
    const out = optionalCount(usage?.output ?? usage?.outputTokens) ?? 0;
    const cr = optionalCount(usage?.cacheRead ?? usage?.cachedReadTokens) ?? 0;
    const cw = optionalCount(usage?.cacheWrite ?? usage?.cacheWriteTokens) ?? 0;
    return [
      compactBucket({
        at,
        agent,
        tokens,
        input: inp,
        output: out,
        cacheRead: cr,
        cacheWrite: cw,
        requests: 1,
        model: acpSelectedModel(after),
        project,
      }),
    ];
  }

  return [compactBucket({ at, agent, tokens, requests: 1, project })];
}

export function collectUsage(
  batch: UsageBucket[],
  before: ChatState,
  after: ChatState,
  event: SessionEvent,
  now: number,
  cwd?: string | null,
  worktreeSpaces: readonly { path: string; parentCwd: string }[] = [],
) {
  if (before.acp?.replay || (before.status !== "running" && before.status !== "starting")) return;
  const agent = after.harness;
  if (!isHarnessId(agent)) return;
  if (event.kind === "acp_update") {
    if (agent === "claude" || agent === "codex" || isPluginId(agent)) return;
  } else if (after.sessionUsage.turns <= before.sessionUsage.turns) {
    return;
  }
  const project = projectBasename(cwd ? resolveTopLevelProjectCwd(cwd, worktreeSpaces) : cwd);
  const items = reportedBuckets(agent, after, event, quarter(now), project);
  for (const item of items) batch.push(item);
}

export function selectUsage(local: UsageBucket[], history: UsageBucket[]): UsageBucket[] {
  const latest = new Map<HarnessId, number>();
  for (const r of history) latest.set(r.agent, Math.max(latest.get(r.agent) ?? -Infinity, r.at));
  return [...local.filter((r) => r.at > (latest.get(r.agent) ?? -Infinity)), ...history];
}

export function overlayPluginUsage(local: UsageBucket[], history: UsageBucket[]): UsageBucket[] {
  const keys = new Set(history.map((r) => r.agent + ":" + r.at));
  return [...local.filter((r) => !keys.has(r.agent + ":" + r.at)), ...history];
}

export function filterUsageRows(rows: UsageBucket[], filter: UsageFilter): UsageBucket[] {
  if (!filter) return rows;
  if (filter.dim === "agent") return rows.filter((r) => r.agent === filter.value);
  if (filter.dim === "model") return rows.filter((r) => (r.model || UNKNOWN_KEY) === filter.value);
  if (filter.dim === "project") return rows.filter((r) => (r.project || UNKNOWN_KEY) === filter.value);
  const out: UsageBucket[] = [];
  for (const r of rows) {
    const part =
      filter.value === "cacheRead"
        ? (r.cacheRead ?? 0)
        : filter.value === "input"
          ? (r.input ?? 0)
          : filter.value === "output"
            ? (r.output ?? 0)
            : (r.cacheWrite ?? 0);
    if (!(part > 0)) continue;
    const ratio = r.tokens > 0 ? part / r.tokens : 0;
    out.push({
      ...r,
      tokens: part,
      input: filter.value === "input" ? part : 0,
      output: filter.value === "output" ? part : 0,
      cacheRead: filter.value === "cacheRead" ? part : 0,
      cacheWrite: filter.value === "cacheWrite" ? part : 0,
      costUsd: r.costUsd ? r.costUsd * ratio : undefined,
    });
  }
  return out;
}

const startOfDay = (y: number, m: number, d: number) => new Date(y, m, d).getTime();

export function localDayStart(ms: number): number {
  const date = new Date(ms);
  return startOfDay(date.getFullYear(), date.getMonth(), date.getDate());
}

export function isSameLocalDay(a: number, b: number): boolean {
  const da = new Date(a);
  const db = new Date(b);
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  );
}

export function rangeStart(now: number, range: UsageRange): number {
  if (range === "all") return 0;
  const today = new Date(now);
  return startOfDay(today.getFullYear(), today.getMonth(), today.getDate() + 1 - range);
}

function downsample(values: number[], maxBars: number): number[] {
  if (values.length <= maxBars) return values;
  const out: number[] = [];
  const step = values.length / maxBars;
  for (let i = 0; i < maxBars; i++) {
    const from = Math.floor(i * step);
    const to = Math.max(from + 1, Math.floor((i + 1) * step));
    let sum = 0;
    for (let j = from; j < to && j < values.length; j++) sum += values[j];
    out.push(sum);
  }
  return out;
}

type BreakdownAcc = {
  label: string;
  tokens: number;
  requests: number;
  costUsd: number;
  unpricedTokens: number;
  agent?: HarnessId;
};

function addAcc(
  map: Map<string, BreakdownAcc>,
  key: string,
  label: string,
  tokens: number,
  requests: number,
  costUsd: number,
  unpricedTokens: number,
  agent?: HarnessId,
) {
  let acc = map.get(key);
  if (!acc) {
    acc = { label, tokens: 0, requests: 0, costUsd: 0, unpricedTokens: 0, agent };
    map.set(key, acc);
  }
  acc.tokens += tokens;
  acc.requests += requests;
  acc.costUsd += costUsd;
  acc.unpricedTokens += unpricedTokens;
}

function finalizeBreakdown(map: Map<string, BreakdownAcc>, total: number): UsageBreakdownItem[] {
  return [...map.entries()]
    .filter(([, v]) => v.tokens > 0)
    .sort((a, b) => b[1].tokens - a[1].tokens)
    .map(([key, v]) => ({
      key,
      label: v.label,
      tokens: v.tokens,
      requests: v.requests,
      costUsd: v.costUsd,
      unpricedTokens: v.unpricedTokens,
      share: total > 0 ? v.tokens / total : 0,
      ...(v.agent ? { agent: v.agent } : {}),
    }));
}

export function summarizeUsage(
  rows: UsageBucket[],
  now: number,
  range: UsageRange,
  unit: UsageUnit,
  selectedDay?: number | null,
): UsageSummary {
  const today = new Date(now);
  const y = today.getFullYear();
  const m = today.getMonth();
  const d = today.getDate();
  const todayStart = startOfDay(y, m, d);
  const hasSelectedDay = typeof selectedDay === "number" && Number.isFinite(selectedDay);
  let anchorY = y;
  let anchorM = m;
  let anchorD = d;
  if (hasSelectedDay) {
    const picked = new Date(selectedDay);
    anchorY = picked.getFullYear();
    anchorM = picked.getMonth();
    anchorD = picked.getDate();
  }
  const end = startOfDay(anchorY, anchorM, anchorD + 1);
  let spanDays: number;
  if (hasSelectedDay) {
    spanDays = 1;
  } else if (range === "all") {
    const minAllowed = startOfDay(y - MAX_HISTORY_YEARS, m, d);
    let earliestAt = Infinity;
    for (const row of rows) {
      if (row.tokens > 0 && row.at >= minAllowed && row.at < end && row.at < earliestAt) {
        earliestAt = row.at;
      }
    }
    if (Number.isFinite(earliestAt)) {
      const earliestDate = new Date(earliestAt);
      const earliestDay = startOfDay(earliestDate.getFullYear(), earliestDate.getMonth(), earliestDate.getDate());
      const diffDays = Math.round((todayStart - earliestDay) / DAY_MS) + 1;
      spanDays = Math.max(1, Math.min(MAX_HISTORY_DAYS, diffDays));
    } else {
      spanDays = 30;
    }
  } else {
    spanDays = range;
  }
  const days: number[] = [];
  const index = new Map<string, number>();
  const keyOf = (date: Date) => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
  for (let i = 0; i < spanDays; i++) {
    const day = new Date(anchorY, anchorM, anchorD + 1 - spanDays + i);
    index.set(keyOf(day), days.length);
    days.push(day.getTime());
  }
  const start = days[0];
  const dailyTokens = new Array<number>(spanDays).fill(0);
  const dailyRequests = new Array<number>(spanDays).fill(0);
  const dailyCost = new Array<number>(spanDays).fill(0);
  const hours = new Array<number>(24).fill(0);
  const hourlyRequests = new Array<number>(24).fill(0);
  const hourlyCost = new Array<number>(24).fill(0);
  const perAgent = new Map<
    HarnessId,
    { tokens: number; requests: number; costUsd: number; unpricedTokens: number; days: number[] }
  >();
  const byModel = new Map<string, BreakdownAcc>();
  const byProject = new Map<string, BreakdownAcc>();
  const byAgent = new Map<string, BreakdownAcc>();
  const byType = new Map<string, BreakdownAcc>();

  let total = 0;
  let requests = 0;
  let costUsd = 0;
  let savedUsd = 0;
  let unpricedTokens = 0;
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let firstAt: number | null = null;

  for (const row of rows) {
    if (!(row.tokens > 0) || row.at < start || row.at >= end) continue;
    const at = new Date(row.at);
    const day = index.get(keyOf(at));
    if (day === undefined) continue;

    const est = estimateUsageCost(row);
    const req = row.requests ?? 0;
    const inp = row.input ?? 0;
    const out = row.output ?? 0;
    const cr = row.cacheRead ?? 0;
    const cw = row.cacheWrite ?? 0;

    const hour = at.getHours();
    dailyTokens[day] += row.tokens;
    dailyRequests[day] += req;
    dailyCost[day] += est.costUsd;
    hours[hour] += row.tokens;
    hourlyRequests[hour] += req;
    hourlyCost[hour] += est.costUsd;
    total += row.tokens;
    requests += req;
    costUsd += est.costUsd;
    savedUsd += est.savedUsd;
    unpricedTokens += est.unpricedTokens;
    input += inp;
    output += out;
    cacheRead += cr;
    cacheWrite += cw;
    if (firstAt === null || row.at < firstAt) firstAt = row.at;

    let agent = perAgent.get(row.agent);
    if (!agent) {
      agent = { tokens: 0, requests: 0, costUsd: 0, unpricedTokens: 0, days: new Array<number>(spanDays).fill(0) };
      perAgent.set(row.agent, agent);
    }
    agent.tokens += row.tokens;
    agent.requests += req;
    agent.costUsd += est.costUsd;
    agent.unpricedTokens += est.unpricedTokens;
    agent.days[day] += row.tokens;

    addAcc(
      byAgent,
      row.agent,
      harnessLabel(row.agent),
      row.tokens,
      req,
      est.costUsd,
      est.unpricedTokens,
      row.agent,
    );
    const modelKey = row.model || UNKNOWN_KEY;
    addAcc(
      byModel,
      modelKey,
      row.model || msg("未识别模型"),
      row.tokens,
      req,
      est.costUsd,
      est.unpricedTokens,
    );
    const projKey = row.project || UNKNOWN_KEY;
    addAcc(
      byProject,
      projKey,
      row.project || msg("未归类项目"),
      row.tokens,
      req,
      est.costUsd,
      est.unpricedTokens,
    );

    const partsSum = inp + out + cr + cw;
    if (partsSum > 0) {
      if (cr > 0) addAcc(byType, "cacheRead", msg("缓存读取"), cr, req, estimateUsageCost({ model: row.model, tokens: cr, cacheRead: cr }).costUsd, est.unpricedTokens ? cr : 0);
      if (inp > 0) addAcc(byType, "input", msg("普通输入"), inp, req, estimateUsageCost({ model: row.model, tokens: inp, input: inp }).costUsd, est.unpricedTokens ? inp : 0);
      if (out > 0) addAcc(byType, "output", msg("输出"), out, req, estimateUsageCost({ model: row.model, tokens: out, output: out }).costUsd, est.unpricedTokens ? out : 0);
      if (cw > 0) addAcc(byType, "cacheWrite", msg("缓存写入"), cw, req, estimateUsageCost({ model: row.model, tokens: cw, cacheWrite: cw }).costUsd, est.unpricedTokens ? cw : 0);
    }
  }

  const bars: UsageBar[] = [];
  if (unit === "hour") {
    for (let h = 0; h < 24; h++) {
      const from = new Date(anchorY, anchorM, anchorD, h).getTime();
      const to = new Date(anchorY, anchorM, anchorD, h + 1).getTime() - 1;
      bars.push({ from, to, tokens: hours[h], requests: hourlyRequests[h], costUsd: hourlyCost[h] });
    }
  } else if (unit === "day") {
    days.forEach((from, i) =>
      bars.push({ from, to: from, tokens: dailyTokens[i], requests: dailyRequests[i], costUsd: dailyCost[i] }),
    );
  } else {
    let weekKey = "";
    days.forEach((from, i) => {
      const date = new Date(from);
      const monday = keyOf(new Date(date.getFullYear(), date.getMonth(), date.getDate() - ((date.getDay() + 6) % 7)));
      const last = bars[bars.length - 1];
      if (monday === weekKey && last) {
        last.to = from;
        last.tokens += dailyTokens[i];
        last.requests += dailyRequests[i];
        last.costUsd += dailyCost[i];
      } else {
        weekKey = monday;
        bars.push({ from, to: from, tokens: dailyTokens[i], requests: dailyRequests[i], costUsd: dailyCost[i] });
      }
    });
  }

  const window = unit === "day" ? 7 : 3;
  const mean = bars.map((_, i) => {
    const slice = bars.slice(Math.max(0, i - window + 1), i + 1);
    return slice.reduce((sum, bar) => sum + bar.tokens, 0) / slice.length;
  });

  const agents = [...perAgent.entries()]
    .map(([agent, v]) => ({ agent, ...v }))
    .filter((a) => a.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens);

  const knownParts = input + output + cacheRead + cacheWrite;
  const typeTotal = knownParts > 0 ? knownParts : total;

  return {
    bars,
    mean,
    total,
    requests,
    costUsd,
    savedUsd,
    unpricedTokens,
    input,
    output,
    cacheRead,
    cacheWrite,
    cacheRate: knownParts > 0 ? Math.min(1, cacheRead / knownParts) : 0,
    hasBreakdown: knownParts > 0,
    firstAt,
    activeDays: dailyTokens.filter((v) => v > 0).length,
    activeHours: hours.filter((v) => v > 0).length,
    rangeDays: spanDays,
    hours,
    agents,
    breakdown: {
      model: finalizeBreakdown(byModel, total),
      project: finalizeBreakdown(byProject, total),
      agent: finalizeBreakdown(byAgent, total),
      type: finalizeBreakdown(byType, typeTotal),
    },
    sparkTokens: unit === "hour" || spanDays === 1 ? hours.slice() : downsample(dailyTokens, 24),
    sparkRequests: unit === "hour" || spanDays === 1 ? hourlyRequests : downsample(dailyRequests, 24),
    sparkCost: unit === "hour" || spanDays === 1 ? hourlyCost : downsample(dailyCost, 24),
  };
}

export type UsageDay = { from: number; to: number; tokens: number; requests: number; costUsd: number };

export function usageCalendar(rows: UsageBucket[], now: number): UsageDay[] {
  const today = new Date(now);
  const y = today.getFullYear();
  const m = today.getMonth();
  const d = today.getDate();
  const first = -(((today.getDay() + 6) % 7) + 52 * 7);
  const keyOf = (date: Date) => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
  const days: UsageDay[] = [];
  const index = new Map<string, number>();
  for (let offset = first; offset <= 0; offset++) {
    const day = new Date(y, m, d + offset);
    index.set(keyOf(day), days.length);
    days.push({ from: day.getTime(), to: day.getTime(), tokens: 0, requests: 0, costUsd: 0 });
  }
  const end = startOfDay(y, m, d + 1);
  for (const row of rows) {
    if (!(row.tokens > 0) || row.at < days[0].from || row.at >= end) continue;
    const i = index.get(keyOf(new Date(row.at)));
    if (i !== undefined) {
      days[i].tokens += row.tokens;
      days[i].requests += row.requests ?? 0;
      days[i].costUsd += estimateUsageCost(row).costUsd;
    }
  }
  return days;
}

export function calendarStats(days: UsageDay[]) {
  let active = 0;
  let longest = 0;
  let run = 0;
  for (const day of days) {
    run = day.tokens > 0 ? run + 1 : 0;
    if (day.tokens > 0) active++;
    longest = Math.max(longest, run);
  }
  return { active, longest, current: run };
}

type UsageStore = { rows: UsageBucket[]; storageError: boolean };

function restore(): UsageBucket[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    const rows: UsageBucket[] = [];
    for (const item of parsed) {
      const row = object(item);
      if (!row || !isHarnessId(row.agent)) continue;
      const at = count(row.at);
      const tokens = count(row.tokens);
      if (at === null || tokens === null || tokens <= 0) continue;
      rows.push(
        compactBucket({
          at: quarter(at),
          agent: row.agent,
          tokens,
          input: count(row.input) ?? undefined,
          output: count(row.output) ?? undefined,
          cacheRead: count(row.cacheRead) ?? undefined,
          cacheWrite: count(row.cacheWrite) ?? undefined,
          requests: count(row.requests) ?? undefined,
          model: cleanLabel(row.model, 128),
          project: cleanLabel(row.project, 64),
          costUsd: finitePos(row.costUsd) ?? undefined,
        }),
      );
    }
    return prune(rows, Date.now());
  } catch {
    return [];
  }
}

function prune(rows: UsageBucket[], now: number): UsageBucket[] {
  const fine = rangeStart(now, FINE_DAYS);
  if (!rows.some((r) => r.at < fine)) return rows;
  const old = rows.filter((r) => r.at < fine).map((r) => {
    const d = new Date(r.at);
    return { ...r, at: startOfDay(d.getFullYear(), d.getMonth(), d.getDate()) };
  });
  return merge([], old).concat(rows.filter((r) => r.at >= fine));
}

function merge(rows: UsageBucket[], batch: UsageBucket[]): UsageBucket[] {
  const map = new Map<string, UsageBucket>();
  for (const row of [...rows, ...batch]) {
    const key = `${row.at}:${row.agent}:${row.model ?? ""}:${row.project ?? ""}`;
    const prev = map.get(key);
    const tokens = (prev?.tokens ?? 0) + row.tokens;
    if (!Number.isSafeInteger(tokens) || tokens <= 0) continue;
    const sumOpt = (a?: number, b?: number) => {
      const s = (a ?? 0) + (b ?? 0);
      return Number.isSafeInteger(s) && s > 0 ? s : undefined;
    };
    const cost = (prev?.costUsd ?? 0) + (row.costUsd ?? 0);
    map.set(
      key,
      compactBucket({
        at: row.at,
        agent: row.agent,
        tokens,
        input: sumOpt(prev?.input, row.input),
        output: sumOpt(prev?.output, row.output),
        cacheRead: sumOpt(prev?.cacheRead, row.cacheRead),
        cacheWrite: sumOpt(prev?.cacheWrite, row.cacheWrite),
        requests: sumOpt(prev?.requests, row.requests),
        model: row.model,
        project: row.project,
        costUsd: Number.isFinite(cost) && cost > 0 ? cost : undefined,
      }),
    );
  }
  return [...map.values()].sort((a, b) => a.at - b.at);
}

export const useUsage = create<UsageStore>(() => ({ rows: restore(), storageError: false }));

let saveTimer: ReturnType<typeof setTimeout> | undefined;

function save() {
  saveTimer = undefined;
  try {
    const rows = prune(useUsage.getState().rows, Date.now());
    localStorage.setItem(STORAGE_KEY, JSON.stringify(rows.map(compactBucket)));
    if (useUsage.getState().storageError) useUsage.setState({ storageError: false });
  } catch {
    useUsage.setState({ storageError: true });
  }
}

export function recordUsage(batch: UsageBucket[]) {
  const now = Date.now();
  useUsage.setState((s) => ({ rows: prune(merge(s.rows, batch), now) }));
  saveTimer ??= setTimeout(save, SAVE_DELAY_MS);
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => {
    if (saveTimer) {
      clearTimeout(saveTimer);
      save();
    }
  });
}
