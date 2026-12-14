export interface TextRange {
  start: number;
  end: number;
}

export interface WordDiffPairResult {
  delRanges: TextRange[];
  addRanges: TextRange[];
}

export const MAX_WORD_DIFF_TOKENS = 300;
export const MAX_WORD_DIFF_CHARS = 8_192;
export const MIN_WORD_DIFF_SIMILARITY = 0.3;

interface Token {
  text: string;
  start: number;
  end: number;
}

const TOKEN_REGEX = /[A-Za-z0-9_]+|[ \t\r\n]+|[\u00C0-\u024F\u0400-\u04FF]+|./gu;

function tokenizeBounded(text: string): Token[] | null {
  if (text.length === 0) return [];
  if (text.length > MAX_WORD_DIFF_CHARS) return null;

  const tokens: Token[] = [];
  TOKEN_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOKEN_REGEX.exec(text)) !== null) {
    tokens.push({
      text: match[0],
      start: match.index,
      end: match.index + match[0].length,
    });
    if (tokens.length > MAX_WORD_DIFF_TOKENS) {
      return null;
    }
  }
  return tokens;
}

function mergeContiguousRanges(ranges: TextRange[]): TextRange[] {
  if (ranges.length <= 1) return ranges;
  const merged: TextRange[] = [{ ...ranges[0] }];
  for (let i = 1; i < ranges.length; i += 1) {
    const prev = merged[merged.length - 1];
    const curr = ranges[i];
    if (curr.start <= prev.end) {
      if (curr.end > prev.end) prev.end = curr.end;
    } else {
      merged.push({ ...curr });
    }
  }
  return merged;
}

function normalizeRanges(ranges: readonly TextRange[], maxLen: number): TextRange[] {
  if (ranges.length === 0 || maxLen <= 0) return [];
  const valid: TextRange[] = [];
  for (const r of ranges) {
    const start = Math.max(0, Math.min(maxLen, r.start));
    const end = Math.max(0, Math.min(maxLen, r.end));
    if (end > start) valid.push({ start, end });
  }
  if (valid.length === 0) return [];
  valid.sort((a, b) => a.start - b.start || a.end - b.end);
  return mergeContiguousRanges(valid);
}

/**
 * Compute bounded token-level intraline diff ranges for a paired `del` and `add` line.
 * Falls back to empty ranges (whole-line tint) when either line exceeds token or character caps.
 */
export function computeWordDiff(oldText: string, newText: string): WordDiffPairResult {
  if (oldText === newText) {
    return { delRanges: [], addRanges: [] };
  }

  const oldTokens = tokenizeBounded(oldText);
  const newTokens = tokenizeBounded(newText);
  if (!oldTokens || !newTokens) {
    return { delRanges: [], addRanges: [] };
  }

  const oldLen = oldTokens.length;
  const newLen = newTokens.length;

  let prefix = 0;
  while (
    prefix < oldLen &&
    prefix < newLen &&
    oldTokens[prefix].text === newTokens[prefix].text
  ) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    oldLen - 1 - suffix > prefix &&
    newLen - 1 - suffix > prefix &&
    oldTokens[oldLen - 1 - suffix].text === newTokens[newLen - 1 - suffix].text
  ) {
    suffix += 1;
  }

  const m = oldLen - prefix - suffix;
  const n = newLen - prefix - suffix;

  if (m === 0 && n === 0) {
    return { delRanges: [], addRanges: [] };
  }

  const rawDel: TextRange[] = [];
  const rawAdd: TextRange[] = [];

  if (m === 0) {
    for (let j = 0; j < n; j += 1) {
      const t = newTokens[prefix + j];
      rawAdd.push({ start: t.start, end: t.end });
    }
    return { delRanges: [], addRanges: mergeContiguousRanges(rawAdd) };
  }

  if (n === 0) {
    for (let i = 0; i < m; i += 1) {
      const t = oldTokens[prefix + i];
      rawDel.push({ start: t.start, end: t.end });
    }
    return { delRanges: mergeContiguousRanges(rawDel), addRanges: [] };
  }

  const cols = n + 1;
  const dp = new Uint16Array((m + 1) * cols);

  for (let i = m - 1; i >= 0; i -= 1) {
    const oldTok = oldTokens[prefix + i].text;
    const row = i * cols;
    const nextRow = (i + 1) * cols;
    for (let j = n - 1; j >= 0; j -= 1) {
      if (oldTok === newTokens[prefix + j].text) {
        dp[row + j] = dp[nextRow + j + 1] + 1;
      } else {
        const down = dp[nextRow + j];
        const right = dp[row + j + 1];
        dp[row + j] = down >= right ? down : right;
      }
    }
  }

  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    const oldTok = oldTokens[prefix + i];
    const newTok = newTokens[prefix + j];
    if (oldTok.text === newTok.text) {
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
      rawDel.push({ start: oldTok.start, end: oldTok.end });
      i += 1;
    } else {
      rawAdd.push({ start: newTok.start, end: newTok.end });
      j += 1;
    }
  }

  while (i < m) {
    const oldTok = oldTokens[prefix + i];
    rawDel.push({ start: oldTok.start, end: oldTok.end });
    i += 1;
  }

  while (j < n) {
    const newTok = newTokens[prefix + j];
    rawAdd.push({ start: newTok.start, end: newTok.end });
    j += 1;
  }

  const mergedDel = mergeContiguousRanges(rawDel);
  const mergedAdd = mergeContiguousRanges(rawAdd);

  // Skip intraline highlights when both lines are non-empty and largely rewritten
  // (< 30% unchanged characters) so full replacements stay a clean single row tint.
  if (oldText.length > 0 && newText.length > 0) {
    let delChanged = 0;
    for (const r of mergedDel) delChanged += r.end - r.start;
    const unchangedChars = Math.max(0, oldText.length - delChanged);
    const maxLen = Math.max(oldText.length, newText.length);

    let oldNonWs = 0;
    let unchangedNonWs = 0;
    let delIdx = 0;
    for (let idx = 0; idx < oldText.length; idx += 1) {
      const ch = oldText[idx];
      const isWs = ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
      if (!isWs) {
        oldNonWs += 1;
        while (delIdx < mergedDel.length && mergedDel[delIdx].end <= idx) {
          delIdx += 1;
        }
        const inDel =
          delIdx < mergedDel.length &&
          idx >= mergedDel[delIdx].start &&
          idx < mergedDel[delIdx].end;
        if (!inDel) unchangedNonWs += 1;
      }
    }
    let newNonWs = 0;
    for (let idx = 0; idx < newText.length; idx += 1) {
      const ch = newText[idx];
      if (ch !== " " && ch !== "\t" && ch !== "\r" && ch !== "\n") {
        newNonWs += 1;
      }
    }
    const maxNonWs = Math.max(oldNonWs, newNonWs);

    if (
      unchangedChars / maxLen < MIN_WORD_DIFF_SIMILARITY ||
      (maxNonWs > 0 && unchangedNonWs / maxNonWs < MIN_WORD_DIFF_SIMILARITY)
    ) {
      return { delRanges: [], addRanges: [] };
    }
  }

  return {
    delRanges: mergedDel,
    addRanges: mergedAdd,
  };
}

export interface UnifiedWordDiffLine {
  type: "context" | "add" | "del";
  text: string;
}

/**
 * Pair contiguous `del` and `add` runs within a unified diff hunk and compute intraline ranges per line index.
 */
export function computeHunkWordDiffs(
  lines: readonly UnifiedWordDiffLine[],
): (TextRange[] | null)[] {
  const result: (TextRange[] | null)[] = new Array(lines.length).fill(null);
  let i = 0;

  while (i < lines.length) {
    if (lines[i].type === "context") {
      i += 1;
      continue;
    }

    const delIndices: number[] = [];
    while (i < lines.length && lines[i].type === "del") {
      delIndices.push(i);
      i += 1;
    }

    const addIndices: number[] = [];
    while (i < lines.length && lines[i].type === "add") {
      addIndices.push(i);
      i += 1;
    }

    const paired = Math.min(delIndices.length, addIndices.length);
    for (let k = 0; k < paired; k += 1) {
      const delIdx = delIndices[k];
      const addIdx = addIndices[k];
      const diff = computeWordDiff(lines[delIdx].text, lines[addIdx].text);
      if (diff.delRanges.length > 0) result[delIdx] = diff.delRanges;
      if (diff.addRanges.length > 0) result[addIdx] = diff.addRanges;
    }
  }

  return result;
}

export interface SplitWordDiffRow {
  left: { kind: "context" | "del" | "empty"; text: string };
  right: { kind: "context" | "add" | "empty"; text: string };
}

/**
 * Compute intraline word diff ranges for each paired `del`/`add` row in split diff view.
 */
export function computeSplitWordDiffs(
  rows: readonly SplitWordDiffRow[],
): { left: (TextRange[] | null)[]; right: (TextRange[] | null)[] } {
  const left: (TextRange[] | null)[] = new Array(rows.length).fill(null);
  const right: (TextRange[] | null)[] = new Array(rows.length).fill(null);

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row.left.kind === "del" && row.right.kind === "add") {
      const diff = computeWordDiff(row.left.text, row.right.text);
      if (diff.delRanges.length > 0) left[i] = diff.delRanges;
      if (diff.addRanges.length > 0) right[i] = diff.addRanges;
    }
  }

  return { left, right };
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const NAMED_ENTITIES: Record<string, string> = {
  "&lt;": "<",
  "&gt;": ">",
  "&amp;": "&",
  "&quot;": '"',
  "&apos;": "'",
  "&nbsp;": "\u00A0",
};

const ENTITY_RE = /^&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]*));/;

function decodedEntityLength(entity: string): number {
  const known = NAMED_ENTITIES[entity];
  if (known !== undefined) return known.length;

  const match = ENTITY_RE.exec(entity);
  if (!match) return entity.length;

  if (match[1] !== undefined) {
    const cp = Number.parseInt(match[1], 10);
    if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
      return cp > 0xffff ? 2 : 1;
    }
  } else if (match[2] !== undefined) {
    const cp = Number.parseInt(match[2], 16);
    if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
      return cp > 0xffff ? 2 : 1;
    }
  }

  return 1;
}

/**
 * Safely wrap character `ranges` (indexed against `plainText`) inside `highlightedHtml`
 * (or HTML-escaped `plainText` when `highlightedHtml` is `null`) with `<span class="...">`.
 * Never corrupts HTML tags, nested highlight.js spans, HTML entities, or UTF-16 surrogate pairs.
 */
export function applyWordHighlightsToHtml(
  highlightedHtml: string | null,
  plainText: string,
  ranges: readonly TextRange[],
  className: string,
): string {
  const normalized = normalizeRanges(ranges, plainText.length);

  if (highlightedHtml === null) {
    if (normalized.length === 0) return escapeHtml(plainText);
    const safeClass = escapeHtml(className);
    let out = "";
    let cursor = 0;
    for (const r of normalized) {
      if (r.start > cursor) {
        out += escapeHtml(plainText.slice(cursor, r.start));
      }
      out += `<span class="${safeClass}">${escapeHtml(plainText.slice(r.start, r.end))}</span>`;
      cursor = r.end;
    }
    if (cursor < plainText.length) {
      out += escapeHtml(plainText.slice(cursor));
    }
    return out;
  }

  if (normalized.length === 0 || plainText.length === 0) {
    return highlightedHtml;
  }

  const safeClass = escapeHtml(className);
  const openTag = `<span class="${safeClass}">`;

  let out = "";
  let i = 0;
  let plainPos = 0;
  let rangeIdx = 0;
  let inHighlight = false;

  const closeIfOpen = () => {
    if (inHighlight) {
      out += "</span>";
      inHighlight = false;
    }
  };

  while (i < highlightedHtml.length) {
    const ch = highlightedHtml[i];

    // Preserve HTML tags verbatim; close active word-highlight span before crossing any tag boundary.
    if (ch === "<") {
      const end = highlightedHtml.indexOf(">", i);
      if (end === -1) {
        closeIfOpen();
        out += highlightedHtml.slice(i);
        break;
      }
      closeIfOpen();
      out += highlightedHtml.slice(i, end + 1);
      i = end + 1;
      continue;
    }

    // Consume an atomic HTML entity or a single code point from text content.
    let unit: string;
    let unitPlainLen: number;

    if (ch === "&") {
      const match = ENTITY_RE.exec(highlightedHtml.slice(i));
      if (match) {
        unit = match[0];
        unitPlainLen = decodedEntityLength(unit);
      } else {
        unit = "&";
        unitPlainLen = 1;
      }
    } else {
      const code = highlightedHtml.charCodeAt(i);
      const isHighSurrogate =
        code >= 0xd800 &&
        code <= 0xdbff &&
        i + 1 < highlightedHtml.length &&
        highlightedHtml.charCodeAt(i + 1) >= 0xdc00 &&
        highlightedHtml.charCodeAt(i + 1) <= 0xdfff;
      unit = isHighSurrogate ? highlightedHtml.slice(i, i + 2) : ch;
      unitPlainLen = unit.length;
    }

    while (rangeIdx < normalized.length && normalized[rangeIdx].end <= plainPos) {
      rangeIdx += 1;
    }

    const activeRange = rangeIdx < normalized.length ? normalized[rangeIdx] : null;
    const isHighlightedUnit =
      activeRange !== null &&
      plainPos < activeRange.end &&
      plainPos + unitPlainLen > activeRange.start;

    if (isHighlightedUnit) {
      if (!inHighlight) {
        out += openTag;
        inHighlight = true;
      }
    } else {
      closeIfOpen();
    }

    out += unit;
    i += unit.length;
    plainPos += unitPlainLen;

    if (activeRange !== null && plainPos >= activeRange.end) {
      closeIfOpen();
      rangeIdx += 1;
    }
  }

  closeIfOpen();
  return out;
}
