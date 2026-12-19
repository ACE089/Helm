import { afterEach, describe, expect, it, vi } from "vitest";
import { formatTokens, relativeTime } from "./format";
import { languagePreference, msg, setLanguagePreference, uiLanguage } from "./locale";

afterEach(() => { setLanguagePreference("system"); vi.unstubAllGlobals(); });

describe("uiLanguage", () => {
  it("matches supported language tags and falls back to Simplified Chinese", () => {
    expect(uiLanguage("JA-jp")).toBe("ja");
    expect(uiLanguage("ko_KR")).toBe("ko");
    for (const tag of ["en", "en-US", "EN-gb", "en_US".replace("_", "-")]) expect(uiLanguage(tag)).toBe("en");
    for (const tag of ["zh-CN", "zh-TW", "zh", "fr-FR", "de", "", "english", "enx-US"]) {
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

describe("source messages", () => {
  it("translates ordinary text and inserts values literally, just once", () => {
    expect(msg("重新检测", undefined, "zh-CN")).toBe("重新检测");
    expect(msg("重新检测", undefined, "en-US")).toBe("Detect again");
    for (const lang of ["ja", "ko"]) expect(msg("重新检测", undefined, lang)).not.toBe("重新检测");
    expect(msg("未检测到 {label}，请安装 {command}", { label: "$& {command} $1", command: "codex" }, "en"))
      .toBe("$& {command} $1 was not found. Install codex.");
    expect(msg("unknown {value}", { value: "$& {value}" })).toBe("unknown $& {value}");
    expect(msg("constructor")).toBe("constructor");
  });

  it("persists explicit choices, tracks system changes and handles disabled storage", () => {
    vi.stubGlobal("navigator", { language: "ja-JP" });
    const setItem = vi.fn();
    vi.stubGlobal("localStorage", { setItem });
    vi.stubGlobal("document", { documentElement: {} });
    setLanguagePreference("ko");
    expect(setItem).toHaveBeenCalledWith("helm.ui-language", "ko");
    expect(document.documentElement.lang).toBe("ko");
    expect(uiLanguage()).toBe("ko");
    setItem.mockImplementation(() => { throw Error("disabled"); });
    setLanguagePreference("system");
    expect(languagePreference()).toBe("system");
    expect(uiLanguage()).toBe("ja");
    vi.stubGlobal("navigator", { language: "fr" });
    expect(uiLanguage()).toBe("zh-CN");
  });

  it("reads a stored choice once at startup and ignores unusable storage", async () => {
    vi.stubGlobal("navigator", { language: "en-GB" });
    vi.resetModules();
    vi.stubGlobal("localStorage", { getItem: () => "ja", setItem: () => {} });
    const stored = await import("./locale");
    expect(stored.languagePreference()).toBe("ja");
    expect(stored.uiLanguage()).toBe("ja");
    expect(stored.msg("重新检测")).toBe("再検出");

    vi.resetModules();
    vi.stubGlobal("localStorage", { getItem: () => "klingon", setItem: () => {} });
    const invalid = await import("./locale");
    expect(invalid.languagePreference()).toBe("system");
    expect(invalid.uiLanguage()).toBe("en");

    vi.resetModules();
    vi.stubGlobal("localStorage", { getItem: () => { throw Error("blocked"); }, setItem: () => {} });
    const blocked = await import("./locale");
    expect(blocked.languagePreference()).toBe("system");
    expect(blocked.uiLanguage()).toBe("en");
  });

  it("covers every literal call and preserves all placeholders", () => {
    const catalogs = import.meta.glob<Record<string, string[]>>(["./i18n/*.json", "!./i18n/backend*.json"], {
      eager: true, import: "default",
    });
    const known = new Set<string>();
    const fields = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort();
    for (const catalog of Object.values(catalogs)) {
      for (const [source, translations] of Object.entries(catalog)) {
        expect(known.has(source), source).toBe(false);
        known.add(source);
        expect(translations, source).toHaveLength(3);
        for (const text of translations) {
          expect(text.trim(), source).not.toBe("");
          expect(fields(text), source).toEqual(fields(source));
        }
      }
    }
    const files = import.meta.glob<string>(["./**/*.{ts,tsx}", "!./**/*.test.ts"], {
      query: "?raw", import: "default", eager: true,
    });
    const missing = new Set<string>();
    for (const code of Object.values(files)) {
      for (const [, literal] of code.matchAll(/\bmsg\(\s*("(?:[^"\\]|\\.)*")/g)) {
        const source = JSON.parse(literal);
        if (!known.has(source)) missing.add(source);
      }
    }
    expect([...missing]).toEqual([]);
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
    expect(relativeTime(now - 5 * minute, now, "ja")).toBe("5 分前");
    expect(relativeTime(now - 3 * 60 * minute, now, "ko")).toBe("3시간 전");
    expect(relativeTime(now - 5 * minute, now, "fr")).toBe("5 分钟前");
  });

  it("uses the requested date format for old entries", () => {
    const old = now - 40 * 24 * 60 * minute;
    expect(relativeTime(old, now, "zh-CN")).toBe(new Date(old).toLocaleDateString("zh-CN"));
    expect(relativeTime(old, now, "en")).toBe(new Date(old).toLocaleDateString("en"));
  });

  it("formats token counts with the active locale", () => {
    expect(formatTokens(1234567)).toBe((1234567).toLocaleString(uiLanguage()));
  });
});
