import { afterEach, describe, expect, it, vi } from "vitest";
import { applyTheme, DEFAULT_SETTINGS, loadSettings, saveSettings } from "./settings";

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
});
