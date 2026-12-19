/**
 * Multi-source API token pricing table (USD per 1M tokens) for usage cost estimation.
 *
 * Lookup order:
 * 1. Runtime cached catalog merged from `models.dev/api.json` + `BerriAI/litellm` (72h local TTL + ETag 304)
 * 2. Built-in fallback snapshot for offline / first-run resilience
 * 3. Safe exact-family fallback rules
 *
 * Unknown or custom models return null and are reported as unpriced ("无价格").
 */

import { uiLanguage } from "./locale";

export type ModelPricing = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

export type PricingCatalog = {
  asOf: string;
  checkedAtMs: number;
  fromCache: boolean;
  refreshed: boolean;
  models: Record<string, ModelPricing>;
};

type PriceRule = {
  match: (normalized: string) => boolean;
  price: ModelPricing;
};

const M = 1_000_000;
const EFFORTS = new Set(["minimal", "low", "medium", "high", "xhigh", "max", "none"]);
const TRAILING_VARIANT = /-(?:extra-high|minimal|low|medium|high|xhigh|max|thinking|tiered|[a-z])$/;

/** Compact built-in fallback prices (USD per 1M tokens) used before/without network cache. */
const BUILTIN_MODELS: Record<string, ModelPricing> = {
  // Anthropic Claude
  "claude-opus-4-6": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-opus-4-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-sonnet-4-6": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-sonnet-4-5": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },

  // OpenAI / Codex
  "gpt-6.2-sol": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "gpt-6.1-sol": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "gpt-6-sol": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  "gpt-6-astra": { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
  "gpt-6-luna": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  "gpt-5.6-sol": { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 },
  "gpt-5.6-terra": { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2.5 },
  "gpt-5.6-luna": { input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25 },
  "gpt-5.6": { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 },
  "gpt-5.5": { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0 },
  "gpt-5.4": { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 2.5 },
  "gpt-5.3": { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 1.75 },
  "gpt-5.2": { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 1.75 },
  "gpt-5": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 },
  "gpt-5-mini": { input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0.25 },
  "gpt-5-nano": { input: 0.05, output: 0.4, cacheRead: 0.005, cacheWrite: 0.05 },

  // Google Gemini
  "gemini-4-argon": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 },
  "gemini-3.8-flash": { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0 },
  "gemini-3.1-pro": { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2 },
  "gemini-3.1-flash-lite": { input: 0.25, output: 1.5, cacheRead: 0.025, cacheWrite: 0 },
  "gemini-3-pro": { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2 },
  "gemini-3-flash": { input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0.5 },
  "gemini-2.5-pro": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 },
  "gemini-2.5-flash": { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.3 },
  "gemini-2.5-flash-lite": { input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0.1 },

  // Open / third-party coding models
  "deepseek-v4-flash": { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
  "deepseek-flash": { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
  "deepseek-reasoner": { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0.55 },
  "deepseek-chat": { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0.27 },
  "minimax-m2.5": { input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0.375 },
  "minimax-m2.1": { input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0.375 },
};

/** Safe family aliases for short names (e.g. `sonnet`, `opus`, `gpt-4o-*`). */
const FALLBACK_RULES: PriceRule[] = [
  {
    match: (m) => m.includes("opus-4-6") || m.includes("opus-4.6") || m.includes("opus-4-5") || m.includes("opus-4.5"),
    price: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  },
  {
    match: (m) => m.includes("opus-4") || m.includes("claude-3-opus") || m === "opus",
    price: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  },
  {
    match: (m) =>
      m.includes("sonnet-4") ||
      m.includes("sonnet-3-7") ||
      m.includes("3-7-sonnet") ||
      m.includes("3-5-sonnet") ||
      m.includes("sonnet-3.5") ||
      m === "sonnet",
    price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  },
  {
    match: (m) => m.includes("haiku-4-5") || m.includes("haiku-4.5") || m.includes("haiku-4"),
    price: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  },
  {
    match: (m) => m.includes("3-5-haiku") || m.includes("haiku-3.5") || m === "haiku",
    price: { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1.0 },
  },
  {
    match: (m) => m.includes("haiku"),
    price: { input: 0.25, output: 1.25, cacheRead: 0.03, cacheWrite: 0.3 },
  },
  {
    match: (m) => m.startsWith("codex-mini"),
    price: { input: 1.5, output: 6, cacheRead: 0.375, cacheWrite: 1.5 },
  },
  {
    match: (m) => m.startsWith("gpt-4.1-nano"),
    price: { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0.1 },
  },
  {
    match: (m) => m.startsWith("gpt-4.1-mini"),
    price: { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0.4 },
  },
  {
    match: (m) => m.startsWith("gpt-4.1"),
    price: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2 },
  },
  {
    match: (m) => m.startsWith("gpt-4o-mini"),
    price: { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0.15 },
  },
  {
    match: (m) => m.startsWith("gpt-4o"),
    price: { input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 2.5 },
  },
  {
    match: (m) => m.startsWith("o4-mini") || m.startsWith("o3-mini"),
    price: { input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 1.1 },
  },
  {
    match: (m) => m === "o3" || m.startsWith("o3-"),
    price: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2 },
  },
  {
    match: (m) => m === "o1" || m.startsWith("o1-"),
    price: { input: 15, output: 60, cacheRead: 7.5, cacheWrite: 15 },
  },
  {
    match: (m) => m.startsWith("gemini-2.0-flash"),
    price: { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0.1 },
  },
  {
    match: (m) => m.startsWith("deepseek-r1"),
    price: { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0.55 },
  },
  {
    match: (m) => m.startsWith("deepseek-v3"),
    price: { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0.27 },
  },
  {
    match: (m) => m.startsWith("qwen3-coder") || m.startsWith("qwen-coder"),
    price: { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0.3 },
  },
];

let runtimeModels: Record<string, ModelPricing> = {};
let runtimeAsOf = "";

export function setRuntimePricingCatalog(catalog: PricingCatalog | null) {
  if (!catalog || !catalog.models || typeof catalog.models !== "object") return;
  const next: Record<string, ModelPricing> = {};
  for (const [k, v] of Object.entries(catalog.models)) {
    if (!v || typeof v.input !== "number" || typeof v.output !== "number") continue;
    if (!Number.isFinite(v.input) || !Number.isFinite(v.output)) continue;
    next[normalizeModelName(k)] = {
      input: Math.max(0, v.input),
      output: Math.max(0, v.output),
      cacheRead: typeof v.cacheRead === "number" && Number.isFinite(v.cacheRead) ? Math.max(0, v.cacheRead) : 0,
      cacheWrite: typeof v.cacheWrite === "number" && Number.isFinite(v.cacheWrite) ? Math.max(0, v.cacheWrite) : 0,
    };
  }
  if (Object.keys(next).length > 0) {
    runtimeModels = next;
    runtimeAsOf = catalog.asOf || "";
  }
}

export function getRuntimePricingAsOf(): string {
  return runtimeAsOf;
}

export function normalizeModelName(raw?: string): string {
  if (!raw) return "";
  let s = raw.trim().toLowerCase();
  s = s.replace(/\[[^\]]+\]$/, "").trim();
  const parts = s.split("/").filter(Boolean);
  if (parts.length > 1 && EFFORTS.has(parts[parts.length - 1])) parts.pop();
  s = parts[parts.length - 1] ?? "";
  s = s.replace(/-\d{8}$/, "").replace(/-\d{4}-\d{2}-\d{2}$/, "");
  return s;
}

function lookupInMap(norm: string, map: Record<string, ModelPricing>): ModelPricing | null {
  if (map[norm]) return map[norm];

  // Strip trailing reasoning effort, thinking, or routing suffixes (e.g. -high, -thinking, -n).
  let base = norm;
  for (let i = 0; i < 3; i++) {
    const next = base.replace(TRAILING_VARIANT, "");
    if (next === base) break;
    base = next;
    if (map[base]) return map[base];
  }

  if (map[`${base}-preview`]) return map[`${base}-preview`];
  // Also try dot/dash variant for Claude / Gemini minor versions (e.g. claude-sonnet-4.6 -> claude-sonnet-4-6).
  const dashed = base.replace(/(\d)\.(\d)/g, "$1-$2");
  if (dashed !== base && map[dashed]) return map[dashed];
  const dotted = base.replace(/(\d)-(\d)/g, "$1.$2");
  if (dotted !== base && map[dotted]) return map[dotted];
  return null;
}

export function lookupModelPricing(model?: string): ModelPricing | null {
  const norm = normalizeModelName(model);
  if (!norm) return null;
  const dynamicHit = lookupInMap(norm, runtimeModels);
  if (dynamicHit) return dynamicHit;
  const builtinHit = lookupInMap(norm, BUILTIN_MODELS);
  if (builtinHit) return builtinHit;
  for (const rule of FALLBACK_RULES) {
    if (rule.match(norm)) return rule.price;
  }
  return null;
}

export type CostEstimate = {
  costUsd: number;
  savedUsd: number;
  unpricedTokens: number;
};

export function estimateUsageCost(input: {
  model?: string;
  tokens: number;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  costUsd?: number;
}): CostEstimate {
  const price = lookupModelPricing(input.model);
  const cacheRead = input.cacheRead ?? 0;
  const savedUsd =
    price && cacheRead > 0 ? (cacheRead * Math.max(0, price.input - price.cacheRead)) / M : 0;

  if (typeof input.costUsd === "number" && Number.isFinite(input.costUsd) && input.costUsd > 0) {
    return { costUsd: input.costUsd, savedUsd, unpricedTokens: 0 };
  }

  if (!price) {
    return { costUsd: 0, savedUsd: 0, unpricedTokens: input.tokens };
  }

  const inTok = input.input ?? 0;
  const outTok = input.output ?? 0;
  const cwTok = input.cacheWrite ?? 0;
  const knownParts = inTok + outTok + cacheRead + cwTok;

  if (knownParts <= 0) {
    // Fallback when a row only has total tokens without breakdown
    return { costUsd: (input.tokens * price.input) / M, savedUsd: 0, unpricedTokens: 0 };
  }

  const costUsd =
    (inTok * price.input +
      outTok * price.output +
      cacheRead * price.cacheRead +
      cwTok * price.cacheWrite) /
    M;

  return { costUsd, savedUsd, unpricedTokens: 0 };
}

export function formatUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0";
  if (usd >= 1000) return `$${Math.round(usd).toLocaleString(uiLanguage())}`;
  if (usd >= 100) return `$${Math.round(usd)}`;
  if (usd >= 1) return `$${usd.toFixed(2)}`;
  if (usd >= 0.01) return `$${usd.toFixed(2)}`;
  return `$${usd.toFixed(3)}`;
}
