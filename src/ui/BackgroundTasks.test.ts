import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { createChatState } from "../chat/reducer";
import type { FinishedShellTask, ShellTask } from "../chat/shell-tasks";
import { setLanguagePreference } from "../locale";
import { BackgroundTasks, buildBackgroundTaskSections } from "./BackgroundTasks";

afterEach(() => {
  setLanguagePreference("zh-CN");
});

const runningTask = (id: string, command: string, startedAt = 1_000): ShellTask => ({
  id,
  command,
  startedAt,
  backgrounded: true,
});

const finishedTask = (
  id: string,
  outcome: FinishedShellTask["outcome"],
  command: string,
  startedAt = 1_000,
  endedAt = 13_000,
): FinishedShellTask => ({
  id,
  command,
  startedAt,
  endedAt,
  backgrounded: true,
  outcome,
});

function renderBar(shellTasks: ShellTask[], finishedShellTasks: FinishedShellTask[] = []): string {
  const chat = createChatState({ shellTasks, finishedShellTasks });
  return renderToStaticMarkup(createElement(BackgroundTasks, { chat, tabId: "tab-1" }));
}

describe("BackgroundTasks", () => {
  it("renders nothing when a session has no running or finished background tasks", () => {
    expect(renderBar([], [])).toBe("");
    expect(renderBar([{ id: "fg", command: "ls", startedAt: 1_000, backgrounded: false }], [])).toBe("");
  });

  it("stays visible after tasks finish and shows single finished task status, name, and duration", () => {
    const completed = renderBar([], [finishedTask("b1", "completed", "pnpm build", 1_000, 13_000)]);
    expect(completed).toContain("data-mascot-perch");
    expect(completed).toContain("后台任务已完成");
    expect(completed).toContain("pnpm build");
    expect(completed).toContain("12 秒");

    const stopped = renderBar([], [finishedTask("b2", "stopped", "npx vite --port 1420", 1_000, 91_000)]);
    expect(stopped).toContain("后台任务已停止");
    expect(stopped).toContain("npx vite --port 1420");
    expect(stopped).toContain("1 分 30 秒");

    const failed = renderBar([], [finishedTask("b3", "failed", "pnpm test", 0, undefined)]);
    expect(failed).toContain("后台任务执行失败");
    expect(failed).toContain("pnpm test");
    expect(failed).toContain("text-danger");
  });

  it("summarizes multiple finished tasks by shared or mixed outcomes", () => {
    const allCompleted = renderBar([], [
      finishedTask("b1", "completed", "pnpm typecheck"),
      finishedTask("b2", "completed", "pnpm test"),
    ]);
    expect(allCompleted).toContain("2 个后台任务已完成");

    const mixed = renderBar([], [
      finishedTask("b1", "completed", "pnpm build"),
      finishedTask("b2", "failed", "pnpm test"),
      finishedTask("b3", "stopped", "pnpm dev"),
      finishedTask("b4", "stopped", "cargo watch"),
    ]);
    expect(mixed).toContain("后台任务");
    expect(mixed).toContain("1 已完成");
    expect(mixed).toContain("1 失败");
    expect(mixed).toContain("2 已停止");
  });

  it("shows finished breakdown alongside running tasks", () => {
    const html = renderBar(
      [runningTask("dev", "pnpm dev")],
      [
        finishedTask("b1", "completed", "pnpm build"),
        finishedTask("b2", "stopped", "node server.js"),
      ],
    );
    expect(html).toContain("1 个后台任务运行中");
    expect(html).toContain("pnpm dev");
    expect(html).toContain("1 已完成");
    expect(html).toContain("1 已停止");
  });

  it("translates finished summaries in English locale", () => {
    setLanguagePreference("en");
    const html = renderBar([], [
      finishedTask("b1", "completed", "pnpm build"),
      finishedTask("b2", "stopped", "pnpm dev"),
    ]);
    expect(html).toContain("Background tasks");
    expect(html).toContain("1 completed");
    expect(html).toContain("1 stopped");
  });

  it("groups running and all finished tasks by outcome without truncating to 4", () => {
    const finished = [
      finishedTask("f1", "completed", "cmd 1"),
      finishedTask("f2", "completed", "cmd 2"),
      finishedTask("f3", "completed", "cmd 3"),
      finishedTask("f4", "failed", "cmd 4"),
      finishedTask("f5", "stopped", "cmd 5"),
      finishedTask("f6", "ended", "cmd 6"),
    ];
    const sections = buildBackgroundTaskSections([runningTask("r1", "pnpm dev")], finished);
    expect(sections.map((section) => [section.key, section.tasks.map((task) => task.id)])).toEqual([
      ["running", ["r1"]],
      ["completed", ["f1", "f2", "f3"]],
      ["failed", ["f4"]],
      ["stopped", ["f5"]],
      ["ended", ["f6"]],
    ]);

    const finishedOnly = buildBackgroundTaskSections([], [finishedTask("s1", "stopped", "pnpm dev")]);
    expect(finishedOnly.map((section) => section.key)).toEqual(["stopped"]);
  });
});
