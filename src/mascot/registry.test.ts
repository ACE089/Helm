import { describe, expect, it } from "vitest";
import echo from "../../examples/harness-plugins/adapter-echo/mascot.json";
import type { PluginInfo } from "../bridge/types";
import { BUILTINS } from "../harness";
import { mascotFor, pluginMascot } from "./registry";
import { wearGear } from "./stage";

const plugin = (patch: Partial<PluginInfo> = {}): PluginInfo => ({
  id: "plugin.echo", name: "Echo", version: "1.0.0", apiVersion: "1.7.0", source: "/example", root: "/example",
  enabled: true, status: "ready", message: "", runtime: null, capabilities: [], settings: [], values: {},
  mascot: echo, ...patch,
});

describe("mascot registry", () => {
  it("gives every built-in harness its own mascot and compiles each once", () => {
    const packs = BUILTINS.map(harness => mascotFor(harness.id, []));
    expect(new Set(packs.map(pack => pack?.name)).size).toBe(BUILTINS.length);
    expect(mascotFor("codex", [])).toBe(packs[BUILTINS.findIndex(harness => harness.id === "codex")]);
  });

  it("keeps Kimi's piano visible under snow gear and plays the flute and prism animations", () => {
    const { on, gear } = mascotFor("kimi", [])!;
    const piano = on.work!.clips.flat().find(frame => frame.draw.some(layer => layer.slot === "keys"))!;
    for (const scarf of gear.snow!.wear) {
      const slots = wearGear(piano, scarf).map(layer => layer.slot);
      expect(slots.indexOf("wrap")).toBeLessThan(slots.indexOf("keys"));
    }
    const solo = on.trick!.clips.flat().filter(frame => frame.draw.some(layer => layer.slot === "flute"));
    const notes = solo.flatMap(frame => frame.draw.filter(layer => layer.slot === "note"));
    expect(new Set(notes.map(note => note.dy)).size).toBeGreaterThan(1);
    expect(on.done!.clips.flat().some(frame => {
      const slots = frame.draw.map(layer => layer.slot);
      return slots.includes("prism") && slots.includes("ray");
    })).toBe(true);
  });

  it("uses an enabled plugin's pack and keeps it across refreshes that do not change it", () => {
    const pack = mascotFor("plugin.echo", [plugin()]);
    expect(pack?.name).toBe("Echo");
    expect(mascotFor("plugin.echo", [plugin({ mascot: structuredClone(echo), status: "checking" })])).toBe(pack);
    const renamed = mascotFor("plugin.echo", [plugin({ mascot: { ...echo, name: "Echo 2" } })]);
    expect(renamed?.name).toBe("Echo 2");
  });

  it("shows nothing for plugins that are off, broken, without a pack or shipping an invalid one", () => {
    expect(mascotFor("plugin.echo", [])).toBeNull();
    expect(mascotFor("plugin.echo", [plugin({ enabled: false, status: "disabled" })])).toBeNull();
    expect(mascotFor("plugin.echo", [plugin({ status: "error" })])).toBeNull();
    expect(mascotFor("plugin.echo", [plugin({ mascot: undefined })])).toBeNull();
    expect(pluginMascot(plugin({ mascot: undefined }))).toBeNull();

    const broken = plugin({ mascot: { ...echo, on: {} } });
    expect(mascotFor("plugin.echo", [broken])).toBeNull();
    expect(pluginMascot(broken)?.error).toContain("on.idle");
  });
});
