export function startColumnDrag(
  event: { clientX: number; preventDefault(): void },
  opts: {
    startWidth: number;
    direction: 1 | -1;
    min: number;
    max: number;
    onChange: (width: number, overshoot: number, rawWidth: number) => boolean | void;
    onEnd: (width: number, overshoot: number, moved: boolean, rawWidth: number) => void;
    onCleanup?: () => void;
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
    window.removeEventListener("blur", onBlur);
    document.body.style.cursor = previousCursor;
    document.body.style.userSelect = previousUserSelect;
    opts.onCleanup?.();
  };

  const measure = (clientX: number) => {
    const delta = (clientX - startX) * opts.direction;
    if (delta !== 0) moved = true;
    rawWidth = opts.startWidth + delta;
    width = Math.round(Math.max(opts.min, Math.min(opts.max, rawWidth)));
    overshoot = Math.max(0, rawWidth - opts.max);
  };
  const onMove = (moveEvent: MouseEvent) => {
    if (!active) return;
    measure(moveEvent.clientX);
    if (opts.onChange(width, overshoot, rawWidth) === false) {
      cleanup();
    }
  };
  const onUp = (upEvent: MouseEvent) => {
    if (!active) return;
    measure(upEvent.clientX);
    cleanup();
    opts.onEnd(width, overshoot, moved, rawWidth);
  };
  const onBlur = () => {
    cleanup();
    opts.onEnd(opts.startWidth, 0, false, opts.startWidth);
  };
  window.addEventListener("mousemove", onMove);
  window.addEventListener("mouseup", onUp);
  window.addEventListener("blur", onBlur);
  return cleanup;
}
