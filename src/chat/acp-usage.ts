import type { HarnessUsage } from "../bridge/types";
import type { HarnessId } from "../harness";
import { msg } from "../locale";
import type { Item, QuotaInfoGroup, RateLimitWindow } from "./types";

type UsageGroup = HarnessUsage["groups"][number];
type UsageBucket = UsageGroup["buckets"][number];

export interface ParsedAcpUsage {
  contextUsage?: { used: number; size: number };
  sessionUsage?: {
    inputTokens: number;
    cacheTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
  usage?: HarnessUsage;
}

export function formatQuotaDurationMinutes(minutes: number, tag?: string): string | null {
  if (!Number.isFinite(minutes) || minutes <= 0) return null;
  const total = Math.round(minutes);
  if (total === 300) return msg("5 小时额度", undefined, tag);
  if (total === 10080) return msg("每周额度", undefined, tag);
  if (total === 1440) return msg("每日额度", undefined, tag);
  if (total > 1440 && total % 10080 === 0) {
    return msg("{weeks} 周额度", { weeks: total / 10080 }, tag);
  }
  if (total > 1440 && total % 1440 === 0) {
    return msg("{days} 天额度", { days: total / 1440 }, tag);
  }
  if (total > 1440) {
    const days = Math.floor(total / 1440);
    const hours = Math.floor((total % 1440) / 60);
    const remMins = total % 60;
    if (hours > 0) return msg("{days} 天 {hours} 小时额度", { days, hours }, tag);
    if (remMins > 0) return msg("{days} 天 {minutes} 分钟额度", { days, minutes: remMins }, tag);
    return msg("{days} 天额度", { days }, tag);
  }
  if (total >= 60) {
    const hours = Math.floor(total / 60);
    const remMins = total % 60;
    if (remMins === 0) return msg("{hours} 小时额度", { hours }, tag);
    return msg("{hours} 小时 {minutes} 分钟额度", { hours, minutes: remMins }, tag);
  }
  return msg("{minutes} 分钟额度", { minutes: total }, tag);
}

export function normalizeQuotaWindowLabel(label: string, tag?: string): string {
  const trimmed = label.trim();
  const minsMatch =
    trimmed.match(/^(\d+)\s*分钟额度$/) ?? trimmed.match(/^(\d+)-minute quota$/i);
  if (minsMatch) {
    const mins = Number.parseInt(minsMatch[1], 10);
    if (Number.isFinite(mins) && mins >= 60) {
      return formatQuotaDurationMinutes(mins, tag) ?? trimmed;
    }
  }
  if (trimmed === "primary") return msg("主要额度", undefined, tag);
  if (trimmed === "secondary") return msg("次要额度", undefined, tag);
  return label;
}

export function formatQuotaBucketLabel(bucket: UsageBucket, tag?: string): string {
  if (bucket.window === "weekly") return msg("每周额度", undefined, tag);
  if (bucket.window === "5h") return msg("5 小时额度", undefined, tag);
  if (bucket.window === "primary") return msg("主要额度", undefined, tag);
  if (bucket.window === "secondary") return msg("次要额度", undefined, tag);
  if (bucket.window?.startsWith("mins:")) {
    const mins = Number.parseInt(bucket.window.slice("mins:".length), 10);
    const formatted = formatQuotaDurationMinutes(mins, tag);
    if (formatted) return formatted;
  }
  return normalizeQuotaWindowLabel(bucket.name, tag);
}

export function harnessUsageToInfoGroups(usage: HarnessUsage): QuotaInfoGroup[] {
  const out: QuotaInfoGroup[] = [];
  for (const group of usage.groups) {
    if (group.buckets.length > 0) continue;
    const name = group.name.trim();
    if (!name) continue;
    out.push({
      name,
      description: group.description?.trim() ?? "",
    });
  }
  return out;
}

export function harnessUsageToWindows(
  harness: HarnessId,
  usage: HarnessUsage,
  now: number,
): RateLimitWindow[] {
  return usage.groups.flatMap((group) =>
    group.buckets.map((bucket): RateLimitWindow => {
      let reset = 0;
      if (bucket.resetTime) {
        if (harness === "codex") {
          const raw = Number(bucket.resetTime);
          if (Number.isFinite(raw) && raw > 0) {
            reset = raw >= 1e11 ? raw : raw * 1000;
          }
        } else {
          const parsed = Date.parse(bucket.resetTime);
          if (Number.isFinite(parsed) && parsed > 0) reset = parsed;
        }
      }
      return {
        key: bucket.id,
        ...(bucket.window ? { window: bucket.window } : {}),
        group: group.name,
        label: formatQuotaBucketLabel(bucket),
        usedPercent: Math.max(0, Math.min(100, (1 - bucket.remainingFraction) * 100)),
        ...(reset > 0 ? { resetsAtMs: reset } : {}),
        updatedAtMs: now,
      };
    }),
  );
}

function parseIntTokens(raw: string): number | null {
  const cleaned = raw.replace(/,/g, "").trim();
  if (!/^\d+$/.test(cleaned)) return null;
  const value = Number.parseInt(cleaned, 10);
  return Number.isSafeInteger(value) ? value : null;
}

function slugifyUsageKey(input: string): string {
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "quota";
}

function inferUsageWindow(label: string): string | undefined {
  const lower = label.toLowerCase();
  if (lower.includes("weekly") || lower.includes("7d") || lower.includes("week")) return "weekly";
  if (
    lower.includes("five hour") ||
    lower.includes("5 hour") ||
    lower.includes("5-hour") ||
    lower.includes("5h")
  ) {
    return "5h";
  }
  return undefined;
}

function normalizeAcpResetTime(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const isoMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})T/);
  if (isoMatch) {
    const year = Number.parseInt(isoMatch[1], 10);
    return year <= 1970 ? undefined : trimmed;
  }
  const localMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})(?::(\d{2}))?(?:\s+(\S+))?$/);
  if (!localMatch) return undefined;
  const [, date, hm, sec = "00", tz] = localMatch;
  const year = Number.parseInt(date.slice(0, 4), 10);
  if (year <= 1970) return undefined;
  if (tz && /^(?:UTC|GMT|Z)$/i.test(tz)) {
    return `${date}T${hm}:${sec}Z`;
  }
  // Omit ambiguous local zone abbreviations (e.g. CST) so Date.parse uses OS local time.
  return `${date}T${hm}:${sec}`;
}

export function parseAcpUsageMarkdown(report: string): ParsedAcpUsage {
  const result: ParsedAcpUsage = {};
  const groups: UsageGroup[] = [];
  let currentGroup: UsageGroup | null = null;
  let currentNotes: string[] = [];

  const finalizeCurrentGroup = () => {
    if (!currentGroup) return;
    if (currentGroup.buckets.length > 0) {
      groups.push(currentGroup);
    } else {
      if (currentNotes.length > 0) {
        const joined = currentNotes.join("\n");
        currentGroup.description = currentGroup.description
          ? `${currentGroup.description}\n${joined}`
          : joined;
      }
      if (currentGroup.description?.trim()) {
        groups.push(currentGroup);
      }
    }
    currentGroup = null;
    currentNotes = [];
  };

  for (const rawLine of report.split(/\r?\n/)) {
    const trimmedEnd = rawLine.trimEnd();
    const trimmed = trimmedEnd.trimStart();
    if (!trimmed) continue;
    const indent = trimmedEnd.length - trimmed.length;

    const contextMatch = trimmed.match(/^-\s*Context:\s*([\d,]+)\s*\/\s*([\d,]+)\s*tokens\b/i);
    if (contextMatch) {
      const used = parseIntTokens(contextMatch[1]);
      const size = parseIntTokens(contextMatch[2]);
      if (used !== null && size !== null && size > 0) {
        result.contextUsage = { used, size };
      }
      continue;
    }

    const totalMatch = trimmed.match(/^-\s*Total tokens:\s*([\d,]+)(?:\s*\((.+)\))?/i);
    if (totalMatch) {
      const totalTokens = parseIntTokens(totalMatch[1]);
      if (totalTokens !== null) {
        let inputTokens = 0;
        let cacheTokens = 0;
        let outputTokens = 0;
        let standaloneThinking = 0;
        let hasBreakdown = false;
        const breakdown = totalMatch[2];
        if (breakdown) {
          for (const kv of breakdown.matchAll(/\b(input|cached read|cached write|cache|output|thinking):\s*([\d,]+)/gi)) {
            const key = kv[1].trim().toLowerCase();
            const val = parseIntTokens(kv[2]);
            if (val === null) continue;
            if (key === "input") {
              inputTokens += val;
              hasBreakdown = true;
            } else if (key === "cached read" || key === "cached write" || key === "cache") {
              cacheTokens += val;
              hasBreakdown = true;
            } else if (key === "output") {
              outputTokens += val;
              hasBreakdown = true;
            } else if (key === "thinking") {
              standaloneThinking += val;
              hasBreakdown = true;
            }
          }
        }
        if (outputTokens === 0 && standaloneThinking > 0) {
          outputTokens = standaloneThinking;
        }
        if (!hasBreakdown && totalTokens > 0) {
          inputTokens = totalTokens;
        }
        result.sessionUsage = { inputTokens, cacheTokens, outputTokens, totalTokens };
      }
      continue;
    }

    if (indent < 2) {
      const groupMatch = trimmed.match(/^-\s*\*\*([^*]+)\*\*(?::\s*(.*))?$/);
      if (groupMatch) {
        finalizeCurrentGroup();
        const name = groupMatch[1].trim();
        if (name) {
          const description = groupMatch[2]?.trim() || null;
          currentGroup = { name, description, buckets: [] };
        }
      }
      continue;
    }

    if (currentGroup && /^-\s+/.test(trimmed)) {
      const body = trimmed.replace(/^-\s+/, "").trim();
      const colonIdx = body.indexOf(":");
      if (colonIdx <= 0) {
        if (body) currentNotes.push(body);
        continue;
      }
      const label = body.slice(0, colonIdx).trim();
      const rest = body.slice(colonIdx + 1).trim();
      const pctMatch = rest.match(/^([\d.]+)%(?:\s*\(resets\s+([^)]+)\))?/i);
      if (!pctMatch) {
        if (body) currentNotes.push(body);
        continue;
      }
      const pct = Number.parseFloat(pctMatch[1]);
      if (!Number.isFinite(pct)) {
        if (body) currentNotes.push(body);
        continue;
      }
      const remainingFraction = Math.max(0, Math.min(1, pct / 100));
      const resetTime = pctMatch[2] ? (normalizeAcpResetTime(pctMatch[2]) ?? null) : null;
      const windowKind = inferUsageWindow(label) ?? null;
      const bucket: UsageBucket = {
        id: `${slugifyUsageKey(currentGroup.name)}:${slugifyUsageKey(label)}`,
        name: label,
        window: windowKind,
        remainingFraction,
        resetTime,
      };
      currentGroup.buckets.push(bucket);
    }
  }

  finalizeCurrentGroup();
  if (groups.length > 0) {
    result.usage = { groups };
  }
  return result;
}

export function extractLatestUsageTurnReply(items: readonly Item[]): string | null {
  let i = items.length - 1;
  while (i >= 0 && items[i].kind === "turn_end") i -= 1;
  const parts: string[] = [];
  for (; i >= 0; i -= 1) {
    const item = items[i];
    if (item.kind === "user") {
      if (item.text.trim().toLowerCase() !== "/usage") return null;
      const combined = parts.reverse().join("").trim();
      return combined || null;
    }
    if (item.kind === "assistant") {
      const text = item.blocks
        .filter((block): block is { kind: "text"; text: string } => block.kind === "text")
        .map((block) => block.text)
        .join("");
      if (text) parts.push(text);
    }
  }
  return null;
}
