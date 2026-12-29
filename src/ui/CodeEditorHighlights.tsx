import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BracketMatch, DocumentSymbolAnalysis } from "./code-editor-decorations";
import {
  CodeHighlightLayer,
  highlightRectsEqual,
  measureHighlightRects,
  type LineRangeHighlightSpec,
  type OverlayHighlightRect,
} from "./CodeHighlightLayer";
import type { CodeEditorSurfaceProps } from "./CodeEditorSurface";

function lowerBound(count: number, target: number, at: (index: number) => number) {
  let lo = 0;
  let hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (at(mid) < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// Unwrapped rows are direct children. Wrapped rows are grouped in fixed-size chunks.
export function editorLineElement(root: HTMLElement, index: number, chunkSize: number, wrapped: boolean) {
  const el = wrapped
    ? root.children[Math.floor(index / chunkSize)]?.children[index % chunkSize]
    : root.children[index];
  return el instanceof HTMLElement ? el : null;
}

interface Props extends Pick<CodeEditorSurfaceProps,
  "codeSelectionRef" | "codeLines" | "rowHeight" | "wrapLines" | "findHighlights"
  | "fullHighlightedLines" | "viewportHighlightSlice"
> {
  startIndex: number;
  endIndex: number;
  chunkSize: number;
  offsets: readonly number[] | null;
  analysis: DocumentSymbolAnalysis | null;
  bracket: BracketMatch | null;
  hasSelection: boolean;
}

/** Keep layout reads and scroll updates local to the decoration layer without tearing down observers on virtual scroll. */
export const CodeEditorHighlights = memo(function CodeEditorHighlights(props: Props) {
  const [rects, setRects] = useState<OverlayHighlightRect[]>([]);
  const propsRef = useRef(props);
  propsRef.current = props;
  const windowRef = useRef({ first: -1, last: -1 });

  const measure = useCallback((force: boolean) => {
    const {
      codeSelectionRef, startIndex, endIndex, wrapLines, offsets, chunkSize, rowHeight,
      findHighlights: find, analysis, bracket, hasSelection,
    } = propsRef.current;
    const root = codeSelectionRef.current;
    const stage = root?.parentElement;
    const container = stage?.closest<HTMLElement>(".code-viewer");
    if (!root || !stage || !container) return;

    const occurrences = analysis?.occurrences;
    const lineAt = (y: number) => offsets
      ? Math.max(0, lowerBound(offsets.length, y + 1, (i) => offsets[i]) - 1)
      : Math.max(0, Math.floor(y / rowHeight));
    const y = container.scrollTop - 8;
    const top = lineAt(y);
    const bottom = lineAt(y + container.clientHeight);
    const { first: prevFirst, last: prevLast } = windowRef.current;
    if (
      !force &&
      prevFirst >= startIndex &&
      prevLast <= endIndex &&
      (prevFirst === startIndex || top >= prevFirst + 4) &&
      (prevLast === endIndex || bottom < prevLast - 4)
    ) {
      return;
    }
    const first = Math.max(startIndex, top - 16);
    const last = Math.min(endIndex, bottom + 17);
    windowRef.current = { first, last };

    const lineElement = (index: number) => index >= first && index < last
      ? editorLineElement(root, index - startIndex, chunkSize, wrapLines)
      : null;
    const specs: LineRangeHighlightSpec[] = [];
    if (find && find.length > 0) {
      const add = (i: number) => {
        const el = lineElement(find.lines[i]);
        if (!el) return;
        const start = find.columns[i];
        specs.push({ lineEl: el, start, end: start + find.length, kind: i === find.activeIndex ? "find-active" : "find" });
      };
      const start = lowerBound(find.lines.length, first, (i) => find.lines[i]);
      for (let i = start; i < find.lines.length && find.lines[i] < last && specs.length < 1500; i++) {
        if (i !== find.activeIndex) add(i);
      }
      if (find.activeIndex >= 0 && find.activeIndex < find.lines.length) add(find.activeIndex);
    }
    if (occurrences && occurrences.length > 1) {
      const start = lowerBound(occurrences.length, first + 1, (i) => occurrences[i].line);
      for (let i = start; i < occurrences.length && occurrences[i].line <= last; i++) {
        const occ = occurrences[i];
        // A native selection already paints the active range.
        if (occ.isActive ? hasSelection : specs.length >= 2500) continue;
        const lineEl = lineElement(occ.line - 1);
        if (!lineEl) continue;
        const kind = occ.isActive
          ? (occ.kind === "write" ? "word-active-write" : "word-active-read")
          : (occ.kind === "write" ? "word-write" : "word-read");
        specs.push({ lineEl, start: occ.start, end: occ.end, kind });
      }
    }
    if (bracket) {
      const positions = bracket.matched && bracket.close ? [bracket.open, bracket.close] : [bracket.cursorBracket];
      for (const { line, col } of positions) {
        const lineEl = lineElement(line - 1);
        if (lineEl) specs.push({
          lineEl, start: col, end: col + 1, kind: bracket.matched ? "bracket-match" : "bracket-mismatch",
        });
      }
    }
    const next = measureHighlightRects(stage, specs);
    setRects((prev) => highlightRectsEqual(prev, next) ? prev : next);
  }, []);

  // Re-measure synchronously when highlight inputs or visible virtual bounds change.
  useLayoutEffect(() => {
    measure(true);
  }, [
    measure,
    props.analysis,
    props.bracket,
    props.chunkSize,
    props.codeLines,
    props.endIndex,
    props.findHighlights,
    props.fullHighlightedLines,
    props.hasSelection,
    props.offsets,
    props.rowHeight,
    props.startIndex,
    props.viewportHighlightSlice,
    props.wrapLines,
  ]);

  // Keep passive scroll / ResizeObserver / font listeners stable across virtual scroll chunks.
  useEffect(() => {
    const root = propsRef.current.codeSelectionRef.current;
    const stage = root?.parentElement;
    const container = stage?.closest<HTMLElement>(".code-viewer");
    if (!root || !stage || !container) return;

    let frame = 0;
    const scroll = () => {
      if (!frame) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          measure(false);
        });
      }
    };
    const resize = () => measure(true);
    let initial = true;
    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            if (!initial) resize();
            initial = false;
          })
        : null;
    observer?.observe(container);
    observer?.observe(root);
    container.addEventListener("scroll", scroll, { passive: true });
    document.fonts?.addEventListener("loadingdone", resize);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      container.removeEventListener("scroll", scroll);
      document.fonts?.removeEventListener("loadingdone", resize);
    };
  }, [measure, props.codeSelectionRef]);

  return <CodeHighlightLayer rects={rects} zIndexClass="z-[1]" />;
});
