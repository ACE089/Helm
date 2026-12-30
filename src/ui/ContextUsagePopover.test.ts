import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useApp, type TabState } from "../app-store";
import { createChatState } from "../chat/reducer";
import { setLanguagePreference } from "../locale";

vi.mock("../app-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../app-store")>();
  const useAppProxy = new Proxy(actual.useApp, {
    apply(target, thisArg, args) {
      const selector = args[0] as
        | ((state: ReturnType<typeof actual.useApp.getState>) => unknown)
        | undefined;
      if (typeof selector === "function") return selector(actual.useApp.getState());
      return target.apply(thisArg, args as never);
    },
  });
  return { ...actual, useApp: useAppProxy };
});

import {
  CONTEXT_METER_TICK_COUNT,
  ContextMeter,
  allocateMeterTicks,
  buildContextMeterModel,
  buildTokenSpeedTooltip,
  formatPctValue,
  formatTps,
  shouldApplyKeyboardFocus,
} from "./ContextMeter";
import {
  ContextUsageTrigger,
  computeContextUsagePopoverLayout,
  resolvePortalTabTargetIndex,
} from "./ContextUsagePopover";

afterEach(() => {
  setLanguagePreference("system");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeTab(overrides: Partial<TabState> = {}): TabState {
  return {
    id: "tab-1",
    harness: "codex",
    acpConfig: {},
    cwd: "/path/to/workspace",
    projectName: "workspace",
    title: null,
    mode: "default",
    model: null,
    effort: null,
    queuedPrompts: [],
    injectedPrompts: [],
    startingPrompt: null,
    live: false,
    lastActiveAt: 1_000,
    draft: "",
    segments: [],
    attachments: [],
    images: [],
    unread: false,
    lastError: false,
    chat: createChatState({
      cwd: "/path/to/workspace",
      harness: "codex",
      contextUsage: {
        inputTokens: 60_000,
        cacheReadTokens: 3_000,
        cacheCreationTokens: 0,
        outputTokens: 970,
        contextWindow: 258_400,
      },
      sessionUsage: {
        turns: 2,
        inputTokens: 60_000,
        cacheTokens: 3_000,
        outputTokens: 970,
        totalCostUsd: 0,
      },
    }),
    ...overrides,
  };
}

describe("computeContextUsagePopoverLayout", () => {
  it("right-aligns to trigger at preferred 320px width in a wide chat pane", () => {
    const layout = computeContextUsagePopoverLayout(
      { left: 900, right: 928, top: 820, bottom: 848 },
      { width: 1400, height: 900 },
      { left: 260, right: 1260, top: 0, bottom: 900 },
    );

    expect(layout.width).toBe(320);
    expect(layout.left).toBe(608);
    expect(layout.bottom).toBe(88);
    expect(layout.top).toBeUndefined();
    expect(layout.compact).toBe(false);
  });

  it("clamps inside a narrow split pane when toolbar wraps the trigger left", () => {
    const layout = computeContextUsagePopoverLayout(
      { left: 360, right: 388, top: 720, bottom: 748 },
      { width: 1350, height: 800 },
      { left: 280, right: 650, top: 0, bottom: 800 },
    );

    expect(layout.width).toBe(320);
    expect(layout.left).toBe(292);
    expect(layout.left + layout.width).toBeLessThanOrEqual(650 - 12);
    expect(layout.compact).toBe(false);
  });

  it("shrinks to 244px compact mode and centers inside a 260px minimum split pane", () => {
    const layout = computeContextUsagePopoverLayout(
      { left: 290, right: 318, top: 720, bottom: 748 },
      { width: 1200, height: 800 },
      { left: 260, right: 520, top: 0, bottom: 800 },
    );

    expect(layout.width).toBe(244);
    expect(layout.left).toBe(268);
    expect(layout.left).toBeGreaterThanOrEqual(260);
    expect(layout.left + layout.width).toBeLessThanOrEqual(520);
    expect(layout.compact).toBe(true);
  });

  it("caps width and clamps horizontal position on ultra-narrow viewports", () => {
    const layout = computeContextUsagePopoverLayout(
      { left: 20, right: 48, top: 520, bottom: 548 },
      { width: 260, height: 600 },
      { left: 0, right: 260, top: 0, bottom: 600 },
    );

    expect(layout.width).toBe(236);
    expect(layout.left).toBe(12);
    expect(layout.left + layout.width).toBeLessThanOrEqual(248);
    expect(layout.compact).toBe(true);
  });

  it("flips below the trigger when space above is cramped", () => {
    const layout = computeContextUsagePopoverLayout(
      { left: 900, right: 928, top: 80, bottom: 108 },
      { width: 1200, height: 600 },
    );

    expect(layout.top).toBe(116);
    expect(layout.bottom).toBeUndefined();
    expect(layout.maxHeight).toBe(472);
  });

  it("opens above with clamped maxHeight on short viewports when enough room exists", () => {
    const layout = computeContextUsagePopoverLayout(
      { left: 900, right: 928, top: 300, bottom: 328 },
      { width: 1200, height: 360 },
    );

    expect(layout.bottom).toBe(68);
    expect(layout.top).toBeUndefined();
    expect(layout.maxHeight).toBe(280);
  });
});

describe("resolvePortalTabTargetIndex", () => {
  it("cycles Tab and Shift+Tab cleanly within a portaled dialog", () => {
    expect(resolvePortalTabTargetIndex({ count: 0, currentIndex: -1, shiftKey: false })).toBeNull();
    expect(resolvePortalTabTargetIndex({ count: 3, currentIndex: -1, shiftKey: false })).toBe(0);
    expect(resolvePortalTabTargetIndex({ count: 3, currentIndex: -1, shiftKey: true })).toBe(2);
    expect(resolvePortalTabTargetIndex({ count: 3, currentIndex: 0, shiftKey: true })).toBe(2);
    expect(resolvePortalTabTargetIndex({ count: 3, currentIndex: 2, shiftKey: false })).toBe(0);
    expect(resolvePortalTabTargetIndex({ count: 3, currentIndex: 1, shiftKey: false })).toBeNull();
    expect(resolvePortalTabTargetIndex({ count: 3, currentIndex: 1, shiftKey: true })).toBeNull();
  });
});

describe("formatPctValue", () => {
  it("formats zero, <1, normal, near-limit, over-limit, and unknown-limit ratios consistently", () => {
    expect(formatPctValue(100, null)).toBeNull();
    expect(formatPctValue(0, 200_000)).toBe("0");
    expect(formatPctValue(100, 200_000, true)).toBe("<1");
    expect(formatPctValue(63_970, 258_400, true)).toBe("25");
    expect(formatPctValue(199_900, 200_000, true)).toBe("99");
    expect(formatPctValue(200_100, 200_000, true)).toBe("101");
    expect(formatPctValue(224_000, 200_000, true)).toBe("112");
  });
});

describe("buildContextMeterModel", () => {
  it("returns unreported state without fabricating a window size", () => {
    const model = buildContextMeterModel({
      contextUsage: undefined,
      isAcp: false,
      profileContextWindow: 200_000,
    });
    expect(model.hasReport).toBe(false);
    expect(model.contextLimit).toBeNull();
    expect(model.pctValue).toBeNull();
    expect(model.usedSegments).toEqual([]);
    expect(model.tailSegment).toBeNull();
  });

  it("splits Claude usage into real instructions/cache and conversation/output plus remaining", () => {
    const model = buildContextMeterModel({
      contextUsage: {
        inputTokens: 18_000,
        cacheReadTokens: 40_000,
        cacheCreationTokens: 5_000,
        outputTokens: 2_000,
        contextWindow: 200_000,
      },
      isAcp: false,
      profileAutoCompactWindow: 150_000,
    });
    expect(model.usedTokens).toBe(65_000);
    expect(model.pctValue).toBe("33");
    expect(model.autoCompactTokens).toBe(150_000);
    expect(model.autoCompactRatio).toBeCloseTo(0.75, 5);
    expect(model.usedSegments.map((s) => [s.id, s.tokens])).toEqual([
      ["instructions", 45_000],
      ["conversation", 20_000],
    ]);
    expect(model.tailSegment).toMatchObject({ id: "available", tokens: 135_000 });
  });

  it("never fabricates a 200k limit when contextWindow is missing or zero", () => {
    const model = buildContextMeterModel({
      contextUsage: {
        inputTokens: 12_000,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 500,
        contextWindow: 0,
      },
      isAcp: false,
    });
    expect(model.contextLimit).toBeNull();
    expect(model.pctValue).toBeNull();
    expect(model.tailSegment).toBeNull();
  });

  it("exposes overflow clearly when used tokens exceed the limit", () => {
    const model = buildContextMeterModel({
      contextUsage: {
        inputTokens: 90_000,
        cacheReadTokens: 130_000,
        cacheCreationTokens: 0,
        outputTokens: 4_000,
        contextWindow: 200_000,
      },
      isAcp: false,
    });
    expect(model.isOverLimit).toBe(true);
    expect(model.overTokens).toBe(24_000);
    expect(model.pctValue).toBe("112");
    expect(model.tailSegment).toMatchObject({ id: "overflow", tokens: 24_000 });
  });

  it("keeps ACP usage as total plus remaining without fabricating categories or profile caps", () => {
    const model = buildContextMeterModel({
      contextUsage: {
        inputTokens: 60_000,
        cacheReadTokens: 3_000,
        cacheCreationTokens: 0,
        outputTokens: 970,
        contextWindow: 258_400,
      },
      isAcp: true,
      profileContextWindow: 1_000_000,
      profileAutoCompactWindow: 800_000,
    });
    expect(model.contextLimit).toBe(258_400);
    expect(model.autoCompactTokens).toBeNull();
    expect(model.usedSegments.map((s) => [s.id, s.tokens])).toEqual([["used", 63_970]]);
    expect(model.tailSegment).toMatchObject({ id: "available", tokens: 194_430 });
  });

  it("resolves ACP auto-compaction thresholds from AGY_CLI_AUTO_COMPACT_OVERRIDE and usage_update without leaking Claude profile caps", () => {
    const percentModel = buildContextMeterModel({
      contextUsage: {
        inputTokens: 100_000,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        contextWindow: 1_000_000,
      },
      isAcp: true,
      profileAutoCompactWindow: 150_000,
      acpAutoCompactOverride: { kind: "percent", value: 80 },
    });
    expect(percentModel.autoCompactTokens).toBe(800_000);
    expect(percentModel.autoCompactRatio).toBeCloseTo(0.8, 5);

    const clampedTokensModel = buildContextMeterModel({
      contextUsage: {
        inputTokens: 40_000,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        contextWindow: 200_000,
        autoCompactWindow: 160_000,
      },
      isAcp: true,
      acpAutoCompactOverride: { kind: "tokens", value: 800_000 },
    });
    expect(clampedTokensModel.autoCompactTokens).toBe(200_000);
    expect(clampedTokensModel.autoCompactRatio).toBeCloseTo(1, 5);

    const reportedModel = buildContextMeterModel({
      contextUsage: {
        inputTokens: 40_000,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        contextWindow: 200_000,
        autoCompactWindow: 150_000,
      },
      isAcp: true,
    });
    expect(reportedModel.autoCompactTokens).toBe(150_000);
    expect(reportedModel.autoCompactRatio).toBeCloseTo(0.75, 5);
  });
});

describe("allocateMeterTicks", () => {
  it("allocates non-full unequal categories strictly by share of used total (45k + 5k / 100k -> 22 + 2 + 24)", () => {
    const ticks = allocateMeterTicks(
      [
        { id: "instructions", tokens: 45_000, color: "var(--blue)" },
        { id: "conversation", tokens: 5_000, color: "var(--ok)" },
      ],
      100_000,
    );
    expect(ticks).toHaveLength(CONTEXT_METER_TICK_COUNT);
    expect(ticks.filter((t) => t.segmentId === "instructions")).toHaveLength(22);
    expect(ticks.filter((t) => t.segmentId === "conversation")).toHaveLength(2);
    expect(ticks.filter((t) => t.segmentId === null)).toHaveLength(24);
  });

  it("handles other non-full unequal ratios accurately", () => {
    const ticks = allocateMeterTicks(
      [
        { id: "instructions", tokens: 10_000, color: "#688dff" },
        { id: "conversation", tokens: 30_000, color: "#3ec8ab" },
      ],
      200_000,
    );
    // 40k / 200k = 20% -> 10 used ticks; 25% / 75% of 10 -> 3 + 7 + 38
    expect(ticks.filter((t) => t.segmentId === "instructions")).toHaveLength(3);
    expect(ticks.filter((t) => t.segmentId === "conversation")).toHaveLength(7);
    expect(ticks.filter((t) => t.segmentId === null)).toHaveLength(38);
  });

  it("handles unknown limit, zero usage, tiny non-zero category, single-tick total, and overflow", () => {
    expect(allocateMeterTicks([{ id: "used", tokens: 10_000, color: "var(--blue)" }], null).every((t) => t.segmentId === null)).toBe(true);
    expect(allocateMeterTicks([{ id: "used", tokens: 0, color: "var(--blue)" }], 200_000).every((t) => t.segmentId === null)).toBe(true);

    const tinyCategory = allocateMeterTicks(
      [
        { id: "instructions", tokens: 100, color: "var(--blue)" },
        { id: "conversation", tokens: 199_900, color: "var(--ok)" },
      ],
      200_000,
    );
    expect(tinyCategory.filter((t) => t.segmentId === "instructions")).toHaveLength(1);
    expect(tinyCategory.filter((t) => t.segmentId === "conversation")).toHaveLength(47);

    const singleTick = allocateMeterTicks(
      [
        { id: "instructions", tokens: 100, color: "var(--blue)" },
        { id: "conversation", tokens: 400, color: "var(--ok)" },
      ],
      200_000,
    );
    expect(singleTick.filter((t) => t.segmentId === "conversation")).toHaveLength(1);
    expect(singleTick.filter((t) => t.segmentId === null)).toHaveLength(47);

    const overflow = allocateMeterTicks(
      [
        { id: "instructions", tokens: 150_000, color: "var(--blue)" },
        { id: "conversation", tokens: 150_000, color: "var(--ok)" },
      ],
      200_000,
    );
    expect(overflow.filter((t) => t.segmentId === "instructions")).toHaveLength(24);
    expect(overflow.filter((t) => t.segmentId === "conversation")).toHaveLength(24);
  });
});

describe("shouldApplyKeyboardFocus", () => {
  it("ignores pointer-driven focus so unlocking by click restores default total on mouse leave", () => {
    const focusVisibleEl = { matches: (sel: string) => sel === ":focus-visible" };
    const mouseFocusedEl = { matches: () => false };

    expect(shouldApplyKeyboardFocus(focusVisibleEl, true)).toBe(false);
    expect(shouldApplyKeyboardFocus(mouseFocusedEl, false)).toBe(false);
    expect(shouldApplyKeyboardFocus(focusVisibleEl, false)).toBe(true);
  });
});

describe("ContextUsageTrigger & ContextMeter SSR rendering", () => {
  it("keeps original small ring and allows compaction when usage is unreported", () => {
    const tab = makeTab();
    const html = renderToStaticMarkup(
      createElement(ContextUsageTrigger, {
        tab: { ...tab, chat: { ...tab.chat, contextUsage: undefined } },
        open: true,
        canCompact: true,
        onToggle: () => {},
        onClose: () => {},
        onCompact: () => {},
      }),
    );
    expect(html).toContain("<circle ");
    expect(html).not.toContain("<line ");
    expect(html).toContain("压缩上下文");
    expect(html).toContain("尚未报告上下文用量");
    expect(html).not.toContain("200,000 tokens");
    expect(html).not.toContain("剩余额度");
  });

  it("keeps <1% consistent across tooltip, toolbar trigger, and ring center", () => {
    const tab = makeTab({
      harness: "claude",
      chat: createChatState({
        cwd: "/path/to/workspace",
        harness: "claude",
        contextUsage: {
          inputTokens: 100,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          contextWindow: 200_000,
        },
      }),
    });
    const html = renderToStaticMarkup(
      createElement(ContextUsageTrigger, {
        tab,
        open: true,
        canCompact: false,
        onToggle: () => {},
        onClose: () => {},
        onCompact: () => {},
      }),
    );

    expect(html).toContain("上下文窗口：&lt;1% (100 / 200,000)");
    expect((html.match(/&lt;1%/g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect(html).not.toContain("上下文窗口：0%");
  });

  it("renders 18px 48-tick mini ring + pct, 68px 48-tick ring, sans typography, and ACP total + clean tail row without quota or center labels", () => {
    const refreshSpy = vi.spyOn(useApp.getState(), "refreshHarnessUsage").mockResolvedValue();
    const html = renderToStaticMarkup(
      createElement(ContextUsageTrigger, {
        tab: makeTab(),
        open: true,
        canCompact: false,
        onToggle: () => undefined,
        onClose: () => undefined,
        onCompact: () => undefined,
      }),
    );

    expect(refreshSpy).not.toHaveBeenCalled();
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('aria-controls="');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="false"');
    expect(html).toContain('tabindex="-1"');
    expect(html).toContain("overflow-y-auto");
    expect(html).toContain("sm:inline");
    expect(html).toContain('width="18" height="18" viewBox="0 0 80 80"');
    expect(html).toContain('width="68" height="68" viewBox="0 0 88 88"');
    expect(html).toContain('stroke-width="3.16"');
    expect(html).toContain('stroke="color-mix(in srgb, var(--ink) 14%, transparent)"');
    expect(html).toContain('stroke="#688dff"');
    expect(html).toContain("font-family:Geist, var(--font-sans)");
    expect(html).toContain("border-radius:22px");
    expect(html).toContain("bg-[#19191b]");
    expect(html).toContain("bg-[#101012]");
    expect(html).toContain("rounded-[16px]");
    expect(html).toContain("tracking-[0.065em]");
    expect(html).toContain("tracking-[-0.03em]");
    expect(html).not.toContain("font-mono");
    expect(html).not.toContain("border-t");
    expect(html).toContain("63,970 / 258,400 tokens");
    expect(html).toContain("194,430 tokens");
    expect(html).toContain("63,970 tok");
    expect(html).toContain("25%");
    expect(html).toContain('data-category="used"');
    expect(html).toContain('data-category="available"');
    // "已用" only appears in the ACP breakdown row, never as a ring center sublabel
    expect((html.match(/已用/g) ?? []).length).toBe(1);
    expect((html.match(/剩余可用/g) ?? []).length).toBe(1);
    expect(html).not.toContain("指令与缓存");
    expect(html).not.toContain("对话与输出");
    expect(html).not.toContain("剩余额度");
    expect(html).not.toContain("第三方端点");
    expect((html.match(/<line /g) ?? []).length).toBe(CONTEXT_METER_TICK_COUNT * 2);
  });

  it("renders Claude breakdown with 9px rounded-square swatches, 66px×5px aligned bars, 38px rows, and clean tokens tail row", () => {
    const model = buildContextMeterModel({
      contextUsage: {
        inputTokens: 20_000,
        cacheReadTokens: 70_000,
        cacheCreationTokens: 10_000,
        outputTokens: 5_000,
        contextWindow: 200_000,
      },
      isAcp: false,
      profileAutoCompactWindow: 160_000,
    });
    const html = renderToStaticMarkup(
      createElement(ContextMeter, {
        model,
        compact: false,
        canCompact: true,
        onCompact: () => {},
        lockedId: "instructions",
        hoveredId: null,
        focusedId: null,
        onLockToggle: () => {},
        onHoverChange: () => {},
        onFocusChange: () => {},
      }),
    );

    expect(html).toContain("40%");
    expect(html).toContain("压缩上下文");
    expect(html).toContain("105,000 / 200,000 tokens");
    expect(html).toContain("95,000 tokens");
    expect(html).toContain("指令与缓存");
    expect(html).toContain("对话与输出");
    expect(html).toContain("#688dff");
    expect(html).toContain("#3ec8ab");
    expect(html).toContain("h-[38px]");
    expect(html).toContain("h-[9px] w-[9px] shrink-0 rounded-[2.5px]");
    expect(html).toContain("w-[66px]");
    expect(html).toContain("h-[5px]");
    expect(html).not.toContain("font-mono");
    expect(html).not.toContain("border-t");
    // Only the 2 used rows have swatches and bars; the clean tail row has neither
    expect((html.match(/rounded-\[2\.5px\]/g) ?? []).length).toBe(2);
    expect((html.match(/w-\[66px\]/g) ?? []).length).toBe(2);
    expect((html.match(/剩余可用/g) ?? []).length).toBe(1);
    expect(html).not.toContain(">已用<");
    expect(html).toContain("达到 160,000 tokens 时自动压缩");
    expect(html).toContain('aria-pressed="true" data-category="instructions"');
    expect(html).toContain('aria-pressed="false" data-category="conversation"');
    expect((html.match(/<line /g) ?? []).length).toBe(CONTEXT_METER_TICK_COUNT + 1);
  });

  it("uses tight English tracking without Chinese-specific letter spacing in en locale", () => {
    setLanguagePreference("en");
    const html = renderToStaticMarkup(
      createElement(ContextUsageTrigger, {
        tab: makeTab(),
        open: true,
        canCompact: false,
        onToggle: () => {},
        onClose: () => {},
        onCompact: () => {},
      }),
    );

    expect(html).toContain("Context window");
    expect(html).toContain("tracking-[-0.02em]");
    expect(html).not.toContain("tracking-[0.065em]");
    expect(html).not.toContain("tracking-[0.02em]");
  });

  it("renders overflow arc, single-line center overflow pct, and compact shortened bar with readable long numbers", () => {
    const model = buildContextMeterModel({
      contextUsage: {
        inputTokens: 500_000,
        cacheReadTokens: 600_000,
        cacheCreationTokens: 0,
        outputTokens: 20_000,
        contextWindow: 1_000_000,
      },
      isAcp: false,
    });
    const html = renderToStaticMarkup(
      createElement(ContextMeter, {
        model,
        compact: true,
        canCompact: false,
        onCompact: () => {},
        lockedId: null,
        hoveredId: null,
        focusedId: null,
        onLockToggle: () => {},
        onHoverChange: () => {},
        onFocusChange: () => {},
      }),
    );

    expect(html).toContain('width="60" height="60"');
    expect(html).toContain("w-[30px]");
    expect(html).toContain("h-[5px]");
    expect(html).toContain("112%");
    expect(html).not.toContain(">超额<");
    expect(html).toContain("1,120,000 / 1,000,000 tokens");
    expect(html).toContain("超出上限");
    expect(html).toContain("+120,000 tokens");
    expect(html).toContain("whitespace-nowrap");
    expect(html).toContain('stroke="var(--danger)"');
    expect(html).not.toContain("剩余可用");
  });

  it("shows unknown limit once without fabricating a window size or switching away from the small ring", () => {
    const tab = makeTab({
      harness: "claude",
      chat: createChatState({
        cwd: "/path/to/workspace",
        harness: "claude",
        contextUsage: {
          inputTokens: 12_000,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 500,
          contextWindow: 0,
        },
      }),
    });
    const html = renderToStaticMarkup(
      createElement(ContextUsageTrigger, {
        tab,
        open: true,
        canCompact: false,
        onToggle: () => {},
        onClose: () => {},
        onCompact: () => {},
      }),
    );

    expect(html).toContain("<circle ");
    expect(html).toContain("12,500 tokens · 上限未报告");
    // Once in tooltip title and once in header sentence — never duplicated inside popover body
    expect((html.match(/上限未报告/g) ?? []).length).toBe(2);
    expect(html).not.toContain("200,000");
    expect(html).not.toContain("剩余可用");
  });

  it("renders a compact borderless token speed pill with detailed session tooltip", () => {
    expect(formatTps(84.24)).toBe("84.2");
    expect(formatTps(1248.6)).toBe("1249");

    const speed = {
      lastTps: 84.2,
      lastOutputTokens: 421,
      lastDurationMs: 5000,
      totalOutputTokens: 1263,
      totalDurationMs: 16_000,
      samples: 3,
    };
    const tooltip = buildTokenSpeedTooltip(speed);
    expect(tooltip).toContain("84.2 tok/s");
    expect(tooltip).toContain("78.9 tok/s");

    const tab = makeTab({
      chat: createChatState({
        cwd: "/path/to/workspace",
        harness: "claude",
        contextUsage: {
          inputTokens: 18_000,
          cacheReadTokens: 40_000,
          cacheCreationTokens: 0,
          outputTokens: 2_000,
          contextWindow: 200_000,
        },
        tokenSpeed: speed,
      }),
    });
    const html = renderToStaticMarkup(
      createElement(ContextUsageTrigger, {
        tab,
        open: true,
        canCompact: false,
        onToggle: () => {},
        onClose: () => {},
        onCompact: () => {},
      }),
    );

    expect(html).toContain('data-testid="context-token-speed"');
    expect(html).toContain(">84.2<");
    expect(html).toContain(">tok/s<");
    expect(html).not.toContain("生成速度");
  });
});
