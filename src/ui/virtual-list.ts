export interface VirtualRangeParams {
  scrollTop: number;
  viewportHeight: number;
  totalCount: number;
  itemHeight: number;
  /** Minimum item count before virtualization activates (default 200). */
  threshold?: number;
  /** Extra rows rendered above and below viewport (default 40). */
  overscan?: number;
  /** Quantize startIndex/endIndex to multiples of `step` so small scrolls cause ZERO React renders (default 16). */
  step?: number;
  /** Fallback visible count when viewportHeight is 0 (e.g. SSR or pre-measure, default 120). */
  ssrCount?: number;
}

export interface VirtualRange {
  virtualized: boolean;
  startIndex: number; // inclusive, 0-based
  endIndex: number;   // exclusive, 0-based
  topSpacerPx: number;
  bottomSpacerPx: number;
  totalHeightPx: number;
}

const DEFAULT_THRESHOLD = 200;
const DEFAULT_OVERSCAN = 40;
const DEFAULT_STEP = 16;
const DEFAULT_SSR_COUNT = 120;

export function computeVirtualRange(params: VirtualRangeParams): VirtualRange {
  const totalCount = Number.isFinite(params.totalCount)
    ? Math.max(0, Math.floor(params.totalCount))
    : 0;
  const itemHeight =
    Number.isFinite(params.itemHeight) && params.itemHeight > 0 ? params.itemHeight : 1;

  if (totalCount <= 0) {
    return {
      virtualized: false,
      startIndex: 0,
      endIndex: 0,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      totalHeightPx: 0,
    };
  }

  const totalHeightPx = totalCount * itemHeight;
  const threshold =
    params.threshold !== undefined && Number.isFinite(params.threshold)
      ? Math.max(0, Math.floor(params.threshold))
      : DEFAULT_THRESHOLD;

  if (totalCount <= threshold) {
    return {
      virtualized: false,
      startIndex: 0,
      endIndex: totalCount,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      totalHeightPx,
    };
  }

  const viewportHeight =
    Number.isFinite(params.viewportHeight) && params.viewportHeight > 0
      ? params.viewportHeight
      : 0;

  if (viewportHeight <= 0) {
    const ssrCount =
      params.ssrCount !== undefined && Number.isFinite(params.ssrCount)
        ? Math.max(1, Math.floor(params.ssrCount))
        : DEFAULT_SSR_COUNT;
    const endIndex = Math.min(totalCount, ssrCount);
    return {
      virtualized: true,
      startIndex: 0,
      endIndex,
      topSpacerPx: 0,
      bottomSpacerPx: Math.max(0, totalCount - endIndex) * itemHeight,
      totalHeightPx,
    };
  }

  const overscan =
    params.overscan !== undefined && Number.isFinite(params.overscan)
      ? Math.max(0, Math.floor(params.overscan))
      : DEFAULT_OVERSCAN;
  const step =
    params.step !== undefined && Number.isFinite(params.step)
      ? Math.max(1, Math.floor(params.step))
      : DEFAULT_STEP;

  const rawScrollTop = Number.isFinite(params.scrollTop) ? Math.max(0, params.scrollTop) : 0;
  const maxScrollTop = Math.max(0, totalHeightPx - viewportHeight);
  const effectiveScrollTop = Math.min(rawScrollTop, maxScrollTop);

  const rawStart = Math.max(0, Math.floor(effectiveScrollTop / itemHeight) - overscan);
  const rawEnd = Math.min(
    totalCount,
    Math.ceil((effectiveScrollTop + viewportHeight) / itemHeight) + overscan,
  );

  const startIndex = step > 1 ? Math.floor(rawStart / step) * step : rawStart;
  const endIndex = step > 1 ? Math.min(totalCount, Math.ceil(rawEnd / step) * step) : rawEnd;

  return {
    virtualized: true,
    startIndex,
    endIndex,
    topSpacerPx: startIndex * itemHeight,
    bottomSpacerPx: (totalCount - endIndex) * itemHeight,
    totalHeightPx,
  };
}

export function computeScrollTopForIndex(params: {
  index: number;
  itemHeight: number;
  viewportHeight: number;
  totalCount: number;
  align?: "center" | "nearest" | "start";
  currentScrollTop?: number;
  paddingTop?: number;
}): number {
  const totalCount = Number.isFinite(params.totalCount)
    ? Math.max(0, Math.floor(params.totalCount))
    : 0;
  const itemHeight =
    Number.isFinite(params.itemHeight) && params.itemHeight > 0 ? params.itemHeight : 0;

  if (totalCount <= 0 || itemHeight <= 0) return 0;

  const viewportHeight =
    Number.isFinite(params.viewportHeight) && params.viewportHeight > 0
      ? params.viewportHeight
      : 0;
  const paddingTop =
    params.paddingTop !== undefined && Number.isFinite(params.paddingTop)
      ? Math.max(0, params.paddingTop)
      : 0;
  const index = Number.isFinite(params.index)
    ? Math.max(0, Math.min(totalCount - 1, Math.floor(params.index)))
    : 0;

  const totalHeight = paddingTop + totalCount * itemHeight;
  const maxScrollTop = Math.max(0, totalHeight - viewportHeight);
  const clamp = (value: number): number => Math.max(0, Math.min(maxScrollTop, value));

  const itemTop = paddingTop + index * itemHeight;
  const itemBottom = itemTop + itemHeight;
  const align = params.align ?? "center";

  if (align === "start") {
    return clamp(itemTop);
  }

  if (align === "nearest") {
    const current =
      params.currentScrollTop !== undefined && Number.isFinite(params.currentScrollTop)
        ? Math.max(0, params.currentScrollTop)
        : 0;
    if (viewportHeight <= 0) {
      return clamp(itemTop);
    }
    if (itemTop >= current && itemBottom <= current + viewportHeight) {
      return clamp(current);
    }
    if (itemTop < current || itemHeight >= viewportHeight) {
      return clamp(itemTop);
    }
    return clamp(itemBottom - viewportHeight);
  }

  // "center"
  return clamp(itemTop - (viewportHeight - itemHeight) / 2);
}
