import { afterEach, expect, it, vi } from "vitest";
import { codexIds, linkCodex, unlinkCodex } from "./codex";
import { kimiIds, linkKimi, unlinkKimi } from "./kimi";
import { DEFAULT_SETTINGS, loadRecentProjects, loadSettings, saveRecentProjects, saveSettings } from "./settings";

afterEach(() => vi.unstubAllGlobals());

it("keeps settings, recent projects, and Codex links working with available storage", () => {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
  });
  saveSettings({ ...DEFAULT_SETTINGS, theme: "dark" });
  expect(loadSettings().theme).toBe("dark");
  const projects = Array.from({ length: 10 }, (_, i) => `/path/to/project-${i}`);
  saveRecentProjects(projects);
  expect(loadRecentProjects()).toEqual(projects.slice(0, 8));
  linkCodex(["one", "one", "two"]);
  expect(codexIds()).toEqual(["one", "two"]);
  unlinkCodex("one");
  expect(codexIds()).toEqual(["two"]);
  expect(linkKimi(["k1", "k1", "k2"])).toBe(true);
  expect(kimiIds()).toEqual(["k1", "k2"]);
  unlinkKimi("k1");
  expect(kimiIds()).toEqual(["k2"]);
});

it.each(["full", "unavailable"])("does not interrupt actions when storage is %s", (failure) => {
  const fail = () => { throw new Error(failure); };
  vi.stubGlobal("localStorage", {
    getItem: failure === "unavailable" ? fail : () => null,
    setItem: fail,
  });
  expect(() => saveSettings(DEFAULT_SETTINGS)).not.toThrow();
  expect(() => saveRecentProjects(["/path/to/project"])).not.toThrow();
  expect(() => linkCodex(["one"])).not.toThrow();
  expect(() => unlinkCodex("one")).not.toThrow();
  expect(linkKimi(["one"])).toBe(false);
  expect(() => unlinkKimi("one")).not.toThrow();
  expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
  expect(loadRecentProjects()).toEqual([]);
  expect(codexIds()).toEqual([]);
  expect(kimiIds()).toEqual([]);
});
