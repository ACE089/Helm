import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginInfo, PluginRequest } from "./bridge/types";
import { HARNESSES, hasCapability, isAcp, isHarnessId, nativeSessionId, registerPlugins, sessionKeyFor, supportsCompact, supportsUsage } from "./harness";
import { pluginController } from "./plugins";

function plugin(data: Partial<PluginInfo> = {}): PluginInfo {
  return {
    id: "plugin.echo", name: "Echo", enabled: true, status: "ready", message: "",
    version: "0.5.0", apiVersion: "1.0.0", source: "/example", root: "/example",
    capabilities: [], settings: [], values: {}, ...data,
  };
}

afterEach(() => registerPlugins([]));

describe("external plugin lifecycle", () => {
  it("keeps old session keys separate and recognizes saved harnesses before discovery", () => {
    expect(isHarnessId("plugin.foo-bar_2")).toBe(true);
    expect(isHarnessId("plugin../bad")).toBe(false);
    expect(isAcp("plugin.offline")).toBe(true);
    const key = sessionKeyFor("plugin.echo", "native:1");
    expect(key).not.toBe(sessionKeyFor("plugin.other", "native:1"));
    expect(nativeSessionId("plugin.echo", key)).toBe("native:1");
    expect(nativeSessionId("codex", key)).toBe(key);
  });

  it("does not expose host-only operations or forks missing prerequisites", () => {
    const capabilities = ["chat.side", "session.fork", "session.forkAt", "model.switch", "router", "quota"];
    registerPlugins([plugin({ capabilities })]);
    expect(hasCapability("plugin.echo", "chat.side")).toBe(false);
    expect(hasCapability("plugin.echo", "session.fork")).toBe(false);
    expect(hasCapability("plugin.echo", "router")).toBe(false);
    expect(hasCapability("plugin.echo", "quota")).toBe(true);
    expect(hasCapability("plugin.echo", "model.switch")).toBe(true);
    registerPlugins([plugin({ capabilities: [...capabilities, "session.resume"] })]);
    expect(hasCapability("plugin.echo", "chat.side")).toBe(true);
    expect(hasCapability("plugin.echo", "session.forkAt")).toBe(true);
  });

  it("exposes chat.subagents when declared without requiring session.resume", () => {
    registerPlugins([plugin({ capabilities: [] })]);
    expect(hasCapability("plugin.echo", "chat.subagents")).toBe(false);
    registerPlugins([plugin({ capabilities: ["chat.subagents"] })]);
    expect(hasCapability("plugin.echo", "chat.subagents")).toBe(true);
  });

  it("reports a broken plugin, re-probes cached failures and never executes untrusted imports", async () => {
    const disabled = plugin({ id: "plugin.new", enabled: false, status: "disabled" });
    const failed = plugin({ status: "incompatible", message: "协议版本不匹配" });
    const ok = plugin({ id: "plugin.working" });
    let fixed = false;
    const invoke = vi.fn(async ({ action, id }: PluginRequest) => {
      if (action === "list") return [failed, ok, disabled];
      if (id === ok.id) return [ok];
      return [fixed ? plugin() : failed];
    });
    const warn = vi.fn();
    const run = pluginController(invoke, registerPlugins, warn);
    await run();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining("更新")));
    expect(HARNESSES.map(h => h.id)).toContain("plugin.working");
    expect(HARNESSES.map(h => h.id)).not.toContain("plugin.echo");
    expect(invoke).not.toHaveBeenCalledWith({ action: "probe", id: disabled.id });
    fixed = true;
    await run();
    await vi.waitFor(() => expect(HARNESSES.map(h => h.id)).toContain("plugin.echo"));
    expect(HARNESSES.map(h => h.id)).toContain("claude");
  });

  it("ignores stale health results after disabling a plugin", async () => {
    let finish!: (rows: PluginInfo[]) => void;
    const delayed = new Promise<PluginInfo[]>(resolve => { finish = resolve; });
    const run = pluginController(async ({ action }) => {
      if (action === "probe") return delayed;
      if (action === "disable") return [plugin({ enabled: false, status: "disabled" })];
      return [plugin()];
    }, registerPlugins, vi.fn());
    await run();
    await run({ action: "disable", id: "plugin.echo" });
    finish([plugin()]);
    await delayed;
    await Promise.resolve();
    expect(HARNESSES.some(h => h.id === "plugin.echo")).toBe(false);
  });

  it("only offers compaction when advertised or supported by the driver", () => {
    for (const id of ["claude", "codex", "pi", "opencode", "kimi"] as const) expect(supportsCompact(id)).toBe(true);
    expect(supportsCompact("antigravity")).toBe(false);
    expect(supportsCompact("antigravity", [{ name: "/compact" }])).toBe(true);
    registerPlugins([plugin()]);
    expect(supportsCompact("plugin.echo", [{ name: "compact" }])).toBe(false);
    registerPlugins([plugin({ capabilities: ["chat.compact"] })]);
    expect(supportsCompact("plugin.echo")).toBe(true);
  });

  it("allows /usage on Antigravity and Kimi Code when advertised in ACP commands", () => {
    expect(supportsUsage("kimi")).toBe(false);
    expect(supportsUsage("kimi", [{ name: "usage" }])).toBe(true);
    expect(supportsUsage("antigravity")).toBe(false);
    expect(supportsUsage("antigravity", [{ name: "compact" }])).toBe(false);
    expect(supportsUsage("antigravity", [{ name: "usage" }])).toBe(true);
    expect(supportsUsage("antigravity", [{ name: "/USAGE" }])).toBe(true);
    for (const id of ["claude", "codex", "pi", "opencode"] as const) {
      expect(supportsUsage(id, [{ name: "usage" }])).toBe(false);
    }
  });
});
