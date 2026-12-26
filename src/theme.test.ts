import { afterEach, describe, expect, it, vi } from "vitest";
import { applyTheme, DEFAULT_SETTINGS, loadSettings, saveSettings } from "./settings";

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
  });
});
