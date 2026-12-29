import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeDragScrollVelocity,
  DRAG_SCROLL_EDGE_SPEED_X,
  DRAG_SCROLL_INNER_EDGE_X_PX,
  DRAG_SCROLL_MAX_SPEED_X,
  startDragSelectionAutoScroll,
} from "./drag-selection-scroll";

describe("computeDragScrollVelocity", () => {
  it("stays zero inside the interior or when scrolling is unavailable in that direction", () => {
    expect(
      computeDragScrollVelocity({
        pointer: 300,
        edgeStart: 100,
        edgeEnd: 600,
        canScrollNeg: true,
        canScrollPos: true,
        allowInnerNeg: true,
        allowInnerPos: true,
      }),
    ).toBe(0);

    expect(
      computeDragScrollVelocity({
        pointer: 80,
        edgeStart: 100,
        edgeEnd: 600,
        canScrollNeg: false,
        canScrollPos: true,
        allowInnerNeg: true,
        allowInnerPos: true,
      }),
    ).toBe(0);
  });

  it("guards the inner edge zone against accidental scrolling when dragging away", () => {
    // Pointer sits inside the inner left edge zone (100..144), but user is dragging right -> no left scroll!
    expect(
      computeDragScrollVelocity({
        pointer: 112,
        edgeStart: 100,
        edgeEnd: 600,
        canScrollNeg: true,
        canScrollPos: true,
        allowInnerNeg: false,
        allowInnerPos: true,
      }),
    ).toBe(0);

    // Dragging left inside the inner left edge zone -> gentle smooth negative velocity
    const innerLeft = computeDragScrollVelocity({
      pointer: 112,
      edgeStart: 100,
      edgeEnd: 600,
      canScrollNeg: true,
      canScrollPos: true,
      allowInnerNeg: true,
      allowInnerPos: false,
    });
    expect(innerLeft).toBeLessThan(0);
    expect(Math.abs(innerLeft)).toBeLessThan(DRAG_SCROLL_EDGE_SPEED_X);
  });

  it("accelerates briskly past the visible code edge (e.g. over sticky gutter or sibling split pane)", () => {
    const atEdge = computeDragScrollVelocity({
      pointer: 100,
      edgeStart: 100,
      edgeEnd: 600,
      canScrollNeg: true,
      canScrollPos: true,
      allowInnerNeg: true,
      allowInnerPos: false,
    });
    const overGutter = computeDragScrollVelocity({
      pointer: 60,
      edgeStart: 100,
      edgeEnd: 600,
      canScrollNeg: true,
      canScrollPos: true,
      allowInnerNeg: false,
      allowInnerPos: false,
    });
    const farLeft = computeDragScrollVelocity({
      pointer: -100,
      edgeStart: 100,
      edgeEnd: 600,
      canScrollNeg: true,
      canScrollPos: true,
      allowInnerNeg: false,
      allowInnerPos: false,
    });

    expect(Math.abs(atEdge)).toBeCloseTo(DRAG_SCROLL_EDGE_SPEED_X, 1);
    expect(Math.abs(overGutter)).toBeGreaterThan(Math.abs(atEdge));
    expect(Math.abs(farLeft)).toBeCloseTo(DRAG_SCROLL_MAX_SPEED_X, 1);

    // Symmetric on the right edge
    const farRight = computeDragScrollVelocity({
      pointer: 900,
      edgeStart: 100,
      edgeEnd: 600,
      canScrollNeg: true,
      canScrollPos: true,
      allowInnerNeg: false,
      allowInnerPos: false,
    });
    expect(farRight).toBeCloseTo(DRAG_SCROLL_MAX_SPEED_X, 1);
  });
});

describe("startDragSelectionAutoScroll", () => {
  afterEach(() => vi.unstubAllGlobals());

  function setupDomMocks() {
    const winEvents = new EventTarget();
    const docEvents = new EventTarget();
    const frames = new Map<number, FrameRequestCallback>();
    let seq = 0;

    vi.stubGlobal("window", winEvents);
    vi.stubGlobal("document", Object.assign(docEvents, { activeElement: null }));
    vi.stubGlobal("Element", class MockElement {});
    vi.stubGlobal("HTMLElement", class MockHTMLElement extends (globalThis.Element as unknown as { new (): object }) {});
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frames.set(++seq, cb);
      return seq;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));

    const runFrames = (stepMs = 16, count = 1) => {
      let now = 1000;
      for (let i = 0; i < count; i += 1) {
        const pending = [...frames.entries()];
        frames.clear();
        now += stepMs;
        for (const [, cb] of pending) cb(now);
      }
    };

    const move = (clientX: number, clientY: number, buttons = 1) =>
      winEvents.dispatchEvent(Object.assign(new Event("mousemove"), { clientX, clientY, buttons }));
    const up = () => winEvents.dispatchEvent(new Event("mouseup"));

    return { winEvents, docEvents, frames, runFrames, move, up };
  }

  it("scrolls left immediately when dragging onto a sticky gutter and extends textarea selection without internal drift", () => {
    const { runFrames, move, up } = setupDomMocks();

    // Scroller starts at x=500..1000, sticky gutter covers x=500..610 (110px wide),
    // so visible code starts at x=610. Currently scrolled right by 300px.
    const gutter = {
      getBoundingClientRect: () => ({ left: 500, right: 610, top: 100, bottom: 500, width: 110, height: 400 }),
    };
    const scroller = Object.assign(new HTMLElement(), {
      isConnected: true,
      clientLeft: 0,
      clientTop: 0,
      clientWidth: 500,
      clientHeight: 400,
      scrollWidth: 1400,
      scrollHeight: 400,
      scrollLeft: 300,
      scrollTop: 0,
      parentElement: null,
      getBoundingClientRect: () => ({ left: 500, right: 1000, top: 100, bottom: 500, width: 500, height: 400 }),
      querySelector: (sel: string) => (sel.includes("sticky-gutter") ? gutter : null),
    });

    const siblingStyleProps = new Map<string, string>();
    const siblingPane = {
      style: {
        userSelect: "",
        getPropertyValue: (k: string) => siblingStyleProps.get(k) ?? "",
        setProperty: (k: string, v: string) => siblingStyleProps.set(k, v),
        removeProperty: (k: string) => siblingStyleProps.delete(k),
      },
    };

    const ta = {
      isConnected: true,
      tagName: "TEXTAREA",
      value: "0123456789".repeat(20),
      selectionStart: 120,
      selectionEnd: 120,
      selectionDirection: "none",
      scrollTop: 6,
      scrollLeft: 12,
      style: { pointerEvents: "" },
      setSelectionRange(start: number, end: number, dir?: "forward" | "backward" | "none") {
        this.selectionStart = start;
        this.selectionEnd = end;
        this.selectionDirection = dir ?? "none";
      },
    };

    const onSync = vi.fn();
    const resolveOffset = vi.fn((_x: number, _y: number, limits: { atLeftLimit: boolean }) =>
      limits.atLeftLimit ? 0 : Math.max(0, Math.round(scroller.scrollLeft / 4)),
    );

    const cancel = startDragSelectionAutoScroll(
      {
        button: 0,
        clientX: 760,
        clientY: 220,
        target: ta as unknown as EventTarget,
      },
      {
        hScroller: scroller as unknown as HTMLElement,
        vScroller: null,
        selectionScope: scroller as unknown as HTMLElement,
        lockSiblingEl: siblingPane as unknown as HTMLElement,
        textareaAdapter: {
          textarea: ta as unknown as HTMLTextAreaElement,
          resolveOffsetAtPoint: resolveOffset,
          onSelectionSync: onSync,
        },
      },
    );

    expect(cancel).not.toBeNull();

    // Drag onto the sticky gutter (x = 570 is still inside scroller.left=500, but 40px left of visible code edge 610!)
    move(570, 220);
    expect(siblingPane.style.userSelect).toBe("none");

    runFrames(16, 6);

    // Should have scrolled left significantly from 300px without ever needing to cross scroller.left=500!
    expect(scroller.scrollLeft).toBeLessThan(240);
    // Internal textarea scroll offsets must stay pinned to 0 so selection never drifts!
    expect(ta.scrollTop).toBe(0);
    expect(ta.scrollLeft).toBe(0);
    // Selection extended backward from anchor (75 -> computed at start, or 120) toward smaller offset
    expect(ta.selectionStart).toBeLessThan(ta.selectionEnd);
    expect(onSync).toHaveBeenCalled();

    // Releasing mouse restores sibling pane user-select cleanly
    up();
    expect(siblingPane.style.userSelect).toBe("");
  });

  it("ignores clicks inside the sticky gutter itself or non-primary mouse buttons", () => {
    setupDomMocks();
    const gutterTarget = Object.assign(new HTMLElement(), {
      tagName: "SPAN",
      closest: (sel: string) => (sel.includes("sticky-gutter") ? {} : null),
    });

    expect(
      startDragSelectionAutoScroll({
        button: 0,
        clientX: 520,
        clientY: 200,
        target: gutterTarget as unknown as EventTarget,
      }),
    ).toBeNull();

    expect(
      startDragSelectionAutoScroll({
        button: 2,
        clientX: 700,
        clientY: 200,
        target: Object.assign(new HTMLElement(), { tagName: "SPAN", closest: () => null }) as unknown as EventTarget,
      }),
    ).toBeNull();

    // Sanity check inner edge constant matches expectation
    expect(DRAG_SCROLL_INNER_EDGE_X_PX).toBeGreaterThanOrEqual(36);
  });
});
