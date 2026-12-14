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
