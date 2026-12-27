import { describe, expect, it, vi } from "vitest";
import { createMockBridge } from "../bridge/mock";
import type { Automation, Bridge } from "../bridge";
import type { Block } from "../chat/types";

const mock = createMockBridge("default");
vi.mock("../bridge", () => ({
  bridge: new Proxy({} as Bridge, { get: (_, key) => mock[key as keyof Bridge] }),
}));
import {
  defaultParamValues,
  groupKeyForAutomation,
  sortGroupItems,
  useAutomations,
} from "../automations-store";
import { normalizeCarriageReturns, parseAnsi, stripAnsi } from "./ansi";
import { detectAutomationToolChange } from "./ToolRow";

type ToolBlock = Extract<Block, { kind: "tool" }>;

describe("ansi output parser", () => {
  it("parses standard, 256-color, and truecolor SGR sequences safely", () => {
    const spans = parseAnsi(
      "\u001b[32;1mCompiling\u001b[0m helm \u001b[38;5;208mwarn\u001b[0m \u001b[38;2;10;20;30mrgb\u001b[0m",
    );
    expect(spans).toEqual([
      { text: "Compiling", fg: "#3fb950", bold: true },
      { text: " helm " },
      { text: "warn", fg: "rgb(255,135,0)" },
      { text: " " },
      { text: "rgb", fg: "rgb(10,20,30)" },
    ]);
    expect(stripAnsi("\u001b[31merror:\u001b[0m failed\r\n")).toBe("error: failed\n");
  });

  it("collapses carriage-return progress overwrites without eating CRLF newlines", () => {
    expect(normalizeCarriageReturns("step 1\r\nbuilding 10%\rbuilding 100%\r\ndone")).toBe(
      "step 1\nbuilding 100%\ndone",
    );
  });
});

describe("detectAutomationToolChange", () => {
  it("detects structured output from helm-automation.mjs save", () => {
    const tool: ToolBlock = {
      kind: "tool",
      id: "t1",
      name: "Bash",
      input: { command: "node helm-automation.mjs save --stdin" },
      inputJson: "",
      status: "done",
      childCount: 0,
      result: {
        isError: false,
        text: '{"helmAutomation":true,"action":"created","id":"abc123","slug":"pack-app","name":"打包应用","file":"/path/to/pack-app.json"}\n',
      },
    };
    expect(detectAutomationToolChange(tool)).toEqual({
      id: "abc123",
      name: "打包应用",
      action: "created",
      file: "/path/to/pack-app.json",
    });
  });

  it("detects direct file writes to .helm/automations/*.json and ignores failed runs", () => {
    const writeTool: ToolBlock = {
      kind: "tool",
      id: "t2",
      name: "Write",
      input: {
        file_path: "/path/to/workspace/.helm/automations/release-check.json",
        content: JSON.stringify({ schema: 1, name: "发布检查", command: "bash scripts/check.sh" }),
      },
      inputJson: "",
      status: "done",
      childCount: 0,
      result: { isError: false, text: "ok" },
    };
    expect(detectAutomationToolChange(writeTool)).toEqual({
      name: "发布检查",
      action: "created",
      file: "/path/to/workspace/.helm/automations/release-check.json",
    });

    const failedTool: ToolBlock = {
      ...writeTool,
      status: "error",
      result: { isError: true, text: "permission denied" },
    };
    expect(detectAutomationToolChange(failedTool)).toBeNull();
  });
});

describe("automations store helpers & mock lifecycle", () => {
  const sample: Automation = {
    id: "auto-1",
    slug: "build",
    name: "Build",
    description: "",
    command: "pnpm build",
    cwd: ".",
    location: "project-local",
    projectPath: "/path/to/workspace",
    file: "/path/to/build.json",
    params: [
      { key: "SKIP_TESTS", label: "Skip tests", type: "boolean", default: true },
      { key: "ENV", label: "Env", type: "select", options: ["dev", "prod"] },
      { key: "TAG", label: "Tag", type: "text", required: true },
    ],
    confirm: false,
    artifacts: [],
    resolvedArtifacts: [],
    origin: "user",
    trust: "trusted",
  };

  it("computes default and remembered parameter values and sorts groups stably", () => {
    expect(defaultParamValues(sample)).toEqual({
      SKIP_TESTS: "1",
      ENV: "dev",
      TAG: "",
    });
    expect(defaultParamValues(sample, { SKIP_TESTS: "", TAG: "v1.0.0" })).toEqual({
      SKIP_TESTS: "",
      ENV: "dev",
      TAG: "v1.0.0",
    });
    expect(groupKeyForAutomation(sample)).toBe("project:/path/to/workspace");
    expect(groupKeyForAutomation({ location: "global" })).toBe("global");

    const a = { ...sample, id: "a", name: "Alpha" };
    const b = { ...sample, id: "b", name: "Beta" };
    const c = { ...sample, id: "c", name: "Gamma" };
    expect(sortGroupItems([a, b, c], ["c", "a"]).map((x) => x.id)).toEqual(["c", "a", "b"]);
  });

  it("runs mock CRUD, trust gating, secret rejection, and skill installation end-to-end", async () => {
    const store = useAutomations.getState();
    const list = await store.refresh();
    expect(list.length).toBeGreaterThanOrEqual(3);

    await expect(
      store.save({
        location: "project-local",
        projectPath: "/path/to/workspace",
        definition: {
          schema: 1,
          name: "Bad Secret",
          command: "echo test",
          env: { API_SECRET: "nope" },
        },
      }),
    ).rejects.toMatchObject({ code: "secret_env_key" });

    const saved = await store.save({
      location: "project-local",
      projectPath: "/path/to/workspace",
      definition: {
        schema: 1,
        name: "Local Check",
        command: "pnpm typecheck",
        cwd: ".",
      },
    });
    expect(saved.trust).toBe("trusted");

    const untrusted = list.find((item) => item.trust === "untrusted");
    expect(untrusted).toBeDefined();
    await expect(store.run(untrusted!.id)).rejects.toMatchObject({
      code: "untrusted_automation",
    });

    const trusted = await store.trust(untrusted!.id);
    expect(trusted.trust).toBe("trusted");

    const started = await store.run(trusted.id);
    expect(started.status).toBe("running");
    await store.stop(started.runId);
    const runs = await store.loadRuns(trusted.id);
    expect(runs[0]?.status).toBe("stopped");

    await store.refreshSkills();
    expect(Object.keys(useAutomations.getState().skillStatuses)).toEqual(
      expect.arrayContaining(["claude", "codex", "antigravity", "kimi", "pi", "opencode"]),
    );
  });
});
