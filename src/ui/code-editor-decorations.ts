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

export interface WordOccurrence {
  /** 1-based line number */
  line: number;
  /** 0-based UTF-16 start column */
  start: number;
  /** 0-based UTF-16 exclusive end column */
  end: number;
  isActive: boolean;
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

function isIdentCharCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 36
  );
}

function isAsciiDigitOnly(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

export function findVisibleWordOccurrences(
  lines: readonly string[],
  cursorLine: number,
  cursorCol: number,
  selection: SelectionRange | null,
  visibleStartLine: number,
  visibleEndLine: number,
  maxMatches = 200,
): WordOccurrence[] {
  if (lines.length === 0) return [];
  const startLine = Math.max(1, visibleStartLine);
  const endLine = Math.min(lines.length, visibleEndLine);
  if (startLine > endLine) return [];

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
