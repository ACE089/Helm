import type { WorkspaceFileContent } from "../bridge/types";

export const DEFAULT_MAX_CACHED_FILES = 10;
export const DEFAULT_MAX_CACHED_BYTES = Math.floor(3.5 * 1024 * 1024);
export const MAX_LARGE_HIGHLIGHTED_FILES = 2;
const LARGE_FILE_LINE_THRESHOLD = 600;
const LARGE_FILE_CHAR_THRESHOLD = 48_000;
const MAX_SINGLE_ENTRY_RATIO = 0.85;
const MAX_INLINE_BLOB_BYTES = 1024 * 1024;
const ENTRY_OVERHEAD_BYTES = 256;
const ARRAY_ITEM_BYTES = 8;
const LINE_OVERHEAD_BYTES = 24;

export interface CachedFileEntry {
  cwd: string;
  path: string;
  stamp: string | null;
  content: WorkspaceFileContent;
  lines: string[];
  maxLineChars: number;
  highlightedLines: string[] | null;
  highlightedComplete: boolean;
  estimatedBytes: number;
}

export function estimateEntryBytes(
  content: WorkspaceFileContent,
  highlightedLines: readonly string[] | null,
  lines: readonly string[] = [],
): number {
  let bytes = ENTRY_OVERHEAD_BYTES;
  if (content.content) {
    bytes += content.content.length * 2;
  }
  if (content.imageData) {
    bytes += content.imageData.length * 2;
  }
  // Count the split text and array slots too; short-line files can otherwise
  // retain far more memory than their raw source length suggests.
  for (const line of lines) {
    bytes += ARRAY_ITEM_BYTES + LINE_OVERHEAD_BYTES + line.length * 2;
  }
  if (highlightedLines) {
    for (let i = 0; i < highlightedLines.length; i += 1) {
      bytes += ARRAY_ITEM_BYTES + LINE_OVERHEAD_BYTES + highlightedLines[i].length * 2;
    }
  }
  return bytes;
}

function isWideDisplayCodePoint(code: number): boolean {
  return (
    code >= 0x1100 &&
    (code <= 0x115f ||
      code === 0x2329 ||
      code === 0x232a ||
      (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe19) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6))
  );
}

export function computeMaxLineChars(lines: readonly string[]): number {
  let max = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.length === 0 || line.length * 4 <= max) continue;
    let width = line.length;
    for (let j = 0; j < line.length; j += 1) {
      const code = line.charCodeAt(j);
      if (code === 9) {
        width += 3;
      } else if (code >= 0x1100 && isWideDisplayCodePoint(code)) {
        width += 1;
      }
    }
    if (width > max) max = width;
  }
  return max;
}

function makeCacheKey(cwd: string, path: string): string {
  return `${cwd}\0${path}`;
}

function isLargeEntry(entry: CachedFileEntry): boolean {
  return (
    entry.lines.length > LARGE_FILE_LINE_THRESHOLD ||
    (entry.content.content?.length ?? 0) > LARGE_FILE_CHAR_THRESHOLD
  );
}

export class FileViewerCache {
  private readonly maxFiles: number;
  private readonly maxBytes: number;
  private readonly entries = new Map<string, CachedFileEntry>();
  private totalBytes = 0;

  constructor(opts?: { maxFiles?: number; maxBytes?: number }) {
    this.maxFiles =
      opts?.maxFiles !== undefined && Number.isFinite(opts.maxFiles)
        ? Math.max(1, Math.floor(opts.maxFiles))
        : DEFAULT_MAX_CACHED_FILES;
    this.maxBytes =
      opts?.maxBytes !== undefined && Number.isFinite(opts.maxBytes)
        ? Math.max(0, Math.floor(opts.maxBytes))
        : DEFAULT_MAX_CACHED_BYTES;
  }

  get(cwd: string, path: string): CachedFileEntry | undefined {
    const key = makeCacheKey(cwd, path);
    const existing = this.entries.get(key);
    if (!existing) return undefined;
    // Refresh LRU recency
    this.entries.delete(key);
    this.entries.set(key, existing);
    return existing;
  }

  set(
    cwd: string,
    path: string,
    entry: Omit<CachedFileEntry, "cwd" | "path" | "estimatedBytes">,
  ): void {
    const key = makeCacheKey(cwd, path);
    const prev = this.entries.get(key);
    if (prev) {
      this.entries.delete(key);
      this.totalBytes -= prev.estimatedBytes;
    }

    const maxEntryBytes = Math.floor(this.maxBytes * MAX_SINGLE_ENTRY_RATIO);
    const inlineBlobBytes = (entry.content.imageData?.length ?? 0) * 2;
    let highlightedLines = entry.highlightedLines;
    let highlightedComplete = entry.highlightedComplete;
    let estimatedBytes = estimateEntryBytes(entry.content, highlightedLines, entry.lines);
    const isOversizedBlob =
      (entry.content.isBinary || entry.content.isImage) &&
      (inlineBlobBytes > MAX_INLINE_BLOB_BYTES || estimatedBytes > MAX_INLINE_BLOB_BYTES);

    if (isOversizedBlob) {
      return;
    }

    if (estimatedBytes > maxEntryBytes) {
      if (highlightedLines !== null) {
        const baseBytes = estimateEntryBytes(entry.content, null, entry.lines);
        if (baseBytes <= maxEntryBytes) {
          highlightedLines = null;
          highlightedComplete = false;
          estimatedBytes = baseBytes;
        } else {
          return;
        }
      } else {
        return;
      }
    }

    const fullEntry: CachedFileEntry = {
      cwd,
      path,
      stamp: entry.stamp,
      content: entry.content,
      lines: entry.lines,
      maxLineChars: entry.maxLineChars,
      highlightedLines,
      highlightedComplete,
      estimatedBytes,
    };

    this.entries.set(key, fullEntry);
    this.totalBytes += estimatedBytes;
    this.evict(key);
  }

  updateHighlightedLines(
    cwd: string,
    path: string,
    stamp: string | null,
    highlightedLines: string[] | null,
    complete: boolean,
  ): void {
    const key = makeCacheKey(cwd, path);
    const existing = this.entries.get(key);
    if (!existing || existing.stamp !== stamp) return;

    const newBytes = estimateEntryBytes(existing.content, highlightedLines, existing.lines);
    const maxEntryBytes = Math.floor(this.maxBytes * MAX_SINGLE_ENTRY_RATIO);

    if (newBytes > maxEntryBytes) {
      const baseBytes = estimateEntryBytes(existing.content, null, existing.lines);
      if (baseBytes > maxEntryBytes) {
        this.entries.delete(key);
        this.totalBytes -= existing.estimatedBytes;
        return;
      }

      this.totalBytes += baseBytes - existing.estimatedBytes;
      existing.highlightedLines = null;
      existing.highlightedComplete = false;
      existing.estimatedBytes = baseBytes;

      // Refresh recency and re-enforce total budget
      this.entries.delete(key);
      this.entries.set(key, existing);
      this.evict(key);
      return;
    }

    this.totalBytes += newBytes - existing.estimatedBytes;
    existing.highlightedLines = highlightedLines;
    existing.highlightedComplete = complete;
    existing.estimatedBytes = newBytes;

    // Refresh recency so older entries evict before the freshly highlighted one
    this.entries.delete(key);
    this.entries.set(key, existing);
    this.evict(key);
  }

  trimBackgroundHighlights(activeCwd?: string, activePath?: string | null): void {
    const activeKey =
      activeCwd && activePath ? makeCacheKey(activeCwd, activePath) : undefined;

    for (const [entryKey, entry] of this.entries) {
      if (entryKey === activeKey) continue;
      if (entry.highlightedLines !== null && isLargeEntry(entry)) {
        this.stripHighlights(entry);
      }
    }

    if (this.totalBytes > this.maxBytes) {
      for (const [entryKey, entry] of this.entries) {
        if (this.totalBytes <= this.maxBytes) break;
        if (entryKey === activeKey) continue;
        if (entry.highlightedLines !== null) {
          this.stripHighlights(entry);
        }
      }
    }
  }

  delete(cwd: string, path: string): void {
    const key = makeCacheKey(cwd, path);
    const existing = this.entries.get(key);
    if (!existing) return;
    this.entries.delete(key);
    this.totalBytes -= existing.estimatedBytes;
  }

  clearCwd(cwd: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.cwd === cwd) {
        this.entries.delete(key);
        this.totalBytes -= entry.estimatedBytes;
      }
    }
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  stats(): { count: number; bytes: number } {
    return { count: this.entries.size, bytes: this.totalBytes };
  }

  private stripHighlights(entry: CachedFileEntry): void {
    const baseBytes = estimateEntryBytes(entry.content, null, entry.lines);
    this.totalBytes += baseBytes - entry.estimatedBytes;
    entry.highlightedLines = null;
    entry.highlightedComplete = false;
    entry.estimatedBytes = baseBytes;
  }

  private evict(activeKey?: string): void {
    let largeHighlightedCount = 0;
    for (const entry of this.entries.values()) {
      if (entry.highlightedLines !== null && isLargeEntry(entry)) {
        largeHighlightedCount += 1;
      }
    }
    if (largeHighlightedCount > MAX_LARGE_HIGHLIGHTED_FILES) {
      for (const [entryKey, entry] of this.entries) {
        if (largeHighlightedCount <= MAX_LARGE_HIGHLIGHTED_FILES) break;
        if (entryKey === activeKey) continue;
        if (entry.highlightedLines !== null && isLargeEntry(entry)) {
          this.stripHighlights(entry);
          largeHighlightedCount -= 1;
        }
      }
    }

    if (this.totalBytes > this.maxBytes) {
      for (const [entryKey, entry] of this.entries) {
        if (this.totalBytes <= this.maxBytes) break;
        if (entryKey === activeKey) continue;
        if (entry.highlightedLines !== null) {
          this.stripHighlights(entry);
        }
      }
    }

    while (this.entries.size > this.maxFiles || this.totalBytes > this.maxBytes) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) {
        this.totalBytes -= oldest.estimatedBytes;
      }
    }
  }
}

export const fileViewerCache = new FileViewerCache();

export interface PreparedFileText {
  normalizedText: string;
  eol: "\r\n" | "\n";
  editableLines: string[];
}

const preparedTextCache = new WeakMap<WorkspaceFileContent, PreparedFileText>();
const paddedHighlightCache = new WeakMap<readonly string[], string[]>();

/**
 * Derive and cache LF-normalized text, line ending, and editable split lines per WorkspaceFileContent
 * instance so switching back to an editable file reuses the exact same `lines` array reference
 * (preserving `importIndexCache` hits and avoiding `split("\n")` allocations on switch).
 */
export function prepareCachedFileText(
  content: WorkspaceFileContent,
  cachedDisplayLines?: readonly string[],
): PreparedFileText {
  const existing = preparedTextCache.get(content);
  if (existing) return existing;
  const raw = content.content ?? "";
  const crlf = raw.indexOf("\r\n");
  const lf = raw.indexOf("\n");
  const eol: "\r\n" | "\n" = crlf >= 0 && lf === crlf + 1 ? "\r\n" : "\n";
  const normalizedText = raw.includes("\r") ? raw.replace(/\r\n?/g, "\n") : raw;
  let editableLines: string[];
  if (normalizedText.length === 0) {
    editableLines = [""];
  } else if (cachedDisplayLines && cachedDisplayLines.length > 0) {
    editableLines = normalizedText.endsWith("\n")
      ? [...cachedDisplayLines, ""]
      : (cachedDisplayLines as string[]);
  } else {
    editableLines = normalizedText.split("\n");
  }
  const prepared: PreparedFileText = { normalizedText, eol, editableLines };
  preparedTextCache.set(content, prepared);
  return prepared;
}

/**
 * Reuse cached complete syntax-highlighted lines even when switching between read-only/preview
 * (trailing newline trimmed -> N lines) and editable mode (trailing empty line -> N+1 lines).
 */
export function resolveCachedHighlightedLines(
  cached: CachedFileEntry | undefined,
  codeLines: readonly string[],
): string[] | null {
  if (!cached?.highlightedComplete || !cached.highlightedLines) return null;
  const hl = cached.highlightedLines;
  if (hl.length === codeLines.length) return hl;
  if (hl.length + 1 === codeLines.length && codeLines[codeLines.length - 1] === "") {
    let padded = paddedHighlightCache.get(hl);
    if (!padded) {
      padded = [...hl, ""];
      paddedHighlightCache.set(hl, padded);
    }
    return padded;
  }
  if (hl.length === codeLines.length + 1 && hl[hl.length - 1] === "") {
    return hl.slice(0, codeLines.length);
  }
  return null;
}

export interface FileViewCaret {
  start: number;
  end: number;
  backward?: boolean;
}

export interface FileViewState {
  scrollTop: number;
  scrollLeft: number;
  caret: FileViewCaret | null;
}

const DEFAULT_MAX_VIEW_STATES = 64;

/** Bounded LRU store preserving per-file horizontal/vertical scroll and caret position across tab switches. */
export class FileViewStateStore {
  private readonly maxEntries: number;
  private readonly states = new Map<string, FileViewState>();

  constructor(maxEntries = DEFAULT_MAX_VIEW_STATES) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  peek(key: string): FileViewState | undefined {
    return this.states.get(key);
  }

  get(key: string): FileViewState | undefined {
    const existing = this.states.get(key);
    if (!existing) return undefined;
    this.states.delete(key);
    this.states.set(key, existing);
    return existing;
  }

  set(key: string, patch: Partial<FileViewState>): void {
    const prev = this.states.get(key);
    const next: FileViewState = {
      scrollTop: patch.scrollTop !== undefined ? Math.max(0, patch.scrollTop) : (prev?.scrollTop ?? 0),
      scrollLeft: patch.scrollLeft !== undefined ? Math.max(0, patch.scrollLeft) : (prev?.scrollLeft ?? 0),
      caret: patch.caret !== undefined ? patch.caret : (prev?.caret ?? null),
    };
    this.states.delete(key);
    this.states.set(key, next);
    while (this.states.size > this.maxEntries) {
      const oldest = this.states.keys().next().value;
      if (oldest === undefined) break;
      this.states.delete(oldest);
    }
  }

  delete(key: string): void {
    this.states.delete(key);
  }

  clearMatching(predicate: (key: string) => boolean): void {
    for (const key of Array.from(this.states.keys())) {
      if (predicate(key)) this.states.delete(key);
    }
  }

  clear(): void {
    this.states.clear();
  }

  size(): number {
    return this.states.size;
  }
}

export const fileViewStateStore = new FileViewStateStore();
