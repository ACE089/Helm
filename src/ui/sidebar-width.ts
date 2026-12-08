export function maxSidebarWidth(windowWidth: number): number {
  return Math.max(0, Math.min(480, windowWidth - 420));
}
