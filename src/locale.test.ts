import { afterEach, describe, expect, it, vi } from "vitest";
import { formatTokens, relativeTime } from "./format";
import { t, uiLanguage } from "./locale";

afterEach(() => vi.unstubAllGlobals());

describe("uiLanguage", () => {
  it("maps English tags to en and everything else to zh-CN", () => {
    for (const tag of ["en", "en-US", "EN-gb", "en_US".replace("_", "-")]) expect(uiLanguage(tag)).toBe("en");
    for (const tag of ["zh-CN", "zh-TW", "zh", "fr-FR", "de", "ja-JP", "", "english", "enx-US"]) {
      expect(uiLanguage(tag)).toBe("zh-CN");
    }
  });

  it("reads the web view language by default and is Chinese when none is available", () => {
    vi.stubGlobal("navigator", { language: "en-GB" });
    expect(uiLanguage()).toBe("en");
    vi.stubGlobal("navigator", { language: "zh-CN" });
    expect(uiLanguage()).toBe("zh-CN");
    vi.stubGlobal("navigator", undefined);
    expect(uiLanguage()).toBe("zh-CN");
  });
});

describe("t", () => {
  it("returns Chinese for Chinese and unsupported languages and English for English", () => {
    expect(t("rescan", "zh-CN")).toBe("重新检测");
    expect(t("rescan", "fr-FR")).toBe("重新检测");
    expect(t("rescan", "en-US")).toBe("Detect again");
    vi.stubGlobal("navigator", { language: "en" });
    expect(t("statusMissing")).toBe("Not installed");
  });

  it("never leaves an English locale without an English or Chinese string", () => {
    for (const key of ["greetingMorning", "claudeCliMissing", "guardGateClosed", "acpMissing", "installHint"] as const) {
      expect(t(key, "en").length).toBeGreaterThan(0);
      expect(t(key, "zh-CN")).not.toBe(t(key, "en"));
    }
  });

  it("inserts values literally", () => {
    expect(t("missingTitle", "en", { label: "$& {command} $1", command: "codex" }))
      .toBe("$& {command} $1 was not found. Install codex.");
    expect(t("acpMissing", "zh-CN", { label: "Codex", command: "codex" }))
      .toBe("未检测到 Codex CLI，请安装 codex 后点击重新检测");
  });

  it("does not touch storage", () => {
    const storage = { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() };
    vi.stubGlobal("localStorage", storage);
    t("rescan", "en");
    uiLanguage("en");
    relativeTime(0, 1000, "en");
    formatTokens(1234);
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();
  });
});

describe("formatting", () => {
  const now = Date.UTC(2026, 0, 10, 12, 0, 0);
  const minute = 60_000;

  it("keeps the Chinese phrasing and switches to Intl phrasing for English", () => {
    expect(relativeTime(now - 10_000, now, "zh-CN")).toBe("刚刚");
    expect(relativeTime(now - 5 * minute, now, "zh-CN")).toBe("5 分钟前");
    expect(relativeTime(now - 3 * 60 * minute, now, "zh-CN")).toBe("3 小时前");
    expect(relativeTime(now - 2 * 24 * 60 * minute, now, "zh-CN")).toBe("2 天前");
    expect(relativeTime(now - 10_000, now, "en")).toBe("now");
    expect(relativeTime(now - 5 * minute, now, "en-US")).toBe("5 minutes ago");
    expect(relativeTime(now - 3 * 60 * minute, now, "en")).toBe("3 hours ago");
    expect(relativeTime(now - 24 * 60 * minute, now, "en")).toBe("yesterday");
    expect(relativeTime(now - 2 * 24 * 60 * minute, now, "en")).toBe("2 days ago");
  });

  it("falls back to the system date format for old entries", () => {
    const old = now - 40 * 24 * 60 * minute;
    expect(relativeTime(old, now, "zh-CN")).toBe(new Date(old).toLocaleDateString());
    expect(relativeTime(old, now, "en")).toBe(new Date(old).toLocaleDateString());
  });

  it("formats token counts with the system locale", () => {
    expect(formatTokens(1234567)).toBe((1234567).toLocaleString());
  });
});
