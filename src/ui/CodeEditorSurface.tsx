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
import { createPortal } from "react-dom";
import type { FileGutterDiffModel, FileGutterMarker } from "../git/hunk-revert";
import type { BlameLineEntry } from "./file-blame";
import { caretOffsetAt, plainOffsetInElement, textRangeInElement } from "./file-navigation";
import {
  buildLineStarts,
  computeStickyScopes,
  findActiveScopeGuide,
  findDocumentSymbolOccurrences,
  findMatchingBracket,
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
  applyDeleteLines,
  applyDuplicateLines,
  applyMoveLines,
  applyPairBackspace,
  applyScopedRename,
  applySmartEnter,
  applyTabIndent,
  applyToggleLineComment,
  detectIndentStyle,
  isValidIdentifierName,
  type EditResult,
  type IndentStyle,
} from "./code-editor-engine";
import {
  CodeHighlightLayer,
  highlightRectsEqual,
  measureHighlightRects,
  type LineRangeHighlightSpec,
  type OverlayHighlightRect,
} from "./CodeHighlightLayer";
import { OverviewRuler } from "./OverviewRuler";
import { IconFileDiff, IconUndo, IconX } from "./Icons";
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
  codeSelectionRef: RefObject<HTMLDivElement | HTMLPreElement | null>;
  /** Optional Cmd+F search matches rendered on the ghost-free overlay & Overview Ruler */
  findHighlights?: CodeFindHighlights | null;
  /** Optional Git gutter change markers for the current file */
  gutterDiffModel?: FileGutterDiffModel | null;
  /** Revert a single Git hunk from the gutter marker popover */
  onRevertGutterHunk?: (hunkIndex: number) => void;
  /** Open the file in Diff view from the gutter marker popover */
  onOpenFileDiff?: () => void;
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

function renderGutterMarkerIndicator(
  marker: FileGutterMarker | undefined,
  onClickMarker?: (marker: FileGutterMarker, anchor: HTMLElement) => void,
): ReactNode {
  if (!marker) return null;
  const isDel = marker.kind === "delete";
  const barColor =
    marker.kind === "add"
      ? "bg-[var(--diff-add-bar)]"
      : marker.kind === "modify"
        ? "bg-[var(--blue)]"
        : "bg-[var(--diff-del-bar)]";
  const label =
    marker.kind === "add"
      ? msg("新增行（点击查看改动）")
      : marker.kind === "modify"
        ? msg("已修改行（点击查看旧版）")
        : msg("此处有删除行（点击查看旧版）");
  return (
    <span
      role="button"
      tabIndex={-1}
      title={label}
      aria-label={label}
      onClick={(event) => {
        event.stopPropagation();
        onClickMarker?.(marker, event.currentTarget);
      }}
      className={`code-git-gutter-bar absolute right-0 z-[2] cursor-pointer transition-all hover:w-[5px] ${
        isDel
          ? "bottom-0 h-[5px] w-[5px] rounded-tl-[2px]"
          : "inset-y-0 w-[3px]"
      } ${barColor}`}
    />
  );
}

interface MemoGutterChunkProps {
  chunkStart: number;
  chunkEnd: number;
  highlightStart: number;
  highlightEnd: number;
  gutterByLine?: ReadonlyMap<number, FileGutterMarker> | null;
  onSelectLine?: (line: number) => void;
  onClickGutterMarker?: (marker: FileGutterMarker, anchor: HTMLElement) => void;
}

const MemoGutterChunk = memo(
  function MemoGutterChunk({
    chunkStart,
    chunkEnd,
    highlightStart,
    highlightEnd,
    gutterByLine,
    onSelectLine,
    onClickGutterMarker,
  }: MemoGutterChunkProps) {
    const rows = [];
    for (let idx = chunkStart; idx < chunkEnd; idx += 1) {
      const lineNumber = idx + 1;
      const isHighlighted =
        highlightStart > 0 && lineNumber >= highlightStart && lineNumber <= highlightEnd;
      const marker = gutterByLine?.get(lineNumber);
      rows.push(
        <div
          key={idx}
          data-line-number={lineNumber}
          className="code-viewer-gutter-row relative z-[1] flex w-full select-none items-center"
        >
          <button
            type="button"
            onClick={() => onSelectLine?.(lineNumber)}
            title={msg("第 {line} 行", { line: lineNumber })}
            className={`block h-full w-full px-2 text-right text-code-sm leading-[var(--code-line-height)] transition-colors hover:text-ink ${
              isHighlighted
                ? "bg-blue-soft/40 font-medium text-blue"
                : "bg-transparent text-subtle"
            }`}
          >
            {lineNumber}
          </button>
          {renderGutterMarkerIndicator(marker, onClickGutterMarker)}
        </div>,
      );
    }
    return <div className="code-gutter-chunk">{rows}</div>;
  },
  (prev, next) => {
    if (
      prev.chunkStart !== next.chunkStart ||
      prev.chunkEnd !== next.chunkEnd ||
      prev.gutterByLine !== next.gutterByLine ||
      prev.onSelectLine !== next.onSelectLine ||
      prev.onClickGutterMarker !== next.onClickGutterMarker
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
      findHighlights,
      gutterDiffModel,
      onRevertGutterHunk,
      onOpenFileDiff,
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
    const nonWrapStageRef = useRef<HTMLDivElement>(null);
    const wrapReadOnlyStageRef = useRef<HTMLDivElement>(null);
    const imeGuard = useImeGuard();
    const historyRef = useRef<EditorHistory>(new EditorHistory());
    const lastHistoryKeyRef = useRef<string>("");
    const pendingSelectionRef = useRef<{ start: number; end: number; scroll?: boolean } | null>(null);
    const selectionSyncRafRef = useRef<number | null>(null);
    const renameInputRef = useRef<HTMLInputElement>(null);
    const renamePopoverRef = useRef<HTMLDivElement>(null);
    const gutterPopoverRef = useRef<HTMLDivElement>(null);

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
    } | null>(null);

    // Ghost-free positioned highlight rectangles painted behind text nodes in the exact same layout frame.
    const [overlayRects, setOverlayRects] = useState<OverlayHighlightRect[]>([]);
    const [stageResizeSeq, setStageResizeSeq] = useState(0);
    const [topVisibleLine, setTopVisibleLine] = useState(1);

    // Inline F2 / Shift+F6 scoped rename popover state.
    const [renameState, setRenameState] = useState<{
      analysis: DocumentSymbolAnalysis;
      value: string;
      left: number;
      top: number;
    } | null>(null);

    // Git gutter marker inline preview & revert popover state.
    const [gutterPopover, setGutterPopover] = useState<{
      marker: FileGutterMarker;
      left: number;
      top: number;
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

    // Full-document logical symbol analysis (drives visible blue highlights, Overview Ruler ticks & F2 rename).
    const symbolAnalysis = useMemo<DocumentSymbolAnalysis | null>(() => {
      if (!active || !caretState || !cursorPos) return null;
      return findDocumentSymbolOccurrences(
        rawText,
        codeLines,
        cursorPos.line,
        cursorPos.col,
        selectionRange,
        language,
      );
    }, [active, caretState, codeLines, cursorPos, language, rawText, selectionRange]);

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
      const findMatchLines: number[] = [];
      let activeFindLine: number | null = null;
      if (findHighlights && findHighlights.lines.length > 0) {
        for (let i = 0; i < findHighlights.lines.length; i += 1) {
          findMatchLines.push(findHighlights.lines[i] + 1);
        }
        const activeLineIdx = findHighlights.lines[findHighlights.activeIndex];
        if (activeLineIdx !== undefined) activeFindLine = activeLineIdx + 1;
      }
      return { symbolReadLines, symbolWriteLines, findMatchLines, activeFindLine };
    }, [findHighlights, symbolAnalysis]);

    // Close transient popovers on file switch or blur/inactivation.
    useEffect(() => {
      setRenameState(null);
      setGutterPopover(null);
    }, [fileKey, active]);

    // Sticky Scroll: compute enclosing class/interface/method/function headers when scrolled down.
    const stickyScopes = useMemo<StickyScopeHeader[]>(() => {
      if (!active || wrapLines || topVisibleLine <= 1 || codeLines.length < 16) return [];
      return computeStickyScopes(rawText, codeLines, topVisibleLine, language, 3, indentStyle.size);
    }, [active, codeLines, indentStyle.size, language, rawText, topVisibleLine, wrapLines]);

    // Observe stage width changes (window resize / panel drag) so overlay highlight rects stay pixel-exact.
    useEffect(() => {
      const stage = wrapLines
        ? (editable ? wrapStageRef.current : wrapReadOnlyStageRef.current)
        : nonWrapStageRef.current;
      if (!stage || typeof ResizeObserver === "undefined") return;
      const ro = new ResizeObserver(() => {
        setStageResizeSeq((seq) => seq + 1);
      });
      ro.observe(stage);
      return () => ro.disconnect();
    }, [editable, wrapLines]);

    // Synchronously measure & paint all code decorations (word read/write/active, brackets, Cmd+F)
    // onto our ghost-free positioned overlay BEFORE paint — zero CSS.highlights & zero WebKit stale rects!
    useLayoutEffect(() => {
      const stage = wrapLines
        ? (editable ? wrapStageRef.current : wrapReadOnlyStageRef.current)
        : nonWrapStageRef.current;
      const container = codeContainerRef.current;
      const hasWord = Boolean(symbolAnalysis && symbolAnalysis.occurrences.length >= 2);
      const hasBracket = Boolean(bracketMatch);
      const hasFind = Boolean(findHighlights && findHighlights.lines.length > 0 && findHighlights.length > 0);

      if (!active || !stage || !container || (!hasWord && !hasBracket && !hasFind)) {
        setOverlayRects((prev) => (prev.length === 0 ? prev : []));
        return;
      }

      const mountedLines = new Map<number, HTMLElement>();
      const nodes = stage.querySelectorAll<HTMLElement>("[data-code-line]");
      for (let i = 0; i < nodes.length; i += 1) {
        const el = nodes[i];
        const lineNo = Number(el.dataset.codeLine);
        if (lineNo > 0) mountedLines.set(lineNo, el);
      }

      const specs: LineRangeHighlightSpec[] = [];

      // 1. Cmd+F search matches (painted below symbol/bracket highlights)
      if (hasFind && findHighlights) {
        const visStartIdx = wrapLines ? 0 : virtualRange.startIndex;
        const visEndIdx = wrapLines ? codeLines.length : virtualRange.endIndex;
        let added = 0;
        for (let i = 0; i < findHighlights.lines.length && added < 300; i += 1) {
          const lineIdx = findHighlights.lines[i];
          if (lineIdx < visStartIdx || lineIdx >= visEndIdx) continue;
          const lineEl = mountedLines.get(lineIdx + 1);
          if (!lineEl) continue;
          const col = findHighlights.columns[i];
          specs.push({
            lineEl,
            start: col,
            end: col + findHighlights.length,
            kind: i === findHighlights.activeIndex ? "find-active" : "find",
          });
          added += 1;
        }
      }

      // 2. Logical symbol occurrences (translucent blue read / deeper indigo-blue write / active)
      if (hasWord && symbolAnalysis) {
        const visStart = wrapLines ? 1 : virtualRange.startIndex + 1;
        const visEnd = wrapLines ? codeLines.length : virtualRange.endIndex;
        let added = 0;
        for (let i = 0; i < symbolAnalysis.occurrences.length && added < 240; i += 1) {
          const occ = symbolAnalysis.occurrences[i];
          if (occ.line < visStart || occ.line > visEnd) continue;
          const lineEl = mountedLines.get(occ.line);
          if (!lineEl) continue;
          const kind = occ.isActive
            ? (occ.kind === "write" ? "word-active-write" : "word-active-read")
            : (occ.kind === "write" ? "word-write" : "word-read");
          specs.push({ lineEl, start: occ.start, end: occ.end, kind });
          added += 1;
        }
      }

      // 3. Matching / unmatched brackets
      if (hasBracket && bracketMatch) {
        const addBracket = (line: number, col: number, kind: "bracket-match" | "bracket-mismatch") => {
          const lineEl = mountedLines.get(line);
          if (!lineEl) return;
          specs.push({ lineEl, start: col, end: col + 1, kind });
        };
        if (bracketMatch.matched && bracketMatch.close) {
          addBracket(bracketMatch.open.line, bracketMatch.open.col, "bracket-match");
          addBracket(bracketMatch.close.line, bracketMatch.close.col, "bracket-match");
        } else {
          addBracket(
            bracketMatch.cursorBracket.line,
            bracketMatch.cursorBracket.col,
            "bracket-mismatch",
          );
        }
      }

      const nextRects = measureHighlightRects(stage, specs);
      setOverlayRects((prev) => (highlightRectsEqual(prev, nextRects) ? prev : nextRects));
    }, [
      active,
      bracketMatch,
      codeContainerRef,
      codeLines.length,
      editable,
      findHighlights,
      fullHighlightedLines,
      stageResizeSeq,
      symbolAnalysis,
      viewportHighlightSlice,
      virtualRange.endIndex,
      virtualRange.startIndex,
      wrapLines,
    ]);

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
        setCaretState((prev) =>
          prev && prev.start === sOff && prev.end === eOff && prev.active
            ? prev
            : { start: sOff, end: eOff, active: true },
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
      setCaretState((prev) =>
        prev && prev.start === start && prev.end === end && prev.active
          ? prev
          : { start, end, active: true },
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
      if (!editable || !symbolAnalysis || !symbolAnalysis.canRename || symbolAnalysis.occurrences.length === 0) {
        return false;
      }
      const activeOcc =
        symbolAnalysis.occurrences.find((o) => o.isActive) ?? symbolAnalysis.occurrences[0];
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
        analysis: symbolAnalysis,
        value: symbolAnalysis.symbol,
        left,
        top,
      });
      requestAnimationFrame(() => {
        renameInputRef.current?.focus();
        renameInputRef.current?.select();
      });
      return true;
    }, [codeContainerRef, editable, symbolAnalysis]);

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

    // Dismiss rename / gutter popovers on outside pointerdown or Escape.
    useEffect(() => {
      if (!renameState && !gutterPopover) return;
      const onPointerDown = (event: PointerEvent) => {
        const target = event.target as Node | null;
        if (renameState && renamePopoverRef.current && target && !renamePopoverRef.current.contains(target)) {
          setRenameState(null);
        }
        if (gutterPopover && gutterPopoverRef.current && target && !gutterPopoverRef.current.contains(target)) {
          setGutterPopover(null);
        }
      };
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === "Escape") {
          if (gutterPopover) {
            event.preventDefault();
            event.stopPropagation();
            setGutterPopover(null);
          }
        }
      };
      document.addEventListener("pointerdown", onPointerDown);
      window.addEventListener("keydown", onKeyDown, true);
      return () => {
        document.removeEventListener("pointerdown", onPointerDown);
        window.removeEventListener("keydown", onKeyDown, true);
      };
    }, [gutterPopover, renameState]);

    const handleClickGutterMarker = useCallback((marker: FileGutterMarker, anchor: HTMLElement) => {
      setGutterPopover((prev) => {
        if (prev && prev.marker.hunkIndex === marker.hunkIndex && prev.marker.startLine === marker.startLine) {
          return null;
        }
        const rect = anchor.getBoundingClientRect();
        const width = 340;
        const winW = typeof window !== "undefined" ? window.innerWidth : 1200;
        const winH = typeof window !== "undefined" ? window.innerHeight : 800;
        return {
          marker,
          left: Math.max(12, Math.min(rect.right + 8, winW - width - 12)),
          top: Math.max(12, Math.min(rect.top, winH - 220)),
        };
      });
    }, []);

    const scrollToLine = useCallback(
      (lineNumber: number) => {
        const clamped = Math.max(1, Math.min(codeLines.length, lineNumber));
        const container = codeContainerRef.current;
        if (container && !wrapLines) {
          const targetTop = Math.max(0, 8 + (clamped - 1) * rowHeight - Math.round(container.clientHeight * 0.25));
          container.scrollTop = targetTop;
          setTopVisibleLine(Math.max(1, Math.floor(Math.max(0, targetTop - 8) / Math.max(1, rowHeight)) + 1));
        } else if (container) {
          const el = container.querySelector<HTMLElement>(`[data-code-line="${clamped}"], [data-line-number="${clamped}"]`);
          el?.scrollIntoView({ block: "center" });
        }
        onSelectLine?.(clamped);
      },
      [codeContainerRef, codeLines.length, onSelectLine, rowHeight, wrapLines],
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
            <div className={`${gutterWidthClass} relative shrink-0 select-none border-r border-line/40`}>
              <button
                type="button"
                onClick={() => onSelectLine?.(lineNumber)}
                title={msg("第 {line} 行", { line: lineNumber })}
                className={`block h-full w-full px-2 text-right text-code-sm transition-colors hover:text-ink ${
                  isHighlighted
                    ? "bg-blue-soft/40 font-medium text-blue"
                    : isActiveCursorLine
                      ? "bg-canvas font-medium text-ink"
                      : "bg-canvas text-subtle"
                }`}
              >
                {lineNumber}
              </button>
              {renderGutterMarkerIndicator(gutterDiffModel?.byLine.get(lineNumber), handleClickGutterMarker)}
            </div>
            {htmlLine !== undefined ? (
              <span
                data-code-line={lineNumber}
                className="relative z-[2] min-w-0 flex-1 select-text whitespace-pre-wrap pl-3 pr-4 text-ink [overflow-wrap:anywhere]"
                dangerouslySetInnerHTML={{
                  __html: htmlLine.length > 0 ? htmlLine : "\u200B",
                }}
              />
            ) : (
              <span
                data-code-line={lineNumber}
                className="relative z-[2] min-w-0 flex-1 select-text whitespace-pre-wrap pl-3 pr-4 text-ink [overflow-wrap:anywhere]"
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
      gutterDiffModel,
      gutterWidthClass,
      handleClickGutterMarker,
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

    const handleContainerMouseDown = useCallback(
      (event: ReactMouseEvent) => {
        onSelectAllClear?.();
        onCodeMouseDown(event);
        if (!editable && event.button === 0 && !(IS_MAC ? event.metaKey : event.ctrlKey)) {
          // Immediately reflect the new click point on mousedown so old highlights vanish without waiting for mouseup.
          const caret = caretOffsetAt(event.clientX, event.clientY);
          const container = codeContainerRef.current;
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
      [codeContainerRef, editable, lineStarts, onCodeMouseDown, onSelectAllClear, rawText.length],
    );

    const handleContainerMouseUp = useCallback(
      (event: ReactMouseEvent) => {
        if (!editable) {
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

    const handleScrollInternal = useCallback(() => {
      onCodeScroll();
      if (!wrapLines) {
        const container = codeContainerRef.current;
        if (container) {
          const nextTop = Math.max(1, Math.floor(Math.max(0, container.scrollTop - 8) / Math.max(1, rowHeight)) + 1);
          setTopVisibleLine((prev) => (prev === nextTop ? prev : nextTop));
        }
      }
    }, [codeContainerRef, onCodeScroll, rowHeight, wrapLines]);

    const renameValid = renameState ? isValidIdentifierName(renameState.value.trim()) : false;
    const renameScopeLabel =
      renameState?.analysis.scopeKind === "local"
        ? msg("当前作用域")
        : renameState?.analysis.scopeKind === "member"
          ? msg("成员作用域")
          : msg("当前文件");

    return (
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas">
        {stickyScopes.length > 0 && (
          <div
            data-sticky-scroll="true"
            className="code-sticky-scroll z-20 shrink-0 border-b border-line bg-canvas/95 backdrop-blur-xs"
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

        <div className="relative flex min-h-0 flex-1 overflow-hidden">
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
            onScroll={handleScrollInternal}
            className={`code-viewer ${highlightContainerClassName} min-h-0 flex-1 outline-none ${
              wrapLines ? "overflow-y-auto" : "overflow-auto"
            } bg-canvas py-2 font-mono text-code`}
          >
            {wrapLines && !editable ? (
              <div
                ref={(el) => {
                  wrapReadOnlyStageRef.current = el;
                  (codeSelectionRef as { current: HTMLDivElement | HTMLPreElement | null }).current = el;
                }}
                className="relative min-w-0 leading-[1.6]"
              >
                <CodeHighlightLayer rects={overlayRects} zIndexClass="z-[1]" />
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
                        <div
                          key={idx}
                          data-line-number={lineNumber}
                          style={{ height: wrappedLineHeights?.[idx] ?? rowHeight }}
                          className="relative"
                        >
                          <button
                            type="button"
                            onClick={() => onSelectLine?.(lineNumber)}
                            title={msg("第 {line} 行", { line: lineNumber })}
                            className={`block h-full w-full select-none px-2 text-right text-code-sm leading-[var(--code-line-height)] transition-colors hover:text-ink ${
                              isHighlighted
                                ? "bg-blue-soft/40 font-medium text-blue"
                                : isActiveCursorLine
                                  ? "bg-[var(--code-active-line)] font-medium text-ink"
                                  : "bg-canvas text-subtle"
                            }`}
                          >
                            {lineNumber}
                          </button>
                          {renderGutterMarkerIndicator(
                            gutterDiffModel?.byLine.get(lineNumber),
                            handleClickGutterMarker,
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
                <div ref={wrapStageRef} className="relative min-w-0 flex-1">
                  <CodeHighlightLayer rects={overlayRects} zIndexClass="z-[1]" />
                  <div
                    ref={(el) => {
                      (codeSelectionRef as { current: HTMLDivElement | HTMLPreElement | null }).current = el;
                    }}
                    className="relative z-[2] m-0 select-text whitespace-pre-wrap pl-3 pr-4 font-mono text-code leading-[var(--code-line-height)] text-ink [overflow-wrap:anywhere]"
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
                                ? "bg-blue-soft/40"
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
                    onMouseDown={scheduleTextareaSelectionSync}
                    onMouseUp={syncTextareaSelection}
                    onFocus={syncTextareaSelection}
                    onCompositionStart={imeGuard.onCompositionStart}
                    onCompositionEnd={imeGuard.onCompositionEnd}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    autoComplete="off"
                    aria-label={msg("编辑代码")}
                    className="code-editor-textarea absolute inset-0 z-[3] m-0 h-full w-full resize-none overflow-hidden whitespace-pre-wrap border-0 bg-transparent py-0 pl-3 pr-4 font-mono text-code text-transparent caret-[var(--ink-strong)] outline-none [overflow-wrap:anywhere]"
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
                        gutterByLine={gutterDiffModel?.byLine}
                        onSelectLine={onSelectLine}
                        onClickGutterMarker={handleClickGutterMarker}
                      />
                    ))}
                    {virtualRange.bottomSpacerPx > 0 && (
                      <div aria-hidden="true" style={{ height: virtualRange.bottomSpacerPx }} />
                    )}
                  </div>
                </div>

                <div ref={nonWrapStageRef} className="code-editor-stage relative min-w-0 flex-1">
                  {activeLineBandStyle && (
                    <div
                      aria-hidden="true"
                      style={activeLineBandStyle}
                      className="pointer-events-none absolute inset-x-0 top-0 z-0 bg-[var(--code-active-line)]"
                    />
                  )}
                  {highlightBandStyle && (
                    <div
                      key={highlightLines?.seq}
                      aria-hidden="true"
                      style={highlightBandStyle}
                      className={`pointer-events-none absolute inset-x-0 top-0 z-0 bg-blue-soft/65 shadow-[inset_2px_0_0_var(--blue)]${
                        highlightLines?.flash ? " jump-flash" : ""
                      }`}
                    />
                  )}
                  <CodeHighlightLayer rects={overlayRects} zIndexClass="z-[1]" />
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
                    ref={(el) => {
                      (codeSelectionRef as { current: HTMLDivElement | HTMLPreElement | null }).current = el;
                    }}
                    style={stageMinWidthStyle}
                    className="code-viewer-pre relative z-[2] m-0 select-text whitespace-pre pl-3 pr-4 font-mono text-code text-ink"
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
                      onMouseDown={scheduleTextareaSelectionSync}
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
                      className="code-editor-textarea absolute inset-0 z-[3] m-0 h-full w-full resize-none overflow-hidden whitespace-pre border-0 bg-transparent py-0 pl-3 pr-4 font-mono text-code text-transparent caret-[var(--ink-strong)] outline-none"
                    />
                  )}
                </div>
              </div>
            )}
          </div>

          <OverviewRuler
            totalLines={codeLines.length}
            symbolReadLines={rulerData.symbolReadLines}
            symbolWriteLines={rulerData.symbolWriteLines}
            findMatchLines={rulerData.findMatchLines}
            activeFindLine={rulerData.activeFindLine}
            diffAddLines={gutterDiffModel?.addLines}
            diffModifyLines={gutterDiffModel?.modifyLines}
            diffDeleteLines={gutterDiffModel?.deleteLines}
            cursorLine={cursorPos?.line ?? null}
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

        {/* Git Gutter Marker Preview & Single-Hunk Revert Popover */}
        {gutterPopover &&
          typeof document !== "undefined" &&
          createPortal(
            <div
              ref={gutterPopoverRef}
              role="dialog"
              aria-label={msg("改动块预览")}
              style={{ left: gutterPopover.left, top: gutterPopover.top }}
              className="popover-panel fixed z-50 flex w-[340px] max-w-[calc(100vw-24px)] flex-col overflow-hidden"
            >
              <div className="flex items-center justify-between gap-2 border-b border-line px-2.5 py-1.5">
                <span className="text-ui-xs font-medium text-ink-strong">
                  {gutterPopover.marker.kind === "add"
                    ? msg("新增第 {start}–{end} 行", {
                        start: gutterPopover.marker.startLine,
                        end: gutterPopover.marker.endLine,
                      })
                    : gutterPopover.marker.kind === "modify"
                      ? msg("修改第 {start}–{end} 行", {
                          start: gutterPopover.marker.startLine,
                          end: gutterPopover.marker.endLine,
                        })
                      : msg("第 {line} 行附近有删除", { line: gutterPopover.marker.startLine })}
                </span>
                <div className="flex items-center gap-0.5">
                  {onRevertGutterHunk && editable && (
                    <button
                      type="button"
                      onClick={() => {
                        const hunkIdx = gutterPopover.marker.hunkIndex;
                        setGutterPopover(null);
                        onRevertGutterHunk(hunkIdx);
                      }}
                      title={msg("还原此改动块")}
                      aria-label={msg("还原此改动块")}
                      className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-danger"
                    >
                      <IconUndo size={12} />
                      <span>{msg("还原此块")}</span>
                    </button>
                  )}
                  {onOpenFileDiff && (
                    <button
                      type="button"
                      onClick={() => {
                        setGutterPopover(null);
                        onOpenFileDiff();
                      }}
                      title={msg("在 Diff 中查看")}
                      aria-label={msg("在 Diff 中查看")}
                      className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                    >
                      <IconFileDiff size={12.5} />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setGutterPopover(null)}
                    title={msg("关闭")}
                    aria-label={msg("关闭")}
                    className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                  >
                    <IconX size={12.5} />
                  </button>
                </div>
              </div>
              {gutterPopover.marker.oldLines.length > 0 ? (
                <div className="max-h-[180px] overflow-auto bg-code-block py-1 font-mono text-code-sm leading-[1.55]">
                  {gutterPopover.marker.oldLines.slice(0, 30).map((oldLine, i) => (
                    <div key={i} className="diff-row-del flex whitespace-pre px-2.5 text-danger/90">
                      <span className="mr-1.5 select-none text-danger">−</span>
                      <span>{oldLine.length > 0 ? oldLine : " "}</span>
                    </div>
                  ))}
                  {gutterPopover.marker.oldLines.length > 30 && (
                    <div className="px-2.5 py-1 text-ui-xs text-muted">
                      {msg("还有 {count} 行旧版内容…", {
                        count: gutterPopover.marker.oldLines.length - 30,
                      })}
                    </div>
                  )}
                </div>
              ) : (
                <div className="px-2.5 py-2 text-ui-xs text-muted">
                  {msg("此区间为新增代码（原文件无对应行）。")}
                </div>
              )}
            </div>,
            document.body,
          )}
      </div>
    );
  }),
);
