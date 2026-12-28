import { afterEach, describe, expect, it, vi } from "vitest";
import { applyTheme, DEFAULT_SETTINGS, loadSettings, saveSettings } from "./settings";
import { defaultUsageTheme, usageThemeVars } from "./usage-theme";

async function readMaterialsCss(): Promise<string> {
  const fsModule = "node:fs";
  const fs = (await import(/* @vite-ignore */ fsModule)) as {
    readFileSync: (path: URL, encoding: "utf8") => string;
  };
  return fs.readFileSync(new URL("./ui/materials.css", import.meta.url), "utf8");
}

afterEach(() => vi.unstubAllGlobals());

describe("appearance preferences", () => {
  it("persists material independently of the palette and defaults older settings to opaque", () => {
    let data = '{"theme":"dark"}';
    vi.stubGlobal("localStorage", {
      getItem: () => data,
      setItem: (_: string, value: string) => { data = value; },
    });
    expect(loadSettings()).toMatchObject({ theme: "dark", liquidGlass: false });
    for (const theme of ["system", "light", "dark"] as const) {
      saveSettings({ ...DEFAULT_SETTINGS, theme, liquidGlass: true });
      expect(loadSettings()).toMatchObject({ theme, liquidGlass: true });
    }
    data = '{"theme":"glass"}';
    expect(loadSettings()).toMatchObject({ theme: "system", liquidGlass: true });
    data = '{"theme":"invalid","liquidGlass":"false"}';
    expect(loadSettings()).toMatchObject({ theme: "system", liquidGlass: false });
  });

  it("follows system changes until a fixed palette is chosen, with or without glass", () => {
    const media = Object.assign(new EventTarget(), { matches: false });
    const root = { dataset: {} };
    vi.stubGlobal("window", { matchMedia: () => media });
    vi.stubGlobal("document", { documentElement: root });
    const unsubscribe = applyTheme("system", true);
    expect(root.dataset).toEqual({ theme: "light", material: "glass" });
    media.matches = true;
    media.dispatchEvent(new Event("change"));
    expect(root.dataset).toEqual({ theme: "dark", material: "glass" });
    unsubscribe();
    applyTheme("light", true);
    media.dispatchEvent(new Event("change"));
    expect(root.dataset).toEqual({ theme: "light", material: "glass" });
    applyTheme("dark", false);
    expect(root.dataset).toEqual({ theme: "dark" });
  });

  it("keeps a translucent white frost veil on the window plane in light native liquid glass", async () => {
    const css = await readMaterialsCss();
    expect(css).toMatch(/--glass-window-bg:\s*linear-gradient\(180deg,\s*rgb\(255 255 255 \/\s*0\.\d+\)/);
    expect(css).toMatch(
      /:root\[data-material="glass"\]\[data-native-glass="true"\]\s+\.helm-window\s*\{\s*background:\s*var\(--glass-window-bg\);/,
    );
  });

  it("keeps dark liquid glass surfaces neutral without a cool blue channel bias", async () => {
    const css = await readMaterialsCss();
    const darkBlock = css.split(':root[data-material="glass"][data-theme="dark"]')[1]?.split("\n}")[0] ?? "";
    expect(darkBlock).toContain("--desk: #121212;");
    expect(darkBlock).toContain("--glass-sheet-bg: rgb(18 18 18 / 0.78);");
    expect(darkBlock).toContain("--glass-composer-bg: rgb(29 29 29 / 0.58);");
    expect(darkBlock).toContain("--glass-float: rgb(31 31 31 / 0.66);");
    expect(darkBlock).toContain("--diff-separator-bg: rgb(255 255 255 / 0.045);");
    expect(darkBlock).toContain("--diff-context-bg: rgb(255 255 255 / 0.025);");
  });

  it("lets usage dashboard cards inherit liquid glass surfaces unless explicitly overridden", () => {
    const base = defaultUsageTheme();
    const opaqueVars = usageThemeVars(base, "light");
    expect(opaqueVars["--u-page"]).toBe("#f7f8fa");
    expect(opaqueVars["--u-card"]).toBe("#ffffff");

    const glassVars = usageThemeVars(base, "light", { glass: true });
    expect(glassVars["--u-page"]).toBeUndefined();
    expect(glassVars["--u-card"]).toBeUndefined();
    expect(glassVars["--u-border"]).toBeUndefined();
    expect(glassVars["--u-seg-bg"]).toBeUndefined();
    expect(glassVars["--u-seg-active"]).toBeUndefined();
    expect(glassVars["--u-t0"]).toBe("rgb(15 16 18 / 0.055)");

    const darkGlassVars = usageThemeVars(base, "dark", { glass: true });
    expect(darkGlassVars["--u-card"]).toBeUndefined();
    expect(darkGlassVars["--u-t0"]).toBe("rgb(255 255 255 / 0.065)");

    const customized = {
      ...base,
      overrides: { light: { page: "#fafafa", card: "#fefefe" }, dark: {} },
    };
    const customGlassVars = usageThemeVars(customized, "light", { glass: true });
    expect(customGlassVars["--u-page"]).toBe("#fafafa");
    expect(customGlassVars["--u-card"]).toBe("#fefefe");
  });

  it("harmonizes modals, merge editor, sticky gutters, and WebKit squircle cards in liquid glass", async () => {
    const css = await readMaterialsCss();
    expect(css).toContain(":is(.helm-modal-panel, .git-modal, .merge-confirm)");
    expect(css).toContain('[data-material="glass"] .merge-ui.merge-screen');
    expect(css).toContain('[data-material="glass"] :is(.code-viewer-sticky-gutter, .helm-sticky-bar)');
    expect(css).toContain('[data-material="glass"] .helm-diff-sticky-gutter');
    expect(css).toContain('[data-material="glass"] :is(.context-meter-pill, .context-meter-well)');
    expect(css).toContain('[data-material="glass"] :is(.u-card, .task-card, .router-batch-card)');
  });

  it("provides a three-tier Apple G2 continuous corner system with safe stacking and exclusions", async () => {
    const css = await readMaterialsCss();
    const fsModule = "node:fs";
    const fs = (await import(/* @vite-ignore */ fsModule)) as {
      readFileSync: (path: URL, encoding: "utf8") => string;
    };
    const svg = fs.readFileSync(new URL("./ui/continuous.svg", import.meta.url), "utf8");

    // Tier 1 (native corner-shape), Tier 2 (WKWebView CSS shape()), and Tier 3 (legacy 9-slice SVG)
    expect(css).toContain("@supports (corner-shape: superellipse(1.7))");
    expect(css).toContain(
      "@supports (not (corner-shape: superellipse(1.7))) and (clip-path: shape(from 0% 0%, hline to 100%))",
    );
    expect(css).toContain(
      "@supports (not (corner-shape: superellipse(1.7))) and (not (clip-path: shape(from 0% 0%, hline to 100%)))",
    );

    // Safe corner clamping (50% / 1.528665) and upgraded 100x100 continuous.svg mask slice
    expect(css).toContain("min(var(--sq-r), 32.708%)");
    expect(css).toContain('url("./continuous.svg") 48 fill / calc(var(--sq-r) * 1.528665) / 0 stretch');
    expect(svg).toContain('viewBox="0 0 100 100"');

    // Stacking & layout safety: backing plate below weather (-z-10), sheet rim above sticky headers,
    // scroll containers / pills / <dialog> positioning preserved, and :where() avoids specificity bloat
    expect(css).toContain("z-index: -20;");
    expect(css).toContain(".helm-sheet::after { z-index: 25; }");
    expect(css).toContain(".helm-modal-panel:not(dialog):not(.fixed):not(.absolute):not(.overflow-y-auto):not(.overflow-auto)");
    expect(css).toContain(".popover-panel:not(dialog):not(.fixed):not(.absolute):not(.rounded-full):not(.overflow-y-auto):not(.overflow-auto)");
    expect(css).toContain(".task-card:is([data-status=\"pending\"], [data-status=\"error\"], [data-status=\"running\"])::before");
    expect(css).toContain(".helm-fullscreen-main");
    expect(css).toContain(".continuous-media");
  });

  it("keeps project card sidebar layout aligned with grouped sidebar surface colors", async () => {
    const fsModule = "node:fs";
    const fs = (await import(/* @vite-ignore */ fsModule)) as {
      readFileSync: (path: URL, encoding: "utf8") => string;
    };
    const controlsCss = fs.readFileSync(new URL("./ui/controls.css", import.meta.url), "utf8");
    expect(controlsCss).not.toMatch(/data-view="cards"[\s\S]*?--desk\s*:/);
    expect(controlsCss).not.toMatch(/data-view="cards"[\s\S]*?--seg-thumb\s*:/);
    expect(controlsCss).not.toMatch(/data-view="cards"[\s\S]*?--subtle\s*:/);
  });
});
