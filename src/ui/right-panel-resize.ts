export const RIGHT_PANEL_MIN = 340;
export const SPLIT_MAIN_MIN = 260;
export const FULLSCREEN_HINT_MAIN = 240;
export const FULLSCREEN_RELEASE_MAIN = 210;
export const FULLSCREEN_TRIGGER_MAIN = 150;

export interface RightPanelDragSnapshot {
  width: number;
  remainingMain: number;
  approachingFullscreen: boolean;
  triggerFullscreen: boolean;
}

export function computeSplitMaxWidth(paneWidth: number | null, fallbackWidth: number): number {
  const total = paneWidth ?? fallbackWidth + SPLIT_MAIN_MIN;
  return Math.max(RIGHT_PANEL_MIN, Math.round(total - SPLIT_MAIN_MIN));
}

export function evaluateRightPanelDrag(rawWidth: number, paneWidth: number): RightPanelDragSnapshot {
  const safePane = Math.max(RIGHT_PANEL_MIN, Math.round(paneWidth));
  const clampedWidth = Math.round(Math.max(RIGHT_PANEL_MIN, Math.min(safePane, rawWidth)));
  const remainingMain = Math.max(0, safePane - clampedWidth);
  return {
    width: clampedWidth,
    remainingMain,
    approachingFullscreen: remainingMain <= FULLSCREEN_HINT_MAIN,
    triggerFullscreen: remainingMain <= FULLSCREEN_TRIGGER_MAIN,
  };
}

export function resolveRightPanelDragEnd(
  rawWidth: number,
  paneWidth: number,
): { enterFullscreen: boolean; width: number } {
  const safePane = Math.max(RIGHT_PANEL_MIN, Math.round(paneWidth));
  const clampedRaw = Math.round(Math.max(RIGHT_PANEL_MIN, Math.min(safePane, rawWidth)));
  const remainingMain = Math.max(0, safePane - clampedRaw);
  if (remainingMain <= FULLSCREEN_RELEASE_MAIN) {
    return { enterFullscreen: true, width: clampedRaw };
  }
  const splitMax = Math.max(RIGHT_PANEL_MIN, safePane - SPLIT_MAIN_MIN);
  return {
    enterFullscreen: false,
    width: Math.min(splitMax, clampedRaw),
  };
}
