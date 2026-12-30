import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BRANCH_DIFF_MIN,
  BRANCH_LIST_MIN,
  COLLAPSE_DIFF_HINT,
  COLLAPSE_DIFF_RELEASE,
  COLLAPSE_DIFF_TRIGGER,
  COLLAPSE_LIST_HINT,
  COLLAPSE_LIST_RELEASE,
  COLLAPSE_LIST_TRIGGER,
  computeBranchSplitMaxWidth,
  evaluateBranchSplitDrag,
  resolveBranchSplitDragEnd,
  startBranchSplitResize,
} from "./branch-split-resize";

describe("branch-split-resize", () => {
  it("allows dragging continuously past 640px and reports edge hints cleanly", () => {
    const bodyWidth = 1200;
    const wide = evaluateBranchSplitDrag(760, bodyWidth);
    expect(wide.width).toBe(760);
    expect(wide.remainingDiff).toBe(440);
    expect(wide.mode).toBe("split");
    expect(wide.triggerCollapseDiff).toBe(false);
    expect(wide.triggerCollapseList).toBe(false);

    const nearRight = evaluateBranchSplitDrag(bodyWidth - COLLAPSE_DIFF_HINT, bodyWidth);
    expect(nearRight.mode).toBe("collapse-diff");
    expect(nearRight.triggerCollapseDiff).toBe(false);

    const nearLeft = evaluateBranchSplitDrag(COLLAPSE_LIST_HINT, bodyWidth);
    expect(nearLeft.mode).toBe("collapse-list");
    expect(nearLeft.triggerCollapseList).toBe(false);
  });

  it("triggers immediate collapse at either edge threshold", () => {
    const bodyWidth = 1200;
    const snapRight = evaluateBranchSplitDrag(bodyWidth - COLLAPSE_DIFF_TRIGGER, bodyWidth);
    expect(snapRight.mode).toBe("collapse-diff");
    expect(snapRight.triggerCollapseDiff).toBe(true);

    const snapLeft = evaluateBranchSplitDrag(COLLAPSE_LIST_TRIGGER, bodyWidth);
    expect(snapLeft.mode).toBe("collapse-list");
    expect(snapLeft.triggerCollapseList).toBe(true);
  });

  it("resolves release collapse zones and clamps resting split width", () => {
    const bodyWidth = 1200;
    expect(resolveBranchSplitDragEnd(bodyWidth - COLLAPSE_DIFF_RELEASE, bodyWidth)).toEqual({
      action: "collapse-diff",
      width: bodyWidth - COLLAPSE_DIFF_RELEASE,
    });
    expect(resolveBranchSplitDragEnd(COLLAPSE_LIST_RELEASE, bodyWidth)).toEqual({
      action: "collapse-list",
      width: COLLAPSE_LIST_RELEASE,
    });
    // Buffer zone between release threshold and min diff width settles to splitMax.
    expect(resolveBranchSplitDragEnd(bodyWidth - (COLLAPSE_DIFF_RELEASE + 20), bodyWidth)).toEqual({
      action: "split",
      width: bodyWidth - BRANCH_DIFF_MIN,
    });
    // Buffer zone between left release threshold and min list width settles to min list width.
    expect(resolveBranchSplitDragEnd(COLLAPSE_LIST_RELEASE + 20, bodyWidth)).toEqual({
      action: "split",
      width: BRANCH_LIST_MIN,
    });
    expect(resolveBranchSplitDragEnd(720, bodyWidth)).toEqual({
      action: "split",
      width: 720,
    });
    expect(computeBranchSplitMaxWidth(1200, 300)).toBe(1200 - BRANCH_DIFF_MIN);
    expect(computeBranchSplitMaxWidth(null, 300)).toBe(300);
  });
});

describe("branch split divider drag", () => {
  afterEach(() => vi.unstubAllGlobals());

  function beginDrag(startWidth = 340, bodyWidth = 1200) {
    const events = new EventTarget();
    const bodyStyle = { cursor: "default", userSelect: "text" };
    const frames = new Map<number, FrameRequestCallback>();
    let seq = 0;
    vi.stubGlobal("window", events);
    vi.stubGlobal("document", { body: { style: bodyStyle } });
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frames.set(++seq, cb);
      return seq;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));

    const bodyEl = { dataset: {} as Record<string, string> };
    const sidebarEl = {
      getBoundingClientRect: () => ({ width: startWidth }),
      style: { width: "", removeProperty() { this.width = ""; } },
    };
    const commit = vi.fn();
    const collapseDiff = vi.fn();
    const collapseList = vi.fn();
    const cancel = startBranchSplitResize(
      { clientX: startWidth, preventDefault: vi.fn() },
      bodyEl as unknown as HTMLElement,
      sidebarEl as unknown as HTMLElement,
      bodyWidth,
      commit,
      collapseDiff,
      collapseList,
    );
    const send = (type: string, clientX = startWidth) =>
      events.dispatchEvent(Object.assign(new Event(type), { clientX }));
    const paint = () => {
      for (const [id, cb] of frames) {
        frames.delete(id);
        cb(0);
      }
    };
    return { bodyEl, sidebarEl, commit, collapseDiff, collapseList, cancel, send, paint };
  }

  it("paints width via rAF and collapses the right diff pane when dragged to the right edge", () => {
    const drag = beginDrag(340, 1200);
    drag.send("mousemove", 950);
    drag.paint();
    expect(drag.sidebarEl.style.width).toBe("950px");
    expect(drag.bodyEl.dataset.resizing).toBe("collapse-diff");
    expect(drag.collapseDiff).not.toHaveBeenCalled();

    drag.send("mousemove", 1050);
    expect(drag.collapseDiff).toHaveBeenCalledTimes(1);
    expect(drag.sidebarEl.style.width).toBe("");
    expect(drag.bodyEl.dataset.resizing).toBeUndefined();
    expect(drag.commit).not.toHaveBeenCalled();
  });

  it("collapses the left list pane when dragged to the left edge", () => {
    const drag = beginDrag(340, 1200);
    drag.send("mousemove", 190);
    drag.paint();
    expect(drag.sidebarEl.style.width).toBe("190px");
    expect(drag.bodyEl.dataset.resizing).toBe("collapse-list");

    drag.send("mousemove", 130);
    expect(drag.collapseList).toHaveBeenCalledTimes(1);
    expect(drag.bodyEl.dataset.resizing).toBeUndefined();
  });

  it("commits normal widths above 640px cleanly on mouseup", () => {
    const drag = beginDrag(340, 1200);
    drag.send("mousemove", 720);
    drag.paint();
    expect(drag.bodyEl.dataset.resizing).toBe("split");
    drag.send("mouseup", 720);
    expect(drag.commit).toHaveBeenCalledWith(720);
    expect(drag.collapseDiff).not.toHaveBeenCalled();
    expect(drag.collapseList).not.toHaveBeenCalled();
    expect(drag.sidebarEl.style.width).toBe("");
  });
});
