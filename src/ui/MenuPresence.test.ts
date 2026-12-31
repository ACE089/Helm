import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { MenuPresence } from "./MenuPresence";
import { Disclosure } from "./AnimatedHeight";
import { AnchoredMenu, menuPlacement, RefOptionList } from "./GitControls";

it("does not leave empty panels or disclosure boxes in closed lists", () => {
  expect(renderToStaticMarkup(createElement(MenuPresence, { children: false, portal: true }))).toBe("");
  expect(renderToStaticMarkup(createElement(Disclosure, { children: null }))).toBe("");
  expect(renderToStaticMarkup(createElement(AnchoredMenu, {
    anchor: null, onClose() {}, children: "Options",
  }))).toBe("");
});

it("keeps the panel as the positioning root and preserves its role and opening direction", () => {
  const panel = createElement("div", { role: "menu", "data-placement": "top" }, "Options");
  const markup = renderToStaticMarkup(createElement(MenuPresence, { children: panel }));
  expect(markup.match(/<div/g)).toHaveLength(1);
  expect(markup).toContain('role="menu"');
  expect(markup).toContain('data-placement="top"');
  expect(markup).toContain('data-menu-state="open"');
  expect(markup).not.toContain("inert");
});

it("anchors the menu on the side with room without moving its near edge", () => {
  const below = menuPlacement({ left: 32, top: 20, bottom: 46 }, 312, 580, 540);
  const above = menuPlacement({ left: 400, top: 450, bottom: 476 }, 312, 580, 540);
  expect(below).toMatchObject({ left: 32, top: 50 });
  expect(above).toMatchObject({ left: 260, bottom: 94 });
});

it("keeps group headings out of the Git option index and preserves the checked branch", () => {
  const options = [
    { key: "a", label: "topic", group: "Local", tick: true },
    { key: "b", label: "main", group: "Local", disabled: true },
    { key: "c", label: "origin/main", group: "Remote" },
  ];
  const markup = renderToStaticMarkup(createElement(RefOptionList, { options, activeIndex: 2, onPick() {} }));
  expect(markup.match(/git-menu-caption/g)).toHaveLength(2);
  expect(markup.match(/hover-highlight/g)).toHaveLength(1);
  expect(markup).toMatch(/aria-selected="true"[^>]*data-ref-index="0"/);
  expect(markup).toMatch(/disabled=""[^>]*data-ref-index="1"/);
  expect(markup).toContain('data-ref-index="2" title="origin/main"');
});
