// Pure, allocation-light IntelliJ IDEA / VSCode visual intelligence helpers for the code viewer/editor:
// - Bracket pair matching ({}, (), [], 「」, 『』, （）, 【】, 《》, and balanced <>)
// - Active enclosing scope vertical guide line
// - Subtle viewport indent guides
// - Viewport same-identifier / word occurrence highlights

export interface LineCol {
  /** 1-based line number */
  line: number;
  /** 0-based UTF-16 column offset within the line */
  col: number;
}

export interface BracketPos {
  offset: number;
  line: number; // 1-based
  col: number;  // 0-based
  char: string;
}

export interface BracketMatch {
  cursorBracket: BracketPos;
  matchedBracket: BracketPos | null;
  open: BracketPos;
  close: BracketPos | null;
  matched: boolean;
}

export interface ActiveScopeGuide {
  /** 1-based opening line */
  startLine: number;
  /** 1-based closing line */
  endLine: number;
  /** Visual indent column in monospace characters (tabs expanded) */
  col: number;
}

export type SymbolOccurrenceKind = "read" | "write";

export interface WordOccurrence {
  /** 1-based line number */
  line: number;
  /** 0-based UTF-16 start column */
  start: number;
  /** 0-based UTF-16 exclusive end column */
  end: number;
  isActive: boolean;
  /** Read vs Write (declaration / assignment) classification */
  kind?: SymbolOccurrenceKind;
}

export interface SymbolOccurrence extends WordOccurrence {
  /** 0-based UTF-16 start offset in full document text */
  offset: number;
  /** 0-based UTF-16 exclusive end offset in full document text */
  endOffset: number;
  kind: SymbolOccurrenceKind;
}

export interface DocumentSymbolAnalysis {
  symbol: string;
  isIdentifier: boolean;
  canRename: boolean;
  scopeKind: "local" | "member" | "method" | "file" | "selection";
  occurrences: SymbolOccurrence[];
}

export interface StickyScopeHeader {
  /** 1-based line number of the enclosing declaration */
  line: number;
  /** Trimmed display text of the header line */
  text: string;
  /** Visual indentation depth in columns */
  indent: number;
}

export interface SelectionRange {
  startLine: number; // 1-based
  startCol: number;  // 0-based
  endLine: number;   // 1-based
  endCol: number;    // 0-based
}

const MAX_BRACKET_SCAN_CHARS = 100_000;
const MAX_SCOPE_SCAN_CHARS = 80_000;

const OPEN_TO_CLOSE: Readonly<Record<string, string>> = {
  "(": ")",
  "[": "]",
  "{": "}",
  "<": ">",
  "「": "」",
  "『": "』",
  "（": "）",
  "【": "】",
  "《": "》",
};

const CLOSE_TO_OPEN: Readonly<Record<string, string>> = {
  ")": "(",
  "]": "[",
  "}": "{",
  ">": "<",
  "」": "「",
  "』": "『",
  "）": "（",
  "】": "【",
  "》": "《",
};

const CJK_BRACKETS = new Set(["「", "」", "『", "』", "（", "）", "【", "】", "《", "》"]);

type MaskGroup = "clike" | "rust" | "hash" | "sql" | "xml" | "plain";

function maskGroupForLanguage(language?: string | null): MaskGroup {
  const lang = (language ?? "").trim().toLowerCase();
  if (!lang || lang === "markdown" || lang === "md" || lang === "plaintext" || lang === "text" || lang === "txt") {
    return "plain";
  }
  if (lang === "rust" || lang === "rs") return "rust";
  if (
    lang === "python" ||
    lang === "py" ||
    lang === "bash" ||
    lang === "sh" ||
    lang === "zsh" ||
    lang === "yaml" ||
    lang === "yml" ||
    lang === "ini" ||
    lang === "toml" ||
    lang === "properties" ||
    lang === "ruby" ||
    lang === "dockerfile" ||
    lang === "cmake" ||
    lang === "makefile" ||
    lang === "perl" ||
    lang === "powershell"
  ) {
    return "hash";
  }
  if (lang === "sql" || lang === "lua") return "sql";
  if (lang === "xml" || lang === "html" || lang === "svg") return "xml";
  return "clike";
}

function isAngleLanguage(language?: string | null): boolean {
  const lang = (language ?? "").trim().toLowerCase();
  return (
    lang === "xml" ||
    lang === "html" ||
    lang === "svg" ||
    lang === "java" ||
    lang === "kotlin" ||
    lang === "typescript" ||
    lang === "javascript" ||
    lang === "rust" ||
    lang === "cpp" ||
    lang === "csharp" ||
    lang === "scala" ||
    lang === "swift"
  );
}

function isIndentScopedLanguage(language?: string | null): boolean {
  const lang = (language ?? "").trim().toLowerCase();
  return lang === "python" || lang === "py" || lang === "yaml" || lang === "yml";
}

// Tiny 2-entry cache for line starts to keep repeated cursor moves O(log N) with zero allocation.
let cachedLineStartsText: string | null = null;
let cachedLineStartsValue: Int32Array | null = null;

export function buildLineStarts(text: string): Int32Array {
  if (cachedLineStartsText === text && cachedLineStartsValue) {
    return cachedLineStartsValue;
  }
  let count = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  const starts = new Int32Array(count);
  let slot = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      starts[slot++] = i + 1;
    }
  }
  cachedLineStartsText = text;
  cachedLineStartsValue = starts;
  return starts;
}

export function offsetToLineCol(lineStarts: Int32Array, offset: number): LineCol {
  if (lineStarts.length === 0) return { line: 1, col: 0 };
  const clamped = Math.max(0, offset);
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (lineStarts[mid] <= clamped) lo = mid + 1;
    else hi = mid - 1;
  }
  const lineIdx = Math.max(0, lo - 1);
  return { line: lineIdx + 1, col: Math.max(0, clamped - lineStarts[lineIdx]) };
}

export function lineColToOffset(
  lineStarts: Int32Array,
  textLength: number,
  line: number,
  col: number,
): number {
  if (lineStarts.length === 0) return 0;
  const clampedLine = Math.max(1, Math.min(lineStarts.length, line));
  const start = lineStarts[clampedLine - 1];
  const lineEnd =
    clampedLine < lineStarts.length ? Math.max(start, lineStarts[clampedLine] - 1) : textLength;
  return Math.max(start, Math.min(lineEnd, start + Math.max(0, col)));
}

export function leadingIndentWidth(line: string, tabSize = 4): number {
  let width = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line.charCodeAt(i);
    if (ch === 32) {
      width += 1;
    } else if (ch === 9) {
      width += tabSize - (width % tabSize);
    } else {
      break;
    }
  }
  return width;
}

export function visualColumnOf(line: string, col: number, tabSize = 4): number {
  const limit = Math.min(line.length, Math.max(0, col));
  let width = 0;
  for (let i = 0; i < limit; i += 1) {
    const code = line.charCodeAt(i);
    if (code === 9) {
      width += tabSize - (width % tabSize);
    } else if (
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6)
    ) {
      width += 2;
    } else {
      width += 1;
    }
  }
  return width;
}

// 2-entry LRU cache for comment/string masks so cursor movement never re-scans the file.
const maskCache: Array<{ text: string; group: MaskGroup; mask: Uint8Array }> = [];

function isRustCharLiteral(text: string, pos: number): number {
  const next = text.charCodeAt(pos + 1);
  if (!Number.isFinite(next) || next === 39 || next === 10) return -1;
  if (next === 92) {
    let j = pos + 2;
    const max = Math.min(text.length, pos + 14);
    while (j < max && text.charCodeAt(j) !== 39 && text.charCodeAt(j) !== 10) j += 1;
    return j < max && text.charCodeAt(j) === 39 ? j + 1 : -1;
  }
  return text.charCodeAt(pos + 2) === 39 ? pos + 3 : -1;
}

/**
 * Compute a byte-indexed mask where `1` marks characters inside string literals or comments
 * and `0` marks executable code.
 */
export function maskCodeForBrackets(text: string, language?: string | null): Uint8Array {
  const group = maskGroupForLanguage(language);
  for (let i = 0; i < maskCache.length; i += 1) {
    const entry = maskCache[i];
    if (entry.text === text && entry.group === group) {
      if (i > 0) {
        maskCache.splice(i, 1);
        maskCache.unshift(entry);
      }
      return entry.mask;
    }
  }

  const len = text.length;
  const mask = new Uint8Array(len);

  if (group === "clike" || group === "rust") {
    const isRust = group === "rust";
    let i = 0;
    while (i < len) {
      const c = text.charCodeAt(i);
      // Line comment //
      if (c === 47 && text.charCodeAt(i + 1) === 47) {
        while (i < len && text.charCodeAt(i) !== 10) {
          mask[i] = 1;
          i += 1;
        }
        continue;
      }
      // Block comment /* ... */
      if (c === 47 && text.charCodeAt(i + 1) === 42) {
        mask[i] = 1;
        mask[i + 1] = 1;
        i += 2;
        while (i < len && !(text.charCodeAt(i) === 42 && text.charCodeAt(i + 1) === 47)) {
          mask[i] = 1;
          i += 1;
        }
        if (i + 1 < len) {
          mask[i] = 1;
          mask[i + 1] = 1;
          i += 2;
        }
        continue;
      }
      // Rust raw string r#"..."#
      if (isRust && (c === 114 || (c === 98 && text.charCodeAt(i + 1) === 114))) {
        const prev = i > 0 ? text.charCodeAt(i - 1) : 0;
        const prevIsIdent =
          (prev >= 65 && prev <= 90) ||
          (prev >= 97 && prev <= 122) ||
          (prev >= 48 && prev <= 57) ||
          prev === 95;
        if (!prevIsIdent) {
          let k = c === 98 ? i + 2 : i + 1;
          let hashes = 0;
          while (k < len && text.charCodeAt(k) === 35) {
            hashes += 1;
            k += 1;
          }
          if (k < len && text.charCodeAt(k) === 34) {
            const closeDelim = '"' + "#".repeat(hashes);
            const closeIdx = text.indexOf(closeDelim, k + 1);
            const end = closeIdx >= 0 ? closeIdx + closeDelim.length : len;
            mask.fill(1, i, end);
            i = end;
            continue;
          }
        }
      }
      // Triple-quoted text block """..."""
      if (c === 34 && text.charCodeAt(i + 1) === 34 && text.charCodeAt(i + 2) === 34) {
        mask[i] = 1;
        mask[i + 1] = 1;
        mask[i + 2] = 1;
        i += 3;
        while (
          i < len &&
          !(text.charCodeAt(i) === 34 && text.charCodeAt(i + 1) === 34 && text.charCodeAt(i + 2) === 34)
        ) {
          if (text.charCodeAt(i) === 92 && i + 1 < len) {
            mask[i] = 1;
            mask[i + 1] = 1;
            i += 2;
          } else {
            mask[i] = 1;
            i += 1;
          }
        }
        if (i + 2 < len) {
          mask[i] = 1;
          mask[i + 1] = 1;
          mask[i + 2] = 1;
          i += 3;
        }
        continue;
      }
      // Double-quoted string
      if (c === 34) {
        mask[i] = 1;
        i += 1;
        while (i < len && text.charCodeAt(i) !== 34 && text.charCodeAt(i) !== 10) {
          if (text.charCodeAt(i) === 92 && i + 1 < len) {
            mask[i] = 1;
            mask[i + 1] = 1;
            i += 2;
          } else {
            mask[i] = 1;
            i += 1;
          }
        }
        if (i < len && text.charCodeAt(i) === 34) {
          mask[i] = 1;
          i += 1;
        }
        continue;
      }
      // Single-quoted char/string (skip Rust lifetimes like `'a`)
      if (c === 39) {
        if (isRust) {
          const end = isRustCharLiteral(text, i);
          if (end > 0) {
            mask.fill(1, i, end);
            i = end;
            continue;
          }
          i += 1;
          continue;
        }
        mask[i] = 1;
        i += 1;
        while (i < len && text.charCodeAt(i) !== 39 && text.charCodeAt(i) !== 10) {
          if (text.charCodeAt(i) === 92 && i + 1 < len) {
            mask[i] = 1;
            mask[i + 1] = 1;
            i += 2;
          } else {
            mask[i] = 1;
            i += 1;
          }
        }
        if (i < len && text.charCodeAt(i) === 39) {
          mask[i] = 1;
          i += 1;
        }
        continue;
      }
      // Backtick template/raw string (JS/TS/Go)
      if (c === 96 && !isRust) {
        mask[i] = 1;
        i += 1;
        while (i < len && text.charCodeAt(i) !== 96) {
          if (text.charCodeAt(i) === 92 && i + 1 < len) {
            mask[i] = 1;
            mask[i + 1] = 1;
            i += 2;
          } else {
            mask[i] = 1;
            i += 1;
          }
        }
        if (i < len && text.charCodeAt(i) === 96) {
          mask[i] = 1;
          i += 1;
        }
        continue;
      }
      i += 1;
    }
  } else if (group === "hash") {
    let i = 0;
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c === 35) {
        while (i < len && text.charCodeAt(i) !== 10) {
          mask[i] = 1;
          i += 1;
        }
        continue;
      }
      if (c === 34 || c === 39) {
        const triple = text.charCodeAt(i + 1) === c && text.charCodeAt(i + 2) === c;
        if (triple) {
          mask[i] = 1;
          mask[i + 1] = 1;
          mask[i + 2] = 1;
          i += 3;
          while (
            i < len &&
            !(text.charCodeAt(i) === c && text.charCodeAt(i + 1) === c && text.charCodeAt(i + 2) === c)
          ) {
            if (text.charCodeAt(i) === 92 && i + 1 < len) {
              mask[i] = 1;
              mask[i + 1] = 1;
              i += 2;
            } else {
              mask[i] = 1;
              i += 1;
            }
          }
          if (i + 2 < len) {
            mask[i] = 1;
            mask[i + 1] = 1;
            mask[i + 2] = 1;
            i += 3;
          }
          continue;
        }
        mask[i] = 1;
        i += 1;
        while (i < len && text.charCodeAt(i) !== c && text.charCodeAt(i) !== 10) {
          if (text.charCodeAt(i) === 92 && i + 1 < len) {
            mask[i] = 1;
            mask[i + 1] = 1;
            i += 2;
          } else {
            mask[i] = 1;
            i += 1;
          }
        }
        if (i < len && text.charCodeAt(i) === c) {
          mask[i] = 1;
          i += 1;
        }
        continue;
      }
      i += 1;
    }
  } else if (group === "sql") {
    let i = 0;
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c === 45 && text.charCodeAt(i + 1) === 45) {
        while (i < len && text.charCodeAt(i) !== 10) {
          mask[i] = 1;
          i += 1;
        }
        continue;
      }
      if (c === 47 && text.charCodeAt(i + 1) === 42) {
        mask[i] = 1;
        mask[i + 1] = 1;
        i += 2;
        while (i < len && !(text.charCodeAt(i) === 42 && text.charCodeAt(i + 1) === 47)) {
          mask[i] = 1;
          i += 1;
        }
        if (i + 1 < len) {
          mask[i] = 1;
          mask[i + 1] = 1;
          i += 2;
        }
        continue;
      }
      if (c === 39 || c === 34) {
        mask[i] = 1;
        i += 1;
        while (i < len && text.charCodeAt(i) !== c && text.charCodeAt(i) !== 10) {
          if (text.charCodeAt(i) === 92 && i + 1 < len) {
            mask[i] = 1;
            mask[i + 1] = 1;
            i += 2;
          } else {
            mask[i] = 1;
            i += 1;
          }
        }
        if (i < len && text.charCodeAt(i) === c) {
          mask[i] = 1;
          i += 1;
        }
        continue;
      }
      i += 1;
    }
  } else if (group === "xml") {
    let i = 0;
    while (i < len) {
      if (
        text.charCodeAt(i) === 60 &&
        text.charCodeAt(i + 1) === 33 &&
        text.charCodeAt(i + 2) === 45 &&
        text.charCodeAt(i + 3) === 45
      ) {
        const end = text.indexOf("-->", i + 4);
        const stop = end >= 0 ? end + 3 : len;
        mask.fill(1, i, stop);
        i = stop;
        continue;
      }
      i += 1;
    }
  }

  maskCache.unshift({ text, group, mask });
  if (maskCache.length > 2) maskCache.pop();
  return mask;
}

function isLikelyAngleBracket(text: string, pos: number, language?: string | null): boolean {
  if (!isAngleLanguage(language)) return false;
  const ch = text[pos];
  const prev = pos > 0 ? text[pos - 1] : "";
  const next = pos + 1 < text.length ? text[pos + 1] : "";
  if (ch === "<") {
    if (next === "=" || next === "<" || next === " " || next === "\t" || next === "\n" || prev === "<") {
      return false;
    }
    return true;
  }
  if (ch === ">") {
    if (prev === "-" || prev === "=" || prev === ">" || prev === " " || prev === "\t" || next === "=" || next === ">") {
      return false;
    }
    return true;
  }
  return false;
}

function makeBracketPos(lineStarts: Int32Array, text: string, offset: number): BracketPos {
  const { line, col } = offsetToLineCol(lineStarts, offset);
  return { offset, line, col, char: text[offset] };
}

function isBracketCandidate(text: string, pos: number, language?: string | null): boolean {
  if (pos < 0 || pos >= text.length) return false;
  const ch = text[pos];
  if (!(ch in OPEN_TO_CLOSE) && !(ch in CLOSE_TO_OPEN)) return false;
  if (ch === "<" || ch === ">") return isLikelyAngleBracket(text, pos, language);
  return true;
}

export function findMatchingBracket(
  text: string,
  offset: number,
  language?: string | null,
): BracketMatch | null {
  if (!text) return null;
  const clamped = Math.max(0, Math.min(text.length, offset));

  // IDEA / VSCode priority: check char immediately before caret first, then char at caret.
  let probe = -1;
  if (clamped > 0 && isBracketCandidate(text, clamped - 1, language)) {
    probe = clamped - 1;
  } else if (clamped < text.length && isBracketCandidate(text, clamped, language)) {
    probe = clamped;
  }
  if (probe < 0) return null;

  const ch = text[probe];
  const isOpen = ch in OPEN_TO_CLOSE;
  const target = isOpen ? OPEN_TO_CLOSE[ch] : CLOSE_TO_OPEN[ch];
  const lineStarts = buildLineStarts(text);
  const cursorBracket = makeBracketPos(lineStarts, text, probe);

  const mask = maskCodeForBrackets(text, language);
  const isCjk = CJK_BRACKETS.has(ch);
  const useMask = !isCjk && mask[probe] === 0;
  const isAngle = ch === "<" || ch === ">";
  // Keep angle-bracket scanning bounded to same line for non-XML languages so `<` comparison never scans the whole file.
  const langLower = (language ?? "").trim().toLowerCase();
  const sameLineOnly = isAngle && langLower !== "xml" && langLower !== "html" && langLower !== "svg";

  let depth = 0;
  let matchOffset = -1;

  if (isOpen) {
    let limit = Math.min(text.length, probe + MAX_BRACKET_SCAN_CHARS);
    if (sameLineOnly) {
      const nl = text.indexOf("\n", probe);
      if (nl >= 0 && nl < limit) limit = nl;
    }
    for (let i = probe; i < limit; i += 1) {
      if (useMask && mask[i] !== 0) continue;
      const cur = text[i];
      if (isAngle && cur === ">" && text[i - 1] === "-") continue;
      if (cur === ch) {
        depth += 1;
      } else if (cur === target) {
        depth -= 1;
        if (depth === 0) {
          matchOffset = i;
          break;
        }
      }
    }
  } else {
    let limit = Math.max(0, probe - MAX_BRACKET_SCAN_CHARS);
    if (sameLineOnly) {
      const prevNl = text.lastIndexOf("\n", probe);
      if (prevNl >= limit) limit = prevNl + 1;
    }
    for (let i = probe; i >= limit; i -= 1) {
      if (useMask && mask[i] !== 0) continue;
      const cur = text[i];
      if (isAngle && cur === ">" && i > 0 && text[i - 1] === "-") continue;
      if (cur === ch) {
        depth += 1;
      } else if (cur === target) {
        depth -= 1;
        if (depth === 0) {
          matchOffset = i;
          break;
        }
      }
    }
  }

  if (matchOffset < 0) {
    // Do not flag stray `<` or `>` comparison operators as red unmatched errors.
    if (isAngle) return null;
    return {
      cursorBracket,
      matchedBracket: null,
      open: cursorBracket,
      close: null,
      matched: false,
    };
  }

  const matchedBracket = makeBracketPos(lineStarts, text, matchOffset);
  return {
    cursorBracket,
    matchedBracket,
    open: isOpen ? cursorBracket : matchedBracket,
    close: isOpen ? matchedBracket : cursorBracket,
    matched: true,
  };
}

export function jumpToMatchingBracket(
  text: string,
  offset: number,
  language?: string | null,
): number | null {
  const match = findMatchingBracket(text, offset, language);
  if (!match || !match.matched || !match.matchedBracket) return null;
  // Place caret right after closing bracket or right after opening bracket so pair stays highlighted.
  return match.matchedBracket.offset + 1;
}

function findIndentScopeGuide(
  lines: readonly string[],
  cursorLine: number,
  tabSize: number,
): ActiveScopeGuide | null {
  const total = lines.length;
  if (total < 2 || cursorLine < 1 || cursorLine > total) return null;
  const idx = cursorLine - 1;

  // Determine effective indent at cursor (if blank line, peek nearest non-empty line below/above).
  let refIdx = idx;
  if (lines[refIdx].trim().length === 0) {
    let below = idx + 1;
    while (below < total && lines[below].trim().length === 0) below += 1;
    if (below < total) refIdx = below;
    else return null;
  }
  const curIndent = leadingIndentWidth(lines[refIdx], tabSize);
  if (curIndent <= 0) {
    // Check if cursor is directly on a block header line (e.g. `def foo():` / `key:`).
    const trimmed = lines[idx].trim();
    if (!trimmed.endsWith(":")) return null;
    let next = idx + 1;
    while (next < total && lines[next].trim().length === 0) next += 1;
    if (next >= total) return null;
    const childIndent = leadingIndentWidth(lines[next], tabSize);
    if (childIndent <= curIndent) return null;
    let endIdx = next;
    for (let i = next + 1; i < total; i += 1) {
      if (lines[i].trim().length === 0) continue;
      if (leadingIndentWidth(lines[i], tabSize) <= curIndent) break;
      endIdx = i;
    }
    return endIdx > idx ? { startLine: idx + 1, endLine: endIdx + 2, col: curIndent } : null;
  }

  // Walk upward for header line with strictly smaller indent.
  let headerIdx = -1;
  for (let i = refIdx - 1; i >= 0; i -= 1) {
    if (lines[i].trim().length === 0) continue;
    const ind = leadingIndentWidth(lines[i], tabSize);
    if (ind < curIndent) {
      headerIdx = i;
      break;
    }
  }
  if (headerIdx < 0) return null;
  const headerIndent = leadingIndentWidth(lines[headerIdx], tabSize);

  let endIdx = refIdx;
  for (let i = refIdx + 1; i < total; i += 1) {
    if (lines[i].trim().length === 0) continue;
    if (leadingIndentWidth(lines[i], tabSize) <= headerIndent) break;
    endIdx = i;
  }
  return endIdx > headerIdx
    ? { startLine: headerIdx + 1, endLine: endIdx + 2, col: headerIndent }
    : null;
}

export function findActiveScopeGuide(
  text: string,
  lines: readonly string[],
  offset: number,
  language?: string | null,
  bracketMatch?: BracketMatch | null,
  tabSize = 4,
): ActiveScopeGuide | null {
  if (!text || lines.length < 2) return null;

  // 1. If cursor is directly on a matched multi-line `{}` / `()` / `[]`, highlight THAT exact block (IDEA style!).
  if (
    bracketMatch?.matched &&
    bracketMatch.close &&
    bracketMatch.open.line < bracketMatch.close.line &&
    (bracketMatch.open.char === "{" || bracketMatch.open.char === "(" || bracketMatch.open.char === "[")
  ) {
    const openLineText = lines[bracketMatch.open.line - 1] ?? "";
    const closeLineText = lines[bracketMatch.close.line - 1] ?? "";
    const openIndent = leadingIndentWidth(openLineText, tabSize);
    const closeIndent = leadingIndentWidth(closeLineText, tabSize);
    return {
      startLine: bracketMatch.open.line,
      endLine: bracketMatch.close.line,
      col: Math.min(openIndent, closeIndent),
    };
  }

  const lineStarts = buildLineStarts(text);
  const clamped = Math.max(0, Math.min(text.length, offset));

  // 2. Indentation-scoped languages (Python / YAML).
  if (isIndentScopedLanguage(language)) {
    const { line } = offsetToLineCol(lineStarts, clamped);
    return findIndentScopeGuide(lines, line, tabSize);
  }

  // 3. Brace-scoped languages: find innermost enclosing `{ ... }` around caret.
  const mask = maskCodeForBrackets(text, language);
  const backLimit = Math.max(0, clamped - MAX_SCOPE_SCAN_CHARS);
  let braceDepth = 0;
  let openOffset = -1;
  for (let i = clamped - 1; i >= backLimit; i -= 1) {
    if (mask[i] !== 0) continue;
    const c = text.charCodeAt(i);
    if (c === 125) {
      braceDepth += 1;
    } else if (c === 123) {
      if (braceDepth === 0) {
        openOffset = i;
        break;
      }
      braceDepth -= 1;
    }
  }
  if (openOffset < 0) return null;

  const fwdLimit = Math.min(text.length, openOffset + MAX_SCOPE_SCAN_CHARS);
  let closeOffset = -1;
  let fwdDepth = 0;
  for (let i = openOffset; i < fwdLimit; i += 1) {
    if (mask[i] !== 0) continue;
    const c = text.charCodeAt(i);
    if (c === 123) {
      fwdDepth += 1;
    } else if (c === 125) {
      fwdDepth -= 1;
      if (fwdDepth === 0) {
        closeOffset = i;
        break;
      }
    }
  }
  if (closeOffset < 0) return null;

  const openPos = offsetToLineCol(lineStarts, openOffset);
  const closePos = offsetToLineCol(lineStarts, closeOffset);
  if (openPos.line >= closePos.line) return null;

  const openIndent = leadingIndentWidth(lines[openPos.line - 1] ?? "", tabSize);
  const closeIndent = leadingIndentWidth(lines[closePos.line - 1] ?? "", tabSize);
  return {
    startLine: openPos.line,
    endLine: closePos.line,
    col: Math.min(openIndent, closeIndent),
  };
}

/**
 * Compute subtle vertical indent guide columns for visible lines `[startIndex, endIndex)`.
 * Returns a map from 0-based line index to array of visual columns where vertical guide hairlines belong.
 */
export function computeVisibleIndentGuides(
  lines: readonly string[],
  startIndex: number,
  endIndex: number,
  indentSize: number,
  tabSize = 4,
): Map<number, number[]> {
  const result = new Map<number, number[]>();
  const step = Math.max(2, indentSize);
  const safeStart = Math.max(0, startIndex);
  const safeEnd = Math.min(lines.length, endIndex);
  if (safeStart >= safeEnd) return result;

  const widths = new Int32Array(safeEnd - safeStart);
  const empty = new Uint8Array(safeEnd - safeStart);
  for (let i = safeStart; i < safeEnd; i += 1) {
    const line = lines[i];
    if (line.trim().length === 0) {
      empty[i - safeStart] = 1;
    } else {
      widths[i - safeStart] = leadingIndentWidth(line, tabSize);
    }
  }

  // Fill blank lines with min(nearest non-empty above, nearest non-empty below) so guides don't break on empty lines.
  for (let k = 0; k < widths.length; k += 1) {
    if (!empty[k]) continue;
    let prevW = 0;
    for (let p = k - 1; p >= 0; p -= 1) {
      if (!empty[p]) {
        prevW = widths[p];
        break;
      }
    }
    let nextW = 0;
    for (let n = k + 1; n < widths.length; n += 1) {
      if (!empty[n]) {
        nextW = widths[n];
        break;
      }
    }
    widths[k] = Math.min(prevW, nextW);
  }

  for (let k = 0; k < widths.length; k += 1) {
    const w = widths[k];
    if (w < step) continue;
    const cols: number[] = [];
    for (let col = 0; col < w; col += step) {
      cols.push(col);
    }
    if (cols.length > 0) {
      result.set(safeStart + k, cols);
    }
  }
  return result;
}

function isIdentStartCharCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  );
}

function isIdentCharCode(code: number): boolean {
  return isIdentStartCharCode(code) || (code >= 48 && code <= 57);
}

function isAsciiDigitOnly(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

const COMMON_CODE_KEYWORDS = new Set([
  "abstract", "as", "assert", "async", "await", "boolean", "break", "byte", "case", "catch",
  "char", "class", "const", "continue", "crate", "debugger", "default", "def", "defer", "del",
  "delete", "do", "double", "dyn", "elif", "else", "enum", "except", "export", "extends",
  "extern", "fallthrough", "false", "False", "final", "finally", "float", "fn", "for", "from",
  "fun", "func", "function", "global", "go", "goto", "if", "impl", "implements", "import",
  "in", "inline", "instanceof", "int", "interface", "internal", "is", "lambda", "lateinit",
  "let", "long", "loop", "match", "mod", "move", "mut", "native", "new", "nil", "None",
  "nonlocal", "not", "null", "object", "of", "open", "or", "override", "package", "pass",
  "private", "protected", "pub", "public", "raise", "range", "readonly", "record", "ref",
  "return", "sealed", "select", "self", "Self", "short", "static", "strictfp", "struct",
  "super", "suspend", "switch", "synchronized", "this", "throw", "throws", "trait",
  "transient", "true", "True", "try", "type", "typeof", "undefined", "unsafe", "use", "using",
  "val", "var", "vararg", "void", "volatile", "when", "where", "while", "with", "yield",
]);

const DECL_KEYWORDS = new Set([
  "const", "let", "var", "val", "mut", "auto", "final", "static", "private", "protected",
  "public", "readonly", "volatile", "transient", "lateinit", "vararg",
]);

const NON_DECL_PREV_WORDS = new Set([
  "return", "new", "else", "case", "throw", "yield", "assert", "instanceof", "extends",
  "implements", "throws", "if", "for", "while", "switch", "catch", "synchronized", "typeof",
  "await", "delete", "void", "in", "of", "and", "or", "not", "is", "as", "import", "export",
  "from", "package", "goto", "break", "continue", "do", "try", "finally", "raise", "del",
]);

const PRIMITIVE_TYPES = new Set([
  "int", "long", "short", "byte", "char", "float", "double", "boolean", "bool", "void",
  "string", "number", "any", "unknown", "never", "u8", "u16", "u32", "u64", "u128", "usize",
  "i8", "i16", "i32", "i64", "i128", "isize", "f32", "f64", "str", "int8", "int16", "int32",
  "int64", "uint", "uint8", "uint16", "uint32", "uint64", "float32", "float64", "rune",
]);

const SELF_RECEIVERS = new Set(["this", "self", "super", "cls"]);

const FIRST_CLASS_FN_LANGUAGES = new Set([
  "javascript", "js", "jsx", "typescript", "ts", "tsx", "python", "py", "rust", "rs",
  "go", "golang", "kotlin", "kt", "kts", "scala", "swift",
]);

function isCodeKeyword(word: string, language?: string | null): boolean {
  if (maskGroupForLanguage(language) === "plain") return false;
  return COMMON_CODE_KEYWORDS.has(word);
}

function isPascalTypeName(word: string): boolean {
  if (word.length === 0) return false;
  const first = word.charCodeAt(0);
  if (first < 65 || first > 90) return false;
  if (word.length === 1) return true;
  for (let i = 1; i < word.length; i += 1) {
    const c = word.charCodeAt(i);
    if (c >= 97 && c <= 122) return true;
  }
  return false;
}

interface BraceBlock {
  id: number;
  parentId: number;
  depth: number;
  open: number;
  close: number;
  openLine: number;
  closeLine: number;
  headerStart: number;
  paramOpen: number;
  paramClose: number;
  isClassLike: boolean;
  children: number[];
}

const braceTreeCache: Array<{ text: string; group: MaskGroup; blocks: BraceBlock[] }> = [];

function skipWsBack(text: string, mask: Uint8Array, pos: number): number {
  let i = pos;
  while (i >= 0) {
    if (mask[i] !== 0) {
      i -= 1;
      continue;
    }
    const c = text.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13) {
      i -= 1;
      continue;
    }
    break;
  }
  return i;
}

function skipWsFwd(text: string, mask: Uint8Array, pos: number): number {
  let i = pos;
  const len = text.length;
  while (i < len) {
    if (mask[i] !== 0) {
      i += 1;
      continue;
    }
    const c = text.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13) {
      i += 1;
      continue;
    }
    break;
  }
  return i;
}

function readWordEndingAt(text: string, endInclusive: number): string {
  let s = endInclusive;
  while (s > 0 && isIdentCharCode(text.charCodeAt(s - 1))) s -= 1;
  return text.slice(s, endInclusive + 1);
}

function buildBraceTree(
  text: string,
  mask: Uint8Array,
  lineStarts: Int32Array,
  language?: string | null,
): BraceBlock[] {
  const group = maskGroupForLanguage(language);
  for (let i = 0; i < braceTreeCache.length; i += 1) {
    const entry = braceTreeCache[i];
    if (entry.text === text && entry.group === group) {
      if (i > 0) {
        braceTreeCache.splice(i, 1);
        braceTreeCache.unshift(entry);
      }
      return entry.blocks;
    }
  }

  const blocks: BraceBlock[] = [];
  if (group === "plain" || text.length > 300_000) {
    return blocks;
  }

  const stack: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (mask[i] !== 0) continue;
    const c = text.charCodeAt(i);
    if (c === 123) {
      const parentId = stack.length > 0 ? stack[stack.length - 1] : -1;
      const id = blocks.length;
      // Walk backward across header tokens (including parameter list `(...)`) up to previous `;`, `{`, or `}`.
      let headerStart = i;
      let paramOpen = -1;
      let paramClose = -1;
      let parenDepth = 0;
      let angleDepth = 0;
      const scanFloor = Math.max(0, i - 600);
      for (let j = i - 1; j >= scanFloor; j -= 1) {
        if (mask[j] !== 0) continue;
        const ch = text.charCodeAt(j);
        if (ch === 41) {
          if (parenDepth === 0 && paramClose < 0) paramClose = j;
          parenDepth += 1;
        } else if (ch === 40) {
          if (parenDepth > 0) {
            parenDepth -= 1;
            if (parenDepth === 0 && paramOpen < 0 && paramClose >= 0) paramOpen = j;
          } else {
            headerStart = j + 1;
            break;
          }
        } else if (ch === 62 && parenDepth === 0) {
          angleDepth += 1;
        } else if (ch === 60 && parenDepth === 0 && angleDepth > 0) {
          angleDepth -= 1;
        } else if (parenDepth === 0 && angleDepth === 0 && (ch === 59 || ch === 123 || ch === 125)) {
          headerStart = j + 1;
          break;
        }
        headerStart = j;
      }
      while (
        headerStart < i &&
        (text.charCodeAt(headerStart) === 32 ||
          text.charCodeAt(headerStart) === 9 ||
          text.charCodeAt(headerStart) === 10 ||
          text.charCodeAt(headerStart) === 13)
      ) {
        headerStart += 1;
      }
      const headerSlice = text.slice(headerStart, i);
      const isClassLike = /\b(?:class|interface|enum|record|struct|trait|impl|object|namespace|module|mod)\b/.test(
        headerSlice,
      );
      const openLine = offsetToLineCol(lineStarts, i).line;
      blocks.push({
        id,
        parentId,
        depth: stack.length + 1,
        open: i,
        close: text.length,
        openLine,
        closeLine: lineStarts.length,
        headerStart,
        paramOpen,
        paramClose,
        isClassLike,
        children: [],
      });
      if (parentId >= 0) blocks[parentId].children.push(id);
      stack.push(id);
    } else if (c === 125 && stack.length > 0) {
      const id = stack.pop()!;
      blocks[id].close = i;
      blocks[id].closeLine = offsetToLineCol(lineStarts, i).line;
    }
  }

  braceTreeCache.unshift({ text, group, blocks });
  if (braceTreeCache.length > 2) braceTreeCache.pop();
  return blocks;
}

function enclosingBlockForOffset(blocks: readonly BraceBlock[], offset: number): number {
  let best = -1;
  let bestSpan = Infinity;
  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i];
    if (offset >= b.headerStart && offset <= b.close) {
      const span = b.close - b.headerStart;
      if (span < bestSpan) {
        best = b.id;
        bestSpan = span;
      }
    }
  }
  return best;
}

function isBlockAncestorOrSame(blocks: readonly BraceBlock[], ancestorId: number, blockId: number): boolean {
  let cur = blockId;
  while (cur >= 0) {
    if (cur === ancestorId) return true;
    cur = blocks[cur].parentId;
  }
  return false;
}

interface TokenContext {
  offset: number;
  endOffset: number;
  line: number;
  col: number;
  dotAccess: boolean;
  receiverWord: string;
  isSelfReceiver: boolean;
  isColonColon: boolean;
  isCall: boolean;
  isMethodLike: boolean;
  isDeclaration: boolean;
  isAssignmentWrite: boolean;
  isObjectKey: boolean;
  blockId: number;
  inParamHeaderOf: number;
}

function classifyToken(
  text: string,
  mask: Uint8Array,
  lineStarts: Int32Array,
  blocks: readonly BraceBlock[],
  offset: number,
  endOffset: number,
  language?: string | null,
): TokenContext {
  const { line, col } = offsetToLineCol(lineStarts, offset);
  const prevIdx = skipWsBack(text, mask, offset - 1);
  const nextIdx = skipWsFwd(text, mask, endOffset);
  const prevChar = prevIdx >= 0 ? text[prevIdx] : "";
  const nextChar = nextIdx < text.length ? text[nextIdx] : "";

  let dotAccess = false;
  let receiverWord = "";
  let isSelfReceiver = false;
  let isColonColon = false;

  if (prevChar === "." || (prevChar === ">" && prevIdx > 0 && text[prevIdx - 1] === "-")) {
    dotAccess = true;
    let recEnd = prevChar === ">" ? prevIdx - 2 : prevIdx - 1;
    if (recEnd >= 0 && text[recEnd] === "?") recEnd -= 1;
    recEnd = skipWsBack(text, mask, recEnd);
    if (recEnd >= 0 && isIdentCharCode(text.charCodeAt(recEnd))) {
      receiverWord = readWordEndingAt(text, recEnd);
      isSelfReceiver = SELF_RECEIVERS.has(receiverWord);
    }
  } else if (prevChar === ":" && prevIdx > 0 && text[prevIdx - 1] === ":") {
    isColonColon = true;
    const recEnd = skipWsBack(text, mask, prevIdx - 2);
    if (recEnd >= 0 && isIdentCharCode(text.charCodeAt(recEnd))) {
      receiverWord = readWordEndingAt(text, recEnd);
      isSelfReceiver = SELF_RECEIVERS.has(receiverWord);
    }
  }

  const isCall = nextChar === "(";
  const prevWord =
    !dotAccess && !isColonColon && prevIdx >= 0 && isIdentCharCode(text.charCodeAt(prevIdx))
      ? readWordEndingAt(text, prevIdx)
      : "";

  const isMethodDeclKeyword =
    prevWord === "function" || prevWord === "fn" || prevWord === "def" || prevWord === "func" || prevWord === "fun";
  const isTypeDeclKeyword =
    prevWord === "class" ||
    prevWord === "interface" ||
    prevWord === "enum" ||
    prevWord === "record" ||
    prevWord === "struct" ||
    prevWord === "trait" ||
    prevWord === "type";

  const isMethodLike = isCall || isMethodDeclKeyword || isColonColon;

  const blockId = enclosingBlockForOffset(blocks, offset);
  let inParamHeaderOf = -1;
  if (blockId >= 0) {
    const blk = blocks[blockId];
    if (blk.paramOpen >= 0 && blk.paramClose >= 0 && offset > blk.paramOpen && offset < blk.paramClose) {
      inParamHeaderOf = blockId;
    }
  }

  // Object literal key `{ foo: 1 }` (not inside parameter list or after `let`/`const`/`var`).
  const isSingleColon = nextChar === ":" && text[nextIdx + 1] !== ":" && text[nextIdx + 1] !== "=";
  const isObjectKey =
    !dotAccess &&
    !isColonColon &&
    !isCall &&
    isSingleColon &&
    inParamHeaderOf < 0 &&
    (prevChar === "{" || prevChar === "," || prevIdx < 0) &&
    !DECL_KEYWORDS.has(prevWord);

  // Assignment / mutation write detection
  let isAssignmentWrite = false;
  if (nextChar === "=") {
    const afterEq = text[nextIdx + 1] ?? "";
    if (afterEq !== "=" && afterEq !== ">") {
      isAssignmentWrite = true;
    }
  } else if (
    (nextChar === "+" ||
      nextChar === "-" ||
      nextChar === "*" ||
      nextChar === "/" ||
      nextChar === "%" ||
      nextChar === "&" ||
      nextChar === "|" ||
      nextChar === "^" ||
      nextChar === ":") &&
    text[nextIdx + 1] === "="
  ) {
    isAssignmentWrite = true;
  } else if (
    (nextChar === "<" && text[nextIdx + 1] === "<" && text[nextIdx + 2] === "=") ||
    (nextChar === ">" && text[nextIdx + 1] === ">" && (text[nextIdx + 2] === "=" || (text[nextIdx + 2] === ">" && text[nextIdx + 3] === "="))) ||
    (nextChar === "?" && text[nextIdx + 1] === "?" && text[nextIdx + 2] === "=") ||
    (nextChar === "&" && text[nextIdx + 1] === "&" && text[nextIdx + 2] === "=") ||
    (nextChar === "|" && text[nextIdx + 1] === "|" && text[nextIdx + 2] === "=")
  ) {
    isAssignmentWrite = true;
  } else if (
    (nextChar === "+" && text[nextIdx + 1] === "+") ||
    (nextChar === "-" && text[nextIdx + 1] === "-") ||
    (prevChar === "+" && prevIdx > 0 && text[prevIdx - 1] === "+") ||
    (prevChar === "-" && prevIdx > 0 && text[prevIdx - 1] === "-")
  ) {
    isAssignmentWrite = true;
  }

  // Declaration detection
  let isDeclaration = false;
  if (!dotAccess && !isColonColon) {
    if (isMethodDeclKeyword || isTypeDeclKeyword) {
      isDeclaration = true;
    } else if (!isCall && DECL_KEYWORDS.has(prevWord)) {
      isDeclaration = true;
    } else if (!isCall && inParamHeaderOf >= 0 && isSingleColon) {
      // TypeScript / Rust / Kotlin / Python parameter `name: Type`
      isDeclaration = true;
    } else if (!isCall && inParamHeaderOf >= 0 && prevChar === "(" && (nextChar === "," || nextChar === ")" || nextChar === "=")) {
      // Untyped JS/TS/Python parameter `(x, y)` inside function/arrow/def header
      const blk = blocks[inParamHeaderOf];
      const beforeParam = skipWsBack(text, mask, blk.paramOpen - 1);
      const beforeWord =
        beforeParam >= 0 && isIdentCharCode(text.charCodeAt(beforeParam))
          ? readWordEndingAt(text, beforeParam)
          : "";
      if (beforeWord !== "if" && beforeWord !== "while" && beforeWord !== "switch" && beforeWord !== "return") {
        // Check if block header looks like a function/lambda/catch
        const headerPrefix = text.slice(blk.headerStart, blk.open);
        if (/(?:\bfunction\b|\bfn\b|\bdef\b|\bfunc\b|\bfun\b|\bcatch\b|=>)/.test(headerPrefix)) {
          isDeclaration = true;
        }
      }
    } else if (!isCall && (nextChar === "=" || nextChar === ";" || nextChar === "," || nextChar === ")" || nextChar === ":")) {
      // Java / Kotlin / C / C++ / C# typed declaration: `Type name`, `List<T> name`, `T[] name`, `T... name`
      if (prevChar === ">" || prevChar === "]" || (prevChar === "." && prevIdx >= 2 && text[prevIdx - 1] === "." && text[prevIdx - 2] === ".")) {
        isDeclaration = true;
      } else if (prevWord && !NON_DECL_PREV_WORDS.has(prevWord)) {
        if (PRIMITIVE_TYPES.has(prevWord) || isPascalTypeName(prevWord)) {
          isDeclaration = true;
        }
      }
    } else if (isCall && !NON_DECL_PREV_WORDS.has(prevWord) && (prevChar === ">" || prevChar === "]" || PRIMITIVE_TYPES.has(prevWord) || isPascalTypeName(prevWord) || DECL_KEYWORDS.has(prevWord))) {
      // Java / C# / C++ method declaration `public ReturnType foo(...) {`
      const closeParen = findMatchingBracket(text, nextIdx, language);
      if (closeParen?.matched && closeParen.close) {
        const afterParen = skipWsFwd(text, mask, closeParen.close.offset + 1);
        const afterChar = afterParen < text.length ? text[afterParen] : "";
        if (afterChar === "{" || afterChar === ";") {
          isDeclaration = true;
        } else if (afterParen < text.length && isIdentCharCode(text.charCodeAt(afterParen))) {
          let wEnd = afterParen;
          while (wEnd < text.length && isIdentCharCode(text.charCodeAt(wEnd))) wEnd += 1;
          const kw = text.slice(afterParen, wEnd);
          if (kw === "throws" || kw === "default" || kw === "where") isDeclaration = true;
        }
      }
    }
  }

  return {
    offset,
    endOffset,
    line,
    col,
    dotAccess,
    receiverWord,
    isSelfReceiver,
    isColonColon,
    isCall,
    isMethodLike,
    isDeclaration,
    isAssignmentWrite,
    isObjectKey,
    blockId,
    inParamHeaderOf,
  };
}

/**
 * Compute IDEA-style logical symbol occurrences across the full document, including:
 * - Comment / string / keyword filtering
 * - Lexical block scope + shadowing isolation for local variables & parameters
 * - Field / `this.field` / method / member-property role separation
 * - Read vs Write (declaration / assignment) classification
 * - Full-document occurrence list for Overview Ruler ticks & F2 scoped rename
 */
export function findDocumentSymbolOccurrences(
  text: string,
  lines: readonly string[],
  cursorLine: number,
  cursorCol: number,
  selection: SelectionRange | null,
  language?: string | null,
  maxMatches = 600,
): DocumentSymbolAnalysis | null {
  if (!text || lines.length === 0) return null;
  const lineStarts = buildLineStarts(text);
  const group = maskGroupForLanguage(language);
  const isPlain = group === "plain";
  const mask = maskCodeForBrackets(text, language);

  let needle = "";
  let isWholeIdentifier = false;
  let activeOffset = -1;
  let activeEndOffset = -1;

  if (selection && selection.startLine === selection.endLine && selection.endCol > selection.startCol) {
    const lineText = lines[selection.startLine - 1] ?? "";
    const selected = lineText.slice(selection.startCol, selection.endCol);
    if (selected.length === 0 || selected.length > 80 || selected.trim().length === 0) {
      return null;
    }
    const lineBase = lineStarts[selection.startLine - 1] ?? 0;
    activeOffset = lineBase + selection.startCol;
    activeEndOffset = lineBase + selection.endCol;
    needle = selected;

    // Check if the user selected a single exact identifier (e.g. double-click or drag over a variable name).
    let validIdent = isIdentStartCharCode(selected.charCodeAt(0));
    for (let i = 1; validIdent && i < selected.length; i += 1) {
      if (!isIdentCharCode(selected.charCodeAt(i))) validIdent = false;
    }
    const leftBoundary =
      selection.startCol === 0 || !isIdentCharCode(lineText.charCodeAt(selection.startCol - 1));
    const rightBoundary =
      selection.endCol >= lineText.length || !isIdentCharCode(lineText.charCodeAt(selection.endCol));
    if (validIdent && leftBoundary && rightBoundary && !isAsciiDigitOnly(selected)) {
      isWholeIdentifier = true;
    } else {
      // Deliberate non-identifier substring selection (require >= 2 chars so selecting 1 space/char isn't noisy).
      if (selected.length < 2) return null;
      const results: SymbolOccurrence[] = [];
      let from = text.indexOf(needle, 0);
      while (from !== -1 && results.length < maxMatches) {
        const endOff = from + needle.length;
        const pos = offsetToLineCol(lineStarts, from);
        results.push({
          line: pos.line,
          start: pos.col,
          end: pos.col + needle.length,
          offset: from,
          endOffset: endOff,
          isActive: from === activeOffset && endOff === activeEndOffset,
          kind: "read",
        });
        from = text.indexOf(needle, endOff);
      }
      return {
        symbol: needle,
        isIdentifier: false,
        canRename: false,
        scopeKind: "selection",
        occurrences: results,
      };
    }
  } else {
    const lineText = lines[cursorLine - 1];
    if (!lineText) return null;
    let probe = Math.max(0, Math.min(lineText.length, cursorCol));
    if (probe === lineText.length || !isIdentCharCode(lineText.charCodeAt(probe))) {
      if (probe > 0 && isIdentCharCode(lineText.charCodeAt(probe - 1))) {
        probe -= 1;
      } else {
        return null;
      }
    }
    let s = probe;
    let e = probe + 1;
    while (s > 0 && isIdentCharCode(lineText.charCodeAt(s - 1))) s -= 1;
    while (e < lineText.length && isIdentCharCode(lineText.charCodeAt(e))) e += 1;
    const word = lineText.slice(s, e);
    if (word.length === 0 || word.length > 80 || isAsciiDigitOnly(word)) return null;
    if (!isIdentStartCharCode(word.charCodeAt(0))) return null;
    if (isPlain && word.length < 2) return null;
    const lineBase = lineStarts[cursorLine - 1] ?? 0;
    needle = word;
    isWholeIdentifier = true;
    activeOffset = lineBase + s;
    activeEndOffset = lineBase + e;
  }

  if (!isWholeIdentifier || activeOffset < 0) return null;

  // Comment / string or plain text fallback
  const activeInMasked = !isPlain && mask[activeOffset] === 1;
  if (isPlain || activeInMasked) {
    if (needle.length < 2) return null;
    const results: SymbolOccurrence[] = [];
    const nLen = needle.length;
    let from = text.indexOf(needle, 0);
    while (from !== -1 && results.length < maxMatches) {
      const endOff = from + nLen;
      const leftOk = from === 0 || !isIdentCharCode(text.charCodeAt(from - 1));
      const rightOk = endOff >= text.length || !isIdentCharCode(text.charCodeAt(endOff));
      if (leftOk && rightOk && (isPlain || mask[from] === 1)) {
        const pos = offsetToLineCol(lineStarts, from);
        results.push({
          line: pos.line,
          start: pos.col,
          end: pos.col + nLen,
          offset: from,
          endOffset: endOff,
          isActive: from === activeOffset && endOff === activeEndOffset,
          kind: "read",
        });
      }
      from = text.indexOf(needle, endOff);
    }
    return {
      symbol: needle,
      isIdentifier: false,
      canRename: false,
      scopeKind: "file",
      occurrences: results,
    };
  }

  // Skip language keywords in code!
  if (isCodeKeyword(needle, language)) return null;

  // Collect all unmasked whole-word occurrences of `needle` in the document.
  const blocks = buildBraceTree(text, mask, lineStarts, language);
  const allTokens: TokenContext[] = [];
  const nLen = needle.length;
  let from = text.indexOf(needle, 0);
  while (from !== -1 && allTokens.length < maxMatches * 2) {
    const endOff = from + nLen;
    if (mask[from] === 0) {
      const leftOk = from === 0 || !isIdentCharCode(text.charCodeAt(from - 1));
      const rightOk = endOff >= text.length || !isIdentCharCode(text.charCodeAt(endOff));
      if (leftOk && rightOk) {
        allTokens.push(classifyToken(text, mask, lineStarts, blocks, from, endOff, language));
      }
    }
    from = text.indexOf(needle, endOff);
  }

  const activeTok = allTokens.find((t) => t.offset === activeOffset && t.endOffset === activeEndOffset);
  if (!activeTok) return null;

  const langLower = (language ?? "").trim().toLowerCase();
  const allowCallableVars = FIRST_CLASS_FN_LANGUAGES.has(langLower);

  // Map each blockId -> whether it declares `needle` as a non-method local/field/param.
  const declBlockIds = new Set<number>();
  const localDeclBlocks: number[] = [];
  const classFieldDeclBlocks: number[] = [];
  for (const tok of allTokens) {
    if (tok.isDeclaration && !tok.isMethodLike && !tok.dotAccess) {
      declBlockIds.add(tok.blockId);
      if (tok.blockId >= 0 && !blocks[tok.blockId].isClassLike) {
        localDeclBlocks.push(tok.blockId);
      } else {
        classFieldDeclBlocks.push(tok.blockId);
      }
    }
  }

  // Find innermost enclosing local declaration block for any token.
  const findNearestLocalDeclBlock = (tok: TokenContext): number => {
    let cur = tok.blockId;
    while (cur >= 0) {
      if (!blocks[cur].isClassLike && declBlockIds.has(cur)) {
        return cur;
      }
      cur = blocks[cur].parentId;
    }
    return -1;
  };

  let filtered: TokenContext[] = [];
  let scopeKind: DocumentSymbolAnalysis["scopeKind"] = "file";

  if (activeTok.isMethodLike && !allowCallableVars) {
    // Method / function (Java/C#/C++): match method calls, declarations, and `::method` refs only.
    scopeKind = "method";
    if (activeTok.dotAccess && !activeTok.isSelfReceiver && activeTok.receiverWord && !isPascalTypeName(activeTok.receiverWord)) {
      filtered = allTokens.filter(
        (t) =>
          t.isMethodLike &&
          (t.isDeclaration ||
            t.isColonColon ||
            !t.dotAccess ||
            t.isSelfReceiver ||
            t.receiverWord === activeTok.receiverWord ||
            !t.receiverWord),
      );
    } else {
      filtered = allTokens.filter((t) => t.isMethodLike);
    }
  } else if (activeTok.isMethodLike && allowCallableVars && findNearestLocalDeclBlock(activeTok) < 0) {
    // Function declaration / call in JS/TS/Rust/Go/Python when not a local variable callback
    scopeKind = "method";
    filtered = allTokens.filter((t) => {
      if (t.isObjectKey) return false;
      if (t.dotAccess && !t.isSelfReceiver && !activeTok.dotAccess) return false;
      return true;
    });
  } else if (activeTok.dotAccess && !activeTok.isSelfReceiver && !isPascalTypeName(activeTok.receiverWord)) {
    // Non-self member property access `obj.prop`
    scopeKind = "member";
    filtered = allTokens.filter(
      (t) =>
        (t.dotAccess && !t.isMethodLike) ||
        t.isObjectKey ||
        (t.isDeclaration && (t.blockId < 0 || blocks[t.blockId].isClassLike)),
    );
  } else {
    // Local variable/parameter vs Class field/constant vs top-level identifier
    const activeLocalDeclBlock = activeTok.isSelfReceiver ? -1 : findNearestLocalDeclBlock(activeTok);
    if (activeLocalDeclBlock >= 0 && !activeTok.dotAccess) {
      // Strictly scoped to `activeLocalDeclBlock`, excluding shadowing inner blocks and `.name` properties!
      scopeKind = "local";
      const shadowingInnerBlocks = localDeclBlocks.filter(
        (bid) => bid !== activeLocalDeclBlock && isBlockAncestorOrSame(blocks, activeLocalDeclBlock, bid),
      );
      filtered = allTokens.filter((t) => {
        if (t.dotAccess || t.isColonColon || t.isObjectKey) return false;
        if (!allowCallableVars && t.isMethodLike) return false;
        if (!isBlockAncestorOrSame(blocks, activeLocalDeclBlock, t.blockId)) return false;
        for (const shadowId of shadowingInnerBlocks) {
          if (isBlockAncestorOrSame(blocks, shadowId, t.blockId)) return false;
        }
        return true;
      });
    } else if (activeTok.isSelfReceiver || classFieldDeclBlocks.length > 0) {
      // Class field / constant (e.g. `private final Config config;` + `this.config` + unshadowed `config`)
      scopeKind = "member";
      const ownerClassBlock = (() => {
        if (activeTok.blockId >= 0 && blocks[activeTok.blockId].isClassLike) return activeTok.blockId;
        let cur = activeTok.blockId;
        while (cur >= 0) {
          if (blocks[cur].isClassLike) return cur;
          cur = blocks[cur].parentId;
        }
        return classFieldDeclBlocks[0] ?? -1;
      })();
      filtered = allTokens.filter((t) => {
        if (ownerClassBlock >= 0 && !isBlockAncestorOrSame(blocks, ownerClassBlock, t.blockId)) {
          // Allow top-level imports/static references if outside class
          return t.dotAccess && isPascalTypeName(t.receiverWord);
        }
        if (!allowCallableVars && t.isMethodLike) return false;
        if (t.isSelfReceiver) return true;
        if (t.dotAccess && isPascalTypeName(t.receiverWord)) return true;
        if (t.dotAccess) return false;
        // Exclude bare references inside any inner block that shadows this field with a local/param!
        if (findNearestLocalDeclBlock(t) >= 0) return false;
        return true;
      });
    } else {
      // Top-level / imported / type / fallback code identifier
      scopeKind = "file";
      filtered = allTokens.filter((t) => {
        if (!allowCallableVars && t.isMethodLike && !activeTok.isMethodLike) return false;
        if (t.dotAccess && !t.isSelfReceiver && !isPascalTypeName(t.receiverWord)) return false;
        if (findNearestLocalDeclBlock(t) >= 0) return false;
        return true;
      });
    }
  }

  // Always guarantee the active token is included if filtering somehow missed an edge case.
  if (!filtered.includes(activeTok)) {
    filtered.push(activeTok);
    filtered.sort((a, b) => a.offset - b.offset);
  }

  const occurrences: SymbolOccurrence[] = filtered.slice(0, maxMatches).map((t) => ({
    line: t.line,
    start: t.col,
    end: t.col + nLen,
    offset: t.offset,
    endOffset: t.endOffset,
    isActive: t.offset === activeOffset && t.endOffset === activeEndOffset,
    kind: t.isDeclaration || t.isAssignmentWrite ? "write" : "read",
  }));

  return {
    symbol: needle,
    isIdentifier: true,
    canRename: occurrences.length >= 1,
    scopeKind,
    occurrences,
  };
}

export function findVisibleWordOccurrences(
  lines: readonly string[],
  cursorLine: number,
  cursorCol: number,
  selection: SelectionRange | null,
  visibleStartLine: number,
  visibleEndLine: number,
  maxMatches = 200,
  opts?: { text?: string; language?: string | null },
): WordOccurrence[] {
  if (lines.length === 0) return [];
  const startLine = Math.max(1, visibleStartLine);
  const endLine = Math.min(lines.length, visibleEndLine);
  if (startLine > endLine) return [];

  if (opts?.text !== undefined) {
    const analysis = findDocumentSymbolOccurrences(
      opts.text,
      lines,
      cursorLine,
      cursorCol,
      selection,
      opts.language,
      Math.max(maxMatches, 600),
    );
    if (!analysis || analysis.occurrences.length < 2) return [];
    const visible: WordOccurrence[] = [];
    for (let i = 0; i < analysis.occurrences.length && visible.length < maxMatches; i += 1) {
      const occ = analysis.occurrences[i];
      if (occ.line >= startLine && occ.line <= endLine) {
        visible.push(occ);
      }
    }
    return visible;
  }

  let needle = "";
  let wholeWord = true;
  let activeLine = cursorLine;
  let activeStart = -1;
  let activeEnd = -1;

  if (selection && selection.startLine === selection.endLine && selection.endCol > selection.startCol) {
    const lineText = lines[selection.startLine - 1] ?? "";
    const selected = lineText.slice(selection.startCol, selection.endCol);
    if (selected.length < 2 || selected.length > 64 || selected.trim().length === 0) {
      return [];
    }
    needle = selected;
    wholeWord = false;
    activeLine = selection.startLine;
    activeStart = selection.startCol;
    activeEnd = selection.endCol;
  } else {
    const lineText = lines[cursorLine - 1];
    if (!lineText) return [];
    let probe = Math.max(0, Math.min(lineText.length, cursorCol));
    if (probe === lineText.length || !isIdentCharCode(lineText.charCodeAt(probe))) {
      if (probe > 0 && isIdentCharCode(lineText.charCodeAt(probe - 1))) {
        probe -= 1;
      } else {
        return [];
      }
    }
    let s = probe;
    let e = probe + 1;
    while (s > 0 && isIdentCharCode(lineText.charCodeAt(s - 1))) s -= 1;
    while (e < lineText.length && isIdentCharCode(lineText.charCodeAt(e))) e += 1;
    const word = lineText.slice(s, e);
    if (word.length < 2 || word.length > 80 || isAsciiDigitOnly(word)) return [];
    needle = word;
    wholeWord = true;
    activeLine = cursorLine;
    activeStart = s;
    activeEnd = e;
  }

  const results: WordOccurrence[] = [];
  const nLen = needle.length;
  for (let lineNum = startLine; lineNum <= endLine && results.length < maxMatches; lineNum += 1) {
    const lineText = lines[lineNum - 1];
    if (!lineText || lineText.length < nLen) continue;
    let from = lineText.indexOf(needle, 0);
    while (from !== -1 && results.length < maxMatches) {
      const end = from + nLen;
      if (
        !wholeWord ||
        ((from === 0 || !isIdentCharCode(lineText.charCodeAt(from - 1))) &&
          (end === lineText.length || !isIdentCharCode(lineText.charCodeAt(end))))
      ) {
        results.push({
          line: lineNum,
          start: from,
          end,
          isActive: lineNum === activeLine && from === activeStart && end === activeEnd,
        });
      }
      from = lineText.indexOf(needle, from + nLen);
    }
  }

  // Only show word occurrence highlights when at least 2 occurrences exist (matching IDEA/VSCode).
  if (results.length < 2) return [];
  return results;
}

const STICKY_CONTROL_HEAD = /^(?:if|else|for|while|do|switch|try|catch|finally|synchronized|match|loop|with|unsafe)\b/;
const STICKY_DECL_HEAD =
  /(?:^(?:export\s+)?(?:default\s+)?(?:public|private|protected|internal|open|abstract|sealed|static|final|async|override|inline|suspend|pub(?:\([^)]*\))?|\s)*(?:class|interface|enum|record|struct|trait|impl|object|namespace|module|mod|function|fn|fun|func|def)\b|=>\s*\{?\s*$|\)\s*(?:throws\s+[\w.,\s<>]+)?(?::\s*[\w.<>,\s|?&[\]]+)?\s*\{?\s*$)/;

function pickStickyHeaderLine(lines: readonly string[], openLine: number): { line: number; text: string } | null {
  let idx = openLine - 1;
  if (idx < 0 || idx >= lines.length) return null;
  let trimmed = lines[idx].trim();
  // Allman brace `{` on its own line: look up 1-3 lines for signature
  if (trimmed === "{" || trimmed.startsWith("throws ") || trimmed.startsWith("where ")) {
    for (let k = idx - 1; k >= Math.max(0, idx - 4); k -= 1) {
      const cand = lines[k].trim();
      if (!cand || cand.startsWith("//") || cand.startsWith("*") || cand.startsWith("@")) continue;
      idx = k;
      trimmed = cand;
      break;
    }
  }
  if (!trimmed || STICKY_CONTROL_HEAD.test(trimmed)) return null;
  if (!STICKY_DECL_HEAD.test(trimmed)) return null;
  return { line: idx + 1, text: trimmed };
}

/**
 * Compute VSCode / IDEA Sticky Scroll headers for the top visible line in the editor.
 */
export function computeStickyScopes(
  text: string,
  lines: readonly string[],
  topVisibleLine: number,
  language?: string | null,
  maxDepth = 3,
  tabSize = 4,
): StickyScopeHeader[] {
  if (!text || lines.length < 12 || topVisibleLine <= 1) return [];
  const group = maskGroupForLanguage(language);
  if (group === "plain") return [];

  if (isIndentScopedLanguage(language)) {
    const langLower = (language ?? "").trim().toLowerCase();
    const isPy = langLower === "python" || langLower === "py";
    const startIdx = Math.min(lines.length - 1, topVisibleLine - 1);
    let refIdx = startIdx;
    while (refIdx < lines.length && lines[refIdx].trim().length === 0) refIdx += 1;
    if (refIdx >= lines.length) return [];
    let currentIndent = leadingIndentWidth(lines[refIdx], tabSize);
    const headers: StickyScopeHeader[] = [];
    for (let i = startIdx - 1; i >= 0 && currentIndent > 0; i -= 1) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const ind = leadingIndentWidth(lines[i], tabSize);
      if (ind < currentIndent) {
        currentIndent = ind;
        const ok = isPy
          ? /^(?:async\s+def|def|class)\s+/.test(trimmed)
          : trimmed.endsWith(":") && !trimmed.startsWith("-");
        if (ok) {
          headers.push({ line: i + 1, text: trimmed, indent: ind });
        }
      }
    }
    headers.reverse();
    return headers.slice(0, maxDepth);
  }

  const lineStarts = buildLineStarts(text);
  const mask = maskCodeForBrackets(text, language);
  const blocks = buildBraceTree(text, mask, lineStarts, language);
  if (blocks.length === 0) return [];

  const headers: StickyScopeHeader[] = [];
  const seenLines = new Set<number>();
  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i];
    if (b.openLine < topVisibleLine && b.closeLine >= topVisibleLine && b.closeLine - b.openLine >= 4) {
      const picked = pickStickyHeaderLine(lines, b.openLine);
      if (picked && picked.line < topVisibleLine && !seenLines.has(picked.line)) {
        seenLines.add(picked.line);
        headers.push({
          line: picked.line,
          text: picked.text,
          indent: leadingIndentWidth(lines[picked.line - 1] ?? "", tabSize),
        });
      }
    }
  }
  headers.sort((a, b) => a.line - b.line);
  return headers.slice(-maxDepth);
}
