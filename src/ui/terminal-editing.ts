import type { IBuffer, IBufferLine, IMarker, Terminal } from "@xterm/xterm";
import type { TerminalSession, TerminalShellEditingState } from "../bridge/types";
import { isImeComposing } from "./ime";

export interface CellPos {
  row: number;
  col: number;
}

export interface PromptOrigin {
  marker: Pick<IMarker, "line" | "dispose">;
  promptText: string;
}

export interface SelectionEditPlan {
  cursorDelta: number;
  deleteCount: number;
}

interface EditableChar {
  start: CellPos;
  end: CellPos;
  text: string;
}

const MAX_LOGICAL_ROWS = 32;
const SUBMIT_OR_ABORT_RE = /[\r\n\x03\x04]/;
const BRACKETED_PASTE_RE = /^\x1b\[200~([\s\S]*)\x1b\[201~$/;
const UNDO_SEQUENCE = "\x1f";

function comparePos(a: CellPos, b: CellPos): number {
  return a.row !== b.row ? a.row - b.row : a.col - b.col;
}

function isWideWrapPadding(
  buffer: IBuffer,
  row: number,
  col: number,
  cols: number,
  maxRow: number,
): boolean {
  if (col !== cols - 1 || row >= maxRow) return false;
  const nextFirst = buffer.getLine(row + 1)?.getCell(0);
  return Boolean(nextFirst && nextFirst.getWidth() > 1 && nextFirst.getChars() !== "");
}

function rowContinuesToNext(
  buffer: IBuffer,
  row: number,
  cols: number,
  maxRow: number,
): boolean {
  const curr = buffer.getLine(row);
  const next = buffer.getLine(row + 1);
  if (!curr || !next) return false;
  if (next.isWrapped) return true;
  const nextFirst = next.getCell(0);
  if (!nextFirst || nextFirst.getChars() === "") return false;
  // ZLE may move explicitly to column 0 of the next row instead of letting xterm
  // auto-wrap. Only treat that as a continuation when every cell up to the right
  // margin is written (which excludes lines with gaps before RPROMPT or newlines).
  for (let col = 0; col < cols; col += 1) {
    const cell = curr.getCell(col);
    if (!cell) return false;
    if (cell.getWidth() === 0) continue;
    if (cell.getChars() === "") {
      if (isWideWrapPadding(buffer, row, col, cols, maxRow)) continue;
      return false;
    }
  }
  return true;
}

function findLogicalStartRow(
  buffer: IBuffer,
  cursorRow: number,
  cols: number,
  pinnedStartRow: number | null,
): number {
  let row = cursorRow;
  const minRow = pinnedStartRow !== null
    ? Math.max(pinnedStartRow, cursorRow - MAX_LOGICAL_ROWS + 1)
    : Math.max(0, cursorRow - MAX_LOGICAL_ROWS + 1);
  while (row > minRow) {
    const curr = buffer.getLine(row);
    if (!curr) break;
    if (curr.isWrapped) {
      row -= 1;
      continue;
    }
    if (pinnedStartRow !== null && rowContinuesToNext(buffer, row - 1, cols, cursorRow)) {
      row -= 1;
      continue;
    }
    break;
  }
  return row;
}

function findLogicalEndRow(
  buffer: IBuffer,
  cursorRow: number,
  cols: number,
): number {
  let row = cursorRow;
  const maxRow = Math.min(buffer.length - 1, cursorRow + MAX_LOGICAL_ROWS - 1);
  while (row < maxRow && rowContinuesToNext(buffer, row, cols, maxRow)) {
    row += 1;
  }
  return row;
}

function readPromptText(
  buffer: IBuffer,
  startRow: number,
  endPos: CellPos,
  cols: number,
): string {
  let text = "";
  for (let row = startRow; row <= endPos.row; row += 1) {
    const line = buffer.getLine(row);
    if (!line) break;
    const limit = row === endPos.row ? Math.min(endPos.col, cols) : cols;
    for (let col = 0; col < limit; col += 1) {
      const cell = line.getCell(col);
      if (!cell || cell.getWidth() === 0) continue;
      const chars = cell.getChars();
      if (chars === "" && isWideWrapPadding(buffer, row, col, cols, endPos.row)) continue;
      text += chars || " ";
    }
  }
  return text;
}

function matchPromptPrefix(
  buffer: IBuffer,
  startRow: number,
  endRow: number,
  cols: number,
  promptText: string,
): CellPos | null {
  if (!promptText) return { row: startRow, col: 0 };
  let matched = "";
  for (let row = startRow; row <= endRow; row += 1) {
    const line = buffer.getLine(row);
    if (!line) return null;
    for (let col = 0; col < cols; col += 1) {
      const cell = line.getCell(col);
      if (!cell || cell.getWidth() === 0) continue;
      const chars = cell.getChars();
      if (chars === "" && isWideWrapPadding(buffer, row, col, cols, endRow)) continue;
      matched += chars || " ";
      if (!promptText.startsWith(matched)) return null;
      if (matched.length === promptText.length) {
        const nextCol = Math.min(col + cell.getWidth(), cols);
        if (nextCol < cols) return { row, col: nextCol };
        return row < endRow ? { row: row + 1, col: 0 } : { row, col: cols };
      }
    }
  }
  return null;
}

function scanEditableChars(
  buffer: IBuffer,
  promptEnd: CellPos,
  endRow: number,
  cols: number,
): { chars: EditableChar[]; commandEnd: CellPos } {
  const chars: EditableChar[] = [];
  let row = promptEnd.row;
  let col = promptEnd.col;
  let commandEnd: CellPos = { row, col };

  while (row <= endRow) {
    const line: IBufferLine | undefined = buffer.getLine(row);
    if (!line) break;
    let stopped = false;
    while (col < cols) {
      const cell = line.getCell(col);
      if (!cell) {
        stopped = true;
        break;
      }
      const width = cell.getWidth();
      if (width === 0) {
        col += 1;
        continue;
      }
      const text = cell.getChars();
      if (text === "") {
        if (isWideWrapPadding(buffer, row, col, cols, endRow)) {
          col = cols;
          break;
        }
        stopped = true;
        break;
      }
      const endCol = Math.min(col + width, cols);
      chars.push({
        start: { row, col },
        end: { row, col: endCol },
        text,
      });
      col = endCol;
      commandEnd = { row, col };
    }
    if (stopped) break;
    row += 1;
    col = 0;
  }

  return { chars, commandEnd };
}

function hasNonEmptyCellsBetween(
  buffer: IBuffer,
  from: CellPos,
  to: CellPos,
  cols: number,
): boolean {
  for (let row = from.row; row <= to.row; row += 1) {
    const line = buffer.getLine(row);
    if (!line) continue;
    const startCol = row === from.row ? from.col : 0;
    const endCol = row === to.row ? Math.min(to.col, cols) : cols;
    for (let col = startCol; col < endCol; col += 1) {
      const cell = line.getCell(col);
      if (cell && cell.getWidth() > 0 && cell.getChars() !== "") return true;
    }
  }
  return false;
}

function boundaryIndex(chars: EditableChar[], pos: CellPos): number | null {
  for (let i = 0; i < chars.length; i += 1) {
    const cmpStart = comparePos(pos, chars[i].start);
    if (cmpStart <= 0) return i;
    if (comparePos(pos, chars[i].end) < 0) return null;
  }
  return chars.length;
}

function isColumnSelection(term: Terminal): boolean {
  const mode = (term as {
    _core?: { _selectionService?: { _activeSelectionMode?: number } };
  })._core?._selectionService?._activeSelectionMode;
  return mode === 3;
}

export function planSelectionEdit(
  term: Terminal,
  promptOrigin: PromptOrigin | null,
  lastPromptText: string | null,
): SelectionEditPlan | null {
  const buffer = term.buffer.active;
  if (buffer.type !== "normal" || term.options.disableStdin) return null;
  if (!term.hasSelection() || isColumnSelection(term)) return null;

  const rawRange = term.getSelectionPosition();
  if (!rawRange) return null;
  const rawStart: CellPos = { row: rawRange.start.y, col: rawRange.start.x };
  const rawEnd: CellPos = { row: rawRange.end.y, col: rawRange.end.x };
  const [selStart, selEnd] = comparePos(rawStart, rawEnd) <= 0
    ? [rawStart, rawEnd]
    : [rawEnd, rawStart];
  if (comparePos(selStart, selEnd) >= 0) return null;

  const cols = term.cols;
  const cursorRow = buffer.baseY + buffer.cursorY;
  const cursorPos: CellPos = { row: cursorRow, col: buffer.cursorX };

  const pinnedRow = promptOrigin && promptOrigin.marker.line >= 0 && promptOrigin.marker.line <= cursorRow
    ? promptOrigin.marker.line
    : null;
  const logicalStartRow = findLogicalStartRow(buffer, cursorRow, cols, pinnedRow);
  const logicalEndRow = findLogicalEndRow(buffer, cursorRow, cols);

  let promptEnd: CellPos | null = null;
  if (promptOrigin && pinnedRow !== null && logicalStartRow === pinnedRow) {
    promptEnd = matchPromptPrefix(buffer, logicalStartRow, logicalEndRow, cols, promptOrigin.promptText);
  }
  if (!promptEnd && lastPromptText && lastPromptText.trim().length > 0) {
    const fallbackStartRow = findLogicalStartRow(buffer, cursorRow, cols, null);
    promptEnd = matchPromptPrefix(buffer, fallbackStartRow, logicalEndRow, cols, lastPromptText);
  }
  if (!promptEnd) return null;

  const { chars, commandEnd } = scanEditableChars(buffer, promptEnd, logicalEndRow, cols);
  if (!chars.length) return null;
  if (comparePos(cursorPos, promptEnd) < 0 || comparePos(cursorPos, commandEnd) > 0) return null;
  if (comparePos(selStart, promptEnd) < 0 || comparePos(selStart, commandEnd) >= 0) return null;

  let effectiveEnd = selEnd;
  if (comparePos(selEnd, commandEnd) > 0) {
    if (selEnd.row > logicalEndRow) return null;
    if (hasNonEmptyCellsBetween(buffer, commandEnd, selEnd, cols)) return null;
    effectiveEnd = commandEnd;
  }

  const cursorIdx = boundaryIndex(chars, cursorPos);
  const selStartIdx = boundaryIndex(chars, selStart);
  const selEndIdx = boundaryIndex(chars, effectiveEnd);
  if (cursorIdx === null || selStartIdx === null || selEndIdx === null) return null;
  if (selEndIdx <= selStartIdx) return null;

  return {
    cursorDelta: selEndIdx - cursorIdx,
    deleteCount: selEndIdx - selStartIdx,
  };
}

export function buildDeleteSequence(
  plan: SelectionEditPlan,
  applicationCursorKeysMode: boolean,
  digitArgument = false,
): string {
  const right = applicationCursorKeysMode ? "\x1bOC" : "\x1b[C";
  const left = applicationCursorKeysMode ? "\x1bOD" : "\x1b[D";
  const move = plan.cursorDelta > 0
    ? right.repeat(plan.cursorDelta)
    : plan.cursorDelta < 0
      ? left.repeat(-plan.cursorDelta)
      : "";
  // In zsh/bash emacs mode, ESC <digit>... DEL deletes the entire span as one
  // atomic edit so a single Cmd+Z restores all deleted characters at once.
  const del = digitArgument && plan.deleteCount > 1
    ? `${String(plan.deleteCount).split("").map((digit) => `\x1b${digit}`).join("")}\x7f`
    : "\x7f".repeat(plan.deleteCount);
  return move + del;
}

export function isTerminalUndoShortcut(event: Pick<
  KeyboardEvent,
  "type" | "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"
>): boolean {
  return (
    event.type === "keydown" &&
    event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === "z"
  );
}

export function attachTerminalEditing(
  term: Terminal,
  opening: Promise<TerminalSession>,
  registerKeyHandler: (handler: (event: KeyboardEvent) => boolean) => () => void,
  pasteTarget: EventTarget | null = term.element ?? null,
): () => void {
  let disposed = false;
  let promptOrigin: PromptOrigin | null = null;
  let lastPromptText: string | null = null;
  let awaitingFreshPrompt = true;
  let lastBufferType = term.buffer.active.type;
  let mutationVersion = 0;
  let inFlight = false;

  const clearPromptOrigin = () => {
    promptOrigin?.marker.dispose();
    promptOrigin = null;
  };

  const capturePromptOrigin = () => {
    const buffer = term.buffer.active;
    if (buffer.type !== "normal") return;
    const cursorRow = buffer.baseY + buffer.cursorY;
    const cursorPos: CellPos = { row: cursorRow, col: buffer.cursorX };
    const startRow = findLogicalStartRow(buffer, cursorRow, term.cols, null);
    const promptText = readPromptText(buffer, startRow, cursorPos, term.cols);
    // Avoid capturing a blank type-ahead line while a previous command is still printing.
    if (promptText.trim().length === 0) return;
    const marker = typeof term.registerMarker === "function"
      ? term.registerMarker(startRow - cursorRow)
      : { line: startRow, dispose() {} };
    if (marker.line < 0) {
      marker.dispose();
      return;
    }
    promptOrigin = { marker, promptText };
    lastPromptText = promptText;
  };

  const readShellEditingState = async (): Promise<TerminalShellEditingState> => {
    try {
      const pty = await opening;
      return await pty.shellEditingState();
    } catch {
      return { foreground: false, digitArgument: false };
    }
  };

  const dataDisposable = term.onData((raw) => {
    mutationVersion += 1;
    const buffer = term.buffer.active;
    if (buffer.type !== "normal") {
      clearPromptOrigin();
      awaitingFreshPrompt = false;
      return;
    }
    const bracketed = BRACKETED_PASTE_RE.exec(raw);
    if (bracketed) {
      if (/[\r\n]/.test(bracketed[1])) {
        clearPromptOrigin();
        awaitingFreshPrompt = false;
        return;
      }
    } else if (SUBMIT_OR_ABORT_RE.test(raw)) {
      clearPromptOrigin();
      awaitingFreshPrompt = true;
      return;
    } else if (raw.includes("\x0c")) {
      clearPromptOrigin();
      awaitingFreshPrompt = false;
      return;
    }

    const cursorRow = buffer.baseY + buffer.cursorY;
    if (promptOrigin && (promptOrigin.marker.line < 0 || cursorRow < promptOrigin.marker.line)) {
      clearPromptOrigin();
    }
    if (awaitingFreshPrompt) {
      awaitingFreshPrompt = false;
      capturePromptOrigin();
    }
  });

  const parsedDisposable = term.onWriteParsed(() => {
    mutationVersion += 1;
    const nextType = term.buffer.active.type;
    if (nextType !== lastBufferType) {
      lastBufferType = nextType;
      clearPromptOrigin();
      awaitingFreshPrompt = nextType === "normal";
      return;
    }
    if (promptOrigin && promptOrigin.marker.line < 0) {
      clearPromptOrigin();
    }
  });

  const resizeDisposable = term.onResize(() => {
    mutationVersion += 1;
    clearPromptOrigin();
  });

  const selectionDisposable = term.onSelectionChange(() => {
    mutationVersion += 1;
  });

  const unregisterKeyHandler = registerKeyHandler((event) => {
    if (disposed || event.type !== "keydown" || isImeComposing(event) || term.options.disableStdin) {
      return true;
    }

    if (isTerminalUndoShortcut(event)) {
      event.preventDefault();
      event.stopPropagation();
      if (term.buffer.active.type !== "normal") return false;
      void readShellEditingState().then((state) => {
        if (disposed || !state.foreground || term.options.disableStdin) return;
        if (term.buffer.active.type !== "normal") return;
        if (term.hasSelection()) term.clearSelection();
        term.input(UNDO_SEQUENCE);
      });
      return false;
    }

    const isBackspace = event.key === "Backspace";
    const isDelete = event.key === "Delete";
    if (
      (isBackspace || isDelete) &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.shiftKey &&
      term.hasSelection()
    ) {
      const plan = planSelectionEdit(term, promptOrigin, lastPromptText);
      if (!plan) return true;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat || inFlight) return false;
      inFlight = true;
      const version = mutationVersion;
      const fallback = isBackspace ? "\x7f" : "\x1b[3~";
      void readShellEditingState().then((state) => {
        inFlight = false;
        if (disposed || term.options.disableStdin) return;
        if (state.foreground && mutationVersion === version && term.buffer.active.type === "normal") {
          const confirmed = planSelectionEdit(term, promptOrigin, lastPromptText);
          if (confirmed) {
            term.clearSelection();
            term.input(buildDeleteSequence(confirmed, term.modes.applicationCursorKeysMode, state.digitArgument));
            return;
          }
        }
        term.input(fallback);
      });
      return false;
    }

    return true;
  });

  const onPasteCapture = (event: ClipboardEvent) => {
    if (disposed || term.options.disableStdin || !term.hasSelection()) return;
    const text = event.clipboardData?.getData("text/plain") ?? "";
    if (!text) return;
    const plan = planSelectionEdit(term, promptOrigin, lastPromptText);
    if (!plan) return;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    if (inFlight) {
      term.paste(text);
      return;
    }
    inFlight = true;
    const version = mutationVersion;
    void readShellEditingState().then((state) => {
      inFlight = false;
      if (disposed || term.options.disableStdin) return;
      if (state.foreground && mutationVersion === version && term.buffer.active.type === "normal") {
        const confirmed = planSelectionEdit(term, promptOrigin, lastPromptText);
        if (confirmed) {
          term.clearSelection();
          term.input(buildDeleteSequence(confirmed, term.modes.applicationCursorKeysMode, state.digitArgument));
          term.paste(text);
          return;
        }
      }
      term.paste(text);
    });
  };

  const target = pasteTarget;
  target?.addEventListener("paste", onPasteCapture as EventListener, true);

  return () => {
    disposed = true;
    clearPromptOrigin();
    unregisterKeyHandler();
    target?.removeEventListener("paste", onPasteCapture as EventListener, true);
    dataDisposable.dispose();
    parsedDisposable.dispose();
    resizeDisposable.dispose();
    selectionDisposable.dispose();
  };
}
