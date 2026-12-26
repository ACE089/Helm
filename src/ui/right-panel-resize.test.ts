import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeSplitMaxWidth,
  evaluateRightPanelDrag,
  FULLSCREEN_HINT_MAIN,
  FULLSCREEN_RELEASE_MAIN,
  FULLSCREEN_TRIGGER_MAIN,
  resolveRightPanelDragEnd,
  RIGHT_PANEL_MIN,
  SPLIT_MAIN_MIN,
  startRightPanelResize,
} from "./right-panel-resize";

describe("right-panel-resize", () => {
  it("allows dragging continuously past the old halfway cap without stalling", () => {
    const paneWidth = 1200;
    const mid = evaluateRightPanelDrag(860, paneWidth);
    expect(mid.width).toBe(860);
    expect(mid.remainingMain).toBe(340);
    expect(mid.approachingFullscreen).toBe(false);
    expect(mid.triggerFullscreen).toBe(false);

    const nearEdge = evaluateRightPanelDrag(paneWidth - FULLSCREEN_HINT_MAIN, paneWidth);
    expect(nearEdge.width).toBe(paneWidth - FULLSCREEN_HINT_MAIN);
    expect(nearEdge.approachingFullscreen).toBe(true);
    expect(nearEdge.triggerFullscreen).toBe(false);
  });

  it("triggers fullscreen immediately once remaining main width drops to threshold", () => {
    const paneWidth = 1200;
    const snap = evaluateRightPanelDrag(paneWidth - FULLSCREEN_TRIGGER_MAIN, paneWidth);
    expect(snap.triggerFullscreen).toBe(true);
    expect(snap.approachingFullscreen).toBe(true);
  });

  it("enters fullscreen when released in the narrow edge zone and clamps split width otherwise", () => {
    const paneWidth = 1200;
    expect(resolveRightPanelDragEnd(paneWidth - FULLSCREEN_RELEASE_MAIN, paneWidth)).toEqual({
      enterFullscreen: true,
      width: paneWidth - FULLSCREEN_RELEASE_MAIN,
    });

    // Released between release threshold and split min -> settles cleanly to splitMax
    const settled = resolveRightPanelDragEnd(paneWidth - (FULLSCREEN_RELEASE_MAIN + 20), paneWidth);
    expect(settled.enterFullscreen).toBe(false);
    expect(settled.width).toBe(paneWidth - SPLIT_MAIN_MIN);

    // Released inside normal split range -> preserves exact width
    const normal = resolveRightPanelDragEnd(700, paneWidth);
    expect(normal).toEqual({ enterFullscreen: false, width: 700 });

    // Clamps below minimum width
    expect(resolveRightPanelDragEnd(120, paneWidth)).toEqual({
      enterFullscreen: false,
      width: RIGHT_PANEL_MIN,
    });
  });

  it("computes split max width safely", () => {
    expect(computeSplitMaxWidth(1200, 460)).toBe(1200 - SPLIT_MAIN_MIN);
    expect(computeSplitMaxWidth(400, 460)).toBe(RIGHT_PANEL_MIN);
    expect(computeSplitMaxWidth(null, 500)).toBe(500);
  });
});

describe("right workbench divider", () => {
  afterEach(() => vi.unstubAllGlobals());

  function beginDrag() {
    const events = new EventTarget();
    const body = { style: { cursor: "default", userSelect: "text" } };
    const frames = new Map<number, FrameRequestCallback>();
    let seq = 0;
    vi.stubGlobal("window", events);
    vi.stubGlobal("document", { body });
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.set(++seq, callback);
      return seq;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
    const panel = {
      getBoundingClientRect: () => ({ width: 460 }),
      style: { width: "", removeProperty() { this.width = ""; } },
      dataset: {} as Record<string, string>,
    };
    const commit = vi.fn();
    const fullscreen = vi.fn();
    const cancel = startRightPanelResize(
      { clientX: 740, preventDefault: vi.fn() },
      panel as unknown as HTMLElement,
      1200,
      commit,
      fullscreen,
    );
    const send = (type: string, clientX = 0) =>
      events.dispatchEvent(Object.assign(new Event(type), { clientX }));
    const paint = () => {
      for (const [id, frame] of frames) {
        frames.delete(id);
        frame(0);
      }
    };
    return { panel, body, frames, send, paint, commit, fullscreen, cancel };
  }

  it("paints only the latest width per frame and commits the release position even before the next frame", () => {
    const { panel, frames, send, paint, commit } = beginDrag();
    send("mousemove", 700);
    send("mousemove", 540);
    send("mousemove", 580);
    expect(frames.size).toBe(1);
    expect(panel.style.width).toBe("");
    paint();
    expect(panel.style.width).toBe("620px");
    expect(panel.dataset.resizing).toBe("split");
    send("mousemove", 550);
    expect(commit).not.toHaveBeenCalled();
    send("mouseup", 520);
    expect(commit).toHaveBeenCalledExactlyOnceWith(680);
    expect(frames.size).toBe(0);
    expect(panel.style.width).toBe("");
    expect(panel.dataset.resizing).toBeUndefined();
  });

  it("enters fullscreen immediately even with a pending frame and ignores the subsequent release", () => {
    const { panel, frames, send, paint, commit, fullscreen } = beginDrag();
    send("mousemove", 235);
    paint();
    expect(panel.dataset.resizing).toBe("fullscreen");
    send("mousemove", 200);
    send("mousemove", 140);
    expect(fullscreen).toHaveBeenCalledOnce();
    expect(frames.size).toBe(0);
    expect(panel.style.width).toBe("");
    send("mouseup", 300);
    expect(commit).not.toHaveBeenCalled();
  });

  it.each(["blur", "hide"])("cancels a drag on %s without persisting a partial width", (reason) => {
    const { panel, body, frames, send, paint, cancel, commit, fullscreen } = beginDrag();
    send("mousemove", 560);
    paint();
    send("mousemove", 470);
    if (reason === "blur") send("blur");
    else cancel();
    send("mousemove", 100);
    send("mouseup", 100);
    expect(frames.size).toBe(0);
    expect(panel.style.width).toBe("");
    expect(panel.dataset.resizing).toBeUndefined();
    expect(body.style).toEqual({ cursor: "default", userSelect: "text" });
    expect(commit).not.toHaveBeenCalled();
    expect(fullscreen).not.toHaveBeenCalled();
  });
});
