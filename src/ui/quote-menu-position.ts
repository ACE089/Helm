export interface SelectionMenuAnchor {
  centerX: number;
  minTop: number;
  maxBottom: number;
  rootTop: number;
  rootBottom: number;
  pointerY?: number;
}

export function clampPopoverPosition(params: {
  x: number;
  y: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  margin?: number;
}): { left: number; top: number } {
  const margin = params.margin ?? 8;
  const maxLeft = Math.max(margin, params.viewportWidth - params.width - margin);
  const maxTop = Math.max(margin, params.viewportHeight - params.height - margin);
  return {
    left: Math.max(margin, Math.min(params.x, maxLeft)),
    top: Math.max(margin, Math.min(params.y, maxTop)),
  };
}

export function computeSelectionToolbarPosition(params: {
  anchor: SelectionMenuAnchor;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  gap?: number;
  margin?: number;
}): { left: number; top: number } {
  const { anchor, width, height, viewportWidth, viewportHeight } = params;
  const gap = params.gap ?? 8;
  const margin = params.margin ?? 8;
  const maxLeft = Math.max(margin, viewportWidth - width - margin);
  const left = Math.max(margin, Math.min(anchor.centerX - width / 2, maxLeft));

  const aboveTop = anchor.minTop - height - gap;
  const belowTop = anchor.maxBottom + gap;
  let top: number;
  if (Number.isFinite(aboveTop) && aboveTop >= Math.max(margin, anchor.rootTop + 4)) {
    top = aboveTop;
  } else if (
    Number.isFinite(belowTop) &&
    belowTop + height <= Math.min(viewportHeight - margin, anchor.rootBottom)
  ) {
    top = belowTop;
  } else if (anchor.pointerY !== undefined && Number.isFinite(anchor.pointerY)) {
    top = Math.max(
      margin,
      Math.min(anchor.pointerY - height - 10, viewportHeight - height - margin),
    );
  } else {
    top = Math.max(margin, Math.min(anchor.rootTop + margin, viewportHeight - height - margin));
  }

  return { left, top };
}
