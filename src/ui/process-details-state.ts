import type { ProcessOpenPosition } from "../settings";

export const PROCESS_BOTTOM_THRESHOLD_PX = 24;
export const MAX_PROCESS_SCROLL_ENTRIES = 200;

export interface ProcessScrollState {
  scrollTop: number;
  atBottom: boolean;
  followTail: boolean;
  anchorKey?: string;
  anchorOffset?: number;
}

export interface ScrollAnchor {
  key: string;
  offset: number;
}

const scrollMemory = new Map<string, ProcessScrollState>();

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function makeKey(sessionKey: string, processKey: string): string {
  return `${sessionKey}\0${processKey}`;
}

export function getProcessScrollState(
  sessionKey: string,
  processKey: string,
): ProcessScrollState | undefined {
  const key = makeKey(sessionKey, processKey);
  const value = scrollMemory.get(key);
  if (!value) return undefined;
  scrollMemory.delete(key);
  scrollMemory.set(key, value);
  return value;
}

export function saveProcessScrollState(
  sessionKey: string,
  processKey: string,
  state: ProcessScrollState,
): void {
  const key = makeKey(sessionKey, processKey);
  const entry: ProcessScrollState = {
    scrollTop: Number.isFinite(state.scrollTop) ? Math.max(0, state.scrollTop) : 0,
    atBottom: state.atBottom,
    followTail: state.followTail,
    ...(typeof state.anchorKey === "string" && typeof state.anchorOffset === "number" && Number.isFinite(state.anchorOffset)
      ? { anchorKey: state.anchorKey, anchorOffset: state.anchorOffset }
      : {}),
  };
  if (scrollMemory.has(key)) scrollMemory.delete(key);
  scrollMemory.set(key, entry);
  while (scrollMemory.size > MAX_PROCESS_SCROLL_ENTRIES) {
    const oldest = scrollMemory.keys().next().value;
    if (oldest === undefined) break;
    scrollMemory.delete(oldest);
  }
}

export function getProcessScrollMemorySizeForTests(): number {
  return scrollMemory.size;
}

export function resetProcessScrollMemoryForTests(): void {
  scrollMemory.clear();
}

export function resolveProcessInitialScroll(opts: {
  saved?: ProcessScrollState;
  openPosition: ProcessOpenPosition;
  scrollHeight: number;
  clientHeight: number;
}): { scrollTop: number; atBottom: boolean; followTail: boolean } {
  const maxScroll = Math.max(0, opts.scrollHeight - opts.clientHeight);
  if (opts.saved) {
    if (opts.saved.followTail) {
      return { scrollTop: maxScroll, atBottom: true, followTail: true };
    }
    const scrollTop = clamp(opts.saved.scrollTop, 0, maxScroll);
    const atBottom = maxScroll - scrollTop < PROCESS_BOTTOM_THRESHOLD_PX;
    return { scrollTop, atBottom, followTail: false };
  }
  if (opts.openPosition === "end") {
    return { scrollTop: maxScroll, atBottom: true, followTail: true };
  }
  return {
    scrollTop: 0,
    atBottom: maxScroll < PROCESS_BOTTOM_THRESHOLD_PX,
    followTail: false,
  };
}

/** Binary search the first child whose bottom extends below `rootTop + 1`. */
export function findScrollAnchorIndex(
  count: number,
  rootTop: number,
  getBottom: (index: number) => number,
): number {
  if (count <= 0 || !Number.isFinite(rootTop)) return -1;
  const threshold = rootTop + 1;
  let lo = 0;
  let hi = count - 1;
  let result = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (getBottom(mid) > threshold) {
      result = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return result;
}

export function computeScrollAnchorAdjustment(
  currentAnchorTop: number,
  savedAnchorOffset: number,
  currentScrollTop: number,
  maxScroll: number,
): number | null {
  if (
    !Number.isFinite(currentAnchorTop) ||
    !Number.isFinite(savedAnchorOffset) ||
    !Number.isFinite(currentScrollTop) ||
    !Number.isFinite(maxScroll)
  ) {
    return null;
  }
  const delta = currentAnchorTop - savedAnchorOffset;
  if (Math.abs(delta) < 1) return null;
  return clamp(currentScrollTop + delta, 0, Math.max(0, maxScroll));
}
