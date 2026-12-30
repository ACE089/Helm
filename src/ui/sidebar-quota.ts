import type { AcpConfigOption, ProviderState } from "../bridge/types";
import { findAcpConfigOption, resolveEffectiveAcpOptions } from "../chat/acp-thought";
import type { HarnessQuota, RateLimitWindow } from "../chat/types";
import { harnessLabel, hasCapability, isAcp, type HarnessId } from "../harness";
import { msg } from "../locale";
import { activeProviderProfile } from "../provider/model-catalog";
import type { HarnessCatalogEntry } from "../settings";
import { quotaWindowTiming, remainingQuotaPercent, type QuotaResetInfo, type QuotaWindowTiming } from "./QuotaRows";

export interface SidebarQuotaRow {
  key: string;
  label: string;
  ariaLabel: string;
  remaining: number;
  remainingText: string;
  reset: QuotaResetInfo | null;
  title: string;
}

export interface SidebarQuotaGroup {
  key: string;
  rawName: string;
  label: string;
  rows: SidebarQuotaRow[];
}

export type SelectedSidebarQuota =
  | {
      status: "ready";
      harnessName: string;
      name: string;
      rawName: string;
      loading: boolean;
      current: SidebarQuotaGroup | null;
      currentExpired: boolean;
      unmatched: boolean;
      others: SidebarQuotaGroup[];
    }
  | {
      status: "expired";
      harnessName: string;
      name: string;
      rawName: string;
      loading: boolean;
    }
  | {
      status: "error";
      harnessName: string;
      name: string;
      rawName: string;
      loading: boolean;
      error: string;
    };

const CLAUDE_QUALIFIERS = ["opus", "sonnet", "haiku"] as const;

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/)
    .filter(Boolean);
}

function extractFamilies(tokens: ReadonlySet<string>): Set<string> {
  const families = new Set<string>();
  if (tokens.has("gemini")) families.add("gemini");
  if (tokens.has("claude") || CLAUDE_QUALIFIERS.some((q) => tokens.has(q))) families.add("claude");
  if (tokens.has("gpt")) families.add("gpt");
  return families;
}

function hasIntersection(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const item of a) {
    if (b.has(item)) return true;
  }
  return false;
}

export function formatQuotaGroupLabel(group: string): string {
  const trimmed = group.trim();
  const sharedModels = trimmed.match(/^(.+?)\s+and\s+(.+?)\s+models$/i);
  if (sharedModels) {
    return `${sharedModels[1].trim()} & ${sharedModels[2].trim()}`;
  }
  const singleModels = trimmed.match(/^(.+?)\s+models$/i);
  if (singleModels) {
    return singleModels[1].trim();
  }
  return trimmed;
}

export function resolveCurrentModelHint(params: {
  harness: HarnessId;
  live: boolean;
  model: string | null;
  chatModel?: string;
  acpConfig: Record<string, string>;
  liveOptions?: readonly AcpConfigOption[];
  catalogEntry?: HarnessCatalogEntry;
  defaults?: Record<string, string>;
}): string | undefined {
  const { harness, live, model, chatModel, acpConfig, liveOptions, catalogEntry, defaults } = params;
  if (!isAcp(harness)) {
    const selected = model?.trim();
    if (selected && selected !== "default") return selected;
    const runtime = chatModel?.trim();
    return runtime || undefined;
  }

  const effective = resolveEffectiveAcpOptions({
    harness,
    live,
    liveOptions,
    catalogConfigOptions: catalogEntry?.configOptions,
    modelCapabilities: catalogEntry?.modelCapabilities,
    defaults,
  });
  const modelOption = findAcpConfigOption(effective.options, "model");
  const modelValue = modelOption
    ? effective.liveHasModel
      ? modelOption.currentValue
      : (acpConfig[modelOption.id] ?? modelOption.currentValue)
    : !live
      ? (acpConfig.model ?? defaults?.model)
      : undefined;
  const modelChoice = modelOption?.options.find((item) => item.value === modelValue);
  const parts = [modelValue, modelChoice?.name]
    .map((part) => part?.trim())
    .filter((part): part is string => Boolean(part));
  return parts.length > 0 ? [...new Set(parts)].join(" ") : undefined;
}

function isMalformedOrIgnored(window: RateLimitWindow): boolean {
  if (!window.key.trim() || !window.label.trim() || !window.group.trim()) return true;
  if (window.key.toLowerCase() === "overage") return true;
  if (!Number.isFinite(window.usedPercent)) return true;
  return window.resetsAtMs !== undefined && !Number.isFinite(window.resetsAtMs);
}

function resolveTargetGroup(params: {
  harness: HarnessId;
  rawGroups: readonly string[];
  modelTokens: ReadonlySet<string>;
  modelFamilies: ReadonlySet<string>;
}): { group: string; multiGroup: boolean } | null {
  const { harness, rawGroups, modelTokens, modelFamilies } = params;
  if (rawGroups.length === 0) return null;

  if (rawGroups.length === 1) {
    const group = rawGroups[0];
    const groupFamilies = extractFamilies(new Set(tokenize(group)));
    if (groupFamilies.size > 0) {
      if (modelFamilies.size > 0) {
        if (!hasIntersection(groupFamilies, modelFamilies)) return null;
      } else if (!groupFamilies.has(harness)) {
        return null;
      }
    }
    return { group, multiGroup: false };
  }

  if (modelTokens.size === 0) return null;

  const groupTokenSets = rawGroups.map((group) => new Set(tokenize(group)));
  const sharedTokens = new Set(
    [...groupTokenSets[0]].filter((token) => groupTokenSets.every((tokens) => tokens.has(token))),
  );

  let bestScore = 0;
  let winners: string[] = [];
  for (let i = 0; i < rawGroups.length; i += 1) {
    const group = rawGroups[i];
    const tokens = groupTokenSets[i];
    const groupFamilies = extractFamilies(tokens);

    let familyMatches = 0;
    if (groupFamilies.size > 0) {
      for (const family of groupFamilies) {
        if (modelFamilies.has(family)) familyMatches += 1;
      }
      if (familyMatches === 0) continue;
    }

    let distinctiveMatches = 0;
    for (const token of tokens) {
      if (!sharedTokens.has(token) && modelTokens.has(token)) {
        distinctiveMatches += 1;
      }
    }

    const score = familyMatches + distinctiveMatches;
    if (score > bestScore) {
      bestScore = score;
      winners = [group];
    } else if (score === bestScore && score > 0) {
      winners.push(group);
    }
  }

  if (bestScore === 0 || winners.length !== 1) return null;
  return { group: winners[0], multiGroup: true };
}

function matchesModelQualifiers(window: RateLimitWindow, modelTokens: ReadonlySet<string>): boolean {
  const windowTokens = new Set([...tokenize(window.key), ...tokenize(window.label)]);
  const qualifiers = CLAUDE_QUALIFIERS.filter((qualifier) => windowTokens.has(qualifier));
  if (qualifiers.length === 0) return true;
  return qualifiers.some((qualifier) => modelTokens.has(qualifier));
}

type SidebarWindow = RateLimitWindow & QuotaWindowTiming;

function buildGroupRows(params: {
  harnessName: string;
  group: string;
  windows: readonly SidebarWindow[];
  includeGroupInAria: boolean;
}): SidebarQuotaRow[] {
  const { harnessName, group, windows, includeGroupInAria } = params;
  const byPeriod = new Map<string, SidebarWindow>();
  for (const window of windows) {
    const key = window.period;
    const previous = byPeriod.get(key);
    if (!previous || window.usedPercent > previous.usedPercent) byPeriod.set(key, window);
  }

  const rows: SidebarQuotaRow[] = [];
  // Stable ordering, even when the most constrained window changes on refresh.
  for (const key of ["5h", "weekly", "other"]) {
    const window = byPeriod.get(key);
    if (!window || (key === "other" && rows.length)) continue;
    const remaining = remainingQuotaPercent(window.usedPercent);
    const remainingText = msg("剩余 {percent}%", { percent: remaining });
    const { reset } = window;
    const label = key === "5h" ? msg("5 小时")
      : key === "weekly" && !window.key.startsWith("seven_day_") ? msg("每周")
      : window.label;
    const ariaLabel = includeGroupInAria
      ? `${harnessName} · ${group} · ${window.label}`
      : `${harnessName} · ${window.label}`;
    rows.push({
      key: window.key,
      label,
      ariaLabel,
      remaining,
      remainingText,
      reset,
      title: [ariaLabel, remainingText, reset?.text].filter(Boolean).join(" · "),
    });
  }
  return rows;
}

export function selectSidebarQuota(params: {
  harness: HarnessId;
  quota?: HarnessQuota;
  provider?: ProviderState | null;
  thirdPartyClaude?: boolean;
  modelHint?: string;
  now: number;
}): SelectedSidebarQuota | null {
  const { harness, quota, provider = null, thirdPartyClaude, modelHint, now } = params;
  if (!hasCapability(harness, "quota")) return null;
  if (harness === "claude" && (thirdPartyClaude ?? activeProviderProfile(provider) !== null)) {
    return null;
  }
  if (!quota) return null;

  const harnessName = harnessLabel(harness);
  const loading = quota.loading === true;

  if (quota.error) {
    return {
      status: "error",
      harnessName,
      name: harnessName,
      rawName: harnessName,
      loading,
      error: quota.error,
    };
  }

  if (quota.windows.length === 0) return null;

  const rawGroups = [...new Set(quota.windows.map((window) => window.group).filter((group) => group.trim()))];
  if (rawGroups.length === 0) return null;

  const modelTokens = new Set(modelHint ? tokenize(modelHint) : []);
  const modelFamilies = extractFamilies(modelTokens);

  // Scope model group against all raw windows first so expired active-model data never falls back to another model's group.
  const target = resolveTargetGroup({
    harness,
    rawGroups,
    modelTokens,
    modelFamilies,
  });

  const windows = quota.windows
    .filter((window) => !isMalformedOrIgnored(window))
    .map((window) => ({ ...window, ...quotaWindowTiming(harness, window, now) }));
  let current: SidebarQuotaGroup | null = null;
  let currentExpired = false;
  if (target) {
    const applicable = windows.filter(
      (window) => window.group === target.group && matchesModelQualifiers(window, modelTokens),
    );
    const rows = buildGroupRows({
      harnessName,
      group: target.group,
      windows: applicable.filter((window) => !window.expired),
      includeGroupInAria: target.multiGroup,
    });
    if (rows.length > 0) {
      current = {
        key: target.group,
        rawName: target.group,
        label: formatQuotaGroupLabel(target.group),
        rows,
      };
    } else {
      currentExpired = applicable.some((window) => window.expired);
    }
  }

  const others: SidebarQuotaGroup[] = [];
  for (const group of rawGroups) {
    if (target && group === target.group) continue;
    const usable = windows.filter((window) => window.group === group && !window.expired);
    if (usable.length === 0) continue;
    const rows = buildGroupRows({
      harnessName,
      group,
      windows: usable,
      includeGroupInAria: true,
    });
    if (rows.length > 0) {
      others.push({
        key: group,
        rawName: group,
        label: formatQuotaGroupLabel(group),
        rows,
      });
    }
  }

  const name = target?.multiGroup ? formatQuotaGroupLabel(target.group) : harnessName;
  const rawName = target?.multiGroup ? target.group : harnessName;

  if (current || others.length > 0) {
    return {
      status: "ready",
      harnessName,
      name,
      rawName,
      loading,
      current,
      currentExpired,
      unmatched: !target,
      others,
    };
  }

  const anyExpired =
    currentExpired || (!target && windows.some((window) => window.expired));
  if (anyExpired) {
    return {
      status: "expired",
      harnessName,
      name,
      rawName,
      loading,
    };
  }

  return null;
}
