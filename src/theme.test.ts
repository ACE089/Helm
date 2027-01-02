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

  it("keeps the native light sidebar translucent and distinct from the sheet over white", async () => {
    const css = await readMaterialsCss();
    const tint = css.match(/--glass-window-bg:\s*linear-gradient\(([^;]+)\);/)?.[1] ?? "";
    const stops = [...tint.matchAll(/rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\)/g)];
    expect(stops).toHaveLength(2);
    const light = css.split('[data-native-glass="true"]:where([data-theme="light"]) {')[1]?.split("}")[0] ?? "";
    const sheetAlpha = Number(light.match(/--glass-sheet-bg: rgb\(255 255 255 \/ ([\d.]+)\)/)?.[1]);
    for (const [, red, green, blue, alpha] of stops) {
      // Keep at least half the native backdrop and visible separation on a white desktop.
      expect(Number(alpha)).toBeLessThan(0.5);
      const sidebar = 255 + (Number(green) - 255) * Number(alpha);
      expect((255 - sidebar) * sheetAlpha).toBeGreaterThan(5);
      expect(Math.abs(Number(blue) - Number(red))).toBeLessThan(10);
    }
    expect(css).toMatch(
      /:root\[data-material="glass"\]\[data-native-glass="true"\]\s+\.helm-window\s*\{\s*background:\s*var\(--glass-window-bg\);/,
    );
  });

  it("neutralizes a cool native backdrop only in light fullscreen glass", async () => {
    const css = await readMaterialsCss();
    const selector = `:root[data-material="glass"][data-theme="light"]:where([data-native-glass="true"][data-glass-fullscreen])`;
    const block = css.split(selector)[1]?.split("}")[0] ?? "";
    const tint = block.match(/--glass-window-bg: rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\)/);
    expect(tint).toBeTruthy();
    const alpha = Number(tint![4]);
    expect(alpha).toBeLessThan(0.85);
    const backdrop = [228, 235, 238];
    const target = 237;
    const rgb = backdrop.map((value, i) => value * (1 - alpha) + Number(tint![i + 1]) * alpha);
    expect(Math.max(...rgb) - Math.min(...rgb)).toBeLessThan(2);
    for (const value of rgb) expect(Math.abs(value - target)).toBeLessThan(5);
  });

  it("keeps dark fullscreen glass deep and neutral across dark and cool wallpapers without altering windowed glass", async () => {
    const css = await readMaterialsCss();
    const selector = `:root[data-material="glass"][data-theme="dark"]:where([data-native-glass="true"][data-glass-fullscreen])`;
    const block = css.split(selector)[1]?.split("}")[0] ?? "";
    const windowTint = block.match(/--glass-window-bg: rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\)/);
    const sheetTint = block.match(/--glass-sheet-bg: rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\)/);
    expect(windowTint).toBeTruthy();
    expect(sheetTint).toBeTruthy();
    expect(block).toContain("--canvas: rgb(16 16 16 / 0.84);");

    const windowAlpha = Number(windowTint![4]);
    const sheetAlpha = Number(sheetTint![4]);
    expect(windowAlpha).toBeLessThan(0.85);
    expect(sheetAlpha).toBeLessThan(0.85);

    for (const backdrop of [[55, 65, 70], [100, 108, 111]]) {
      const sidebar = backdrop.map((value, i) => value * (1 - windowAlpha) + Number(windowTint![i + 1]) * windowAlpha);
      expect(Math.max(...sidebar) - Math.min(...sidebar)).toBeLessThan(2);
      for (const value of sidebar) {
        expect(value).toBeGreaterThanOrEqual(20);
        expect(value).toBeLessThanOrEqual(33);
      }

      const sheet = sidebar.map((value, i) => value * (1 - sheetAlpha) + Number(sheetTint![i + 1]) * sheetAlpha);
      expect(Math.max(...sheet) - Math.min(...sheet)).toBeLessThan(2);
      const sidebarAvg = (sidebar[0] + sidebar[1] + sidebar[2]) / 3;
      const sheetAvg = (sheet[0] + sheet[1] + sheet[2]) / 3;
      expect(sheetAvg).toBeLessThan(sidebarAvg);
      expect(sidebarAvg - sheetAvg).toBeGreaterThan(5);
    }

    const darkBlock = css.split(':root[data-material="glass"][data-theme="dark"]')[1]?.split("\n}")[0] ?? "";
    expect(darkBlock).toContain("--glass-window-bg: rgb(16 16 16 / 0.22);");
    expect(darkBlock).toContain("--glass-sheet-bg: rgb(18 18 18 / 0.78);");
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
    expect(css).toContain(".chat-changes-review");
    expect(css).toContain(":root:root .chat-changes-review");
    expect(css).toContain(':root[data-material="glass"] .chat-changes-review');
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

  it("keeps bounded popover panels from scrolling directly over continuous-corner pseudo-elements", async () => {
    const fsModule = "node:fs";
    const fs = (await import(/* @vite-ignore */ fsModule)) as {
      readFileSync: (path: URL, encoding: "utf8") => string;
    };
    const projectCards = fs.readFileSync(new URL("./ui/ProjectCards.tsx", import.meta.url), "utf8");
    const pillMenu = fs.readFileSync(new URL("./ui/PillMenu.tsx", import.meta.url), "utf8");
    const bounded = fs.readFileSync(new URL("./ui/use-bounded-popover.ts", import.meta.url), "utf8");

    expect(projectCards).toContain('preferredHeight: 320');
    expect(projectCards).toContain('overflowY: "hidden"');
    expect(pillMenu).toContain('overflowY: "hidden"');
    expect(bounded).toContain('panel.classList.add("overflow-y-auto")');
  });

  it("uses quiet native dark surfaces and subtle hairline borders for dark primary actions", async () => {
    const fsModule = "node:fs";
    const fs = (await import(/* @vite-ignore */ fsModule)) as {
      readFileSync: (path: URL, encoding: "utf8") => string;
    };
    const css = fs.readFileSync(new URL("./styles.css", import.meta.url), "utf8");
    const primary = css.split('[data-theme="dark"] :is(button.bg-accent,')[1]?.split("\n}")[0] ?? "";
    for (const selector of ["a.bg-accent", ".u-solid", ".helm-alert-btn-primary", ".merge-primary"]) {
      expect(primary).toContain(selector);
    }
    expect(primary).not.toMatch(/gradient\(|inset 0 1px 0/);
    expect(primary).toContain("background-image: none;");
    expect(primary).toContain("--accent: var(--surface);");
    expect(primary).toContain("--accent-ink: var(--ink);");
    expect(primary).toContain("box-shadow: inset 0 0 0 1px var(--line-default);");
    expect(primary).toContain("opacity: 1;");
    expect(primary).toMatch(/&:hover:not\(:disabled\)\s*\{[^}]*--accent: var\(--surface-elevated\);/);
    expect(primary).toMatch(/&:hover:not\(:disabled\)\s*\{[^}]*--accent-ink: var\(--ink-strong\);/);
    expect(primary).toMatch(/&:hover:not\(:disabled\)\s*\{[^}]*box-shadow: inset 0 0 0 1px var\(--line-strong\);/);
    expect(primary).toMatch(/&:active:not\(:disabled\)\s*\{[^}]*--accent: var\(--canvas\);/);
    expect(primary).toMatch(/:focus-visible\s*\{\s*outline: 2px solid var\(--blue\)/);
    expect(primary).toMatch(/&:disabled\s*\{\s*--accent: var\(--hover\)/);
  });

  it("softens dark theme white text and accent highlights to avoid glare while keeping hierarchy", async () => {
    const fsModule = "node:fs";
    const fs = (await import(/* @vite-ignore */ fsModule)) as {
      readFileSync: (path: URL, encoding: "utf8") => string;
    };
    const stylesCss = fs.readFileSync(new URL("./styles.css", import.meta.url), "utf8");
    const materialsCss = await readMaterialsCss();
    const appearanceCss = fs.readFileSync(new URL("./ui/appearance.css", import.meta.url), "utf8");
    const controlsCss = fs.readFileSync(new URL("./ui/controls.css", import.meta.url), "utf8");
    const usageCss = fs.readFileSync(new URL("./ui/usage.css", import.meta.url), "utf8");
    const mergeCss = fs.readFileSync(new URL("./ui/merge.css", import.meta.url), "utf8");

    const opaqueDark = stylesCss.split('[data-theme="dark"] {')[1]?.split("\n  }")[0] ?? "";
    expect(opaqueDark).toContain("--ink: #c9cbd4;");
    expect(opaqueDark).toContain("--ink-strong: #dfe2eb;");
    expect(opaqueDark).toContain("--accent: #383c48;");
    expect(opaqueDark).toContain("--accent-ink: #e8eaf2;");
    expect(opaqueDark).toContain("--control-thumb: var(--ink-strong);");
    expect(opaqueDark).not.toMatch(/--ink-strong:\s*#(?:fff|ffffff|f8fafc)/i);
    expect(opaqueDark).not.toMatch(/--accent:\s*#(?:fff|ffffff|f4f4f6|e[0-9a-f]{5}|d[0-9a-f]{5})/i);

    expect(stylesCss).toContain('[data-theme="dark"] .prose-chat strong {\n    font-weight: 500;\n  }');
    expect(stylesCss).toContain('[data-theme="dark"] .prose-chat :is(h1, h2, h3) strong {\n    font-weight: inherit;\n  }');
    expect(stylesCss).toContain('[data-theme="dark"] .helm-terminal .composition-view {');

    const glassDark = materialsCss.split(':root[data-material="glass"][data-theme="dark"] {')[1]?.split("\n}")[0] ?? "";
    expect(glassDark).toContain("--ink: #cacaca;");
    expect(glassDark).toContain("--ink-strong: #dfdfdf;");
    expect(glassDark).toContain("--accent: rgb(255 255 255 / 0.175);");
    expect(glassDark).toContain("--accent-ink: #eaeaea;");

    const glassSidebarDark =
      materialsCss.split('[data-material="glass"][data-theme="dark"] :is(.workspace-sidebar, .workspace-sidebar-rail, .settings-sidebar) {')[1]?.split("\n}")[0] ?? "";
    expect(glassSidebarDark).toContain("--ink-strong: #e2e2e2;");
    expect(glassSidebarDark).not.toMatch(/--ink-strong:\s*#(?:fff|ffffff)/i);

    expect(appearanceCss).toContain("background-color: var(--control-thumb, #ffffff);");
    expect(controlsCss).toContain("--rail-tip-ink: var(--ink-strong);");
    expect(usageCss).toContain('[data-theme="dark"] .u-tip {');
    expect(mergeCss).toContain('[data-theme="dark"] .merge-choice-card[data-selected="true"] {');
  });
});
