import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RateLimitWindow } from "../chat/types";
import { setLanguagePreference } from "../locale";
import { QuotaRows, formatQuotaReset, remainingQuotaPercent } from "./QuotaRows";

function expectedLocalTime(ms: number, lang: string): string {
  return new Intl.DateTimeFormat(lang, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(ms);
}

afterEach(() => {
  vi.useRealTimers();
  setLanguagePreference("zh-CN");
});

describe("remainingQuotaPercent", () => {
  it("converts used percentage to clamped rounded remaining percentage", () => {
    expect(remainingQuotaPercent(78)).toBe(22);
    expect(remainingQuotaPercent(0)).toBe(100);
    expect(remainingQuotaPercent(100)).toBe(0);
    expect(remainingQuotaPercent(71.83169424533844)).toBe(28);
    expect(remainingQuotaPercent(18.26573610305786)).toBe(82);
    expect(remainingQuotaPercent(-5)).toBe(100);
    expect(remainingQuotaPercent(125)).toBe(0);
    expect(remainingQuotaPercent(Number.NaN)).toBe(0);
    expect(remainingQuotaPercent(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe("formatQuotaReset", () => {
  const now = new Date(2026, 11, 21, 10, 0, 0).getTime();

  it("returns null for missing, invalid, zero, or past reset timestamps", () => {
    expect(formatQuotaReset(undefined, now)).toBeNull();
    expect(formatQuotaReset(0, now)).toBeNull();
    expect(formatQuotaReset(Number.NaN, now)).toBeNull();
    expect(formatQuotaReset(Number.POSITIVE_INFINITY, now)).toBeNull();
    expect(formatQuotaReset(now, now)).toBeNull();
    expect(formatQuotaReset(now - 1_000, now)).toBeNull();
  });

  it("keeps the first minute of a new five-hour window and counts down at minute boundaries", () => {
    const reset = now + 300 * 60_000;
    expect(formatQuotaReset(reset, now + 1, "zh-CN")?.relative).toBe("约 5h 0m 后重置");
    expect(formatQuotaReset(reset, now + 59_999, "zh-CN")?.relative).toBe("约 5h 0m 后重置");
    expect(formatQuotaReset(reset, now + 60_000, "zh-CN")?.relative).toBe("约 4h 59m 后重置");
    expect(formatQuotaReset(reset, reset - 60_000, "zh-CN")?.relative).toBe("约 1m 后重置");
    expect(formatQuotaReset(reset, reset - 59_999, "zh-CN")?.relative).toBe("即将重置");
  });

  it("formats countdown buckets with 24-hour local month/day HH:mm across locales", () => {
    const soon = now + 30_000;
    const mins = now + 45 * 60_000;
    const hours = now + (2 * 60 + 15) * 60_000;
    const days = now + (2 * 1440 + 5 * 60) * 60_000;
    const midnight = new Date(2026, 11, 22, 0, 5, 0).getTime();

    expect(formatQuotaReset(soon, now, "zh-CN")?.relative).toBe("即将重置");
    expect(formatQuotaReset(mins, now, "zh-CN")?.relative).toBe("约 45m 后重置");
    expect(formatQuotaReset(hours, now, "zh-CN")?.relative).toBe("约 2h 15m 后重置");
    expect(formatQuotaReset(days, now, "zh-CN")?.relative).toBe("约 2d 5h 后重置");
    expect(formatQuotaReset(hours, now, "zh-CN")?.localTime).toBe(expectedLocalTime(hours, "zh-CN"));
    expect(formatQuotaReset(hours, now, "zh-CN")?.iso).toBe(new Date(hours).toISOString());

    // Midnight always uses 00:xx instead of 24:xx.
    expect(formatQuotaReset(midnight, now, "en")?.localTime).toContain("00:05");
    expect(formatQuotaReset(midnight, now, "en")?.localTime).not.toContain("24:05");

    expect(formatQuotaReset(hours, now, "en")).toMatchObject({
      relative: "Resets in about 2h 15m",
      localTime: expectedLocalTime(hours, "en"),
    });
    expect(formatQuotaReset(hours, now, "ja")).toMatchObject({
      relative: "約2時間15分後にリセット",
      localTime: expectedLocalTime(hours, "ja"),
    });
    expect(formatQuotaReset(hours, now, "ko")).toMatchObject({
      relative: "약 2시간 15분 후 초기화",
      localTime: expectedLocalTime(hours, "ko"),
    });
  });
});

describe("QuotaRows", () => {
  it.each(["antigravity", "codex"] as const)("shows an unused %s window as a duration until there is usage", (harness) => {
    vi.useFakeTimers();
    const start = Date.UTC(2026, 0, 1);
    const window: RateLimitWindow = {
      key: "primary", window: "5h", label: "5 小时额度", group: "Models",
      usedPercent: 0, updatedAtMs: start, resetsAtMs: start + 300 * 60_000,
    };
    vi.setSystemTime(start + 3 * 60_000);
    const render = (entry: RateLimitWindow) =>
      renderToStaticMarkup(createElement(QuotaRows, { harness, windows: [entry] }));
    const idle = render(window);
    expect(idle).toContain("约 5h 0m 后重置");
    expect(idle).not.toContain("<time");
    expect(render({ ...window, resetsAtMs: undefined })).toContain("约 5h 0m 后重置");
    const active = render({ ...window, usedPercent: 0.2 });
    expect(active).toContain("约 4h 57m 后重置");
    expect(active).toContain(`dateTime="${new Date(window.resetsAtMs!).toISOString()}"`);
  });

  it("renders remaining quota percentages and matching progress bar widths", () => {
    const windows: RateLimitWindow[] = [
      {
        key: "gemini-weekly",
        group: "Gemini Models",
        label: "每周额度",
        usedPercent: 78,
        updatedAtMs: 1_000,
      },
      {
        key: "gemini-5h",
        group: "Gemini Models",
        label: "5 小时额度",
        usedPercent: 0,
        updatedAtMs: 1_000,
      },
      {
        key: "3p-weekly",
        group: "Claude and GPT models",
        label: "每周额度",
        usedPercent: 53,
        updatedAtMs: 1_000,
      },
    ];

    const html = renderToStaticMarkup(createElement(QuotaRows, { harness: "antigravity", windows }));

    expect(html).toContain("Gemini Models");
    expect(html).toContain("Claude and GPT models");
    expect(html).toContain("剩余 22%");
    expect(html).toContain("width:22%");
    expect(html).toContain("剩余 100%");
    expect(html).toContain("width:100%");
    expect(html).toContain("剩余 47%");
    expect(html).toContain("width:47%");
    expect(html).not.toContain("已用");
    expect(html).not.toContain("<time");
  });

  it("shows relative countdown and local reset time together, hides when absent or expired, and localizes", () => {
    const now = new Date(2026, 11, 21, 10, 0, 0).getTime();
    vi.useFakeTimers();
    vi.setSystemTime(now);

    const futureReset = now + (2 * 60 + 15) * 60_000;
    const windows: RateLimitWindow[] = [
      {
        key: "five_hour",
        group: "Claude",
        label: "5 小时额度",
        usedPercent: 25,
        resetsAtMs: futureReset,
        updatedAtMs: now,
      },
      {
        key: "no_reset",
        group: "Claude",
        label: "无时间窗口",
        usedPercent: 10,
        updatedAtMs: now,
      },
      {
        key: "expired",
        group: "Claude",
        label: "已过期窗口",
        usedPercent: 80,
        resetsAtMs: now - 60_000,
        updatedAtMs: now,
      },
    ];

    setLanguagePreference("zh-CN");
    const zh = renderToStaticMarkup(createElement(QuotaRows, { harness: "claude", windows }));
    expect(zh).toContain("约 2h 15m 后重置");
    expect(zh).toContain(`dateTime="${new Date(futureReset).toISOString()}"`);
    expect(zh).toContain(expectedLocalTime(futureReset, "zh-CN"));
    expect(zh).toContain("已重置，等待更新");
    expect(zh.match(/<time\b/g)?.length).toBe(1);

    setLanguagePreference("en");
    const en = renderToStaticMarkup(createElement(QuotaRows, { harness: "claude", windows }));
    expect(en).toContain("Resets in about 2h 15m");
    expect(en).toContain(expectedLocalTime(futureReset, "en"));
    expect(en).toContain("Reset, awaiting update");
    expect(en.match(/<time\b/g)?.length).toBe(1);
  });
});
