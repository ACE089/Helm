import { startColumnDrag } from "./column-drag";

export const DEFAULT_DIFF_SPLIT_RATIO = 0.5;
export const MIN_DIFF_SPLIT_RATIO = 0.12;
export const MAX_DIFF_SPLIT_RATIO = 0.88;
export const MIN_DIFF_SPLIT_PANE_PX = 96;

export function clampDiffSplitRatio(ratio: number, containerWidth?: number): number {
  if (!Number.isFinite(ratio)) return DEFAULT_DIFF_SPLIT_RATIO;
  let min = MIN_DIFF_SPLIT_RATIO;
  let max = MAX_DIFF_SPLIT_RATIO;
  if (containerWidth && Number.isFinite(containerWidth) && containerWidth > 0) {
    const pxMin = Math.min(0.45, MIN_DIFF_SPLIT_PANE_PX / containerWidth);
    min = Math.max(min, pxMin);
    max = Math.min(max, 1 - pxMin);
  }
  const clamped = Math.max(min, Math.min(max, ratio));
  return Math.round(clamped * 1000) / 1000;
}

export function formatDiffSplitLeftCss(ratio: number): string {
  const clamped = clampDiffSplitRatio(ratio);
  return `${(clamped * 100).toFixed(2)}%`;
}

/**
 * Start dragging the center divider between left and right panes of a Split Diff view.
 * Updates `--diff-split-left` directly on `scopeEl` via rAF so every hunk and expanded
 * context block resizes in lockstep at 60/120fps without React re-renders mid-drag.
 */
export function startDiffSplitResize(
  event: { clientX: number; preventDefault(): void; stopPropagation?: () => void },
  opts: {
    containerEl: HTMLElement;
    scopeEl: HTMLElement;
    currentRatio: number;
    onCommit: (ratio: number) => void;
    onVisualResize?: () => void;
  },
): (() => void) | null {
  const totalWidth = opts.containerEl.getBoundingClientRect().width;
  if (!Number.isFinite(totalWidth) || totalWidth < MIN_DIFF_SPLIT_PANE_PX * 2) return null;

  event.stopPropagation?.();
  const minPx = Math.max(
    Math.round(totalWidth * MIN_DIFF_SPLIT_RATIO),
    MIN_DIFF_SPLIT_PANE_PX,
  );
  const maxPx = Math.max(minPx, Math.round(totalWidth - minPx));
  const startWidth = Math.max(
    minPx,
    Math.min(maxPx, Math.round(clampDiffSplitRatio(opts.currentRatio, totalWidth) * totalWidth)),
  );

  let latestRatio = clampDiffSplitRatio(startWidth / totalWidth, totalWidth);
  let frame: number | null = null;
  let committed = false;

  const paint = () => {
    frame = null;
    opts.scopeEl.style.setProperty("--diff-split-left", formatDiffSplitLeftCss(latestRatio));
    opts.onVisualResize?.();
  };

  opts.scopeEl.dataset.splitResizing = "true";

  return startColumnDrag(event, {
    startWidth,
    direction: 1,
    min: minPx,
    max: maxPx,
    onChange: (width) => {
      const next = clampDiffSplitRatio(width / totalWidth, totalWidth);
      if (next === latestRatio) return;
      latestRatio = next;
      if (frame === null) frame = requestAnimationFrame(paint);
    },
    onEnd: (width, _overshoot, moved) => {
      if (!moved) return;
      committed = true;
      const finalRatio = clampDiffSplitRatio(width / totalWidth, totalWidth);
      opts.scopeEl.style.setProperty("--diff-split-left", formatDiffSplitLeftCss(finalRatio));
      opts.onCommit(finalRatio);
      opts.onVisualResize?.();
    },
    onCleanup: () => {
      if (frame !== null) cancelAnimationFrame(frame);
      delete opts.scopeEl.dataset.splitResizing;
      if (!committed) {
        opts.scopeEl.style.setProperty(
          "--diff-split-left",
          formatDiffSplitLeftCss(opts.currentRatio),
        );
      }
    },
  });
}
