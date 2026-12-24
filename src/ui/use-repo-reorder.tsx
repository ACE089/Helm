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
import { useReorderMotion } from "./use-reorder-motion";

interface RepoDrag {
  from: number;
  to: number;
  left: number;
  height: number;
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
  const motion = useReorderMotion(drag?.to);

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
    const sourceId = entries[from].repo.relPath;
    // Cross each header independently of the files expanded below it.
    const getItems = () => Array.from(
      scrollContainer.querySelectorAll<HTMLElement>("[data-repo-header]"),
      (element) => ({ id: element.dataset.repoHeader!, element, row: element.parentElement ?? element }),
    );
    cancel.current = startListReorderDrag(event, {
      sourceId,
      sourceIndex: from,
      sourceElement: header,
      scrollContainer,
      getItems,
      onDragStart: (info) => {
        dragged.current = true;
        motion.start(info, sourceId, getItems);
        const { left, width, height } = info.rect;
        setDrag({ from, to: from, left, width, height });
      },
      onPointerMove: motion.move,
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
        ref={motion.preview}
        aria-hidden="true"
        style={{ left: drag.left, height: drag.height, width: drag.width }}
        className="reorder-preview fixed top-0 z-[100] flex flex-col justify-center rounded-[10px] px-3"
      >
        <div className="truncate text-ui font-semibold text-ink-strong">{source.name}</div>
        <div className="mt-0.5 truncate font-mono text-ui-xs text-muted">{source.branch}</div>
      </div>,
      document.body,
    ),
  };
}
