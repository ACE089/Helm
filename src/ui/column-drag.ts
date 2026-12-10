export function startColumnDrag(
  event: { clientX: number; preventDefault(): void },
  opts: {
    startWidth: number;
    direction: 1 | -1;
    min: number;
    max: number;
    onChange: (width: number, overshoot: number, rawWidth: number) => boolean | void;
    onEnd: (width: number, overshoot: number, moved: boolean, rawWidth: number) => void;
  },
): () => void {
  event.preventDefault();
  const startX = event.clientX;
  const previousCursor = document.body.style.cursor;
  const previousUserSelect = document.body.style.userSelect;
  document.body.style.cursor = "col-resize";
  document.body.style.userSelect = "none";
  let width = opts.startWidth;
  let rawWidth = opts.startWidth;
  let overshoot = 0;
  let moved = false;
  let active = true;

  const cleanup = () => {
    if (!active) return;
    active = false;
    window.removeEventListener("mousemove", onMove);
    window.removeEventListener("mouseup", onUp);
    document.body.style.cursor = previousCursor;
    document.body.style.userSelect = previousUserSelect;
  };

  const onMove = (moveEvent: MouseEvent) => {
    if (!active) return;
    const delta = (moveEvent.clientX - startX) * opts.direction;
    if (delta !== 0) moved = true;
    rawWidth = opts.startWidth + delta;
    width = Math.round(Math.max(opts.min, Math.min(opts.max, rawWidth)));
    overshoot = Math.max(0, rawWidth - opts.max);
    if (opts.onChange(width, overshoot, rawWidth) === false) {
      cleanup();
    }
  };
  const onUp = () => {
    if (!active) return;
    cleanup();
    opts.onEnd(width, overshoot, moved, rawWidth);
  };
  window.addEventListener("mousemove", onMove);
  window.addEventListener("mouseup", onUp);
  return cleanup;
}
