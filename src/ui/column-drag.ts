export function startColumnDrag(
  event: { clientX: number; preventDefault(): void },
  opts: {
    startWidth: number;
    direction: 1 | -1;
    min: number;
    max: number;
    onChange: (width: number, overshoot: number) => void;
    onEnd: (width: number, overshoot: number, moved: boolean) => void;
  },
): void {
  event.preventDefault();
  const startX = event.clientX;
  const previousCursor = document.body.style.cursor;
  const previousUserSelect = document.body.style.userSelect;
  document.body.style.cursor = "col-resize";
  document.body.style.userSelect = "none";
  let width = opts.startWidth;
  let overshoot = 0;
  let moved = false;

  const onMove = (moveEvent: MouseEvent) => {
    const delta = (moveEvent.clientX - startX) * opts.direction;
    if (delta !== 0) moved = true;
    const rawWidth = opts.startWidth + delta;
    width = Math.round(Math.max(opts.min, Math.min(opts.max, rawWidth)));
    overshoot = Math.max(0, rawWidth - opts.max);
    opts.onChange(width, overshoot);
  };
  const onUp = () => {
    window.removeEventListener("mousemove", onMove);
    window.removeEventListener("mouseup", onUp);
    document.body.style.cursor = previousCursor;
    document.body.style.userSelect = previousUserSelect;
    opts.onEnd(width, overshoot, moved);
  };
  window.addEventListener("mousemove", onMove);
  window.addEventListener("mouseup", onUp);
}
