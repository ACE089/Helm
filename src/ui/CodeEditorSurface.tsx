import {
  Fragment,
  memo,
  useCallback,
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
import type { BlameLineEntry } from "./file-blame";
import { caretOffsetAt, plainOffsetInElement, textRangeInElement } from "./file-navigation";
import {
  buildLineStarts,
  findActiveScopeGuide,
  findMatchingBracket,
  findVisibleWordOccurrences,
  jumpToMatchingBracket,
  lineColToOffset,
  offsetToLineCol,
  type ActiveScopeGuide,
  type BracketMatch,
  type SelectionRange,
} from "./code-editor-decorations";
import {
  EditorHistory,
  applyAutoPairInput,
  applyDeleteLines,
  applyDuplicateLines,
  applyMoveLines,
  applyPairBackspace,
  applySmartEnter,
  applyTabIndent,
  applyToggleLineComment,
  detectIndentStyle,
  type EditResult,
  type IndentStyle,
} from "./code-editor-engine";
import { isImeComposing, useImeGuard } from "./ime";
import { msg } from "../locale";

export const CODE_CHUNK_SIZE = 32;
export const CODE_VIRTUAL_THRESHOLD = 200;
export const CODE_VIRTUAL_OVERSCAN = 64;
export const CODE_VIRTUAL_STEP = 32;
export const CODE_VIRTUAL_SSR_COUNT = 120;
const WRAP_CHUNK_SIZE = 50;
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
  codeSelectionRef: RefObject<HTMLDivElement | HTMLPreElement | null>;
  onSelectLine?: (line: number) => void;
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
// Owned CSS Custom Highlight Registry for zero-DOM-mutation IDEA highlights
// ---------------------------------------------------------------------------

type HighlightRegistryLike = {
  set(name: string, value: unknown): void;
  delete(name: string): void;
};

const EDITOR_HIGHLIGHT_NAMES = [
  "helm-bracket-match",
  "helm-bracket-mismatch",
  "helm-word-match",
  "helm-word-match-active",
] as const;

type EditorHighlightName = (typeof EDITOR_HIGHLIGHT_NAMES)[number];

let activeHighlightOwner: symbol | null = null;

function getHighlightRegistry(): HighlightRegistryLike | null {
  if (typeof CSS === "undefined") return null;
  const registry = (CSS as unknown as { highlights?: HighlightRegistryLike }).highlights;
  const Ctor = (globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  return registry && Ctor ? registry : null;
}

function setEditorHighlight(owner: symbol, name: EditorHighlightName, ranges: Range[]): void {
  const registry = getHighlightRegistry();
  if (!registry) return;
  activeHighlightOwner = owner;
  if (ranges.length === 0) {
    registry.delete(name);
    return;
  }
  const Ctor = (globalThis as unknown as { Highlight: new (...ranges: Range[]) => unknown }).Highlight;
  registry.set(name, new Ctor(...ranges));
}

function clearAllEditorHighlights(owner: symbol): void {
  if (activeHighlightOwner !== null && activeHighlightOwner !== owner) return;
  const registry = getHighlightRegistry();
  if (!registry) return;
  for (const name of EDITOR_HIGHLIGHT_NAMES) {
    registry.delete(name);
  }
  if (activeHighlightOwner === owner) {
    activeHighlightOwner = null;
  }
}

// ---------------------------------------------------------------------------
// Memoized 32-line Virtual Chunks (eliminates full-viewport React reconciliation on scroll)
// ---------------------------------------------------------------------------

interface MemoCodeChunkProps {
  chunkStart: number;
  chunkEnd: number;
  totalSliceEnd: number;
  lines: readonly string[];
  fullHighlightedLines: readonly string[] | null;
  viewportHighlightSlice: ReadonlyMap<number, string> | null;
}

const MemoCodeChunk = memo(
  function MemoCodeChunk({
    chunkStart,
    chunkEnd,
    totalSliceEnd,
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
      const trailingNewline = !isLastInSlice ? "\n" : line.length === 0 ? "\n" : null;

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
    return <>{spans}</>;
  },
  (prev, next) => {
    if (
      prev.chunkStart !== next.chunkStart ||
      prev.chunkEnd !== next.chunkEnd ||
      (prev.chunkEnd === prev.totalSliceEnd) !== (next.chunkEnd === next.totalSliceEnd)
    ) {
      return false;
    }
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
  onSelectLine?: (line: number) => void;
}

const MemoGutterChunk = memo(
  function MemoGutterChunk({
    chunkStart,
    chunkEnd,
    highlightStart,
    highlightEnd,
    onSelectLine,
  }: MemoGutterChunkProps) {
    const rows = [];
    for (let idx = chunkStart; idx < chunkEnd; idx += 1) {
      const lineNumber = idx + 1;
      const isHighlighted =
        highlightStart > 0 && lineNumber >= highlightStart && lineNumber <= highlightEnd;
      rows.push(
        <button
          key={idx}
          type="button"
          data-line-number={lineNumber}
          onClick={() => onSelectLine?.(lineNumber)}
          title={msg("第 {line} 行", { line: lineNumber })}
          className={`code-viewer-gutter-row relative z-[1] block w-full select-none px-2 text-right text-code-sm transition-colors hover:text-ink ${
            isHighlighted
              ? "bg-blue-soft/40 font-medium text-blue"
              : "bg-transparent text-subtle"
          }`}
        >
          {lineNumber}
        </button>,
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
      onSelectLine,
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
    const imeGuard = useImeGuard();
    const highlightOwnerRef = useRef<symbol>(Symbol("code-editor-decorations"));
    const historyRef = useRef<EditorHistory>(new EditorHistory());
    const lastHistoryKeyRef = useRef<string>("");
    const pendingSelectionRef = useRef<{ start: number; end: number; scroll?: boolean } | null>(null);

    const indentStyle = useMemo(
      () => detectIndentStyle(rawText, language),
      [language, rawText],
    );

    const lineStarts = useMemo(() => buildLineStarts(rawText), [rawText]);

    // Caret / selection state drives IDEA decorations (active line, matching brackets, scope guide, word occurrences).
    const [caretState, setCaretState] = useState<{
      start: number;
      end: number;
      active: boolean;
    } | null>(null);

    // Per-file history survives saves, tab switches, and preview unmount/remount; only an external
    // content replacement (disk reload/discard) resets the undo baseline.
    useLayoutEffect(() => {
      const result = syncEditorHistoryForFile(
        historyRef.current,
        lastHistoryKeyRef.current || null,
        fileKey,
        rawText,
        {
          start: textareaRef.current?.selectionStart ?? 0,
          end: textareaRef.current?.selectionEnd ?? 0,
        },
      );
      lastHistoryKeyRef.current = fileKey;
      if (!result.switchedFile) return;
      historyRef.current = result.history;
      if (result.selection) {
        pendingSelectionRef.current = { ...result.selection, scroll: false };
      } else {
        setCaretState(null);
      }
    }, [fileKey, rawText]);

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
        scrollOffsetIntoView(clampedEnd, lineStarts);
      }
    });

    const scrollOffsetIntoView = useCallback(
      (offset: number, starts: Int32Array = lineStarts) => {
        const container = codeContainerRef.current;
        if (!container || wrapLines) return;
        const { line, col } = offsetToLineCol(starts, offset);
        const paddingTop = 8;
        const caretTop = paddingTop + (line - 1) * rowHeight;
        const caretBottom = caretTop + rowHeight;
        const marginY = rowHeight * 2;
        if (caretTop < container.scrollTop + marginY) {
          container.scrollTop = Math.max(0, caretTop - marginY);
        } else if (caretBottom > container.scrollTop + container.clientHeight - marginY) {
          container.scrollTop = Math.max(0, caretBottom - container.clientHeight + marginY);
        }

        // Gentle horizontal reveal using approximate character width.
        const approxCharW = 8.4;
        const gutterOffset = showBlameColumn ? 220 : 56;
        const caretX = 12 + col * approxCharW;
        const visibleW = Math.max(120, container.clientWidth - gutterOffset);
        if (caretX < container.scrollLeft + 24) {
          container.scrollLeft = Math.max(0, caretX - 48);
        } else if (caretX > container.scrollLeft + visibleW - 36) {
          container.scrollLeft = Math.max(0, caretX - visibleW + 72);
        }
      },
      [codeContainerRef, lineStarts, rowHeight, showBlameColumn, wrapLines],
    );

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
      [caretState, commitEdit, scrollOffsetIntoView],
    );

    // Compute cursor line/col, selection range, bracket match, active scope guide, and viewport word occurrences.
    const cursorPos = useMemo(() => {
      if (!caretState) return null;
      return offsetToLineCol(lineStarts, caretState.end);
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

    const bracketMatch = useMemo<BracketMatch | null>(() => {
      if (!active || !caretState || caretState.start !== caretState.end) return null;
      return findMatchingBracket(rawText, caretState.end, language);
    }, [active, caretState, language, rawText]);

    const activeScopeGuide = useMemo<ActiveScopeGuide | null>(() => {
      if (!active || !caretState || wrapLines) return null;
      return findActiveScopeGuide(rawText, codeLines, caretState.end, language, bracketMatch);
    }, [active, bracketMatch, caretState, codeLines, language, rawText, wrapLines]);

    // Paint bracket highlights & word occurrences via zero-DOM-mutation CSS Custom Highlight API!
    useEffect(() => {
      const owner = highlightOwnerRef.current;
      if (!active || !caretState || !cursorPos) {
        clearAllEditorHighlights(owner);
        return;
      }
      const container = codeContainerRef.current;
      if (!container) return;

      const mountedLines = new Map<number, HTMLElement>();
      const nodes = container.querySelectorAll<HTMLElement>("[data-code-line]");
      for (let i = 0; i < nodes.length; i += 1) {
        const el = nodes[i];
        const lineNo = Number(el.dataset.codeLine);
        if (lineNo > 0) mountedLines.set(lineNo, el);
      }

      // 1. Bracket match / mismatch highlights (`{}`, `()`, `[]`, `「」`, `『』`, `（）`, `【】`, `《》`, balanced `<>`)
      const matchedRanges: Range[] = [];
      const mismatchRanges: Range[] = [];
      if (bracketMatch) {
        const addBracketRange = (line: number, col: number, target: Range[]) => {
          const lineEl = mountedLines.get(line);
          if (!lineEl) return;
          const r = textRangeInElement(lineEl, col, col + 1);
          if (r) target.push(r);
        };
        if (bracketMatch.matched && bracketMatch.close) {
          addBracketRange(bracketMatch.open.line, bracketMatch.open.col, matchedRanges);
          addBracketRange(bracketMatch.close.line, bracketMatch.close.col, matchedRanges);
        } else {
          addBracketRange(
            bracketMatch.cursorBracket.line,
            bracketMatch.cursorBracket.col,
            mismatchRanges,
          );
        }
      }
      setEditorHighlight(owner, "helm-bracket-match", matchedRanges);
      setEditorHighlight(owner, "helm-bracket-mismatch", mismatchRanges);

      // 2. Same-identifier / word occurrence highlights in visible viewport
      const visStart = wrapLines ? 1 : virtualRange.startIndex + 1;
      const visEnd = wrapLines ? codeLines.length : virtualRange.endIndex;
      const occurrences = findVisibleWordOccurrences(
        codeLines,
        cursorPos.line,
        cursorPos.col,
        selectionRange,
        visStart,
        visEnd,
      );
      const wordRanges: Range[] = [];
      const wordActiveRanges: Range[] = [];
      for (let i = 0; i < occurrences.length; i += 1) {
        const occ = occurrences[i];
        const lineEl = mountedLines.get(occ.line);
        if (!lineEl) continue;
        const r = textRangeInElement(lineEl, occ.start, occ.end);
        if (!r) continue;
        if (occ.isActive) wordActiveRanges.push(r);
        else wordRanges.push(r);
      }
      setEditorHighlight(owner, "helm-word-match", wordRanges);
      setEditorHighlight(owner, "helm-word-match-active", wordActiveRanges);

      return () => {
        clearAllEditorHighlights(owner);
      };
    }, [
      active,
      bracketMatch,
      caretState,
      codeContainerRef,
      codeLines,
      cursorPos,
      selectionRange,
      virtualRange.endIndex,
      virtualRange.startIndex,
      wrapLines,
    ]);

    useEffect(() => {
      const owner = highlightOwnerRef.current;
      return () => clearAllEditorHighlights(owner);
    }, []);

    // Track read-only caret/selection clicks so IDEA bracket/scope/word highlights work on read-only files too!
    const syncReadOnlyCaretFromPoint = useCallback(
      (clientX: number, clientY: number) => {
        if (editable) return;
        const container = codeContainerRef.current;
        if (!container) return;
        const sel = typeof window !== "undefined" ? window.getSelection() : null;
        if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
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
          if (startEl && endEl && container.contains(startEl) && container.contains(endEl)) {
            const sLine = Number(startEl.dataset.codeLine);
            const eLine = Number(endEl.dataset.codeLine);
            const sCol = plainOffsetInElement(startEl, range.startContainer, range.startOffset);
            const eCol = plainOffsetInElement(endEl, range.endContainer, range.endOffset);
            if (sLine > 0 && eLine > 0 && sCol !== null && eCol !== null) {
              const sOff = lineColToOffset(lineStarts, rawText.length, sLine, sCol);
              const eOff = lineColToOffset(lineStarts, rawText.length, eLine, eCol);
              setCaretState({ start: sOff, end: eOff, active: true });
              return;
            }
          }
        }
        const caret = caretOffsetAt(clientX, clientY);
        if (!caret) return;
        const lineEl = (
          caret.node instanceof Element ? caret.node : caret.node.parentElement
        )?.closest<HTMLElement>("[data-code-line]");
        if (!lineEl || !container.contains(lineEl)) return;
        const lineNo = Number(lineEl.dataset.codeLine);
        const col = plainOffsetInElement(lineEl, caret.node, caret.offset);
        if (lineNo > 0 && col !== null) {
          const off = lineColToOffset(lineStarts, rawText.length, lineNo, col);
          setCaretState({ start: off, end: off, active: true });
        }
      },
      [codeContainerRef, editable, lineStarts, rawText.length],
    );

    const syncTextareaSelection = useCallback(() => {
      const ta = textareaRef.current;
      if (!ta) return;
      const start = ta.selectionStart;
      const end = ta.selectionEnd;
      setCaretState((prev) =>
        prev && prev.start === start && prev.end === end && prev.active
          ? prev
          : { start, end, active: true },
      );
    }, []);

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
          scrollOffsetIntoView(event.currentTarget.selectionEnd);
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
      [commitEdit, imeGuard, indentStyle, language, onSave, onTextChange, scrollOffsetIntoView],
    );

    const handleTextareaChange = useCallback(
      (event: React.ChangeEvent<HTMLTextAreaElement>) => {
        const ta = event.currentTarget;
        const nextText = ta.value;
        const selStart = ta.selectionStart;
        const selEnd = ta.selectionEnd;
        const nextStarts = buildLineStarts(nextText);
        historyRef.current.push({ text: nextText, selectionStart: selStart, selectionEnd: selEnd });
        setCaretState({ start: selStart, end: selEnd, active: true });
        onTextChange?.(nextText);
        scrollOffsetIntoView(selEnd, nextStarts);
      },
      [onTextChange, scrollOffsetIntoView],
    );

    // Chunk boundaries aligned to CODE_CHUNK_SIZE so scrolling only mounts/unmounts edge chunks.
    const chunkRanges = useMemo(() => {
      if (wrapLines) return [];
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
    }, [virtualRange.endIndex, virtualRange.startIndex, wrapLines]);

    const blameColumn = useMemo(() => {
      if (wrapLines || !showBlameColumn) return null;
      const rows = [];
      for (let idx = virtualRange.startIndex; idx < virtualRange.endIndex; idx += 1) {
        rows.push(renderBlameCell(idx + 1, blameEntries?.[idx] ?? null, false));
      }
      return rows;
    }, [blameEntries, renderBlameCell, showBlameColumn, virtualRange.endIndex, virtualRange.startIndex, wrapLines]);

    const highlightStart = highlightLines?.start ?? 0;
    const highlightEnd = highlightLines?.end ?? 0;

    const highlightBandStyle = useMemo(() => {
      if (wrapLines || !highlightLines || codeLines.length === 0) return null;
      const start = Math.max(1, Math.min(highlightLines.start, codeLines.length));
      const end = Math.max(start, Math.min(highlightLines.end, codeLines.length));
      return {
        transform: `translate3d(0, ${(start - 1) * rowHeight}px, 0)`,
        height: `${(end - start + 1) * rowHeight}px`,
      };
    }, [codeLines.length, highlightLines, rowHeight, wrapLines]);

    const activeLineBandStyle = useMemo(() => {
      if (wrapLines || !cursorPos || codeLines.length === 0) return null;
      const line = Math.max(1, Math.min(codeLines.length, cursorPos.line));
      return {
        transform: `translate3d(0, ${(line - 1) * rowHeight}px, 0)`,
        height: `${rowHeight}px`,
      };
    }, [codeLines.length, cursorPos, rowHeight, wrapLines]);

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

    // Measure wrapped line heights in editable wrap mode so gutter line numbers stay aligned.
    const wrapStageRef = useRef<HTMLDivElement>(null);
    const [wrappedLineHeights, setWrappedLineHeights] = useState<number[] | null>(null);

    useLayoutEffect(() => {
      if (!wrapLines || !editable) {
        setWrappedLineHeights((prev) => (prev ? null : prev));
        return;
      }
      const stage = wrapStageRef.current;
      if (!stage) return;
      const measure = () => {
        const lineNodes = stage.querySelectorAll<HTMLElement>("[data-code-line]");
        if (lineNodes.length === 0) return;
        const heights: number[] = new Array(lineNodes.length);
        for (let i = 0; i < lineNodes.length; i += 1) {
          heights[i] = Math.max(rowHeight, lineNodes[i].getBoundingClientRect().height);
        }
        setWrappedLineHeights((prev) => {
          if (
            prev &&
            prev.length === heights.length &&
            prev.every((h, idx) => Math.abs(h - heights[idx]) < 0.5)
          ) {
            return prev;
          }
          return heights;
        });
      };
      measure();
      if (typeof ResizeObserver === "undefined") return;
      const ro = new ResizeObserver(measure);
      ro.observe(stage);
      return () => ro.disconnect();
    }, [codeLines, editable, rowHeight, wrapLines]);

    // Wrapped mode rendering (read-only flex rows OR editable wrapped overlay stage).
    const wrappedCodeRows = useMemo(() => {
      if (!wrapLines || editable) return null;
      const renderRow = (line: string, idx: number) => {
        const lineNumber = idx + 1;
        const isHighlighted =
          highlightLines !== null &&
          highlightLines !== undefined &&
          lineNumber >= highlightLines.start &&
          lineNumber <= highlightLines.end;
        const isActiveCursorLine = !isHighlighted && cursorPos?.line === lineNumber;
        const htmlLine = fullHighlightedLines
          ? fullHighlightedLines[idx]
          : viewportHighlightSlice?.get(idx);
        const blameEntry = blameEntries?.[idx] ?? null;

        return (
          <div
            key={idx}
            data-line-number={lineNumber}
            className={`flex min-h-[19px] items-stretch transition-colors ${
              isHighlighted
                ? `bg-blue-soft/65 shadow-[inset_2px_0_0_var(--blue)]${highlightLines?.flash ? " jump-flash" : ""}`
                : isActiveCursorLine
                  ? "bg-[var(--code-active-line)]"
                  : "hover:bg-hover/40"
            }`}
          >
            {showBlameColumn && renderBlameCell(lineNumber, blameEntry, true)}
            <button
              type="button"
              onClick={() => onSelectLine?.(lineNumber)}
              title={msg("第 {line} 行", { line: lineNumber })}
              className={`${gutterWidthClass} shrink-0 select-none border-r border-line/40 px-2 text-right text-code-sm transition-colors hover:text-ink ${
                isHighlighted
                  ? "bg-blue-soft/40 font-medium text-blue"
                  : isActiveCursorLine
                    ? "bg-canvas font-medium text-ink"
                    : "bg-canvas text-subtle"
              }`}
            >
              {lineNumber}
            </button>
            {htmlLine !== undefined ? (
              <span
                data-code-line={lineNumber}
                className="min-w-0 flex-1 select-text whitespace-pre-wrap pl-3 pr-4 text-ink [overflow-wrap:anywhere]"
                dangerouslySetInnerHTML={{
                  __html: htmlLine.length > 0 ? htmlLine : "\u200B",
                }}
              />
            ) : (
              <span
                data-code-line={lineNumber}
                className="min-w-0 flex-1 select-text whitespace-pre-wrap pl-3 pr-4 text-ink [overflow-wrap:anywhere]"
              >
                {line.length > 0 ? line : "\u200B"}
              </span>
            )}
          </div>
        );
      };

      if (codeLines.length <= CODE_VIRTUAL_THRESHOLD) {
        return codeLines.map((line, idx) => renderRow(line, idx));
      }

      const chunks = [];
      for (let start = 0; start < codeLines.length; start += WRAP_CHUNK_SIZE) {
        const end = Math.min(codeLines.length, start + WRAP_CHUNK_SIZE);
        const rows = [];
        for (let idx = start; idx < end; idx += 1) {
          rows.push(renderRow(codeLines[idx], idx));
        }
        chunks.push(
          <div key={start} className="code-wrap-chunk">
            {rows}
          </div>,
        );
      }
      return chunks;
    }, [
      blameEntries,
      codeLines,
      cursorPos?.line,
      editable,
      fullHighlightedLines,
      gutterWidthClass,
      highlightLines,
      onSelectLine,
      renderBlameCell,
      showBlameColumn,
      viewportHighlightSlice,
      wrapLines,
    ]);

    const stageMinWidthStyle = useMemo(() => {
      if (wrapLines) return undefined;
      const chars = Math.max(maxLineChars + 4, 40);
      return virtualRange.virtualized || editable
        ? { minWidth: `calc(${chars}ch + 48px)` }
        : undefined;
    }, [editable, maxLineChars, virtualRange.virtualized, wrapLines]);

    const handleContainerMouseUp = useCallback(
      (event: ReactMouseEvent) => {
        if (!editable) {
          syncReadOnlyCaretFromPoint(event.clientX, event.clientY);
        }
      },
      [editable, syncReadOnlyCaretFromPoint],
    );

    const handleContainerKeyUp = useCallback(() => {
      if (!editable) {
        const sel = typeof window !== "undefined" ? window.getSelection() : null;
        if (sel && sel.rangeCount > 0 && codeContainerRef.current?.contains(sel.anchorNode)) {
          const lineEl = (
            sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement
          )?.closest<HTMLElement>("[data-code-line]");
          if (lineEl) {
            const lineNo = Number(lineEl.dataset.codeLine);
            const col = plainOffsetInElement(lineEl, sel.anchorNode!, sel.anchorOffset);
            if (lineNo > 0 && col !== null) {
              const off = lineColToOffset(lineStarts, rawText.length, lineNo, col);
              setCaretState({ start: off, end: off, active: true });
            }
          }
        }
      }
    }, [codeContainerRef, editable, lineStarts, rawText.length]);

    return (
      <div
        ref={codeContainerRef}
        tabIndex={editable ? undefined : -1}
        onMouseMove={onCodeMouseMove}
        onMouseDown={(event) => {
          onSelectAllClear?.();
          onCodeMouseDown(event);
        }}
        onMouseUp={handleContainerMouseUp}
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
        {wrapLines && !editable ? (
          <div
            ref={(el) => {
              (codeSelectionRef as { current: HTMLDivElement | HTMLPreElement | null }).current = el;
            }}
            className="min-w-0 leading-[1.6]"
          >
            {wrappedCodeRows}
          </div>
        ) : wrapLines && editable ? (
          <div className="flex min-w-0 items-stretch">
            <div className="flex shrink-0 select-none bg-canvas">
              {showBlameColumn && (
                <div data-blame-gutter="true" className="w-[168px] shrink-0 bg-canvas">
                  {codeLines.map((_, idx) => (
                    <div
                      key={idx}
                      style={{ height: wrappedLineHeights?.[idx] ?? rowHeight }}
                      className="flex items-start"
                    >
                      {renderBlameCell(idx + 1, blameEntries?.[idx] ?? null, true)}
                    </div>
                  ))}
                </div>
              )}
              <div
                data-gutter="true"
                className={`${gutterWidthClass} shrink-0 border-r border-line/40 bg-canvas`}
              >
                {codeLines.map((_, idx) => {
                  const lineNumber = idx + 1;
                  const isHighlighted =
                    highlightLines !== null &&
                    highlightLines !== undefined &&
                    lineNumber >= highlightLines.start &&
                    lineNumber <= highlightLines.end;
                  const isActiveCursorLine = !isHighlighted && cursorPos?.line === lineNumber;
                  return (
                    <button
                      key={idx}
                      type="button"
                      data-line-number={lineNumber}
                      style={{ height: wrappedLineHeights?.[idx] ?? rowHeight }}
                      onClick={() => onSelectLine?.(lineNumber)}
                      title={msg("第 {line} 行", { line: lineNumber })}
                      className={`block w-full select-none px-2 text-right text-code-sm leading-[var(--code-line-height)] transition-colors hover:text-ink ${
                        isHighlighted
                          ? "bg-blue-soft/40 font-medium text-blue"
                          : isActiveCursorLine
                            ? "bg-[var(--code-active-line)] font-medium text-ink"
                            : "bg-canvas text-subtle"
                      }`}
                    >
                      {lineNumber}
                    </button>
                  );
                })}
              </div>
            </div>
            <div ref={wrapStageRef} className="relative min-w-0 flex-1">
              <div
                ref={(el) => {
                  (codeSelectionRef as { current: HTMLDivElement | HTMLPreElement | null }).current = el;
                }}
                className="relative z-[1] m-0 select-text whitespace-pre-wrap pl-3 pr-4 font-mono text-code leading-[var(--code-line-height)] text-ink [overflow-wrap:anywhere]"
              >
                {(() => {
                  const renderEditableWrapLine = (line: string, idx: number) => {
                    const lineNumber = idx + 1;
                    const htmlLine = fullHighlightedLines
                      ? fullHighlightedLines[idx]
                      : viewportHighlightSlice?.get(idx);
                    return (
                      <div
                        key={idx}
                        data-code-line={lineNumber}
                        className={
                          highlightLines && lineNumber >= highlightLines.start && lineNumber <= highlightLines.end
                            ? "bg-blue-soft/65"
                            : cursorPos?.line === lineNumber
                              ? "bg-[var(--code-active-line)]"
                              : undefined
                        }
                      >
                        {htmlLine !== undefined ? (
                          <span dangerouslySetInnerHTML={{ __html: htmlLine.length > 0 ? htmlLine : "\u200B" }} />
                        ) : (
                          <span>{line.length > 0 ? line : "\u200B"}</span>
                        )}
                      </div>
                    );
                  };
                  if (codeLines.length <= CODE_VIRTUAL_THRESHOLD) {
                    return codeLines.map((line, idx) => renderEditableWrapLine(line, idx));
                  }
                  const chunks = [];
                  for (let start = 0; start < codeLines.length; start += WRAP_CHUNK_SIZE) {
                    const end = Math.min(codeLines.length, start + WRAP_CHUNK_SIZE);
                    const rows = [];
                    for (let idx = start; idx < end; idx += 1) {
                      rows.push(renderEditableWrapLine(codeLines[idx], idx));
                    }
                    chunks.push(
                      <div key={start} className="code-wrap-chunk">
                        {rows}
                      </div>,
                    );
                  }
                  return chunks;
                })()}
              </div>
              <textarea
                ref={textareaRef}
                value={rawText}
                onChange={handleTextareaChange}
                onKeyDown={handleTextareaKeyDown}
                onSelect={syncTextareaSelection}
                onKeyUp={handleTextareaKeyUp}
                onMouseUp={syncTextareaSelection}
                onFocus={syncTextareaSelection}
                onCompositionStart={imeGuard.onCompositionStart}
                onCompositionEnd={imeGuard.onCompositionEnd}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                autoComplete="off"
                aria-label={msg("编辑代码")}
                className="code-editor-textarea absolute inset-0 z-[2] m-0 h-full w-full resize-none overflow-hidden whitespace-pre-wrap border-0 bg-transparent py-0 pl-3 pr-4 font-mono text-code text-transparent caret-[var(--ink-strong)] outline-none [overflow-wrap:anywhere]"
              />
            </div>
          </div>
        ) : (
          <div className="flex min-w-full w-max items-stretch">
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
                    className="pointer-events-none absolute inset-x-0 top-0 bg-[var(--code-active-line)]"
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
                    onSelectLine={onSelectLine}
                  />
                ))}
                {virtualRange.bottomSpacerPx > 0 && (
                  <div aria-hidden="true" style={{ height: virtualRange.bottomSpacerPx }} />
                )}
              </div>
            </div>

            <div className="code-editor-stage relative min-w-0 flex-1">
              {activeLineBandStyle && (
                <div
                  aria-hidden="true"
                  style={activeLineBandStyle}
                  className="pointer-events-none absolute inset-x-0 top-0 bg-[var(--code-active-line)]"
                />
              )}
              {highlightBandStyle && (
                <div
                  key={highlightLines?.seq}
                  aria-hidden="true"
                  style={highlightBandStyle}
                  className={`pointer-events-none absolute inset-x-0 top-0 bg-blue-soft/65 shadow-[inset_2px_0_0_var(--blue)]${
                    highlightLines?.flash ? " jump-flash" : ""
                  }`}
                />
              )}
              {scopeGuideStyle && (
                <div
                  aria-hidden="true"
                  style={scopeGuideStyle}
                  className="code-scope-guide pointer-events-none absolute top-0 z-[1] w-px"
                />
              )}
              {virtualRange.topSpacerPx > 0 && (
                <div aria-hidden="true" style={{ height: virtualRange.topSpacerPx }} />
              )}
              <pre
                ref={(el) => {
                  (codeSelectionRef as { current: HTMLDivElement | HTMLPreElement | null }).current = el;
                }}
                style={stageMinWidthStyle}
                className="code-viewer-pre relative z-[1] m-0 select-text whitespace-pre pl-3 pr-4 font-mono text-code text-ink"
              >
                {chunkRanges.map((chunk) => (
                  <MemoCodeChunk
                    key={chunk.start}
                    chunkStart={chunk.start}
                    chunkEnd={chunk.end}
                    totalSliceEnd={virtualRange.endIndex}
                    lines={codeLines}
                    fullHighlightedLines={fullHighlightedLines}
                    viewportHighlightSlice={viewportHighlightSlice}
                  />
                ))}
              </pre>
              {virtualRange.bottomSpacerPx > 0 && (
                <div aria-hidden="true" style={{ height: virtualRange.bottomSpacerPx }} />
              )}
              {editable && (
                <textarea
                  ref={textareaRef}
                  value={rawText}
                  onChange={handleTextareaChange}
                  onKeyDown={handleTextareaKeyDown}
                  onSelect={syncTextareaSelection}
                  onKeyUp={handleTextareaKeyUp}
                  onMouseUp={syncTextareaSelection}
                  onFocus={syncTextareaSelection}
                  onCompositionStart={imeGuard.onCompositionStart}
                  onCompositionEnd={imeGuard.onCompositionEnd}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  autoComplete="off"
                  wrap="off"
                  aria-label={msg("编辑代码")}
                  style={stageMinWidthStyle}
                  className="code-editor-textarea absolute inset-0 z-[2] m-0 h-full w-full resize-none overflow-hidden whitespace-pre border-0 bg-transparent py-0 pl-3 pr-4 font-mono text-code text-transparent caret-[var(--ink-strong)] outline-none"
                />
              )}
            </div>
          </div>
        )}
      </div>
    );
  }),
);
