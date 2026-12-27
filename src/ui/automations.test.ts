import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as automationStore from "../automations-store";
import { describe, expect, it, vi } from "vitest";
import { createMockBridge } from "../bridge/mock";
import type { Automation, Bridge } from "../bridge";
import type { Block } from "../chat/types";

const mock = createMockBridge("default");
vi.mock("../bridge", () => ({
  bridge: new Proxy({} as Bridge, { get: (_, key) => mock[key as keyof Bridge] }),
}));
import {
  applyAutomationRunUpdate,
  defaultParamValues,
  groupKeyForAutomation,
  sortGroupItems,
  useAutomations,
} from "../automations-store";
import { useApp } from "../app-store";
import { automationRunNotification } from "../task-notifications";
import { normalizeCarriageReturns, parseAnsi, stripAnsi } from "./ansi";
import {
  AutomationEditDrawer,
  parseAutomationJsonDefinition,
  validateAutomationDraft,
} from "./AutomationEditDrawer";
import { AutomationsPage, resolveSelectedAutomation } from "./AutomationsPage";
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

  it("handles colored carriage-return overwrites and CSI K line-erase without splitting ANSI codes", () => {
    const erased = "\u001b[32mCompiling very-long-crate-name v0.1.0\u001b[0m\r\u001b[2K\u001b[32mDone!\u001b[0m";
    expect(parseAnsi(erased)).toEqual([{ text: "Done!", fg: "#3fb950" }]);
    expect(stripAnsi(erased)).toBe("Done!");

    const shorterOverwrite = "\u001b[38;5;208mLong text\u001b[0m\r\u001b[32mHi\u001b[0m";
    expect(parseAnsi(shorterOverwrite)).toEqual([
      { text: "Hi", fg: "#3fb950" },
      { text: "ng text", fg: "rgb(255,135,0)" },
    ]);
    expect(stripAnsi(shorterOverwrite)).toBe("Hing text");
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

    // Read calls on automation files (e.g. during "Fix with AI") must never trigger a created card.
    const readTool: ToolBlock = {
      ...writeTool,
      name: "Read",
      result: { isError: false, text: '{"helmAutomation":true,"name":"Fake"}\n' },
    };
    expect(detectAutomationToolChange(readTool)).toBeNull();

    // Workspace-relative .helm/automations paths and Codex fileChanges are supported.
    const relWrite: ToolBlock = {
      ...writeTool,
      input: {
        file_path: ".helm/automations/release-check.json",
        content: JSON.stringify({ schema: 1, name: "发布检查", command: "bash scripts/check.sh" }),
      },
    };
    expect(detectAutomationToolChange(relWrite)).toEqual({
      name: "发布检查",
      action: "created",
      file: ".helm/automations/release-check.json",
    });

    const codexChange: ToolBlock = {
      kind: "tool",
      id: "t3",
      name: "apply_patch",
      input: {
        fileChanges: [
          {
            path: ".helm/automations/codex-pack.json",
            kind: { type: "add" },
            newText: JSON.stringify({ schema: 1, name: "Codex Pack", command: "pnpm build" }),
          },
        ],
      },
      inputJson: "",
      status: "done",
      childCount: 0,
      result: { isError: false, text: "ok" },
    };
    expect(detectAutomationToolChange(codexChange)).toEqual({
      name: "Codex Pack",
      action: "created",
      file: ".helm/automations/codex-pack.json",
    });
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

  function renderPage(state: Partial<automationStore.AutomationsState>) {
    const snapshot = { ...useAutomations.getInitialState(), loaded: true, ...state };
    // Server rendering normally reads the immutable initial store snapshot.
    const hook = vi.spyOn(automationStore, "useAutomations")
      .mockImplementation((select) => select(snapshot));
    try {
      return renderToStaticMarkup(createElement(AutomationsPage));
    } finally {
      hook.mockRestore();
    }
  }

  it("separates loading from the two creation choices and shows complete template commands", () => {
    expect(renderPage({ loaded: false })).not.toContain("空白脚本");
    const html = renderPage({ items: [] });
    expect(html).toContain("空白脚本");
    expect(html).toContain("在对话中创建");
    expect(html).toContain("管理对话技能");
    expect(html).toContain("pnpm typecheck &amp;&amp; pnpm test");
    expect(html).toContain("pnpm typecheck &amp;&amp; pnpm build");
    expect(html).not.toContain("未安装");
    expect(html).not.toContain("搜索脚本");
  });

  it("keeps execution settings in the editor and shows the working directory and command once", () => {
    const script: Automation = {
      ...sample, description: "Compile the workspace", confirm: true,
      timeoutMinutes: 45, origin: "agent", cwd: "client",
    };
    const html = renderPage({ items: [script] });
    expect(html).toContain("搜索脚本");
    expect(html).toContain("/path/to/workspace/client");
    expect(html.match(/pnpm build/g)).toHaveLength(1);
    expect(html).toContain('title="Compile the workspace"');
    expect(html).not.toContain(">Compile the workspace<");
    expect(html).not.toContain("仅本机");
    expect(html).not.toContain("运行前确认");
    expect(html).not.toContain("对话生成");
    expect(html).not.toContain("暂无输出");
    expect(html).not.toContain("运行记录");
    expect(html).toContain('aria-label="Skip tests"');
    const editor = renderToStaticMarkup(createElement(AutomationEditDrawer, {
      seed: { mode: "edit", source: script }, onClose: () => {},
    }));
    expect(editor).toContain("仅本机");
    expect(editor).toContain('aria-label="运行前确认" aria-checked="true"');
    expect(editor).toContain('value="45"');
    expect(editor).toContain('value="Compile the workspace"');
  });

  it("keeps trust review, environment overrides and the definition visible before running", () => {
    const script: Automation = {
      ...sample, location: "project-shared", trust: "changed", env: { TARGET: "preview" },
    };
    const html = renderPage({ items: [script] });
    expect(html).toContain("重新确认命令");
    expect(html).toContain(script.file);
    expect(html).toContain("TARGET=");
    expect(html).toContain("preview");
    expect(html).toContain("信任并运行");
    expect(html).not.toContain('aria-label="运行 Build"');
    expect(html).toContain("$HELM_PARAM_TAG");
  });

  it("offers diagnostics and history for previous runs and shows live stop controls", () => {
    const run = { runId: "first", automationId: sample.id, params: {}, startedAt: 1 };
    const failed = { ...run, status: "failed" as const, exitCode: 1, endedAt: 1000 };
    const live = { ...run, runId: "second", status: "running" as const };
    const script = { ...sample, lastRun: failed };
    const html = renderPage({ items: [script] });
    expect(html).toContain("在对话中排查");
    expect(html).toContain("exit 1");
    const running = renderPage({
      items: [script], liveRuns: { [sample.id]: live }, runsByAutomation: { [sample.id]: [live, failed] },
    });
    expect(running).toContain("运行记录");
    expect(running).toContain("运行中");
    expect(running).toContain('aria-label="停止 Build"');
  });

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
    // Stale remembered values no longer in select options or invalid for boolean fall back cleanly.
    expect(defaultParamValues(sample, { SKIP_TESTS: "not-a-bool", ENV: "removed-opt" })).toEqual({
      SKIP_TESTS: "1",
      ENV: "dev",
      TAG: "",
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

  it("never downgrades a fast-finishing run back to running when finish event precedes run() return", async () => {
    const store = useAutomations.getState();
    const list = await store.refresh();
    const trusted = list.find((item) => item.trust === "trusted")!;
    const origRun = mock.automationRun;
    const fastRunId = "run-fast-race-1";
    mock.automationRun = async (id, params) => {
      const started = {
        runId: fastRunId,
        automationId: id,
        status: "running" as const,
        startedAt: Date.now(),
        params,
      };
      // Simulate backend finish event arriving before invoke("automation_run") resolves.
      applyAutomationRunUpdate({
        ...started,
        status: "succeeded",
        endedAt: Date.now() + 5,
        exitCode: 0,
      });
      return started;
    };
    try {
      const result = await store.run(trusted.id);
      expect(result.status).toBe("succeeded");
      const after = useAutomations.getState();
      expect(after.liveRuns[trusted.id]).toBeUndefined();
      expect(after.runsByAutomation[trusted.id]?.[0]?.status).toBe("succeeded");
      expect(after.items.find((a) => a.id === trusted.id)?.lastRun?.status).toBe("succeeded");
    } finally {
      mock.automationRun = origRun;
    }
  });

  it("auto-clears new card highlights after timeout without requiring another refresh", async () => {
    vi.useFakeTimers();
    try {
      const store = useAutomations.getState();
      await store.refresh();
      const created = await mock.automationSave({
        location: "global",
        definition: { schema: 1, name: "Highlight Test", command: "echo hi" },
      });
      await store.refresh({ highlightNew: true });
      expect(useAutomations.getState().highlightedIds[created.id]).toBeDefined();

      vi.advanceTimersByTime(6100);
      expect(useAutomations.getState().highlightedIds[created.id]).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("strictly validates JSON editor payloads and preserves commas inside select options", () => {
    expect(parseAutomationJsonDefinition(JSON.stringify({ schema: 2, name: "x", command: "echo" })).ok).toBe(false);
    expect(
      parseAutomationJsonDefinition(
        JSON.stringify({
          schema: 1,
          name: "Bad Param",
          command: "echo",
          params: [{ key: "NUM", type: "number" }],
        }),
      ).ok,
    ).toBe(false);
    expect(
      parseAutomationJsonDefinition(
        JSON.stringify({ schema: 1, name: "Bad Timeout", command: "echo", timeoutMinutes: "abc" }),
      ).ok,
    ).toBe(false);
    expect(
      parseAutomationJsonDefinition(
        JSON.stringify({ schema: 1, name: "Bad Env", command: "echo", env: { FOO: 123 } }),
      ).ok,
    ).toBe(false);

    const valid = parseAutomationJsonDefinition(
      JSON.stringify({
        schema: 1,
        name: "Comma Options",
        command: "echo $HELM_PARAM_REGION",
        params: [
          {
            key: "REGION",
            label: "Region",
            type: "select",
            options: ["us-east, primary", "eu-west, backup"],
            default: "us-east, primary",
          },
        ],
      }),
    );
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.definition.params[0].options).toEqual(["us-east, primary", "eu-west, backup"]);
    }
  });

  it("respects taskDone and taskErrors settings for automation notifications", () => {
    expect(
      automationRunNotification(
        { automationId: "a1", status: "succeeded" },
        "Build",
        { taskDone: false, taskErrors: true },
      ),
    ).toBeNull();
    expect(
      automationRunNotification(
        { automationId: "a1", status: "succeeded" },
        "Build",
        { taskDone: true, taskErrors: false },
      ),
    ).toEqual({ key: "automation:a1", title: "Build 已完成" });
    expect(
      automationRunNotification(
        { automationId: "a1", status: "failed" },
        "Build",
        { taskDone: true, taskErrors: false },
      ),
    ).toBeNull();
    expect(
      automationRunNotification(
        { automationId: "a1", status: "timeout" },
        "Build",
        { taskDone: false, taskErrors: true },
      ),
    ).toEqual({ key: "automation:a1", title: "Build 运行超时" });
  });

  it("resolves selected automation strictly within filtered items and bumps composerFocusSeq on AI draft creation", () => {
    const globalItem: Automation = { ...sample, id: "g-1", location: "global", projectPath: undefined };
    const projectItem: Automation = { ...sample, id: "p-1", location: "project-local" };

    // When filtering to project items only, a previously selected global item must not leak into the detail pane.
    expect(resolveSelectedAutomation([projectItem], "g-1")?.id).toBe("p-1");
    expect(resolveSelectedAutomation([], "g-1")).toBeNull();
    expect(resolveSelectedAutomation([globalItem, projectItem], "p-1")?.id).toBe("p-1");

    // Clicking "Generate in chat" / "Debug in chat" exits global tasks page and requests immediate composer focus.
    useApp.getState().showAutomations();
    expect(useApp.getState().tasksOpen).toBe(true);
    useApp.getState().newChat("/path/to/workspace", "用 helm-automation 技能帮我创建一个自动化：");
    const state = useApp.getState();
    expect(state.tasksOpen).toBe(false);
    const createdTab = state.activeTabId ? state.tabs[state.activeTabId] : undefined;
    expect(createdTab?.draft).toBe("用 helm-automation 技能帮我创建一个自动化：");
    expect(createdTab?.composerFocusSeq).toBe(1);
  });

  it("catches incomplete parameter rows, blank/duplicate env rows, and non-integer timeouts in form validation", () => {
    const baseDef = {
      schema: 1 as const,
      name: "Verify",
      description: "",
      command: "pnpm test",
      cwd: ".",
      params: [],
      confirm: false,
      timeoutMinutes: 60,
      artifacts: [],
    };

    expect(
      validateAutomationDraft({
        definition: baseDef,
        location: "project-local",
        projectPath: "/path/to/workspace",
        rawParams: [
          {
            id: "r1",
            key: "",
            label: "Missing key",
            type: "boolean",
            defaultText: "",
            defaultBool: false,
            options: [],
            required: false,
          },
        ],
      }).params,
    ).toBeTruthy();

    expect(
      validateAutomationDraft({
        definition: baseDef,
        location: "project-local",
        projectPath: "/path/to/workspace",
        rawEnvRows: [{ id: "e1", key: "", value: "info" }],
      }).env,
    ).toBeTruthy();

    expect(
      validateAutomationDraft({
        definition: { ...baseDef, env: { RUST_LOG: "info" } },
        location: "project-local",
        projectPath: "/path/to/workspace",
        rawEnvRows: [
          { id: "e1", key: "RUST_LOG", value: "debug" },
          { id: "e2", key: "RUST_LOG", value: "info" },
        ],
      }).env,
    ).toBeTruthy();

    expect(
      validateAutomationDraft({
        definition: baseDef,
        location: "project-local",
        projectPath: "/path/to/workspace",
        rawTimeoutText: "abc",
      }).timeoutMinutes,
    ).toBeTruthy();

    expect(
      validateAutomationDraft({
        definition: { ...baseDef, cwd: "../outside" },
        location: "project-local",
        projectPath: "/path/to/workspace",
      }).cwd,
    ).toBeTruthy();
  });
});
