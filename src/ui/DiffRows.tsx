import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";
import type { GitDiffLine } from "../bridge/types";
import type { DiffChangeBlock } from "../git/diff-context";
import {
  extractSplitEditableRuns,
  extractUnifiedEditableRuns,
  type EditableDiffRun,
} from "../git/diff-inline-edit";
import type { SplitDiffCell, SplitDiffRow } from "../git/split-diff";
import { applyWordHighlightsToHtml, type TextRange } from "../git/word-diff";
import { msg } from "../locale";
import { jumpToMatchingBracket, buildLineStarts, offsetToLineCol } from "./code-editor-decorations";
import {
  applyAutoPairInput,
  applyDeleteLines,
  applyDuplicateLines,
  applyMoveLines,
  applyPairBackspace,
  applySmartEnter,
  applyTabIndent,
  applyToggleLineComment,
  type EditResult,
  type IndentStyle,
} from "./code-editor-engine";
import { DiffBlameCell } from "./DiffBlame";
import { DiffCommentButton } from "./DiffComments";
import {
  clampDiffSplitRatio,
  DEFAULT_DIFF_SPLIT_RATIO,
  MAX_DIFF_SPLIT_RATIO,
  MIN_DIFF_SPLIT_RATIO,
  startDiffSplitResize,
} from "./diff-split-resize";
import {
  findLineElementAtY,
  startDragSelectionAutoScroll,
  type DragSelectionEdgeLimits,
} from "./drag-selection-scroll";
import { IconUndo } from "./Icons";
import { caretOffsetAt, plainOffsetInElement, textRangeInElement } from "./file-navigation";
import { isImeComposing, useImeGuard } from "./ime";
import type { DiffCommentLine } from "../review/comments";

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

export interface DiffBlockRevertProps {
  blocks: readonly DiffChangeBlock[];
  revertingKey?: string | null;
  onRevertBlock: (block: DiffChangeBlock) => void;
}

export function formatRevertBlockLabel(block: DiffChangeBlock): string {
  const { kind, oldLines, newLines } = block.marker;
  if (kind === "add") {
    return msg("还原此新增块（+{count} 行）", { count: newLines.length });
  }
  if (kind === "delete") {
    return msg("还原此删除块（−{count} 行）", { count: oldLines.length });
  }
  return msg("还原此修改块（−{del} / +{add} 行）", {
    del: oldLines.length,
    add: newLines.length,
  });
}

function DiffBlockRevertButton({
  block,
  hovered,
  preview,
  reverting,
  onHoverStart,
  onPreviewStart,
  onPreviewEnd,
  onRevert,
}: {
  block: DiffChangeBlock;
  hovered: boolean;
  preview: boolean;
  reverting: boolean;
  onHoverStart: () => void;
  onPreviewStart: () => void;
  onPreviewEnd: () => void;
  onRevert: () => void;
}) {
  const label = formatRevertBlockLabel(block);
  return (
    <button
      type="button"
      disabled={reverting}
      data-diff-block-revert={block.key}
      data-change-kind={block.marker.kind}
      data-active={hovered || preview || reverting ? "true" : undefined}
      data-preview={preview ? "true" : undefined}
      title={label}
      aria-label={label}
      onMouseEnter={() => {
        onHoverStart();
        onPreviewStart();
      }}
      onMouseLeave={onPreviewEnd}
      onFocus={onPreviewStart}
      onBlur={onPreviewEnd}
      onMouseDown={(event) => {
        event.stopPropagation();
      }}
      onClick={(event) => {
        event.stopPropagation();
        onRevert();
      }}
      className="diff-block-revert-btn"
    >
      {reverting ? <span className="spinner !h-3 !w-3" /> : <IconUndo size={11.5} />}
    </button>
  );
}

export interface DiffInlineEditProps {
  activeRunId: string | null;
  activeSelection: { start: number; end: number } | null;
  /** Monotonic sequence incremented on explicit activation / undo / redo to apply `activeSelection`. */
  activeSelectionSeq?: number;
  language: string | null;
  indentStyle: IndentStyle;
  onActivateRun: (run: EditableDiffRun, initialOffset: number) => void;
  onChangeRun: (
    run: EditableDiffRun,
    nextText: string,
    selStart: number,
    selEnd: number,
    forceBreak?: boolean,
  ) => void;
  onSelectionChange: (run: EditableDiffRun, selStart: number, selEnd: number) => void;
  onUndo: () => void;
  onRedo: () => void;
  onSave: () => void;
  onExitRun: () => void;
  onStepRun?: (run: EditableDiffRun, direction: "up" | "down") => void;
  onOpenRename?: (run: EditableDiffRun, offset: number) => void;
}

function resolveRunOffsetAtPoint(
  runContainer: HTMLElement | null,
  runText: string,
  clientX: number,
  clientY: number,
  limits: DragSelectionEdgeLimits,
): number | null {
  if (!runContainer) return null;
  const lineEls = Array.from(runContainer.querySelectorAll<HTMLElement>("[data-diff-code-line]"));
  if (lineEls.length === 0) return null;

  const firstRect = lineEls[0].getBoundingClientRect();
  if (clientY < firstRect.top) return 0;
  const lastRect = lineEls[lineEls.length - 1].getBoundingClientRect();
  if (clientY > lastRect.bottom) return runText.length;

  const starts = buildLineStarts(runText);
  const runLines = runText.split("\n");
  const targetLineEl = findLineElementAtY(runContainer, "[data-diff-code-line]", clientY);
  const rowIdx = targetLineEl ? lineEls.indexOf(targetLineEl) : -1;
  if (rowIdx < 0 || rowIdx >= runLines.length) return null;

  const base = starts[rowIdx] ?? 0;
  const lineLen = runLines[rowIdx]?.length ?? 0;

  if (limits.atLeftLimit) return base;
  if (limits.atRightLimit) return base + lineLen;

  const caret = caretOffsetAt(clientX, clientY);
  if (caret) {
    const caretEl = (
      caret.node instanceof Element ? caret.node : caret.node.parentElement
    )?.closest<HTMLElement>("[data-diff-code-line]");
    if (caretEl && runContainer.contains(caretEl)) {
      const hitIdx = lineEls.indexOf(caretEl);
      if (hitIdx >= 0 && hitIdx < runLines.length) {
        const col = plainOffsetInElement(caretEl, caret.node, caret.offset);
        if (col !== null) {
          return (starts[hitIdx] ?? 0) + Math.min(col, runLines[hitIdx]?.length ?? 0);
        }
      }
    }
  }

  const rowRect = lineEls[rowIdx].getBoundingClientRect();
  return clientX <= rowRect.left + 4 ? base : base + lineLen;
}

/**
 * Transparent IDE `<textarea>` overlaid cleanly on an active contiguous editable run inside a Diff hunk.
 * Shares the exact same `code-editor-engine` shortcuts as `CodeEditorSurface`.
 */
function DiffRunTextarea({
  run,
  wrap,
  paddingClass,
  inlineEdit,
  hScrollerRef,
  lockSiblingRef,
}: {
  run: EditableDiffRun;
  wrap: boolean;
  paddingClass: string;
  inlineEdit: DiffInlineEditProps;
  hScrollerRef?: RefObject<HTMLDivElement | null>;
  lockSiblingRef?: RefObject<HTMLDivElement | null>;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const imeGuard = useImeGuard();
  const pendingSelectionRef = useRef<{ start: number; end: number } | null>(null);
  const rafRef = useRef<number | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const appliedSelectionKeyRef = useRef<string | null>(null);

  const syncSelection = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    inlineEdit.onSelectionChange(run, ta.selectionStart, ta.selectionEnd);
  }, [inlineEdit, run]);

  const scheduleSyncSelection = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      syncSelection();
    });
  }, [syncSelection]);

  const revealCaretHorizontally = useCallback(
    (offset: number) => {
      if (wrap) return;
      const ta = textareaRef.current;
      const scroller = hScrollerRef?.current;
      const container = ta?.parentElement;
      if (!ta || !scroller || !container) return;
      if (ta.scrollLeft !== 0) ta.scrollLeft = 0;
      if (ta.scrollTop !== 0) ta.scrollTop = 0;
      const starts = buildLineStarts(ta.value);
      const pos = offsetToLineCol(starts, offset);
      const lineEls = container.querySelectorAll<HTMLElement>("[data-diff-code-line]");
      const lineEl = lineEls[pos.line - 1];
      if (!lineEl) return;
      const lineText = (ta.value.slice(starts[pos.line - 1] ?? 0).split("\n")[0]) ?? "";
      const atEnd = pos.col >= lineText.length;
      const probe = atEnd ? pos.col - 1 : pos.col;
      const range = probe >= 0 ? textRangeInElement(lineEl, probe, probe + 1) : null;
      const rect = range?.getBoundingClientRect();
      if (!rect) return;
      const x = atEnd ? rect.right : rect.left;
      const box = scroller.getBoundingClientRect();
      const gutter = scroller.querySelector<HTMLElement>(".helm-diff-sticky-gutter");
      const visibleLeft = gutter ? Math.max(box.left, gutter.getBoundingClientRect().right) : box.left;
      const visibleRight = box.left + scroller.clientWidth;
      if (x < visibleLeft + 16) {
        scroller.scrollLeft = Math.max(0, scroller.scrollLeft - (visibleLeft + 40 - x));
      } else if (x > visibleRight - 24) {
        scroller.scrollLeft += x - visibleRight + 48;
      }
    },
    [hScrollerRef, wrap],
  );

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      dragCleanupRef.current?.();
    };
  }, []);

  // Focus & apply programmatic selection on initial mount or undo/redo.
  useLayoutEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    if (ta.scrollTop !== 0) ta.scrollTop = 0;
    if (ta.scrollLeft !== 0) ta.scrollLeft = 0;
    const pending = pendingSelectionRef.current;
    if (pending) {
      pendingSelectionRef.current = null;
      const s = Math.max(0, Math.min(ta.value.length, pending.start));
      const e = Math.max(s, Math.min(ta.value.length, pending.end));
      ta.setSelectionRange(s, e);
      inlineEdit.onSelectionChange(run, s, e);
      return;
    }
    const selKey = `${run.runId}:${inlineEdit.activeSelectionSeq ?? 0}`;
    if (appliedSelectionKeyRef.current !== selKey) {
      appliedSelectionKeyRef.current = selKey;
      const init = inlineEdit.activeSelection ?? { start: 0, end: 0 };
      const s = Math.max(0, Math.min(ta.value.length, init.start));
      const e = Math.max(s, Math.min(ta.value.length, init.end));
      ta.focus({ preventScroll: true });
      ta.setSelectionRange(s, e);
      inlineEdit.onSelectionChange(run, s, e);
    }
  });

  // Live selection updates during mouse drag inside textarea
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onSelectionChange = () => {
      if (document.activeElement === textareaRef.current) {
        syncSelection();
      }
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, [syncSelection]);

  const handleMouseDown = useCallback(
    (event: ReactMouseEvent<HTMLTextAreaElement>) => {
      scheduleSyncSelection();
      const ta = event.currentTarget;
      dragCleanupRef.current?.();
      dragCleanupRef.current = startDragSelectionAutoScroll(event, {
        hScroller: hScrollerRef?.current ?? undefined,
        selectionScope: hScrollerRef?.current ?? ta.parentElement,
        lockSiblingEl: lockSiblingRef?.current ?? undefined,
        textareaAdapter: {
          textarea: ta,
          resolveOffsetAtPoint: (clientX, clientY, limits) =>
            resolveRunOffsetAtPoint(ta.parentElement, ta.value, clientX, clientY, limits),
          onSelectionSync: syncSelection,
        },
      });
    },
    [hScrollerRef, lockSiblingRef, scheduleSyncSelection, syncSelection],
  );

  const handleKeyUp = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      syncSelection();
      if (
        event.key === "ArrowLeft" ||
        event.key === "ArrowRight" ||
        event.key === "ArrowUp" ||
        event.key === "ArrowDown" ||
        event.key === "Home" ||
        event.key === "End"
      ) {
        const ta = event.currentTarget;
        revealCaretHorizontally(
          ta.selectionDirection === "backward" ? ta.selectionStart : ta.selectionEnd,
        );
      }
    },
    [revealCaretHorizontally, syncSelection],
  );

  const commit = useCallback(
    (res: EditResult, forceBreak = false) => {
      pendingSelectionRef.current = { start: res.selectionStart, end: res.selectionEnd };
      inlineEdit.onChangeRun(run, res.text, res.selectionStart, res.selectionEnd, forceBreak);
    },
    [inlineEdit, run],
  );

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      if (isImeComposing(event) || imeGuard.isImeEvent(event)) return;
      const ta = event.currentTarget;
      const start = ta.selectionStart;
      const end = ta.selectionEnd;
      const mod = IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      const lower = event.key.toLowerCase();

      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        inlineEdit.onExitRun();
        return;
      }

      // Boundary stepping between runs with ArrowUp / ArrowDown
      if (
        !mod &&
        !event.altKey &&
        !event.shiftKey &&
        start === end &&
        (event.key === "ArrowUp" || event.key === "ArrowDown")
      ) {
        const starts = buildLineStarts(ta.value);
        const pos = offsetToLineCol(starts, end);
        if (event.key === "ArrowUp" && pos.line === 1 && inlineEdit.onStepRun) {
          event.preventDefault();
          inlineEdit.onStepRun(run, "up");
          return;
        }
        if (event.key === "ArrowDown" && pos.line === starts.length && inlineEdit.onStepRun) {
          event.preventDefault();
          inlineEdit.onStepRun(run, "down");
          return;
        }
      }

      if (
        event.key === "ArrowUp" ||
        event.key === "ArrowDown" ||
        event.key === "ArrowLeft" ||
        event.key === "ArrowRight" ||
        event.key === "Home" ||
        event.key === "End"
      ) {
        scheduleSyncSelection();
      }

      // Scoped Rename: F2 / Shift+F6
      if (
        ((!mod && !event.altKey && !event.shiftKey && event.key === "F2") ||
          (!mod && !event.altKey && event.shiftKey && event.key === "F6")) &&
        inlineEdit.onOpenRename
      ) {
        event.preventDefault();
        event.stopPropagation();
        inlineEdit.onOpenRename(run, end);
        return;
      }

      // Save: Cmd+S / Ctrl+S
      if (mod && !event.altKey && !event.shiftKey && lower === "s") {
        event.preventDefault();
        event.stopPropagation();
        inlineEdit.onSave();
        return;
      }

      // Undo / Redo
      if (mod && !event.altKey && lower === "z") {
        event.preventDefault();
        event.stopPropagation();
        if (event.shiftKey) inlineEdit.onRedo();
        else inlineEdit.onUndo();
        return;
      }
      if (!IS_MAC && mod && !event.altKey && !event.shiftKey && lower === "y") {
        event.preventDefault();
        event.stopPropagation();
        inlineEdit.onRedo();
        return;
      }

      // Toggle Line Comment: Cmd+/
      if (mod && !event.altKey && !event.shiftKey && event.key === "/") {
        const res = applyToggleLineComment(ta.value, start, end, inlineEdit.language);
        if (res) {
          event.preventDefault();
          event.stopPropagation();
          commit(res, true);
        }
        return;
      }

      // Duplicate Line / Selection: Cmd+D
      if (mod && !event.altKey && !event.shiftKey && lower === "d") {
        event.preventDefault();
        event.stopPropagation();
        commit(applyDuplicateLines(ta.value, start, end), true);
        return;
      }

      // Delete Line: Cmd+Shift+K
      if (mod && !event.altKey && event.shiftKey && lower === "k") {
        event.preventDefault();
        event.stopPropagation();
        commit(applyDeleteLines(ta.value, start, end), true);
        return;
      }

      // Jump to Matching Bracket: Cmd+Shift+\ or Ctrl+M
      if (
        (mod && event.shiftKey && !event.altKey && (event.key === "\\" || event.code === "Backslash")) ||
        (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && lower === "m")
      ) {
        const target = jumpToMatchingBracket(ta.value, end, inlineEdit.language);
        if (target !== null) {
          event.preventDefault();
          event.stopPropagation();
          ta.setSelectionRange(target, target);
          inlineEdit.onSelectionChange(run, target, target);
        }
        return;
      }

      // Move Line Up/Down: Alt+ArrowUp/Down
      if (event.altKey && !mod && !event.shiftKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
        const res = applyMoveLines(ta.value, start, end, event.key === "ArrowUp" ? "up" : "down");
        if (res) {
          event.preventDefault();
          event.stopPropagation();
          commit(res, true);
        }
        return;
      }

      // Tab / Shift+Tab
      if (event.key === "Tab" && !mod && !event.altKey) {
        event.preventDefault();
        event.stopPropagation();
        commit(applyTabIndent(ta.value, start, end, inlineEdit.indentStyle, event.shiftKey), true);
        return;
      }

      // Smart Enter
      if (event.key === "Enter" && !mod && !event.altKey && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        commit(applySmartEnter(ta.value, start, end, inlineEdit.indentStyle.unit, inlineEdit.language), true);
        return;
      }

      // Pair Backspace
      if (event.key === "Backspace" && !mod && !event.altKey && !event.shiftKey) {
        const res = applyPairBackspace(ta.value, start, end);
        if (res) {
          event.preventDefault();
          event.stopPropagation();
          commit(res, false);
        }
        return;
      }

      // Auto-closing pairs
      if (!mod && !event.ctrlKey && !event.altKey && event.key.length === 1) {
        const res = applyAutoPairInput(ta.value, start, end, event.key, inlineEdit.language);
        if (res) {
          event.preventDefault();
          event.stopPropagation();
          commit(res, start !== end);
        }
      }
    },
    [commit, imeGuard, inlineEdit, run, scheduleSyncSelection],
  );

  return (
    <textarea
      ref={textareaRef}
      data-diff-run-start={run.startLine}
      value={run.text}
      onChange={(e) => {
        const ta = e.currentTarget;
        inlineEdit.onChangeRun(run, ta.value, ta.selectionStart, ta.selectionEnd, false);
      }}
      onKeyDown={handleKeyDown}
      onKeyUp={handleKeyUp}
      onSelect={syncSelection}
      onMouseDown={handleMouseDown}
      onMouseUp={syncSelection}
      onFocus={syncSelection}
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
      wrap={wrap ? "soft" : "off"}
      aria-label={msg("在 Diff 中编辑代码")}
      className={`code-editor-textarea absolute inset-0 z-[3] m-0 h-full w-full resize-none overflow-hidden border-0 bg-transparent py-0 font-mono text-code leading-[var(--code-line-height)] text-transparent caret-[var(--ink-strong)] outline-none ${paddingClass} ${
        wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre"
      }`}
    />
  );
}

function measureRunClickOffset(
  run: EditableDiffRun,
  clickedLineIdxInRun: number,
  lineEl: HTMLElement | null,
  clientX: number,
  clientY: number,
): number {
  const runLines = run.text.split("\n");
  let base = 0;
  for (let i = 0; i < clickedLineIdxInRun && i < runLines.length; i += 1) {
    base += runLines[i].length + 1;
  }
  if (!lineEl) return base;
  const caret = caretOffsetAt(clientX, clientY);
  if (!caret) return base + (runLines[clickedLineIdxInRun]?.length ?? 0);
  const col = plainOffsetInElement(lineEl, caret.node, caret.offset);
  if (col === null) return base + (runLines[clickedLineIdxInRun]?.length ?? 0);
  return base + Math.min(col, runLines[clickedLineIdxInRun]?.length ?? 0);
}

function SplitCell({
  cell,
  html,
  wordRanges,
  wrap,
  navHunkIdx,
  navContextKey,
  navRowIdx,
  navSide,
  gutterBgClass,
  gutterStickyZ = "z-[4]",
  textColorClass,
  onJumpToLine,
  singleRowEditRun,
  inlineEdit,
  blockAttrs,
  onMouseEnter,
  className = "",
}: {
  cell: SplitDiffCell<"context" | "del" | "add" | "empty">;
  html?: string | null;
  wordRanges?: TextRange[] | null;
  wrap: boolean;
  navHunkIdx?: number;
  navContextKey?: string;
  navRowIdx?: number;
  navSide?: "left" | "right";
  gutterBgClass: string;
  gutterStickyZ?: string;
  textColorClass: string;
  onJumpToLine?: (line: number) => void;
  singleRowEditRun?: EditableDiffRun | null;
  inlineEdit?: DiffInlineEditProps | null;
  blockAttrs?: Record<string, string | undefined>;
  onMouseEnter?: () => void;
  className?: string;
}) {
  const commentLine: DiffCommentLine | null =
    cell.lineNum === null
      ? null
      : { side: navSide === "left" ? "old" : "new", line: cell.lineNum, text: cell.text };
  const isDel = cell.kind === "del";
  const isAdd = cell.kind === "add";
  const isEmpty = cell.kind === "empty";

  const signColor = isDel ? "text-danger" : isAdd ? "text-ok" : "text-subtle";
  const rowTint = isDel
    ? "diff-row-del"
    : isAdd
      ? "diff-row-add"
      : isEmpty
        ? "bg-surface/40"
        : "";
  const barClass = isDel ? "diff-bar-del" : isAdd ? "diff-bar-add" : "";
  const wordClass = isDel ? "diff-word-del" : "diff-word-add";

  const renderedHtml = useMemo(() => {
    if (wordRanges && wordRanges.length > 0) {
      return applyWordHighlightsToHtml(html ?? null, cell.text, wordRanges, wordClass);
    }
    return html ?? null;
  }, [html, cell.text, wordRanges, wordClass]);

  const contentClass = `relative z-[2] flex-1 select-text pr-2.5 pl-1 ${textColorClass} ${
    wrap ? "min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre"
  }`;

  const navAttrs =
    cell.kind !== "empty" && (navHunkIdx !== undefined || navContextKey !== undefined)
      ? {
          "data-diff-code-line": "",
          ...(navHunkIdx !== undefined ? { "data-diff-hunk": navHunkIdx } : {}),
          ...(navContextKey !== undefined ? { "data-diff-context-gap": navContextKey } : {}),
          "data-diff-line": navRowIdx,
          "data-diff-side": navSide,
        }
      : {};

  const canSingleRowEdit = Boolean(singleRowEditRun && inlineEdit);
  const isEditingThisRow = Boolean(
    canSingleRowEdit && inlineEdit?.activeRunId === singleRowEditRun?.runId,
  );

  const handleCellClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!canSingleRowEdit || !singleRowEditRun || !inlineEdit) return;
    if (event.metaKey || event.ctrlKey || isEditingThisRow) return;
    const sel = typeof window !== "undefined" ? window.getSelection() : null;
    if (sel && !sel.isCollapsed) return;
    const lineEl = event.currentTarget.querySelector<HTMLElement>("[data-diff-code-line]");
    const offset = measureRunClickOffset(singleRowEditRun, 0, lineEl, event.clientX, event.clientY);
    inlineEdit.onActivateRun(singleRowEditRun, offset);
  };

  return (
    <div
      data-diff-old-line={navSide === "left" ? cell.lineNum ?? undefined : undefined}
      data-diff-new-line={navSide === "right" ? cell.lineNum ?? undefined : undefined}
      onMouseEnter={onMouseEnter}
      {...blockAttrs}
      className={`group/diff-line flex items-stretch ${
        wrap ? "min-w-0 min-h-[var(--code-line-height)]" : "h-[var(--code-line-height)] min-h-[var(--code-line-height)] min-w-full"
      } ${rowTint} ${className}`}
    >
      <div className={`shrink-0 ${wrap ? "" : `helm-diff-sticky-gutter sticky left-0 ${gutterStickyZ} ${gutterBgClass}`}`}>
        <div className={`flex h-full items-start ${wrap ? "" : rowTint}`}>
          <span aria-hidden="true" className="diff-gutter-rail-spacer shrink-0" />
          <DiffCommentButton line={commentLine} />
          <DiffBlameCell side={navSide === "left" ? "old" : "new"} line={cell.lineNum} />
          <span aria-hidden="true" className={`w-[2.5px] shrink-0 self-stretch ${barClass}`} />
          <button
            type="button"
            disabled={!onJumpToLine || cell.lineNum === null}
            onClick={() => {
              if (onJumpToLine && cell.lineNum !== null) onJumpToLine(cell.lineNum);
            }}
            title={
              onJumpToLine && cell.lineNum !== null
                ? msg("跳转到第 {line} 行", { line: cell.lineNum })
                : undefined
            }
            className={`inline-flex h-[var(--code-line-height)] min-w-[2.75rem] shrink-0 self-start select-none items-center justify-end px-1.5 text-right font-mono text-code-sm tabular-nums text-subtle disabled:opacity-100 ${
              onJumpToLine && cell.lineNum !== null
                ? "hover:text-blue focus-visible:outline-none focus-visible:text-blue"
                : ""
            }`}
          >
            {cell.lineNum ?? ""}
          </button>
          <span className={`w-4 shrink-0 self-start select-none text-center leading-[var(--code-line-height)] ${signColor}`}>
            {isDel ? "−" : isAdd ? "+" : " "}
          </span>
        </div>
      </div>
      {canSingleRowEdit ? (
        <div
          onClick={handleCellClick}
          className={`relative flex min-w-0 flex-1 items-stretch ${
            isEditingThisRow ? "bg-[var(--code-active-line)]" : "cursor-text"
          }`}
        >
          {renderedHtml !== null ? (
            <span
              {...navAttrs}
              className={contentClass}
              dangerouslySetInnerHTML={{
                __html: renderedHtml.length > 0 ? renderedHtml : "\u200B",
              }}
            />
          ) : (
            <span {...navAttrs} className={contentClass}>
              {cell.text.length > 0 ? cell.text : "\u200B"}
            </span>
          )}
          {isEditingThisRow && singleRowEditRun && inlineEdit && (
            <DiffRunTextarea
              run={singleRowEditRun}
              wrap={wrap}
              paddingClass="pl-1 pr-2.5"
              inlineEdit={inlineEdit}
            />
          )}
        </div>
      ) : renderedHtml !== null ? (
        <span
          {...navAttrs}
          className={contentClass}
          dangerouslySetInnerHTML={{
            __html: renderedHtml.length > 0 ? renderedHtml : "\u200B",
          }}
        />
      ) : (
        <span {...navAttrs} className={contentClass}>
          {cell.text.length > 0 ? cell.text : "\u200B"}
        </span>
      )}
    </div>
  );
}

/**
 * Shared side-by-side diff rows renderer used for both real hunks and expanded unchanged lines.
 * Supports both wrapped two-column grids, horizontally synchronized panes, and Option A in-place editing.
 */
export function SplitDiffView({
  rows,
  highlighted,
  wordDiffs,
  wrap,
  hlClassName = "hljs",
  navHunkIdx,
  navContextKey,
  bgClass = "bg-code-block",
  gutterBgClass = "bg-code-block",
  textColorClass = "text-ink",
  isContext = false,
  onJumpToLine,
  inlineEdit = null,
  blockRevert = null,
  splitRatio = DEFAULT_DIFF_SPLIT_RATIO,
  onSplitRatioChange,
  onSplitVisualResize,
}: {
  rows: readonly SplitDiffRow[];
  highlighted: { left: (string | null)[]; right: (string | null)[] } | null;
  wordDiffs?: { left: (TextRange[] | null)[]; right: (TextRange[] | null)[] } | null;
  wrap: boolean;
  hlClassName?: string;
  navHunkIdx?: number;
  navContextKey?: string;
  bgClass?: string;
  gutterBgClass?: string;
  textColorClass?: string;
  isContext?: boolean;
  onJumpToLine?: (line: number) => void;
  inlineEdit?: DiffInlineEditProps | null;
  blockRevert?: DiffBlockRevertProps | null;
  splitRatio?: number;
  onSplitRatioChange?: (ratio: number) => void;
  onSplitVisualResize?: () => void;
}) {
  const splitContainerRef = useRef<HTMLDivElement>(null);
  const leftRef = useRef<HTMLDivElement>(null);
  const rightRef = useRef<HTMLDivElement>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const splitDragCleanupRef = useRef<(() => void) | null>(null);
  const pending = useRef<{ left: number | null; right: number | null }>({
    left: null,
    right: null,
  });
  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      splitDragCleanupRef.current?.();
    };
  }, []);
  const [hoveredBlockIdx, setHoveredBlockIdx] = useState<number | null>(null);
  const [previewBlockIdx, setPreviewBlockIdx] = useState<number | null>(null);
  const gutterStickyZ = isContext ? "z-[1]" : "z-[4]";

  const revertibleBlocks = useMemo(
    () => (blockRevert ? blockRevert.blocks.filter((b) => !b.marker.truncated) : []),
    [blockRevert],
  );
  useEffect(() => {
    setHoveredBlockIdx(null);
    setPreviewBlockIdx(null);
  }, [rows, revertibleBlocks]);
  const blockByRowIdx = useMemo(() => {
    if (revertibleBlocks.length === 0) return null;
    const map = new Array<DiffChangeBlock | null>(rows.length).fill(null);
    for (const block of revertibleBlocks) {
      for (let i = block.splitRowStart; i < block.splitRowEnd && i < rows.length; i += 1) {
        map[i] = block;
      }
    }
    return map;
  }, [revertibleBlocks, rows.length]);

  const clearBlockHover = useCallback(() => {
    setHoveredBlockIdx(null);
    setPreviewBlockIdx(null);
  }, []);

  const getSplitCellBlockAttrs = (
    rowIdx: number,
    side: "left" | "right",
    cellKind: "context" | "del" | "add" | "empty",
  ): Record<string, string | undefined> | undefined => {
    const block = blockByRowIdx?.[rowIdx] ?? null;
    if (!block || cellKind === "empty" || cellKind === "context") return undefined;
    const sideCount =
      side === "left" ? block.marker.oldLines.length : block.marker.newLines.length;
    if (sideCount === 0) return undefined;
    const isHovered = hoveredBlockIdx === block.blockIndex;
    const isPreview = previewBlockIdx === block.blockIndex;
    return {
      "data-diff-change-block": block.key,
      "data-change-kind": block.marker.kind,
      ...(isHovered || isPreview ? { "data-block-hovered": "true" } : {}),
      ...(isPreview ? { "data-block-revert-preview": "true" } : {}),
      ...(rowIdx === block.splitRowStart ? { "data-block-first": "true" } : {}),
      ...(rowIdx === block.splitRowStart + sideCount - 1 ? { "data-block-last": "true" } : {}),
    };
  };

  const handleRowHover = (rowIdx: number) => {
    if (!blockByRowIdx) return;
    const block = blockByRowIdx[rowIdx];
    setHoveredBlockIdx(block ? block.blockIndex : null);
  };

  const renderBlockButton = (block: DiffChangeBlock) => (
    <DiffBlockRevertButton
      block={block}
      hovered={hoveredBlockIdx === block.blockIndex}
      preview={previewBlockIdx === block.blockIndex}
      reverting={blockRevert?.revertingKey === block.key}
      onHoverStart={() => setHoveredBlockIdx(block.blockIndex)}
      onPreviewStart={() => setPreviewBlockIdx(block.blockIndex)}
      onPreviewEnd={() =>
        setPreviewBlockIdx((prev) => (prev === block.blockIndex ? null : prev))
      }
      onRevert={() => {
        clearBlockHover();
        blockRevert?.onRevertBlock(block);
      }}
    />
  );

  const syncScroll = (side: "left" | "right", source: HTMLDivElement) => {
    const expected = pending.current[side];
    pending.current[side] = null;
    if (expected !== null && expected === source.scrollLeft) return;
    const otherSide = side === "left" ? "right" : "left";
    const target = otherSide === "left" ? leftRef.current : rightRef.current;
    if (!target || target.scrollLeft === source.scrollLeft) return;
    const previous = target.scrollLeft;
    target.scrollLeft = source.scrollLeft;
    if (target.scrollLeft !== previous) pending.current[otherSide] = target.scrollLeft;
  };

  const contextAttr = isContext ? { "data-diff-context-lines": "" } : {};

  const rightSegments = useMemo(() => {
    if (wrap || !inlineEdit || navHunkIdx === undefined) return null;
    const runs = extractSplitEditableRuns(navHunkIdx, rows);
    const runByStart = new Map(runs.map((r) => [r.rowStart, r]));
    const segments: Array<
      | { kind: "empty"; rowIdx: number }
      | { kind: "run"; run: EditableDiffRun }
    > = [];
    let i = 0;
    while (i < rows.length) {
      const run = runByStart.get(i);
      if (run) {
        segments.push({ kind: "run", run });
        i = run.rowEnd;
      } else {
        segments.push({ kind: "empty", rowIdx: i });
        i += 1;
      }
    }
    return segments;
  }, [inlineEdit, navHunkIdx, rows, wrap]);

  const renderWrapRow = (row: SplitDiffRow, rowIdx: number) => {
    const singleRowEditRun: EditableDiffRun | null =
      inlineEdit &&
      navHunkIdx !== undefined &&
      row.right.kind !== "empty" &&
      row.right.lineNum !== null
        ? {
            runId: `sw:${navHunkIdx}:${rowIdx}`,
            hunkIdx: navHunkIdx,
            rowStart: rowIdx,
            rowEnd: rowIdx + 1,
            startLine: row.right.lineNum,
            endLine: row.right.lineNum,
            text: row.right.text,
          }
        : null;
    return (
      <div key={rowIdx} className="diff-split-grid min-h-[var(--code-line-height)]">
        <SplitCell
          cell={row.left}
          html={highlighted?.left[rowIdx]}
          wordRanges={wordDiffs?.left[rowIdx]}
          wrap
          navHunkIdx={navHunkIdx}
          navContextKey={navContextKey}
          navRowIdx={rowIdx}
          navSide="left"
          gutterBgClass={gutterBgClass}
          gutterStickyZ={gutterStickyZ}
          textColorClass={textColorClass}
          onJumpToLine={onJumpToLine}
          blockAttrs={getSplitCellBlockAttrs(rowIdx, "left", row.left.kind)}
          onMouseEnter={blockByRowIdx ? () => handleRowHover(rowIdx) : undefined}
          className="border-r border-line"
        />
        <SplitCell
          cell={row.right}
          html={highlighted?.right[rowIdx]}
          wordRanges={wordDiffs?.right[rowIdx]}
          wrap
          navHunkIdx={navHunkIdx}
          navContextKey={navContextKey}
          navRowIdx={rowIdx}
          navSide="right"
          gutterBgClass={gutterBgClass}
          gutterStickyZ={gutterStickyZ}
          textColorClass={textColorClass}
          onJumpToLine={onJumpToLine}
          singleRowEditRun={singleRowEditRun}
          inlineEdit={inlineEdit}
          blockAttrs={getSplitCellBlockAttrs(rowIdx, "right", row.right.kind)}
          onMouseEnter={blockByRowIdx ? () => handleRowHover(rowIdx) : undefined}
        />
      </div>
    );
  };

  const renderSplitDivider = () => {
    if (!onSplitRatioChange) return null;
    const clampedPct = Math.round(clampDiffSplitRatio(splitRatio) * 100);
    return (
      <div
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label={msg("调整左右对比宽度")}
        aria-valuenow={clampedPct}
        aria-valuemin={Math.round(MIN_DIFF_SPLIT_RATIO * 100)}
        aria-valuemax={Math.round(MAX_DIFF_SPLIT_RATIO * 100)}
        onMouseDown={(event) => {
          const containerEl = splitContainerRef.current;
          if (!containerEl) return;
          const scopeEl =
            containerEl.closest<HTMLElement>("[data-diff-split-scope]") ?? containerEl;
          splitDragCleanupRef.current?.();
          splitDragCleanupRef.current = startDiffSplitResize(event, {
            containerEl,
            scopeEl,
            currentRatio: splitRatio,
            onCommit: onSplitRatioChange,
            onVisualResize: onSplitVisualResize,
          });
        }}
        onDoubleClick={(event) => {
          event.stopPropagation();
          onSplitRatioChange(DEFAULT_DIFF_SPLIT_RATIO);
          onSplitVisualResize?.();
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft") {
            event.preventDefault();
            onSplitRatioChange(clampDiffSplitRatio(splitRatio - 0.05));
            onSplitVisualResize?.();
          } else if (event.key === "ArrowRight") {
            event.preventDefault();
            onSplitRatioChange(clampDiffSplitRatio(splitRatio + 0.05));
            onSplitVisualResize?.();
          } else if (event.key === "Home" || event.key === "0") {
            event.preventDefault();
            onSplitRatioChange(DEFAULT_DIFF_SPLIT_RATIO);
            onSplitVisualResize?.();
          }
        }}
        className="diff-split-resizer"
      />
    );
  };

  if (wrap) {
    const wrapSegments: Array<
      | { kind: "row"; rowIdx: number }
      | { kind: "block"; block: DiffChangeBlock }
    > = [];
    if (revertibleBlocks.length > 0) {
      const byStart = new Map(revertibleBlocks.map((b) => [b.splitRowStart, b]));
      let i = 0;
      while (i < rows.length) {
        const block = byStart.get(i);
        if (block) {
          wrapSegments.push({ kind: "block", block });
          i = block.splitRowEnd;
        } else {
          wrapSegments.push({ kind: "row", rowIdx: i });
          i += 1;
        }
      }
    }

    return (
      <div
        ref={splitContainerRef}
        {...contextAttr}
        onMouseLeave={blockByRowIdx ? clearBlockHover : undefined}
        onMouseDown={(event) => {
          if (event.target instanceof HTMLTextAreaElement) return;
          dragCleanupRef.current?.();
          dragCleanupRef.current = startDragSelectionAutoScroll(event, {
            selectionScope: splitContainerRef.current,
          });
        }}
        className={`relative ${hlClassName} ${bgClass} font-mono text-code leading-[var(--code-line-height)]`}
      >
        {renderSplitDivider()}
        {revertibleBlocks.length > 0
          ? wrapSegments.map((seg) =>
              seg.kind === "row" ? (
                renderWrapRow(rows[seg.rowIdx], seg.rowIdx)
              ) : (
                <div key={`blk-${seg.block.key}`} className="relative">
                  <div
                    style={
                      seg.block.marker.kind === "delete"
                        ? undefined
                        : { left: "var(--diff-split-left, 50%)" }
                    }
                    className={`diff-block-rail inset-y-0 ${
                      seg.block.marker.kind === "delete" ? "left-0" : ""
                    }`}
                  >
                    {renderBlockButton(seg.block)}
                  </div>
                  {rows
                    .slice(seg.block.splitRowStart, seg.block.splitRowEnd)
                    .map((row, offset) => renderWrapRow(row, seg.block.splitRowStart + offset))}
                </div>
              ),
            )
          : rows.map((row, rowIdx) => renderWrapRow(row, rowIdx))}
      </div>
    );
  }

  const leftBlocks = revertibleBlocks.filter((b) => b.marker.kind === "delete");
  const rightBlocks = revertibleBlocks.filter((b) => b.marker.kind !== "delete");

  return (
    <div
      ref={splitContainerRef}
      {...contextAttr}
      onMouseLeave={blockByRowIdx ? clearBlockHover : undefined}
      className={`relative ${hlClassName} ${bgClass} diff-split-grid font-mono text-code leading-[var(--code-line-height)]`}
    >
      {renderSplitDivider()}
      <div className="relative min-w-0 border-r border-line">
        {leftBlocks.map((block) => (
          <div
            key={`rail-l-${block.key}`}
            className="diff-block-rail left-0"
            style={{
              top: `calc(${block.splitRowStart} * var(--code-line-height))`,
              height: `calc(${block.splitRowEnd - block.splitRowStart} * var(--code-line-height))`,
            }}
          >
            {renderBlockButton(block)}
          </div>
        ))}
        <div
          ref={leftRef}
          className="overflow-x-auto"
          onScroll={(event) => syncScroll("left", event.currentTarget)}
          onMouseDown={(event) => {
            if (event.target instanceof HTMLTextAreaElement) return;
            dragCleanupRef.current?.();
            dragCleanupRef.current = startDragSelectionAutoScroll(event, {
              hScroller: leftRef.current,
              selectionScope: leftRef.current,
              lockSiblingEl: rightRef.current,
            });
          }}
        >
          <div className="w-max min-w-full">
            {rows.map((row, index) => (
              <SplitCell
                key={index}
                cell={row.left}
                html={highlighted?.left[index]}
                wordRanges={wordDiffs?.left[index]}
                wrap={false}
                navHunkIdx={navHunkIdx}
                navContextKey={navContextKey}
                navRowIdx={index}
                navSide="left"
                gutterBgClass={gutterBgClass}
                gutterStickyZ={gutterStickyZ}
                textColorClass={textColorClass}
                onJumpToLine={onJumpToLine}
                blockAttrs={getSplitCellBlockAttrs(index, "left", row.left.kind)}
                onMouseEnter={blockByRowIdx ? () => handleRowHover(index) : undefined}
              />
            ))}
          </div>
        </div>
      </div>
      <div className="relative min-w-0">
        {rightBlocks.map((block) => (
          <div
            key={`rail-r-${block.key}`}
            className="diff-block-rail left-0"
            style={{
              top: `calc(${block.splitRowStart} * var(--code-line-height))`,
              height: `calc(${block.splitRowEnd - block.splitRowStart} * var(--code-line-height))`,
            }}
          >
            {renderBlockButton(block)}
          </div>
        ))}
        <div
          ref={rightRef}
          className="min-w-0 overflow-x-auto"
          onScroll={(event) => syncScroll("right", event.currentTarget)}
          onMouseDown={(event) => {
            if (event.target instanceof HTMLTextAreaElement) return;
            dragCleanupRef.current?.();
            dragCleanupRef.current = startDragSelectionAutoScroll(event, {
              hScroller: rightRef.current,
              selectionScope: rightRef.current,
              lockSiblingEl: leftRef.current,
            });
          }}
        >
          <div className="w-max min-w-full">
            {rightSegments && inlineEdit ? (
              rightSegments.map((seg) => {
                if (seg.kind === "empty") {
                  const index = seg.rowIdx;
                  return (
                    <SplitCell
                      key={`e-${index}`}
                      cell={rows[index].right}
                      html={highlighted?.right[index]}
                      wordRanges={wordDiffs?.right[index]}
                      wrap={false}
                      navHunkIdx={navHunkIdx}
                      navContextKey={navContextKey}
                      navRowIdx={index}
                      navSide="right"
                      gutterBgClass={gutterBgClass}
                      gutterStickyZ={gutterStickyZ}
                      textColorClass={textColorClass}
                      onJumpToLine={onJumpToLine}
                      blockAttrs={getSplitCellBlockAttrs(index, "right", rows[index].right.kind)}
                      onMouseEnter={blockByRowIdx ? () => handleRowHover(index) : undefined}
                    />
                  );
                }
                const { run } = seg;
                const isActive = inlineEdit.activeRunId === run.runId;
                return (
                  <div key={run.runId} className="flex min-w-full items-stretch">
                    <div className={`helm-diff-sticky-gutter sticky left-0 ${gutterStickyZ} shrink-0 ${gutterBgClass}`}>
                      {rows.slice(run.rowStart, run.rowEnd).map((row, offsetIdx) => {
                        const rowIdx = run.rowStart + offsetIdx;
                        const cell = row.right;
                        const isAdd = cell.kind === "add";
                        const rowTint = isAdd ? "diff-row-add" : "";
                        const barClass = isAdd ? "diff-bar-add" : "";
                        const signColor = isAdd ? "text-ok" : "text-subtle";
                        const commentLine: DiffCommentLine | null =
                          cell.lineNum === null ? null : { side: "new", line: cell.lineNum, text: cell.text };
                        const cellBlockAttrs = getSplitCellBlockAttrs(rowIdx, "right", cell.kind);
                        return (
                          <div
                            key={offsetIdx}
                            onMouseEnter={blockByRowIdx ? () => handleRowHover(rowIdx) : undefined}
                            {...cellBlockAttrs}
                            className={`group/diff-line flex h-[var(--code-line-height)] items-start ${rowTint}`}
                          >
                            <span aria-hidden="true" className="diff-gutter-rail-spacer shrink-0" />
                            <DiffCommentButton line={commentLine} />
                            <DiffBlameCell side="new" line={cell.lineNum} />
                            <span aria-hidden="true" className={`w-[2.5px] shrink-0 self-stretch ${barClass}`} />
                            <button
                              type="button"
                              disabled={!onJumpToLine || cell.lineNum === null}
                              onClick={() => {
                                if (onJumpToLine && cell.lineNum !== null) onJumpToLine(cell.lineNum);
                              }}
                              title={
                                onJumpToLine && cell.lineNum !== null
                                  ? msg("跳转到第 {line} 行", { line: cell.lineNum })
                                  : undefined
                              }
                              className={`inline-flex h-[var(--code-line-height)] min-w-[2.75rem] shrink-0 self-start select-none items-center justify-end px-1.5 text-right font-mono text-code-sm tabular-nums text-subtle disabled:opacity-100 ${
                                onJumpToLine && cell.lineNum !== null
                                  ? "hover:text-blue focus-visible:outline-none focus-visible:text-blue"
                                  : ""
                              }`}
                            >
                              {cell.lineNum ?? ""}
                            </button>
                            <span className={`w-4 shrink-0 self-start select-none text-center leading-[var(--code-line-height)] ${signColor}`}>
                              {isAdd ? "+" : " "}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                    <div className={`relative min-w-0 flex-1 ${isActive ? "" : "cursor-text"}`}>
                      {rows.slice(run.rowStart, run.rowEnd).map((row, offsetIdx) => {
                        const rowIdx = run.rowStart + offsetIdx;
                        const cell = row.right;
                        const isAdd = cell.kind === "add";
                        const rowTint = isAdd ? "diff-row-add" : "";
                        const rawHtml = highlighted?.right[rowIdx] ?? null;
                        const ranges = wordDiffs?.right[rowIdx];
                        const renderedHtml =
                          ranges && ranges.length > 0
                            ? applyWordHighlightsToHtml(rawHtml, cell.text, ranges, "diff-word-add")
                            : rawHtml;
                        const cellBlockAttrs = getSplitCellBlockAttrs(rowIdx, "right", cell.kind);
                        return (
                          <div
                            key={rowIdx}
                            data-diff-new-line={cell.lineNum ?? undefined}
                            onMouseEnter={blockByRowIdx ? () => handleRowHover(rowIdx) : undefined}
                            {...cellBlockAttrs}
                            onClick={(event) => {
                              if (event.metaKey || event.ctrlKey || isActive) return;
                              const sel = typeof window !== "undefined" ? window.getSelection() : null;
                              if (sel && !sel.isCollapsed) return;
                              const lineEl = event.currentTarget.querySelector<HTMLElement>("[data-diff-code-line]");
                              const offset = measureRunClickOffset(
                                run,
                                offsetIdx,
                                lineEl,
                                event.clientX,
                                event.clientY,
                              );
                              inlineEdit.onActivateRun(run, offset);
                            }}
                            className={`flex h-[var(--code-line-height)] min-w-full items-stretch ${rowTint}`}
                          >
                            {renderedHtml !== null ? (
                              <span
                                data-diff-code-line=""
                                data-diff-hunk={navHunkIdx}
                                data-diff-line={rowIdx}
                                data-diff-side="right"
                                className={`relative z-[2] flex-1 select-text whitespace-pre pl-1 pr-2.5 ${textColorClass}`}
                                dangerouslySetInnerHTML={{
                                  __html: renderedHtml.length > 0 ? renderedHtml : "\u200B",
                                }}
                              />
                            ) : (
                              <span
                                data-diff-code-line=""
                                data-diff-hunk={navHunkIdx}
                                data-diff-line={rowIdx}
                                data-diff-side="right"
                                className={`relative z-[2] flex-1 select-text whitespace-pre pl-1 pr-2.5 ${textColorClass}`}
                              >
                                {cell.text.length > 0 ? cell.text : "\u200B"}
                              </span>
                            )}
                          </div>
                        );
                      })}
                      {isActive && (
                        <DiffRunTextarea
                          run={run}
                          wrap={false}
                          paddingClass="pl-1 pr-2.5"
                          inlineEdit={inlineEdit}
                          hScrollerRef={rightRef}
                          lockSiblingRef={leftRef}
                        />
                      )}
                    </div>
                  </div>
                );
              })
            ) : (
              rows.map((row, index) => (
                <SplitCell
                  key={index}
                  cell={row.right}
                  html={highlighted?.right[index]}
                  wordRanges={wordDiffs?.right[index]}
                  wrap={false}
                  navHunkIdx={navHunkIdx}
                  navContextKey={navContextKey}
                  navRowIdx={index}
                  navSide="right"
                  gutterBgClass={gutterBgClass}
                  gutterStickyZ={gutterStickyZ}
                  textColorClass={textColorClass}
                  onJumpToLine={onJumpToLine}
                  blockAttrs={getSplitCellBlockAttrs(index, "right", row.right.kind)}
                  onMouseEnter={blockByRowIdx ? () => handleRowHover(index) : undefined}
                />
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Shared unified diff rows renderer used for real hunks (dual or single gutter),
 * expanded unchanged lines, and Option A in-place editing on non-deleted lines.
 */
export function UnifiedDiffRows({
  lines,
  highlighted,
  wordDiffs,
  wrap,
  gutterMode = "dual",
  hlClassName = "hljs",
  navHunkIdx,
  navContextKey,
  bgClass = "bg-code-block",
  gutterBgClass = "bg-code-block",
  textColorClass = "text-ink",
  isContext = false,
  onJumpToLine,
  inlineEdit = null,
  blockRevert = null,
}: {
  lines: readonly GitDiffLine[];
  highlighted: (string | null)[] | null;
  wordDiffs?: (TextRange[] | null)[] | null;
  wrap: boolean;
  gutterMode?: "dual" | "single";
  hlClassName?: string;
  navHunkIdx?: number;
  navContextKey?: string;
  bgClass?: string;
  gutterBgClass?: string;
  textColorClass?: string;
  isContext?: boolean;
  onJumpToLine?: (line: number) => void;
  inlineEdit?: DiffInlineEditProps | null;
  blockRevert?: DiffBlockRevertProps | null;
}) {
  const contextAttr = isContext ? { "data-diff-context-lines": "" } : {};
  const stickyZ = gutterMode === "single" || isContext ? "z-[1]" : "z-[4]";
  const unifiedScrollRef = useRef<HTMLDivElement>(null);
  const unifiedWrapRef = useRef<HTMLDivElement>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const [hoveredBlockIdx, setHoveredBlockIdx] = useState<number | null>(null);
  const [previewBlockIdx, setPreviewBlockIdx] = useState<number | null>(null);
  useEffect(() => () => { dragCleanupRef.current?.(); }, []);

  const revertibleBlocks = useMemo(
    () => (blockRevert ? blockRevert.blocks.filter((b) => !b.marker.truncated) : []),
    [blockRevert],
  );
  useEffect(() => {
    setHoveredBlockIdx(null);
    setPreviewBlockIdx(null);
  }, [lines, revertibleBlocks]);
  const blockByLineIdx = useMemo(() => {
    if (revertibleBlocks.length === 0) return null;
    const map = new Array<DiffChangeBlock | null>(lines.length).fill(null);
    for (const block of revertibleBlocks) {
      for (let i = block.lineStart; i < block.lineEnd && i < lines.length; i += 1) {
        map[i] = block;
      }
    }
    return map;
  }, [lines.length, revertibleBlocks]);

  const clearBlockHover = useCallback(() => {
    setHoveredBlockIdx(null);
    setPreviewBlockIdx(null);
  }, []);

  const getLineBlockAttrs = (lineIdx: number): Record<string, string | undefined> | undefined => {
    const block = blockByLineIdx?.[lineIdx] ?? null;
    if (!block) return undefined;
    const isHovered = hoveredBlockIdx === block.blockIndex;
    const isPreview = previewBlockIdx === block.blockIndex;
    return {
      "data-diff-change-block": block.key,
      "data-change-kind": block.marker.kind,
      ...(isHovered || isPreview ? { "data-block-hovered": "true" } : {}),
      ...(isPreview ? { "data-block-revert-preview": "true" } : {}),
      ...(lineIdx === block.lineStart ? { "data-block-first": "true" } : {}),
      ...(lineIdx === block.lineEnd - 1 ? { "data-block-last": "true" } : {}),
    };
  };

  const handleLineHover = (lineIdx: number) => {
    if (!blockByLineIdx) return;
    const block = blockByLineIdx[lineIdx];
    setHoveredBlockIdx(block ? block.blockIndex : null);
  };

  const renderBlockButton = (block: DiffChangeBlock) => (
    <DiffBlockRevertButton
      block={block}
      hovered={hoveredBlockIdx === block.blockIndex}
      preview={previewBlockIdx === block.blockIndex}
      reverting={blockRevert?.revertingKey === block.key}
      onHoverStart={() => setHoveredBlockIdx(block.blockIndex)}
      onPreviewStart={() => setPreviewBlockIdx(block.blockIndex)}
      onPreviewEnd={() =>
        setPreviewBlockIdx((prev) => (prev === block.blockIndex ? null : prev))
      }
      onRevert={() => {
        clearBlockHover();
        blockRevert?.onRevertBlock(block);
      }}
    />
  );

  const unifiedSegments = useMemo(() => {
    if (wrap || !inlineEdit || navHunkIdx === undefined) return null;
    const runs = extractUnifiedEditableRuns(navHunkIdx, lines);
    const runByStart = new Map(runs.map((r) => [r.rowStart, r]));
    const segments: Array<
      | { kind: "readonly"; lineIdx: number }
      | { kind: "run"; run: EditableDiffRun }
    > = [];
    let i = 0;
    while (i < lines.length) {
      const run = runByStart.get(i);
      if (run) {
        segments.push({ kind: "run", run });
        i = run.rowEnd;
      } else {
        segments.push({ kind: "readonly", lineIdx: i });
        i += 1;
      }
    }
    return segments;
  }, [inlineEdit, lines, navHunkIdx, wrap]);

  const renderGutterInner = (line: GitDiffLine) => {
    const commentSide = line.type === "del" || line.newLine === null ? "old" : "new";
    const commentNumber = commentSide === "old" ? line.oldLine : line.newLine;
    const commentLine: DiffCommentLine | null =
      commentNumber === null ? null : { side: commentSide, line: commentNumber, text: line.text };
    const isAdd = line.type === "add";
    const isDel = line.type === "del";
    const barClass = isAdd ? "diff-bar-add" : isDel ? "diff-bar-del" : "";
    const sign = isAdd ? "+" : isDel ? "−" : " ";
    const signColor = isAdd ? "text-ok" : isDel ? "text-danger" : "text-subtle";
    const jumpLine = line.newLine ?? line.oldLine ?? null;

    return (
      <>
        <span aria-hidden="true" className="diff-gutter-rail-spacer shrink-0" />
        <DiffCommentButton line={commentLine} />
        <DiffBlameCell side={isDel ? "old" : "new"} line={isDel ? line.oldLine : line.newLine} />
        <span aria-hidden="true" className={`w-[2.5px] shrink-0 self-stretch ${barClass}`} />
        {gutterMode === "dual" ? (
          <>
            <span className="inline-flex h-[var(--code-line-height)] min-w-[2.75rem] shrink-0 self-start select-none items-center justify-end px-1.5 text-right font-mono text-code-sm tabular-nums text-subtle">
              {line.oldLine ?? ""}
            </span>
            <button
              type="button"
              disabled={!onJumpToLine || jumpLine === null}
              onClick={() => {
                if (onJumpToLine && jumpLine !== null) onJumpToLine(jumpLine);
              }}
              title={
                onJumpToLine && jumpLine !== null
                  ? msg("跳转到第 {line} 行", { line: jumpLine })
                  : undefined
              }
              className={`inline-flex h-[var(--code-line-height)] min-w-[2.75rem] shrink-0 self-start select-none items-center justify-end px-1.5 text-right font-mono text-code-sm tabular-nums text-subtle disabled:opacity-100 ${
                onJumpToLine && jumpLine !== null
                  ? "hover:text-blue focus-visible:outline-none focus-visible:text-blue"
                  : ""
              }`}
            >
              {line.newLine ?? ""}
            </button>
          </>
        ) : (
          <button
            type="button"
            disabled={!onJumpToLine || jumpLine === null}
            onClick={() => {
              if (onJumpToLine && jumpLine !== null) onJumpToLine(jumpLine);
            }}
            title={
              onJumpToLine && jumpLine !== null
                ? msg("跳转到第 {line} 行", { line: jumpLine })
                : undefined
            }
            className={`inline-flex h-[var(--code-line-height)] min-w-[2.75rem] shrink-0 self-start select-none items-center justify-end px-1.5 text-right font-mono text-code-sm tabular-nums text-subtle disabled:opacity-100 ${
              onJumpToLine && jumpLine !== null
                ? "hover:text-blue focus-visible:outline-none focus-visible:text-blue"
                : ""
            }`}
          >
            {jumpLine ?? ""}
          </button>
        )}
        <span className={`w-4 shrink-0 self-start select-none text-center leading-[var(--code-line-height)] ${signColor}`}>
          {sign}
        </span>
      </>
    );
  };

  const renderSingleRow = (line: GitDiffLine, lineIdx: number) => {
    const isAdd = line.type === "add";
    const isDel = line.type === "del";
    const rowTint = isAdd ? "diff-row-add" : isDel ? "diff-row-del" : "";
    const rawHtml = highlighted?.[lineIdx] ?? null;
    const ranges = wordDiffs?.[lineIdx];
    const htmlLine =
      ranges && ranges.length > 0
        ? applyWordHighlightsToHtml(rawHtml, line.text, ranges, isAdd ? "diff-word-add" : "diff-word-del")
        : rawHtml;

    const textClass = `relative z-[2] select-text pr-4 pl-1 ${textColorClass} ${
      wrap ? "min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre"
    }`;
    const navAttrs =
      navHunkIdx !== undefined || navContextKey !== undefined
        ? {
            "data-diff-code-line": "",
            ...(navHunkIdx !== undefined ? { "data-diff-hunk": navHunkIdx } : {}),
            ...(navContextKey !== undefined ? { "data-diff-context-gap": navContextKey } : {}),
            "data-diff-line": lineIdx,
            "data-diff-side": "unified",
          }
        : {};

    const wrapSingleEditRun: EditableDiffRun | null =
      wrap && inlineEdit && navHunkIdx !== undefined && !isDel && line.newLine !== null
        ? {
            runId: `uw:${navHunkIdx}:${lineIdx}`,
            hunkIdx: navHunkIdx,
            rowStart: lineIdx,
            rowEnd: lineIdx + 1,
            startLine: line.newLine,
            endLine: line.newLine,
            text: line.text,
          }
        : null;
    const isEditingWrapRow = Boolean(
      wrapSingleEditRun && inlineEdit?.activeRunId === wrapSingleEditRun.runId,
    );
    const lineBlockAttrs = getLineBlockAttrs(lineIdx);

    return (
      <div
        key={`${navHunkIdx ?? navContextKey ?? "ctx"}-${line.oldLine ?? "x"}-${line.newLine ?? "x"}-${lineIdx}`}
        data-diff-old-line={line.oldLine ?? undefined}
        data-diff-new-line={line.newLine ?? undefined}
        onMouseEnter={blockByLineIdx ? () => handleLineHover(lineIdx) : undefined}
        {...lineBlockAttrs}
        className={`group/diff-line flex ${
          wrap ? "min-h-[var(--code-line-height)]" : "h-[var(--code-line-height)] min-h-[var(--code-line-height)]"
        } min-w-full items-stretch ${rowTint}`}
      >
        <div className={`shrink-0 ${wrap ? "" : `helm-diff-sticky-gutter sticky left-0 ${stickyZ} ${gutterBgClass}`}`}>
          <div className={`flex h-full items-start ${wrap ? "" : rowTint}`}>
            {renderGutterInner(line)}
          </div>
        </div>
        {wrapSingleEditRun && inlineEdit ? (
          <div
            onClick={(event) => {
              if (event.metaKey || event.ctrlKey || isEditingWrapRow) return;
              const sel = typeof window !== "undefined" ? window.getSelection() : null;
              if (sel && !sel.isCollapsed) return;
              const lineEl = event.currentTarget.querySelector<HTMLElement>("[data-diff-code-line]");
              const offset = measureRunClickOffset(wrapSingleEditRun, 0, lineEl, event.clientX, event.clientY);
              inlineEdit.onActivateRun(wrapSingleEditRun, offset);
            }}
            className={`relative flex min-w-0 flex-1 items-stretch ${
              isEditingWrapRow ? "bg-[var(--code-active-line)]" : "cursor-text"
            }`}
          >
            {htmlLine !== null ? (
              <span
                {...navAttrs}
                className={textClass}
                dangerouslySetInnerHTML={{
                  __html: htmlLine.length > 0 ? htmlLine : "\u200B",
                }}
              />
            ) : (
              <span {...navAttrs} className={textClass}>
                {line.text.length > 0 ? line.text : "\u200B"}
              </span>
            )}
            {isEditingWrapRow && (
              <DiffRunTextarea
                run={wrapSingleEditRun}
                wrap
                paddingClass="pl-1 pr-4"
                inlineEdit={inlineEdit}
              />
            )}
          </div>
        ) : htmlLine !== null ? (
          <span
            {...navAttrs}
            className={textClass}
            dangerouslySetInnerHTML={{
              __html: htmlLine.length > 0 ? htmlLine : "\u200B",
            }}
          />
        ) : (
          <span {...navAttrs} className={textClass}>
            {line.text.length > 0 ? line.text : "\u200B"}
          </span>
        )}
      </div>
    );
  };

  if (wrap) {
    const wrapSegments: Array<
      | { kind: "line"; lineIdx: number }
      | { kind: "block"; block: DiffChangeBlock }
    > = [];
    if (revertibleBlocks.length > 0) {
      const byStart = new Map(revertibleBlocks.map((b) => [b.lineStart, b]));
      let i = 0;
      while (i < lines.length) {
        const block = byStart.get(i);
        if (block) {
          wrapSegments.push({ kind: "block", block });
          i = block.lineEnd;
        } else {
          wrapSegments.push({ kind: "line", lineIdx: i });
          i += 1;
        }
      }
    }

    return (
      <div
        ref={unifiedWrapRef}
        {...contextAttr}
        onMouseLeave={blockByLineIdx ? clearBlockHover : undefined}
        onMouseDown={(event) => {
          if (event.target instanceof HTMLTextAreaElement) return;
          dragCleanupRef.current?.();
          dragCleanupRef.current = startDragSelectionAutoScroll(event, {
            selectionScope: unifiedWrapRef.current,
          });
        }}
        className={`${hlClassName} ${bgClass} font-mono text-code leading-[var(--code-line-height)]`}
      >
        <div className="min-w-0">
          {revertibleBlocks.length > 0
            ? wrapSegments.map((seg) =>
                seg.kind === "line" ? (
                  renderSingleRow(lines[seg.lineIdx], seg.lineIdx)
                ) : (
                  <div key={`blk-${seg.block.key}`} className="relative">
                    <div className="diff-block-rail inset-y-0 left-0">
                      {renderBlockButton(seg.block)}
                    </div>
                    {lines
                      .slice(seg.block.lineStart, seg.block.lineEnd)
                      .map((line, offset) => renderSingleRow(line, seg.block.lineStart + offset))}
                  </div>
                ),
              )
            : lines.map((line, lineIdx) => renderSingleRow(line, lineIdx))}
        </div>
      </div>
    );
  }

  return (
    <div
      className="relative"
      onMouseLeave={blockByLineIdx ? clearBlockHover : undefined}
    >
      {revertibleBlocks.map((block) => (
        <div
          key={`rail-${block.key}`}
          className="diff-block-rail left-0"
          style={{
            top: `calc(${block.lineStart} * var(--code-line-height))`,
            height: `calc(${block.lineEnd - block.lineStart} * var(--code-line-height))`,
          }}
        >
          {renderBlockButton(block)}
        </div>
      ))}
      <div
        ref={unifiedScrollRef}
        {...contextAttr}
        onMouseDown={(event) => {
          if (event.target instanceof HTMLTextAreaElement) return;
          dragCleanupRef.current?.();
          dragCleanupRef.current = startDragSelectionAutoScroll(event, {
            hScroller: unifiedScrollRef.current,
            selectionScope: unifiedScrollRef.current,
          });
        }}
        className={`${hlClassName} overflow-x-auto ${bgClass} font-mono text-code leading-[var(--code-line-height)]`}
      >
        <div className="w-max min-w-full">
          {unifiedSegments && inlineEdit
            ? unifiedSegments.map((seg) => {
                if (seg.kind === "readonly") {
                  return renderSingleRow(lines[seg.lineIdx], seg.lineIdx);
                }
                const { run } = seg;
                const isActive = inlineEdit.activeRunId === run.runId;
                return (
                  <div key={run.runId} className="flex min-w-full items-stretch">
                    <div className={`helm-diff-sticky-gutter sticky left-0 ${stickyZ} shrink-0 ${gutterBgClass}`}>
                      {lines.slice(run.rowStart, run.rowEnd).map((line, offsetIdx) => {
                        const lineIdx = run.rowStart + offsetIdx;
                        const rowTint = line.type === "add" ? "diff-row-add" : "";
                        const lineBlockAttrs = getLineBlockAttrs(lineIdx);
                        return (
                          <div
                            key={offsetIdx}
                            onMouseEnter={blockByLineIdx ? () => handleLineHover(lineIdx) : undefined}
                            {...lineBlockAttrs}
                            className={`group/diff-line flex h-[var(--code-line-height)] items-start ${rowTint}`}
                          >
                            {renderGutterInner(line)}
                          </div>
                        );
                      })}
                    </div>
                    <div className={`relative min-w-0 flex-1 ${isActive ? "" : "cursor-text"}`}>
                      {lines.slice(run.rowStart, run.rowEnd).map((line, offsetIdx) => {
                        const lineIdx = run.rowStart + offsetIdx;
                        const isAdd = line.type === "add";
                        const rowTint = isAdd ? "diff-row-add" : "";
                        const rawHtml = highlighted?.[lineIdx] ?? null;
                        const ranges = wordDiffs?.[lineIdx];
                        const htmlLine =
                          ranges && ranges.length > 0
                            ? applyWordHighlightsToHtml(rawHtml, line.text, ranges, "diff-word-add")
                            : rawHtml;
                        const lineBlockAttrs = getLineBlockAttrs(lineIdx);
                        return (
                          <div
                            key={lineIdx}
                            data-diff-old-line={line.oldLine ?? undefined}
                            data-diff-new-line={line.newLine ?? undefined}
                            onMouseEnter={blockByLineIdx ? () => handleLineHover(lineIdx) : undefined}
                            {...lineBlockAttrs}
                            onClick={(event) => {
                              if (event.metaKey || event.ctrlKey || isActive) return;
                              const sel = typeof window !== "undefined" ? window.getSelection() : null;
                              if (sel && !sel.isCollapsed) return;
                              const lineEl = event.currentTarget.querySelector<HTMLElement>("[data-diff-code-line]");
                              const offset = measureRunClickOffset(
                                run,
                                offsetIdx,
                                lineEl,
                                event.clientX,
                                event.clientY,
                              );
                              inlineEdit.onActivateRun(run, offset);
                            }}
                            className={`flex h-[var(--code-line-height)] min-w-full items-stretch ${rowTint}`}
                          >
                            {htmlLine !== null ? (
                              <span
                                data-diff-code-line=""
                                data-diff-hunk={navHunkIdx}
                                data-diff-line={lineIdx}
                                data-diff-side="unified"
                                className={`relative z-[2] flex-1 select-text whitespace-pre pl-1 pr-4 ${textColorClass}`}
                                dangerouslySetInnerHTML={{
                                  __html: htmlLine.length > 0 ? htmlLine : "\u200B",
                                }}
                              />
                            ) : (
                              <span
                                data-diff-code-line=""
                                data-diff-hunk={navHunkIdx}
                                data-diff-line={lineIdx}
                                data-diff-side="unified"
                                className={`relative z-[2] flex-1 select-text whitespace-pre pl-1 pr-4 ${textColorClass}`}
                              >
                                {line.text.length > 0 ? line.text : "\u200B"}
                              </span>
                            )}
                          </div>
                        );
                      })}
                      {isActive && (
                        <DiffRunTextarea
                          run={run}
                          wrap={false}
                          paddingClass="pl-1 pr-4"
                          inlineEdit={inlineEdit}
                          hScrollerRef={unifiedScrollRef}
                        />
                      )}
                    </div>
                  </div>
                );
              })
            : lines.map((line, lineIdx) => renderSingleRow(line, lineIdx))}
        </div>
      </div>
    </div>
  );
}
