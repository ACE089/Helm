import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type { RepoSummary } from "../bridge/types";
import { moveRepoCard, orderRepoCards } from "../review/repo-order";
import { useReviewStore } from "../review/store";
import { applyPreviewOrder } from "../sidebar-order";
import { startListReorderDrag } from "./list-drag";

interface RepoDrag {
  from: number;
  to: number;
  left: number;
  top: number;
  width: number;
}

const NON_DRAG_INTERACTIVE_SELECTOR =
  "button:not([data-repo-title]), a, input, select, textarea";

export function shouldIgnoreRepoHeaderMouseDown(target: EventTarget | null): boolean {
  const raw = target as { closest?: Element["closest"]; parentElement?: Element | null } | null;
  const element = typeof raw?.closest === "function" ? raw : raw?.parentElement ?? null;
  return Boolean(element?.closest?.(NON_DRAG_INTERACTIVE_SELECTOR));
}

export function useRepoReorder<T extends { repo: RepoSummary }>(
  cwd: string,
  repos: RepoSummary[] | undefined,
  cards: T[],
  scrollRef: RefObject<HTMLDivElement | null>,
) {
  const saved = useReviewStore((s) => s.repoOrderByCwd[cwd]);
  const entries = useMemo(() => orderRepoCards(cards, saved), [cards, saved]);
  const [drag, setDrag] = useState<RepoDrag | null>(null);
  const cancel = useRef<(() => void) | null>(null);
  const dragged = useRef(false);
  const preview = useRef<HTMLDivElement>(null);

  // A refresh can change which cards the indices refer to.
  useLayoutEffect(() => () => cancel.current?.(), [entries, cwd]);

  function move(from: number, to: number, anchor: HTMLElement) {
    if (from === to || !entries[to]) return;
    const workspace = orderRepoCards((repos ?? []).map((repo) => ({ repo })), saved);
    const paths = moveRepoCard(
      workspace.map(({ repo }) => repo.relPath),
      entries.map(({ repo }) => repo.relPath),
      from,
      to,
    );
    useReviewStore.getState().setRepoOrder(cwd, paths);
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => anchor.scrollIntoView?.({ block: "nearest" }));
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>, from: number) {
    if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    event.preventDefault();
    const anchor = event.currentTarget.closest?.<HTMLElement>("[data-repo-header]") ?? event.currentTarget;
    move(from, from + (event.key === "ArrowUp" ? -1 : 1), anchor);
  }

  function onMouseDown(event: MouseEvent<HTMLElement>, from: number) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || entries.length < 2) return;
    if (shouldIgnoreRepoHeaderMouseDown(event.target)) return;
    dragged.current = false;
    const header = event.currentTarget.querySelector?.<HTMLElement>("[data-repo-header]") ?? event.currentTarget;
    const scrollContainer = scrollRef.current;
    if (!header || !scrollContainer || !entries[from]) return;
    cancel.current?.();
    let offset = 0;
    cancel.current = startListReorderDrag(event, {
      sourceId: entries[from].repo.relPath,
      sourceIndex: from,
      sourceElement: header,
      scrollContainer,
      // Cross each repo's header bar, regardless of how many files are expanded below it.
      getItems: () => Array.from(
        scrollContainer.querySelectorAll<HTMLElement>("[data-repo-header]"),
        (element) => ({ id: element.dataset.repoHeader!, element }),
      ),
      onDragStart: ({ rect, pointerY, grabOffsetY }) => {
        dragged.current = true;
        offset = grabOffsetY;
        setDrag({ from, to: from, left: rect.left, top: pointerY - offset, width: rect.width });
      },
      onPointerMove: (y) => {
        if (preview.current) preview.current.style.top = `${y - offset}px`;
      },
      onTargetIndexChange: (to) => setDrag((prev) => prev && { ...prev, to }),
      onCommit: (to) => move(from, to, header),
      onEnd: () => {
        cancel.current = null;
        setDrag(null);
      },
    });
  }

  const source = drag && entries[drag.from]?.repo;
  return {
    entries,
    displayEntries: drag ? applyPreviewOrder(entries, drag.from, drag.to) : entries,
    draggingPath: source?.relPath,
    // Escape ends the gesture before mouseup, which can still click the original title.
    suppressClick: (event: MouseEvent) => event.detail > 0 && dragged.current,
    onMouseDown,
    onKeyDown,
    overlay: drag && source && createPortal(
      <div
        ref={preview}
        aria-hidden="true"
        style={{ left: drag.left, top: drag.top, width: drag.width }}
        className="pointer-events-none fixed z-[100] rounded-[10px] border border-blue/50 bg-surface px-3 py-2 shadow-lg"
      >
        <div className="truncate text-ui font-semibold text-ink-strong">{source.name}</div>
        <div className="mt-0.5 truncate font-mono text-ui-xs text-muted">{source.branch}</div>
      </div>,
      document.body,
    ),
  };
}
