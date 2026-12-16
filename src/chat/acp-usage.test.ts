import { describe, expect, it } from "vitest";
import {
  extractLatestUsageTurnReply,
  harnessUsageToWindows,
  parseAcpUsageMarkdown,
} from "./acp-usage";
import type { Item } from "./types";

describe("parseAcpUsageMarkdown", () => {
  it("parses context usage, cumulative token breakdown, and quota buckets with local reset normalization", () => {
    const report = [
      "- Context: 24,000 / 200,000 tokens (12%)",
      "- Total tokens: 64,500 (input: 30,000, cached read: 18,000, cached write: 2,500, output: 14,000, incl. 4,000 thinking)",
      "- **Antigravity Pro**: Shared quota",
      "  - Weekly Limit Remaining: 82% (resets 2026-12-20 08:00 CST)",
      "  - Five Hour Limit Remaining: 65% (resets 2026-12-16 15:30 UTC)",
      "- **Antigravity Flash**",
      "  - Five Hour Limit Remaining: 100% (resets 1970-01-01 08:00 CST)",
    ].join("\n");

    const parsed = parseAcpUsageMarkdown(report);
    expect(parsed.contextUsage).toEqual({ used: 24000, size: 200000 });
    expect(parsed.sessionUsage).toEqual({
      inputTokens: 30000,
      cacheTokens: 20500,
      outputTokens: 14000,
      totalTokens: 64500,
    });
    expect(parsed.usage?.groups).toHaveLength(2);
    expect(parsed.usage?.groups[0]).toEqual({
      name: "Antigravity Pro",
      description: "Shared quota",
      buckets: [
        {
          id: "antigravity-pro:weekly-limit-remaining",
          name: "Weekly Limit Remaining",
          window: "weekly",
          remainingFraction: 0.82,
          resetTime: "2026-12-20T08:00:00",
        },
        {
          id: "antigravity-pro:five-hour-limit-remaining",
          name: "Five Hour Limit Remaining",
          window: "5h",
          remainingFraction: 0.65,
          resetTime: "2026-12-16T15:30:00Z",
        },
      ],
    });
    expect(parsed.usage?.groups[1].buckets[0].resetTime).toBeNull();

    const now = 1_700_000_000_000;
    const windows = harnessUsageToWindows("antigravity", parsed.usage!, now);
    expect(windows).toHaveLength(3);
    expect(windows[0].label).toBe("每周额度");
    expect(windows[0].usedPercent).toBeCloseTo(18, 4);
    expect(windows[0].resetsAtMs).toBe(Date.parse("2026-12-20T08:00:00"));
    expect(windows[1].label).toBe("5 小时额度");
    expect(windows[1].resetsAtMs).toBe(Date.parse("2026-12-16T15:30:00Z"));
    expect(windows[2].resetsAtMs).toBeUndefined();
  });

  it("handles missing quota and extracts only replies to /usage turns", () => {
    const parsed = parseAcpUsageMarkdown("- Context: 0 / 100 tokens (0%)\n- No account quota summary is available for this account.");
    expect(parsed.contextUsage).toEqual({ used: 0, size: 100 });
    expect(parsed.usage).toBeUndefined();

    const usageItems: Item[] = [
      { kind: "user", id: "u1", text: "/usage", images: [], timestamp: 1 },
      {
        kind: "assistant",
        id: "a1",
        messageId: "m1",
        blocks: [{ kind: "text", text: "- Context: 10 / 100 tokens (10%)" }],
        streamed: true,
        timestamp: 2,
      },
      { kind: "turn_end", id: "t1", durationMs: 5, costUsd: 0, inputTokens: 0, cacheTokens: 0, outputTokens: 0, isError: false },
    ];
    expect(extractLatestUsageTurnReply(usageItems)).toBe("- Context: 10 / 100 tokens (10%)");

    const normalItems: Item[] = [
      { kind: "user", id: "u1", text: "explain usage", images: [], timestamp: 1 },
      {
        kind: "assistant",
        id: "a1",
        messageId: "m1",
        blocks: [{ kind: "text", text: "- **Group**\n  - Weekly Limit Remaining: 50%" }],
        streamed: true,
        timestamp: 2,
      },
      { kind: "turn_end", id: "t1", durationMs: 5, costUsd: 0, inputTokens: 0, cacheTokens: 0, outputTokens: 0, isError: false },
    ];
    expect(extractLatestUsageTurnReply(normalItems)).toBeNull();
  });
});
