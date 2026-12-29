// Pure, deterministic IDE editing commands and coalesced Undo/Redo history
// aligned with IntelliJ IDEA and VSCode ergonomics.

export interface EditResult {
  text: string;
  selectionStart: number;
  selectionEnd: number;
}

export interface IndentStyle {
  useTabs: boolean;
  size: number;
  unit: string;
}

export interface EditorSnapshot {
  text: string;
  selectionStart: number;
  selectionEnd: number;
}

const AUTO_PAIRS: Readonly<Record<string, string>> = {
  "{": "}",
  "(": ")",
  "[": "]",
  '"': '"',
  "'": "'",
  "`": "`",
  "「": "」",
  "『": "』",
  "（": "）",
  "【": "】",
  "《": "》",
};

const CLOSING_CHARS = new Set(Object.values(AUTO_PAIRS));
const QUOTE_CHARS = new Set(['"', "'", "`"]);
const AUTO_CLOSE_ALLOWED_NEXT = new Set([
  "",
  " ",
  "\t",
  "\n",
  "\r",
  ")",
  "]",
  "}",
  ",",
  ";",
  ":",
  ".",
  '"',
  "'",
  "`",
  "」",
  "』",
  "）",
  "】",
  "》",
]);

function isWordChar(ch: string): boolean {
  return ch.length > 0 && /[A-Za-z0-9_$]/.test(ch);
}

export function detectLineEnding(text: string): "\r\n" | "\n" {
  const crlf = text.indexOf("\r\n");
  if (crlf < 0) return "\n";
  const lf = text.indexOf("\n");
  return lf === crlf + 1 ? "\r\n" : "\n";
}

export function normalizeToLf(text: string): string {
  return text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
}

export function applyLineEnding(lfText: string, eol: "\r\n" | "\n"): string {
  if (eol === "\n") return lfText;
  return lfText.replace(/\n/g, "\r\n");
}

function defaultIndentForLanguage(language?: string | null): IndentStyle {
  const lang = (language ?? "").trim().toLowerCase();
  if (lang === "go" || lang === "golang" || lang === "makefile") {
    return { useTabs: true, size: 4, unit: "\t" };
  }
  if (
    lang === "java" ||
    lang === "kotlin" ||
    lang === "kt" ||
    lang === "python" ||
    lang === "py" ||
    lang === "rust" ||
    lang === "rs" ||
    lang === "c" ||
    lang === "cpp" ||
    lang === "csharp" ||
    lang === "cs" ||
    lang === "php" ||
    lang === "scala" ||
    lang === "groovy"
  ) {
    return { useTabs: false, size: 4, unit: "    " };
  }
  return { useTabs: false, size: 2, unit: "  " };
}

export function detectIndentStyle(text: string, language?: string | null): IndentStyle {
  const lines = text.split("\n");
  const limit = Math.min(lines.length, 250);
  let tabLines = 0;
  let spaceLines = 0;
  let twoSpaceHits = 0;
  let fourSpaceHits = 0;

  let prevSpaces = 0;
  for (let i = 0; i < limit; i += 1) {
    const line = lines[i];
    if (line.length === 0) continue;
    if (line[0] === "\t") {
      tabLines += 1;
      prevSpaces = 0;
      continue;
    }
    if (line[0] === " ") {
      let spaces = 0;
      while (spaces < line.length && line[spaces] === " ") spaces += 1;
      if (spaces < line.length && line[spaces] !== "*") {
        spaceLines += 1;
        const diff = Math.abs(spaces - prevSpaces);
        if (diff === 2) twoSpaceHits += 1;
        else if (diff === 4) fourSpaceHits += 1;
        else if (spaces === 2) twoSpaceHits += 1;
        else if (spaces === 4) fourSpaceHits += 1;
        prevSpaces = spaces;
      }
    } else {
      prevSpaces = 0;
    }
  }

  if (tabLines > 0 && tabLines >= spaceLines * 1.5) {
    return { useTabs: true, size: 4, unit: "\t" };
  }
  if (spaceLines > 0) {
    if (twoSpaceHits > fourSpaceHits) {
      return { useTabs: false, size: 2, unit: "  " };
    }
    if (fourSpaceHits > twoSpaceHits) {
      return { useTabs: false, size: 4, unit: "    " };
    }
  }
  return defaultIndentForLanguage(language);
}

export function lineCommentPrefix(language?: string | null): string | null {
  const lang = (language ?? "").trim().toLowerCase();
  switch (lang) {
    case "java":
    case "kotlin":
    case "kt":
    case "kts":
    case "typescript":
    case "ts":
    case "tsx":
    case "javascript":
    case "js":
    case "jsx":
    case "rust":
    case "rs":
    case "go":
    case "golang":
    case "c":
    case "cpp":
    case "csharp":
    case "cs":
    case "scala":
    case "groovy":
    case "swift":
    case "scss":
    case "less":
    case "php":
    case "protobuf":
    case "objectivec":
      return "//";
    case "python":
    case "py":
    case "bash":
    case "sh":
    case "zsh":
    case "shell":
    case "yaml":
    case "yml":
    case "ini":
    case "toml":
    case "properties":
    case "ruby":
    case "dockerfile":
    case "cmake":
    case "makefile":
    case "perl":
    case "powershell":
    case "graphql":
      return "#";
    case "sql":
    case "lua":
      return "--";
    default:
      return null;
  }
}

export function applyAutoPairInput(
  text: string,
  start: number,
  end: number,
  ch: string,
  language?: string | null,
): EditResult | null {
  if (ch.length !== 1) return null;
  const openClose = AUTO_PAIRS[ch];

  // Wrap non-empty selection when typing an opener or quote.
  if (start !== end && openClose) {
    const selected = text.slice(start, end);
    const nextText = text.slice(0, start) + ch + selected + openClose + text.slice(end);
    return {
      text: nextText,
      selectionStart: start + 1,
      selectionEnd: end + 1,
    };
  }

  if (start !== end) return null;

  const prev = start > 0 ? text[start - 1] : "";
  const next = start < text.length ? text[start] : "";
  const isQuote = QUOTE_CHARS.has(ch);

  // Skip over already-present closing character (including quotes).
  if (CLOSING_CHARS.has(ch) && next === ch) {
    if (!isQuote || prev !== "\\") {
      return {
        text,
        selectionStart: start + 1,
        selectionEnd: start + 1,
      };
    }
  }

  if (!openClose) return null;

  // Guard quotes against words, escapes, and Rust lifetimes ('a).
  if (isQuote) {
    const lang = (language ?? "").trim().toLowerCase();
    if (ch === "'" && (lang === "rust" || lang === "rs")) return null;
    if (prev === "\\" || isWordChar(prev) || isWordChar(next)) return null;
    // Don't auto-close a third quote when typing triple quotes `"""` / `'''` after two quotes.
    if (prev === ch && start >= 2 && text[start - 2] === ch) return null;
    const nextText = text.slice(0, start) + ch + openClose + text.slice(start);
    return {
      text: nextText,
      selectionStart: start + 1,
      selectionEnd: start + 1,
    };
  }

  // Opening brackets: auto-close when followed by whitespace, EOL, or closing punctuation.
  if (!AUTO_CLOSE_ALLOWED_NEXT.has(next)) return null;
  const nextText = text.slice(0, start) + ch + openClose + text.slice(start);
  return {
    text: nextText,
    selectionStart: start + 1,
    selectionEnd: start + 1,
  };
}

export function applyPairBackspace(
  text: string,
  start: number,
  end: number,
): EditResult | null {
  if (start !== end || start <= 0 || start >= text.length) return null;
  const left = text[start - 1];
  const right = text[start];
  if (AUTO_PAIRS[left] !== right) return null;
  return {
    text: text.slice(0, start - 1) + text.slice(start + 1),
    selectionStart: start - 1,
    selectionEnd: start - 1,
  };
}

function lineBoundsAt(text: string, pos: number): { start: number; end: number } {
  const prevNl = text.lastIndexOf("\n", Math.max(0, pos - 1));
  const start = prevNl < 0 ? 0 : prevNl + 1;
  const nextNl = text.indexOf("\n", pos);
  const end = nextNl < 0 ? text.length : nextNl;
  return { start, end };
}

function leadingWhitespace(line: string): string {
  let i = 0;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
  return line.slice(0, i);
}

export function applySmartEnter(
  text: string,
  start: number,
  end: number,
  indentUnit: string,
  language?: string | null,
): EditResult {
  const lineStart = lineBoundsAt(text, start).start;
  const beforeOnLine = text.slice(lineStart, start);
  const afterStart = text.slice(end);
  const baseIndent = leadingWhitespace(beforeOnLine);
  const trimmedBefore = beforeOnLine.trimEnd();
  const prevChar = trimmedBefore.length > 0 ? trimmedBefore[trimmedBefore.length - 1] : "";
  const nextChar = afterStart.length > 0 ? afterStart[0] : "";

  // Expand between matching empty/adjacent brackets `{|}`, `(|)`, `[|]`
  if (
    (prevChar === "{" && nextChar === "}") ||
    (prevChar === "(" && nextChar === ")") ||
    (prevChar === "[" && nextChar === "]")
  ) {
    const inner = `\n${baseIndent}${indentUnit}`;
    const closing = `\n${baseIndent}`;
    const nextText = text.slice(0, start) + inner + closing + text.slice(end);
    const caret = start + inner.length;
    return { text: nextText, selectionStart: caret, selectionEnd: caret };
  }

  const lang = (language ?? "").trim().toLowerCase();
  const colonIndents = lang === "python" || lang === "py" || lang === "yaml" || lang === "yml";
  if (prevChar === "{" || prevChar === "(" || prevChar === "[" || (colonIndents && prevChar === ":")) {
    const insertion = `\n${baseIndent}${indentUnit}`;
    const nextText = text.slice(0, start) + insertion + text.slice(end);
    const caret = start + insertion.length;
    return { text: nextText, selectionStart: caret, selectionEnd: caret };
  }

  // Continue Javadoc/JSDoc ` * ` prefix when pressing Enter inside a block comment.
  const trimmedStart = beforeOnLine.trimStart();
  if (trimmedStart.startsWith("/**") && !trimmedStart.includes("*/")) {
    const insertion = `\n${baseIndent} * `;
    const nextText = text.slice(0, start) + insertion + text.slice(end);
    const caret = start + insertion.length;
    return { text: nextText, selectionStart: caret, selectionEnd: caret };
  }
  if (/^\*(?:\s|$)/.test(trimmedStart) && !trimmedStart.startsWith("*/")) {
    const insertion = `\n${baseIndent}* `;
    const nextText = text.slice(0, start) + insertion + text.slice(end);
    const caret = start + insertion.length;
    return { text: nextText, selectionStart: caret, selectionEnd: caret };
  }

  const insertion = `\n${baseIndent}`;
  const nextText = text.slice(0, start) + insertion + text.slice(end);
  const caret = start + insertion.length;
  return { text: nextText, selectionStart: caret, selectionEnd: caret };
}

function touchedLineRange(text: string, start: number, end: number): { blockStart: number; blockEnd: number } {
  const first = lineBoundsAt(text, start);
  const effectiveEnd = end > start && text[end - 1] === "\n" ? end - 1 : end;
  const last = lineBoundsAt(text, effectiveEnd);
  return { blockStart: first.start, blockEnd: last.end };
}

export function applyTabIndent(
  text: string,
  start: number,
  end: number,
  indent: IndentStyle,
  shiftKey: boolean,
): EditResult {
  const hasMultilineSelection = start !== end && text.slice(start, end).includes("\n");

  if (!shiftKey && !hasMultilineSelection && start === end) {
    const nextText = text.slice(0, start) + indent.unit + text.slice(end);
    const caret = start + indent.unit.length;
    return { text: nextText, selectionStart: caret, selectionEnd: caret };
  }

  const { blockStart, blockEnd } = touchedLineRange(text, start, end);
  const block = text.slice(blockStart, blockEnd);
  const blockLines = block.split("\n");

  let nextStart = start;
  let nextEnd = end;
  let offsetInDoc = blockStart;
  const updatedLines: string[] = [];

  for (let i = 0; i < blockLines.length; i += 1) {
    const line = blockLines[i];
    const lineStartInDoc = offsetInDoc;
    offsetInDoc += line.length + 1;

    if (!shiftKey) {
      updatedLines.push(indent.unit + line);
      const delta = indent.unit.length;
      if (i === 0 && start >= lineStartInDoc) nextStart += delta;
      if (end >= lineStartInDoc) nextEnd += delta;
    } else {
      let remove = 0;
      if (line.startsWith("\t")) {
        remove = 1;
      } else {
        while (remove < indent.size && remove < line.length && line[remove] === " ") {
          remove += 1;
        }
      }
      updatedLines.push(line.slice(remove));
      if (remove > 0) {
        if (i === 0) {
          const distFromLineStart = Math.max(0, start - lineStartInDoc);
          nextStart -= Math.min(remove, distFromLineStart);
        }
        const endDist = end - lineStartInDoc;
        if (endDist > 0) {
          nextEnd -= Math.min(remove, endDist);
        }
      }
    }
  }

  const nextBlock = updatedLines.join("\n");
  const nextText = text.slice(0, blockStart) + nextBlock + text.slice(blockEnd);
  return {
    text: nextText,
    selectionStart: Math.max(0, nextStart),
    selectionEnd: Math.max(Math.max(0, nextStart), nextEnd),
  };
}

export function applyToggleLineComment(
  text: string,
  start: number,
  end: number,
  language?: string | null,
): EditResult | null {
  const prefix = lineCommentPrefix(language);
  if (!prefix) return null;

  const { blockStart, blockEnd } = touchedLineRange(text, start, end);
  const block = text.slice(blockStart, blockEnd);
  const lines = block.split("\n");
  const nonEmpty = lines.filter((line) => line.trim().length > 0);
  const allCommented =
    nonEmpty.length > 0 && nonEmpty.every((line) => line.trimStart().startsWith(prefix));

  let minIndentLen = Infinity;
  for (const line of nonEmpty) {
    const ws = leadingWhitespace(line);
    if (ws.length < minIndentLen) minIndentLen = ws.length;
  }
  if (!Number.isFinite(minIndentLen)) minIndentLen = 0;

  let nextStart = start;
  let nextEnd = end;
  let cursor = blockStart;
  const out: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineDocStart = cursor;
    cursor += line.length + 1;

    if (line.trim().length === 0 && nonEmpty.length > 0) {
      out.push(line);
      continue;
    }

    if (allCommented) {
      const wsLen = leadingWhitespace(line).length;
      const afterPrefix = wsLen + prefix.length;
      const removeLen = line[afterPrefix] === " " ? prefix.length + 1 : prefix.length;
      out.push(line.slice(0, wsLen) + line.slice(wsLen + removeLen));
      const changeAt = lineDocStart + wsLen;
      if (start > changeAt) nextStart -= Math.min(removeLen, start - changeAt);
      if (end > changeAt) nextEnd -= Math.min(removeLen, end - changeAt);
    } else {
      const insertAt = Math.min(minIndentLen, line.length);
      const token = `${prefix} `;
      out.push(line.slice(0, insertAt) + token + line.slice(insertAt));
      const changeAt = lineDocStart + insertAt;
      if (i === 0 ? start >= changeAt : start > changeAt) nextStart += token.length;
      if (end >= changeAt) nextEnd += token.length;
    }
  }

  const nextText = text.slice(0, blockStart) + out.join("\n") + text.slice(blockEnd);
  return {
    text: nextText,
    selectionStart: Math.max(0, nextStart),
    selectionEnd: Math.max(Math.max(0, nextStart), nextEnd),
  };
}

export function applyMoveLines(
  text: string,
  start: number,
  end: number,
  direction: "up" | "down",
): EditResult | null {
  const { blockStart, blockEnd } = touchedLineRange(text, start, end);
  if (direction === "up") {
    if (blockStart === 0) return null;
    const prevLineEnd = blockStart - 1;
    const prevLineStart = lineBoundsAt(text, prevLineEnd).start;
    const prevLine = text.slice(prevLineStart, prevLineEnd);
    const block = text.slice(blockStart, blockEnd);
    const delta = -(prevLine.length + 1);
    const nextText = text.slice(0, prevLineStart) + block + "\n" + prevLine + text.slice(blockEnd);
    return {
      text: nextText,
      selectionStart: start + delta,
      selectionEnd: end + delta,
    };
  }
  if (blockEnd >= text.length) return null;
  const nextLineStart = blockEnd + 1;
  const nextLineEnd = lineBoundsAt(text, nextLineStart).end;
  const nextLine = text.slice(nextLineStart, nextLineEnd);
  const block = text.slice(blockStart, blockEnd);
  const delta = nextLine.length + 1;
  const nextText = text.slice(0, blockStart) + nextLine + "\n" + block + text.slice(nextLineEnd);
  return {
    text: nextText,
    selectionStart: start + delta,
    selectionEnd: end + delta,
  };
}

export function applyDuplicateLines(
  text: string,
  start: number,
  end: number,
): EditResult {
  // IDEA Cmd+D: inline single-line selection duplicates selection right after; otherwise duplicates full line(s) below.
  if (start !== end && !text.slice(start, end).includes("\n")) {
    const selected = text.slice(start, end);
    const nextText = text.slice(0, end) + selected + text.slice(end);
    return {
      text: nextText,
      selectionStart: end,
      selectionEnd: end + selected.length,
    };
  }

  const { blockStart, blockEnd } = touchedLineRange(text, start, end);
  const block = text.slice(blockStart, blockEnd);
  const insertion = `\n${block}`;
  const nextText = text.slice(0, blockEnd) + insertion + text.slice(blockEnd);
  const shift = block.length + 1;
  return {
    text: nextText,
    selectionStart: start + shift,
    selectionEnd: end + shift,
  };
}

export function applyDeleteLines(
  text: string,
  start: number,
  end: number,
): EditResult {
  const { blockStart, blockEnd } = touchedLineRange(text, start, end);
  if (blockEnd < text.length && text[blockEnd] === "\n") {
    const nextText = text.slice(0, blockStart) + text.slice(blockEnd + 1);
    const caret = Math.min(blockStart, nextText.length);
    return { text: nextText, selectionStart: caret, selectionEnd: caret };
  }
  if (blockStart > 0 && text[blockStart - 1] === "\n") {
    const nextText = text.slice(0, blockStart - 1) + text.slice(blockEnd);
    const caret = Math.min(blockStart - 1, nextText.length);
    return { text: nextText, selectionStart: caret, selectionEnd: caret };
  }
  return { text: "", selectionStart: 0, selectionEnd: 0 };
}

/** Return the full line (with trailing newline when present) for VS Code / IDEA empty-selection copy. */
export function extractCurrentLineForCopy(text: string, offset: number): string {
  if (text.length === 0) return "";
  const clamped = Math.max(0, Math.min(text.length, offset));
  const { start, end } = lineBoundsAt(text, clamped);
  return end < text.length && text[end] === "\n" ? text.slice(start, end + 1) : `${text.slice(start, end)}\n`;
}

/** Cut the current line when cutting with an empty selection (VS Code / IDEA Cmd+X). */
export function applyCutCurrentLine(
  text: string,
  offset: number,
): { clipboardText: string; edit: EditResult } | null {
  if (text.length === 0) return null;
  const clamped = Math.max(0, Math.min(text.length, offset));
  const clipboardText = extractCurrentLineForCopy(text, clamped);
  const edit = applyDeleteLines(text, clamped, clamped);
  return { clipboardText, edit };
}

export function applyReplaceMatch(
  text: string,
  start: number,
  end: number,
  replacement: string,
): EditResult {
  const nextText = text.slice(0, start) + replacement + text.slice(end);
  const caret = start + replacement.length;
  return { text: nextText, selectionStart: caret, selectionEnd: caret };
}

export function isValidIdentifierName(name: string): boolean {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name);
}

/**
 * Atomically rename a set of non-overlapping symbol occurrences (e.g. from logical scope analysis)
 * in a single EditResult while mapping the active occurrence's selection accurately.
 */
export function applyScopedRename(
  text: string,
  occurrences: readonly { offset: number; endOffset: number; isActive?: boolean }[],
  newName: string,
): EditResult | null {
  if (!isValidIdentifierName(newName) || occurrences.length === 0) return null;
  const sorted = [...occurrences].sort((a, b) => a.offset - b.offset);
  for (let i = 0; i < sorted.length; i += 1) {
    const occ = sorted[i];
    if (occ.offset < 0 || occ.endOffset <= occ.offset || occ.endOffset > text.length) return null;
    if (i > 0 && occ.offset < sorted[i - 1].endOffset) return null;
  }

  let nextText = "";
  let cursor = 0;
  let selStart = 0;
  let selEnd = 0;
  let matchedActive = false;

  for (const occ of sorted) {
    nextText += text.slice(cursor, occ.offset);
    const insertedStart = nextText.length;
    nextText += newName;
    const insertedEnd = nextText.length;
    if (occ.isActive) {
      selStart = insertedStart;
      selEnd = insertedEnd;
      matchedActive = true;
    }
    cursor = occ.endOffset;
  }
  nextText += text.slice(cursor);

  if (!matchedActive) {
    const first = sorted[0];
    selStart = first.offset;
    selEnd = first.offset + newName.length;
  }
  if (nextText === text) return null;
  return { text: nextText, selectionStart: selStart, selectionEnd: selEnd };
}

export function applyReplaceAll(
  text: string,
  query: string,
  replacement: string,
  caseSensitive = false,
  wholeWord = false,
): { text: string; count: number } {
  if (!query) return { text, count: 0 };
  const isWordBoundaryMatch = (idx: number, len: number): boolean => {
    if (!wholeWord) return true;
    const before = idx > 0 ? text[idx - 1] : "";
    const after = idx + len < text.length ? text[idx + len] : "";
    return !isWordChar(before) && !isWordChar(after);
  };
  const haystack = caseSensitive ? text : text.toLowerCase();
  const needle = caseSensitive ? query : query.toLowerCase();
  if (haystack.length !== text.length || needle.length !== query.length) {
    // Fallback for rare Unicode case-folding length changes.
    let count = 0;
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(escaped, caseSensitive ? "g" : "gi");
    const next = text.replace(re, (match, offset: number) => {
      if (!isWordBoundaryMatch(offset, match.length)) return match;
      count += 1;
      return replacement;
    });
    return { text: next, count };
  }
  const parts: string[] = [];
  let pos = 0;
  let count = 0;
  let found = haystack.indexOf(needle, pos);
  while (found !== -1) {
    if (isWordBoundaryMatch(found, needle.length)) {
      parts.push(text.slice(pos, found), replacement);
      pos = found + needle.length;
      count += 1;
      found = haystack.indexOf(needle, pos);
    } else {
      found = haystack.indexOf(needle, found + 1);
    }
  }
  if (count === 0) return { text, count: 0 };
  parts.push(text.slice(pos));
  return { text: parts.join(""), count };
}

interface HistoryEntry extends EditorSnapshot {
  timestamp: number;
}

const MAX_HISTORY_ENTRIES = 250;
const COALESCE_WINDOW_MS = 450;

export class EditorHistory {
  private entries: HistoryEntry[] = [];
  private index = -1;

  constructor(initial?: EditorSnapshot) {
    if (initial) this.reset(initial);
  }

  reset(initial: EditorSnapshot): void {
    this.entries = [{ ...initial, timestamp: 0 }];
    this.index = 0;
  }

  current(): EditorSnapshot | null {
    if (this.index < 0 || this.index >= this.entries.length) return null;
    const { text, selectionStart, selectionEnd } = this.entries[this.index];
    return { text, selectionStart, selectionEnd };
  }

  canUndo(): boolean {
    return this.index > 0;
  }

  canRedo(): boolean {
    return this.index >= 0 && this.index < this.entries.length - 1;
  }

  push(snapshot: EditorSnapshot, opts?: { forceBreak?: boolean; now?: number }): void {
    const now = opts?.now ?? Date.now();
    const cur = this.index >= 0 ? this.entries[this.index] : null;
    if (cur && cur.text === snapshot.text) {
      cur.selectionStart = snapshot.selectionStart;
      cur.selectionEnd = snapshot.selectionEnd;
      return;
    }

    // Drop redo branch on new edit.
    if (this.index < this.entries.length - 1) {
      this.entries.splice(this.index + 1);
    }

    if (cur && !opts?.forceBreak && this.index > 0 && now - cur.timestamp <= COALESCE_WINDOW_MS) {
      const lenDelta = Math.abs(snapshot.text.length - cur.text.length);
      if (lenDelta === 1) {
        const addedChar =
          snapshot.text.length > cur.text.length
            ? snapshot.text[Math.max(0, snapshot.selectionStart - 1)]
            : "";
        const isBoundary = addedChar === "\n" || addedChar === " " || addedChar === "\t";
        if (!isBoundary) {
          this.entries[this.index] = { ...snapshot, timestamp: now };
          return;
        }
      }
    }

    this.entries.push({ ...snapshot, timestamp: now });
    if (this.entries.length > MAX_HISTORY_ENTRIES) {
      const overflow = this.entries.length - MAX_HISTORY_ENTRIES;
      this.entries.splice(0, overflow);
    }
    this.index = this.entries.length - 1;
  }

  undo(): EditorSnapshot | null {
    if (!this.canUndo()) return null;
    this.index -= 1;
    return this.current();
  }

  redo(): EditorSnapshot | null {
    if (!this.canRedo()) return null;
    this.index += 1;
    return this.current();
  }
}
