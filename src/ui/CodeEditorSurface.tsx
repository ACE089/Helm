import {
  Fragment,
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type ForwardedRef,
  forwardRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type { FileGutterDiffModel, FileGutterMarker } from "../git/hunk-revert";
import type { BlameLineEntry } from "./file-blame";
import { caretOffsetAt, plainOffsetInElement, textRangeInElement } from "./file-navigation";
import {
  findLineElementAtY,
  startDragSelectionAutoScroll,
  type DragSelectionEdgeLimits,
} from "./drag-selection-scroll";
import { fileViewStateStore } from "./file-viewer-cache";
import {
  buildLineStarts,
  computeStickyScopes,
  findActiveScopeGuide,
  findDocumentSymbolOccurrences,
  findMatchingBracket,
  identifierStartAt,
  jumpToMatchingBracket,
  lineColToOffset,
  offsetToLineCol,
  type ActiveScopeGuide,
  type BracketMatch,
  type DocumentSymbolAnalysis,
  type SelectionRange,
  type StickyScopeHeader,
} from "./code-editor-decorations";
import {
  EditorHistory,
  applyAutoPairInput,
  applyCutCurrentLine,
  applyDeleteLines,
  applyDuplicateLines,
  applyMoveLines,
  applyPairBackspace,
  applyScopedRename,
  applySmartEnter,
  applyTabIndent,
  applyToggleLineComment,
  detectIndentStyle,
  extractCurrentLineForCopy,
  isValidIdentifierName,
  type EditResult,
  type IndentStyle,
} from "./code-editor-engine";
import { CodeEditorHighlights, editorLineElement } from "./CodeEditorHighlights";
import { OverviewRuler } from "./OverviewRuler";
import { FileChangeGutter } from "./FileChangeGutter";
import { isImeComposing, useImeGuard } from "./ime";
import { msg } from "../locale";
import "./file-viewer.css";

export const CODE_CHUNK_SIZE = 32;
export const CODE_VIRTUAL_THRESHOLD = 200;
export const CODE_VIRTUAL_OVERSCAN = 64;
export const CODE_VIRTUAL_STEP = 32;
export const CODE_VIRTUAL_SSR_COUNT = 120;
export const STICKY_SCOPE_ROW_HEIGHT = 20;

/**
 * Compute the vertical scrollTop adjustment needed to keep a caret row visible
 * below any active `.code-sticky-scroll-overlay` headers and above the bottom edge.
 */
export function computeVerticalRevealDelta(opts: {
  y: number;
  rowHeight: number;
  clientHeight: number;
  stickyCount: number;
}): number {
  const baseMargin = Math.min(opts.rowHeight * 2, opts.clientHeight / 4);
  const stickyHeight = opts.stickyCount > 0 ? opts.stickyCount * STICKY_SCOPE_ROW_HEIGHT : 0;
  const topMargin = Math.max(baseMargin, stickyHeight + Math.round(opts.rowHeight * 0.5));
  if (opts.y < topMargin) {
    return opts.y - topMargin;
  }
  if (opts.y + opts.rowHeight > opts.clientHeight - baseMargin) {
    return opts.y + opts.rowHeight - opts.clientHeight + baseMargin;
  }
  return 0;
}
const MAX_CACHED_EDITOR_HISTORIES = 24;
const sharedEditorHistories = new Map<string, EditorHistory>();

export interface EditorHistorySyncResult {
  history: EditorHistory;
  switchedFile: boolean;
  selection: { start: number; end: number } | null;
}

function takeEditorHistory(fileKey: string, initial: { text: string; selectionStart: number; selectionEnd: number }): EditorHistory {
  const existing = sharedEditorHistories.get(fileKey);
  if (existing) {
    sharedEditorHistories.delete(fileKey);
    sharedEditorHistories.set(fileKey, existing);
    return existing;
  }
  const created = new EditorHistory(initial);
  sharedEditorHistories.set(fileKey, created);
  while (sharedEditorHistories.size > MAX_CACHED_EDITOR_HISTORIES) {
    const oldest = sharedEditorHistories.keys().next().value;
    if (oldest === undefined) break;
    sharedEditorHistories.delete(oldest);
  }
  return created;
}

export function syncEditorHistoryForFile(
  currentHistory: EditorHistory,
  prevFileKey: string | null,
  nextFileKey: string,
  rawText: string,
  caret: { start: number; end: number },
): EditorHistorySyncResult {
  if (prevFileKey !== nextFileKey) {
    const nextHistory = takeEditorHistory(nextFileKey, {
      text: rawText,
      selectionStart: 0,
      selectionEnd: 0,
    });
    if (nextHistory.current()?.text !== rawText) {
      // File content changed externally or draft was discarded while inactive/unmounted; reset
      // the cached undo stack so Ctrl/Cmd+Z cannot overwrite fresh content with stale snapshots.
      nextHistory.reset({
        text: rawText,
        selectionStart: 0,
        selectionEnd: 0,
      });
      return { history: nextHistory, switchedFile: true, selection: null };
    }
    const snap = nextHistory.current();
    let selection: { start: number; end: number } | null = null;
    if (snap && (snap.selectionStart > 0 || snap.selectionEnd > 0)) {
      const s = Math.max(0, Math.min(rawText.length, snap.selectionStart));
      const e = Math.max(s, Math.min(rawText.length, snap.selectionEnd));
      selection = { start: s, end: e };
    }
    return { history: nextHistory, switchedFile: true, selection };
  }
  if (currentHistory.current()?.text !== rawText) {
    const clampedStart = Math.max(0, Math.min(rawText.length, caret.start));
    const clampedEnd = Math.max(clampedStart, Math.min(rawText.length, caret.end));
    currentHistory.reset({
      text: rawText,
      selectionStart: clampedStart,
      selectionEnd: clampedEnd,
    });
  }
  return { history: currentHistory, switchedFile: false, selection: null };
}
const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

export interface CursorStatus {
  line: number; // 1-based
  col: number;  // 1-based display column
  selectionChars: number;
  selectionLines: number;
  indentStyle: IndentStyle;
}

export interface CodeEditorSurfaceHandle {
  focus: () => void;
  setSelectionRange: (start: number, end: number, scrollIntoView?: boolean) => void;
  setCaretLineCol: (line: number, col?: number) => void;
  applyExternalEdit: (nextText: string, selStart: number, selEnd: number, forceBreak?: boolean) => void;
  getSelectionRange: () => { start: number; end: number };
}

export interface CodeHighlightRange {
  start: number;
  end: number;
  seq: number;
  flash?: boolean;
}

export interface CodeVirtualSlice {
  virtualized: boolean;
  startIndex: number;
  endIndex: number;
  topSpacerPx: number;
  bottomSpacerPx: number;
  totalHeightPx: number;
}

export interface CodeFindHighlights {
  /** 0-based line indices of every match */
  lines: ArrayLike<number>;
  /** 0-based column offsets of every match */
  columns: ArrayLike<number>;
  /** Match length in UTF-16 code units */
  length: number;
  /** Active match index into `lines`/`columns` */
  activeIndex: number;
}

export interface CodeEditorSurfaceProps {
  fileKey: string;
  rawText: string;
  codeLines: readonly string[];
  fullHighlightedLines: readonly string[] | null;
  viewportHighlightSlice: ReadonlyMap<number, string> | null;
  language: string | null;
  highlightContainerClassName: string;
  editable: boolean;
  active: boolean;
  wrapLines: boolean;
  maxLineChars: number;
  rowHeight: number;
  gutterWidthClass: string;
  highlightLines?: CodeHighlightRange | null;
  virtualRange: CodeVirtualSlice;
  showBlameColumn: boolean;
  blameEntries: readonly (BlameLineEntry | null)[] | null;
  renderBlameCell: (lineNumber: number, entry: BlameLineEntry | null, wrapped: boolean) => ReactNode;
  codeContainerRef: RefObject<HTMLDivElement | null>;
  codeSelectionRef: RefObject<HTMLPreElement | null>;
  /** Optional Cmd+F search matches rendered on the ghost-free overlay & Overview Ruler */
  findHighlights?: CodeFindHighlights | null;
  /** Optional Git gutter change markers for the current file */
  gutterDiffModel?: FileGutterDiffModel | null;
  /** Revert a single Git hunk from the gutter marker popover */
  onRevertGutterHunk?: (marker: FileGutterMarker) => void;
  /** Open the file in Diff view from the gutter marker popover */
  onOpenFileDiff?: () => void;
  onSelectLine?: (line: number) => void;
  onDismissJumpHighlight?: () => void;
  onTextChange?: (nextText: string) => void;
  onSave?: () => void;
  onCursorStatusChange?: (status: CursorStatus | null) => void;
  onCodeMouseMove: (event: ReactMouseEvent) => void;
  onCodeMouseDown: (event: ReactMouseEvent) => void;
  onCodeClick: (event: ReactMouseEvent) => void;
  onCodeCopy: (event: ReactClipboardEvent) => void;
  onCodeContextMenu: (event: ReactMouseEvent<HTMLDivElement>) => void;
  onCodeMouseLeave: () => void;
  onCodeScroll: () => void;
  onSelectAllClear?: () => void;
}

// ---------------------------------------------------------------------------
// Memoized 32-line Virtual Chunks (eliminates full-viewport React reconciliation on scroll)
// ---------------------------------------------------------------------------

interface MemoCodeChunkProps {
  chunkStart: number;
  chunkEnd: number;
  totalSliceEnd: number;
  wrapped: boolean;
  lines: readonly string[];
  fullHighlightedLines: readonly string[] | null;
  viewportHighlightSlice: ReadonlyMap<number, string> | null;
}

const MemoCodeChunk = memo(
  function MemoCodeChunk({
    chunkStart,
    chunkEnd,
    totalSliceEnd,
    wrapped,
    lines,
    fullHighlightedLines,
    viewportHighlightSlice,
  }: MemoCodeChunkProps) {
    const spans = [];
    for (let idx = chunkStart; idx < chunkEnd; idx += 1) {
      const line = lines[idx] ?? "";
      const lineNumber = idx + 1;
      const htmlLine = fullHighlightedLines
        ? fullHighlightedLines[idx]
        : viewportHighlightSlice?.get(idx);
      const isLastInSlice = idx === totalSliceEnd - 1;
      const trailingNewline = !wrapped && (!isLastInSlice || !line.length) ? "\n" : null;

      spans.push(
        <Fragment key={idx}>
          {htmlLine !== undefined ? (
            <span
              data-code-line={lineNumber}
              dangerouslySetInnerHTML={{ __html: htmlLine }}
            />
          ) : (
            <span data-code-line={lineNumber}>{line}</span>
          )}
          {trailingNewline}
        </Fragment>,
      );
    }
    return wrapped ? <div className="code-wrap-chunk">{spans}</div> : <>{spans}</>;
  },
  (prev, next) => {
    if (
      prev.wrapped !== next.wrapped ||
      prev.chunkStart !== next.chunkStart ||
      prev.chunkEnd !== next.chunkEnd ||
      (prev.chunkEnd === prev.totalSliceEnd) !== (next.chunkEnd === next.totalSliceEnd)
    ) {
      return false;
    }
    if (prev.lines === next.lines && prev.fullHighlightedLines === next.fullHighlightedLines
      && prev.viewportHighlightSlice === next.viewportHighlightSlice) return true;
    for (let idx = prev.chunkStart; idx < prev.chunkEnd; idx += 1) {
      if (prev.lines[idx] !== next.lines[idx]) return false;
      const prevHtml = prev.fullHighlightedLines
        ? prev.fullHighlightedLines[idx]
        : prev.viewportHighlightSlice?.get(idx);
      const nextHtml = next.fullHighlightedLines
        ? next.fullHighlightedLines[idx]
        : next.viewportHighlightSlice?.get(idx);
      if (prevHtml !== nextHtml) return false;
    }
    return true;
  },
);

interface MemoGutterChunkProps {
  chunkStart: number;
  chunkEnd: number;
  highlightStart: number;
  highlightEnd: number;
  activeLine: number;
  offsets: readonly number[] | null;
  onSelectLine?: (line: number) => void;
}

const MemoGutterChunk = memo(
  function MemoGutterChunk({
    chunkStart,
    chunkEnd,
    highlightStart,
    highlightEnd,
    activeLine,
    offsets,
    onSelectLine,
  }: MemoGutterChunkProps) {
    const rows = [];
    for (let idx = chunkStart; idx < chunkEnd; idx += 1) {
      const lineNumber = idx + 1;
      const isHighlighted =
        highlightStart > 0 && lineNumber >= highlightStart && lineNumber <= highlightEnd;
      const isActiveLine = activeLine === lineNumber;
      rows.push(
        <div
          key={idx}
          data-line-number={lineNumber}
          data-active-line={isActiveLine ? "true" : undefined}
          style={offsets ? { height: offsets[idx + 1] - offsets[idx] } : undefined}
          className="code-viewer-gutter-row relative z-[1] w-full select-none"
        >
          <button
            type="button"
            onClick={() => onSelectLine?.(lineNumber)}
            title={msg("第 {line} 行", { line: lineNumber })}
            className={`flex h-full w-full items-start justify-end pl-1 pr-3 text-code-sm leading-[var(--code-line-height)] transition-colors hover:text-ink ${
              isHighlighted
                ? "bg-blue-soft/40 font-medium text-blue"
                : isActiveLine
                  ? "bg-transparent font-medium text-ink-strong"
                  : "bg-transparent text-subtle"
            }`}
          >
            {lineNumber}
          </button>
        </div>,
      );
    }
    return <div className="code-gutter-chunk">{rows}</div>;
  },
  (prev, next) => {
    if (
      prev.chunkStart !== next.chunkStart ||
      prev.chunkEnd !== next.chunkEnd ||
      prev.onSelectLine !== next.onSelectLine
    ) {
      return false;
    }
    const prevActiveInChunk = prev.activeLine >= prev.chunkStart + 1 && prev.activeLine <= prev.chunkEnd;
    const nextActiveInChunk = next.activeLine >= next.chunkStart + 1 && next.activeLine <= next.chunkEnd;
    if (prevActiveInChunk || nextActiveInChunk) {
      if (prev.activeLine !== next.activeLine) return false;
    }
    if (prev.offsets !== next.offsets) {
      if (!prev.offsets || !next.offsets) return false;
      for (let i = prev.chunkStart; i < prev.chunkEnd; i++) {
        if (prev.offsets[i + 1] - prev.offsets[i] !== next.offsets[i + 1] - next.offsets[i]) return false;
      }
    }
    const prevStart = Math.max(prev.chunkStart + 1, prev.highlightStart);
    const prevEnd = Math.min(prev.chunkEnd, prev.highlightEnd);
    const nextStart = Math.max(next.chunkStart + 1, next.highlightStart);
    const nextEnd = Math.min(next.chunkEnd, next.highlightEnd);
    const prevHas = prev.highlightStart > 0 && prevStart <= prevEnd;
    const nextHas = next.highlightStart > 0 && nextStart <= nextEnd;
    if (!prevHas && !nextHas) return true;
    return prevHas === nextHas && prevStart === nextStart && prevEnd === nextEnd;
  },
);

// ---------------------------------------------------------------------------
// Main CodeEditorSurface Component
// ---------------------------------------------------------------------------

export const CodeEditorSurface = memo(
  forwardRef(function CodeEditorSurface(
    {
      fileKey,
      rawText,
      codeLines,
      fullHighlightedLines,
      viewportHighlightSlice,
      language,
      highlightContainerClassName,
      editable,
      active,
      wrapLines,
      maxLineChars,
      rowHeight,
      gutterWidthClass,
      highlightLines,
      virtualRange,
      showBlameColumn,
      blameEntries,
      renderBlameCell,
      codeContainerRef,
      codeSelectionRef,
      findHighlights,
      gutterDiffModel,
      onRevertGutterHunk,
      onOpenFileDiff,
      onSelectLine,
      onDismissJumpHighlight,
      onTextChange,
      onSave,
      onCursorStatusChange,
      onCodeMouseMove,
      onCodeMouseDown,
      onCodeClick,
      onCodeCopy,
      onCodeContextMenu,
      onCodeMouseLeave,
      onCodeScroll,
      onSelectAllClear,
    }: CodeEditorSurfaceProps,
    ref: ForwardedRef<CodeEditorSurfaceHandle>,
  ) {
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const stageRef = useRef<HTMLDivElement>(null);
    const [wrappedOffsets, setWrappedOffsets] = useState<number[] | null>(null);
    const offsets = wrapLines && wrappedOffsets?.length === codeLines.length + 1 ? wrappedOffsets : null;
    const imeGuard = useImeGuard();
    const historyRef = useRef<EditorHistory>(new EditorHistory());
    const lastHistoryKeyRef = useRef<string>("");
    const pendingSelectionRef = useRef<{ start: number; end: number; scroll?: boolean } | null>(null);
    const pendingRevealRef = useRef<number | null>(null);
    const selectionSyncRafRef = useRef<number | null>(null);
    const dragScrollCleanupRef = useRef<(() => void) | null>(null);
    const renameInputRef = useRef<HTMLInputElement>(null);
    const renamePopoverRef = useRef<HTMLDivElement>(null);

    const indentStyle = useMemo(
      () => detectIndentStyle(rawText, language),
      [language, rawText],
    );

    const lineStarts = useMemo(() => buildLineStarts(rawText), [rawText]);

    // Caret / selection state drives IDEA decorations (active line, matching brackets, scope guide, symbol occurrences).
    const [caretState, setCaretState] = useState<{
      start: number;
      end: number;
      active: boolean;
      backward?: boolean;
    } | null>(null);
    const caretStateRef = useRef(caretState);
    caretStateRef.current = caretState;
    const lastJumpHighlightSeqRef = useRef(0);

    const [stickyScopes, setStickyScopes] = useState<StickyScopeHeader[]>([]);

    // Inline F2 / Shift+F6 scoped rename popover state.
    const [renameState, setRenameState] = useState<{
      analysis: DocumentSymbolAnalysis;
      value: string;
      left: number;
      top: number;
    } | null>(null);

    // Per-file history & view state survive saves, tab switches, and preview unmount/remount;
    // only an external content replacement (disk reload/discard) resets the undo baseline.
    useLayoutEffect(() => {
      const prevKey = lastHistoryKeyRef.current;
      const container = codeContainerRef.current;
      if (prevKey && prevKey !== fileKey) {
        const curCaret = caretStateRef.current;
        fileViewStateStore.set(prevKey, {
          scrollTop: container?.scrollTop ?? 0,
          scrollLeft: container?.scrollLeft ?? 0,
          caret: curCaret
            ? { start: curCaret.start, end: curCaret.end, ...(curCaret.backward ? { backward: true } : {}) }
            : null,
        });
      }

      const result = syncEditorHistoryForFile(
        historyRef.current,
        prevKey || null,
        fileKey,
        rawText,
        {
          start: textareaRef.current?.selectionStart ?? 0,
          end: textareaRef.current?.selectionEnd ?? 0,
        },
      );
      lastHistoryKeyRef.current = fileKey;
      if (!result.switchedFile) return;
      pendingRevealRef.current = null;
      historyRef.current = result.history;

      const savedView = fileViewStateStore.get(fileKey);
      if (container && !wrapLines) {
        const nextScrollLeft = highlightLines?.flash ? 0 : (savedView?.scrollLeft ?? 0);
        if (container.scrollLeft !== nextScrollLeft) {
          container.scrollLeft = nextScrollLeft;
        }
      }

      // If switching directly to an explicit jump target line, let the jump-caret effect place the caret there.
      if (highlightLines?.flash && highlightLines.seq !== lastJumpHighlightSeqRef.current) {
        return;
      }

      const restoredCaret =
        result.selection ??
        (savedView?.caret
          ? {
              start: Math.max(0, Math.min(rawText.length, savedView.caret.start)),
              end: Math.max(
                Math.max(0, Math.min(rawText.length, savedView.caret.start)),
                Math.min(rawText.length, savedView.caret.end),
              ),
              backward: savedView.caret.backward,
            }
          : null);

      if (restoredCaret) {
        if (editable) {
          pendingSelectionRef.current = { start: restoredCaret.start, end: restoredCaret.end, scroll: false };
        }
        setCaretState({
          start: restoredCaret.start,
          end: restoredCaret.end,
          backward: "backward" in restoredCaret ? restoredCaret.backward : undefined,
          active: true,
        });
      } else {
        setCaretState(null);
      }
    }, [editable, fileKey, highlightLines, rawText, wrapLines, codeContainerRef]);

    // Persist live caret & horizontal scroll when the surface unmounts (e.g., switching to preview or closing panel).
    useEffect(() => {
      return () => {
        const key = lastHistoryKeyRef.current;
        if (!key) return;
        const container = codeContainerRef.current;
        const curCaret = caretStateRef.current;
        fileViewStateStore.set(key, {
          scrollTop: container?.scrollTop ?? 0,
          scrollLeft: container?.scrollLeft ?? 0,
          caret: curCaret
            ? { start: curCaret.start, end: curCaret.end, ...(curCaret.backward ? { backward: true } : {}) }
            : null,
        });
      };
    }, [codeContainerRef]);

    // When landing on an explicit jump target line (Cmd+Click, Go to Line, file:line link), place the
    // caret on the first non-whitespace character of the target line without disturbing centered scrollTop.
    useLayoutEffect(() => {
      if (!highlightLines?.flash) return;
      if (highlightLines.seq === lastJumpHighlightSeqRef.current) return;
      lastJumpHighlightSeqRef.current = highlightLines.seq;
      const lineIdx = Math.max(0, Math.min(codeLines.length - 1, highlightLines.start - 1));
      const lineText = codeLines[lineIdx] ?? "";
      let firstNonWs = 0;
      while (
        firstNonWs < lineText.length &&
        (lineText.charCodeAt(firstNonWs) === 32 || lineText.charCodeAt(firstNonWs) === 9)
      ) {
        firstNonWs += 1;
      }
      const offset = lineColToOffset(lineStarts, rawText.length, lineIdx + 1, firstNonWs);
      if (editable) {
        pendingSelectionRef.current = { start: offset, end: offset, scroll: false };
      }
      setCaretState({ start: offset, end: offset, active: true });
    }, [codeLines, editable, highlightLines, lineStarts, rawText.length]);

    // Sync pending programmatic selection into the textarea immediately after React updates its value.
    useLayoutEffect(() => {
      const pending = pendingSelectionRef.current;
      if (!pending) return;
      pendingSelectionRef.current = null;
      const ta = textareaRef.current;
      if (!ta) return;
      const clampedStart = Math.max(0, Math.min(ta.value.length, pending.start));
      const clampedEnd = Math.max(clampedStart, Math.min(ta.value.length, pending.end));
      ta.setSelectionRange(clampedStart, clampedEnd);
      setCaretState({ start: clampedStart, end: clampedEnd, active: true });
      if (pending.scroll) {
        scrollOffsetIntoView(clampedEnd);
      }
    });

    const scrollOffsetIntoView = useCallback(
      (offset: number) => {
        const container = codeContainerRef.current;
        const root = codeSelectionRef.current;
        const stage = stageRef.current;
        if (!container || !root || !stage) return;
        const { line, col } = offsetToLineCol(lineStarts, offset);
        const lineEl = editorLineElement(root, line - 1 - virtualRange.startIndex, CODE_CHUNK_SIZE, wrapLines);
        const box = container.getBoundingClientRect();
        const stageBox = stage.getBoundingClientRect();
        const atEnd = col === codeLines[line - 1]?.length;
        const probe = atEnd ? col - 1 : col;
        const range = lineEl && probe >= 0 ? textRangeInElement(lineEl, probe, probe + 1) : null;
        const rect = range?.getBoundingClientRect();
        const y = rect ? rect.top - box.top : wrapLines && lineEl
          ? lineEl.getBoundingClientRect().top - box.top
          : stageBox.top - box.top + (line - 1) * rowHeight;
        const deltaY = computeVerticalRevealDelta({
          y,
          rowHeight,
          clientHeight: container.clientHeight,
          stickyCount: stickyScopes.length,
        });
        if (deltaY !== 0) {
          container.scrollTop += deltaY;
        }
        if (!lineEl) {
          // A jump may have moved outside the mounted slice. Reveal the
          // horizontal position after the destination chunk is committed.
          pendingRevealRef.current = offset;
          return;
        }
        if (wrapLines) return;
        // Use the painted glyph edge, including tabs, wide characters and the actual sticky gutter.
        const left = stageBox.left + container.scrollLeft;
        const x = rect ? (atEnd ? rect.right : rect.left) : stageBox.left + 12;
        if (x < left + 16) container.scrollLeft -= left + 40 - x;
        else if (x > box.right - 24) container.scrollLeft += x - box.right + 48;
      },
      [codeContainerRef, codeLines, codeSelectionRef, lineStarts, rowHeight, stickyScopes.length, virtualRange.startIndex, virtualRange.endIndex, wrapLines],
    );

    useLayoutEffect(() => {
      const offset = pendingRevealRef.current;
      if (offset === null) return;
      pendingRevealRef.current = null;
      scrollOffsetIntoView(offset);
    }, [rawText, scrollOffsetIntoView]);

    const commitEdit = useCallback(
      (result: EditResult, opts?: { forceBreak?: boolean; scroll?: boolean }) => {
        historyRef.current.push(
          {
            text: result.text,
            selectionStart: result.selectionStart,
            selectionEnd: result.selectionEnd,
          },
          { forceBreak: opts?.forceBreak },
        );
        pendingSelectionRef.current = {
          start: result.selectionStart,
          end: result.selectionEnd,
          scroll: opts?.scroll ?? true,
        };
        setCaretState({
          start: result.selectionStart,
          end: result.selectionEnd,
          active: true,
        });
        onTextChange?.(result.text);
      },
      [onTextChange],
    );

    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          textareaRef.current?.focus({ preventScroll: true });
        },
        setSelectionRange: (start: number, end: number, scroll = true) => {
          pendingSelectionRef.current = null;
          const ta = textareaRef.current;
          if (ta) {
            const clampedStart = Math.max(0, Math.min(ta.value.length, start));
            const clampedEnd = Math.max(clampedStart, Math.min(ta.value.length, end));
            ta.focus({ preventScroll: true });
            ta.setSelectionRange(clampedStart, clampedEnd);
            setCaretState({ start: clampedStart, end: clampedEnd, active: true });
            if (scroll) scrollOffsetIntoView(clampedEnd);
          } else {
            setCaretState({ start, end, active: true });
          }
        },
        setCaretLineCol: (line: number, col?: number) => {
          const lineIdx = Math.max(0, Math.min(codeLines.length - 1, line - 1));
          const lineText = codeLines[lineIdx] ?? "";
          let targetCol = col;
          if (targetCol === undefined) {
            targetCol = 0;
            while (
              targetCol < lineText.length &&
              (lineText.charCodeAt(targetCol) === 32 || lineText.charCodeAt(targetCol) === 9)
            ) {
              targetCol += 1;
            }
          }
          const offset = lineColToOffset(lineStarts, rawText.length, lineIdx + 1, targetCol);
          pendingSelectionRef.current = null;
          const ta = textareaRef.current;
          if (ta) {
            ta.focus({ preventScroll: true });
            ta.setSelectionRange(offset, offset);
          }
          setCaretState({ start: offset, end: offset, active: true });
        },
        applyExternalEdit: (nextText: string, selStart: number, selEnd: number, forceBreak = true) => {
          commitEdit({ text: nextText, selectionStart: selStart, selectionEnd: selEnd }, { forceBreak, scroll: true });
        },
        getSelectionRange: () => {
          const ta = textareaRef.current;
          if (ta) return { start: ta.selectionStart, end: ta.selectionEnd };
          if (caretState) return { start: caretState.start, end: caretState.end };
          return { start: 0, end: 0 };
        },
      }),
      [caretState, codeLines, commitEdit, lineStarts, rawText.length, scrollOffsetIntoView],
    );

    // Compute cursor line/col, selection range, bracket match, active scope guide, and viewport word occurrences.
    const cursorPos = useMemo(() => {
      if (!caretState) return null;
      return offsetToLineCol(lineStarts, caretState.backward ? caretState.start : caretState.end);
    }, [caretState, lineStarts]);

    const selectionRange = useMemo<SelectionRange | null>(() => {
      if (!caretState || caretState.start === caretState.end) return null;
      const s = offsetToLineCol(lineStarts, Math.min(caretState.start, caretState.end));
      const e = offsetToLineCol(lineStarts, Math.max(caretState.start, caretState.end));
      return { startLine: s.line, startCol: s.col, endLine: e.line, endCol: e.col };
    }, [caretState, lineStarts]);

    // Notify parent status bar (Ln/Col/Selection/Indent) cleanly without re-rendering code chunks.
    useEffect(() => {
      if (!onCursorStatusChange) return;
      if (!caretState || !cursorPos) {
        onCursorStatusChange(null);
        return;
      }
      const selChars = Math.abs(caretState.end - caretState.start);
      const selLines = selectionRange
        ? selectionRange.endLine - selectionRange.startLine + 1
        : 0;
      onCursorStatusChange({
        line: cursorPos.line,
        col: cursorPos.col + 1,
        selectionChars: selChars,
        selectionLines: selLines,
        indentStyle,
      });
    }, [caretState, cursorPos, indentStyle, onCursorStatusChange, selectionRange]);

    // Dismiss transient jump-target landing highlight once the user actively moves to another line.
    useEffect(() => {
      if (!onDismissJumpHighlight || !highlightLines?.flash || !cursorPos) return;
      if (highlightLines.start !== highlightLines.end) return;
      if (lastJumpHighlightSeqRef.current !== highlightLines.seq) return;
      const clampedTargetLine = Math.max(1, Math.min(Math.max(1, codeLines.length), highlightLines.start));
      if (cursorPos.line !== clampedTargetLine) {
        onDismissJumpHighlight();
      }
    }, [codeLines.length, cursorPos, highlightLines, onDismissJumpHighlight]);

    const bracketMatch = useMemo<BracketMatch | null>(() => {
      if (!active || !caretState || caretState.start !== caretState.end) return null;
      return findMatchingBracket(rawText, caretState.end, language);
    }, [active, caretState, language, rawText]);

    const activeScopeGuide = useMemo<ActiveScopeGuide | null>(() => {
      if (!active || !caretState || wrapLines || caretState.start !== caretState.end) return null;
      return findActiveScopeGuide(rawText, codeLines, caretState.end, language, bracketMatch);
    }, [active, bracketMatch, caretState, codeLines, language, rawText, wrapLines]);

    const symbolLine = cursorPos?.line ?? 0;
    const symbolCol = selectionRange ? selectionRange.startCol
      : identifierStartAt(codeLines[symbolLine - 1] ?? "", cursorPos?.col ?? 0);
    const symbolQuery = useMemo(
      () => ({ rawText, codeLines, symbolLine, symbolCol, selectionRange, language }),
      [codeLines, language, rawText, selectionRange, symbolCol, symbolLine],
    );
    const deferredSymbolQuery = useDeferredValue(symbolQuery);
    const symbolAnalysis = useMemo<DocumentSymbolAnalysis | null>(() => {
      if (!active || !deferredSymbolQuery.symbolLine || deferredSymbolQuery.symbolCol < 0) return null;
      return findDocumentSymbolOccurrences(
        deferredSymbolQuery.rawText,
        deferredSymbolQuery.codeLines,
        deferredSymbolQuery.symbolLine,
        deferredSymbolQuery.symbolCol,
        deferredSymbolQuery.selectionRange,
        deferredSymbolQuery.language,
      );
    }, [active, deferredSymbolQuery]);

    const rulerData = useMemo(() => {
      const symbolReadLines: number[] = [];
      const symbolWriteLines: number[] = [];
      if (symbolAnalysis && symbolAnalysis.occurrences.length >= 2) {
        for (let i = 0; i < symbolAnalysis.occurrences.length; i += 1) {
          const occ = symbolAnalysis.occurrences[i];
          if (occ.kind === "write") symbolWriteLines.push(occ.line);
          else symbolReadLines.push(occ.line);
        }
      }
      return { symbolReadLines, symbolWriteLines };
    }, [symbolAnalysis]);

    const findLines = findHighlights?.lines;
    const findMatchLines = useMemo(() => {
      if (!findLines) return undefined;
      const lines: number[] = [];
      for (let i = 0; i < findLines.length; i++) {
        if (findLines[i] !== findLines[i - 1]) lines.push(findLines[i] + 1);
      }
      return lines;
    }, [findLines]);
    const activeFindLine = findHighlights?.lines[findHighlights.activeIndex];

    // Close transient popovers on file switch or blur/inactivation.
    useEffect(() => {
      setRenameState(null);
    }, [fileKey, active]);

    // Scrolling within one method should not re-render the entire editor on every row;
    // rAF-throttle sticky header lookups so rapid trackpad/wheel scrolls stay silky smooth.
    useLayoutEffect(() => {
      const container = codeContainerRef.current;
      if (!container || !active || wrapLines || codeLines.length < 16) {
        setStickyScopes((prev) => (prev.length ? [] : prev));
        return;
      }
      let previousLine = 0;
      let rafId = 0;
      const sync = () => {
        const line = Math.floor(Math.max(0, container.scrollTop - 8) / Math.max(1, rowHeight)) + 1;
        if (line === previousLine) return;
        previousLine = line;
        const next = computeStickyScopes(rawText, codeLines, line, language, 3, indentStyle.size);
        setStickyScopes((prev) =>
          prev.length === next.length &&
          prev.every(
            (scope, i) =>
              scope.line === next[i].line &&
              scope.text === next[i].text &&
              scope.indent === next[i].indent,
          )
            ? prev
            : next,
        );
      };
      const scheduleSync = () => {
        if (rafId) return;
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          sync();
        });
      };
      sync();
      container.addEventListener("scroll", scheduleSync, { passive: true });
      return () => {
        cancelAnimationFrame(rafId);
        container.removeEventListener("scroll", scheduleSync);
      };
    }, [active, codeContainerRef, codeLines, indentStyle.size, language, rawText, rowHeight, wrapLines]);

    // Sync read-only DOM selection (works live during drag via `selectionchange` as well as click/mouseup).
    const syncReadOnlySelectionFromDom = useCallback((): boolean => {
      const container = codeContainerRef.current;
      if (!container || typeof window === "undefined") return false;
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return false;
      const range = sel.getRangeAt(0);
      const startEl = (
        range.startContainer instanceof Element
          ? range.startContainer
          : range.startContainer.parentElement
      )?.closest<HTMLElement>("[data-code-line]");
      const endEl = (
        range.endContainer instanceof Element
          ? range.endContainer
          : range.endContainer.parentElement
      )?.closest<HTMLElement>("[data-code-line]");
      if (!startEl || !endEl || !container.contains(startEl) || !container.contains(endEl)) {
        return false;
      }
      const sLine = Number(startEl.dataset.codeLine);
      const eLine = Number(endEl.dataset.codeLine);
      const sCol = plainOffsetInElement(startEl, range.startContainer, range.startOffset);
      const eCol = plainOffsetInElement(endEl, range.endContainer, range.endOffset);
      if (sLine > 0 && eLine > 0 && sCol !== null && eCol !== null) {
        const sOff = lineColToOffset(lineStarts, rawText.length, sLine, sCol);
        const eOff = lineColToOffset(lineStarts, rawText.length, eLine, eCol);
        const backward = !sel.isCollapsed && sel.focusNode === range.startContainer && sel.focusOffset === range.startOffset;
        setCaretState((prev) =>
          prev && prev.start === sOff && prev.end === eOff && Boolean(prev.backward) === backward
            ? prev
            : { start: sOff, end: eOff, backward, active: true },
        );
        return true;
      }
      return false;
    }, [codeContainerRef, lineStarts, rawText.length]);

    const syncReadOnlyCaretFromPoint = useCallback(
      (clientX: number, clientY: number) => {
        if (editable) return;
        const container = codeContainerRef.current;
        if (!container) return;
        if (syncReadOnlySelectionFromDom()) {
          const sel = typeof window !== "undefined" ? window.getSelection() : null;
          if (sel && !sel.isCollapsed) return;
        }
        const caret = caretOffsetAt(clientX, clientY);
        if (!caret) {
          setCaretState(null);
          return;
        }
        const lineEl = (
          caret.node instanceof Element ? caret.node : caret.node.parentElement
        )?.closest<HTMLElement>("[data-code-line]");
        if (!lineEl || !container.contains(lineEl)) {
          setCaretState(null);
          return;
        }
        const lineNo = Number(lineEl.dataset.codeLine);
        const col = plainOffsetInElement(lineEl, caret.node, caret.offset);
        if (lineNo > 0 && col !== null) {
          const off = lineColToOffset(lineStarts, rawText.length, lineNo, col);
          setCaretState((prev) =>
            prev && prev.start === off && prev.end === off && prev.active
              ? prev
              : { start: off, end: off, active: true },
          );
        } else {
          setCaretState(null);
        }
      },
      [codeContainerRef, editable, lineStarts, rawText.length, syncReadOnlySelectionFromDom],
    );

    const syncTextareaSelection = useCallback(() => {
      const ta = textareaRef.current;
      if (!ta) return;
      const start = ta.selectionStart;
      const end = ta.selectionEnd;
      const backward = start !== end && ta.selectionDirection === "backward";
      setCaretState((prev) =>
        prev && prev.start === start && prev.end === end && Boolean(prev.backward) === backward
          ? prev
          : { start, end, backward, active: true },
      );
    }, []);

    const scheduleTextareaSelectionSync = useCallback(() => {
      if (selectionSyncRafRef.current !== null) return;
      selectionSyncRafRef.current = requestAnimationFrame(() => {
        selectionSyncRafRef.current = null;
        syncTextareaSelection();
      });
    }, [syncTextareaSelection]);

    useEffect(() => {
      return () => {
        if (selectionSyncRafRef.current !== null) {
          cancelAnimationFrame(selectionSyncRafRef.current);
          selectionSyncRafRef.current = null;
        }
        dragScrollCleanupRef.current?.();
      };
    }, []);

    // Listen to live `selectionchange` for instant drag-selection & keyboard selection updates
    // in BOTH editable textarea mode AND read-only DOM selection mode.
    useEffect(() => {
      if (!active || typeof document === "undefined") return;
      const onSelectionChange = () => {
        if (editable) {
          if (document.activeElement === textareaRef.current) {
            syncTextareaSelection();
          }
          return;
        }
        const container = codeContainerRef.current;
        if (!container) return;
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0 || !container.contains(sel.anchorNode)) return;
        syncReadOnlySelectionFromDom();
      };
      document.addEventListener("selectionchange", onSelectionChange);
      return () => document.removeEventListener("selectionchange", onSelectionChange);
    }, [active, codeContainerRef, editable, syncReadOnlySelectionFromDom, syncTextareaSelection]);

    // Open inline F2 / Shift+F6 scoped rename popover positioned right over/below the active symbol.
    const openScopedRename = useCallback(() => {
      if (!editable) return false;
      const liveAnalysis =
        deferredSymbolQuery === symbolQuery
          ? symbolAnalysis
          : symbolLine && symbolCol >= 0
            ? findDocumentSymbolOccurrences(rawText, codeLines, symbolLine, symbolCol, selectionRange, language)
            : null;
      if (!liveAnalysis || !liveAnalysis.canRename || liveAnalysis.occurrences.length === 0) {
        return false;
      }
      const activeOcc =
        liveAnalysis.occurrences.find((o) => o.isActive) ?? liveAnalysis.occurrences[0];
      const container = codeContainerRef.current;
      let left = 24;
      let top = 80;
      if (container) {
        const lineEl = container.querySelector<HTMLElement>(`[data-code-line="${activeOcc.line}"]`);
        const range = lineEl ? textRangeInElement(lineEl, activeOcc.start, activeOcc.end) : null;
        const rect = range?.getBoundingClientRect() ?? lineEl?.getBoundingClientRect() ?? container.getBoundingClientRect();
        const width = 264;
        left = Math.max(12, Math.min(rect.left, (typeof window !== "undefined" ? window.innerWidth : 1200) - width - 12));
        top = Math.max(12, Math.min(rect.bottom + 6, (typeof window !== "undefined" ? window.innerHeight : 800) - 96));
      }
      setRenameState({
        analysis: liveAnalysis,
        value: liveAnalysis.symbol,
        left,
        top,
      });
      requestAnimationFrame(() => {
        renameInputRef.current?.focus();
        renameInputRef.current?.select();
      });
      return true;
    }, [
      codeContainerRef,
      codeLines,
      deferredSymbolQuery,
      editable,
      language,
      rawText,
      selectionRange,
      symbolAnalysis,
      symbolCol,
      symbolLine,
      symbolQuery,
    ]);

    const commitScopedRename = useCallback(() => {
      if (!renameState) return;
      const trimmed = renameState.value.trim();
      if (!trimmed || trimmed === renameState.analysis.symbol) {
        setRenameState(null);
        textareaRef.current?.focus({ preventScroll: true });
        return;
      }
      if (!isValidIdentifierName(trimmed)) return;
      const res = applyScopedRename(rawText, renameState.analysis.occurrences, trimmed);
      setRenameState(null);
      if (res) {
        commitEdit(res, { forceBreak: true, scroll: false });
      }
      requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }));
    }, [commitEdit, rawText, renameState]);

    useEffect(() => {
      if (!renameState) return;
      const onPointerDown = (event: PointerEvent) => {
        if (!renamePopoverRef.current?.contains(event.target as Node)) setRenameState(null);
      };
      document.addEventListener("pointerdown", onPointerDown);
      return () => document.removeEventListener("pointerdown", onPointerDown);
    }, [renameState]);

    const scrollToLine = useCallback(
      (lineNumber: number) => {
        const clamped = Math.max(1, Math.min(codeLines.length, lineNumber));
        const container = codeContainerRef.current;
        if (container && !wrapLines) {
          const stickyClearance = Math.max(Math.round(container.clientHeight * 0.22), stickyScopes.length * 20 + rowHeight);
          const targetTop = Math.max(0, 8 + (clamped - 1) * rowHeight - stickyClearance);
          container.scrollTop = targetTop;
        } else if (container) {
          const el = container.querySelector<HTMLElement>(`[data-code-line="${clamped}"], [data-line-number="${clamped}"]`);
          if (el) {
            const box = container.getBoundingClientRect();
            const rect = el.getBoundingClientRect();
            container.scrollTop += rect.top - box.top - Math.max(0, (container.clientHeight - rect.height) / 2);
          }
        }
        onSelectLine?.(clamped);
      },
      [codeContainerRef, codeLines.length, onSelectLine, rowHeight, stickyScopes.length, wrapLines],
    );

    const handleGutterSelectLine = useCallback(
      (lineNumber: number) => {
        const offset = lineColToOffset(lineStarts, rawText.length, lineNumber, 0);
        if (editable && textareaRef.current) {
          textareaRef.current.focus({ preventScroll: true });
          textareaRef.current.setSelectionRange(offset, offset);
        }
        setCaretState({ start: offset, end: offset, active: true });
        onSelectLine?.(lineNumber);
      },
      [editable, lineStarts, onSelectLine, rawText.length],
    );

    const handleTextareaCopy = useCallback((event: ReactClipboardEvent<HTMLTextAreaElement>) => {
      const ta = event.currentTarget;
      if (ta.selectionStart !== ta.selectionEnd) return;
      const lineText = extractCurrentLineForCopy(ta.value, ta.selectionStart);
      if (!lineText) return;
      event.preventDefault();
      event.stopPropagation();
      event.clipboardData?.setData("text/plain", lineText);
    }, []);

    const handleTextareaCut = useCallback(
      (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
        const ta = event.currentTarget;
        if (ta.selectionStart !== ta.selectionEnd) return;
        const cut = applyCutCurrentLine(ta.value, ta.selectionStart);
        if (!cut) return;
        event.preventDefault();
        event.stopPropagation();
        event.clipboardData?.setData("text/plain", cut.clipboardText);
        commitEdit(cut.edit, { forceBreak: true });
      },
      [commitEdit],
    );

    const handleTextareaKeyUp = useCallback(
      (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
        syncTextareaSelection();
        if (
          event.key === "ArrowUp" ||
          event.key === "ArrowDown" ||
          event.key === "ArrowLeft" ||
          event.key === "ArrowRight" ||
          event.key === "Home" ||
          event.key === "End" ||
          event.key === "PageUp" ||
          event.key === "PageDown"
        ) {
          const ta = event.currentTarget;
          scrollOffsetIntoView(ta.selectionDirection === "backward" ? ta.selectionStart : ta.selectionEnd);
        }
      },
      [scrollOffsetIntoView, syncTextareaSelection],
    );

    const handleTextareaKeyDown = useCallback(
      (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
        if (isImeComposing(event) || imeGuard.isImeEvent(event)) return;
        const ta = event.currentTarget;
        const start = ta.selectionStart;
        const end = ta.selectionEnd;
        const mod = IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
        const lower = event.key.toLowerCase();

        // Instant rAF caret sync when navigating with arrow/home/end/page keys (smooth key-repeat!)
        if (
          event.key === "ArrowUp" ||
          event.key === "ArrowDown" ||
          event.key === "ArrowLeft" ||
          event.key === "ArrowRight" ||
          event.key === "Home" ||
          event.key === "End" ||
          event.key === "PageUp" ||
          event.key === "PageDown"
        ) {
          scheduleTextareaSelectionSync();
        }

        // Scoped Rename: F2 (VSCode) or Shift+F6 (IntelliJ IDEA)
        if (
          (!mod && !event.altKey && !event.shiftKey && event.key === "F2") ||
          (!mod && !event.altKey && event.shiftKey && event.key === "F6")
        ) {
          if (openScopedRename()) {
            event.preventDefault();
            event.stopPropagation();
          }
          return;
        }

        // Save: Cmd+S / Ctrl+S
        if (mod && !event.altKey && !event.shiftKey && lower === "s") {
          event.preventDefault();
          event.stopPropagation();
          onSave?.();
          return;
        }

        // Undo / Redo: Cmd+Z, Cmd+Shift+Z, Ctrl+Y
        if (mod && !event.altKey && lower === "z") {
          event.preventDefault();
          event.stopPropagation();
          const snap = event.shiftKey ? historyRef.current.redo() : historyRef.current.undo();
          if (snap) {
            pendingSelectionRef.current = {
              start: snap.selectionStart,
              end: snap.selectionEnd,
              scroll: true,
            };
            setCaretState({ start: snap.selectionStart, end: snap.selectionEnd, active: true });
            onTextChange?.(snap.text);
          }
          return;
        }
        if (!IS_MAC && mod && !event.altKey && !event.shiftKey && lower === "y") {
          event.preventDefault();
          event.stopPropagation();
          const snap = historyRef.current.redo();
          if (snap) {
            pendingSelectionRef.current = {
              start: snap.selectionStart,
              end: snap.selectionEnd,
              scroll: true,
            };
            setCaretState({ start: snap.selectionStart, end: snap.selectionEnd, active: true });
            onTextChange?.(snap.text);
          }
          return;
        }

        // Toggle Line Comment: Cmd+/ or Ctrl+/
        if (mod && !event.altKey && !event.shiftKey && event.key === "/") {
          const res = applyToggleLineComment(ta.value, start, end, language);
          if (res) {
            event.preventDefault();
            event.stopPropagation();
            commitEdit(res, { forceBreak: true });
          }
          return;
        }

        // Duplicate Line / Selection: Cmd+D or Ctrl+D (IDEA)
        if (mod && !event.altKey && !event.shiftKey && lower === "d") {
          event.preventDefault();
          event.stopPropagation();
          commitEdit(applyDuplicateLines(ta.value, start, end), { forceBreak: true });
          return;
        }

        // Delete Line: Cmd+Shift+K or Ctrl+Shift+K
        if (mod && !event.altKey && event.shiftKey && lower === "k") {
          event.preventDefault();
          event.stopPropagation();
          commitEdit(applyDeleteLines(ta.value, start, end), { forceBreak: true });
          return;
        }

        // Jump to Matching Bracket: Cmd+Shift+\ (VSCode) or Ctrl+M
        if (
          (mod && event.shiftKey && !event.altKey && (event.key === "\\" || event.code === "Backslash")) ||
          (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && lower === "m")
        ) {
          const target = jumpToMatchingBracket(ta.value, end, language);
          if (target !== null) {
            event.preventDefault();
            event.stopPropagation();
            ta.setSelectionRange(target, target);
            setCaretState({ start: target, end: target, active: true });
            scrollOffsetIntoView(target);
          }
          return;
        }

        // Move Line Up / Down: Alt+ArrowUp / Alt+ArrowDown
        if (event.altKey && !mod && !event.shiftKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
          const res = applyMoveLines(ta.value, start, end, event.key === "ArrowUp" ? "up" : "down");
          if (res) {
            event.preventDefault();
            event.stopPropagation();
            commitEdit(res, { forceBreak: true });
          }
          return;
        }

        // Tab / Shift+Tab indentation
        if (event.key === "Tab" && !mod && !event.altKey) {
          event.preventDefault();
          event.stopPropagation();
          commitEdit(applyTabIndent(ta.value, start, end, indentStyle, event.shiftKey), { forceBreak: true });
          return;
        }

        // Smart Enter
        if (event.key === "Enter" && !mod && !event.altKey && !event.shiftKey) {
          event.preventDefault();
          event.stopPropagation();
          commitEdit(applySmartEnter(ta.value, start, end, indentStyle.unit, language), { forceBreak: true });
          return;
        }

        // Pair Backspace
        if (event.key === "Backspace" && !mod && !event.altKey && !event.shiftKey) {
          const res = applyPairBackspace(ta.value, start, end);
          if (res) {
            event.preventDefault();
            event.stopPropagation();
            commitEdit(res, { forceBreak: false });
          }
          return;
        }

        // Auto-closing pairs / Wrap selection / Skip-over closer (including CJK 「」『』（）【】《》)
        if (!mod && !event.ctrlKey && !event.altKey && event.key.length === 1) {
          const res = applyAutoPairInput(ta.value, start, end, event.key, language);
          if (res) {
            event.preventDefault();
            event.stopPropagation();
            commitEdit(res, { forceBreak: start !== end });
            return;
          }
        }
      },
      [
        commitEdit,
        imeGuard,
        indentStyle,
        language,
        onSave,
        onTextChange,
        openScopedRename,
        scheduleTextareaSelectionSync,
        scrollOffsetIntoView,
      ],
    );

    const handleTextareaChange = useCallback(
      (event: React.ChangeEvent<HTMLTextAreaElement>) => {
        const ta = event.currentTarget;
        const nextText = ta.value;
        const selStart = ta.selectionStart;
        const selEnd = ta.selectionEnd;
        pendingRevealRef.current = selEnd;
        historyRef.current.push({ text: nextText, selectionStart: selStart, selectionEnd: selEnd });
        setCaretState({ start: selStart, end: selEnd, active: true });
        onTextChange?.(nextText);
      },
      [onTextChange],
    );

    // Chunk boundaries aligned to CODE_CHUNK_SIZE so scrolling only mounts/unmounts edge chunks.
    const chunkRanges = useMemo(() => {
      const ranges: Array<{ start: number; end: number }> = [];
      let pos = virtualRange.startIndex;
      while (pos < virtualRange.endIndex) {
        const alignedEnd = Math.min(
          virtualRange.endIndex,
          Math.floor(pos / CODE_CHUNK_SIZE) * CODE_CHUNK_SIZE + CODE_CHUNK_SIZE,
        );
        ranges.push({ start: pos, end: alignedEnd });
        pos = alignedEnd;
      }
      return ranges;
    }, [virtualRange.endIndex, virtualRange.startIndex]);

    const blameColumn = useMemo(() => {
      if (!showBlameColumn) return null;
      const rows = [];
      for (let idx = virtualRange.startIndex; idx < virtualRange.endIndex; idx += 1) {
        const cell = renderBlameCell(idx + 1, blameEntries?.[idx] ?? null, wrapLines);
        rows.push(wrapLines ? (
          <div key={idx} style={{ height: offsets ? offsets[idx + 1] - offsets[idx] : rowHeight }} className="flex items-start">
            {cell}
          </div>
        ) : cell);
      }
      return rows;
    }, [blameEntries, offsets, renderBlameCell, rowHeight, showBlameColumn, virtualRange.endIndex, virtualRange.startIndex, wrapLines]);

    const highlightStart = highlightLines?.start ?? 0;
    const highlightEnd = highlightLines?.end ?? 0;

    const bandStyle = (start: number, end: number) => {
      const first = Math.max(1, Math.min(start, codeLines.length)) - 1;
      const last = Math.max(first + 1, Math.min(end, codeLines.length));
      const top = offsets?.[first] ?? first * rowHeight;
      return {
        transform: `translateY(${top}px)`,
        height: (offsets?.[last] ?? last * rowHeight) - top,
      };
    };
    const highlightBandStyle = highlightLines ? bandStyle(highlightStart, highlightEnd) : null;
    const activeLineBandStyle = cursorPos ? bandStyle(cursorPos.line, cursorPos.line) : null;

    const scopeGuideStyle = useMemo(() => {
      if (wrapLines || !activeScopeGuide) return null;
      const spanLines = activeScopeGuide.endLine - activeScopeGuide.startLine - 1;
      if (spanLines <= 0) return null;
      return {
        left: `calc(12px + ${activeScopeGuide.col}ch)`,
        transform: `translate3d(0, ${activeScopeGuide.startLine * rowHeight}px, 0)`,
        height: `${spanLines * rowHeight}px`,
      };
    }, [activeScopeGuide, rowHeight, wrapLines]);

    // Cache wrapped heights across edits. Typing in one line should not
    // force layout reads for every other line in a large file.
    const wrapLayout = useRef<{
      width: number; rowHeight: number; lines: readonly string[]; offsets: number[];
    } | null>(null);
    useLayoutEffect(() => {
      const root = codeSelectionRef.current;
      if (!wrapLines || !root) {
        wrapLayout.current = null;
        setWrappedOffsets(null);
        return;
      }
      const measure = (force: boolean) => {
        const width = root.clientWidth;
        if (!width) return;
        const prev = wrapLayout.current;
        const reuse = !force && prev && prev.width === width && prev.rowHeight === rowHeight;
        const next = [0];
        for (let i = 0; i < codeLines.length; i++) {
          const height = reuse && prev.lines[i] === codeLines[i]
            ? prev.offsets[i + 1] - prev.offsets[i]
            : editorLineElement(root, i, CODE_CHUNK_SIZE, true)?.offsetHeight ?? rowHeight;
          next.push(next[i] + Math.max(rowHeight, height));
        }
        wrapLayout.current = { width, rowHeight, lines: codeLines, offsets: next };
        setWrappedOffsets((old) =>
          old && old.length === next.length && old.every((n, i) => n === next[i]) ? old : next,
        );
      };
      measure(false);
      const resize = () => measure(true);
      const observer = new ResizeObserver(([entry]) => {
        const layout = wrapLayout.current;
        if (!layout || layout.width !== root.clientWidth || layout.offsets.at(-1) !== entry.contentRect.height) resize();
      });
      observer.observe(root);
      document.fonts?.addEventListener("loadingdone", resize);
      return () => {
        observer.disconnect();
        document.fonts?.removeEventListener("loadingdone", resize);
      };
    }, [codeLines, codeSelectionRef, rowHeight, wrapLines]);

    const stageMinWidthStyle = useMemo(() => {
      if (wrapLines) return undefined;
      const chars = Math.max(maxLineChars + 4, 40);
      return virtualRange.virtualized || editable
        ? { minWidth: `calc(${chars}ch + 48px)` }
        : undefined;
    }, [editable, maxLineChars, virtualRange.virtualized, wrapLines]);

    const resolveEditorOffsetAtPoint = useCallback(
      (clientX: number, clientY: number, limits: DragSelectionEdgeLimits): number | null => {
        const container = codeContainerRef.current;
        const pre = codeSelectionRef.current;
        const stage = stageRef.current;
        if (!container || !pre || !stage) return null;

        if (limits.atTopLimit && limits.atLeftLimit) return 0;
        if (limits.atBottomLimit && limits.atRightLimit) return rawText.length;

        const caret = caretOffsetAt(clientX, clientY);
        if (caret && !limits.atLeftLimit && !limits.atRightLimit) {
          const lineEl = (
            caret.node instanceof Element ? caret.node : caret.node.parentElement
          )?.closest<HTMLElement>("[data-code-line]");
          if (lineEl && pre.contains(lineEl)) {
            const lineNo = Number(lineEl.dataset.codeLine);
            const col = plainOffsetInElement(lineEl, caret.node, caret.offset);
            if (lineNo > 0 && col !== null) {
              return lineColToOffset(lineStarts, rawText.length, lineNo, col);
            }
          }
        }

        // Resolve target line via mounted DOM lines first, then virtualized stage geometry.
        const lineEl = findLineElementAtY(pre, "[data-code-line]", clientY);
        let lineNo = lineEl ? Number(lineEl.dataset.codeLine) : 0;
        if (!(lineNo > 0) && !wrapLines && rowHeight > 0) {
          const stageTop = stage.getBoundingClientRect().top;
          lineNo = Math.max(
            1,
            Math.min(codeLines.length, Math.floor((clientY - stageTop) / rowHeight) + 1),
          );
        }
        if (!(lineNo > 0) || lineNo > codeLines.length) return null;
        const lineText = codeLines[lineNo - 1] ?? "";
        if (limits.atLeftLimit) {
          return lineColToOffset(lineStarts, rawText.length, lineNo, 0);
        }
        if (limits.atRightLimit) {
          return lineColToOffset(lineStarts, rawText.length, lineNo, lineText.length);
        }
        const refLeft = lineEl ? lineEl.getBoundingClientRect().left : stage.getBoundingClientRect().left + 12;
        const col = clientX <= refLeft + 4 ? 0 : lineText.length;
        return lineColToOffset(lineStarts, rawText.length, lineNo, col);
      },
      [codeContainerRef, codeLines, codeSelectionRef, lineStarts, rawText.length, rowHeight, wrapLines],
    );

    const handleTextareaMouseDown = useCallback(
      (event: ReactMouseEvent<HTMLTextAreaElement>) => {
        scheduleTextareaSelectionSync();
        const ta = event.currentTarget;
        const container = codeContainerRef.current;
        dragScrollCleanupRef.current?.();
        dragScrollCleanupRef.current = startDragSelectionAutoScroll(event, {
          hScroller: wrapLines ? null : container,
          vScroller: container,
          selectionScope: container,
          textareaAdapter: {
            textarea: ta,
            resolveOffsetAtPoint: resolveEditorOffsetAtPoint,
            onSelectionSync: syncTextareaSelection,
          },
        });
      },
      [
        codeContainerRef,
        resolveEditorOffsetAtPoint,
        scheduleTextareaSelectionSync,
        syncTextareaSelection,
        wrapLines,
      ],
    );

    const handleContainerMouseDown = useCallback(
      (event: ReactMouseEvent) => {
        onSelectAllClear?.();
        onCodeMouseDown(event);
        if (!editable && event.button === 0 && !(IS_MAC ? event.metaKey : event.ctrlKey)) {
          const container = codeContainerRef.current;
          dragScrollCleanupRef.current?.();
          dragScrollCleanupRef.current = startDragSelectionAutoScroll(event, {
            hScroller: wrapLines ? null : container,
            vScroller: container,
            selectionScope: container,
          });
          // Immediately reflect the new click point on mousedown so old highlights vanish without waiting for mouseup.
          const caret = caretOffsetAt(event.clientX, event.clientY);
          const lineEl = caret
            ? (caret.node instanceof Element ? caret.node : caret.node.parentElement)?.closest<HTMLElement>(
                "[data-code-line]",
              )
            : null;
          if (caret && lineEl && container?.contains(lineEl)) {
            const lineNo = Number(lineEl.dataset.codeLine);
            const col = plainOffsetInElement(lineEl, caret.node, caret.offset);
            if (lineNo > 0 && col !== null) {
              const off = lineColToOffset(lineStarts, rawText.length, lineNo, col);
              setCaretState({ start: off, end: off, active: true });
              return;
            }
          }
          setCaretState(null);
        }
      },
      [codeContainerRef, editable, lineStarts, onCodeMouseDown, onSelectAllClear, rawText.length, wrapLines],
    );

    const handleContainerMouseUp = useCallback(
      (event: ReactMouseEvent) => {
        if (!editable && event.button === 0 && !(IS_MAC ? event.metaKey : event.ctrlKey)) {
          syncReadOnlyCaretFromPoint(event.clientX, event.clientY);
        }
      },
      [editable, syncReadOnlyCaretFromPoint],
    );

    const handleContainerDoubleClick = useCallback(() => {
      if (!editable) {
        requestAnimationFrame(() => syncReadOnlySelectionFromDom());
      } else {
        scheduleTextareaSelectionSync();
      }
    }, [editable, scheduleTextareaSelectionSync, syncReadOnlySelectionFromDom]);

    const handleContainerKeyUp = useCallback(() => {
      if (!editable) {
        syncReadOnlySelectionFromDom();
      }
    }, [editable, syncReadOnlySelectionFromDom]);

    const renameValid = renameState ? isValidIdentifierName(renameState.value.trim()) : false;
    const renameScopeLabel =
      renameState?.analysis.scopeKind === "local"
        ? msg("当前作用域")
        : renameState?.analysis.scopeKind === "member"
          ? msg("成员作用域")
          : msg("当前文件");

    return (
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas">
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
            {stickyScopes.length > 0 && (
              <div
                data-sticky-scroll="true"
                className="code-sticky-scroll code-sticky-scroll-overlay border-b border-line bg-canvas/95 backdrop-blur-xs"
              >
                {stickyScopes.map((scope) => (
                  <button
                    key={scope.line}
                    type="button"
                    onClick={() => scrollToLine(scope.line)}
                    title={msg("跳转到第 {line} 行", { line: scope.line })}
                    className="flex h-[20px] w-full items-center gap-2 px-2 text-left font-mono text-code-sm text-muted transition-colors hover:bg-hover hover:text-ink"
                  >
                    <span className={`${gutterWidthClass} shrink-0 pr-2 text-right tabular-nums text-subtle`}>
                      {scope.line}
                    </span>
                    <span
                      style={{ paddingLeft: `${Math.min(scope.indent, 16) * 4}px` }}
                      className="min-w-0 flex-1 truncate text-ink/90"
                    >
                      {scope.text}
                    </span>
                  </button>
                ))}
              </div>
            )}

            <div
              ref={codeContainerRef}
              tabIndex={editable ? undefined : -1}
              onMouseMove={onCodeMouseMove}
              onMouseDown={handleContainerMouseDown}
              onMouseUp={handleContainerMouseUp}
              onDoubleClick={handleContainerDoubleClick}
              onKeyUp={handleContainerKeyUp}
              onClick={onCodeClick}
              onCopy={onCodeCopy}
              onContextMenu={onCodeContextMenu}
              onMouseLeave={onCodeMouseLeave}
              onScroll={onCodeScroll}
              className={`code-viewer ${highlightContainerClassName} min-h-0 flex-1 outline-none ${
                wrapLines ? "overflow-y-auto" : "overflow-auto"
              } bg-canvas py-2 font-mono text-code`}
            >
              <div className={wrapLines ? "flex min-w-0 items-stretch" : "flex min-w-full w-max items-stretch"}>
                <div className="code-viewer-sticky-gutter sticky left-0 z-10 flex shrink-0 select-none bg-canvas">
                  {showBlameColumn && (
                    <div data-blame-gutter="true" className="w-[168px] shrink-0">
                      {virtualRange.topSpacerPx > 0 && (
                        <div aria-hidden="true" style={{ height: virtualRange.topSpacerPx }} />
                      )}
                      {blameColumn}
                      {virtualRange.bottomSpacerPx > 0 && (
                        <div aria-hidden="true" style={{ height: virtualRange.bottomSpacerPx }} />
                      )}
                    </div>
                  )}
                  <div
                    data-gutter="true"
                    className={`${gutterWidthClass} relative shrink-0 border-r border-line/40`}
                  >
                    {activeLineBandStyle && (
                      <div
                        aria-hidden="true"
                        style={activeLineBandStyle}
                        className="code-active-line-band pointer-events-none absolute inset-x-0 top-0 bg-[var(--code-active-line)]"
                      />
                    )}
                    {virtualRange.topSpacerPx > 0 && (
                      <div aria-hidden="true" style={{ height: virtualRange.topSpacerPx }} />
                    )}
                    {chunkRanges.map((chunk) => (
                      <MemoGutterChunk
                        key={chunk.start}
                        chunkStart={chunk.start}
                        chunkEnd={chunk.end}
                        highlightStart={highlightStart}
                        highlightEnd={highlightEnd}
                        activeLine={cursorPos?.line ?? 0}
                        offsets={offsets}
                        onSelectLine={handleGutterSelectLine}
                      />
                    ))}
                    {virtualRange.bottomSpacerPx > 0 && (
                      <div aria-hidden="true" style={{ height: virtualRange.bottomSpacerPx }} />
                    )}
                    {active && gutterDiffModel && (
                      <FileChangeGutter
                        key={fileKey}
                        markers={gutterDiffModel.markers}
                        offsets={offsets}
                        rowHeight={rowHeight}
                        startIndex={virtualRange.startIndex}
                        endIndex={virtualRange.endIndex}
                        language={language}
                        containerRef={codeContainerRef}
                        onRevert={editable ? onRevertGutterHunk : undefined}
                        onOpenFileDiff={onOpenFileDiff}
                      />
                    )}
                  </div>
                </div>

                <div ref={stageRef} className="code-editor-stage relative min-w-0 flex-1">
                  {activeLineBandStyle && (
                    <div
                      aria-hidden="true"
                      style={activeLineBandStyle}
                      className="code-active-line-band pointer-events-none absolute inset-x-0 top-0 z-0 bg-[var(--code-active-line)]"
                    />
                  )}
                  {highlightBandStyle && (
                    <div
                      key={highlightLines?.seq}
                      aria-hidden="true"
                      style={highlightBandStyle}
                      className={`pointer-events-none absolute inset-x-0 top-0 z-0 bg-blue-soft/65 shadow-[inset_2px_0_0_var(--blue)]${
                        highlightLines?.flash ? " code-jump-target-flash" : ""
                      }`}
                    />
                  )}
                  {scopeGuideStyle && (
                    <div
                      aria-hidden="true"
                      style={scopeGuideStyle}
                      className="code-scope-guide pointer-events-none absolute top-0 z-[2] w-px"
                    />
                  )}
                  {virtualRange.topSpacerPx > 0 && (
                    <div aria-hidden="true" style={{ height: virtualRange.topSpacerPx }} />
                  )}
                  <pre
                    ref={codeSelectionRef}
                    style={stageMinWidthStyle}
                    className={`relative z-[2] m-0 select-text pl-3 pr-4 font-mono text-code text-ink ${wrapLines
                      ? "code-viewer-wrapped whitespace-pre-wrap [overflow-wrap:anywhere]"
                      : "code-viewer-pre whitespace-pre"}`}
                  >
                    {chunkRanges.map((chunk) => (
                      <MemoCodeChunk
                        key={chunk.start}
                        chunkStart={chunk.start}
                        chunkEnd={chunk.end}
                        totalSliceEnd={virtualRange.endIndex}
                        wrapped={wrapLines}
                        lines={codeLines}
                        fullHighlightedLines={fullHighlightedLines}
                        viewportHighlightSlice={viewportHighlightSlice}
                      />
                    ))}
                  </pre>
                  {active && (bracketMatch || findHighlights || (symbolAnalysis && symbolAnalysis.occurrences.length > 1)) && (
                    <CodeEditorHighlights
                      codeSelectionRef={codeSelectionRef}
                      codeLines={codeLines}
                      rowHeight={rowHeight}
                      offsets={offsets}
                      wrapLines={wrapLines}
                      chunkSize={CODE_CHUNK_SIZE}
                      startIndex={virtualRange.startIndex}
                      endIndex={virtualRange.endIndex}
                      fullHighlightedLines={fullHighlightedLines}
                      viewportHighlightSlice={viewportHighlightSlice}
                      findHighlights={findHighlights}
                      analysis={symbolAnalysis}
                      bracket={bracketMatch}
                      hasSelection={Boolean(selectionRange)}
                    />
                  )}
                  {virtualRange.bottomSpacerPx > 0 && (
                    <div aria-hidden="true" style={{ height: virtualRange.bottomSpacerPx }} />
                  )}
                  {editable && (
                    <textarea
                      ref={textareaRef}
                      value={rawText}
                      onChange={handleTextareaChange}
                      onKeyDown={handleTextareaKeyDown}
                      onCopy={handleTextareaCopy}
                      onCut={handleTextareaCut}
                      onSelect={syncTextareaSelection}
                      onKeyUp={handleTextareaKeyUp}
                      onMouseDown={handleTextareaMouseDown}
                      onMouseUp={syncTextareaSelection}
                      onFocus={syncTextareaSelection}
                      onScroll={(e) => {
                        const ta = e.currentTarget;
                        if (ta.scrollTop !== 0) ta.scrollTop = 0;
                        if (ta.scrollLeft !== 0) ta.scrollLeft = 0;
                      }}
                      onCompositionStart={imeGuard.onCompositionStart}
                      onCompositionEnd={imeGuard.onCompositionEnd}
                      spellCheck={false}
                      autoCapitalize="off"
                      autoCorrect="off"
                      autoComplete="off"
                      wrap={wrapLines ? "soft" : "off"}
                      aria-label={msg("编辑代码")}
                      style={stageMinWidthStyle}
                      className={`code-editor-textarea absolute inset-0 z-[3] m-0 h-full w-full resize-none overflow-hidden border-0 bg-transparent py-0 pl-3 pr-4 font-mono text-code text-transparent caret-[var(--ink-strong)] outline-none ${wrapLines
                        ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre"}`}
                    />
                  )}
                </div>
              </div>
            </div>
          </div>

          <OverviewRuler
            reserveSpace
            totalLines={codeLines.length}
            symbolReadLines={rulerData.symbolReadLines}
            symbolWriteLines={rulerData.symbolWriteLines}
            findMatchLines={findMatchLines}
            activeFindLine={activeFindLine === undefined ? null : activeFindLine + 1}
            diffAddLines={gutterDiffModel?.addLines}
            diffModifyLines={gutterDiffModel?.modifyLines}
            diffDeleteLines={gutterDiffModel?.deleteLines}
            cursorLine={cursorPos?.line ?? null}
            scrollContainerRef={codeContainerRef}
            syncKey={`${fileKey}:${wrapLines ? 1 : 0}:${rowHeight}`}
            onJumpToLine={scrollToLine}
          />
        </div>

        {/* Inline F2 / Shift+F6 Scoped Rename Popover */}
        {renameState &&
          typeof document !== "undefined" &&
          createPortal(
            <div
              ref={renamePopoverRef}
              role="dialog"
              aria-label={msg("重命名符号")}
              style={{ left: renameState.left, top: renameState.top }}
              className="popover-panel fixed z-50 flex w-[264px] flex-col gap-1.5 p-2.5"
            >
              <div className="flex items-center justify-between gap-2 text-ui-xs text-muted">
                <span>
                  {msg("重命名（{scope} · {count} 处）", {
                    scope: renameScopeLabel,
                    count: renameState.analysis.occurrences.length,
                  })}
                </span>
                <span className="font-mono text-[10px] text-subtle">Enter / Esc</span>
              </div>
              <input
                ref={renameInputRef}
                type="text"
                value={renameState.value}
                onChange={(e) => setRenameState((prev) => (prev ? { ...prev, value: e.target.value } : null))}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    e.stopPropagation();
                    commitScopedRename();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    setRenameState(null);
                    textareaRef.current?.focus({ preventScroll: true });
                  }
                }}
                aria-label={msg("新符号名称")}
                spellCheck={false}
                className={`h-7 w-full rounded-md border bg-canvas px-2 font-mono text-code text-ink outline-none ${
                  renameValid ? "border-blue/70 focus:border-blue" : "border-danger/70 focus:border-danger"
                }`}
              />
              {!renameValid && (
                <div className="text-[11px] text-danger">{msg("请输入合法的标识符名称")}</div>
              )}
            </div>,
            document.body,
          )}
      </div>
    );
  }),
);
