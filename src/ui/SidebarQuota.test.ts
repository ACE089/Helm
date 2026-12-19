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
import { SidebarQuota } from "./SidebarQuota";
import { resolveCurrentModelHint, selectSidebarQuota } from "./sidebar-quota";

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
  setLanguagePreference("zh-CN");
});

describe("selectSidebarQuota", () => {
  it("hides when capability is missing, data is missing, empty, errored, or third-party Claude provider is active", () => {
    const valid = makeQuota([win({ key: "five_hour", label: "5 小时额度", group: "Claude 订阅额度", usedPercent: 20 })]);

    expect(selectSidebarQuota({ harness: "pi", quota: valid, now: NOW })).toBeNull();
    expect(selectSidebarQuota({ harness: "claude", quota: undefined, now: NOW })).toBeNull();
    expect(selectSidebarQuota({ harness: "claude", quota: makeQuota([]), now: NOW })).toBeNull();
    expect(selectSidebarQuota({ harness: "claude", quota: makeQuota(valid.windows, { error: "offline" }), now: NOW })).toBeNull();
    expect(selectSidebarQuota({ harness: "claude", quota: makeQuota(valid.windows, { error: "offline", loading: true }), now: NOW })).toBeNull();
    expect(selectSidebarQuota({ harness: "claude", quota: valid, provider: thirdPartyProvider, now: NOW })).toBeNull();
  });

  it("hides expired, non-finite, malformed, and overage-only windows", () => {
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
    ).toBeNull();
  });

  it("shows 0% remaining when exhausted and picks the lowest remaining window", () => {
    const selected = selectSidebarQuota({
      harness: "claude",
      quota: makeQuota([
        win({ key: "seven_day", label: "每周额度", group: "Claude 订阅额度", usedPercent: 40, resetsAtMs: NOW + 48 * HOUR }),
        win({ key: "five_hour", label: "5 小时额度", group: "Claude 订阅额度", usedPercent: 100, resetsAtMs: NOW + 2 * HOUR }),
      ]),
      now: NOW,
    });

    expect(selected).not.toBeNull();
    expect(selected?.key).toBe("five_hour");
    expect(selected?.remaining).toBe(0);
    expect(selected?.label).toBe("Claude · 5 小时额度");
    expect(selected?.remainingText).toBe("剩余 0%");
  });

  it("preserves original window order when remaining percentages tie", () => {
    const selected = selectSidebarQuota({
      harness: "claude",
      quota: makeQuota([
        win({ key: "seven_day", label: "每周额度", group: "Claude 订阅额度", usedPercent: 50, resetsAtMs: NOW + 72 * HOUR }),
        win({ key: "five_hour", label: "5 小时额度", group: "Claude 订阅额度", usedPercent: 50, resetsAtMs: NOW + 2 * HOUR }),
      ]),
      now: NOW,
    });

    expect(selected?.key).toBe("seven_day");
    expect(selected?.remaining).toBe(50);
  });

  it("hides when active model group only has expired windows even if another model group is still valid", () => {
    const selected = selectSidebarQuota({
      harness: "antigravity",
      modelHint: "Gemini Helium",
      quota: makeQuota([
        win({ key: "gemini-5h", label: "5 小时额度", group: "Gemini Models", usedPercent: 80, resetsAtMs: NOW - 1_000 }),
        win({ key: "3p-weekly", label: "每周额度", group: "Claude and GPT models", usedPercent: 30, resetsAtMs: NOW + 24 * HOUR }),
      ]),
      now: NOW,
    });

    expect(selected).toBeNull();
  });

  it("hides when the only available group explicitly belongs to a different model family", () => {
    const claudeGptOnly = makeQuota([
      win({ key: "3p-weekly", label: "每周额度", group: "Claude and GPT models", usedPercent: 30, resetsAtMs: NOW + 24 * HOUR }),
    ]);
    const geminiOnly = makeQuota([
      win({ key: "gemini-weekly", label: "每周额度", group: "Gemini Models", usedPercent: 30, resetsAtMs: NOW + 24 * HOUR }),
    ]);

    expect(selectSidebarQuota({ harness: "antigravity", modelHint: "Gemini Helium", quota: claudeGptOnly, now: NOW })).toBeNull();
    expect(selectSidebarQuota({ harness: "antigravity", modelHint: undefined, quota: claudeGptOnly, now: NOW })).toBeNull();
    expect(selectSidebarQuota({ harness: "antigravity", modelHint: "Claude Sonnet 4.6", quota: geminiOnly, now: NOW })).toBeNull();

    // Matching single group still renders properly.
    const matched = selectSidebarQuota({ harness: "antigravity", modelHint: "Gemini Helium", quota: geminiOnly, now: NOW });
    expect(matched?.key).toBe("gemini-weekly");
    expect(matched?.remaining).toBe(70);
  });

  it("filters Claude model-specific windows so other models' limits are never shown", () => {
    const claudeQuota = makeQuota([
      win({ key: "five_hour", label: "5 小时额度", group: "Claude 订阅额度", usedPercent: 40 }),
      win({ key: "seven_day", label: "每周额度", group: "Claude 订阅额度", usedPercent: 60 }),
      win({ key: "seven_day_opus", label: "Opus 每周额度", group: "Claude 订阅额度", usedPercent: 95 }),
      win({ key: "seven_day_sonnet", label: "Sonnet 每周额度", group: "Claude 订阅额度", usedPercent: 85 }),
    ]);

    const unknownModel = selectSidebarQuota({ harness: "claude", quota: claudeQuota, modelHint: undefined, now: NOW });
    expect(unknownModel?.key).toBe("seven_day");
    expect(unknownModel?.remaining).toBe(40);

    const sonnetModel = selectSidebarQuota({ harness: "claude", quota: claudeQuota, modelHint: "claude-sonnet-4-6", now: NOW });
    expect(sonnetModel?.key).toBe("seven_day_sonnet");
    expect(sonnetModel?.remaining).toBe(15);

    const opusModel = selectSidebarQuota({ harness: "claude", quota: claudeQuota, modelHint: "opus", now: NOW });
    expect(opusModel?.key).toBe("seven_day_opus");
    expect(opusModel?.remaining).toBe(5);

    const opusOnly = makeQuota([
      win({ key: "seven_day_opus", label: "Opus 每周额度", group: "Claude 订阅额度", usedPercent: 20 }),
    ]);
    expect(selectSidebarQuota({ harness: "claude", quota: opusOnly, modelHint: undefined, now: NOW })).toBeNull();
    expect(selectSidebarQuota({ harness: "claude", quota: opusOnly, modelHint: "haiku", now: NOW })).toBeNull();
  });

  it("matches Antigravity multi-group quotas unambiguously and hides when unmatched or tied", () => {
    const agyQuota = makeQuota([
      win({ key: "gemini-weekly", label: "每周额度", group: "Gemini Models", usedPercent: 72, resetsAtMs: NOW + 72 * HOUR }),
      win({ key: "gemini-5h", label: "5 小时额度", group: "Gemini Models", usedPercent: 18, resetsAtMs: NOW + 2 * HOUR }),
      win({ key: "3p-weekly", label: "每周额度", group: "Claude and GPT models", usedPercent: 90, resetsAtMs: NOW + 120 * HOUR }),
      win({ key: "3p-5h", label: "5 小时额度", group: "Claude and GPT models", usedPercent: 0 }),
    ]);

    expect(selectSidebarQuota({ harness: "antigravity", quota: agyQuota, modelHint: undefined, now: NOW })).toBeNull();
    expect(selectSidebarQuota({ harness: "antigravity", quota: agyQuota, modelHint: "unknown-model", now: NOW })).toBeNull();
    expect(selectSidebarQuota({ harness: "antigravity", quota: agyQuota, modelHint: "Some and Other", now: NOW })).toBeNull();

    const gemini = selectSidebarQuota({ harness: "antigravity", quota: agyQuota, modelHint: "gemini-4-neon Gemini 4 Neon", now: NOW });
    expect(gemini?.key).toBe("gemini-weekly");
    expect(gemini?.remaining).toBe(28);
    expect(gemini?.label).toBe("Gemini Models · 每周额度");
    expect(gemini?.ariaLabel).toBe("Antigravity · Gemini Models · 每周额度");

    const claude = selectSidebarQuota({ harness: "antigravity", quota: agyQuota, modelHint: "MODEL_PLACEHOLDER_M1 Claude Sonnet 4.6", now: NOW });
    expect(claude?.key).toBe("3p-weekly");
    expect(claude?.remaining).toBe(10);

    const tiedQuota = makeQuota([
      win({ key: "pro-5h", label: "5 小时额度", group: "Antigravity Pro", usedPercent: 20 }),
      win({ key: "flash-5h", label: "5 小时额度", group: "Antigravity Flash", usedPercent: 80 }),
    ]);
    expect(selectSidebarQuota({ harness: "antigravity", quota: tiedQuota, modelHint: "Antigravity", now: NOW })).toBeNull();
    expect(selectSidebarQuota({ harness: "antigravity", quota: tiedQuota, modelHint: "Antigravity Pro", now: NOW })?.key).toBe("pro-5h");
  });

  it("supports Codex single-group windows and pushed Claude windows with fetchedAtMs = 0", () => {
    const codex = selectSidebarQuota({
      harness: "codex",
      quota: makeQuota([win({ key: "codex-primary", label: "5 小时额度", group: "Codex", usedPercent: 20 })]),
      now: NOW,
    });
    expect(codex?.label).toBe("Codex · 5 小时额度");
    expect(codex?.remaining).toBe(80);

    const pushed = selectSidebarQuota({
      harness: "claude",
      quota: {
        fetchedAtMs: 0,
        windows: [win({ key: "five_hour", label: "5 小时额度", group: "Claude 订阅额度", usedPercent: 60, resetsAtMs: NOW + HOUR })],
      },
      now: NOW,
    });
    expect(pushed?.remaining).toBe(40);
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
  it("renders accessible 0% progress bar in Chinese and English and hides when empty", () => {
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
      expect(zh).not.toContain("border ");

      setLanguagePreference("en");
      const en = renderToStaticMarkup(createElement(SidebarQuota));
      expect(en).toContain('aria-valuetext="0% remaining"');
      expect(en).toContain("0% remaining");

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
});
