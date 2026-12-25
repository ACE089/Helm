import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../app-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../app-store")>();
  const useApp = Object.assign(
    <T>(selector: (state: ReturnType<typeof actual.useApp.getState>) => T) => selector(actual.useApp.getState()),
    actual.useApp,
  );
  return { ...actual, useApp };
});

import { useApp, type TabState } from "../app-store";
import type { AcpConfigOption } from "../bridge/types";
import { fallbackAcpMode } from "../harness";
import { Composer } from "./Composer";

const initial = useApp.getInitialState();

afterEach(() => {
  useApp.setState(initial, true);
});

function renderKimiComposer(patch: Partial<TabState> = {}) {
  const tab: TabState = { ...initial.welcomeTab, harness: "kimi", acpConfig: {}, ...patch };
  return renderToStaticMarkup(createElement(Composer, { tab, visible: false }));
}

describe("Kimi mode in the composer", () => {
  it("follows the CLI before a first message and distinguishes both automatic modes", () => {
    const noCatalog = renderKimiComposer();
    expect(noCatalog).toContain(">跟随 CLI</span>");
    expect(noCatalog).not.toContain("首次发送后");

    useApp.setState({ harnessCatalog: { kimi: { configOptions: [], defaultMode: "yolo", updatedAtMs: 1 } } });
    const cliYolo = renderKimiComposer();
    expect(cliYolo).toContain(">按需询问</span>");
    expect(cliYolo).toContain("敏感操作仍需确认");

    const userAuto = renderKimiComposer({ acpConfig: { mode: "auto" } });
    expect(userAuto).toContain(">全放行</span>");
    expect(userAuto).toContain("执行计划仍需确认");
    expect(userAuto).toContain("text-danger");
  });

  it("shows the actual mode returned by a live session", () => {
    const mode = fallbackAcpMode("kimi", "plan")!;
    const html = renderKimiComposer({
      live: true,
      acpConfig: { mode: "yolo" },
      chat: { ...initial.welcomeTab.chat, acp: { configOptions: [mode], commands: [], supportsImages: true } },
    });
    expect(html).toContain(">计划</span>");
    expect(html).not.toContain(">按需询问</span>");
  });

  it("keeps the session's last reported options when its process is stopped and the catalog changes", () => {
    const model: AcpConfigOption = {
      id: "model", name: "Model", currentValue: "original", options: [{ value: "original", name: "Original Model" }],
    };
    const thought: AcpConfigOption = {
      id: "thinking", name: "Thinking", category: "thought_level", currentValue: "max", options: [{ value: "max", name: "Max" }],
    };
    useApp.setState({ harnessCatalog: { kimi: {
      configOptions: [{ ...model, currentValue: "new", options: [{ value: "new", name: "New Model" }] }],
      modelCapabilities: [{ id: "original", name: "Original Model", thoughtLevels: [] }],
      defaultMode: "auto", updatedAtMs: 1,
    } } });
    const html = renderKimiComposer({
      live: false,
      chat: { ...initial.welcomeTab.chat, sessionId: "previous", acp: {
        configOptions: [model, thought, fallbackAcpMode("kimi", "plan")!], commands: [], supportsImages: true,
      } },
    });
    expect(html).toContain(">计划</span>");
    expect(html).toContain(">Original Model</span>");
    expect(html).toContain(">最大</span>");
    expect(html).not.toContain(">New Model</span>");
  });
});
