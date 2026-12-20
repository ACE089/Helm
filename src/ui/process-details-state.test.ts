import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from "../settings";
import { defaultTranslation } from "../translation/config";
import { ProcessTimeline } from "./MessageList";
import {
  computeScrollAnchorAdjustment,
  findScrollAnchorIndex,
  getProcessScrollMemorySizeForTests,
  getProcessScrollState,
  MAX_PROCESS_SCROLL_ENTRIES,
  resetProcessScrollMemoryForTests,
  resolveProcessInitialScroll,
  saveProcessScrollState,
} from "./process-details-state";

describe("processOpenPosition setting", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
      },
    });
  });

  it("defaults to start, persists end, validates stored values, and stays independent of translation", () => {
    expect(DEFAULT_SETTINGS.processOpenPosition).toBe("start");
    expect(loadSettings().processOpenPosition).toBe("start");

    saveSettings({
      ...DEFAULT_SETTINGS,
      processOpenPosition: "end",
      translation: { ...defaultTranslation, enabled: false },
    });
    const loaded = loadSettings();
    expect(loaded.processOpenPosition).toBe("end");
    expect(loaded.translation.enabled).toBe(false);

    localStorage.setItem("claude-helm.settings", JSON.stringify({ processOpenPosition: "middle" }));
    expect(loadSettings().processOpenPosition).toBe("start");
  });
});

describe("process scroll memory and anchoring", () => {
  beforeEach(() => {
    resetProcessScrollMemoryForTests();
  });

  it("isolates entries per session and process and bounds memory with LRU eviction", () => {
    saveProcessScrollState("session-a", "proc-1", { scrollTop: 120, atBottom: false, followTail: false, anchorKey: "k1", anchorOffset: -8 });
    saveProcessScrollState("session-a", "proc-2", { scrollTop: 240, atBottom: false, followTail: false });
    saveProcessScrollState("session-b", "proc-1", { scrollTop: 360, atBottom: true, followTail: true });

    expect(getProcessScrollState("session-a", "proc-1")).toEqual({
      scrollTop: 120, atBottom: false, followTail: false, anchorKey: "k1", anchorOffset: -8,
    });
    expect(getProcessScrollState("session-a", "proc-2")?.scrollTop).toBe(240);
    expect(getProcessScrollState("session-b", "proc-1")?.followTail).toBe(true);
    expect(getProcessScrollState("session-b", "proc-2")).toBeUndefined();

    for (let i = 0; i < MAX_PROCESS_SCROLL_ENTRIES; i += 1) {
      saveProcessScrollState("s", `p-${i}`, { scrollTop: i, atBottom: false, followTail: false });
    }
    expect(getProcessScrollMemorySizeForTests()).toBe(MAX_PROCESS_SCROLL_ENTRIES);

    // Touch p-0 so p-1 becomes least recently used.
    expect(getProcessScrollState("s", "p-0")?.scrollTop).toBe(0);
    saveProcessScrollState("s", "p-new", { scrollTop: 999, atBottom: false, followTail: false });
    expect(getProcessScrollMemorySizeForTests()).toBe(MAX_PROCESS_SCROLL_ENTRIES);
    expect(getProcessScrollState("s", "p-0")?.scrollTop).toBe(0);
    expect(getProcessScrollState("s", "p-1")).toBeUndefined();
    expect(getProcessScrollState("s", "p-new")?.scrollTop).toBe(999);
  });

  it("sanitizes non-finite or negative scrollTop values", () => {
    saveProcessScrollState("s", "bad", {
      scrollTop: -40,
      atBottom: false,
      followTail: false,
      anchorKey: "k",
      anchorOffset: Number.NaN,
    });
    expect(getProcessScrollState("s", "bad")).toEqual({
      scrollTop: 0,
      atBottom: false,
      followTail: false,
    });
  });

  it("resolves first open from setting and prefers saved position on reopen", () => {
    expect(resolveProcessInitialScroll({ openPosition: "start", scrollHeight: 1000, clientHeight: 300 })).toEqual({
      scrollTop: 0, atBottom: false, followTail: false,
    });
    expect(resolveProcessInitialScroll({ openPosition: "end", scrollHeight: 1000, clientHeight: 300 })).toEqual({
      scrollTop: 700, atBottom: true, followTail: true,
    });
    expect(resolveProcessInitialScroll({
      saved: { scrollTop: 220, atBottom: false, followTail: false },
      openPosition: "end",
      scrollHeight: 1000,
      clientHeight: 300,
    })).toEqual({
      scrollTop: 220, atBottom: false, followTail: false,
    });
    expect(resolveProcessInitialScroll({
      saved: { scrollTop: 900, atBottom: false, followTail: false },
      openPosition: "start",
      scrollHeight: 500,
      clientHeight: 300,
    })).toEqual({
      scrollTop: 200, atBottom: true, followTail: false,
    });
    expect(resolveProcessInitialScroll({
      saved: { scrollTop: 200, atBottom: true, followTail: true },
      openPosition: "start",
      scrollHeight: 1200,
      clientHeight: 300,
    })).toEqual({
      scrollTop: 900, atBottom: true, followTail: true,
    });
  });

  it("binary-searches the scroll anchor and compensates height changes above the reading position", () => {
    const bottoms = [-140, -40, 110, 260, 420];
    let reads = 0;
    const index = findScrollAnchorIndex(bottoms.length, 0, (i) => {
      reads += 1;
      return bottoms[i];
    });
    expect(index).toBe(2);
    expect(reads).toBeLessThanOrEqual(3);
    expect(findScrollAnchorIndex(0, 0, () => 0)).toBe(-1);
    expect(findScrollAnchorIndex(2, 500, (i) => [-20, 100][i])).toBe(-1);

    // Block above grew by 45px -> anchor shifted from -30 to +15 -> scrollTop increases by 45.
    expect(computeScrollAnchorAdjustment(15, -30, 200, 800)).toBe(245);
    // Block above shrank by 30px -> anchor shifted from -30 to -60 -> scrollTop decreases by 30.
    expect(computeScrollAnchorAdjustment(-60, -30, 200, 800)).toBe(170);
    // Sub-pixel jitter is ignored and values clamp to valid bounds.
    expect(computeScrollAnchorAdjustment(-29.5, -30, 200, 800)).toBeNull();
    expect(computeScrollAnchorAdjustment(-200, 0, 50, 800)).toBe(0);
    expect(computeScrollAnchorAdjustment(500, 0, 700, 800)).toBe(800);
  });

  it("renders ProcessTimeline embedded thinking blocks cleanly in SSR with step keys and overflow-anchor disabled", () => {
    const html = renderToStaticMarkup(createElement(ProcessTimeline, {
      tabId: "tab-1",
      sessionKey: "session-1",
      live: true,
      steps: [
        { itemId: "a1", isStreamLive: false, block: { kind: "thinking", text: "First thought", done: true, startedAt: 0 } },
        { itemId: "a1", isStreamLive: true, block: { kind: "thinking", text: "Second thought", done: false, startedAt: 1 } },
      ],
    }));
    expect(html).toContain("[overflow-anchor:none]");
    expect(html).toContain('data-process-step-key="a1-think-0"');
    expect(html).toContain('data-process-step-key="a1-think-1"');
    expect(html).toContain("First thought");
    expect(html).toContain("Second thought");
  });
});
