import { describe, expect, it } from "vitest";
import {
  extractLatestUsageTurnReply,
  formatQuotaDurationMinutes,
  harnessUsageToInfoGroups,
  harnessUsageToWindows,
  normalizeQuotaWindowLabel,
  parseAcpUsageMarkdown,
} from "./acp-usage";
import { loadHarnessUsage, saveHarnessUsage } from "../settings";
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

  it("preserves informational-only quota groups without metered buckets across parsing and storage", () => {
    const report = [
      "- Context: 12,000 / 1,000,000 tokens (1%)",
      "- **Google Workspace**: Shared quota pool across your organization",
      "- **Third-party models**",
      "  - Pay-as-you-go via organization AI credits",
    ].join("\n");

    const parsed = parseAcpUsageMarkdown(report);
    expect(parsed.usage?.groups).toEqual([
      {
        name: "Google Workspace",
        description: "Shared quota pool across your organization",
        buckets: [],
      },
      {
        name: "Third-party models",
        description: "Pay-as-you-go via organization AI credits",
        buckets: [],
      },
    ]);
    expect(harnessUsageToWindows("antigravity", parsed.usage!, 1000)).toEqual([]);
    const infoGroups = harnessUsageToInfoGroups(parsed.usage!);
    expect(infoGroups).toEqual([
      { name: "Google Workspace", description: "Shared quota pool across your organization" },
      { name: "Third-party models", description: "Pay-as-you-go via organization AI credits" },
    ]);

    const prevStorage = globalThis.localStorage;
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
      },
    });
    try {
      saveHarnessUsage({
        antigravity: { windows: [], infoGroups, fetchedAtMs: 1_797_836_000_000 },
      });
      const loaded = loadHarnessUsage();
      expect(loaded.antigravity).toEqual({
        windows: [],
        infoGroups,
        fetchedAtMs: 1_797_836_000_000,
      });
    } finally {
      Object.defineProperty(globalThis, "localStorage", { configurable: true, value: prevStorage });
    }
  });
});

describe("Codex quota duration formatting and normalization", () => {
  it("formats non-standard minute windows cleanly across locales without raw 4-digit minutes", () => {
    expect(formatQuotaDurationMinutes(300, "zh-CN")).toBe("5 小时额度");
    expect(formatQuotaDurationMinutes(1440, "zh-CN")).toBe("每日额度");
    expect(formatQuotaDurationMinutes(2400, "zh-CN")).toBe("1 天 16 小时额度");
    expect(formatQuotaDurationMinutes(2880, "zh-CN")).toBe("2 天额度");
    expect(formatQuotaDurationMinutes(10080, "zh-CN")).toBe("每周额度");
    expect(formatQuotaDurationMinutes(20160, "zh-CN")).toBe("2 周额度");
    expect(formatQuotaDurationMinutes(43200, "zh-CN")).toBe("30 天额度");
    expect(formatQuotaDurationMinutes(90, "zh-CN")).toBe("1 小时 30 分钟额度");
    expect(formatQuotaDurationMinutes(30, "zh-CN")).toBe("30 分钟额度");

    expect(formatQuotaDurationMinutes(2400, "en")).toBe("1d 16h quota");
    expect(formatQuotaDurationMinutes(2880, "en")).toBe("2-day quota");
    expect(formatQuotaDurationMinutes(1440, "en")).toBe("Daily quota");
    expect(formatQuotaDurationMinutes(2400, "ja")).toBe("1日16時間の利用枠");
    expect(formatQuotaDurationMinutes(2400, "ko")).toBe("1일 16시간 한도");
  });

  it("normalizes legacy cached minute labels and invalid Codex reset timestamps", () => {
    expect(normalizeQuotaWindowLabel("2400 分钟额度", "zh-CN")).toBe("1 天 16 小时额度");
    expect(normalizeQuotaWindowLabel("2880 分钟额度", "zh-CN")).toBe("2 天额度");
    expect(normalizeQuotaWindowLabel("2400-minute quota", "en")).toBe("1d 16h quota");
    expect(normalizeQuotaWindowLabel("primary", "zh-CN")).toBe("主要额度");
    expect(normalizeQuotaWindowLabel("secondary", "en")).toBe("Secondary quota");

    const now = 1_797_836_000_000;
    const windows = harnessUsageToWindows(
      "codex",
      {
        groups: [
          {
            name: "Codex",
            description: null,
            buckets: [
              { id: "codex-primary", name: "2400 分钟额度", window: "mins:2400", remainingFraction: 0, resetTime: "1797900000" },
              { id: "codex-secondary", name: "primary", window: "primary", remainingFraction: 0.5, resetTime: "0" },
              { id: "codex-ms", name: "2 天额度", window: "mins:2880", remainingFraction: 0.75, resetTime: "1797950000000" },
            ],
          },
        ],
      },
      now,
    );
    expect(windows[0].label).toBe("1 天 16 小时额度");
    expect(windows[0].resetsAtMs).toBe(1_797_900_000_000);
    expect(windows[1].label).toBe("主要额度");
    expect(windows[1].resetsAtMs).toBeUndefined();
    expect(windows[2].label).toBe("2 天额度");
    expect(windows[2].resetsAtMs).toBe(1_797_950_000_000);

    // Cached localStorage payloads from older builds also normalize automatically on load.
    const prevStorage = globalThis.localStorage;
    const store = new Map<string, string>([
      [
        "claude-helm.harness-usage",
        JSON.stringify({
          codex: {
            fetchedAtMs: now,
            windows: [
              { key: "codex-primary", group: "Codex", label: "2400 分钟额度", usedPercent: 100, updatedAtMs: now },
            ],
          },
        }),
      ],
    ]);
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: { getItem: (k: string) => store.get(k) ?? null },
    });
    try {
      const loaded = loadHarnessUsage();
      expect(loaded.codex?.windows[0].label).toBe("1 天 16 小时额度");
    } finally {
      Object.defineProperty(globalThis, "localStorage", { configurable: true, value: prevStorage });
    }
  });
});
