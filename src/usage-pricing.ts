/**
 * Built-in API token pricing table (USD per 1M tokens) for usage cost estimation.
 * Unknown or custom models return null and are reported as unpriced ("无价").
 */

export type ModelPricing = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

type PriceRule = {
  match: (normalized: string) => boolean;
  price: ModelPricing;
};

const M = 1_000_000;

const RULES: PriceRule[] = [
  // Anthropic Claude 4.x / 3.x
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

  // OpenAI / Codex families
  {
    match: (m) => m.startsWith("gpt-5") && m.includes("nano"),
    price: { input: 0.05, output: 0.4, cacheRead: 0.005, cacheWrite: 0.05 },
  },
  {
    match: (m) => m.startsWith("gpt-5") && m.includes("mini"),
    price: { input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0.25 },
  },
  {
    match: (m) => m.startsWith("gpt-5") && m.includes("pro"),
    price: { input: 15, output: 120, cacheRead: 1.5, cacheWrite: 15 },
  },
  {
    match: (m) => m.startsWith("gpt-5.4") || m.startsWith("gpt-5-4"),
    price: { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 2.5 },
  },
  {
    match: (m) => m.startsWith("gpt-5.3") || m.startsWith("gpt-5.2"),
    price: { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 1.75 },
  },
  {
    match: (m) => m.startsWith("gpt-5"),
    price: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 },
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

  // Google Gemini families
  {
    match: (m) => m.startsWith("gemini-3") && m.includes("pro"),
    price: { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2 },
  },
  {
    match: (m) => m.startsWith("gemini-3") && m.includes("flash"),
    price: { input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0.5 },
  },
  {
    match: (m) => m.startsWith("gemini-2.5-pro"),
    price: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 },
  },
  {
    match: (m) => m.startsWith("gemini-2.5-flash-lite"),
    price: { input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0.1 },
  },
  {
    match: (m) => m.startsWith("gemini-2.5-flash"),
    price: { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.3 },
  },
  {
    match: (m) => m.startsWith("gemini-2.0-flash"),
    price: { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0.1 },
  },

  // Common open / third-party coding models
  {
    match: (m) => m.startsWith("deepseek-reasoner") || m.startsWith("deepseek-r1"),
    price: { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0.55 },
  },
  {
    match: (m) => m.startsWith("deepseek-chat") || m.startsWith("deepseek-v3"),
    price: { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0.27 },
  },
  {
    match: (m) => m.startsWith("qwen3-coder") || m.startsWith("qwen-coder"),
    price: { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0.3 },
  },
];

export function normalizeModelName(raw?: string): string {
  if (!raw) return "";
  let s = raw.trim().toLowerCase();
  const slash = s.lastIndexOf("/");
  if (slash >= 0) s = s.slice(slash + 1);
  s = s.replace(/\[[^\]]+\]$/, "").trim();
  return s;
}

export function lookupModelPricing(model?: string): ModelPricing | null {
  const norm = normalizeModelName(model);
  if (!norm) return null;
  for (const rule of RULES) {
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
  const savedUsd = price && cacheRead > 0
    ? (cacheRead * Math.max(0, price.input - price.cacheRead)) / M
    : 0;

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
  if (usd >= 1000) return `$${Math.round(usd).toLocaleString("en-US")}`;
  if (usd >= 100) return `$${Math.round(usd)}`;
  if (usd >= 1) return `$${usd.toFixed(2)}`;
  if (usd >= 0.01) return `$${usd.toFixed(2)}`;
  return `$${usd.toFixed(3)}`;
}
