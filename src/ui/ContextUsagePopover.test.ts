import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { createChatState } from "../chat/reducer";

vi.mock("../app-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../app-store")>();
  const useAppProxy = new Proxy(actual.useApp, {
    apply(target, thisArg, args) {
      const selector = args[0] as ((state: ReturnType<typeof actual.useApp.getState>) => unknown) | undefined;
      if (typeof selector === "function") return selector(actual.useApp.getState());
      return target.apply(thisArg, args as never);
    },
  });
  return { ...actual, useApp: useAppProxy };
});

import type { TabState } from "../app-store";
import {
  ContextUsageTrigger,
  computeContextUsagePopoverLayout,
} from "./ContextUsagePopover";

function makeTab(overrides: Partial<TabState> = {}): TabState {
  return {
    id: "tab-1",
    harness: "codex",
    acpConfig: {},
    cwd: "/Users/demo/workspace",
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
      cwd: "/Users/demo/workspace",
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

describe("ContextUsageTrigger SSR rendering", () => {
  it("allows manual compaction before the CLI reports usage without inventing a window size", () => {
    const tab = makeTab();
    const html = renderToStaticMarkup(createElement(ContextUsageTrigger, {
      tab: { ...tab, chat: { ...tab.chat, contextUsage: undefined } },
      open: true, canCompact: true,
      onToggle: () => {}, onClose: () => {}, onCompact: () => {},
    }));
    expect(html).toContain("压缩上下文");
    expect(html).toContain("尚未报告上下文用量");
    expect(html).not.toContain("200,000 tokens");
  });
  it("renders scrollable narrow-compatible dialog attributes and wrapped token summary when open", () => {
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

    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain("overflow-y-auto");
    expect(html).toContain("flex-wrap items-baseline justify-between");
    expect(html).toContain("258,400 tokens");
    expect(html).toContain("63,970 tok");
  });
});
