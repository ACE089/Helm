import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";
import {
  findDocumentSymbolOccurrences,
  findMatchingBracket,
  lineColToOffset,
  buildLineStarts,
  type DocumentSymbolAnalysis,
  type SelectionRange,
} from "./code-editor-decorations";
import {
  highlightRectsEqual,
  measureHighlightRects,
  type LineRangeHighlightSpec,
  type OverlayHighlightRect,
} from "./CodeHighlightLayer";
import { caretOffsetAt, plainOffsetInElement } from "./file-navigation";

export interface DiffActiveEditCaret {
  /** 1-based new-file line number */
  line: number;
  /** 0-based start column */
  col: number;
  /** 1-based end line number */
  endLine: number;
  /** 0-based end column */
  endCol: number;
}

export interface DiffLineMeta {
  el: HTMLElement;
  text: string;
  lineNumber: number | null;
  side: "left" | "right" | "unified";
  isDel: boolean;
}

export interface DiffFindMatch {
  el: HTMLElement;
  lineIndex: number;
  start: number;
  end: number;
}

export interface UseDiffSymbolHighlightsOptions {
  stageRef: RefObject<HTMLElement | null>;
  active?: boolean;
  language: string | null;
  fullFileLines?: readonly string[] | null;
  /** Changes whenever diff hunks, wrap, mode, or expanded context updates */
  contentKey: string;
  /** Live caret/selection from an active in-place Diff editor run */
  activeEditCaret?: DiffActiveEditCaret | null;
  /** Optional Diff Cmd+F query */
  findQuery?: string;
  /** Active index into Diff Cmd+F matches */
  findActiveIndex?: number;
  /** Resolve the plain text + 1-based line number of a `[data-diff-code-line]` element */
  resolveLineMeta: (el: HTMLElement) => {
    text: string;
    lineNumber: number | null;
    side: "left" | "right" | "unified";
    isDel: boolean;
  } | null;
}

interface DomPointerSelection {
  el: HTMLElement;
  startCol: number;
  endCol: number;
}

function isIdentCharCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 36
  );
}

/**
 * Ghost-free, ultra-smooth symbol occurrence highlighting (read/write translucent blue),
 * bracket matching, and optional Cmd+F search highlighting across all Diff views.
 */
export function useDiffSymbolHighlights({
  stageRef,
  active = true,
  language,
  fullFileLines = null,
  contentKey,
  activeEditCaret = null,
  findQuery = "",
  findActiveIndex = 0,
  resolveLineMeta,
}: UseDiffSymbolHighlightsOptions) {
  const [domSelection, setDomSelection] = useState<DomPointerSelection | null>(null);
  const [overlayRects, setOverlayRects] = useState<OverlayHighlightRect[]>([]);
  const [measureSeq, setMeasureSeq] = useState(0);
  const [symbolReadRows, setSymbolReadRows] = useState<number[]>([]);
  const [symbolWriteRows, setSymbolWriteRows] = useState<number[]>([]);
  const [findMatches, setFindMatches] = useState<DiffFindMatch[]>([]);
  const [totalRenderedLines, setTotalRenderedLines] = useState(0);

  const scrollRafRef = useRef<number | null>(null);
  const hasVisualOverlayRef = useRef(false);
  hasVisualOverlayRef.current = overlayRects.length > 0 || findQuery.trim().length > 0;
  const bumpMeasure = useCallback(() => {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      setMeasureSeq((s) => s + 1);
    });
  }, []);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, []);

  // Reset DOM click selection when switching diff files/modes.
  useEffect(() => {
    setDomSelection(null);
  }, [contentKey]);

  const clearSelection = useCallback(() => {
    setDomSelection(null);
  }, []);

  const fullFileText = useMemo(
    () => (fullFileLines ? fullFileLines.join("\n") : null),
    [fullFileLines],
  );

  // Sync live DOM selection during left-mouse drag or double-click inside diff code lines.
  const syncDomSelection = useCallback((): boolean => {
    const stage = stageRef.current;
    if (!stage || typeof window === "undefined") return false;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return false;
    const range = sel.getRangeAt(0);
    const startEl = (
      range.startContainer instanceof Element
        ? range.startContainer
        : range.startContainer.parentElement
    )?.closest<HTMLElement>("[data-diff-code-line]");
    const endEl = (
      range.endContainer instanceof Element
        ? range.endContainer
        : range.endContainer.parentElement
    )?.closest<HTMLElement>("[data-diff-code-line]");
    if (!startEl || !endEl || startEl !== endEl || !stage.contains(startEl)) {
      return false;
    }
    const sCol = plainOffsetInElement(startEl, range.startContainer, range.startOffset);
    const eCol = plainOffsetInElement(endEl, range.endContainer, range.endOffset);
    if (sCol === null || eCol === null) return false;
    const lo = Math.min(sCol, eCol);
    const hi = Math.max(sCol, eCol);
    setDomSelection((prev) =>
      prev && prev.el === startEl && prev.startCol === lo && prev.endCol === hi
        ? prev
        : { el: startEl, startCol: lo, endCol: hi },
    );
    return true;
  }, [stageRef]);

  const syncFromPoint = useCallback(
    (clientX: number, clientY: number) => {
      const stage = stageRef.current;
      if (!stage) return;
      const sel = typeof window !== "undefined" ? window.getSelection() : null;
      if (sel && !sel.isCollapsed && syncDomSelection()) return;
      const caret = caretOffsetAt(clientX, clientY);
      if (!caret) {
        setDomSelection(null);
        return;
      }
      const lineEl = (
        caret.node instanceof Element ? caret.node : caret.node.parentElement
      )?.closest<HTMLElement>("[data-diff-code-line]");
      if (!lineEl || !stage.contains(lineEl)) {
        setDomSelection(null);
        return;
      }
      const col = plainOffsetInElement(lineEl, caret.node, caret.offset);
      if (col === null) {
        setDomSelection(null);
        return;
      }
      setDomSelection((prev) =>
        prev && prev.el === lineEl && prev.startCol === col && prev.endCol === col
          ? prev
          : { el: lineEl, startCol: col, endCol: col },
      );
    },
    [stageRef, syncDomSelection],
  );

  const handleMouseDown = useCallback(
    (event: ReactMouseEvent) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target && (target.tagName === "TEXTAREA" || target.tagName === "INPUT" || target.closest("button"))) {
        return;
      }
      // Immediately switch or clear on mousedown so previous blue highlights never linger!
      const caret = caretOffsetAt(event.clientX, event.clientY);
      const stage = stageRef.current;
      const lineEl = caret
        ? (caret.node instanceof Element ? caret.node : caret.node.parentElement)?.closest<HTMLElement>(
            "[data-diff-code-line]",
          )
        : null;
      if (caret && lineEl && stage?.contains(lineEl)) {
        const col = plainOffsetInElement(lineEl, caret.node, caret.offset);
        if (col !== null) {
          setDomSelection({ el: lineEl, startCol: col, endCol: col });
          return;
        }
      }
      setDomSelection(null);
    },
    [stageRef],
  );

  const handleMouseUp = useCallback(
    (event: ReactMouseEvent) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target && (target.tagName === "TEXTAREA" || target.tagName === "INPUT" || target.closest("button"))) {
        return;
      }
      syncFromPoint(event.clientX, event.clientY);
    },
    [syncFromPoint],
  );

  const handleDoubleClick = useCallback(() => {
    requestAnimationFrame(() => syncDomSelection());
  }, [syncDomSelection]);

  // Live drag selection updates via document `selectionchange`
  useEffect(() => {
    if (!active || typeof document === "undefined") return;
    const onSelectionChange = () => {
      const stage = stageRef.current;
      if (!stage) return;
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return;
      if (!stage.contains(sel.anchorNode)) return;
      if (!syncDomSelection() && sel.isCollapsed) {
        setDomSelection(null);
      }
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, [active, stageRef, syncDomSelection]);

  // Keep highlights locked during resize or nested horizontal pane scroll (split diff left/right scrollers).
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || !active) return;
    const onScroll = () => {
      if (hasVisualOverlayRef.current) bumpMeasure();
    };
    stage.addEventListener("scroll", onScroll, { passive: true, capture: true });
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        if (hasVisualOverlayRef.current) bumpMeasure();
      });
      ro.observe(stage);
    }
    return () => {
      stage.removeEventListener("scroll", onScroll, true);
      ro?.disconnect();
    };
  }, [active, bumpMeasure, stageRef]);

  // Synchronously compute logical symbol highlights, bracket matches, and Cmd+F matches before paint!
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!active || !stage) {
      setOverlayRects((prev) => (prev.length === 0 ? prev : []));
      setSymbolReadRows((prev) => (prev.length === 0 ? prev : []));
      setSymbolWriteRows((prev) => (prev.length === 0 ? prev : []));
      setFindMatches((prev) => (prev.length === 0 ? prev : []));
      return;
    }

    const lineEls = Array.from(stage.querySelectorAll<HTMLElement>("[data-diff-code-line]"));
    setTotalRenderedLines((prev) => (prev === lineEls.length ? prev : lineEls.length));

    const metas: DiffLineMeta[] = [];
    for (let i = 0; i < lineEls.length; i += 1) {
      const el = lineEls[i];
      const m = resolveLineMeta(el);
      if (m) metas.push({ el, ...m });
    }

    const specs: LineRangeHighlightSpec[] = [];

    // 1. Diff Cmd+F search matches
    const trimmedQuery = findQuery.trim().length > 0 ? findQuery : "";
    const nextFindMatches: DiffFindMatch[] = [];
    if (trimmedQuery) {
      const lowerNeedle = trimmedQuery.toLowerCase();
      for (let i = 0; i < metas.length; i += 1) {
        const { el, text } = metas[i];
        const lowerLine = text.toLowerCase();
        let pos = lowerLine.indexOf(lowerNeedle, 0);
        while (pos !== -1 && nextFindMatches.length < 500) {
          nextFindMatches.push({
            el,
            lineIndex: i + 1,
            start: pos,
            end: pos + trimmedQuery.length,
          });
          pos = lowerLine.indexOf(lowerNeedle, pos + trimmedQuery.length);
        }
      }
      const clampedActive =
        nextFindMatches.length > 0
          ? Math.max(0, Math.min(nextFindMatches.length - 1, findActiveIndex))
          : -1;
      for (let i = 0; i < nextFindMatches.length; i += 1) {
        const m = nextFindMatches[i];
        specs.push({
          lineEl: m.el,
          start: m.start,
          end: m.end,
          kind: i === clampedActive ? "find-active" : "find",
        });
      }
    }
    setFindMatches((prev) => {
      if (
        prev.length === nextFindMatches.length &&
        prev.every(
          (p, idx) =>
            p.el === nextFindMatches[idx].el &&
            p.start === nextFindMatches[idx].start &&
            p.end === nextFindMatches[idx].end,
        )
      ) {
        return prev;
      }
      return nextFindMatches;
    });

    // 2. Symbol occurrences & bracket match (active inline edit caret takes priority over passive DOM selection)
    const nextReadRows: number[] = [];
    const nextWriteRows: number[] = [];

    const hasEditCaret = Boolean(activeEditCaret);
    const hasDomSel = Boolean(!hasEditCaret && domSelection && domSelection.el.isConnected && stage.contains(domSelection.el));

    if (hasEditCaret && activeEditCaret && fullFileLines && fullFileText) {
      const sel: SelectionRange | null =
        activeEditCaret.line !== activeEditCaret.endLine || activeEditCaret.col !== activeEditCaret.endCol
          ? {
              startLine: activeEditCaret.line,
              startCol: activeEditCaret.col,
              endLine: activeEditCaret.endLine,
              endCol: activeEditCaret.endCol,
            }
          : null;
      const analysis = findDocumentSymbolOccurrences(
        fullFileText,
        fullFileLines,
        activeEditCaret.endLine,
        activeEditCaret.endCol,
        sel,
        language,
      );
      if (analysis && analysis.occurrences.length >= 2) {
        const byNewLine = new Map<number, typeof analysis.occurrences>();
        for (const occ of analysis.occurrences) {
          let list = byNewLine.get(occ.line);
          if (!list) {
            list = [];
            byNewLine.set(occ.line, list);
          }
          list.push(occ);
        }
        for (let i = 0; i < metas.length; i += 1) {
          const meta = metas[i];
          if (meta.side !== "left" && !meta.isDel && meta.lineNumber !== null) {
            const list = byNewLine.get(meta.lineNumber);
            if (!list) continue;
            for (const occ of list) {
              const kind = occ.isActive
                ? (occ.kind === "write" ? "word-active-write" : "word-active-read")
                : (occ.kind === "write" ? "word-write" : "word-read");
              specs.push({ lineEl: meta.el, start: occ.start, end: occ.end, kind });
              if (occ.kind === "write") nextWriteRows.push(i + 1);
              else nextReadRows.push(i + 1);
            }
          } else if (analysis.isIdentifier) {
            // Also highlight matching symbol occurrences on old/deleted side for visual continuity
            let from = meta.text.indexOf(analysis.symbol, 0);
            const nLen = analysis.symbol.length;
            while (from !== -1) {
              const end = from + nLen;
              const leftOk = from === 0 || !isIdentCharCode(meta.text.charCodeAt(from - 1));
              const rightOk = end >= meta.text.length || !isIdentCharCode(meta.text.charCodeAt(end));
              if (leftOk && rightOk) {
                specs.push({ lineEl: meta.el, start: from, end, kind: "word-read" });
                nextReadRows.push(i + 1);
              }
              from = meta.text.indexOf(analysis.symbol, end);
            }
          }
        }
      }
      // Bracket match for active caret in full file
      if (!sel) {
        const starts = buildLineStarts(fullFileText);
        const off = lineColToOffset(starts, fullFileText.length, activeEditCaret.endLine, activeEditCaret.endCol);
        const bm = findMatchingBracket(fullFileText, off, language);
        if (bm) {
          const pushBracket = (lineNo: number, col: number, kind: "bracket-match" | "bracket-mismatch") => {
            const hit = metas.find((m) => m.side !== "left" && !m.isDel && m.lineNumber === lineNo);
            if (hit) specs.push({ lineEl: hit.el, start: col, end: col + 1, kind });
          };
          if (bm.matched && bm.close) {
            pushBracket(bm.open.line, bm.open.col, "bracket-match");
            pushBracket(bm.close.line, bm.close.col, "bracket-match");
          } else {
            pushBracket(bm.cursorBracket.line, bm.cursorBracket.col, "bracket-mismatch");
          }
        }
      }
    } else if (hasDomSel && domSelection) {
      const targetIdx = metas.findIndex((m) => m.el === domSelection.el);
      const targetMeta = targetIdx >= 0 ? metas[targetIdx] : null;
      if (targetMeta) {
        const isCollapsed = domSelection.startCol === domSelection.endCol;
        const canUseFullFile =
          Boolean(fullFileLines && fullFileText) &&
          targetMeta.side !== "left" &&
          !targetMeta.isDel &&
          targetMeta.lineNumber !== null &&
          targetMeta.lineNumber >= 1 &&
          targetMeta.lineNumber <= fullFileLines!.length &&
          fullFileLines![targetMeta.lineNumber - 1] === targetMeta.text;

        let analysis: DocumentSymbolAnalysis | null = null;
        if (canUseFullFile && fullFileLines && fullFileText && targetMeta.lineNumber !== null) {
          const sel: SelectionRange | null = !isCollapsed
            ? {
                startLine: targetMeta.lineNumber,
                startCol: domSelection.startCol,
                endLine: targetMeta.lineNumber,
                endCol: domSelection.endCol,
              }
            : null;
          analysis = findDocumentSymbolOccurrences(
            fullFileText,
            fullFileLines,
            targetMeta.lineNumber,
            domSelection.endCol,
            sel,
            language,
          );
          if (analysis && analysis.occurrences.length >= 1) {
            const byNewLine = new Map<number, typeof analysis.occurrences>();
            for (const occ of analysis.occurrences) {
              let list = byNewLine.get(occ.line);
              if (!list) {
                list = [];
                byNewLine.set(occ.line, list);
              }
              list.push(occ);
            }
            const matchedSpecs: LineRangeHighlightSpec[] = [];
            for (let i = 0; i < metas.length; i += 1) {
              const meta = metas[i];
              if (meta.side !== "left" && !meta.isDel && meta.lineNumber !== null) {
                const list = byNewLine.get(meta.lineNumber);
                if (!list) continue;
                for (const occ of list) {
                  const isAct = meta.el === domSelection.el && occ.isActive;
                  const kind = isAct
                    ? (occ.kind === "write" ? "word-active-write" : "word-active-read")
                    : (occ.kind === "write" ? "word-write" : "word-read");
                  matchedSpecs.push({ lineEl: meta.el, start: occ.start, end: occ.end, kind });
                  if (occ.kind === "write") nextWriteRows.push(i + 1);
                  else nextReadRows.push(i + 1);
                }
              } else if (analysis.isIdentifier) {
                let from = meta.text.indexOf(analysis.symbol, 0);
                const nLen = analysis.symbol.length;
                while (from !== -1) {
                  const end = from + nLen;
                  const leftOk = from === 0 || !isIdentCharCode(meta.text.charCodeAt(from - 1));
                  const rightOk = end >= meta.text.length || !isIdentCharCode(meta.text.charCodeAt(end));
                  if (leftOk && rightOk) {
                    matchedSpecs.push({ lineEl: meta.el, start: from, end, kind: "word-read" });
                    nextReadRows.push(i + 1);
                  }
                  from = meta.text.indexOf(analysis.symbol, end);
                }
              }
            }
            if (matchedSpecs.length >= 2) {
              specs.push(...matchedSpecs);
            } else {
              nextReadRows.length = 0;
              nextWriteRows.length = 0;
            }
          }
        } else {
          // Visible-diff fallback (deleted lines, historical snapshots, or before full file loads)
          const visibleLines = metas.map((m) => m.text);
          const visibleText = visibleLines.join("\n");
          const lineNo = targetIdx + 1;
          const sel: SelectionRange | null = !isCollapsed
            ? {
                startLine: lineNo,
                startCol: domSelection.startCol,
                endLine: lineNo,
                endCol: domSelection.endCol,
              }
            : null;
          analysis = findDocumentSymbolOccurrences(
            visibleText,
            visibleLines,
            lineNo,
            domSelection.endCol,
            sel,
            language,
          );
          if (analysis && analysis.occurrences.length >= 2) {
            for (const occ of analysis.occurrences) {
              const meta = metas[occ.line - 1];
              if (!meta) continue;
              const kind = occ.isActive
                ? (occ.kind === "write" ? "word-active-write" : "word-active-read")
                : (occ.kind === "write" ? "word-write" : "word-read");
              specs.push({ lineEl: meta.el, start: occ.start, end: occ.end, kind });
              if (occ.kind === "write") nextWriteRows.push(occ.line);
              else nextReadRows.push(occ.line);
            }
          }
        }

        // Bracket matching on clicked line
        if (isCollapsed) {
          const lineText = targetMeta.text;
          const bm = findMatchingBracket(lineText, domSelection.endCol, language);
          if (bm && bm.open.line === 1 && (!bm.close || bm.close.line === 1)) {
            if (bm.matched && bm.close) {
              specs.push({ lineEl: targetMeta.el, start: bm.open.col, end: bm.open.col + 1, kind: "bracket-match" });
              specs.push({ lineEl: targetMeta.el, start: bm.close.col, end: bm.close.col + 1, kind: "bracket-match" });
            } else {
              specs.push({
                lineEl: targetMeta.el,
                start: bm.cursorBracket.col,
                end: bm.cursorBracket.col + 1,
                kind: "bracket-mismatch",
              });
            }
          }
        }
      }
    }

    const nextRects = measureHighlightRects(stage, specs);
    setOverlayRects((prev) => (highlightRectsEqual(prev, nextRects) ? prev : nextRects));
    setSymbolReadRows((prev) =>
      prev.length === nextReadRows.length && prev.every((v, i) => v === nextReadRows[i])
        ? prev
        : nextReadRows,
    );
    setSymbolWriteRows((prev) =>
      prev.length === nextWriteRows.length && prev.every((v, i) => v === nextWriteRows[i])
        ? prev
        : nextWriteRows,
    );
  }, [
    active,
    activeEditCaret,
    contentKey,
    domSelection,
    findActiveIndex,
    findQuery,
    fullFileLines,
    fullFileText,
    language,
    measureSeq,
    resolveLineMeta,
    stageRef,
  ]);

  return {
    overlayRects,
    symbolReadRows,
    symbolWriteRows,
    findMatches,
    totalRenderedLines,
    clearSelection,
    bumpMeasure,
    handleMouseDown,
    handleMouseUp,
    handleDoubleClick,
  };
}
