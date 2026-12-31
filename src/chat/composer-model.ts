import type { ImagePayload, UiMode } from "../bridge/types";
import { msg } from "../locale";
import type { UserImage } from "./types";

export type AttachmentKind = "image" | "video" | "code" | "doc" | "file";

export interface AttachmentItem {
  id: string;
  kind: AttachmentKind;
  index: number;
  name: string;
  path?: string;
  size?: number;
  mediaType?: string;
  data?: string;
  previewUrl?: string;
}

export type DraftSegment =
  | { type: "text"; text: string }
  | {
      type: "mention";
      attachmentId: string;
      label: string;
      path?: string;
      kind: AttachmentKind;
    }
  | {
      type: "quote";
      id: string;
      text: string;
    }
  | {
      type: "paste";
      id: string;
      text: string;
    }
  | {
      type: "codeRef";
      id: string;
      path: string;
      startLine: number;
      endLine: number;
    };

export interface CodeRefData {
  path: string;
  startLine: number;
  endLine: number;
}

const KNOWN_EXTENSIONLESS_FILES = new Set([
  "Makefile",
  "Dockerfile",
  "Jenkinsfile",
  "Procfile",
  "Gemfile",
  "Rakefile",
  "Vagrantfile",
  "Brewfile",
  "BUILD",
  "WORKSPACE",
  "LICENSE",
  "README",
]);

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const MAX_CODE_REF_LINE = 10_000_000;

export function formatCodeRefRange(startLine: number, endLine: number): string {
  const s = Math.max(1, Math.trunc(startLine));
  const e = Math.max(s, Math.trunc(endLine));
  return s === e ? `${s}` : `${s}-${e}`;
}

export function formatCodeRefText(path: string, startLine: number, endLine: number): string {
  return `${path}:${formatCodeRefRange(startLine, endLine)}`;
}

export function formatCodeRefLabel(
  path: string,
  startLine: number,
  endLine: number,
): { fileName: string; lineRange: string; label: string } {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const slashIdx = normalized.lastIndexOf("/");
  const fileName = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
  const lineRange = formatCodeRefRange(startLine, endLine);
  return {
    fileName: fileName || path,
    lineRange,
    label: `${fileName || path}:${lineRange}`,
  };
}

function isPlausibleCodeRefPath(path: string): boolean {
  if (!path || path.length > 1024) return false;
  if (URL_SCHEME_RE.test(path)) return false;
  if (/[\r\n\t]/.test(path)) return false;
  const normalized = path.replace(/\\/g, "/");
  if (normalized.endsWith("/")) return false;
  const slashIdx = normalized.lastIndexOf("/");
  if (slashIdx < 0) return false;
  const fileName = normalized.slice(slashIdx + 1);
  if (!fileName || fileName === "." || fileName === "..") return false;
  const isAbsOrHome =
    normalized.startsWith("/") ||
    normalized.startsWith("~/") ||
    /^[a-zA-Z]:\//.test(normalized);
  if (isAbsOrHome) {
    // Reject bare "/123" or "/foo" unless it has a nested directory or extension/known filename.
    const segments = normalized.split("/").filter(Boolean);
    if (segments.length < 2 && !fileName.includes(".") && !KNOWN_EXTENSIONLESS_FILES.has(fileName)) {
      return false;
    }
    return true;
  }
  // Relative path must look like a real file path (extension or known filename, no leading colon).
  if (normalized.startsWith(":")) return false;
  const dotIdx = fileName.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < fileName.length - 1) {
    const ext = fileName.slice(dotIdx + 1);
    return /^[a-zA-Z0-9_+-]{1,16}$/.test(ext);
  }
  return KNOWN_EXTENSIONLESS_FILES.has(fileName);
}

/**
 * Parse a single code reference string such as:
 * - `/path/to/File.java:915-923`
 * - `/path/to/File.java:915`
 * - `src/ui/App.tsx:10-25`
 * - `/path/to/File.java#L915-L923`
 * - `@/path/to/File.java:915-923`
 */
export function parseCodeReferenceToken(raw: string): CodeRefData | null {
  let candidate = raw.trim();
  if (!candidate) return null;
  if (candidate.startsWith("@")) {
    candidate = candidate.slice(1);
  }
  if (
    (candidate.startsWith('"') && candidate.endsWith('"')) ||
    (candidate.startsWith("'") && candidate.endsWith("'")) ||
    (candidate.startsWith("`") && candidate.endsWith("`"))
  ) {
    candidate = candidate.slice(1, -1).trim();
  }
  if (!candidate || URL_SCHEME_RE.test(candidate)) return null;

  const match = candidate.match(/^(.*?)(?::(\d+)(?:-(\d+))?|#L(\d+)(?:-L?(\d+))?)$/);
  if (!match) return null;
  const rawPath = match[1].trim();
  const startStr = match[2] ?? match[4];
  const endStr = match[3] ?? match[5];
  if (!startStr || !isPlausibleCodeRefPath(rawPath)) return null;

  const startLine = Number(startStr);
  const endLine = endStr ? Number(endStr) : startLine;
  if (
    !Number.isSafeInteger(startLine) ||
    !Number.isSafeInteger(endLine) ||
    startLine < 1 ||
    endLine < startLine ||
    endLine > MAX_CODE_REF_LINE
  ) {
    return null;
  }
  return { path: rawPath, startLine, endLine };
}

const INLINE_CODE_REF_RE =
  /(^|[\s([{"'（【「『，。！？；：、])(@?(?:\/|~\/|[A-Za-z]:[\\/]|[A-Za-z0-9._-]+\/)[^\s"'<>`()[\]{}，。！？；：、]+?(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?))(?=$|[\s)\]}"'）】」』，。！？；：、])/g;

/**
 * Split plain text into `text` and `codeRef` segments. Handles both a standalone
 * pasted reference (including paths with spaces) and inline references inside prose,
 * while leaving fenced code blocks untouched.
 */
export function parseTextWithCodeRefsToSegments(
  text: string,
  makeId: (index: number) => string = (index) => `parsed-coderef-${index}`,
): DraftSegment[] {
  if (!text) return [];
  let count = 0;

  if (!text.includes("\n")) {
    const trimmed = text.trim();
    const whole = parseCodeReferenceToken(trimmed);
    if (whole) {
      const leadLen = text.indexOf(trimmed);
      const trailStart = leadLen + trimmed.length;
      const out: DraftSegment[] = [];
      if (leadLen > 0) out.push({ type: "text", text: text.slice(0, leadLen) });
      count += 1;
      out.push({ type: "codeRef", id: makeId(count), ...whole });
      if (trailStart < text.length) out.push({ type: "text", text: text.slice(trailStart) });
      return out;
    }
  }

  const lines = text.split("\n");
  const out: DraftSegment[] = [];
  let activeFence: string | null = null;

  const pushText = (chunk: string) => {
    if (!chunk) return;
    const prev = out[out.length - 1];
    if (prev && prev.type === "text") {
      prev.text += chunk;
    } else {
      out.push({ type: "text", text: chunk });
    }
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    if (lineIdx > 0) pushText("\n");
    const line = lines[lineIdx];
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!activeFence) {
        activeFence = marker[0];
      } else if (
        marker[0] === activeFence &&
        line.trim().replace(new RegExp(`^\\${activeFence}+`), "") === ""
      ) {
        activeFence = null;
      }
      pushText(line);
      continue;
    }
    if (activeFence) {
      pushText(line);
      continue;
    }

    const wholeLine = parseCodeReferenceToken(line);
    if (wholeLine) {
      const trimmed = line.trim();
      const leadLen = line.indexOf(trimmed);
      const trailStart = leadLen + trimmed.length;
      if (leadLen > 0) pushText(line.slice(0, leadLen));
      count += 1;
      out.push({ type: "codeRef", id: makeId(count), ...wholeLine });
      if (trailStart < line.length) pushText(line.slice(trailStart));
      continue;
    }

    INLINE_CODE_REF_RE.lastIndex = 0;
    let lastPos = 0;
    let match: RegExpExecArray | null;
    while ((match = INLINE_CODE_REF_RE.exec(line)) !== null) {
      const prefix = match[1];
      const token = match[2];
      const parsed = parseCodeReferenceToken(token);
      if (!parsed) continue;
      const tokenStart = match.index + prefix.length;
      if (tokenStart > lastPos) {
        pushText(line.slice(lastPos, tokenStart));
      }
      count += 1;
      out.push({ type: "codeRef", id: makeId(count), ...parsed });
      lastPos = tokenStart + token.length;
    }
    if (lastPos < line.length) {
      pushText(line.slice(lastPos));
    }
  }

  return count > 0 ? out : textToSegments(text);
}

export const LONG_PASTE_LINE_THRESHOLD = 10;
export const LONG_PASTE_CHAR_THRESHOLD = 1000;

export function countTextLines(text: string): number {
  if (!text) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

export function shouldCollapsePastedText(text: string): boolean {
  if (!text || !hasNonWhitespaceChar(text)) return false;
  if (text.length >= LONG_PASTE_CHAR_THRESHOLD) return true;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      lines += 1;
      if (lines >= LONG_PASTE_LINE_THRESHOLD) return true;
    }
  }
  return false;
}

export function pasteChipLabel(text: string): string {
  const lines = countTextLines(text);
  if (lines >= 2) {
    return msg("已粘贴 · {lines} 行", { lines });
  }
  return msg("已粘贴 · {chars} 字", { chars: text.length });
}

function hasNonWhitespaceChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code !== 32 && code !== 9 && code !== 10 && code !== 13 && code !== 160) {
      if (!/\s/.test(text[i])) return true;
    }
  }
  return false;
}

export function hasDraftSegmentsContent(segments: readonly DraftSegment[]): boolean {
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg.type === "mention" || seg.type === "quote" || seg.type === "codeRef") return true;
    if (hasNonWhitespaceChar(seg.text)) return true;
  }
  return false;
}

export function hasBtwPrefixInSegments(segments: readonly DraftSegment[]): boolean {
  let prefix = "";
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg.type !== "text") return false;
    const text = seg.text;
    let start = 0;
    if (prefix.length === 0) {
      while (start < text.length && /\s/.test(text[start])) start += 1;
      if (start >= text.length) continue;
    }
    const needed = 5 - prefix.length;
    prefix += text.slice(start, start + needed);
    if (prefix.length < 4) {
      if (!"/btw".startsWith(prefix)) return false;
      continue;
    }
    if (!prefix.startsWith("/btw")) return false;
    if (prefix.length >= 5) {
      return /\s/.test(prefix[4]);
    }
    const next = segments[i + 1];
    if (!next) return true;
    if (next.type !== "text") return true;
    return next.text.length === 0 || /\s/.test(next.text[0]);
  }
  return prefix === "/btw";
}

export function segmentsStructurallyEqual(
  a: readonly DraftSegment[],
  b: readonly DraftSegment[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const sa = a[i];
    const sb = b[i];
    if (sa.type !== sb.type) return false;
    if (sa.type === "text" && sb.type === "text") {
      if (sa.text !== sb.text) return false;
    } else if (sa.type === "mention" && sb.type === "mention") {
      if (
        sa.attachmentId !== sb.attachmentId ||
        sa.label !== sb.label ||
        sa.path !== sb.path ||
        sa.kind !== sb.kind
      ) {
        return false;
      }
    } else if (sa.type === "quote" && sb.type === "quote") {
      if (sa.id !== sb.id || sa.text !== sb.text) return false;
    } else if (sa.type === "paste" && sb.type === "paste") {
      if (sa.id !== sb.id || sa.text !== sb.text) return false;
    } else if (sa.type === "codeRef" && sb.type === "codeRef") {
      if (
        sa.id !== sb.id ||
        sa.path !== sb.path ||
        sa.startLine !== sb.startLine ||
        sa.endLine !== sb.endLine
      ) {
        return false;
      }
    }
  }
  return true;
}

export function inferAttachmentKind(name: string, mime?: string): AttachmentKind {
  if (mime?.startsWith("image/")) return "image";
  if (mime?.startsWith("video/")) return "video";
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico"].includes(ext)) return "image";
  if (["mp4", "mov", "webm", "mkv", "avi", "m4v"].includes(ext)) return "video";
  if (
    [
      "rs",
      "ts",
      "tsx",
      "js",
      "jsx",
      "mjs",
      "cjs",
      "py",
      "go",
      "java",
      "c",
      "cpp",
      "h",
      "hpp",
      "css",
      "scss",
      "html",
      "json",
      "toml",
      "yaml",
      "yml",
      "sh",
      "zsh",
      "sql",
    ].includes(ext)
  ) {
    return "code";
  }
  if (["md", "mdx", "txt", "pdf", "doc", "docx", "csv", "log"].includes(ext)) return "doc";
  return "file";
}

export function attachmentDisplayLabel(item: AttachmentItem): string {
  if (item.kind === "image") return msg("图片 {index}", { index: item.index });
  if (item.kind === "video") return msg("视频 {index}", { index: item.index });
  return item.name;
}

const IMAGE_ANCHOR_RE = /^\[(?:图片|Image|画像|이미지) ([1-9]\d*)(?:: ([^\r\n]+))?\]$/;
const IMAGE_MENTION_LABEL_RE = /^(?:图片|Image|画像|이미지)\s+([1-9]\d*)$/;
const INLINE_IMAGE_REF_RE = /\[(?:图片|Image|画像|이미지) ([1-9]\d*)\]/g;

export interface ParsedImageAnchor {
  index: number;
  path?: string;
}

/** Parse a synthetic image anchor block such as `[图片 1]` or `[图片 2: assets/a.png]`. */
export function parseImageAnchor(text: string): ParsedImageAnchor | null {
  const match = text.trim().match(IMAGE_ANCHOR_RE);
  if (!match) return null;
  const index = Number(match[1]);
  if (!Number.isSafeInteger(index) || index < 1) return null;
  const path = match[2]?.trim();
  return path ? { index, path } : { index };
}

/** Extract a 1-based ordinal from a localized image mention label such as `图片 2` or `Image 2`. */
export function parseImageMentionLabelIndex(label: string): number | null {
  const match = label.trim().match(IMAGE_MENTION_LABEL_RE);
  if (!match) return null;
  const index = Number(match[1]);
  return Number.isSafeInteger(index) && index >= 1 ? index : null;
}

/**
 * Return whether `blocks[index]` is a synthetic image anchor text block generated for
 * `blocks[index + 1]`. Requires an exact 1-based ordinal match and either multiple images
 * in the message or an explicit path annotation so a user's literal `[图片 1]` on a single
 * pathless image is never stripped.
 */
export function isImageAnchorBlockAt<T>(
  blocks: readonly T[],
  index: number,
  getText: (block: T) => string | null,
  isImage: (block: T) => boolean,
): boolean {
  if (index < 0 || index + 1 >= blocks.length) return false;
  if (!isImage(blocks[index + 1])) return false;
  const text = getText(blocks[index]);
  if (text === null) return false;
  const anchor = parseImageAnchor(text);
  if (!anchor) return false;

  let totalImages = 0;
  let nextImageOrdinal = 0;
  for (let i = 0; i < blocks.length; i += 1) {
    if (!isImage(blocks[i])) continue;
    totalImages += 1;
    if (i === index + 1) {
      nextImageOrdinal = totalImages;
    }
  }
  return anchor.index === nextImageOrdinal && (totalImages >= 2 || Boolean(anchor.path));
}

export function reindexAttachments(attachments: readonly AttachmentItem[]): AttachmentItem[] {
  const counts: Record<AttachmentKind, number> = {
    image: 0,
    video: 0,
    code: 0,
    doc: 0,
    file: 0,
  };
  let changed = false;
  const next = attachments.map((item) => {
    const nextIndex = counts[item.kind] + 1;
    counts[item.kind] = nextIndex;
    if (item.index === nextIndex) return item;
    changed = true;
    return { ...item, index: nextIndex };
  });
  return changed ? next : (attachments as AttachmentItem[]);
}

export function syncMentionLabels(
  segments: readonly DraftSegment[],
  attachments: readonly AttachmentItem[],
): DraftSegment[] {
  if (segments.length === 0) return segments as DraftSegment[];
  const byId = new Map<string, AttachmentItem>();
  for (const att of attachments) {
    byId.set(att.id, att);
  }
  let changed = false;
  const next = segments.map((seg) => {
    if (seg.type !== "mention") return seg;
    const matched = byId.get(seg.attachmentId);
    if (!matched) return seg;
    const nextLabel = attachmentDisplayLabel(matched);
    const nextPath = matched.path;
    if (seg.label === nextLabel && seg.kind === matched.kind && seg.path === nextPath) {
      return seg;
    }
    changed = true;
    return {
      type: "mention" as const,
      attachmentId: matched.id,
      label: nextLabel,
      ...(nextPath ? { path: nextPath } : {}),
      kind: matched.kind,
    };
  });
  return changed ? next : (segments as DraftSegment[]);
}

export function removeAttachmentWithReindex(
  attachments: readonly AttachmentItem[],
  segments: readonly DraftSegment[],
  attachmentId: string,
): { attachments: AttachmentItem[]; segments: DraftSegment[] } {
  const nextAttachments = reindexAttachments(
    attachments.filter((item) => item.id !== attachmentId),
  );
  const withoutRemoved = removeMentionSegments([...segments], attachmentId);
  const nextSegments = syncMentionLabels(withoutRemoved, nextAttachments);
  return { attachments: nextAttachments, segments: nextSegments };
}

export interface TextTriggerMatch {
  kind: "at" | "slash";
  query: string;
  startOffset: number;
  endOffset: number;
}

/**
 * Detect an active `@` or `/` trigger in the text immediately preceding the caret.
 * `@` triggers at the start of text, after whitespace, or after non-ASCII / punctuation
 * characters (such as Chinese text), while avoiding email-like tokens (`user@example.com`).
 */
export function matchComposerTrigger(
  textBeforeCaret: string,
  options: { allowSlash?: boolean } = {},
): TextTriggerMatch | null {
  const len = textBeforeCaret.length;
  if (len === 0) return null;

  let tokenStart = len;
  while (tokenStart > 0) {
    const ch = textBeforeCaret[tokenStart - 1];
    if (ch === "@" || /\s/.test(ch)) break;
    tokenStart -= 1;
  }
  if (tokenStart > 0 && textBeforeCaret[tokenStart - 1] === "@") {
    const atIndex = tokenStart - 1;
    const prevCh = atIndex > 0 ? textBeforeCaret[atIndex - 1] : "";
    if (atIndex === 0 || !/[A-Za-z0-9._%+@-]/.test(prevCh)) {
      return {
        kind: "at",
        query: textBeforeCaret.slice(tokenStart),
        startOffset: atIndex,
        endOffset: len,
      };
    }
  }

  if (options.allowSlash && textBeforeCaret[0] === "/") {
    for (let i = 1; i < len; i += 1) {
      if (/\s/.test(textBeforeCaret[i])) return null;
    }
    return {
      kind: "slash",
      query: textBeforeCaret.slice(1),
      startOffset: 0,
      endOffset: len,
    };
  }

  return null;
}

/** Whether an attachment matches an `@` autocomplete query (supporting compact labels like `图片1`). */
export function matchesAttachmentQuery(attachment: AttachmentItem, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  const label = attachmentDisplayLabel(attachment).toLowerCase();
  const compactLabel = label.replace(/\s+/g, "");
  if (label.includes(q) || compactLabel.includes(q)) return true;
  if (attachment.name.toLowerCase().includes(q)) return true;
  if (attachment.path?.toLowerCase().includes(q)) return true;
  if (
    attachment.kind === "image" &&
    q.length >= 2 &&
    ("image".startsWith(q) || "img".startsWith(q))
  ) {
    return true;
  }
  if (attachment.kind === "video" && q.length >= 2 && "video".startsWith(q)) {
    return true;
  }
  return false;
}

export function normalizeQuotedText(raw: string): string {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === "") start += 1;
  while (end > start && lines[end - 1].trim() === "") end -= 1;
  if (start >= end) return "";
  if (end - start === 1) {
    return lines[start].trim();
  }
  const sliced = lines.slice(start, end);
  sliced[sliced.length - 1] = sliced[sliced.length - 1].trimEnd();
  return sliced.join("\n");
}

export function inlineQuotePreview(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export interface QuotePreviewParts {
  start: string;
  end: string;
}

const QUOTE_PREVIEW_MIN_SPLIT_GRAPHEMES = 5;
const QUOTE_PREVIEW_MIN_SPLIT_WIDTH = 9;
const QUOTE_PREVIEW_MAX_END_WIDTH = 10;
const WIDE_GRAPHEME_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u20E3\u3000-\u303F\uFE10-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/u;

let cachedGraphemeSegmenter: Intl.Segmenter | null | undefined;

function segmentGraphemes(text: string): string[] {
  if (cachedGraphemeSegmenter === undefined) {
    cachedGraphemeSegmenter =
      typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
        ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
        : null;
  }
  if (cachedGraphemeSegmenter) {
    const out: string[] = [];
    for (const seg of cachedGraphemeSegmenter.segment(text)) {
      out.push(seg.segment);
    }
    return out;
  }
  return Array.from(text);
}

function graphemeVisualWidth(grapheme: string): number {
  return WIDE_GRAPHEME_RE.test(grapheme) ? 2 : 1;
}

/**
 * Split normalized single-line quote text into `{ start, end }` along Unicode grapheme
 * boundaries for responsive CSS middle-ellipsis rendering. `start + end` always equals
 * `inlineQuotePreview(text)`, so quotes that fit render verbatim while overflowing quotes
 * truncate cleanly in the middle.
 */
export function splitQuotePreview(text: string): QuotePreviewParts {
  const normalized = inlineQuotePreview(text);
  if (!normalized) return { start: "", end: "" };

  const graphemes = segmentGraphemes(normalized);
  const widths = graphemes.map(graphemeVisualWidth);
  let totalWidth = 0;
  for (const w of widths) totalWidth += w;

  if (
    graphemes.length < QUOTE_PREVIEW_MIN_SPLIT_GRAPHEMES ||
    totalWidth < QUOTE_PREVIEW_MIN_SPLIT_WIDTH
  ) {
    return { start: normalized, end: "" };
  }

  const endBudget = Math.min(QUOTE_PREVIEW_MAX_END_WIDTH, Math.floor(totalWidth * 0.4));
  let splitIdx = graphemes.length;
  let endWidth = 0;
  for (let i = graphemes.length - 1; i >= 1; i -= 1) {
    const w = widths[i];
    if (splitIdx < graphemes.length && endWidth + w > endBudget) {
      break;
    }
    endWidth += w;
    splitIdx = i;
    if (endWidth >= endBudget) break;
  }

  // Keep separating spaces on `start` (preserved by `white-space: pre` when fitting,
  // ellipsized away when overflowing) so the trailing suffix never begins with a stray space.
  while (splitIdx < graphemes.length - 1 && graphemes[splitIdx] === " ") {
    splitIdx += 1;
  }

  return {
    start: graphemes.slice(0, splitIdx).join(""),
    end: graphemes.slice(splitIdx).join(""),
  };
}

export function formatQuoteMarkdown(text: string): string {
  const normalized = normalizeQuotedText(text);
  if (!normalized) return "";
  return normalized
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

function joinSerializedSegments(
  segments: readonly DraftSegment[],
  formatMention: (segment: Extract<DraftSegment, { type: "mention" }>) => string,
  formatCodeRef: (segment: Extract<DraftSegment, { type: "codeRef" }>) => string = (segment) =>
    formatCodeRefText(segment.path, segment.startLine, segment.endLine),
): string {
  let out = "";
  let prevWasQuote = false;

  for (const segment of segments) {
    if (segment.type === "quote") {
      const quoted = formatQuoteMarkdown(segment.text);
      if (!quoted) continue;
      const trimmedOut = out.replace(/[ \t\n]+$/, "");
      out = trimmedOut ? `${trimmedOut}\n\n${quoted}` : quoted;
      prevWasQuote = true;
      continue;
    }

    const chunk =
      segment.type === "text" || segment.type === "paste"
        ? segment.text
        : segment.type === "codeRef"
          ? formatCodeRef(segment)
          : formatMention(segment);
    if (!chunk) continue;

    if (prevWasQuote) {
      if (segment.type === "text" && !hasNonWhitespaceChar(chunk)) {
        continue;
      }
      const cleaned = segment.type === "text" ? chunk.replace(/^[ \t\n]+/, "") : chunk;
      if (!cleaned) continue;
      out = `${out}\n\n${cleaned}`;
      prevWasQuote = false;
    } else {
      out += chunk;
    }
  }

  return out;
}

export function textToSegments(text: string): DraftSegment[] {
  return text ? [{ type: "text", text }] : [];
}

export interface HistoryMediaRef {
  id: string;
  kind: AttachmentKind;
  index?: number;
  label?: string;
  path?: string;
}

function expandImageRefTokensInText(
  text: string,
  imageRefs: readonly HistoryMediaRef[],
): DraftSegment[] {
  if (!text || imageRefs.length === 0) return textToSegments(text);
  const lines = text.split("\n");
  const out: DraftSegment[] = [];
  let activeFence: string | null = null;
  let matchedAny = false;

  const pushText = (chunk: string) => {
    if (!chunk) return;
    const prev = out[out.length - 1];
    if (prev && prev.type === "text") {
      prev.text += chunk;
    } else {
      out.push({ type: "text", text: chunk });
    }
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    if (lineIdx > 0) pushText("\n");
    const line = lines[lineIdx];
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!activeFence) {
        activeFence = marker[0];
      } else if (
        marker[0] === activeFence &&
        line.trim().replace(new RegExp(`^\\${activeFence}+`), "") === ""
      ) {
        activeFence = null;
      }
      pushText(line);
      continue;
    }
    if (activeFence) {
      pushText(line);
      continue;
    }

    INLINE_IMAGE_REF_RE.lastIndex = 0;
    let lastPos = 0;
    let match: RegExpExecArray | null;
    while ((match = INLINE_IMAGE_REF_RE.exec(line)) !== null) {
      const ordinal = Number(match[1]);
      if (!Number.isSafeInteger(ordinal) || ordinal < 1 || ordinal > imageRefs.length) {
        continue;
      }
      const ref = imageRefs[ordinal - 1];
      if (match.index > lastPos) {
        pushText(line.slice(lastPos, match.index));
      }
      matchedAny = true;
      out.push({
        type: "mention",
        attachmentId: ref.id,
        label: ref.label || msg("图片 {index}", { index: ordinal }),
        ...(ref.path ? { path: ref.path } : {}),
        kind: "image",
      });
      lastPos = match.index + match[0].length;
    }
    if (lastPos < line.length) {
      pushText(line.slice(lastPos));
    }
  }

  return matchedAny ? out : textToSegments(text);
}

/**
 * Parse top-level Markdown blockquote blocks (`> ...`), inline code references,
 * and (when `media` is supplied) inline image references (`[图片 N]` / `[Image N]`)
 * back into structured segments for rendering reloaded history messages and recalls.
 */
export function parseMarkdownQuotesToSegments(
  text: string,
  media?: readonly HistoryMediaRef[],
): DraftSegment[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const out: DraftSegment[] = [];
  let textLines: string[] = [];
  let quoteLines: string[] = [];
  let quoteCount = 0;
  let activeFence: string | null = null;

  const flushText = (trimEndBlank: boolean) => {
    if (textLines.length === 0) return;
    let start = 0;
    let end = textLines.length;
    if (out.length > 0 && out[out.length - 1]?.type === "quote") {
      while (start < end && textLines[start].trim() === "") start += 1;
    }
    if (trimEndBlank) {
      while (end > start && textLines[end - 1].trim() === "") end -= 1;
    }
    if (start < end) {
      const joined = textLines.slice(start, end).join("\n");
      if (joined) out.push({ type: "text", text: joined });
    }
    textLines = [];
  };

  const flushQuote = () => {
    if (quoteLines.length === 0) return;
    const body = normalizeQuotedText(quoteLines.join("\n"));
    quoteLines = [];
    if (!body) return;
    quoteCount += 1;
    out.push({ type: "quote", id: `parsed-quote-${quoteCount}`, text: body });
  };

  for (const line of lines) {
    if (quoteLines.length === 0) {
      const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
      if (fenceMatch) {
        const marker = fenceMatch[1];
        if (!activeFence) {
          activeFence = marker[0];
        } else if (marker[0] === activeFence && line.trim().replace(new RegExp(`^\\${activeFence}+`), "") === "") {
          activeFence = null;
        }
        textLines.push(line);
        continue;
      }
    }

    if (!activeFence) {
      const quoteMatch = line.match(/^>(?: (.*)|$)/);
      if (quoteMatch) {
        if (quoteLines.length === 0) {
          flushText(true);
        }
        quoteLines.push(quoteMatch[1] ?? "");
        continue;
      }
    }

    if (quoteLines.length > 0) {
      flushQuote();
    }
    textLines.push(line);
  }

  flushQuote();
  flushText(false);

  const imageRefs = media ? media.filter((item) => item.kind === "image") : [];

  const expandInlineRefs = (input: DraftSegment[]): DraftSegment[] => {
    let refCounter = 0;
    const expanded: DraftSegment[] = [];
    for (const seg of input) {
      if (seg.type !== "text") {
        expanded.push(seg);
        continue;
      }
      const codeRefSegments = parseTextWithCodeRefsToSegments(seg.text, () => {
        refCounter += 1;
        return `parsed-coderef-${refCounter}`;
      });
      if (imageRefs.length === 0) {
        expanded.push(...codeRefSegments);
        continue;
      }
      for (const sub of codeRefSegments) {
        if (sub.type !== "text") {
          expanded.push(sub);
          continue;
        }
        expanded.push(...expandImageRefTokensInText(sub.text, imageRefs));
      }
    }
    return expanded;
  };

  if (quoteCount === 0) {
    return expandInlineRefs(textToSegments(text));
  }
  return expandInlineRefs(out);
}

export function segmentsToPlainText(segments: DraftSegment[]): string {
  return joinSerializedSegments(segments, (segment) => `@${segment.label}`);
}

export function appendQuoteSegment(
  segments: DraftSegment[],
  rawText: string,
  id: string,
): DraftSegment[] {
  const text = normalizeQuotedText(rawText);
  if (!text) return segments;
  const next: DraftSegment[] = segments.map((seg) => ({ ...seg }));
  next.push({ type: "quote", id, text });
  next.push({ type: "text", text: " " });
  return next;
}

export function appendCodeRefSegment(
  segments: DraftSegment[],
  ref: { id: string; path: string; startLine: number; endLine: number },
): DraftSegment[] {
  const path = ref.path.trim();
  if (!path || ref.startLine < 1) return segments;
  const startLine = Math.trunc(ref.startLine);
  const endLine = Math.max(startLine, Math.trunc(ref.endLine));
  const next: DraftSegment[] = segments.map((seg) => ({ ...seg }));
  const last = next[next.length - 1];
  if (last && last.type === "text" && last.text.length > 0 && !/[\s\u00A0]$/.test(last.text)) {
    next[next.length - 1] = { type: "text", text: `${last.text} ` };
  }
  next.push({ type: "codeRef", id: ref.id, path, startLine, endLine });
  next.push({ type: "text", text: " " });
  return next;
}

export function removeCodeRefSegment(
  segments: DraftSegment[],
  codeRefId: string,
): DraftSegment[] {
  let removedAny = false;
  const out: DraftSegment[] = [];

  const pushText = (text: string) => {
    if (!text) return;
    const prev = out[out.length - 1];
    if (prev && prev.type === "text") {
      prev.text += text;
    } else {
      out.push({ type: "text", text });
    }
  };

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg.type === "codeRef" && seg.id === codeRefId) {
      removedAny = true;
      continue;
    }
    const prevSeg = i > 0 ? segments[i - 1] : null;
    if (
      seg.type === "text" &&
      prevSeg?.type === "codeRef" &&
      prevSeg.id === codeRefId &&
      /^[ \u00A0]/.test(seg.text)
    ) {
      const prevOut = out[out.length - 1];
      const nextSeg = segments[i + 1];
      const atLeftBoundary =
        out.length === 0 || (prevOut?.type === "text" && /[\s\u00A0]$/.test(prevOut.text));
      const atRightBoundary = /^[ \u00A0]$/.test(seg.text) && !nextSeg;
      pushText(atLeftBoundary || atRightBoundary ? seg.text.slice(1) : seg.text);
      continue;
    }
    if (seg.type === "text") {
      pushText(seg.text);
    } else {
      out.push(seg);
    }
  }

  if (!removedAny) return segments;

  const hasStructured = out.some(
    (seg) =>
      seg.type === "mention" ||
      seg.type === "quote" ||
      seg.type === "paste" ||
      seg.type === "codeRef",
  );
  if (!hasStructured && !hasDraftSegmentsContent(out)) {
    return [];
  }
  return out;
}

export function removeQuoteSegment(
  segments: DraftSegment[],
  quoteId: string,
): DraftSegment[] {
  let removedAny = false;
  const out: DraftSegment[] = [];

  const pushText = (text: string) => {
    if (!text) return;
    const prev = out[out.length - 1];
    if (prev && prev.type === "text") {
      prev.text += text;
    } else {
      out.push({ type: "text", text });
    }
  };

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg.type === "quote" && seg.id === quoteId) {
      removedAny = true;
      continue;
    }
    const prevSeg = i > 0 ? segments[i - 1] : null;
    if (
      seg.type === "text" &&
      prevSeg?.type === "quote" &&
      prevSeg.id === quoteId &&
      /^[ \u00A0]/.test(seg.text)
    ) {
      const prevOut = out[out.length - 1];
      const nextSeg = segments[i + 1];
      const atLeftBoundary =
        out.length === 0 || (prevOut?.type === "text" && /[\s\u00A0]$/.test(prevOut.text));
      const atRightBoundary = /^[ \u00A0]$/.test(seg.text) && !nextSeg;
      pushText(atLeftBoundary || atRightBoundary ? seg.text.slice(1) : seg.text);
      continue;
    }
    if (seg.type === "text") {
      pushText(seg.text);
    } else {
      out.push(seg);
    }
  }

  if (!removedAny) return segments;

  const hasStructured = out.some(
    (seg) =>
      seg.type === "mention" ||
      seg.type === "quote" ||
      seg.type === "paste" ||
      seg.type === "codeRef",
  );
  if (!hasStructured && !hasDraftSegmentsContent(out)) {
    return [];
  }
  return out;
}

export function removePasteSegment(
  segments: DraftSegment[],
  pasteId: string,
): DraftSegment[] {
  let removedAny = false;
  const out: DraftSegment[] = [];

  const pushText = (text: string) => {
    if (!text) return;
    const prev = out[out.length - 1];
    if (prev && prev.type === "text") {
      prev.text += text;
    } else {
      out.push({ type: "text", text });
    }
  };

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg.type === "paste" && seg.id === pasteId) {
      removedAny = true;
      continue;
    }
    const prevSeg = i > 0 ? segments[i - 1] : null;
    if (
      seg.type === "text" &&
      prevSeg?.type === "paste" &&
      prevSeg.id === pasteId &&
      /^[ \u00A0]/.test(seg.text)
    ) {
      const prevOut = out[out.length - 1];
      const nextSeg = segments[i + 1];
      const atLeftBoundary =
        out.length === 0 || (prevOut?.type === "text" && /[\s\u00A0]$/.test(prevOut.text));
      const atRightBoundary = /^[ \u00A0]$/.test(seg.text) && !nextSeg;
      pushText(atLeftBoundary || atRightBoundary ? seg.text.slice(1) : seg.text);
      continue;
    }
    if (seg.type === "text") {
      pushText(seg.text);
    } else {
      out.push(seg);
    }
  }

  if (!removedAny) return segments;

  const hasStructured = out.some(
    (seg) =>
      seg.type === "mention" ||
      seg.type === "quote" ||
      seg.type === "paste" ||
      seg.type === "codeRef",
  );
  if (!hasStructured && !hasDraftSegmentsContent(out)) {
    return [];
  }
  return out;
}

export function expandPasteSegment(
  segments: readonly DraftSegment[],
  pasteId: string,
): {
  segments: DraftSegment[];
  expandedSegmentIndex: number;
  expandedStartOffset: number;
  expandedEndOffset: number;
} | null {
  let expandedSegmentIndex = -1;
  let expandedStartOffset = 0;
  let expandedEndOffset = 0;
  const out: DraftSegment[] = [];

  const pushText = (text: string) => {
    if (!text) return;
    const prev = out[out.length - 1];
    if (prev && prev.type === "text") {
      prev.text += text;
    } else {
      out.push({ type: "text", text });
    }
  };

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg.type === "paste" && seg.id === pasteId && expandedSegmentIndex === -1) {
      const prev = out[out.length - 1];
      if (prev && prev.type === "text") {
        expandedSegmentIndex = out.length - 1;
        expandedStartOffset = prev.text.length;
        prev.text += seg.text;
        expandedEndOffset = prev.text.length;
      } else {
        expandedSegmentIndex = out.length;
        expandedStartOffset = 0;
        out.push({ type: "text", text: seg.text });
        expandedEndOffset = seg.text.length;
      }
      const next = segments[i + 1];
      if (next?.type === "text" && /^[ \u00A0]$/.test(next.text) && i + 1 === segments.length - 1) {
        i += 1;
      }
      continue;
    }
    if (seg.type === "text") {
      pushText(seg.text);
    } else {
      out.push({ ...seg });
    }
  }

  if (expandedSegmentIndex === -1) return null;
  return {
    segments: out,
    expandedSegmentIndex,
    expandedStartOffset,
    expandedEndOffset,
  };
}

/**
 * Remove all mention segments referencing `attachmentId`, tidying adjacent
 * auto-inserted separator spaces and collapsing leftover whitespace if the
 * removed mention(s) were the only non-whitespace content.
 */
export function removeMentionSegments(
  segments: DraftSegment[],
  attachmentId: string,
): DraftSegment[] {
  let removedAny = false;
  const out: DraftSegment[] = [];

  const pushText = (text: string) => {
    if (!text) return;
    const prev = out[out.length - 1];
    if (prev && prev.type === "text") {
      prev.text += text;
    } else {
      out.push({ type: "text", text });
    }
  };

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg.type === "mention" && seg.attachmentId === attachmentId) {
      removedAny = true;
      continue;
    }
    const prevSeg = i > 0 ? segments[i - 1] : null;
    if (
      seg.type === "text" &&
      prevSeg?.type === "mention" &&
      prevSeg.attachmentId === attachmentId &&
      /^[ \u00A0]/.test(seg.text)
    ) {
      const prevOut = out[out.length - 1];
      const atBoundary =
        out.length === 0 || (prevOut?.type === "text" && /[\s\u00A0]$/.test(prevOut.text));
      pushText(atBoundary ? seg.text.slice(1) : seg.text);
      continue;
    }
    if (seg.type === "text") {
      pushText(seg.text);
    } else {
      out.push(seg);
    }
  }

  if (!removedAny) return segments;

  const hasStructured = out.some(
    (seg) =>
      seg.type === "mention" ||
      seg.type === "quote" ||
      seg.type === "paste" ||
      seg.type === "codeRef",
  );
  if (!hasStructured && !hasDraftSegmentsContent(out)) {
    return [];
  }
  return out;
}

/**
 * When all mentions/quotes/pastes have been deleted directly in the editor and the previous
 * draft held only structured chips and whitespace (such as the auto-inserted trailing
 * space), collapse leftover whitespace to an empty draft so the placeholder reappears.
 */
export function normalizeAfterEditorInput(
  prevSegments: DraftSegment[],
  nextSegments: DraftSegment[],
): DraftSegment[] {
  if (nextSegments.length === 0) return nextSegments;
  const prevHadStructured = prevSegments.some(
    (seg) =>
      seg.type === "mention" ||
      seg.type === "quote" ||
      seg.type === "paste" ||
      seg.type === "codeRef",
  );
  const prevHadNonWhitespaceText = prevSegments.some(
    (seg) => seg.type === "text" && hasNonWhitespaceChar(seg.text),
  );
  const nextHasStructured = nextSegments.some(
    (seg) =>
      seg.type === "mention" ||
      seg.type === "quote" ||
      seg.type === "paste" ||
      seg.type === "codeRef",
  );
  if (
    prevHadStructured &&
    !prevHadNonWhitespaceText &&
    !nextHasStructured &&
    !hasDraftSegmentsContent(nextSegments)
  ) {
    return [];
  }
  return nextSegments;
}

function formatRelativeOrFullPath(path: string, cwd: string): string {
  const cleanCwd = cwd.endsWith("/") && cwd.length > 1 ? cwd.slice(0, -1) : cwd;
  if (cleanCwd && path.startsWith(`${cleanCwd}/`)) {
    return path.slice(cleanCwd.length + 1);
  }
  return path;
}

function formatPathToken(path: string, cwd: string): string {
  const relOrFull = formatRelativeOrFullPath(path, cwd);
  return /\s/.test(relOrFull) ? `@"${relOrFull}"` : `@${relOrFull}`;
}

function formatMentionForPrompt(
  segment: Extract<DraftSegment, { type: "mention" }>,
  attachment: AttachmentItem | undefined,
  cwd: string,
  payloadImageIndex?: number,
): string {
  const path = attachment?.path ?? segment.path;
  if (path) {
    return formatPathToken(path, cwd);
  }
  const kind = attachment?.kind ?? segment.kind;
  if (kind === "image") {
    const label =
      payloadImageIndex !== undefined
        ? msg("图片 {index}", { index: payloadImageIndex })
        : attachment
          ? attachmentDisplayLabel(attachment)
          : segment.label;
    return `[${label}]`;
  }
  const label = attachment ? attachmentDisplayLabel(attachment) : segment.label;
  return `[${label}]`;
}

function formatUnreferencedAttachment(attachment: AttachmentItem, cwd: string): string {
  if (attachment.path) {
    return formatPathToken(attachment.path, cwd);
  }
  return `[${attachmentDisplayLabel(attachment)}]`;
}

function formatCodeRefForPrompt(
  segment: Extract<DraftSegment, { type: "codeRef" }>,
  cwd: string,
): string {
  const relOrFull = formatRelativeOrFullPath(segment.path, cwd);
  return formatCodeRefText(relOrFull, segment.startLine, segment.endLine);
}

export function serializeDraftForSend(
  segments: DraftSegment[],
  attachments: AttachmentItem[],
  cwd: string,
): { text: string; images: ImagePayload[]; displayText: string } {
  const normalizedAttachments = reindexAttachments(attachments);
  const byId = new Map<string, AttachmentItem>();
  const payloadImages: { attachment: AttachmentItem; index: number }[] = [];
  const payloadImageIndexById = new Map<string, number>();

  for (const attachment of normalizedAttachments) {
    byId.set(attachment.id, attachment);
    if (
      attachment.kind === "image" &&
      attachment.mediaType &&
      attachment.data &&
      !payloadImageIndexById.has(attachment.id)
    ) {
      const imageIndex = payloadImages.length + 1;
      payloadImageIndexById.set(attachment.id, imageIndex);
      payloadImages.push({ attachment, index: imageIndex });
    }
  }

  const mentionedIds = new Set<string>();
  const bodyText = joinSerializedSegments(
    segments,
    (segment) => {
      mentionedIds.add(segment.attachmentId);
      const attachment = byId.get(segment.attachmentId);
      return formatMentionForPrompt(
        segment,
        attachment,
        cwd,
        payloadImageIndexById.get(segment.attachmentId),
      );
    },
    (segment) => formatCodeRefForPrompt(segment, cwd),
  ).trim();

  const displayText = joinSerializedSegments(
    segments,
    (segment) => {
      const attachment = byId.get(segment.attachmentId);
      const imageIndex = payloadImageIndexById.get(segment.attachmentId);
      const label =
        imageIndex !== undefined
          ? msg("图片 {index}", { index: imageIndex })
          : attachment
            ? attachmentDisplayLabel(attachment)
            : segment.label;
      return `@${label}`;
    },
    (segment) => formatCodeRefText(segment.path, segment.startLine, segment.endLine),
  ).trim();

  const unreferencedNonImages: string[] = [];
  const attachMultiLabels = payloadImages.length >= 2;
  const images: ImagePayload[] = payloadImages.map(({ attachment, index }) => {
    const relPath = attachment.path ? formatRelativeOrFullPath(attachment.path, cwd) : undefined;
    const baseLabel = msg("图片 {index}", { index });
    const label = relPath
      ? `[${baseLabel}: ${relPath}]`
      : attachMultiLabels
        ? `[${baseLabel}]`
        : undefined;
    return {
      mediaType: attachment.mediaType!,
      data: attachment.data!,
      ...(label ? { label } : {}),
    };
  });

  for (const attachment of normalizedAttachments) {
    if (attachment.kind === "image") {
      if (!attachment.mediaType || !attachment.data) {
        if (!mentionedIds.has(attachment.id) && attachment.path) {
          unreferencedNonImages.push(formatUnreferencedAttachment(attachment, cwd));
        }
      }
      continue;
    }

    if (!mentionedIds.has(attachment.id)) {
      unreferencedNonImages.push(formatUnreferencedAttachment(attachment, cwd));
    }
  }

  const headerText = unreferencedNonImages.join(" ").trim();
  const text = headerText ? (bodyText ? `${headerText}\n\n${bodyText}` : headerText) : bodyText;

  return { text, images, displayText };
}

/**
 * Split a rich composer draft into queued prompt text (keeping inline `@mention`
 * paths intact) plus structured unreferenced attachments so queued items can be
 * displayed and edited without raw `@path` headers leaking into the textarea.
 */
export function prepareDraftForQueue(
  segments: DraftSegment[],
  attachments: AttachmentItem[],
  cwd: string,
): {
  promptText: string;
  attachments: AttachmentItem[];
  images: UserImage[];
  hasContent: boolean;
} {
  const normalizedInput = reindexAttachments(attachments);
  const byId = new Map<string, AttachmentItem>();
  const payloadImageIndexById = new Map<string, number>();
  let payloadImageCount = 0;
  for (const attachment of normalizedInput) {
    byId.set(attachment.id, attachment);
    if (
      attachment.kind === "image" &&
      attachment.mediaType &&
      attachment.data &&
      !payloadImageIndexById.has(attachment.id)
    ) {
      payloadImageCount += 1;
      payloadImageIndexById.set(attachment.id, payloadImageCount);
    }
  }

  const mentionedIds = new Set<string>();
  const promptText = joinSerializedSegments(
    segments,
    (segment) => {
      mentionedIds.add(segment.attachmentId);
      const attachment = byId.get(segment.attachmentId);
      return formatMentionForPrompt(
        segment,
        attachment,
        cwd,
        payloadImageIndexById.get(segment.attachmentId),
      );
    },
    (segment) => formatCodeRefForPrompt(segment, cwd),
  ).trim();

  const kept: AttachmentItem[] = [];
  const seen = new Set<string>();
  for (const attachment of normalizedInput) {
    if (seen.has(attachment.id)) continue;
    if (attachment.kind === "image") {
      if ((attachment.mediaType && attachment.data) || (!mentionedIds.has(attachment.id) && attachment.path)) {
        seen.add(attachment.id);
        kept.push(attachment);
      }
      continue;
    }
    if (!mentionedIds.has(attachment.id)) {
      seen.add(attachment.id);
      kept.push(attachment);
    }
  }

  const normalized = normalizeAttachments([], kept);
  const images = attachmentsToUserImages(normalized);
  return {
    promptText,
    attachments: normalized,
    images,
    hasContent: Boolean(promptText || normalized.length > 0),
  };
}

export function resolveQueuedItemAttachments(
  task: { queuedImages?: UserImage[][]; queuedAttachments?: AttachmentItem[][] } | undefined,
  index: number,
): AttachmentItem[] {
  const structured = task?.queuedAttachments?.[index];
  if (structured !== undefined) return structured;
  const legacyImages = task?.queuedImages?.[index];
  if (legacyImages && legacyImages.length > 0) return imagesToAttachments(legacyImages);
  return [];
}

export function serializeQueuedPrompt(
  prompt: string,
  attachments: readonly AttachmentItem[] | undefined,
  fallbackImages: readonly UserImage[] | undefined,
  cwd: string,
): {
  text: string;
  displayText: string;
  images: ImagePayload[];
  localImages: UserImage[];
  attachments: AttachmentItem[];
} {
  const resolvedAttachments =
    attachments && attachments.length > 0
      ? normalizeAttachments([], [...attachments])
      : fallbackImages && fallbackImages.length > 0
        ? imagesToAttachments([...fallbackImages])
        : [];
  const trimmed = prompt.trim();
  const serialized = serializeDraftForSend(textToSegments(trimmed), resolvedAttachments, cwd);
  return {
    text: serialized.text,
    displayText: trimmed,
    images: serialized.images,
    localImages: attachmentsToUserImages(resolvedAttachments),
    attachments: resolvedAttachments,
  };
}

export function formatQueuedAttachmentSummary(
  attachments: readonly AttachmentItem[],
  prompt?: string,
): string {
  const trimmed = (prompt ?? "").trim();
  if (attachments.length === 0) return trimmed;
  let imageCount = 0;
  for (const item of attachments) {
    if (item.kind === "image" && item.data && item.mediaType) {
      imageCount += 1;
    }
  }
  const otherCount = attachments.length - imageCount;
  if (imageCount > 0 && otherCount === 0) {
    return trimmed
      ? msg("[{count} 张图片] {prompt}", { count: imageCount, prompt: trimmed })
      : msg("[{count} 张图片]", { count: imageCount });
  }
  if (imageCount === 0 && otherCount > 0) {
    return trimmed
      ? msg("[{count} 个文件] {prompt}", { count: otherCount, prompt: trimmed })
      : msg("[{count} 个文件]", { count: otherCount });
  }
  return trimmed
    ? msg("[{count} 个附件] {prompt}", { count: attachments.length, prompt: trimmed })
    : msg("[{count} 个附件]", { count: attachments.length });
}

export function attachmentsToUserImages(attachments: AttachmentItem[]): UserImage[] {
  const images: UserImage[] = [];
  for (const item of attachments) {
    if (item.kind === "image" && item.mediaType && item.data) {
      images.push({ id: item.id, mediaType: item.mediaType, data: item.data });
    }
  }
  return images;
}

export function imagesToAttachments(images: UserImage[]): AttachmentItem[] {
  return images.map((image, idx) => ({
    id: image.id,
    kind: "image",
    index: idx + 1,
    name: msg("图片 {index}", { index: idx + 1 }),
    mediaType: image.mediaType,
    data: image.data,
  }));
}

export function normalizeAttachments(
  existing: AttachmentItem[],
  incoming: AttachmentItem[],
): AttachmentItem[] {
  const maxByKind: Record<AttachmentKind, number> = {
    image: 0,
    video: 0,
    code: 0,
    doc: 0,
    file: 0,
  };
  for (const item of existing) {
    if (item.index > maxByKind[item.kind]) {
      maxByKind[item.kind] = item.index;
    }
  }
  const existingIds = new Set(existing.map((item) => item.id));
  const appended: AttachmentItem[] = [];
  for (const item of incoming) {
    if (existingIds.has(item.id)) continue;
    existingIds.add(item.id);
    const nextIndex = maxByKind[item.kind] + 1;
    maxByKind[item.kind] = nextIndex;
    appended.push({ ...item, index: nextIndex });
  }
  return [...existing, ...appended];
}

export interface EditingQueueTarget {
  index: number;
  original: string;
  id?: string;
}

export type ComposerSubmitMode = "send" | "queue" | "images_unsupported" | "disabled";

export function appendQueuedPrompt(queue: string[], text: string, allowEmpty = false): string[] {
  const trimmed = text.trim();
  if (!trimmed && !allowEmpty) return queue;
  return [...queue, trimmed];
}

export function editQueuedPrompt(queue: string[], index: number, text: string, allowEmpty = false): string[] {
  if (index < 0 || index >= queue.length) return queue;
  const trimmed = text.trim();
  if (!trimmed && !allowEmpty) {
    return queue.filter((_, i) => i !== index);
  }
  const next = queue.slice();
  next[index] = trimmed;
  return next;
}

export function removeQueuedPromptAt(queue: string[], index: number): string[] {
  if (index < 0 || index >= queue.length) return queue;
  return queue.filter((_, i) => i !== index);
}

export function takeQueuedPromptAt(
  queue: string[],
  index: number,
): { prompt: string; rest: string[] } | null {
  if (index < 0 || index >= queue.length) return null;
  return {
    prompt: queue[index],
    rest: queue.filter((_, i) => i !== index),
  };
}

export function alignedQueueIds(
  queueIds: readonly string[] | undefined,
  length: number,
): readonly string[] | undefined {
  if (!queueIds || queueIds.length !== length) return undefined;
  for (const id of queueIds) {
    if (typeof id !== "string" || !id) return undefined;
  }
  return queueIds;
}

export function resolveQueuedItemIndex(
  queueLength: number,
  queueIds: readonly string[] | undefined,
  fallbackIndex: number,
  expectedId?: string,
): number {
  if (expectedId !== undefined) {
    const ids = alignedQueueIds(queueIds, queueLength);
    if (!ids) return -1;
    return ids.indexOf(expectedId);
  }
  return fallbackIndex >= 0 && fallbackIndex < queueLength ? fallbackIndex : -1;
}

export function reconcileEditingQueueIndex(
  editing: EditingQueueTarget | null,
  queue: string[],
  queueIds?: readonly string[],
): EditingQueueTarget | null {
  if (!editing) return null;
  if (editing.id !== undefined) {
    const ids = alignedQueueIds(queueIds, queue.length);
    if (!ids) return null;
    const idx = ids.indexOf(editing.id);
    if (idx < 0) return null;
    return idx === editing.index ? editing : { ...editing, index: idx };
  }
  if (editing.index >= 0 && editing.index < queue.length && queue[editing.index] === editing.original) {
    return editing;
  }
  if (editing.index > 0 && queue[editing.index - 1] === editing.original) {
    return { index: editing.index - 1, original: editing.original };
  }
  return null;
}

export function resolveComposerSubmitMode(params: {
  running: boolean;
  blocked: boolean;
  canLaunch: boolean;
  hasDraft: boolean;
  hasAttachments: boolean;
  hasImages: boolean;
  isBtw: boolean;
}): ComposerSubmitMode {
  const { running, blocked, canLaunch, hasDraft, hasAttachments, hasImages, isBtw } = params;
  if (isBtw) {
    return "send";
  }
  if (!canLaunch) {
    return "disabled";
  }
  if (running) {
    return hasDraft || hasAttachments || hasImages ? "queue" : "disabled";
  }
  if (blocked) {
    return "disabled";
  }
  return hasDraft || hasAttachments || hasImages ? "send" : "disabled";
}

export function resolveComposerPermissionMode(params: {
  mode: UiMode;
  cliMode: UiMode;
  live: boolean;
}): UiMode {
  if (params.mode === "bypass") return "bypass";
  return params.live ? params.cliMode : params.mode;
}

/**
 * Strip a leading `/btw` command (and separating whitespace) from draft segments
 * while preserving all remaining text, `@file` mentions, and quote chips.
 * Returns `null` when the draft does not start with a standalone `/btw` command.
 */
export function stripBtwPrefixFromSegments(segments: DraftSegment[]): DraftSegment[] | null {
  let prefix = "";
  let i = 0;

  while (i < segments.length) {
    const seg = segments[i];
    if (seg.type !== "text") return null;

    const combined = prefix + seg.text;
    const trimmedStart = combined.replace(/^\s+/, "");
    if (!trimmedStart) {
      prefix = combined;
      i += 1;
      continue;
    }

    const match = trimmedStart.match(/^\/btw([\s\S]*)$/);
    if (!match) return null;

    const after = match[1];
    const tail: DraftSegment[] = [];
    if (after.length > 0) {
      if (!/^\s/.test(after)) return null;
      const stripped = after.replace(/^\s+/, "");
      if (stripped) {
        tail.push({ type: "text", text: stripped });
      }
      tail.push(...segments.slice(i + 1));
    } else {
      const rest = segments.slice(i + 1);
      if (rest.length === 0) return [];
      const firstRest = rest[0];
      if (firstRest.type === "text" && !/^\s/.test(firstRest.text)) {
        return null;
      }
      tail.push(...rest);
    }

    // Trim leading whitespace right after `/btw` across consecutive text segments.
    const out: DraftSegment[] = [];
    let strippingLeading = true;
    for (const item of tail) {
      if (strippingLeading && item.type === "text") {
        const cleaned = item.text.replace(/^\s+/, "");
        if (!cleaned) continue;
        strippingLeading = false;
        out.push({ type: "text", text: cleaned });
      } else {
        strippingLeading = false;
        out.push(item);
      }
    }

    // Trim trailing whitespace-only text segments / trailing spaces on the final text segment.
    while (out.length > 0) {
      const last = out[out.length - 1];
      if (last.type !== "text") break;
      const trimmedEnd = last.text.replace(/\s+$/, "");
      if (!trimmedEnd) {
        out.pop();
        continue;
      }
      out[out.length - 1] = trimmedEnd === last.text ? last : { type: "text", text: trimmedEnd };
      break;
    }

    return out;
  }

  return null;
}
