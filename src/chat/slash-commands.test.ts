import { describe, expect, it, vi } from "vitest";
import { createMockBridge } from "../bridge/mock";
import { slashSuggestionsFor } from "./slash-commands";

describe("slash suggestions before the first prompt", () => {
  it.each(["claude", "codex", "antigravity"] as const)("finds skills for %s without opening a conversation", async harness => {
    const bridge = createMockBridge("default");
    const start = vi.spyOn(bridge, "startSession");
    const acpStart = vi.spyOn(bridge, "acpStart");
    const prompt = vi.spyOn(bridge, "acpPrompt");
    const commands = await bridge.listSlashCommands(harness, "/project");
    const { skills } = await bridge.listExtensions("/project");
    const matches = slashSuggestionsFor(harness, commands, skills, "CODE-REV", false);
    expect(matches).toMatchObject([{ name: "code-review", badge: harness === "claude" ? "项目" : "技能" }]);
    expect(start).not.toHaveBeenCalled();
    expect(acpStart).not.toHaveBeenCalled();
    expect(prompt).not.toHaveBeenCalled();
  });

  it("keeps session-only ACP commands out of a blank chat and does not mix in Claude skills", () => {
    const commands = ["usage", "/compact", "fork", "rewind", "deploy", "/deploy"].map(name => ({ name, description: "发布" }));
    const skills = [{ slug: "other", name: "other", scope: "user", source: "user", description: "" }];
    const menu = (session: boolean) => slashSuggestionsFor("antigravity", commands, skills, "", session).map(item => item.name);
    expect(menu(false)).toEqual(["btw", "deploy"]);
    expect(menu(true)).toEqual(["compact", "btw", "usage", "deploy"]);
  });

  it("keeps every skill accessible and ranks name prefixes before description matches", () => {
    const commands = Array.from({ length: 20 }, (_, i) => ({ name: "skill-" + i, description: "deploy" }));
    commands.push({ name: "deploy", description: "发布" });
    expect(slashSuggestionsFor("codex", commands, [], "", false)).toHaveLength(22);
    expect(slashSuggestionsFor("codex", commands, [], "dep", false)[0].name).toBe("deploy");
  });
});
