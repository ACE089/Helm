import type { TurnPlan } from "../chat/plan";
import type { TranslationTarget } from "./config";
import { joinSegments, prepare, splitSegments } from "./segments";
import { peekCachedPart, rememberCachedPart, requestTranslation } from "./stream";

type TargetLanguage = TranslationTarget["targetLanguage"];

interface MixedSpan {
  start: number;
  end: number;
  text: string;
}

export type TextTranslationPlan =
  | { mode: "skip" }
  | { mode: "full"; task: NonNullable<ReturnType<typeof prepare>> }
  | { mode: "mixed"; task: NonNullable<ReturnType<typeof prepare>>; spans: MixedSpan[] };

const PLACEHOLDER_RE = /__H\d+__/g;
const HAN_RE = /\p{Script=Han}/gu;
const KANA_RE = /[\p{Script=Hiragana}\p{Script=Katakana}]/gu;
const HANGUL_RE = /\p{Script=Hangul}/gu;
const CYRILLIC_RE = /\p{Script=Cyrillic}/gu;
const LATIN_RE = /[A-Za-zÀ-ÖØ-öø-ÿ]/gu;
const EXTENDED_LATIN_RE = /[À-ÖØ-öø-ÿ]/u;

// Contiguous runs of each foreign script (keeping internal spaces, hyphens, apostrophes, commas).
const LATIN_RUN_RE =
  /[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ0-9'’-]*(?:(?:[ \t]+|,[ \t]+|\/)[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ0-9'’-]*)*/g;
const CYRILLIC_RUN_RE =
  /\p{Script=Cyrillic}[\p{Script=Cyrillic}\d'’-]*(?:(?:[ \t]+|,[ \t]+)\p{Script=Cyrillic}[\p{Script=Cyrillic}\d'’-]*)*/gu;
const HANGUL_RUN_RE =
  /\p{Script=Hangul}[\p{Script=Hangul}\d'’-]*(?:(?:[ \t]+|,[ \t]+)\p{Script=Hangul}[\p{Script=Hangul}\d'’-]*)*/gu;
const CYRILLIC_TEST_RE = /\p{Script=Cyrillic}/u;
// Isolated Kana or Kana glued with Japanese Kanji (no whitespace/punctuation between them).
const JAPANESE_MIXED_RUN_RE =
  /(?:[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]*[\p{Script=Hiragana}\p{Script=Katakana}ー]+[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]*)/gu;
const NON_LATIN_RUN_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Cyrillic}ー]+(?:[ \t]*[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Cyrillic}ー]+)*/gu;

const SHORT_UPPER_ACRONYM_RE = /^[A-Z][A-Z0-9]{0,5}$/;
const ALPHANUM_CODE_TOKEN_RE = /^[A-Za-z]+\d+[A-Za-z0-9]*$/;
const CAMEL_OR_PASCAL_ID_RE = /^(?:[A-Z][a-z]+[A-Z][A-Za-z0-9]*|[a-z]+[A-Z][A-Za-z0-9]*)$/;
const LOWER_PROSE_WORD_RE = /^[a-zà-öø-ÿ]{3,}(?:[-'’][a-zà-öø-ÿ]{2,})*$/;

// High-frequency ASCII English words so English plans skip immediately when target is English.
const ENGLISH_CUES = new Set([
  "a", "add", "after", "all", "an", "and", "are", "as", "at", "be", "before", "build", "by",
  "check", "clean", "confirm", "create", "delete", "do", "each", "edit", "enable", "ensure",
  "file", "files", "fix", "for", "from", "get", "handle", "has", "have", "implement", "in",
  "inspect", "into", "is", "it", "keep", "list", "make", "merge", "modal", "move", "new",
  "not", "of", "on", "only", "or", "plan", "preview", "read", "refactor", "remove", "rename",
  "replace", "review", "run", "save", "search", "set", "show", "split", "start", "step",
  "steps", "support", "test", "tests", "that", "the", "this", "to", "update", "use", "verify",
  "view", "when", "with", "write",
]);

function countMatches(text: string, re: RegExp): number {
  return text.match(re)?.length ?? 0;
}

function isTechnicalLatinToken(token: string): boolean {
  return (
    SHORT_UPPER_ACRONYM_RE.test(token) ||
    ALPHANUM_CODE_TOKEN_RE.test(token) ||
    CAMEL_OR_PASCAL_ID_RE.test(token)
  );
}

function isTranslatableLatinRun(run: string): boolean {
  const words = run.match(/[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ0-9'’-]*[A-Za-zÀ-ÖØ-öø-ÿ0-9]|[A-Za-zÀ-ÖØ-öø-ÿ]/g) ?? [];
  const proseWords = words.filter(word => !isTechnicalLatinToken(word));
  if (proseWords.length === 0) return false;
  if (proseWords.length >= 2) return true;
  const only = proseWords[0];
  // A single lowercase word (e.g. "tests", "backend", "timeout") or accented word translates,
  // while a single TitleCase proper noun inside CJK (e.g. "Helm", "Claude", "Git") stays intact.
  return LOWER_PROSE_WORD_RE.test(only) || (EXTENDED_LATIN_RE.test(only) && only.length >= 2);
}

function collectSpansOutsidePlaceholders(
  masked: string,
  matchers: Array<{ re: RegExp; accept?: (value: string) => boolean }>,
): MixedSpan[] {
  const spans: MixedSpan[] = [];
  const chunks: Array<{ start: number; text: string }> = [];
  let cursor = 0;
  for (const match of masked.matchAll(PLACEHOLDER_RE)) {
    const idx = match.index ?? 0;
    if (idx > cursor) chunks.push({ start: cursor, text: masked.slice(cursor, idx) });
    cursor = idx + match[0].length;
  }
  if (cursor < masked.length) chunks.push({ start: cursor, text: masked.slice(cursor) });

  for (const chunk of chunks) {
    for (const { re, accept } of matchers) {
      re.lastIndex = 0;
      for (const match of chunk.text.matchAll(re)) {
        const value = match[0];
        if (accept && !accept(value)) continue;
        const start = chunk.start + (match.index ?? 0);
        spans.push({ start, end: start + value.length, text: value });
      }
    }
  }
  spans.sort((a, b) => a.start - b.start);
  // Deduplicate overlapping spans if any.
  const merged: MixedSpan[] = [];
  for (const span of spans) {
    const prev = merged.at(-1);
    if (prev && span.start < prev.end) continue;
    merged.push(span);
  }
  return merged;
}

function isLikelyEnglishAscii(stripped: string): boolean {
  if (EXTENDED_LATIN_RE.test(stripped)) return false;
  const words = stripped.toLowerCase().match(/[a-z]+/g) ?? [];
  if (words.length === 0) return true;
  let hits = 0;
  for (const word of words) {
    if (ENGLISH_CUES.has(word)) hits++;
  }
  return hits >= 1;
}

export function analyzeTextForTarget(text: string, targetLanguage: TargetLanguage): TextTranslationPlan {
  const input = text.trim();
  if (!input) return { mode: "skip" };
  const task = prepare(input);
  if (!task) return { mode: "skip" };

  const stripped = task.masked.replace(PLACEHOLDER_RE, " ");
  const han = countMatches(stripped, HAN_RE);
  const kana = countMatches(stripped, KANA_RE);
  const hangul = countMatches(stripped, HANGUL_RE);
  const cyrillic = countMatches(stripped, CYRILLIC_RE);
  const latin = countMatches(stripped, LATIN_RE);

  if (targetLanguage === "zh-CN" || targetLanguage === "zh-TW") {
    if (han === 0) {
      if (latin > 0 || kana > 0 || hangul > 0 || cyrillic > 0) return { mode: "full", task };
      return { mode: "skip" };
    }
    // Mixed Chinese + non-Chinese spans (English/Latin, Russian/Cyrillic, Korean/Hangul, Japanese Kana runs).
    const spans = collectSpansOutsidePlaceholders(task.masked, [
      { re: LATIN_RUN_RE, accept: isTranslatableLatinRun },
      { re: CYRILLIC_RUN_RE },
      { re: HANGUL_RUN_RE },
      { re: JAPANESE_MIXED_RUN_RE },
    ]);
    if (spans.length === 0) return { mode: "skip" };
    // If no pure-Chinese Han characters remain outside the foreign spans (e.g. a full Japanese
    // sentence with Kanji + Kana), translate the entire line as one coherent sentence.
    let outside = "";
    let cursor = 0;
    for (const span of spans) {
      outside += task.masked.slice(cursor, span.start);
      cursor = span.end;
    }
    outside += task.masked.slice(cursor);
    if (!/\p{Script=Han}/u.test(outside)) {
      return { mode: "full", task };
    }
    return { mode: "mixed", task, spans };
  }

  if (targetLanguage === "ja") {
    if (kana === 0) {
      if (han > 0 || latin > 0 || hangul > 0 || cyrillic > 0) return { mode: "full", task };
      return { mode: "skip" };
    }
    const spans = collectSpansOutsidePlaceholders(task.masked, [
      { re: LATIN_RUN_RE, accept: isTranslatableLatinRun },
      { re: CYRILLIC_RUN_RE },
      { re: HANGUL_RUN_RE },
    ]);
    return spans.length > 0 ? { mode: "mixed", task, spans } : { mode: "skip" };
  }

  if (targetLanguage === "ko") {
    if (hangul === 0) {
      if (han > 0 || kana > 0 || latin > 0 || cyrillic > 0) return { mode: "full", task };
      return { mode: "skip" };
    }
    const spans = collectSpansOutsidePlaceholders(task.masked, [
      { re: LATIN_RUN_RE, accept: isTranslatableLatinRun },
      { re: CYRILLIC_RUN_RE },
      { re: JAPANESE_MIXED_RUN_RE },
      { re: /\p{Script=Han}+/gu },
    ]);
    return spans.length > 0 ? { mode: "mixed", task, spans } : { mode: "skip" };
  }

  if (targetLanguage === "ru") {
    if (cyrillic === 0) {
      if (han > 0 || kana > 0 || hangul > 0 || latin > 0) return { mode: "full", task };
      return { mode: "skip" };
    }
    const spans = collectSpansOutsidePlaceholders(task.masked, [
      { re: LATIN_RUN_RE, accept: isTranslatableLatinRun },
      { re: NON_LATIN_RUN_RE, accept: value => !CYRILLIC_TEST_RE.test(value) },
    ]);
    return spans.length > 0 ? { mode: "mixed", task, spans } : { mode: "skip" };
  }

  if (targetLanguage === "en") {
    const hasNonLatin = han > 0 || kana > 0 || hangul > 0 || cyrillic > 0;
    if (!hasNonLatin) {
      return isLikelyEnglishAscii(stripped) ? { mode: "skip" } : { mode: "full", task };
    }
    if (latin > 0 && isLikelyEnglishAscii(stripped)) {
      const spans = collectSpansOutsidePlaceholders(task.masked, [{ re: NON_LATIN_RUN_RE }]);
      return spans.length > 0 ? { mode: "mixed", task, spans } : { mode: "full", task };
    }
    return { mode: "full", task };
  }

  // Other Latin-script targets (fr, de, es, pt): send to backend and let identical-text check handle no-op.
  return { mode: "full", task };
}

const CJK_LEFT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}。！？；：，、）】》」』]$/u;
const CJK_RIGHT_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}（【《「『]/u;

function spliceMixedTranslations(
  masked: string,
  spans: MixedSpan[],
  translations: Map<string, string>,
  targetLanguage: TargetLanguage,
): string {
  const isCjkTarget = targetLanguage === "zh-CN" || targetLanguage === "zh-TW" || targetLanguage === "ja";
  let out = "";
  let cursor = 0;
  for (const span of spans) {
    let prefix = masked.slice(cursor, span.start);
    if (isCjkTarget && out && prefix.startsWith(" ") && !prefix.startsWith("  ") && CJK_LEFT_RE.test(out) && CJK_RIGHT_RE.test(prefix.slice(1))) {
      prefix = prefix.slice(1);
    }
    const replacement = (translations.get(span.text) ?? span.text).trim() || span.text;
    if (isCjkTarget && replacement !== span.text && CJK_RIGHT_RE.test(replacement)) {
      // Collapse a single ASCII padding space left between CJK and the translated span.
      if (prefix.endsWith(" ") && !prefix.endsWith("  ") && CJK_LEFT_RE.test(out + prefix.slice(0, -1))) {
        prefix = prefix.slice(0, -1);
      }
    }
    out += prefix + replacement;
    cursor = span.end;
  }
  let tail = masked.slice(cursor);
  if (isCjkTarget && tail.startsWith(" ") && !tail.startsWith("  ") && CJK_LEFT_RE.test(out) && CJK_RIGHT_RE.test(tail.slice(1))) {
    tail = tail.slice(1);
  }
  return out + tail;
}

export interface PlanTranslationResult {
  steps: Record<string, string>;
  description?: string;
  changed: boolean;
}

interface PendingUnit {
  cacheInput: string;
  sendText: string;
  task?: NonNullable<ReturnType<typeof prepare>>;
  singleLine: boolean;
}

function resolveSegmentFromCache(
  input: string,
  target: TranslationTarget,
): { text: string; pending: PendingUnit[] } {
  const plan = analyzeTextForTarget(input, target.targetLanguage);
  if (plan.mode === "skip") return { text: input, pending: [] };

  if (plan.mode === "full") {
    const cached = peekCachedPart(target, input);
    if (cached !== undefined) return { text: cached, pending: [] };
    return {
      text: input,
      pending: [{ cacheInput: input, sendText: plan.task.masked, task: plan.task, singleLine: !plan.task.masked.includes("\n") }],
    };
  }

  const cachedSpans = new Map<string, string>();
  const pending: PendingUnit[] = [];
  for (const span of plan.spans) {
    const cached = peekCachedPart(target, span.text);
    if (cached !== undefined) {
      cachedSpans.set(span.text, cached);
    } else {
      pending.push({ cacheInput: span.text, sendText: span.text, singleLine: !span.text.includes("\n") });
    }
  }
  if (pending.length > 0) return { text: input, pending };
  try {
    const spliced = spliceMixedTranslations(plan.task.masked, plan.spans, cachedSpans, target.targetLanguage);
    return { text: plan.task.restore(spliced), pending: [] };
  } catch {
    return { text: input, pending: [] };
  }
}

const MARKDOWN_PREFIX_RE = /^((?:#{1,6}|[-*+]|\d+[.)]|>)[ \t]+)/;

function splitMarkdownPrefix(trimmed: string): { prefix: string; body: string } {
  const match = trimmed.match(MARKDOWN_PREFIX_RE);
  if (!match) return { prefix: "", body: trimmed };
  return { prefix: match[1], body: trimmed.slice(match[1].length) };
}

export function planNeedsTranslation(plan: TurnPlan, targetLanguage: TargetLanguage): boolean {
  for (const step of plan.steps) {
    if (analyzeTextForTarget(step.title, targetLanguage).mode !== "skip") return true;
  }
  if (plan.description) {
    for (const seg of splitSegments(plan.description, true, true)) {
      const trimmed = seg.trim();
      if (!trimmed) continue;
      const { body } = splitMarkdownPrefix(trimmed);
      if (body && analyzeTextForTarget(body, targetLanguage).mode !== "skip") return true;
    }
  }
  return false;
}

export function peekCachedPlanTranslation(
  plan: TurnPlan,
  target: TranslationTarget,
): { result: PlanTranslationResult; complete: boolean } {
  const steps: Record<string, string> = {};
  let complete = true;
  let changed = false;

  for (const step of plan.steps) {
    const resolved = resolveSegmentFromCache(step.title, target);
    if (resolved.pending.length > 0) {
      complete = false;
    } else {
      steps[step.title] = resolved.text;
      if (resolved.text !== step.title) changed = true;
    }
  }

  let description = plan.description;
  if (plan.description) {
    const segments = splitSegments(plan.description, true, true);
    const parts: string[] = [];
    for (const segment of segments) {
      const trimmed = segment.trim();
      if (!trimmed) {
        parts.push(segment);
        continue;
      }
      const { prefix, body } = splitMarkdownPrefix(trimmed);
      if (!body) {
        parts.push(segment);
        continue;
      }
      const resolved = resolveSegmentFromCache(body, target);
      if (resolved.pending.length > 0) {
        complete = false;
        parts.push(segment);
      } else {
        const replaced = segment.replace(trimmed, () => prefix + resolved.text);
        if (replaced !== segment) changed = true;
        parts.push(replaced);
      }
    }
    description = joinSegments(parts, target.targetLanguage);
  }

  return { result: { steps, description, changed }, complete };
}

async function translateSingleUnit(
  unit: PendingUnit,
  target: TranslationTarget,
  signal: AbortSignal,
  allowDownloadPrompt: boolean,
): Promise<string> {
  const raw = await requestTranslation(target, unit.sendText, signal, { allowDownloadPrompt });
  if (!unit.task) {
    const translated = raw.trim() || unit.cacheInput;
    rememberCachedPart(target, unit.cacheInput, translated);
    return translated;
  }
  let translated: string;
  try {
    translated = unit.task.restore(raw);
  } catch {
    if (unit.task.hasPlaceholders && !unit.task.hasCode) {
      try {
        translated = (await requestTranslation(target, unit.cacheInput, signal)).trim() || unit.cacheInput;
      } catch {
        translated = unit.cacheInput;
      }
    } else {
      translated = unit.cacheInput;
    }
  }
  rememberCachedPart(target, unit.cacheInput, translated);
  return translated;
}

const MAX_BATCH_CHARS = 2400;

export async function translatePlan(
  plan: TurnPlan,
  target: TranslationTarget,
  signal: AbortSignal,
  options?: { allowDownloadPrompt?: boolean },
): Promise<PlanTranslationResult> {
  const uniqueUnits = new Map<string, PendingUnit>();
  const collect = (text: string) => {
    const { pending } = resolveSegmentFromCache(text, target);
    for (const unit of pending) {
      if (!uniqueUnits.has(unit.cacheInput)) uniqueUnits.set(unit.cacheInput, unit);
    }
  };

  for (const step of plan.steps) collect(step.title);
  if (plan.description) {
    for (const seg of splitSegments(plan.description, true, true)) {
      const trimmed = seg.trim();
      if (!trimmed) continue;
      const { body } = splitMarkdownPrefix(trimmed);
      if (body) collect(body);
    }
  }

  const units = [...uniqueUnits.values()];
  if (units.length === 0) {
    return peekCachedPlanTranslation(plan, target).result;
  }

  let allowPrompt = options?.allowDownloadPrompt === true;
  const singleLineUnits = units.filter(u => u.singleLine);
  const multiLineUnits = units.filter(u => !u.singleLine);
  const fallbackUnits: PendingUnit[] = [...multiLineUnits];

  // Batch short single-line titles/spans into a single request when possible.
  if (singleLineUnits.length > 1) {
    const chunks: PendingUnit[][] = [];
    let current: PendingUnit[] = [];
    let size = 0;
    for (const unit of singleLineUnits) {
      if (current.length > 0 && size + unit.sendText.length + 1 > MAX_BATCH_CHARS) {
        chunks.push(current);
        current = [];
        size = 0;
      }
      current.push(unit);
      size += unit.sendText.length + 1;
    }
    if (current.length > 0) chunks.push(current);

    for (const chunk of chunks) {
      if (signal.aborted) throw signal.reason;
      if (chunk.length === 1) {
        fallbackUnits.push(chunk[0]);
        continue;
      }
      const combined = chunk.map(u => u.sendText).join("\n");
      const raw = await requestTranslation(target, combined, signal, { allowDownloadPrompt: allowPrompt });
      allowPrompt = false;
      const lines = raw.replace(/\r\n/g, "\n").split("\n").map(line => line.trim());
      if (lines.length === chunk.length && lines.every(Boolean)) {
        for (let i = 0; i < chunk.length; i++) {
          const unit = chunk[i];
          if (!unit.task) {
            rememberCachedPart(target, unit.cacheInput, lines[i]);
          } else {
            try {
              rememberCachedPart(target, unit.cacheInput, unit.task.restore(lines[i]));
            } catch {
              fallbackUnits.push(unit);
            }
          }
        }
      } else {
        fallbackUnits.push(...chunk);
      }
    }
  } else if (singleLineUnits.length === 1) {
    fallbackUnits.push(singleLineUnits[0]);
  }

  for (const unit of fallbackUnits) {
    if (signal.aborted) throw signal.reason;
    await translateSingleUnit(unit, target, signal, allowPrompt);
    allowPrompt = false;
  }

  return peekCachedPlanTranslation(plan, target).result;
}
