import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { RateLimitWindow } from "../chat/types";
import { QuotaRows, remainingQuotaPercent } from "./QuotaRows";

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

describe("QuotaRows", () => {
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

    const html = renderToStaticMarkup(createElement(QuotaRows, { windows }));

    expect(html).toContain("Gemini Models");
    expect(html).toContain("Claude and GPT models");
    expect(html).toContain("剩余 22%");
    expect(html).toContain("width:22%");
    expect(html).toContain("剩余 100%");
    expect(html).toContain("width:100%");
    expect(html).toContain("剩余 47%");
    expect(html).toContain("width:47%");
    expect(html).not.toContain("已用");
  });
});
