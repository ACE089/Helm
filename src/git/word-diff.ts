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
export const MIN_WORD_DIFF_SIMILARITY = 0.45;

const MAX_WORD_DIFF_RANGES_PER_LINE = 5;
const MAX_MULTI_EDIT_COVERAGE = 0.55;
const MAX_OPTIMAL_PAIR_CELLS = 256;

interface Token {
  text: string;
  start: number;
  end: number;
  weight: number;
}

interface DiffBlock {
  kind: "equal" | "edit";
  oldStart: number;
  oldEnd: number;
  newStart: number;
  newEnd: number;
}

const TOKEN_REGEX = /[A-Za-z0-9_]+|[ \t\r\n]+|[\u00C0-\u024F\u0400-\u04FF]+|./gu;
const WHITESPACE_ONLY_RE = /^[ \t\r\n]+$/;
const WORD_TOKEN_RE = /^[A-Za-z0-9_\u00C0-\u024F\u0400-\u04FF]+$/;
const ASCII_IDENT_RE = /^[A-Za-z0-9_]+$/;
const CJK_CHAR_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/;
const COMMENT_LEAD_RE = /^[ \t]*(\/\/+|\/\*+|\*+|#+|--+)[ \t]*/;

function tokenWeight(text: string): number {
  if (WHITESPACE_ONLY_RE.test(text)) return 1;
  if (WORD_TOKEN_RE.test(text)) {
    return text.length >= 2 ? Math.min(text.length, 24) * 4 : 3;
  }
  if (CJK_CHAR_RE.test(text)) return 3;
  return 2;
}

function tokenizeBounded(text: string): Token[] | null {
  if (text.length === 0) return [];
  if (text.length > MAX_WORD_DIFF_CHARS) return null;

  const tokens: Token[] = [];
  TOKEN_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOKEN_REGEX.exec(text)) !== null) {
    const tokText = match[0];
    tokens.push({
      text: tokText,
      start: match.index,
      end: match.index + tokText.length,
      weight: tokenWeight(tokText),
    });
    if (tokens.length > MAX_WORD_DIFF_TOKENS) {
      return null;
    }
  }
  return tokens;
}

function isWhitespaceChar(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function countNonWs(text: string, start = 0, end = text.length): number {
  let count = 0;
  for (let i = start; i < end; i += 1) {
    if (!isWhitespaceChar(text[i])) count += 1;
  }
  return count;
}

function countNonWsInRanges(
  text: string,
  ranges: readonly TextRange[],
  bodyStart: number,
): number {
  let count = 0;
  for (const r of ranges) {
    const s = Math.max(bodyStart, r.start);
    const e = Math.min(text.length, r.end);
    for (let i = s; i < e; i += 1) {
      if (!isWhitespaceChar(text[i])) count += 1;
    }
  }
  return count;
}

function sharedCommentBodyStarts(oldText: string, newText: string): { oldStart: number; newStart: number } {
  const mOld = COMMENT_LEAD_RE.exec(oldText);
  const mNew = COMMENT_LEAD_RE.exec(newText);
  if (mOld && mNew && mOld[1] === mNew[1]) {
    return { oldStart: mOld[0].length, newStart: mNew[0].length };
  }
  return { oldStart: 0, newStart: 0 };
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

function shouldAbsorbEqualIsland(
  eqText: string,
  leftNonWs: number,
  rightNonWs: number,
): boolean {
  const eqCore = eqText.trim();
  // Always bridge pure whitespace islands between two edits so spaces never fragment highlights.
  if (eqCore.length === 0) return true;

  // Single coincidental CJK character (e.g. "会" matching across unrelated words) or punctuation.
  if (eqCore.length === 1) {
    if (CJK_CHAR_RE.test(eqCore)) {
      return leftNonWs >= 2 && rightNonWs >= 2;
    }
    if (!ASCII_IDENT_RE.test(eqCore)) {
      if ((eqCore === "=" || eqCore === ";") && leftNonWs <= 4 && rightNonWs <= 4) {
        return false;
      }
      return eqText.length <= 3 && leftNonWs >= 3 && rightNonWs >= 3;
    }
    return false;
  }

  // Tiny 2-char non-ASCII-identifier island (e.g. stray punctuation or 2 CJK chars) between large rewrites.
  if (
    eqCore.length === 2 &&
    eqText.length <= 4 &&
    !ASCII_IDENT_RE.test(eqCore) &&
    leftNonWs >= 5 &&
    rightNonWs >= 5
  ) {
    return true;
  }

  return false;
}

function cleanupSemanticBlocks(
  blocks: DiffBlock[],
  oldText: string,
  newText: string,
): DiffBlock[] {
  const out = blocks.map((b) => ({ ...b }));
  let changed = true;

  while (changed) {
    changed = false;
    for (let idx = 1; idx < out.length - 1; idx += 1) {
      const curr = out[idx];
      if (curr.kind !== "equal") continue;
      const left = out[idx - 1];
      const right = out[idx + 1];
      if (left.kind !== "edit" || right.kind !== "edit") continue;

      const eqText = oldText.slice(curr.oldStart, curr.oldEnd);
      const leftNonWs = Math.max(
        countNonWs(oldText, left.oldStart, left.oldEnd),
        countNonWs(newText, left.newStart, left.newEnd),
      );
      const rightNonWs = Math.max(
        countNonWs(oldText, right.oldStart, right.oldEnd),
        countNonWs(newText, right.newStart, right.newEnd),
      );

      if (shouldAbsorbEqualIsland(eqText, leftNonWs, rightNonWs)) {
        left.oldEnd = right.oldEnd;
        left.newEnd = right.newEnd;
        out.splice(idx, 2);
        changed = true;
        break;
      }
    }
  }

  return out;
}

function computeWordDiffWithScore(
  oldText: string,
  newText: string,
): { result: WordDiffPairResult; similarity: number } {
  const empty = { result: { delRanges: [], addRanges: [] }, similarity: 0 };
  if (oldText === newText) {
    return { result: { delRanges: [], addRanges: [] }, similarity: 1 };
  }

  const oldTokens = tokenizeBounded(oldText);
  const newTokens = tokenizeBounded(newText);
  if (!oldTokens || !newTokens) {
    return empty;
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
    return { result: { delRanges: [], addRanges: [] }, similarity: 1 };
  }

  const blocks: DiffBlock[] = [];
  const pushEqual = (oldStart: number, oldEnd: number, newStart: number, newEnd: number) => {
    if (oldEnd <= oldStart && newEnd <= newStart) return;
    const prev = blocks[blocks.length - 1];
    if (prev && prev.kind === "equal") {
      prev.oldEnd = oldEnd;
      prev.newEnd = newEnd;
    } else {
      blocks.push({ kind: "equal", oldStart, oldEnd, newStart, newEnd });
    }
  };
  const pushEdit = (oldStart: number, oldEnd: number, newStart: number, newEnd: number) => {
    if (oldEnd <= oldStart && newEnd <= newStart) return;
    const prev = blocks[blocks.length - 1];
    if (prev && prev.kind === "edit") {
      prev.oldEnd = Math.max(prev.oldEnd, oldEnd);
      prev.newEnd = Math.max(prev.newEnd, newEnd);
    } else {
      blocks.push({ kind: "edit", oldStart, oldEnd, newStart, newEnd });
    }
  };

  if (prefix > 0) {
    pushEqual(
      oldTokens[0].start,
      oldTokens[prefix - 1].end,
      newTokens[0].start,
      newTokens[prefix - 1].end,
    );
  }

  const midOldStart = prefix < oldLen ? oldTokens[prefix].start : oldText.length;
  const midNewStart = prefix < newLen ? newTokens[prefix].start : newText.length;

  if (m === 0) {
    const addEnd = newTokens[prefix + n - 1].end;
    pushEdit(midOldStart, midOldStart, midNewStart, addEnd);
  } else if (n === 0) {
    const delEnd = oldTokens[prefix + m - 1].end;
    pushEdit(midOldStart, delEnd, midNewStart, midNewStart);
  } else {
    // Weighted LCS strongly prefers aligning real identifiers and meaningful text over stray spaces.
    const cols = n + 1;
    const dp = new Uint32Array((m + 1) * cols);

    for (let i = m - 1; i >= 0; i -= 1) {
      const oldTok = oldTokens[prefix + i];
      const row = i * cols;
      const nextRow = (i + 1) * cols;
      for (let j = n - 1; j >= 0; j -= 1) {
        const down = dp[nextRow + j];
        const right = dp[row + j + 1];
        let best = down >= right ? down : right;
        if (oldTok.text === newTokens[prefix + j].text) {
          const matchScore = dp[nextRow + j + 1] + oldTok.weight;
          if (matchScore >= best) best = matchScore;
        }
        dp[row + j] = best;
      }
    }

    let i = 0;
    let j = 0;
    let oldPos = midOldStart;
    let newPos = midNewStart;

    while (i < m && j < n) {
      const oldTok = oldTokens[prefix + i];
      const newTok = newTokens[prefix + j];
      const cur = dp[i * cols + j];
      if (
        oldTok.text === newTok.text &&
        cur === dp[(i + 1) * cols + (j + 1)] + oldTok.weight
      ) {
        pushEqual(oldTok.start, oldTok.end, newTok.start, newTok.end);
        oldPos = oldTok.end;
        newPos = newTok.end;
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
        pushEdit(oldTok.start, oldTok.end, newPos, newPos);
        oldPos = oldTok.end;
        i += 1;
      } else {
        pushEdit(oldPos, oldPos, newTok.start, newTok.end);
        newPos = newTok.end;
        j += 1;
      }
    }

    while (i < m) {
      const oldTok = oldTokens[prefix + i];
      pushEdit(oldTok.start, oldTok.end, newPos, newPos);
      oldPos = oldTok.end;
      i += 1;
    }

    while (j < n) {
      const newTok = newTokens[prefix + j];
      pushEdit(oldPos, oldPos, newTok.start, newTok.end);
      newPos = newTok.end;
      j += 1;
    }
  }

  if (suffix > 0) {
    pushEqual(
      oldTokens[oldLen - suffix].start,
      oldTokens[oldLen - 1].end,
      newTokens[newLen - suffix].start,
      newTokens[newLen - 1].end,
    );
  }

  const cleaned = cleanupSemanticBlocks(blocks, oldText, newText);

  const rawDel: TextRange[] = [];
  const rawAdd: TextRange[] = [];
  for (const b of cleaned) {
    if (b.kind !== "edit") continue;
    let oS = b.oldStart;
    let oE = b.oldEnd;
    let nS = b.newStart;
    let nE = b.newEnd;
    // Trim identical boundary whitespace that may have been pulled into a merged edit.
    while (oS < oE && nS < nE && oldText[oS] === newText[nS] && isWhitespaceChar(oldText[oS])) {
      oS += 1;
      nS += 1;
    }
    while (
      oE > oS &&
      nE > nS &&
      oldText[oE - 1] === newText[nE - 1] &&
      isWhitespaceChar(oldText[oE - 1])
    ) {
      oE -= 1;
      nE -= 1;
    }
    if (oE > oS) rawDel.push({ start: oS, end: oE });
    if (nE > nS) rawAdd.push({ start: nS, end: nE });
  }

  const delRanges = mergeContiguousRanges(rawDel);
  const addRanges = mergeContiguousRanges(rawAdd);

  if (delRanges.length === 0 && addRanges.length === 0) {
    return { result: { delRanges: [], addRanges: [] }, similarity: 1 };
  }

  // Keep empty-vs-non-empty calls returning the full non-empty span cleanly.
  if (oldText.length === 0 || newText.length === 0) {
    return { result: { delRanges, addRanges }, similarity: 0 };
  }

  // Evaluate similarity and fragmentation on the meaningful body (excluding shared indentation
  // and shared comment markers such as `// `, `* `, `# `, `-- `).
  const { oldStart: bodyOldStart, newStart: bodyNewStart } = sharedCommentBodyStarts(
    oldText,
    newText,
  );
  const oldBodyNonWs = countNonWs(oldText, bodyOldStart);
  const newBodyNonWs = countNonWs(newText, bodyNewStart);
  const maxBodyNonWs = Math.max(oldBodyNonWs, newBodyNonWs);
  const minBodyNonWs = Math.min(oldBodyNonWs, newBodyNonWs);

  if (oldBodyNonWs > 0 && newBodyNonWs > 0) {
    const delBodyNonWs = countNonWsInRanges(oldText, delRanges, bodyOldStart);
    const addBodyNonWs = countNonWsInRanges(newText, addRanges, bodyNewStart);
    const unchangedBodyNonWs = Math.max(
      0,
      Math.min(oldBodyNonWs - delBodyNonWs, newBodyNonWs - addBodyNonWs),
    );
    const similarity = unchangedBodyNonWs / maxBodyNonWs;
    const minRetention = unchangedBodyNonWs / minBodyNonWs;
    const maxSideRanges = Math.max(delRanges.length, addRanges.length);

    // Suppress noisy confetti when too many disconnected spans appear on one line.
    if (maxSideRanges > MAX_WORD_DIFF_RANGES_PER_LINE) {
      return empty;
    }

    // Require at least 3 unchanged meaningful characters on non-trivial lines.
    if (maxBodyNonWs >= 6 && unchangedBodyNonWs < 3) {
      return empty;
    }

    // Adaptive similarity gate: tighter as fragmentation increases so rewritten lines stay clean.
    if (maxSideRanges === 1) {
      const passesSingleEdit =
        similarity >= MIN_WORD_DIFF_SIMILARITY ||
        (minRetention >= 0.65 && unchangedBodyNonWs >= 4 && similarity >= 0.2);
      if (!passesSingleEdit) return empty;
    } else {
      const requiredSimilarity =
        maxSideRanges === 2 ? 0.5 : maxSideRanges === 3 ? 0.62 : 0.75;
      if (similarity < requiredSimilarity) return empty;

      const delCoverage = delBodyNonWs / oldBodyNonWs;
      const addCoverage = addBodyNonWs / newBodyNonWs;
      if (delCoverage > MAX_MULTI_EDIT_COVERAGE || addCoverage > MAX_MULTI_EDIT_COVERAGE) {
        return empty;
      }
    }

    return { result: { delRanges, addRanges }, similarity };
  }

  return { result: { delRanges, addRanges }, similarity: 1 };
}

/**
 * Compute bounded, restrained token-level intraline diff ranges for a paired `del` and `add` line.
 * Falls back to empty ranges (clean whole-line tint) when lines exceed caps or are largely rewritten / fragmented.
 */
export function computeWordDiff(oldText: string, newText: string): WordDiffPairResult {
  return computeWordDiffWithScore(oldText, newText).result;
}

/**
 * Match a contiguous block of deleted and added lines in order, pairing only genuinely similar
 * non-blank lines so inserted lines above an edited line do not break intraline pairing.
 */
export function computeBlockWordDiffs(
  delTexts: readonly string[],
  addTexts: readonly string[],
): { del: (TextRange[] | null)[]; add: (TextRange[] | null)[] } {
  const dLen = delTexts.length;
  const aLen = addTexts.length;
  const delOut: (TextRange[] | null)[] = new Array(dLen).fill(null);
  const addOut: (TextRange[] | null)[] = new Array(aLen).fill(null);

  if (dLen === 0 || aLen === 0) {
    return { del: delOut, add: addOut };
  }

  const applyPair = (di: number, ai: number, diff: WordDiffPairResult) => {
    if (diff.delRanges.length > 0) delOut[di] = diff.delRanges;
    if (diff.addRanges.length > 0) addOut[ai] = diff.addRanges;
  };

  if (dLen === 1 && aLen === 1) {
    if (delTexts[0].trim().length > 0 && addTexts[0].trim().length > 0) {
      applyPair(0, 0, computeWordDiff(delTexts[0], addTexts[0]));
    }
    return { del: delOut, add: addOut };
  }

  if (dLen * aLen > MAX_OPTIMAL_PAIR_CELLS) {
    const paired = Math.min(dLen, aLen);
    for (let k = 0; k < paired; k += 1) {
      if (delTexts[k].trim().length === 0 || addTexts[k].trim().length === 0) continue;
      applyPair(k, k, computeWordDiff(delTexts[k], addTexts[k]));
    }
    return { del: delOut, add: addOut };
  }

  type Candidate = { score: number; result: WordDiffPairResult };
  const candidates: (Candidate | null)[][] = Array.from({ length: dLen }, () =>
    new Array(aLen).fill(null),
  );

  for (let i = 0; i < dLen; i += 1) {
    if (delTexts[i].trim().length === 0) continue;
    for (let j = 0; j < aLen; j += 1) {
      if (addTexts[j].trim().length === 0) continue;
      const { result, similarity } = computeWordDiffWithScore(delTexts[i], addTexts[j]);
      if (result.delRanges.length > 0 || result.addRanges.length > 0) {
        const diagBonus = i === j ? 0.001 : 0;
        candidates[i][j] = { score: similarity + diagBonus, result };
      }
    }
  }

  // Order-preserving maximum-similarity matching (monotone DP).
  const cols = aLen + 1;
  const dp = new Float64Array((dLen + 1) * cols);
  const take = new Uint8Array((dLen + 1) * cols); // 1 = match, 2 = skip del, 3 = skip add

  for (let i = dLen - 1; i >= 0; i -= 1) {
    for (let j = aLen - 1; j >= 0; j -= 1) {
      const skipDel = dp[(i + 1) * cols + j];
      const skipAdd = dp[i * cols + (j + 1)];
      let best = skipDel >= skipAdd ? skipDel : skipAdd;
      let choice = skipDel >= skipAdd ? 2 : 3;

      const cand = candidates[i][j];
      if (cand) {
        const matched = dp[(i + 1) * cols + (j + 1)] + cand.score;
        if (matched > best) {
          best = matched;
          choice = 1;
        }
      }
      dp[i * cols + j] = best;
      take[i * cols + j] = choice;
    }
  }

  let i = 0;
  let j = 0;
  while (i < dLen && j < aLen) {
    const choice = take[i * cols + j];
    if (choice === 1) {
      const cand = candidates[i][j];
      if (cand) applyPair(i, j, cand.result);
      i += 1;
      j += 1;
    } else if (choice === 2) {
      i += 1;
    } else {
      j += 1;
    }
  }

  return { del: delOut, add: addOut };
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

    const matched = computeBlockWordDiffs(
      delIndices.map((idx) => lines[idx].text),
      addIndices.map((idx) => lines[idx].text),
    );
    for (let k = 0; k < delIndices.length; k += 1) {
      if (matched.del[k]) result[delIndices[k]] = matched.del[k];
    }
    for (let k = 0; k < addIndices.length; k += 1) {
      if (matched.add[k]) result[addIndices[k]] = matched.add[k];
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
    if (
      row.left.kind === "del" &&
      row.right.kind === "add" &&
      row.left.text.trim().length > 0 &&
      row.right.text.trim().length > 0
    ) {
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
