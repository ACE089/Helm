import { describe, expect, it } from "vitest";
import {
  computeSplitMaxWidth,
  evaluateRightPanelDrag,
  FULLSCREEN_HINT_MAIN,
  FULLSCREEN_RELEASE_MAIN,
  FULLSCREEN_TRIGGER_MAIN,
  resolveRightPanelDragEnd,
  RIGHT_PANEL_MIN,
  SPLIT_MAIN_MIN,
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
