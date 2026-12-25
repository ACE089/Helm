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

export function computeMaxLineChars(lines: readonly string[]): number {
  let max = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.length === 0 || line.length * 4 <= max) continue;
    let tabIdx = line.indexOf("\t");
    if (tabIdx === -1) {
      if (line.length > max) max = line.length;
      continue;
    }
    let tabs = 0;
    while (tabIdx !== -1) {
      tabs += 1;
      tabIdx = line.indexOf("\t", tabIdx + 1);
    }
    const width = line.length + tabs * 3;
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
