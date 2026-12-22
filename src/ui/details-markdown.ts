export type MarkdownSegment =
  | { kind: "markdown"; text: string }
  | {
      kind: "details";
      summary: string | null;
      children: MarkdownSegment[];
      defaultOpen: boolean;
      closed: boolean;
    };

export interface ParseMarkdownDetailsOptions {
  streaming?: boolean;
}

interface CodeFence {
  char: "`" | "~";
  len: number;
}

const MAX_DETAILS_DEPTH = 8;

const DETAILS_OPEN_LINE_RE = /^ {0,3}<details(?:\s+([^>\n]*))?>/i;
const DETAILS_TAG_AT_POS_RE = /^<details(?:\s+([^>\n]*))?>/i;
const DETAILS_CLOSE_AT_POS_RE = /^<\/details[ \t]*>/i;

const SUMMARY_COMPLETE_RE = /^[ \t\n]*<summary(?:\s+([^>\n]*))?>([\s\S]*?)<\/summary[ \t]*>/i;
const SUMMARY_UNCLOSED_RE = /^[ \t\n]*<summary(?:\s+([^>\n]*))?>([\s\S]*)$/i;
const SUMMARY_OPEN_PREFIX_RE =
  /^[ \t\n]*<(?:s(?:u(?:m(?:m(?:a(?:r(?:y(?:\s+[^>\n]*)?)?)?)?)?)?)?)?$/i;
const SUMMARY_CLOSE_PREFIX_RE =
  /<\/(?:s(?:u(?:m(?:m(?:a(?:r(?:y[ \t]*)?)?)?)?)?)?)?$/i;

const DETAILS_OPEN_STREAM_PREFIX_RE =
  /(?:^|\n) {0,3}<(?:d(?:e(?:t(?:a(?:i(?:l(?:s(?:\s+[^>\n]*)?)?)?)?)?)?)?)?$/i;
const DETAILS_CLOSE_STREAM_PREFIX_RE =
  /(?:^|\n) {0,3}<\/(?:d(?:e(?:t(?:a(?:i(?:l(?:s[ \t]*)?)?)?)?)?)?)?$/i;

function matchFenceOpen(line: string): CodeFence | null {
  const match = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  if (!match) return null;
  const marker = match[1];
  const char = marker[0] as "`" | "~";
  if (char === "`" && match[2].includes("`")) return null;
  return { char, len: marker.length };
}

function isFenceClose(line: string, fence: CodeFence): boolean {
  const match = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
  if (!match) return false;
  return match[1][0] === fence.char && match[1].length >= fence.len;
}

function hasOpenAttribute(attrs: string | undefined): boolean {
  if (!attrs) return false;
  const match = attrs.match(
    /(?:^|\s)open(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?(?=\s|$)/i,
  );
  if (!match) return false;
  const value = (match[1] ?? match[2] ?? match[3])?.trim().toLowerCase();
  return value !== "false";
}

function isSelfClosingTag(tag: string): boolean {
  return tag.endsWith("/>");
}

function endsInsideCodeFence(text: string): boolean {
  let fence: CodeFence | null = null;
  for (const line of text.split("\n")) {
    if (fence) {
      if (isFenceClose(line, fence)) fence = null;
    } else {
      fence = matchFenceOpen(line);
    }
  }
  return fence !== null;
}

function wrapInlineCode(content: string): string {
  const runs = content.match(/`+/g);
  const maxRun = runs ? Math.max(...runs.map((r) => r.length)) : 0;
  const delim = "`".repeat(maxRun + 1);
  const needsPad = content.startsWith("`") || content.endsWith("`");
  return needsPad ? `${delim} ${content} ${delim}` : `${delim}${content}${delim}`;
}

/**
 * Convert simple inline formatting HTML tags occasionally emitted inside `<summary>`
 * (`<b>`, `<strong>`, `<i>`, `<em>`, `<code>`) into Markdown while keeping all other
 * HTML escaped by ReactMarkdown.
 */
function normalizeSummaryText(raw: string): string | null {
  let text = raw.replace(/\s*\n\s*/g, " ").trim();
  if (!text) return null;

  text = text.replace(/<code(?:\s+[^>]*)?>([^<]*)<\/code>/gi, (_, inner: string) =>
    inner ? wrapInlineCode(inner) : "",
  );
  text = text.replace(/<(?:em|i)(?:\s+[^>]*)?>([^<]*)<\/(?:em|i)>/gi, (_, inner: string) => {
    const trimmed = inner.trim();
    return trimmed ? `*${trimmed}*` : "";
  });
  text = text.replace(/<(?:strong|b)(?:\s+[^>]*)?>([^<]*)<\/(?:strong|b)>/gi, (_, inner: string) => {
    const trimmed = inner.trim();
    return trimmed ? `**${trimmed}**` : "";
  });

  text = text.trim();
  return text.length > 0 ? text : null;
}

function trimDetailsBody(rawBody: string): string {
  // Strip single-line spacing immediately after `</summary>` while preserving indentation on multiline bodies.
  let body = rawBody.startsWith("\n")
    ? rawBody.replace(/^(?:[ \t]*\n)+/, "")
    : rawBody.replace(/^[ \t]+/, "").replace(/^(?:[ \t]*\n)+/, "");
  body = body.replace(/(?:\n[ \t]*)+$/, "").trimEnd();
  return body;
}

interface LineTagEvent {
  kind: "open" | "close";
  index: number;
  end: number;
}

/**
 * Scan a single line outside inline backtick code spans for `<details...>` and `</details>`.
 * Opening `<details>` is only treated as a nested block opener when at line start (0-3 spaces)
 * or immediately following a `</summary>` / `</details>` boundary so prose mentions do not nest.
 */
function scanLineForDetailsTags(line: string, allowLineStartOpen: boolean): LineTagEvent[] {
  const events: LineTagEvent[] = [];
  let i = 0;
  let lastBoundaryEnd = -1;

  while (i < line.length) {
    const ch = line[i];
    if (ch === "\\" && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let tickEnd = i;
      while (tickEnd < line.length && line[tickEnd] === "`") tickEnd += 1;
      const tickLen = tickEnd - i;
      let search = tickEnd;
      let closed = false;
      while (search < line.length) {
        if (line[search] === "`") {
          let closeEnd = search;
          while (closeEnd < line.length && line[closeEnd] === "`") closeEnd += 1;
          if (closeEnd - search === tickLen) {
            i = closeEnd;
            closed = true;
            break;
          }
          search = closeEnd;
        } else {
          search += 1;
        }
      }
      if (!closed) i = tickEnd;
      continue;
    }

    if (ch === "<") {
      const slice = line.slice(i);
      const closeMatch = slice.match(DETAILS_CLOSE_AT_POS_RE);
      if (closeMatch) {
        events.push({ kind: "close", index: i, end: i + closeMatch[0].length });
        i += closeMatch[0].length;
        lastBoundaryEnd = i;
        continue;
      }

      const summaryClose = slice.match(/^<\/summary[ \t]*>/i);
      if (summaryClose) {
        i += summaryClose[0].length;
        lastBoundaryEnd = i;
        continue;
      }

      const openMatch = slice.match(DETAILS_TAG_AT_POS_RE);
      if (openMatch && !isSelfClosingTag(openMatch[0])) {
        const leading = line.slice(0, i);
        const atStart = allowLineStartOpen && /^ {0,3}$/.test(leading);
        const afterBoundary =
          lastBoundaryEnd >= 0 && /^[ \t]*$/.test(line.slice(lastBoundaryEnd, i));
        if (atStart || afterBoundary) {
          events.push({ kind: "open", index: i, end: i + openMatch[0].length });
          i += openMatch[0].length;
          continue;
        }
      }
    }

    i += 1;
  }

  return events;
}

function extractDetailsParts(
  rawInner: string,
  closed: boolean,
): { summary: string | null; body: string } {
  let working = rawInner;
  let summary: string | null = null;
  let body = "";

  const completeSummary = working.match(SUMMARY_COMPLETE_RE);
  if (completeSummary && !isSelfClosingTag(completeSummary[0].slice(0, completeSummary[0].indexOf(">") + 1))) {
    summary = normalizeSummaryText(completeSummary[2]);
    body = working.slice(completeSummary[0].length);
  } else if (!closed) {
    const unclosedSummary = working.match(SUMMARY_UNCLOSED_RE);
    if (
      unclosedSummary &&
      !isSelfClosingTag(unclosedSummary[0].slice(0, unclosedSummary[0].indexOf(">") + 1))
    ) {
      const cleanedPartial = unclosedSummary[2].replace(SUMMARY_CLOSE_PREFIX_RE, "");
      summary = normalizeSummaryText(cleanedPartial);
      body = "";
    } else if (SUMMARY_OPEN_PREFIX_RE.test(working)) {
      summary = null;
      body = "";
    } else {
      body = working;
    }
  } else {
    body = working;
  }

  if (!closed && body && !endsInsideCodeFence(body)) {
    body = body.replace(DETAILS_CLOSE_STREAM_PREFIX_RE, "");
  }

  return { summary, body: trimDetailsBody(body) };
}

function isLikelyProseDetailsLine(openingRest: string, streaming: boolean): boolean {
  const trimmed = openingRest.trimStart();
  if (!trimmed) return false;
  if (/^<summary(?:\s+[^>\n]*)?>/i.test(trimmed)) return false;
  if (streaming && SUMMARY_OPEN_PREFIX_RE.test(trimmed)) return false;
  return true;
}

function pushMarkdown(segments: MarkdownSegment[], text: string) {
  if (!text) return;
  const prev = segments[segments.length - 1];
  if (prev && prev.kind === "markdown") {
    prev.text += text;
  } else {
    segments.push({ kind: "markdown", text });
  }
}

function parseDetailsRecursive(
  normalized: string,
  streaming: boolean,
  nestingLevel: number,
): MarkdownSegment[] {
  if (!normalized) return [];

  // Strip a trailing partial `<details` opening tag while actively streaming at top level
  let input = normalized;
  if (streaming && !endsInsideCodeFence(input)) {
    input = input.replace(DETAILS_OPEN_STREAM_PREFIX_RE, "");
  }

  if (!/<details\b/i.test(input) || nestingLevel >= MAX_DETAILS_DEPTH) {
    return input ? [{ kind: "markdown", text: input }] : [];
  }

  const lines = input.split("\n");
  const segments: MarkdownSegment[] = [];
  let mdLines: string[] = [];
  let outerFence: CodeFence | null = null;

  const flushMarkdown = () => {
    if (mdLines.length === 0) return;
    const chunk = mdLines.join("\n").replace(/^\n+|\n+$/g, "");
    mdLines = [];
    if (chunk) pushMarkdown(segments, chunk);
  };

  let lineIndex = 0;
  let inlineRemainder: string | null = null;

  while (lineIndex < lines.length || inlineRemainder !== null) {
    let line: string;
    if (inlineRemainder !== null) {
      line = inlineRemainder;
      inlineRemainder = null;
    } else {
      line = lines[lineIndex];
      lineIndex += 1;
    }

    if (outerFence) {
      mdLines.push(line);
      if (isFenceClose(line, outerFence)) {
        outerFence = null;
      }
      continue;
    }

    const openedFence = matchFenceOpen(line);
    if (openedFence) {
      outerFence = openedFence;
      mdLines.push(line);
      continue;
    }

    const openMatch = line.match(DETAILS_OPEN_LINE_RE);
    if (!openMatch || isSelfClosingTag(openMatch[0])) {
      mdLines.push(line);
      continue;
    }

    const defaultOpen = hasOpenAttribute(openMatch[1]);
    const openingRest = line.slice(openMatch[0].length);

    let depth = 1;
    let innerFence: CodeFence | null = null;
    let closed = false;
    const innerChunks: string[] = [];
    const rollbackLines: string[] = [line];

    // Inspect the remainder of the opening line first (handles single-line `<details>...</details>`).
    const firstEvents = scanLineForDetailsTags(openingRest, false);
    let closedOnOpeningLine = false;
    for (const ev of firstEvents) {
      if (ev.kind === "open") {
        depth += 1;
      } else {
        depth -= 1;
        if (depth === 0) {
          innerChunks.push(openingRest.slice(0, ev.index));
          const afterClose = openingRest.slice(ev.end);
          if (afterClose.trim().length > 0) {
            inlineRemainder = afterClose.trimStart();
          }
          closed = true;
          closedOnOpeningLine = true;
          break;
        }
      }
    }

    if (!closedOnOpeningLine) {
      innerChunks.push(openingRest);

      while (lineIndex < lines.length && depth > 0) {
        const innerLine = lines[lineIndex];
        lineIndex += 1;
        rollbackLines.push(innerLine);

        if (innerFence) {
          innerChunks.push(innerLine);
          if (isFenceClose(innerLine, innerFence)) {
            innerFence = null;
          }
          continue;
        }

        if (/^(?: {4}| {0,3}\t)/.test(innerLine)) {
          innerChunks.push(innerLine);
          continue;
        }

        const innerFenceOpen = matchFenceOpen(innerLine);
        if (innerFenceOpen) {
          innerFence = innerFenceOpen;
          innerChunks.push(innerLine);
          continue;
        }

        const events = scanLineForDetailsTags(innerLine, true);
        let closedOnThisLine = false;
        for (const ev of events) {
          if (ev.kind === "open") {
            depth += 1;
          } else {
            depth -= 1;
            if (depth === 0) {
              const beforeClose = innerLine.slice(0, ev.index);
              if (beforeClose.length > 0) innerChunks.push(beforeClose);
              const afterClose = innerLine.slice(ev.end);
              if (afterClose.trim().length > 0) {
                inlineRemainder = afterClose.trimStart();
              }
              closed = true;
              closedOnThisLine = true;
              break;
            }
          }
        }

        if (!closedOnThisLine) {
          innerChunks.push(innerLine);
        }
      }
    }

    // Avoid hijacking plain prose lines like `<details> 是 HTML 折叠标签` when never closed.
    if (!closed && isLikelyProseDetailsLine(openingRest, streaming)) {
      mdLines.push(...rollbackLines);
      continue;
    }

    flushMarkdown();

    const rawInner = innerChunks.join("\n");
    const { summary, body } = extractDetailsParts(rawInner, closed);
    const children = body
      ? parseDetailsRecursive(body, streaming && !closed, nestingLevel + 1)
      : [];

    segments.push({
      kind: "details",
      summary,
      children,
      defaultOpen,
      closed,
    });
  }

  flushMarkdown();
  return segments;
}

/**
 * Split Markdown into alternating regular Markdown segments and safe collapsible `<details>`
 * blocks while leaving code blocks, inline code, and all other raw HTML untouched.
 */
export function parseMarkdownDetails(
  text: string,
  opts?: ParseMarkdownDetailsOptions,
): MarkdownSegment[] {
  const streaming = Boolean(opts?.streaming);
  if (!text) return [];
  if (!streaming && !/<details\b/i.test(text)) {
    return [{ kind: "markdown", text }];
  }
  const normalized = text.replace(/\r\n?/g, "\n");
  return parseDetailsRecursive(normalized, streaming, 0);
}

/**
 * Extract readable headline text from a line that may contain `<details>` / `<summary>` tags,
 * returning an empty string for pure structural `<details>` or `</details>` tag lines.
 */
export function stripDetailsTagsForHeadline(line: string): string {
  const trimmed = line.trim();
  if (!/<\/?(?:details|summary)\b/i.test(trimmed)) return trimmed;
  if (/^<\/?details(?:\s+[^>]*)?>$/i.test(trimmed)) return "";
  if (/^<\/?summary(?:\s+[^>]*)?>$/i.test(trimmed)) return "";
  return trimmed
    .replace(/<details(?:\s+[^>]*)?>/gi, " ")
    .replace(/<\/details[ \t]*>/gi, " ")
    .replace(/<summary(?:\s+[^>]*)?>/gi, " ")
    .replace(/<\/summary[ \t]*>/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Remove partial dangling `<details>` / `<summary>` tag fragments left behind when
 * task summaries are truncated by character budget.
 */
export function sanitizeTruncatedDetailsTags(raw: string): string {
  const hasEllipsis = raw.endsWith("…");
  const text = hasEllipsis ? raw.slice(0, -1).trimEnd() : raw;
  if (endsInsideCodeFence(text)) return raw;

  let current = text.replace(
    /(?:^|\n) {0,3}<\/?d(?:e(?:t(?:a(?:i(?:l(?:s(?:[ \t]+[^>\n]*)?)?)?)?)?)?)?$/i,
    "",
  );
  if (/<details\b/i.test(current)) {
    current = current.replace(
      /<\/?s(?:u(?:m(?:m(?:a(?:r(?:y(?:[ \t]+[^>\n]*)?)?)?)?)?)?)?$/i,
      "",
    );
  }
  current = current.replace(/(?:^|\n) {0,3}<details(?:[ \t]+[^>\n]*)?>[ \t\n]*$/i, "");
  if (current === text) return raw;
  const cleaned = current.trimEnd();
  return hasEllipsis && cleaned ? cleaned + "…" : cleaned;
}
