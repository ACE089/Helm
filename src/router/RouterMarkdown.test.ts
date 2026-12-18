import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { RouterMarkdown } from "./RouterMarkdown";

function render(text: string) {
  return renderToStaticMarkup(createElement(RouterMarkdown, {
    text, session: (id, row) => createElement("button", null, (row ? "row-" : "link-") + id),
  }));
}

it("renders nested lists, tables and both Router reference formats", () => {
  const html = render("**进展**\n\n- **[任务](session:a)**\n  - 查看 [[session:b]]\n\n[[session:c]]\n[[session:d]]\n\n|任务|状态|\n|---|---|\n|测试|完成|");
  expect(html).toContain("<strong>进展</strong>");
  expect(html.match(/<ul>/g)).toHaveLength(2);
  expect(html).toContain("<table");
  for (const label of ["link-a", "link-b", "row-c", "row-d"]) expect(html).toContain(label);
  expect(html).not.toContain("session:");
});

it("keeps examples literal and blocks embedded resources and unsafe links", () => {
  const html = render("`[[session:x]]`\n\n~~~\n[[session:y]]\n~~~\n\n[bad](javascript:alert) ![image](https://example.com/image)");
  expect(html).toContain("[[session:x]]");
  expect(html).toContain("[[session:y]]");
  expect(html).not.toMatch(/<img|javascript:|link-x|row-y/);
});
