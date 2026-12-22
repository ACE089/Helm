import { afterEach, expect, it, vi } from "vitest";
import type { SessionEvent } from "./bridge/types";
import { createChatState } from "./chat/reducer";
import type { ChatState } from "./chat/types";
import {
  collectUsage,
  calendarStats,
  filterUsageRows,
  isSameLocalDay,
  localDayStart,
  overlayPluginUsage,
  projectBasename,
  rangeStart,
  reportedTokens,
  selectUsage,
  summarizeUsage,
  usageCalendar,
  type UsageBucket,
} from "./usage";
import { estimateUsageCost, lookupModelPricing, setRuntimePricingCatalog } from "./usage-pricing";
import { defaultUsageTheme, loadUsageTheme, resolveUsagePalette, saveUsageTheme, usageThemeVars } from "./usage-theme";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const local = (y: number, m: number, d: number, h = 12) => new Date(y, m, d, h).getTime();
const row = (at: number, tokens: number, agent: UsageBucket["agent"] = "claude"): UsageBucket => ({ at, agent, tokens });

it("groups a Saturday-start week across a year change into clipped Monday weeks", () => {
  const now = local(2026, 0, 2);
  const rows = [
    row(local(2025, 11, 27), 1),
    row(local(2025, 11, 28), 2),
    row(local(2025, 11, 29), 4),
    row(local(2026, 0, 1), 8),
    row(local(2026, 0, 2), 16),
    row(local(2025, 11, 26), 1000),
    row(local(2026, 0, 3), 1000),
  ];
  const day = summarizeUsage(rows, now, 7, "day");
  const week = summarizeUsage(rows, now, 7, "week");
  expect(day.bars).toHaveLength(7);
  expect(day.bars.map((b) => b.tokens)).toEqual([1, 2, 4, 0, 0, 8, 16]);
  expect(week.bars.map((b) => [new Date(b.from).getDate(), new Date(b.to).getDate()])).toEqual([[27, 28], [29, 2]]);
  expect(week.bars.map((b) => b.tokens)).toEqual([3, 28]);
  expect(week.total).toBe(31);
  expect(day.total).toBe(31);
  expect(day.activeDays).toBe(5);
  expect(week.mean[1]).toBe(15.5);
  expect(day.hours[12]).toBe(31);
});

it("selectUsage replaces only agents that have history", () => {
  const out = selectUsage([row(1, 5, "claude"), row(1, 7, "codex"), row(2_000_000, 4, "claude")], [row(1, 9, "claude")]);
  expect(out).toEqual([row(1, 7, "codex"), row(2_000_000, 4, "claude"), row(1, 9, "claude")]);
});

const cli = (usage: unknown): SessionEvent => ({ kind: "cli", value: { type: "result", usage } });

it("reads reported tokens only from exact sources", () => {
  expect(reportedTokens("claude", cli({ input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: null }))).toBe(6);
  expect(reportedTokens("claude", cli({ input_tokens: 1, output_tokens: "2" }))).toBeNull();
  expect(reportedTokens("claude", cli({ input_tokens: -1, output_tokens: 2 }))).toBeNull();
  expect(reportedTokens("claude", cli({ input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 1.5 }))).toBeNull();
  expect(reportedTokens("claude", cli({ input_tokens: 0, output_tokens: 0 }))).toBeNull();
  expect(reportedTokens("codex", { kind: "acp_turn_end", stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 8 } })).toBe(15);
  const update = (u: unknown): SessionEvent => ({ kind: "acp_update", update: u });
  expect(reportedTokens("pi", update({ sessionUpdate: "usage_update", used: 9, size: 10 }))).toBeNull();
  expect(reportedTokens("pi", { kind: "acp_turn_end", stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 5 } })).toBeNull();
  expect(reportedTokens("pi", update({ sessionUpdate: "token_usage", usage: { totalTokens: 42 } }))).toBe(42);
  expect(reportedTokens("pi", update({ sessionUpdate: "token_usage", usage: { totalTokens: Number.MAX_SAFE_INTEGER + 1 } }))).toBeNull();
  expect(reportedTokens("pi", update({ sessionUpdate: "token_usage", usage: null }))).toBeNull();
});

it("collects once per accepted result and never during replay", () => {
  const running = createChatState({ status: "running" });
  const idle: ChatState = { ...running, status: "idle", sessionUsage: { ...running.sessionUsage, turns: 1 } };
  const event = cli({ input_tokens: 4, output_tokens: 6 });
  const batch: UsageBucket[] = [];
  collectUsage(batch, running, idle, event, 1_000_000, "/Users/dev/work/Helm");
  expect(batch).toEqual([{ at: 900_000, agent: "claude", tokens: 10, input: 4, output: 6, requests: 1, project: "Helm" }]);
  collectUsage(batch, running, running, event, 1_000_000);
  collectUsage(batch, idle, idle, event, 1_000_000);
  const replaying = { ...running, acp: { configOptions: [], commands: [], supportsImages: false, replay: { baseCount: 0, items: [] } } };
  collectUsage(batch, replaying, idle, event, 1_000_000);
  expect(batch).toHaveLength(1);

  const acp = createChatState({ harness: "pi", status: "running" });
  const call: SessionEvent = { kind: "acp_update", update: { sessionUpdate: "token_usage", usage: { totalTokens: 3 } } };
  collectUsage(batch, acp, acp, call, 1_000_000);
  expect(batch[1]).toEqual({ at: 900_000, agent: "pi", tokens: 3, requests: 1 });
});

it("attributes live worktree usage to the parent project", () => {
  const now = local(2026, 4, 10);
  const running = createChatState({ status: "running" });
  const idle: ChatState = { ...running, status: "idle", sessionUsage: { ...running.sessionUsage, turns: 1 } };
  const event = cli({ input_tokens: 4, output_tokens: 6 });
  const batch: UsageBucket[] = [];
  const spaces = [{ path: "/work/custom-space", parentCwd: "/work/sample-app" }];

  for (const cwd of [
    "/work/sample-app",
    "/work/sample-app/.worktree/topic",
    "/work/sample-app/.worktree/removed/modules/library",
    "/work/custom-space/modules/library",
    "/work/unrelated/topic",
  ]) {
    collectUsage(batch, running, idle, event, now, cwd, spaces);
  }

  const summary = summarizeUsage(batch, now, 7, "day");
  expect(summary.total).toBe(50);
  expect(summary.breakdown.project.map(({ key, tokens }) => [key, tokens])).toEqual([
    ["sample-app", 40],
    ["topic", 10],
  ]);
  expect(filterUsageRows(batch, { dim: "project", value: "sample-app" })).toHaveLength(4);
});

it("counts plugin turn totals only from the packaged field", () => {
  const end = (usage: unknown): SessionEvent => ({ kind: "acp_turn_end", stopReason: "end_turn", usage });
  expect(reportedTokens("plugin.demo", end({ helmTurnTokens: 42, inputTokens: 9, outputTokens: 9 }))).toBe(42);
  expect(reportedTokens("plugin.demo", end({ inputTokens: 9, outputTokens: 9, totalTokens: 18 }))).toBeNull();
  expect(reportedTokens("plugin.demo", end({ helmTurnTokens: 0 }))).toBeNull();
  const call: SessionEvent = { kind: "acp_update", update: { sessionUpdate: "token_usage", usage: { totalTokens: 3 } } };
  expect(reportedTokens("plugin.demo", call)).toBeNull();
  const running = createChatState({ harness: "plugin.demo", status: "running" });
  const batch: UsageBucket[] = [];
  collectUsage(batch, running, running, call, 1_000_000);
  expect(batch).toEqual([]);
});

it("plugin history replaces only matching plugin buckets", () => {
  const out = overlayPluginUsage(
    [row(900_000, 1, "plugin.a"), row(1_800_000, 2, "plugin.a"), row(900_000, 3, "plugin.b"), row(900_000, 4, "claude")],
    [row(900_000, 10, "plugin.a")],
  );
  expect(out).toEqual([row(1_800_000, 2, "plugin.a"), row(900_000, 3, "plugin.b"), row(900_000, 4, "claude"), row(900_000, 10, "plugin.a")]);
});

it("builds a Monday-aligned calendar across New Year with streaks", () => {
  const now = local(2026, 0, 2);
  const rows = [row(local(2026, 0, 2), 5), row(local(2026, 0, 1), 3), row(local(2025, 11, 31), 2), row(local(2025, 11, 29), 9)];
  const days = usageCalendar(rows, now);
  expect(days).toHaveLength(53 * 7 - 7 + 5);
  expect(new Date(days[0].from).getDay()).toBe(1);
  expect(new Date(days[days.length - 1].from).getDate()).toBe(2);
  expect(days.reduce((n, d) => n + d.tokens, 0)).toBe(19);
  expect(calendarStats(days)).toEqual({ active: 4, longest: 3, current: 3 });
  for (const unit of ["day", "week"] as const) {
    expect(summarizeUsage(rows, now, 7, unit).total).toBe(days.slice(-7).reduce((n, d) => n + d.tokens, 0));
  }
});

it("persists only bucket fields", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 4, 10, 12));
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
  });
  vi.resetModules();
  const mod = await import("./usage");
  const at = Date.now();
  mod.recordUsage([{ at, agent: "claude", tokens: 2, extra: "secret" } as UsageBucket]);
  mod.recordUsage([{ at, agent: "claude", tokens: 3 }]);
  vi.advanceTimersByTime(4000);
  const saved = JSON.parse(store.get("helm.usage.v1") ?? "[]");
  expect(saved).toEqual([{ at: Math.floor(at / 900000) * 900000, agent: "claude", tokens: 5 }]);
});

it("estimates model pricing, cache savings, and unpriced tokens", () => {
  const sonnet = estimateUsageCost({
    model: "claude-sonnet-4-6",
    tokens: 2_000_000,
    input: 500_000,
    output: 500_000,
    cacheRead: 1_000_000,
    cacheWrite: 0,
  });
  expect(sonnet.costUsd).toBeCloseTo(1.5 + 7.5 + 0.3, 5);
  expect(sonnet.savedUsd).toBeCloseTo(2.7, 5);
  expect(sonnet.unpricedTokens).toBe(0);

  const unknown = estimateUsageCost({ model: "my-local-model", tokens: 1000, input: 500, output: 500 });
  expect(unknown.costUsd).toBe(0);
  expect(unknown.unpricedTokens).toBe(1000);
});

it("summarizes breakdown dimensions and filters rows accurately", () => {
  const now = local(2026, 4, 10, 15);
  const rows: UsageBucket[] = [
    {
      at: local(2026, 4, 10, 14),
      agent: "claude",
      model: "claude-sonnet-4-6",
      project: "Helm",
      tokens: 1_000_000,
      input: 100_000,
      output: 50_000,
      cacheRead: 850_000,
      requests: 10,
    },
    {
      at: local(2026, 4, 9, 10),
      agent: "codex",
      model: "gpt-5.4",
      project: "Studio",
      tokens: 500_000,
      input: 100_000,
      output: 50_000,
      cacheRead: 350_000,
      requests: 5,
    },
  ];
  const full = summarizeUsage(rows, now, "all", "week");
  expect(full.total).toBe(1_500_000);
  expect(full.requests).toBe(15);
  expect(full.rangeDays).toBe(2);
  expect(full.cacheRate).toBeCloseTo(1_200_000 / 1_500_000, 5);
  expect(full.breakdown.model.map((i) => i.key)).toEqual(["claude-sonnet-4-6", "gpt-5.4"]);
  expect(full.breakdown.project.map((i) => i.key)).toEqual(["Helm", "Studio"]);
  expect(full.breakdown.agent.map((i) => i.key)).toEqual(["claude", "codex"]);
  expect(full.breakdown.type[0].key).toBe("cacheRead");

  const onlyCodex = filterUsageRows(rows, { dim: "agent", value: "codex" });
  expect(onlyCodex).toHaveLength(1);
  expect(onlyCodex[0].project).toBe("Studio");

  const onlyCache = filterUsageRows(rows, { dim: "type", value: "cacheRead" });
  expect(onlyCache.reduce((s, r) => s + r.tokens, 0)).toBe(1_200_000);
  expect(projectBasename("/Users/dev/Desktop/Helm/")).toBe("Helm");
});

it("persists usage theme presets and custom color overrides per color mode", () => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
  });
  expect(loadUsageTheme()).toEqual(defaultUsageTheme());
  saveUsageTheme({
    preset: "emerald",
    overrides: { light: { barHot: "#112233", line: "#445566" }, dark: {} },
  });
  const loaded = loadUsageTheme();
  expect(loaded.preset).toBe("emerald");
  expect(resolveUsagePalette(loaded, "light").colors.barHot).toBe("#112233");
  expect(usageThemeVars(loaded, "light")["--u-bar-hot"]).toBe("#112233");
  expect(usageThemeVars(loaded, "light")["--u-t4"]).toBe("#112233");
});

it("uses runtime pricing catalog, normalizes suffixes/prefixes, and avoids mispricing unknown gpt-5 variants", () => {
  setRuntimePricingCatalog({
    asOf: "2026-12-16",
    checkedAtMs: Date.now(),
    fromCache: false,
    refreshed: true,
    models: {
      "minimax-m4": { input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0.375 },
      "gemini-4-neon": { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 },
    },
  });
  expect(lookupModelPricing("qwenwork/minimax-m4")).toEqual({
    input: 0.3,
    output: 1.2,
    cacheRead: 0.03,
    cacheWrite: 0.375,
  });
  expect(lookupModelPricing("gemini-4-neon-high")).toEqual({
    input: 2,
    output: 12,
    cacheRead: 0.2,
    cacheWrite: 0,
  });
  expect(lookupModelPricing("gpt-6.2-sol")).not.toBeNull();
  expect(lookupModelPricing("gpt-5-unknown-custom")).toBeNull();
});

it("collects live Antigravity turn usage from acp_turn_end", () => {
  const before: ChatState = {
    ...createChatState({ harness: "antigravity", status: "running" }),
    sessionUsage: { inputTokens: 0, cacheTokens: 0, outputTokens: 0, totalCostUsd: 0, turns: 0 },
  };
  const after: ChatState = {
    ...before,
    status: "idle",
    sessionUsage: { inputTokens: 100, cacheTokens: 850, outputTokens: 50, totalCostUsd: 0, turns: 1 },
  };
  const batch: UsageBucket[] = [];
  collectUsage(
    batch,
    before,
    after,
    {
      kind: "acp_turn_end",
      stopReason: "end_turn",
      usage: { inputTokens: 100, outputTokens: 50, cachedReadTokens: 850 },
    },
    local(2026, 12, 16, 15),
    "/path/to/workspace/SampleApp",
  );
  expect(batch).toHaveLength(1);
  expect(batch[0].agent).toBe("antigravity");
  expect(batch[0].tokens).toBe(1000);
  expect(batch[0].input).toBe(100);
  expect(batch[0].output).toBe(50);
  expect(batch[0].cacheRead).toBe(850);
  expect(batch[0].project).toBe("SampleApp");
});

it("summarizes full multi-year history when range is all", () => {
  const now = local(2026, 11, 16, 18);
  const rows: UsageBucket[] = [
    row(local(2025, 2, 1, 10), 100, "claude"),
    row(local(2026, 11, 16, 12), 250, "antigravity"),
  ];
  expect(rangeStart(now, "all")).toBe(0);
  const all = summarizeUsage(rows, now, "all", "week");
  expect(all.total).toBe(350);
  expect(all.activeDays).toBe(2);
  expect(all.rangeDays).toBeGreaterThan(600);
  expect(all.firstAt).toBe(local(2025, 2, 1, 10));
});

it("summarizes Today and arbitrary selected days with 24-hour bars, hourly sparks, and per-day model breakdown", () => {
  const now = local(2026, 4, 10, 18);
  const rows: UsageBucket[] = [
    {
      at: local(2026, 4, 10, 9),
      agent: "claude",
      model: "claude-sonnet-4-6",
      tokens: 120_000,
      input: 20_000,
      output: 10_000,
      cacheRead: 90_000,
      requests: 3,
    },
    {
      at: local(2026, 4, 10, 15),
      agent: "codex",
      model: "gpt-5.4",
      tokens: 80_000,
      input: 30_000,
      output: 10_000,
      cacheRead: 40_000,
      requests: 2,
    },
    {
      at: local(2026, 4, 8, 11),
      agent: "antigravity",
      model: "gemini-4-neon",
      tokens: 500_000,
      input: 100_000,
      output: 50_000,
      cacheRead: 350_000,
      requests: 4,
    },
  ];

  expect(rangeStart(now, 1)).toBe(localDayStart(now));
  expect(isSameLocalDay(local(2026, 4, 10, 1), local(2026, 4, 10, 23))).toBe(true);
  expect(isSameLocalDay(local(2026, 4, 10, 1), local(2026, 4, 9, 23))).toBe(false);

  const today = summarizeUsage(rows, now, 1, "hour");
  expect(today.total).toBe(200_000);
  expect(today.requests).toBe(5);
  expect(today.activeDays).toBe(1);
  expect(today.activeHours).toBe(2);
  expect(today.bars).toHaveLength(24);
  expect(today.bars[9].tokens).toBe(120_000);
  expect(today.bars[9].requests).toBe(3);
  expect(today.bars[15].tokens).toBe(80_000);
  expect(today.sparkTokens).toHaveLength(24);
  expect(today.sparkTokens[9]).toBe(120_000);
  expect(today.sparkRequests[15]).toBe(2);
  expect(today.breakdown.model.map((m) => [m.key, m.tokens])).toEqual([
    ["claude-sonnet-4-6", 120_000],
    ["gpt-5.4", 80_000],
  ]);

  const historicalDay = summarizeUsage(rows, now, 90, "hour", local(2026, 4, 8, 0));
  expect(historicalDay.total).toBe(500_000);
  expect(historicalDay.requests).toBe(4);
  expect(historicalDay.activeHours).toBe(1);
  expect(historicalDay.bars).toHaveLength(24);
  expect(historicalDay.bars[11].tokens).toBe(500_000);
  expect(historicalDay.breakdown.model.map((m) => [m.key, m.tokens])).toEqual([
    ["gemini-4-neon", 500_000],
  ]);
});
