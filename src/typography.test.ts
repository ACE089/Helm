import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from "./settings";
import { applyTypography, CODE_FONTS, DEFAULT_TYPOGRAPHY, UI_FONTS } from "./typography";

describe("font preferences", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("migrates old settings and ignores unknown fonts or invalid sizes independently", () => {
    let stored = JSON.stringify({ theme: "dark" });
    vi.stubGlobal("localStorage", { getItem: () => stored });
    expect(loadSettings()).toMatchObject({ ...DEFAULT_TYPOGRAPHY, theme: "dark" });
    stored = JSON.stringify({ uiFont: "url(bad)", codeFont: "fira", uiFontSize: 100, codeFontSize: 11 });
    expect(loadSettings()).toMatchObject({ uiFont: "system", codeFont: "fira", uiFontSize: 15, codeFontSize: 11 });
    stored = JSON.stringify({ uiFont: "songti", codeFont: "unknown", uiFontSize: 13, codeFontSize: 14.5 });
    expect(loadSettings()).toMatchObject({ uiFont: "songti", codeFont: "system", uiFontSize: 13, codeFontSize: 14 });
  });

  it("round-trips UI and code selections independently and applies their actual stacks", () => {
    let stored = "";
    vi.stubGlobal("localStorage", {
      getItem: () => stored,
      setItem: (_: string, value: string) => { stored = value; },
    });
    const properties = new Map<string, string>();
    vi.stubGlobal("document", { documentElement: { style: { setProperty: properties.set.bind(properties) } } });
    for (const ui of UI_FONTS) {
      for (const code of CODE_FONTS) {
        const settings = { ...DEFAULT_SETTINGS, uiFont: ui.value, codeFont: code.value, uiFontSize: 18, codeFontSize: 22 };
        saveSettings(settings);
        const saved = loadSettings();
        expect(saved).toEqual(settings);
        applyTypography(saved);
        expect(properties.get("--font-sans")).toBe(ui.fontFamily);
        expect(properties.get("--font-mono")).toBe(code.fontFamily);
        expect(properties.get("--code-ligatures")).toBe(code.value === "idea" ? "none" : "normal");
        expect(properties.get("--code-font-features")).toBe(
          code.value === "idea" ? '"calt" 0, "liga" 0' : "normal",
        );
        expect(properties.get("--prose-size")).toBe("18px");
        expect(properties.has("--ui-size")).toBe(false);
        expect(properties.get("--code-size")).toBe("22px");
      }
    }
  });

  it("places Latin prefixes ahead of Platform Chinese in sans-serif UI stacks", () => {
    for (const ui of UI_FONTS) {
      if (ui.value === "songti") continue;
      const idx = ui.fontFamily.indexOf('"Platform Chinese"');
      expect(idx).toBeGreaterThan(0);
    }
  });
});
