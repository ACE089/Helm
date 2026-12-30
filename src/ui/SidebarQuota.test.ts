import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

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

import { useApp } from "../app-store";
import type { ProviderState } from "../bridge/types";
import type { HarnessQuota, RateLimitWindow } from "../chat/types";
import { setLanguagePreference } from "../locale";
import { refreshHarnessQuota } from "./QuotaPanel";
import { SidebarQuota } from "./SidebarQuota";
import {
  formatQuotaGroupLabel,
  resolveCurrentModelHint,
  selectSidebarQuota,
} from "./sidebar-quota";

const NOW = 1_760_000_000_000;
const HOUR = 3_600_000;

function win(
  partial: Partial<RateLimitWindow> & Pick<RateLimitWindow, "key" | "label" | "group" | "usedPercent">,
): RateLimitWindow {
  return {
    updatedAtMs: NOW,
    ...partial,
  };
}

function makeQuota(windows: RateLimitWindow[], extra: Partial<HarnessQuota> = {}): HarnessQuota {
  return {
    windows,
    fetchedAtMs: NOW,
    ...extra,
  };
}

const thirdPartyProvider: ProviderState = {
  activeProfileId: "custom-1",
  profiles: [
    {
      id: "custom-1",
      name: "Custom",
      baseUrl: "https://example.com",
      host: "example.com",
      loopback: false,
      keyTail: "test",
      model: "claude-sonnet-4",
      opusModel: null,
      sonnetModel: null,
      haikuModel: null,
      subagentModel: null,
      effortLevel: null,
      modelCapabilities: null,
      apiTimeoutMs: null,
      contextWindow: null,
      autoCompactWindow: null,
      route: "direct",
    },
  ],
  appliedAtMs: NOW,
  changes: [],
  drift: [],
  settingsFingerprint: "fp",
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setLanguagePreference("zh-CN");
});

describe("formatQuotaGroupLabel", () => {
  it("compacts model-pool suffixes while keeping shared groups unsplit", () => {
    expect(formatQuotaGroupLabel("Gemini Models")).toBe("Gemini");
    expect(formatQuotaGroupLabel("Claude and GPT models")).toBe("Claude & GPT");
    expect(formatQuotaGroupLabel("Claude and GPT Models")).toBe("Claude & GPT");
    expect(formatQuotaGroupLabel("  OpenAI Models  ")).toBe("OpenAI");
    expect(formatQuotaGroupLabel("Antigravity Pro")).toBe("Antigravity Pro");
    expect(formatQuotaGroupLabel("Claude 订阅额度")).toBe("Claude 订阅额度");
  });
});

describe("selectSidebarQuota", () => {
  it("hides when capability is missing, data is missing, empty, or third-party Claude provider is active", () => {
    const valid = makeQuota([win({ key: "five_hour", label: "5 小时额度", group: "Claude 订阅额度", usedPercent: 20 })]);

    expect(selectSidebarQuota({ harness: "pi", quota: valid, now: NOW })).toBeNull();
    expect(selectSidebarQuota({ harness: "claude", quota: undefined, now: NOW })).toBeNull();
    expect(selectSidebarQuota({ harness: "claude", quota: makeQuota([]), now: NOW })).toBeNull();
    expect(selectSidebarQuota({ harness: "claude", quota: valid, provider: thirdPartyProvider, now: NOW })).toBeNull();
    expect(
      selectSidebarQuota({
        harness: "claude",
        quota: makeQuota(valid.windows, { error: "offline" }),
        provider: thirdPartyProvider,
        now: NOW,
      }),
    ).toBeNull();
  });

  it("keeps an error state without exposing stale windows or percentages", () => {
    const valid = makeQuota([win({ key: "five_hour", label: "5 小时额度", group: "Claude 订阅额度", usedPercent: 20 })]);

    expect(
      selectSidebarQuota({ harness: "claude", quota: makeQuota(valid.windows, { error: "offline" }), now: NOW }),
    ).toEqual({
      status: "error",
      harnessName: "Claude",
      name: "Claude",
      rawName: "Claude",
      loading: false,
      error: "offline",
    });

    expect(
      selectSidebarQuota({
        harness: "claude",
        quota: makeQuota(valid.windows, { error: "offline", loading: true }),
        now: NOW,
      }),
    ).toEqual({
      status: "error",
      harnessName: "Claude",
      name: "Claude",
      rawName: "Claude",
      loading: true,
      error: "offline",
    });
  });

  it("reports expired state when windows expired and hides malformed/overage-only windows", () => {
    expect(
      selectSidebarQuota({
        harness: "claude",
        quota: makeQuota([
          win({ key: "five_hour", label: "5 小时额度", group: "Claude 订阅额度", usedPercent: 50, resetsAtMs: NOW }),
          win({ key: "seven_day", label: "每周额度", group: "Claude 订阅额度", usedPercent: 20, resetsAtMs: NOW - 1_000 }),
          win({ key: "bad_nan", label: "Bad", group: "Claude 订阅额度", usedPercent: Number.NaN }),
          win({ key: "bad_reset", label: "Bad Reset", group: "Claude 订阅额度", usedPercent: 10, resetsAtMs: Number.NaN }),
          win({ key: " ", label: "Empty Key", group: "Claude 订阅额度", usedPercent: 10 }),
          win({ key: "overage", label: "超额用量", group: "Claude 订阅额度", usedPercent: 40 }),
        ]),
        now: NOW,
      }),
    ).toEqual({
      status: "expired",
      harnessName: "Claude",
      name: "Claude",
      rawName: "Claude",
      loading: false,
    });

    expect(
      selectSidebarQuota({
        harness: "claude",
        quota: makeQuota([
          win({ key: "bad_nan", label: "Bad", group: "Claude 订阅额度", usedPercent: Number.NaN }),
          win({ key: "overage", label: "超额用量", group: "Claude 订阅额度", usedPercent: 40 }),
        ]),
        now: NOW,
      }),
    ).toBeNull();
  });

  it("shows both periods even when the five-hour quota is exhausted", () => {
    const selected = selectSidebarQuota({
      harness: "claude",
      quota: makeQuota([
        win({ key: "seven_day", label: "每周额度", group: "Claude 订阅额度", usedPercent: 40, resetsAtMs: NOW + 48 * HOUR }),
        win({ key: "five_hour", label: "5 小时额度", group: "Claude 订阅额度", usedPercent: 100, resetsAtMs: NOW + 2 * HOUR }),
      ]),
      now: NOW,
    });

    expect(selected?.status).toBe("ready");
    if (selected?.status !== "ready") return;
    expect(selected.current?.rows).toMatchObject([
      { key: "five_hour", label: "5 小时", remaining: 0, remainingText: "剩余 0%" },
      { key: "seven_day", label: "每周", remaining: 60, remainingText: "剩余 60%" },
    ]);
    expect(selected.others).toEqual([]);
  });

  it("keeps the same order when remaining percentages tie", () => {
    const selected = selectSidebarQuota({
      harness: "claude",
      quota: makeQuota([
        win({ key: "seven_day", label: "每周额度", group: "Claude 订阅额度", usedPercent: 50, resetsAtMs: NOW + 72 * HOUR }),
        win({ key: "five_hour", label: "5 小时额度", group: "Claude 订阅额度", usedPercent: 50, resetsAtMs: NOW + 2 * HOUR }),
      ]),
      now: NOW,
    });

    expect(selected?.status).toBe("ready");
    if (selected?.status !== "ready") return;
    expect(selected.current?.rows.map((row) => row.key)).toEqual(["five_hour", "seven_day"]);
  });

  it.each([
    { harness: "antigravity", group: "Gemini Models", window: "5h" },
    { harness: "codex", group: "Codex", window: "mins:300" },
  ] as const)("keeps the unused $harness five-hour window full while the weekly timer runs", ({ harness, group, window }) => {
    const quota = makeQuota([
      win({ key: "primary", window, group, label: "5 小时额度", usedPercent: 0, resetsAtMs: NOW + 5 * HOUR }),
      win({ key: "secondary", window: "weekly", group, label: "每周额度", usedPercent: 31, resetsAtMs: NOW + 99 * HOUR }),
    ]);
    for (const [hours, weekly] of [[0, "4d 3h"], [1, "4d 2h"], [5, "3d 22h"]] as const) {
      const selected = selectSidebarQuota({ harness, modelHint: "Gemini", quota, now: NOW + hours * HOUR });
      expect(selected?.status === "ready" && selected.current?.rows).toMatchObject([
        { remaining: 100, reset: { relative: "约 5h 0m 后重置", text: "约 5h 0m 后重置" } },
        { remaining: 69, reset: { relative: `约 ${weekly} 后重置` } },
      ]);
    }
  });

  it("keeps server reset times for other periods and harnesses even at full quota", () => {
    const fiveHour = win({
      key: "five_hour", window: "5h", group: "Plan", label: "5 小时额度", usedPercent: 0, resetsAtMs: NOW + 2 * HOUR,
    });
    const weekly = { ...fiveHour, key: "weekly", window: "weekly", label: "每周额度" };
    for (const harness of ["antigravity", "codex", "claude"] as const) {
      const quota = makeQuota(harness === "claude" ? [fiveHour, weekly] : [weekly]);
      const selected = selectSidebarQuota({ harness, quota, now: NOW });
      expect(selected?.status === "ready" && selected.current?.rows.map((row) => row.reset?.relative))
        .toEqual(quota.windows.map(() => "约 2h 0m 后重置"));
    }
  });

  it("marks active group expired without promoting another valid group, while keeping it expandable", () => {
    const selected = selectSidebarQuota({
      harness: "antigravity",
      modelHint: "Gemini Helium",
      quota: makeQuota([
        win({ key: "gemini-5h", label: "5 小时额度", group: "Gemini Models", usedPercent: 80, resetsAtMs: NOW - 1_000 }),
        win({ key: "3p-weekly", label: "每周额度", group: "Claude and GPT models", usedPercent: 30, resetsAtMs: NOW + 24 * HOUR }),
      ]),
      now: NOW,
    });

    expect(selected?.status).toBe("ready");
    if (selected?.status !== "ready") return;
    expect(selected.name).toBe("Gemini");
    expect(selected.rawName).toBe("Gemini Models");
    expect(selected.current).toBeNull();
    expect(selected.currentExpired).toBe(true);
    expect(selected.unmatched).toBe(false);
    expect(selected.others).toHaveLength(1);
    expect(selected.others[0].rawName).toBe("Claude and GPT models");
    expect(selected.others[0].label).toBe("Claude & GPT");
    expect(selected.others[0].rows[0].remaining).toBe(70);
  });

  it("exposes a non-matching single group only under others without spoofing current", () => {
    const claudeGptOnly = makeQuota([
      win({ key: "3p-weekly", label: "每周额度", group: "Claude and GPT models", usedPercent: 30, resetsAtMs: NOW + 24 * HOUR }),
    ]);
    const geminiOnly = makeQuota([
      win({ key: "gemini-weekly", label: "每周额度", group: "Gemini Models", usedPercent: 30, resetsAtMs: NOW + 24 * HOUR }),
    ]);

    for (const modelHint of ["Gemini Helium", undefined]) {
      const unmatched = selectSidebarQuota({ harness: "antigravity", modelHint, quota: claudeGptOnly, now: NOW });
      expect(unmatched?.status).toBe("ready");
      if (unmatched?.status !== "ready") continue;
      expect(unmatched.current).toBeNull();
      expect(unmatched.unmatched).toBe(true);
      expect(unmatched.others.map((group) => group.rawName)).toEqual(["Claude and GPT models"]);
    }

    const unmatchedGemini = selectSidebarQuota({ harness: "antigravity", modelHint: "Claude Sonnet 4.6", quota: geminiOnly, now: NOW });
    expect(unmatchedGemini?.status).toBe("ready");
    if (unmatchedGemini?.status === "ready") {
      expect(unmatchedGemini.current).toBeNull();
      expect(unmatchedGemini.unmatched).toBe(true);
      expect(unmatchedGemini.others.map((group) => group.rawName)).toEqual(["Gemini Models"]);
    }

    const matched = selectSidebarQuota({ harness: "antigravity", modelHint: "Gemini Helium", quota: geminiOnly, now: NOW });
    expect(matched?.status).toBe("ready");
    if (matched?.status === "ready") {
      expect(matched.current?.rows[0].key).toBe("gemini-weekly");
      expect(matched.current?.rows[0].remaining).toBe(70);
      expect(matched.others).toEqual([]);
    }
  });

  it("filters Claude model-specific windows so other models' limits are never shown", () => {
    const claudeQuota = makeQuota([
      win({ key: "five_hour", label: "5 小时额度", group: "Claude 订阅额度", usedPercent: 40 }),
      win({ key: "seven_day", label: "每周额度", group: "Claude 订阅额度", usedPercent: 60 }),
      win({ key: "seven_day_opus", label: "Opus 每周额度", group: "Claude 订阅额度", usedPercent: 95 }),
      win({ key: "seven_day_sonnet", label: "Sonnet 每周额度", group: "Claude 订阅额度", usedPercent: 85 }),
    ]);

    const unknownModel = selectSidebarQuota({ harness: "claude", quota: claudeQuota, modelHint: undefined, now: NOW });
    expect(unknownModel?.status === "ready" && unknownModel.current?.rows[1].key).toBe("seven_day");
    expect(unknownModel?.status === "ready" && unknownModel.current?.rows[1].remaining).toBe(40);

    const sonnetModel = selectSidebarQuota({ harness: "claude", quota: claudeQuota, modelHint: "claude-sonnet-4-6", now: NOW });
    expect(sonnetModel?.status === "ready" && sonnetModel.current?.rows[1].key).toBe("seven_day_sonnet");
    expect(sonnetModel?.status === "ready" && sonnetModel.current?.rows[1].remaining).toBe(15);

    const opusModel = selectSidebarQuota({ harness: "claude", quota: claudeQuota, modelHint: "opus", now: NOW });
    expect(opusModel?.status === "ready" && opusModel.current?.rows[1].key).toBe("seven_day_opus");
    expect(opusModel?.status === "ready" && opusModel.current?.rows[1].remaining).toBe(5);

    const opusOnly = makeQuota([
      win({ key: "seven_day_opus", label: "Opus 每周额度", group: "Claude 订阅额度", usedPercent: 20 }),
    ]);
    expect(selectSidebarQuota({ harness: "claude", quota: opusOnly, modelHint: undefined, now: NOW })).toBeNull();
    expect(selectSidebarQuota({ harness: "claude", quota: opusOnly, modelHint: "haiku", now: NOW })).toBeNull();
  });

  it("groups Antigravity strictly by returned group, switches with model, and exposes unmatched valid groups", () => {
    const agyQuota = makeQuota([
      win({ key: "gemini-weekly", label: "每周额度", group: "Gemini Models", usedPercent: 72, resetsAtMs: NOW + 72 * HOUR }),
      win({ key: "gemini-5h", label: "5 小时额度", group: "Gemini Models", usedPercent: 18, resetsAtMs: NOW + 2 * HOUR }),
      win({ key: "3p-weekly", label: "每周额度", group: "Claude and GPT models", usedPercent: 90, resetsAtMs: NOW + 120 * HOUR }),
      win({ key: "3p-5h", label: "5 小时额度", group: "Claude and GPT models", usedPercent: 0 }),
    ]);

    for (const modelHint of [undefined, "unknown-model", "Some and Other"]) {
      const unmatched = selectSidebarQuota({ harness: "antigravity", quota: agyQuota, modelHint, now: NOW });
      expect(unmatched?.status).toBe("ready");
      if (unmatched?.status !== "ready") continue;
      expect(unmatched.current).toBeNull();
      expect(unmatched.unmatched).toBe(true);
      expect(unmatched.others.map((g) => g.rawName)).toEqual(["Gemini Models", "Claude and GPT models"]);
    }

    const gemini = selectSidebarQuota({ harness: "antigravity", quota: agyQuota, modelHint: "gemini-4-neon Gemini 4 Neon", now: NOW });
    expect(gemini?.status).toBe("ready");
    if (gemini?.status === "ready") {
      expect(gemini.name).toBe("Gemini");
      expect(gemini.rawName).toBe("Gemini Models");
      expect(gemini.current?.rows.map((row) => row.key)).toEqual(["gemini-5h", "gemini-weekly"]);
      expect(gemini.current?.rows[1].remaining).toBe(28);
      expect(gemini.current?.rows[1].ariaLabel).toBe("Antigravity · Gemini Models · 每周额度");
      expect(gemini.others).toHaveLength(1);
      expect(gemini.others[0].rawName).toBe("Claude and GPT models");
      expect(gemini.others[0].label).toBe("Claude & GPT");
      expect(gemini.others[0].rows.map((row) => row.key)).toEqual(["3p-5h", "3p-weekly"]);
    }

    for (const hint of ["MODEL_PLACEHOLDER_M1 Claude Sonnet 4.6", "gpt-5"]) {
      const shared = selectSidebarQuota({ harness: "antigravity", quota: agyQuota, modelHint: hint, now: NOW });
      expect(shared?.status).toBe("ready");
      if (shared?.status !== "ready") continue;
      expect(shared.name).toBe("Claude & GPT");
      expect(shared.rawName).toBe("Claude and GPT models");
      expect(shared.current?.rows[1].key).toBe("3p-weekly");
      expect(shared.current?.rows[1].remaining).toBe(10);
      expect(shared.others.map((g) => g.rawName)).toEqual(["Gemini Models"]);
    }

    const tiedQuota = makeQuota([
      win({ key: "pro-5h", label: "5 小时额度", group: "Antigravity Pro", usedPercent: 20 }),
      win({ key: "flash-5h", label: "5 小时额度", group: "Antigravity Flash", usedPercent: 80 }),
    ]);
    const tied = selectSidebarQuota({ harness: "antigravity", quota: tiedQuota, modelHint: "Antigravity", now: NOW });
    expect(tied?.status).toBe("ready");
    if (tied?.status === "ready") {
      expect(tied.current).toBeNull();
      expect(tied.unmatched).toBe(true);
      expect(tied.others.map((g) => g.rawName)).toEqual(["Antigravity Pro", "Antigravity Flash"]);
    }

    const pro = selectSidebarQuota({ harness: "antigravity", quota: tiedQuota, modelHint: "Antigravity Pro", now: NOW });
    expect(pro?.status === "ready" && pro.current?.rows[0].key).toBe("pro-5h");
  });

  it("does not filter secondary groups with the active model qualifiers and omits all-expired secondary groups", () => {
    const selected = selectSidebarQuota({
      harness: "antigravity",
      modelHint: "Gemini 4 Neon",
      quota: makeQuota([
        win({ key: "gemini-5h", label: "5 小时额度", group: "Gemini Models", usedPercent: 10 }),
        win({ key: "opus-weekly", label: "Opus 每周额度", group: "Claude and GPT models", usedPercent: 40 }),
        win({ key: "expired-5h", label: "5 小时额度", group: "Legacy Models", usedPercent: 90, resetsAtMs: NOW - 1_000 }),
      ]),
      now: NOW,
    });

    expect(selected?.status).toBe("ready");
    if (selected?.status !== "ready") return;
    expect(selected.others).toHaveLength(1);
    expect(selected.others[0].rawName).toBe("Claude and GPT models");
    expect(selected.others[0].rows[0].key).toBe("opus-weekly");
  });

  it("shows only weekly when five-hour data is absent or expired, without relabeling other durations", () => {
    const weekly = win({ key: "codex-secondary", window: "weekly", label: "Weekly quota", group: "Codex", usedPercent: 52 });
    const expired = win({ key: "codex-primary", window: "5h", label: "5-hour quota", group: "Codex", usedPercent: 100, resetsAtMs: NOW });
    const daily = win({ key: "other", window: "mins:1440", label: "每日额度", group: "Codex", usedPercent: 95 });
    for (const windows of [[weekly], [daily, expired, weekly], [{ ...weekly, window: undefined }]]) {
      const selected = selectSidebarQuota({ harness: "codex", quota: makeQuota(windows), now: NOW });
      expect(selected?.status === "ready" && selected.current?.rows).toMatchObject([{ key: "codex-secondary", label: "每周", remaining: 48 }]);
    }
    const dailyOnly = selectSidebarQuota({ harness: "codex", quota: makeQuota([daily]), now: NOW });
    expect(dailyOnly?.status === "ready" && dailyOnly.current?.rows)
      .toMatchObject([{ label: "每日额度", remaining: 5 }]);
  });

  it("supports Codex single-group windows and pushed Claude windows with fetchedAtMs = 0", () => {
    const codex = selectSidebarQuota({
      harness: "codex",
      quota: makeQuota([win({ key: "codex-primary", label: "5 小时额度", group: "Codex", usedPercent: 20 })]),
      now: NOW,
    });
    expect(codex?.status === "ready" && codex.current?.rows[0].ariaLabel).toBe("Codex · 5 小时额度");
    expect(codex?.status === "ready" && codex.current?.rows[0].remaining).toBe(80);

    const pushed = selectSidebarQuota({
      harness: "claude",
      quota: {
        fetchedAtMs: 0,
        windows: [win({ key: "five_hour", label: "5 小时额度", group: "Claude 订阅额度", usedPercent: 60, resetsAtMs: NOW + HOUR })],
      },
      now: NOW,
    });
    expect(pushed?.status === "ready" && pushed.current?.rows[0].remaining).toBe(40);
  });
});

describe("resolveCurrentModelHint", () => {
  it("resolves Claude selected or runtime model and ignores 'default'", () => {
    expect(resolveCurrentModelHint({
      harness: "claude",
      live: false,
      model: "opus",
      acpConfig: {},
    })).toBe("opus");
    expect(resolveCurrentModelHint({
      harness: "claude",
      live: true,
      model: "default",
      chatModel: "claude-sonnet-4-6",
      acpConfig: {},
    })).toBe("claude-sonnet-4-6");
    expect(resolveCurrentModelHint({
      harness: "claude",
      live: false,
      model: "default",
      acpConfig: {},
    })).toBeUndefined();
  });

  it("resolves ACP model value and display name from live options or catalog defaults", () => {
    const catalogEntry = {
      updatedAtMs: NOW,
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select" as const,
          currentValue: "m-gemini",
          options: [
            { value: "m-gemini", name: "Gemini 4 Neon" },
            { value: "m-claude", name: "Claude Sonnet 4.6" },
          ],
        },
      ],
    };

    expect(resolveCurrentModelHint({
      harness: "antigravity",
      live: false,
      model: null,
      acpConfig: { model: "m-claude" },
      catalogEntry,
    })).toBe("m-claude Claude Sonnet 4.6");

    expect(resolveCurrentModelHint({
      harness: "antigravity",
      live: true,
      model: null,
      acpConfig: { model: "m-claude" },
      liveOptions: catalogEntry.configOptions,
      catalogEntry,
    })).toBe("m-gemini Gemini 4 Neon");
  });
});

describe("SidebarQuota rendering", () => {
  it("renders accessible 0% progress bar without expand toggle when single group and hides when empty", () => {
    const initial = useApp.getState();
    const baseTab = initial.welcomeTab;
    try {
      useApp.setState({
        activeTabId: null,
        provider: null,
        welcomeTab: { ...baseTab, harness: "claude", model: "default", chat: { ...baseTab.chat, harness: "claude", model: undefined } },
        harnessUsage: {
          claude: makeQuota([
            win({ key: "five_hour", label: "5 小时额度", group: "Claude 订阅额度", usedPercent: 100 }),
          ]),
        },
      });

      const zh = renderToStaticMarkup(createElement(SidebarQuota));
      expect(zh).toContain('role="progressbar"');
      expect(zh).toContain('aria-valuenow="0"');
      expect(zh).toContain('aria-valuetext="剩余 0%"');
      expect(zh).toContain("width:0%");
      expect(zh).toContain("Claude · 5 小时额度");
      expect(zh).toContain("bg-danger");
      expect(zh).toContain("剩余额度");
      expect(zh).toContain(">5 小时<");
      expect(zh).toContain('type="button"');
      expect(zh).toContain('aria-label="刷新额度"');
      expect(zh).toContain('title="刷新额度"');
      expect(zh).not.toContain("aria-expanded");
      expect(zh).not.toContain('disabled=""');
      expect(zh).not.toContain("animate-spin");
      expect(zh).not.toContain("aria-busy");
      expect(zh).not.toContain("border ");
      expect(zh).not.toContain("bg-surface");
      expect(zh).not.toContain("<time");

      setLanguagePreference("en");
      const en = renderToStaticMarkup(createElement(SidebarQuota));
      expect(en).toContain('aria-valuetext="0% remaining"');
      expect(en).toContain("0% remaining");
      expect(en).toContain('aria-label="Refresh quota"');
      expect(en).toContain('title="Refresh quota"');

      useApp.setState({ harnessUsage: {} });
      expect(renderToStaticMarkup(createElement(SidebarQuota))).toBe("");
    } finally {
      useApp.setState({
        activeTabId: initial.activeTabId,
        welcomeTab: initial.welcomeTab,
        harnessUsage: initial.harnessUsage,
        provider: initial.provider,
      });
    }
  });

  it("renders two independent meters and only one refresh action, including under a custom Claude profile", () => {
    const initial = useApp.getState();
    try {
      useApp.setState({
        activeTabId: null,
        provider: thirdPartyProvider,
        welcomeTab: { ...initial.welcomeTab, harness: "codex", model: null },
        harnessUsage: { codex: makeQuota([
          win({ key: "codex-secondary", window: "weekly", group: "Codex", label: "每周额度", usedPercent: 52 }),
          win({ key: "codex-primary", window: "5h", group: "Codex", label: "5 小时额度", usedPercent: 10 }),
        ]) },
      });
      const html = renderToStaticMarkup(createElement(SidebarQuota));
      expect(html.match(/role="progressbar"/g)).toHaveLength(2);
      expect(html.match(/aria-label="刷新额度"/g)).toHaveLength(1);
      expect(html).not.toContain("aria-expanded");
      expect(html.indexOf('aria-valuenow="90"')).toBeLessThan(html.indexOf('aria-valuenow="48"'));
      expect(html).toContain(">每周<");
      expect(html).toContain(">5 小时<");
    } finally {
      useApp.setState(initial);
    }
  });

  it("renders multi-group Antigravity with visible remaining-quota label, shared Claude & GPT name, and model switching", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const initial = useApp.getState();
    const baseTab = initial.welcomeTab;
    try {
      useApp.setState({
        activeTabId: null,
        provider: null,
        welcomeTab: {
          ...baseTab,
          harness: "antigravity",
          live: false,
          acpConfig: { model: "gemini-neon" },
          chat: { ...baseTab.chat, harness: "antigravity", acp: undefined },
        },
        harnessCatalog: {
          ...initial.harnessCatalog,
          antigravity: {
            updatedAtMs: NOW,
            configOptions: [
              {
                id: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: "gemini-neon",
                options: [
                  { value: "gemini-neon", name: "Gemini 4 Neon" },
                  { value: "claude-sonnet", name: "Claude Sonnet 5.5" },
                ],
              },
            ],
          },
        },
        harnessUsage: {
          antigravity: makeQuota([
            win({ key: "gemini-weekly", window: "weekly", label: "每周额度", group: "Gemini Models", usedPercent: 72, resetsAtMs: NOW + 72 * HOUR }),
            win({ key: "gemini-5h", window: "5h", label: "5 小时额度", group: "Gemini Models", usedPercent: 18, resetsAtMs: NOW + 2 * HOUR }),
            win({ key: "3p-weekly", window: "weekly", label: "每周额度", group: "Claude and GPT models", usedPercent: 92, resetsAtMs: NOW + 120 * HOUR }),
            win({ key: "3p-5h", window: "5h", label: "5 小时额度", group: "Claude and GPT models", usedPercent: 0 }),
          ]),
        },
      });

      const zh = renderToStaticMarkup(createElement(SidebarQuota));
      expect(zh).toContain('aria-expanded="false"');
      expect(zh).toContain('aria-controls=');
      expect(zh).toContain('aria-hidden="true"');
      expect(zh).toContain('title="Gemini Models"');
      expect(zh).toContain(">Gemini<");
      expect(zh).toContain(">· 剩余<");
      expect(zh).toContain('title="Claude and GPT models"');
      expect(zh).toContain(">Claude &amp; GPT<");
      expect(zh).toContain("bg-danger");
      expect(zh.indexOf(">Gemini<")).toBeLessThan(zh.indexOf(">Claude &amp; GPT<"));
      expect(zh.match(/aria-label="刷新额度"/g)).toHaveLength(1);
      expect(zh).not.toContain("border ");

      // Multi-language short remaining label keeps Claude & GPT readable
      setLanguagePreference("en");
      useApp.setState({
        welcomeTab: {
          ...useApp.getState().welcomeTab,
          acpConfig: { model: "claude-sonnet" },
        },
      });
      const enSwitched = renderToStaticMarkup(createElement(SidebarQuota));
      expect(enSwitched.indexOf(">Claude &amp; GPT<")).toBeLessThan(enSwitched.indexOf(">Gemini<"));
      expect(enSwitched).toContain(">· Left<");
      expect(enSwitched).toContain("Resets in about 5h 0m");
      expect(enSwitched).toContain('dateTime="PT5H"');
      expect(enSwitched).toContain('aria-label="Refresh quota"');
    } finally {
      useApp.setState(initial);
    }
  });

  it("renders error and expired states with refresh button and without stale percentages", () => {
    const initial = useApp.getState();
    const baseTab = initial.welcomeTab;
    try {
      useApp.setState({
        activeTabId: null,
        provider: null,
        welcomeTab: { ...baseTab, harness: "claude", model: "default", chat: { ...baseTab.chat, harness: "claude", model: undefined } },
        harnessUsage: {
          claude: makeQuota(
            [win({ key: "five_hour", label: "5 小时额度", group: "Claude 订阅额度", usedPercent: 75 })],
            { error: "network down" },
          ),
        },
      });

      const errorHtml = renderToStaticMarkup(createElement(SidebarQuota));
      expect(errorHtml).toContain("查询失败");
      expect(errorHtml).toContain('title="network down"');
      expect(errorHtml).toContain('aria-label="刷新额度"');
      expect(errorHtml).not.toContain('role="progressbar"');
      expect(errorHtml).not.toContain("25%");

      useApp.setState({
        harnessUsage: {
          claude: makeQuota([
            win({ key: "five_hour", label: "5 小时额度", group: "Claude 订阅额度", usedPercent: 80, resetsAtMs: NOW - 1_000 }),
          ]),
        },
      });

      const expiredHtml = renderToStaticMarkup(createElement(SidebarQuota));
      expect(expiredHtml).toContain("已重置，等待更新");
      expect(expiredHtml).toContain('aria-label="刷新额度"');
      expect(expiredHtml).not.toContain('role="progressbar"');
      expect(expiredHtml).not.toContain("20%");
    } finally {
      useApp.setState(initial);
    }
  });

  it("renders unmatched and current-expired Antigravity states with quota wording, expand toggle, and without spoofing", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const initial = useApp.getState();
    const baseTab = initial.welcomeTab;
    try {
      useApp.setState({
        activeTabId: null,
        provider: null,
        welcomeTab: {
          ...baseTab,
          harness: "antigravity",
          live: false,
          acpConfig: { model: "gemini-neon" },
          chat: { ...baseTab.chat, harness: "antigravity", acp: undefined },
        },
        harnessCatalog: {
          ...initial.harnessCatalog,
          antigravity: {
            updatedAtMs: NOW,
            configOptions: [
              {
                id: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: "gemini-neon",
                options: [{ value: "gemini-neon", name: "Gemini 4 Neon" }],
              },
            ],
          },
        },
        harnessUsage: {
          antigravity: makeQuota([
            win({ key: "gemini-5h", window: "5h", label: "5 小时额度", group: "Gemini Models", usedPercent: 90, resetsAtMs: NOW - 1_000 }),
            win({ key: "3p-weekly", window: "weekly", label: "每周额度", group: "Claude and GPT models", usedPercent: 30, resetsAtMs: NOW + 24 * HOUR }),
          ]),
        },
      });

      const expiredCurrent = renderToStaticMarkup(createElement(SidebarQuota));
      expect(expiredCurrent).toContain('aria-expanded="false"');
      expect(expiredCurrent).toContain("已重置，等待更新");
      expect(expiredCurrent).toContain(">Gemini<");
      expect(expiredCurrent).toContain(">· 剩余<");
      expect(expiredCurrent).not.toContain("10%");
      // The valid secondary group lives inside the collapsed aria-hidden region.
      expect(expiredCurrent.split('aria-hidden="true"')[0]).not.toContain('role="progressbar"');

      // Remove model hint so multi-group cannot be uniquely matched
      useApp.setState({
        welcomeTab: {
          ...useApp.getState().welcomeTab,
          acpConfig: {},
        },
        harnessCatalog: { ...initial.harnessCatalog },
      });
      const unmatchedZh = renderToStaticMarkup(createElement(SidebarQuota));
      expect(unmatchedZh).toContain('aria-expanded="false"');
      expect(unmatchedZh).toContain(">Antigravity<");
      expect(unmatchedZh).toContain(">剩余额度<");
      expect(unmatchedZh.split('aria-hidden="true"')[0]).not.toContain('role="progressbar"');

      setLanguagePreference("en");
      const unmatchedEn = renderToStaticMarkup(createElement(SidebarQuota));
      expect(unmatchedEn).toContain(">Antigravity<");
      expect(unmatchedEn).toContain(">Remaining quota<");
    } finally {
      useApp.setState(initial);
    }
  });

  it("hides unsupported error/refresh and protected-mode cache in local Claude mode while preserving live pushed data", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const initial = useApp.getState();
    const baseTab = initial.welcomeTab;
    try {
      // Local Claude with query error: completely hidden
      useApp.setState({
        activeTabId: null,
        provider: null,
        guardEnabled: false,
        welcomeTab: { ...baseTab, harness: "claude", model: "default", chat: { ...baseTab.chat, harness: "claude", model: undefined } },
        harnessUsage: {
          claude: makeQuota([], { error: "未接入 ClaudeGuard，不查询 Claude 额度" }),
        },
      });
      expect(renderToStaticMarkup(createElement(SidebarQuota))).toBe("");

      // Local Claude with cached protected-mode data (fetchedAtMs > 0, no newer push): hidden
      useApp.setState({
        harnessUsage: {
          claude: makeQuota(
            [win({ key: "five_hour", label: "5 小时额度", group: "Claude 订阅额度", usedPercent: 30, resetsAtMs: NOW + HOUR })],
            { fetchedAtMs: NOW },
          ),
        },
      });
      expect(renderToStaticMarkup(createElement(SidebarQuota))).toBe("");

      // Local Claude with live pushed rate-limit event (fetchedAtMs === 0): visible without refresh button
      useApp.setState({
        harnessUsage: {
          claude: {
            fetchedAtMs: 0,
            windows: [win({ key: "five_hour", label: "5 小时额度", group: "Claude 订阅额度", usedPercent: 40, resetsAtMs: NOW + HOUR })],
          },
        },
      });
      const pushedHtml = renderToStaticMarkup(createElement(SidebarQuota));
      expect(pushedHtml).toContain('aria-valuenow="60"');
      expect(pushedHtml).toContain("剩余额度");
      expect(pushedHtml).not.toContain('aria-label="刷新额度"');

      // Local Claude with a live push newer than old protected-mode cache: shows only the newer pushed window
      useApp.setState({
        harnessUsage: {
          claude: {
            fetchedAtMs: NOW - 10_000,
            windows: [
              win({ key: "seven_day", label: "每周额度", group: "Claude 订阅额度", usedPercent: 75, updatedAtMs: NOW - 10_000, resetsAtMs: NOW + 24 * HOUR }),
              win({ key: "five_hour", label: "5 小时额度", group: "Claude 订阅额度", usedPercent: 25, updatedAtMs: NOW, resetsAtMs: NOW + HOUR }),
            ],
          },
        },
      });
      const mixedHtml = renderToStaticMarkup(createElement(SidebarQuota));
      expect(mixedHtml).toContain('aria-valuenow="75"');
      expect(mixedHtml).not.toContain('aria-valuenow="25"');
      expect(mixedHtml).not.toContain('aria-label="刷新额度"');

      // Protected Claude mode still renders error + refresh button normally
      useApp.setState({
        guardEnabled: true,
        harnessUsage: {
          claude: makeQuota([], { error: "guard offline" }),
        },
      });
      const protectedErrorHtml = renderToStaticMarkup(createElement(SidebarQuota));
      expect(protectedErrorHtml).toContain("查询失败");
      expect(protectedErrorHtml).toContain('aria-label="刷新额度"');
    } finally {
      useApp.setState(initial);
    }
  });

  it("disables and spins the refresh button while loading and shows compact reset info", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const resetAt = NOW + (2 * 60 + 15) * 60_000;
    const expectedLocal = new Intl.DateTimeFormat("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(resetAt);

    const initial = useApp.getState();
    const baseTab = initial.welcomeTab;
    try {
      useApp.setState({
        activeTabId: null,
        provider: null,
        welcomeTab: { ...baseTab, harness: "codex", model: null, chat: { ...baseTab.chat, harness: "codex" } },
        harnessUsage: {
          codex: makeQuota(
            [win({ key: "codex-5h", label: "5 小时额度", group: "Codex", usedPercent: 30, resetsAtMs: resetAt })],
            { loading: true },
          ),
        },
      });

      const html = renderToStaticMarkup(createElement(SidebarQuota));
      expect(html).toContain('aria-busy="true"');
      expect(html).toContain('disabled=""');
      expect(html).toContain("animate-spin");
      expect(html).toContain("motion-reduce:animate-none");
      expect(html).toContain("约 2h 15m 后重置");
      expect(html).toContain(expectedLocal);
      expect(html).toContain(`dateTime="${new Date(resetAt).toISOString()}"`);
      expect(html).not.toContain("border ");

      const refreshSpy = vi.spyOn(useApp.getState(), "refreshHarnessUsage").mockResolvedValue();
      void refreshHarnessQuota("codex");
      expect(refreshSpy).toHaveBeenCalledWith("codex", "force");
    } finally {
      useApp.setState({
        activeTabId: initial.activeTabId,
        welcomeTab: initial.welcomeTab,
        harnessUsage: initial.harnessUsage,
        provider: initial.provider,
      });
    }
  });
});
