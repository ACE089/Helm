import { afterEach, describe, expect, it, vi } from "vitest";
import { COMPOSER_WEATHER, DEFAULT_SETTINGS, loadSettings, saveSettings } from "../settings";
import { snowIntensity } from "./composer-weather";

describe("composer weather", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("defaults to snow for existing settings and ignores unsupported modes", () => {
    for (const composerWeather of [undefined, null, "mist", 42]) {
      vi.stubGlobal("localStorage", {
        getItem: () => JSON.stringify({ theme: "dark", composerWeather }),
      });
      expect(loadSettings()).toMatchObject({ composerWeather: "snow", theme: "dark" });
    }
  });

  it("persists all weather modes, including off", () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    });
    for (const { value } of COMPOSER_WEATHER) {
      saveSettings({ ...DEFAULT_SETTINGS, composerWeather: value });
      expect(loadSettings().composerWeather).toBe(value);
    }
  });

  it("keeps the mascot on unless it was switched off", () => {
    for (const [composerMascot, expected] of [[undefined, true], [null, true], [true, true], [false, false]]) {
      vi.stubGlobal("localStorage", { getItem: () => JSON.stringify({ composerMascot }) });
      expect(loadSettings().composerMascot).toBe(expected);
    }
  });

  it("varies snowfall smoothly between steady snow and flurries without dying out", () => {
    const samples = Array.from({ length: 900 }, (_, frame) => snowIntensity(frame / 30));
    expect(Math.min(...samples)).toBeGreaterThanOrEqual(0.5);
    expect(Math.max(...samples)).toBeLessThanOrEqual(1);
    expect(Math.max(...samples) - Math.min(...samples)).toBeGreaterThan(0.35);
    expect(samples.slice(1).every((value, i) => Math.abs(value - samples[i]) < 0.01)).toBe(true);
  });
});
