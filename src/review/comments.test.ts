import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createMockBridge } from "../bridge/mock";
import type { Bridge, GitDiffLine } from "../bridge/types";
import { useApp } from "../app-store";
import { buildSplitDiffRows } from "../git/split-diff";
import { DiffCommentProvider } from "../ui/DiffComments";
import { SplitDiffView, UnifiedDiffRows } from "../ui/DiffRows";
import { addDiffCommentToDraft, formatDiffComment, type DiffCommentSource } from "./comments";

const mock = createMockBridge("default");
vi.mock("../bridge", () => ({ bridge: new Proxy({} as Bridge, { get: (_, key) => mock[key as keyof Bridge] }) }));
vi.mock("../app-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../app-store")>();
  const useAppProxy = new Proxy(actual.useApp, {
    apply(target, thisArg, args) {
      const selector = args[0] as ((state: ReturnType<typeof actual.useApp.getState>) => unknown) | undefined;
      if (typeof selector === "function") return selector(actual.useApp.getState());
      return target.apply(thisArg, args as never);
    },
  });
  return { ...actual, useApp: useAppProxy };
});
const app = useApp.getState;
let source: DiffCommentSource;
const line = { side: "new" as const, line: 12, text: "const value = 1;" };
const prompt = vi.spyOn(mock, "acpPrompt");
const send = vi.spyOn(mock, "sendUserMessage");
beforeAll(async () => {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => data.set(k, v), removeItem: (k: string) => data.delete(k) });
  vi.stubGlobal("window", { location: { search: "" }, matchMedia: () => ({ matches: false }) });
  vi.stubGlobal("document", { visibilityState: "hidden", documentElement: { dataset: {} } });
  await app().boot();
  app().newChat("/path/to/workspace");
  source = { cwd: "/path/to/workspace", repoRelPath: "packages/web", filePath: "src/new.ts", oldPath: "src/old.ts", tabId: app().activeTabId! };
});
afterAll(() => vi.unstubAllGlobals());

it("preserves repository, revision side, renamed path and literal code", () => {
  expect(formatDiffComment(source, line, "检查边界")).toContain('"packages/web/src/new.ts":12 (新版 · 未暂存 Diff)');
  const text = formatDiffComment({ ...source, snapshot: true }, { ...line, side: "old", text: "```example```" }, "不要丢失旧值");
  expect(text).toContain('"packages/web/src/old.ts":12 (旧版 · 历史快照)');
  expect(text).toContain("\n````\n```example```\n````\n不要丢失旧值");
  expect(formatDiffComment({ ...source, repoRelPath: ".", staged: true }, line, "检查")).toContain('"src/new.ts":12 (新版 · 已暂存 Diff)');
});

it("accumulates comments in the owning draft without sending, replacing text or selecting another session", () => {
  app().selectTab(source.tabId!);
  app().setDraft("已有说明");
  app().newChat("/path/to/other-workspace");
  const active = app().activeTabId;
  const beforePrompt = prompt.mock.calls.length;
  const beforeSend = send.mock.calls.length;
  expect(addDiffCommentToDraft(source, line, "检查边界")).toBe(true);
  expect(addDiffCommentToDraft(source, { ...line, side: "old", line: 9 }, "保留旧逻辑")).toBe(true);
  const tab = app().tabs[source.tabId!];
  expect(tab.segments.filter(s => s.type === "quote")).toHaveLength(2);
  expect(tab.draft).toContain("已有说明");
  expect(tab.draft).toContain("检查边界");
  expect(tab.draft).toContain("保留旧逻辑");
  expect(app().activeTabId).toBe(active);
  expect(app().tabs[active!].draft).toBe("");
  expect(prompt.mock.calls).toHaveLength(beforePrompt);
  expect(send.mock.calls).toHaveLength(beforeSend);
});

it("refuses empty comments, invalid locations and missing or changed recipients", () => {
  const draft = app().tabs[source.tabId!].draft;
  expect(addDiffCommentToDraft(source, line, "  ")).toBe(false);
  expect(addDiffCommentToDraft(source, { ...line, line: 0 }, "检查")).toBe(false);
  expect(addDiffCommentToDraft({ ...source, tabId: "closed" }, line, "检查")).toBe(false);
  expect(addDiffCommentToDraft({ ...source, cwd: "/path/to/other-workspace" }, line, "检查")).toBe(false);
  expect(app().tabs[source.tabId!].draft).toBe(draft);
});

it("offers comments in unified and split rows, excluding blank split cells", () => {
  const lines: GitDiffLine[] = [
    { type: "del", oldLine: 9, newLine: null, text: "old" },
    { type: "add", oldLine: null, newLine: 12, text: "new" },
    { type: "add", oldLine: null, newLine: 13, text: "extra" },
  ];
  const render = (child: ReturnType<typeof createElement>) => renderToStaticMarkup(createElement(DiffCommentProvider, { ...source, children: child }));
  const unified = render(createElement(UnifiedDiffRows, { lines, highlighted: null, wrap: true }));
  const split = render(createElement(SplitDiffView, { rows: buildSplitDiffRows({ lines }), highlighted: null, wrap: true }));
  expect(unified.match(/aria-expanded="false"/g)).toHaveLength(3);
  expect(split.match(/aria-expanded="false"/g)).toHaveLength(3);
  expect(split).toContain('aria-hidden="true" class="inline-block w-5 shrink-0"');
  const closed = renderToStaticMarkup(createElement(DiffCommentProvider, { ...source, tabId: "closed", children: createElement(UnifiedDiffRows, { lines, highlighted: null, wrap: false }) }));
  expect(closed).not.toContain('aria-expanded="false"');
  expect(closed).not.toContain("inline-block w-5 shrink-0");
});
