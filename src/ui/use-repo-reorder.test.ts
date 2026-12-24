import { createElement, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type RefObject } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoSummary } from "../bridge/types";
import { useReviewStore } from "../review/store";
import { shouldIgnoreRepoHeaderMouseDown, useRepoReorder } from "./use-repo-reorder";

function makeRepo(relPath: string, name = relPath): RepoSummary {
  return {
    relPath,
    name,
    absPath: `/path/to/workspace/${relPath}`,
    branch: "main",
    detached: false,
    upstream: "origin/main",
    ahead: 0,
    behind: 0,
    unpushedCommits: 0,
    hasHead: true,
    staged: [],
    unstaged: [],
    totalChanged: 0,
    additions: 0,
    deletions: 0,
    error: null,
  };
}

interface MockNode {
  tag: string;
  attrs?: Record<string, string>;
  parent?: MockNode | null;
  rect?: { top: number; bottom: number; left: number; width: number; height: number };
  scrollIntoView?: ReturnType<typeof vi.fn>;
}

function matchesSingleSelector(node: MockNode, selector: string): boolean {
  const trimmed = selector.trim();
  if (trimmed === "[data-repo-header]") {
    return node.attrs != null && "data-repo-header" in node.attrs;
  }
  if (trimmed === "button:not([data-repo-title])") {
    return node.tag === "button" && !(node.attrs && "data-repo-title" in node.attrs);
  }
  return node.tag === trimmed;
}

function toMockElement(node: MockNode): HTMLElement {
  const dataset: Record<string, string> = {};
  if (node.attrs?.["data-repo-header"] !== undefined) {
    dataset.repoHeader = node.attrs["data-repo-header"];
  }
  if (node.attrs?.["data-repo-title"] !== undefined) {
    dataset.repoTitle = node.attrs["data-repo-title"];
  }
  const el = {
    tagName: node.tag.toUpperCase(),
    dataset,
    parentElement: null as HTMLElement | null,
    closest(selectorList: string): HTMLElement | null {
      const selectors = selectorList.split(",");
      let cursor: MockNode | null | undefined = node;
      while (cursor) {
        if (selectors.some((sel) => matchesSingleSelector(cursor!, sel))) {
          return toMockElement(cursor);
        }
        cursor = cursor.parent;
      }
      return null;
    },
    getBoundingClientRect() {
      return node.rect ?? { top: 0, bottom: 56, left: 0, width: 280, height: 56 };
    },
    scrollIntoView: node.scrollIntoView ?? vi.fn(),
  };
  if (node.parent) {
    el.parentElement = toMockElement(node.parent);
  }
  return el as unknown as HTMLElement;
}

function makeMockTextNode(parent: MockNode): EventTarget {
  return { parentElement: toMockElement(parent) } as unknown as EventTarget;
}

function setupDragGlobals() {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const rafQueue: Array<() => void> = [];
  const body = {
    style: { cursor: "", userSelect: "" },
    dataset: {} as Record<string, string | undefined>,
  };
  const storage = new Map<string, string>();

  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("window", {
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: (event: unknown) => void) => {
      listeners.get(type)?.delete(fn);
    },
    getSelection: () => ({ removeAllRanges: () => undefined }),
  });
  vi.stubGlobal("document", { body });
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
    rafQueue.push(cb);
    return rafQueue.length;
  });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);

  const emit = (type: string, event: unknown) => {
    for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
  };
  const flushRaf = () => {
    while (rafQueue.length > 0) rafQueue.shift()!();
  };
  return { body, emit, flushRaf, listeners };
}

function captureUseRepoReorder(
  cwd: string,
  repos: RepoSummary[],
  scrollContainer: HTMLElement | null,
) {
  let api!: ReturnType<typeof useRepoReorder<{ repo: RepoSummary }>>;
  const scrollRef: RefObject<HTMLDivElement | null> = {
    current: scrollContainer as HTMLDivElement | null,
  };
  function Harness() {
    api = useRepoReorder(
      cwd,
      repos,
      repos.map((repo) => ({ repo })),
      scrollRef,
    );
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  return api;
}

describe("shouldIgnoreRepoHeaderMouseDown", () => {
  it("allows dragging from repo title button, its children, and blank header areas", () => {
    const header: MockNode = { tag: "div", attrs: { "data-repo-header": "repo-a" } };
    const leftCol: MockNode = { tag: "div", parent: header };
    const titleBtn: MockNode = { tag: "button", attrs: { "data-repo-title": "repo-a" }, parent: leftCol };
    const titleTextSpan: MockNode = { tag: "span", parent: titleBtn };
    const actionsWrapper: MockNode = { tag: "div", parent: header };

    expect(shouldIgnoreRepoHeaderMouseDown(toMockElement(header))).toBe(false);
    expect(shouldIgnoreRepoHeaderMouseDown(toMockElement(leftCol))).toBe(false);
    expect(shouldIgnoreRepoHeaderMouseDown(toMockElement(titleBtn))).toBe(false);
    expect(shouldIgnoreRepoHeaderMouseDown(toMockElement(titleTextSpan))).toBe(false);
    expect(shouldIgnoreRepoHeaderMouseDown(makeMockTextNode(titleTextSpan))).toBe(false);
    expect(shouldIgnoreRepoHeaderMouseDown(toMockElement(actionsWrapper))).toBe(false);
  });

  it("ignores mousedown originating on branch, history, pull, push buttons or form controls", () => {
    const header: MockNode = { tag: "div", attrs: { "data-repo-header": "repo-a" } };
    const branchBtn: MockNode = { tag: "button", parent: header };
    const branchIcon: MockNode = { tag: "svg", parent: branchBtn };
    const historyBtn: MockNode = { tag: "button", parent: header };
    const pullBtn: MockNode = { tag: "button", parent: header };
    const pushBtn: MockNode = { tag: "button", parent: header };
    const link: MockNode = { tag: "a", parent: header };
    const input: MockNode = { tag: "input", parent: header };
    const select: MockNode = { tag: "select", parent: header };
    const textarea: MockNode = { tag: "textarea", parent: header };

    expect(shouldIgnoreRepoHeaderMouseDown(toMockElement(branchBtn))).toBe(true);
    expect(shouldIgnoreRepoHeaderMouseDown(toMockElement(branchIcon))).toBe(true);
    expect(shouldIgnoreRepoHeaderMouseDown(makeMockTextNode(branchBtn))).toBe(true);
    expect(shouldIgnoreRepoHeaderMouseDown(toMockElement(historyBtn))).toBe(true);
    expect(shouldIgnoreRepoHeaderMouseDown(toMockElement(pullBtn))).toBe(true);
    expect(shouldIgnoreRepoHeaderMouseDown(toMockElement(pushBtn))).toBe(true);
    expect(shouldIgnoreRepoHeaderMouseDown(toMockElement(link))).toBe(true);
    expect(shouldIgnoreRepoHeaderMouseDown(toMockElement(input))).toBe(true);
    expect(shouldIgnoreRepoHeaderMouseDown(toMockElement(select))).toBe(true);
    expect(shouldIgnoreRepoHeaderMouseDown(toMockElement(textarea))).toBe(true);
  });
});

describe("useRepoReorder expanded header drag area", () => {
  beforeEach(() => {
    setupDragGlobals();
    useReviewStore.getState().resetForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function makeMultiRepoDom() {
    const headerAScroll = vi.fn();
    const headerBScroll = vi.fn();
    // Repo A is expanded (files occupy y=56..340), Repo B sits below at y=348..404.
    const headerA: MockNode = {
      tag: "div",
      attrs: { "data-repo-header": "repo-a" },
      rect: { top: 0, bottom: 56, left: 10, width: 300, height: 56 },
      scrollIntoView: headerAScroll,
    };
    const headerB: MockNode = {
      tag: "div",
      attrs: { "data-repo-header": "repo-b" },
      rect: { top: 348, bottom: 404, left: 10, width: 300, height: 56 },
      scrollIntoView: headerBScroll,
    };
    const titleA: MockNode = { tag: "button", attrs: { "data-repo-title": "repo-a" }, parent: headerA };
    const titleB: MockNode = { tag: "button", attrs: { "data-repo-title": "repo-b" }, parent: headerB };
    const blankRailB: MockNode = { tag: "div", parent: headerB };
    const branchBtnB: MockNode = { tag: "button", parent: blankRailB };
    const historyBtnB: MockNode = { tag: "button", parent: headerB };
    const pullBtnB: MockNode = { tag: "button", parent: headerB };
    const pushBtnB: MockNode = { tag: "button", parent: headerB };

    const headerAEl = toMockElement(headerA);
    const headerBEl = toMockElement(headerB);
    const scrollContainer = {
      getBoundingClientRect: () => ({ top: 0, bottom: 600, left: 0, width: 320, height: 600 }),
      scrollTop: 0,
      querySelectorAll: (selector: string) => {
        expect(selector).toBe("[data-repo-header]");
        return [headerAEl, headerBEl];
      },
    } as unknown as HTMLElement;

    return {
      headerA,
      headerB,
      headerAEl,
      headerBEl,
      headerAScroll,
      headerBScroll,
      titleA,
      titleB,
      blankRailB,
      branchBtnB,
      historyBtnB,
      pullBtnB,
      pushBtnB,
      scrollContainer,
    };
  }

  it("reorders when dragging from blank space inside [data-repo-header] and cleans up helmDragging", () => {
    const { body, emit, flushRaf } = setupDragGlobals();
    const dom = makeMultiRepoDom();
    const cwd = "/path/to/workspace";
    const repos = [makeRepo("repo-a"), makeRepo("repo-b")];
    const api = captureUseRepoReorder(cwd, repos, dom.scrollContainer);

    // Grab the bottom blank rail beside the branch button in Repo B's header.
    api.onMouseDown(
      {
        button: 0,
        clientX: 220,
        clientY: 396,
        target: toMockElement(dom.blankRailB),
        currentTarget: dom.headerBEl,
      } as unknown as ReactMouseEvent<HTMLElement>,
      1,
    );

    expect("helmDragging" in body.dataset).toBe(false);

    // Drag up past Repo A's header midpoint (28).
    emit("mousemove", { clientX: 220, clientY: 380 });
    expect(body.dataset.helmDragging).toBe("true");
    emit("mousemove", { clientX: 220, clientY: 20 });
    emit("mouseup", {});

    expect("helmDragging" in body.dataset).toBe(false);
    expect(useReviewStore.getState().repoOrderByCwd[cwd]).toEqual(["repo-b", "repo-a"]);
    flushRaf();
    expect(dom.headerBScroll).toHaveBeenCalledWith({ block: "nearest" });
  });

  it("reorders upward when the floating header's top edge crosses the previous header midline even before the pointer does", () => {
    const { body, emit, flushRaf } = setupDragGlobals();
    const dom = makeMultiRepoDom();
    const cwd = "/path/to/workspace";
    const repos = [makeRepo("repo-a"), makeRepo("repo-b")];
    const api = captureUseRepoReorder(cwd, repos, dom.scrollContainer);

    // Grab near the bottom rail of Repo B's header (top=348, height=56, grabOffsetY=48).
    api.onMouseDown(
      {
        button: 0,
        clientX: 220,
        clientY: 396,
        target: toMockElement(dom.blankRailB),
        currentTarget: dom.headerBEl,
      } as unknown as ReactMouseEvent<HTMLElement>,
      1,
    );

    // Move so floating card top is 22 (< Repo A midline 28 - 4 = 24), while pointerY=70 is still below Repo A (0..56).
    emit("mousemove", { clientX: 220, clientY: 70 });
    expect(body.dataset.helmDragging).toBe("true");
    // Final mouseup at the same position commits repo-b above repo-a even without a re-render.
    emit("mouseup", { clientX: 220, clientY: 70 });

    expect("helmDragging" in body.dataset).toBe(false);
    expect(useReviewStore.getState().repoOrderByCwd[cwd]).toEqual(["repo-b", "repo-a"]);
    flushRaf();
    expect(dom.headerBScroll).toHaveBeenCalledWith({ block: "nearest" });
  });

  it("uses the header as the drag anchor when grabbing the repo card frame", () => {
    const { body, emit, flushRaf } = setupDragGlobals();
    const dom = makeMultiRepoDom();
    const cwd = "/path/to/workspace";
    const repos = [makeRepo("repo-a"), makeRepo("repo-b")];
    const api = captureUseRepoReorder(cwd, repos, dom.scrollContainer);
    const card = {
      querySelector: vi.fn(() => dom.headerBEl),
    } as unknown as HTMLElement;

    api.onMouseDown(
      {
        button: 0,
        clientX: 10,
        clientY: 348,
        target: card,
        currentTarget: card,
      } as unknown as ReactMouseEvent<HTMLElement>,
      1,
    );
    expect(card.querySelector).toHaveBeenCalledWith("[data-repo-header]");
    emit("mousemove", { clientX: 10, clientY: 20 });
    expect(body.dataset.helmDragging).toBe("true");
    emit("mouseup", {});

    expect(body.dataset.helmDragging).toBeUndefined();
    expect(useReviewStore.getState().repoOrderByCwd[cwd]).toEqual(["repo-b", "repo-a"]);
    flushRaf();
    expect(dom.headerBScroll).toHaveBeenCalledWith({ block: "nearest" });
  });

  it("reorders downward smoothly from top title or bottom rail when an expanded repo collapses into its header placeholder", () => {
    const { body, emit, flushRaf } = setupDragGlobals();
    const headerAScroll = vi.fn();
    const headerA: MockNode = {
      tag: "div",
      attrs: { "data-repo-header": "repo-a" },
      rect: { top: 0, bottom: 56, left: 10, width: 300, height: 56 },
      scrollIntoView: headerAScroll,
    };
    const headerB: MockNode = {
      tag: "div",
      attrs: { "data-repo-header": "repo-b" },
      // Initially pushed down below Repo A's expanded files; shifts up to y=64..120 once Repo A collapses on drag start.
      rect: { top: 348, bottom: 404, left: 10, width: 300, height: 56 },
    };
    const blankBottomRailA: MockNode = { tag: "div", parent: headerA };
    const headerAEl = toMockElement(headerA);
    const headerBEl = toMockElement(headerB);
    const scrollContainer = {
      getBoundingClientRect: () => ({ top: 0, bottom: 600, left: 0, width: 320, height: 600 }),
      scrollTop: 0,
      querySelectorAll: () => [headerAEl, headerBEl],
    } as unknown as HTMLElement;

    const cwd = "/path/to/workspace";
    const repos = [makeRepo("repo-a"), makeRepo("repo-b")];
    const api = captureUseRepoReorder(cwd, repos, scrollContainer);

    // Grab the bottom rail of Repo A's header (y=50 inside 0..56) and drag down.
    api.onMouseDown(
      {
        button: 0,
        clientX: 200,
        clientY: 50,
        target: toMockElement(blankBottomRailA),
        currentTarget: headerAEl,
      } as unknown as ReactMouseEvent<HTMLElement>,
      0,
    );
    // Drag starts past threshold; Repo A collapses its expanded file body so Repo B shifts up to y=64..120 (midpoint 92).
    emit("mousemove", { clientX: 200, clientY: 62 });
    expect(body.dataset.helmDragging).toBe("true");
    headerB.rect = { top: 64, bottom: 120, left: 10, width: 300, height: 56 };
    // Crossing Repo B's header midpoint (92) reorders even if Repo B has many expanded files below y=120.
    emit("mousemove", { clientX: 200, clientY: 96 });
    emit("mouseup", {});

    expect("helmDragging" in body.dataset).toBe(false);
    expect(useReviewStore.getState().repoOrderByCwd[cwd]).toEqual(["repo-b", "repo-a"]);
    flushRaf();
    expect(headerAScroll).toHaveBeenCalledWith({ block: "nearest" });
  });

  it("reorders when dragging from [data-repo-title], suppresses click after drag/Escape, and allows normal click", () => {
    const { body, emit } = setupDragGlobals();
    const dom = makeMultiRepoDom();
    const cwd = "/path/to/workspace";
    const repos = [makeRepo("repo-a"), makeRepo("repo-b")];
    const api = captureUseRepoReorder(cwd, repos, dom.scrollContainer);

    // 1. Simple click (< 5px) on repo title does not start drag or suppress collapse click.
    api.onMouseDown(
      {
        button: 0,
        clientX: 60,
        clientY: 364,
        target: toMockElement(dom.titleB),
        currentTarget: dom.headerBEl,
      } as unknown as ReactMouseEvent<HTMLElement>,
      1,
    );
    emit("mousemove", { clientX: 61, clientY: 365 });
    expect("helmDragging" in body.dataset).toBe(false);
    emit("mouseup", {});
    expect(api.suppressClick({ detail: 1 } as ReactMouseEvent)).toBe(false);

    // 2. Drag from repo title then cancel with Escape suppresses trailing pointer click but preserves keyboard activation.
    api.onMouseDown(
      {
        button: 0,
        clientX: 60,
        clientY: 364,
        target: toMockElement(dom.titleB),
        currentTarget: dom.headerBEl,
      } as unknown as ReactMouseEvent<HTMLElement>,
      1,
    );
    emit("mousemove", { clientX: 60, clientY: 350 });
    expect(body.dataset.helmDragging).toBe("true");
    emit("keydown", { key: "Escape" });
    expect("helmDragging" in body.dataset).toBe(false);
    expect(useReviewStore.getState().repoOrderByCwd[cwd]).toBeUndefined();
    expect(api.suppressClick({ detail: 1 } as ReactMouseEvent)).toBe(true);
    expect(api.suppressClick({ detail: 0 } as ReactMouseEvent)).toBe(false);

    // 3. Drag from repo title and drop above Repo A commits new order.
    api.onMouseDown(
      {
        button: 0,
        clientX: 60,
        clientY: 364,
        target: toMockElement(dom.titleB),
        currentTarget: dom.headerBEl,
      } as unknown as ReactMouseEvent<HTMLElement>,
      1,
    );
    emit("mousemove", { clientX: 60, clientY: 20 });
    emit("mouseup", {});
    expect("helmDragging" in body.dataset).toBe(false);
    expect(useReviewStore.getState().repoOrderByCwd[cwd]).toEqual(["repo-b", "repo-a"]);
  });

  it("does not start drag on branch, history, pull, or push buttons, or with marquee modifiers, or in single-repo mode", () => {
    const { body, emit } = setupDragGlobals();
    const dom = makeMultiRepoDom();
    const cwd = "/path/to/workspace";
    const repos = [makeRepo("repo-a"), makeRepo("repo-b")];
    const api = captureUseRepoReorder(cwd, repos, dom.scrollContainer);

    for (const buttonNode of [dom.branchBtnB, dom.historyBtnB, dom.pullBtnB, dom.pushBtnB]) {
      api.onMouseDown(
        {
          button: 0,
          clientX: 120,
          clientY: 364,
          target: toMockElement(buttonNode),
          currentTarget: dom.headerBEl,
        } as unknown as ReactMouseEvent<HTMLElement>,
        1,
      );
      emit("mousemove", { clientX: 120, clientY: 20 });
      expect("helmDragging" in body.dataset).toBe(false);
      emit("mouseup", {});
    }

    // Marquee modifier (Cmd/Ctrl) on blank header space must not trigger repo drag.
    api.onMouseDown(
      {
        button: 0,
        metaKey: true,
        clientX: 220,
        clientY: 396,
        target: toMockElement(dom.blankRailB),
        currentTarget: dom.headerBEl,
      } as unknown as ReactMouseEvent<HTMLElement>,
      1,
    );
    emit("mousemove", { clientX: 220, clientY: 20 });
    expect("helmDragging" in body.dataset).toBe(false);
    emit("mouseup", {});

    expect(useReviewStore.getState().repoOrderByCwd[cwd]).toBeUndefined();

    // Single-repo mode never starts a drag.
    const singleApi = captureUseRepoReorder(cwd, [makeRepo(".")], dom.scrollContainer);
    singleApi.onMouseDown(
      {
        button: 0,
        clientX: 40,
        clientY: 20,
        target: dom.headerAEl,
        currentTarget: dom.headerAEl,
      } as unknown as ReactMouseEvent<HTMLElement>,
      0,
    );
    emit("mousemove", { clientX: 40, clientY: 80 });
    expect("helmDragging" in body.dataset).toBe(false);
    emit("mouseup", {});
  });

  it("preserves Alt+Arrow keyboard reordering on the repo title button and scrolls header into view", () => {
    const { flushRaf } = setupDragGlobals();
    const dom = makeMultiRepoDom();
    const cwd = "/path/to/workspace";
    const repos = [makeRepo("repo-a"), makeRepo("repo-b")];
    const api = captureUseRepoReorder(cwd, repos, dom.scrollContainer);
    const preventDefault = vi.fn();

    api.onKeyDown(
      {
        altKey: true,
        key: "ArrowUp",
        preventDefault,
        currentTarget: toMockElement(dom.titleB),
      } as unknown as ReactKeyboardEvent<HTMLButtonElement>,
      1,
    );

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(useReviewStore.getState().repoOrderByCwd[cwd]).toEqual(["repo-b", "repo-a"]);
    flushRaf();
    expect(dom.headerBScroll).toHaveBeenCalledWith({ block: "nearest" });
  });
});

async function readReviewPaneSource(): Promise<string> {
  const fsModule = "node:fs";
  const fs = (await import(/* @vite-ignore */ fsModule)) as {
    readFileSync: (path: URL, encoding: "utf8") => string;
  };
  return fs.readFileSync(new URL("./ReviewPane.tsx", import.meta.url), "utf8");
}

describe("ReviewPane repo header resting cursor and drag attachment", () => {
  it("attaches mousedown to [data-repo-header] when collapsible and uses cursor-default without grab cursors at rest", async () => {
    const source = await readReviewPaneSource();
    const headerStart = source.indexOf("data-repo-header={repo.relPath}");
    expect(headerStart).toBeGreaterThan(-1);
    const headerBlock = source.slice(headerStart, headerStart + 1400);

    // Drag mousedown lives on [data-repo-header] when collapsible, with select-none & cursor-default.
    const headerOpeningEnd = headerBlock.indexOf('<div className="min-w-0 flex-1">');
    expect(headerOpeningEnd).toBeGreaterThan(-1);
    const headerOpeningTag = headerBlock.slice(0, headerOpeningEnd);
    expect(headerOpeningTag).toContain(
      "onMouseDown={collapsible ? (event) => repoReorder.onMouseDown(event, index) : undefined}",
    );
    expect(headerOpeningTag).toContain('collapsible ? " cursor-default select-none" : ""');

    // [data-repo-title] keeps keyboard reorder & collapse click, uses cursor-default at rest,
    // and never renders resting hand cursors or its own mousedown handler.
    const titleStart = headerBlock.indexOf("data-repo-title={repo.relPath}");
    expect(titleStart).toBeGreaterThan(-1);
    const titleChildrenStart = headerBlock.indexOf("<span", titleStart);
    expect(titleChildrenStart).toBeGreaterThan(titleStart);
    const titleOpeningTag = headerBlock.slice(titleStart, titleChildrenStart);
    expect(titleOpeningTag).toContain("cursor-default");
    expect(titleOpeningTag).not.toContain("cursor-grab");
    expect(titleOpeningTag).not.toContain("active:cursor-grabbing");
    expect(titleOpeningTag).not.toContain("cursor-pointer");
    expect(titleOpeningTag).not.toContain("onMouseDown");
    expect(titleOpeningTag).toContain("onKeyDown={(event) => repoReorder.onKeyDown(event, index)}");

    // No resting grab cursor anywhere in ReviewPane.
    expect(source).not.toContain("cursor-grab");
    expect(source).not.toContain("active:cursor-grabbing");
  });
});
