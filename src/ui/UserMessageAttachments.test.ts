import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { collectDomTextMatches } from "./MessageList";
import { UserMessageAttachments } from "./UserMessageAttachments";

describe("sent message attachments", () => {
  it.each([false, true])("keeps file chips in their own row (compact=%s)", (compact) => {
    const markup = renderToStaticMarkup(React.createElement(UserMessageAttachments, {
      compact,
      media: [{ id: "img", kind: "image", label: "Image", mediaType: "image/png", data: "AAAA" }],
      files: [
        { id: "doc", kind: "doc", index: 1, name: "long-release-notes.md", path: "docs/long-release-notes.md" },
        { id: "file", kind: "file", index: 2, name: ".gitignore" },
      ],
      onPreview: vi.fn(),
    }));

    expect(markup).toMatch(/<img [^>]*><\/div><div [^>]*flex-wrap[^>]*><span title="docs\/long-release-notes.md"/);
    expect(markup).toContain(">long-release-notes</span><span class=\"shrink-0\">.md</span>");
    expect(markup).toContain(">.gitignore</span>");
  });

  it("renders corner index badges for multiple images and highlights the hovered image", () => {
    const markup = renderToStaticMarkup(React.createElement(UserMessageAttachments, {
      media: [
        { id: "img-1", kind: "image", label: "图片 1", index: 1, mediaType: "image/png", data: "AAA" },
        { id: "img-2", kind: "image", label: "图片 2", index: 2, mediaType: "image/png", data: "BBB" },
      ],
      files: [],
      highlightedMediaId: "img-2",
      onPreview: vi.fn(),
    }));

    expect(markup).toContain('data-find-ignore="true"');
    expect(markup).toContain(">1</span>");
    expect(markup).toContain(">2</span>");
    expect(markup).toContain("ring-2 ring-blue");
  });

  it("finds full filenames and extensions once across split labels", () => {
    const suffix = { nodeValue: ".md" };
    const stem = {
      nodeValue: "notes",
      parentElement: { hasAttribute: () => true, nextElementSibling: { firstChild: suffix } },
    };
    const next = { nodeValue: "notes.md" };
    vi.stubGlobal("NodeFilter", { SHOW_TEXT: 4 });
    vi.stubGlobal("document", {
      createTreeWalker: () => {
        const nodes = [stem, suffix, next];
        return { nextNode: () => nodes.shift() ?? null };
      },
      createRange: () => ({ setStart: vi.fn(), setEnd: vi.fn() }),
    });
    try {
      const matches = collectDomTextMatches({} as HTMLElement, "notes.md", true);
      expect(matches).toHaveLength(2);
      expect(matches[0].setStart).toHaveBeenCalledWith(stem, 0);
      expect(matches[0].setEnd).toHaveBeenCalledWith(suffix, 3);
      expect(matches[1].setStart).toHaveBeenCalledWith(next, 0);

      const extensions = collectDomTextMatches({} as HTMLElement, ".md", true);
      expect(extensions).toHaveLength(2);
      expect(extensions[0].setStart).toHaveBeenCalledWith(suffix, 0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
