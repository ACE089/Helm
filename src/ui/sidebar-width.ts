export const GROUPED_RAIL_WIDTH = 50;

export function maxSidebarWidth(windowWidth: number): number {
  return Math.max(0, Math.min(480, windowWidth - 420));
}

export function maxGroupedRailContentWidth(windowWidth: number): number {
  return Math.max(0, Math.min(480, windowWidth - 420 - GROUPED_RAIL_WIDTH));
}
