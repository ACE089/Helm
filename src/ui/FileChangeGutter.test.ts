import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../app-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../app-store")>();
  const useApp = Object.assign(
    <T>(selector: (state: ReturnType<typeof actual.useApp.getState>) => T) =>
      selector(actual.useApp.getState()),
    actual.useApp,
  );
  return { ...actual, useApp };
});

import { useApp } from "../app-store";
import { draftGutterMarkers } from "../git/hunk-revert";

afterEach(() => {
  useApp.setState((s) => ({ settings: { ...s.settings, diffWordHighlight: true } }));
});
import { FileChangeGutter, GutterPreviewBody } from "./FileChangeGutter";
import { coalesceLineSegments } from "./OverviewRuler";
import { measureHighlightRects } from "./CodeHighlightLayer";

describe("file gutter", () => {
  it("keeps one interactive bar across virtual chunk boundaries and uses wrapped heights", () => {
    const { markers } = draftGutterMarkers([], "line\n".repeat(200))!;
    const props = {
      markers, rowHeight: 20, offsets: null, startIndex: 64, endIndex: 128,
      language: null, containerRef: { current: null },
    };
    const html = renderToStaticMarkup(createElement(FileChangeGutter, props));
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).toContain('data-kind="add"');
    expect(html).toContain("height:4000px");
    const wrapped = renderToStaticMarkup(createElement(FileChangeGutter, {
      ...props, markers: draftGutterMarkers(["a", "b"], "a\nnext\nmore")!.markers,
      offsets: [0, 60, 100, 120], startIndex: 0, endIndex: 3,
    }));
    expect(wrapped).toContain('data-kind="modify"');
    expect(wrapped).toContain("top:60px;height:60px");
  });

  it("anchors removals at the correct edge, including an empty file", () => {
    for (const [current, edge] of [["b", "top"], ["a", "bottom"], ["", "top"]]) {
      const { markers } = draftGutterMarkers(["a", "b"], current)!;
      const html = renderToStaticMarkup(createElement(FileChangeGutter, {
        markers, rowHeight: 20, offsets: null, startIndex: 0, endIndex: 1,
        language: null, containerRef: { current: null },
      }));
      expect(html).toContain('data-kind="delete"');
      expect(html).toContain(`data-edge="${edge}"`);
    }
  });

  it("renders both versions with word changes, escaping untrusted text", () => {
    const before = 'const name = value.oldLabel + "<img src=x>";';
    const after = 'const name = value.newLabel + "<img src=x>";';
    const marker = draftGutterMarkers([before], after)!.markers[0];
    const html = renderToStaticMarkup(createElement(GutterPreviewBody, { marker, language: "typescript", target: 0 }));
    expect(html).toContain('data-side="old"');
    expect(html).toContain('data-side="new"');
    expect(html).toContain("hljs-keyword");
    expect(html.match(/code-change-word/g)).toHaveLength(2);
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
    expect(html).toContain("oldLabel");
    expect(html).toContain("newLabel");

    useApp.setState((s) => ({ settings: { ...s.settings, diffWordHighlight: false } }));
    const offHtml = renderToStaticMarkup(createElement(GutterPreviewBody, { marker, language: "typescript", target: 0 }));
    expect(offHtml).not.toContain("code-change-word");
    expect(offHtml).toContain("oldLabel");
    expect(offHtml).toContain("newLabel");
  });

  it("includes all lines of additions and removals beyond the previous preview limit", () => {
    const lines = Array.from({ length: 105 }, (_, i) => `value_${i}`);
    const models = [draftGutterMarkers([], lines.join("\n")), draftGutterMarkers(lines, "")];
    for (const model of models) {
      const marker = model!.markers[0];
      const html = renderToStaticMarkup(createElement(GutterPreviewBody, { marker, language: null, target: 61 }));
      expect(html.match(/code-change-row/g)).toHaveLength(lines.length);
      expect(html).toContain("value_0");
      expect(html).toContain("value_104");
      expect(html).toContain('data-target="true"');
    }
  });

  it("preserves marks at the end of a dense overview ruler", () => {
    const lines = Array.from({ length: 1000 }, (_, i) => i * 2 + 1);
    const segments = coalesceLineSegments(lines, 2000);
    expect(segments).toHaveLength(160);
    expect(segments[0].line).toBe(1);
    expect(segments.at(-1)?.line).toBe(1999);
  });
});

describe("editor highlight geometry", () => {
  it("unifies overlapping syntax fragments without bridging wrapped rows or gaps", () => {
    const box = (left: number, right: number, top: number) => ({ left, right, top, width: right - left, height: 16 });
    const stage = { getBoundingClientRect: () => box(100, 600, 20) } as unknown as HTMLElement;
    const node = { nodeValue: "sample" };
    const lineEl = {
      parentElement: stage, isConnected: true,
      ownerDocument: {
        createTreeWalker: () => {
          const nodes = [node];
          return { nextNode: () => nodes.shift() ?? null };
        },
        createRange: () => ({
          setStart() {}, setEnd() {},
          getClientRects: () => [
            box(110, 120, 22), box(120, 135, 22), box(120, 135, 22),
            box(140, 150, 22), box(110, 120, 44),
          ],
        }),
      },
    } as unknown as HTMLElement;
    const rects = measureHighlightRects(stage, [{ lineEl, start: 1, end: 5, kind: "word-read" }]);
    expect(rects.map((r) => [r.left, r.top, r.width])).toEqual([[10, 2, 25], [40, 2, 10], [10, 24, 10]]);
  });
});
