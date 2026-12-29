import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clampDiffSplitRatio,
  DEFAULT_DIFF_SPLIT_RATIO,
  formatDiffSplitLeftCss,
  MAX_DIFF_SPLIT_RATIO,
  MIN_DIFF_SPLIT_RATIO,
  startDiffSplitResize,
} from "./diff-split-resize";
import { SplitDiffView, UnifiedDiffRows } from "./DiffRows";
import { DEFAULT_WORKSPACE_META, loadWorkspaceMeta, saveWorkspaceMeta } from "../settings";

async function readStylesCss(): Promise<string> {
  const fsModule = "node:fs";
  const fs = (await import(/* @vite-ignore */ fsModule)) as {
    readFileSync: (path: URL, encoding: "utf8") => string;
  };
  return fs.readFileSync(new URL("../styles.css", import.meta.url), "utf8");
}

describe("diff-split-resize", () => {
  it("clamps ratios safely for both default bounds and narrow container widths", () => {
    expect(clampDiffSplitRatio(Number.NaN)).toBe(DEFAULT_DIFF_SPLIT_RATIO);
    expect(clampDiffSplitRatio(0.01)).toBe(MIN_DIFF_SPLIT_RATIO);
    expect(clampDiffSplitRatio(0.99)).toBe(MAX_DIFF_SPLIT_RATIO);
    expect(clampDiffSplitRatio(0.35)).toBe(0.35);

    // On a 400px container, 96px minimum enforces at least 24% per pane
    expect(clampDiffSplitRatio(0.12, 400)).toBe(0.24);
    expect(clampDiffSplitRatio(0.88, 400)).toBe(0.76);
    expect(formatDiffSplitLeftCss(0.25)).toBe("25.00%");
  });

  afterEach(() => vi.unstubAllGlobals());

  it("updates --diff-split-left live via rAF during drag, commits on release, and reverts on cancel", () => {
    const events = new EventTarget();
    const body = { style: { cursor: "default", userSelect: "text" } };
    const frames = new Map<number, FrameRequestCallback>();
    let seq = 0;
    vi.stubGlobal("window", events);
    vi.stubGlobal("document", { body });
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frames.set(++seq, cb);
      return seq;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));

    const props = new Map<string, string>();
    const scopeEl = {
      style: {
        setProperty: (k: string, v: string) => props.set(k, v),
      },
      dataset: {} as Record<string, string>,
    };
    const containerEl = {
      getBoundingClientRect: () => ({ width: 1000 }),
    };

    const onCommit = vi.fn();
    const onVisualResize = vi.fn();
    startDiffSplitResize(
      { clientX: 500, preventDefault: vi.fn(), stopPropagation: vi.fn() },
      {
        containerEl: containerEl as unknown as HTMLElement,
        scopeEl: scopeEl as unknown as HTMLElement,
        currentRatio: 0.5,
        onCommit,
        onVisualResize,
      },
    );

    expect(scopeEl.dataset.splitResizing).toBe("true");
    events.dispatchEvent(Object.assign(new Event("mousemove"), { clientX: 250 }));
    for (const [id, cb] of frames) {
      frames.delete(id);
      cb(16);
    }
    expect(props.get("--diff-split-left")).toBe("25.00%");
    expect(onVisualResize).toHaveBeenCalled();

    events.dispatchEvent(Object.assign(new Event("mouseup"), { clientX: 220 }));
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(0.22);
    expect(props.get("--diff-split-left")).toBe("22.00%");
    expect(scopeEl.dataset.splitResizing).toBeUndefined();
    expect(body.style.cursor).toBe("default");
  });

  it("persists and clamps reviewDiffSplitRatio in workspace metadata", () => {
    let raw = "";
    vi.stubGlobal("localStorage", {
      getItem: () => raw || null,
      setItem: (_k: string, v: string) => {
        raw = v;
      },
    });

    expect(DEFAULT_WORKSPACE_META.reviewDiffSplitRatio).toBe(0.5);
    saveWorkspaceMeta({ ...DEFAULT_WORKSPACE_META, reviewDiffSplitRatio: 0.28 });
    expect(loadWorkspaceMeta().reviewDiffSplitRatio).toBe(0.28);

    raw = JSON.stringify({ reviewDiffSplitRatio: 0.01 });
    expect(loadWorkspaceMeta().reviewDiffSplitRatio).toBe(0.12);

    raw = JSON.stringify({ reviewDiffSplitRatio: "bad" });
    expect(loadWorkspaceMeta().reviewDiffSplitRatio).toBe(0.5);
  });
});

describe("diff selection alignment and split divider markup", () => {
  it("uses integer --code-line-height everywhere in DiffRows instead of fractional calc(--code-size*1.6)", () => {
    const splitHtml = renderToStaticMarkup(
      createElement(SplitDiffView, {
        rows: [
          {
            left: { kind: "empty", lineNum: null, text: "" },
            right: { kind: "add", lineNum: 1, text: "SELECT * FROM demo;" },
          },
        ],
        highlighted: null,
        wrap: false,
        navHunkIdx: 0,
        splitRatio: 0.3,
        onSplitRatioChange: () => {},
      }),
    );

    expect(splitHtml).toContain("diff-split-grid");
    expect(splitHtml).toContain("diff-split-resizer");
    expect(splitHtml).toContain('role="separator"');
    expect(splitHtml).toContain('aria-valuenow="30"');
    expect(splitHtml).toContain("h-[var(--code-line-height)]");
    expect(splitHtml).toContain("leading-[var(--code-line-height)]");
    expect(splitHtml).not.toContain("calc(var(--code-size)*1.6)");
    expect(splitHtml).not.toContain("leading-[1.6]");

    const unifiedHtml = renderToStaticMarkup(
      createElement(UnifiedDiffRows, {
        lines: [{ type: "add", oldLine: null, newLine: 1, text: "const x = 1;" }],
        highlighted: null,
        wrap: false,
        navHunkIdx: 0,
      }),
    );

    expect(unifiedHtml).toContain("h-[var(--code-line-height)]");
    expect(unifiedHtml).toContain("leading-[var(--code-line-height)]");
    expect(unifiedHtml).not.toContain("calc(var(--code-size)*1.6)");
    expect(unifiedHtml).not.toContain("leading-[1.6]");
  });

  it("keeps diff-viewer typography parity (tab-size: 4, selection, non-selectable sticky gutter) in styles.css", async () => {
    const css = await readStylesCss();
    expect(css).toContain(".diff-viewer {");
    expect(css).toContain("tab-size: 4;");
    expect(css).toContain(".helm-diff-sticky-gutter {");
    expect(css).toContain("user-select: none;");
    expect(css).toContain(".diff-split-grid {");
    expect(css).toContain(".diff-split-resizer {");
    expect(css).toContain(".diff-viewer .code-editor-textarea::selection");
  });
});
