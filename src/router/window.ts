import { PAGE } from "./ledger";

export const MAX_RENDERED = 30;
export type Window = { first: string | null; last: string | null };
export const tailWindow: Window = { first: null, last: null };

// `floor` is the first row of the current topic. Earlier rows stay reachable by scrolling up.
export function visibleRange(ids: string[], window: Window, floor = 0) {
  const found = (id: string | null) => (id ? ids.indexOf(id) : -1);
  const to = found(window.last) >= 0 ? found(window.last) + 1 : ids.length;
  const from = found(window.first) >= 0 ? found(window.first) : Math.min(to, Math.max(floor, to - PAGE));
  return { from, to };
}

export function showOlder(ids: string[], window: Window, floor = 0): Window {
  const { from, to } = visibleRange(ids, window, floor);
  const start = Math.max(0, from - PAGE);
  const end = Math.min(to, start + MAX_RENDERED);
  return { first: ids[start] ?? null, last: end >= ids.length ? null : ids[end - 1] };
}

export function showNewer(ids: string[], window: Window, floor = 0): Window {
  const { from, to } = visibleRange(ids, window, floor);
  const end = Math.min(ids.length, to + PAGE);
  const start = Math.max(from, end - MAX_RENDERED);
  return { first: ids[start] ?? null, last: end >= ids.length ? null : ids[end - 1] };
}

/**
 * Only auto-load older messages on scroll when the container is actually scrollable
 * and the user actively scrolled upward into the top threshold. Prevents browser
 * scroll-clamping (e.g. shrinking content to empty after clicking "+" for a new
 * conversation) or downward streaming growth from pulling old history back in.
 */
export function shouldLoadOlderOnScroll(opts: {
  scrollTop: number;
  prevScrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  hasEarlier: boolean;
  threshold?: number;
}): boolean {
  const {
    scrollTop,
    prevScrollTop,
    scrollHeight,
    clientHeight,
    hasEarlier,
    threshold = 40,
  } = opts;
  if (!hasEarlier) return false;
  if (scrollHeight <= clientHeight + 1) return false;
  if (scrollTop >= prevScrollTop) return false;
  return scrollTop <= threshold;
}
