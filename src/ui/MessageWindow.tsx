import { Component, createRef, type ReactNode } from "react";
import type { DisplayEntry } from "../chat/turn-groups";

export const WINDOW_THRESHOLD = 100;
const OVERSCAN = 10;
type WindowRange = { start: number; end: number };
type WindowState = WindowRange & { count: number };
type Props = {
  entries: DisplayEntry[];
  full: boolean;
  initialRow?: number;
  target: number;
  renderEntry: (index: number) => ReactNode;
};

function initialWindow(count: number, initialRow?: number): WindowState {
  const range = messageWindow(
    count,
    initialRow ?? Math.max(0, count - 18),
    (initialRow ?? count) + 8,
  );
  return { ...range, count };
}

export function messageWindow(count: number, first: number, last: number): WindowRange {
  if (count <= WINDOW_THRESHOLD) return { start: 0, end: count };
  return { start: Math.max(0, Math.min(first, count - 1) - OVERSCAN), end: Math.min(count, last + OVERSCAN + 1) };
}

// Find the row intersecting a reading line, including when one answer spans several screens.
export function rowAt(rows: HTMLCollection, y: number): number {
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid].getBoundingClientRect().bottom < y) lo = mid + 1;
    else hi = mid;
  }
  return Math.min(lo, rows.length - 1);
}

function entryId(entry: DisplayEntry) {
  return entry.kind === "assistant_turn" ? entry.id : entry.item.id;
}

type Anchor = { index: number; top: number } | "bottom" | null;

// Keep lightweight anchors for navigation and replace only offscreen message bodies.
// React's pre-mutation snapshot preserves the reading line even in WebKit, without
// relying on native scroll anchoring when estimated heights become exact.
export class MessageWindow extends Component<Props, WindowState, Anchor> {
  private container = createRef<HTMLDivElement>();
  private heights = new Map<string, number>();
  private observer?: ResizeObserver;
  private viewport?: HTMLElement;
  state: WindowState = initialWindow(this.props.entries.length, this.props.initialRow);

  static getDerivedStateFromProps(props: Props, state: WindowState): WindowState | null {
    const count = props.entries.length;
    if (count <= WINDOW_THRESHOLD) {
      if (state.start === 0 && state.end === count && state.count === count) return null;
      return { start: 0, end: count, count };
    }
    if (state.count <= WINDOW_THRESHOLD) {
      return initialWindow(count, props.initialRow);
    }
    if (count < state.end) {
      return { start: Math.min(state.start, Math.max(0, count - 1)), end: count, count };
    }
    return state.count === count ? null : { start: state.start, end: state.end, count };
  }

  componentDidMount() {
    const content = this.container.current!.parentElement!;
    this.viewport = content.parentElement!;
    this.viewport.addEventListener("scroll", this.updateWindow);
    if (typeof ResizeObserver !== "undefined") {
      this.observer = new ResizeObserver(this.updateWindow);
      this.observer.observe(this.viewport);
      this.observer.observe(content);
    }
  }

  componentWillUnmount() {
    this.observer?.disconnect();
    this.viewport?.removeEventListener("scroll", this.updateWindow);
  }

  // Do not wait for a subsequent scroll event to mount the destination.
  // A jump may land at exactly the current scroll offset.
  reveal = (target: HTMLElement) => {
    const rows = this.container.current?.children;
    if (!rows || rows.length <= WINDOW_THRESHOLD || this.props.full) return;
    const index = Array.prototype.indexOf.call(rows, target);
    if (index >= 0) this.moveWindow(index, index + 6);
  };

  private updateWindow = () => {
    const el = this.viewport;
    const rows = this.container.current?.children;
    if (!el || !rows || rows.length <= WINDOW_THRESHOLD || !el.clientHeight || this.props.full) return;
    const box = el.getBoundingClientRect();
    const first = rowAt(rows, box.top);
    const last = rowAt(rows, box.bottom);
    const { start, end } = this.state;
    if ((start === 0 || first >= start + 4) && (end === rows.length || last < end - 4)) return;
    this.moveWindow(first, last);
  };

  private moveWindow(first: number, last: number) {
    const rows = this.container.current!.children;
    const { start, end } = this.state;
    const next = messageWindow(rows.length, first, last);
    if (start === next.start && end === next.end) return;
    for (let i = start; i < Math.min(rows.length, end); i++) {
      this.heights.set(entryId(this.props.entries[i]), rows[i].getBoundingClientRect().height);
    }
    this.setState({ ...next, count: this.props.entries.length });
  }

  getSnapshotBeforeUpdate(prev: Props, state: WindowState): Anchor {
    const el = this.viewport;
    const rows = this.container.current?.children;
    if (!el || !el.clientHeight || !rows?.length ||
        (prev.full === this.props.full && prev.target === this.props.target &&
         state.start === this.state.start && state.end === this.state.end &&
         (prev.entries.length <= WINDOW_THRESHOLD) === (this.props.entries.length <= WINDOW_THRESHOLD))) return null;
    if (el.scrollHeight - el.clientHeight - el.scrollTop <= 1) return "bottom";
    const index = rowAt(rows, el.getBoundingClientRect().top + 8);
    return { index, top: rows[index].getBoundingClientRect().top };
  }

  componentDidUpdate(_prev: Props, _state: WindowRange, anchor: Anchor) {
    const el = this.viewport;
    if (!el || !anchor) return;
    if (anchor === "bottom") el.scrollTop = el.scrollHeight;
    else {
      const row = this.container.current?.children[anchor.index];
      if (row) el.scrollTop += row.getBoundingClientRect().top - anchor.top;
    }
    this.updateWindow();
  }

  render() {
    const { entries, full, target, renderEntry } = this.props;
    const { start, end } = this.state;
    let turn = -1;
    return (
      <div ref={this.container} className="contents" data-message-rows="">
        {entries.map((entry, index) => {
          const question = entry.kind === "user" && !entry.item.inlineReply;
          if (question) turn++;
          if (entries.length <= WINDOW_THRESHOLD || full || index === target ||
              (index >= start && index < end) || index >= entries.length - 2) {
            return renderEntry(index);
          }
          const id = entryId(entry);
          return (
            <div
              key={id}
              aria-hidden="true"
              data-chat-item-id={id}
              data-chat-turn-index={question ? turn : undefined}
              className={question ? "chat-question" : undefined}
              style={{ height: this.heights.get(id) ?? (entry.kind === "assistant_turn" ? 200 : 64) }}
            />
          );
        })}
      </div>
    );
  }
}
