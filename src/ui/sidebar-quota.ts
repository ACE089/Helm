import type { AcpConfigOption, ProviderState } from "../bridge/types";
import { findAcpConfigOption, resolveEffectiveAcpOptions } from "../chat/acp-thought";
import type { HarnessQuota, RateLimitWindow } from "../chat/types";
import { harnessLabel, hasCapability, isAcp, type HarnessId } from "../harness";
import { msg } from "../locale";
import { activeProviderProfile } from "../provider/model-catalog";
import type { HarnessCatalogEntry } from "../settings";
import { formatQuotaReset, remainingQuotaPercent, type QuotaResetInfo } from "./QuotaRows";

export interface SelectedSidebarQuota {
  harness: HarnessId;
  key: string;
  label: string;
  ariaLabel: string;
  remaining: number;
  remainingText: string;
  reset: QuotaResetInfo | null;
  title: string;
  loading: boolean;
}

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

function isUsableWindow(window: RateLimitWindow, now: number): boolean {
  if (!window.key.trim() || !window.label.trim() || !window.group.trim()) return false;
  if (window.key.toLowerCase() === "overage") return false;
  if (!Number.isFinite(window.usedPercent)) return false;
  if (
    window.resetsAtMs !== undefined &&
    (!Number.isFinite(window.resetsAtMs) || window.resetsAtMs <= now)
  ) {
    return false;
  }
  return true;
}

function resolveTargetGroup(params: {
  harness: HarnessId;
  windows: readonly RateLimitWindow[];
  modelTokens: ReadonlySet<string>;
  modelFamilies: ReadonlySet<string>;
}): { group: string; multiGroup: boolean } | null {
  const { harness, windows, modelTokens, modelFamilies } = params;
  const rawGroups = [...new Set(windows.map((window) => window.group).filter((group) => group.trim()))];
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
  if (!quota || quota.error || quota.windows.length === 0) return null;

  const modelTokens = new Set(modelHint ? tokenize(modelHint) : []);
  const modelFamilies = extractFamilies(modelTokens);

  // Scope model group against all raw windows first so expired active-model data never falls back to another model's group.
  const target = resolveTargetGroup({
    harness,
    windows: quota.windows,
    modelTokens,
    modelFamilies,
  });
  if (!target) return null;

  const applicable = quota.windows.filter(
    (window) =>
      window.group === target.group &&
      isUsableWindow(window, now) &&
      matchesModelQualifiers(window, modelTokens),
  );
  if (applicable.length === 0) return null;

  let chosen = applicable[0];
  let remaining = remainingQuotaPercent(chosen.usedPercent);
  for (let i = 1; i < applicable.length; i += 1) {
    const candidate = applicable[i];
    const candidateRemaining = remainingQuotaPercent(candidate.usedPercent);
    if (candidateRemaining < remaining) {
      chosen = candidate;
      remaining = candidateRemaining;
    }
  }

  const harnessName = harnessLabel(harness);
  const label = target.multiGroup
    ? `${chosen.group} · ${chosen.label}`
    : chosen.label.toLowerCase().includes(harnessName.toLowerCase())
      ? chosen.label
      : `${harnessName} · ${chosen.label}`;
  const ariaLabel = target.multiGroup ? `${harnessName} · ${chosen.group} · ${chosen.label}` : label;
  const remainingText = msg("剩余 {percent}%", { percent: remaining });
  const reset = formatQuotaReset(chosen.resetsAtMs, now);

  return {
    harness,
    key: chosen.key,
    label,
    ariaLabel,
    remaining,
    remainingText,
    reset,
    title: reset ? `${ariaLabel} · ${remainingText} · ${reset.text}` : `${ariaLabel} · ${remainingText}`,
    loading: quota.loading === true,
  };
}
