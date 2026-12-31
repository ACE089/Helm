import {
  attachmentsToUserImages,
  reindexAttachments,
  segmentsStructurallyEqual,
  type AttachmentItem,
  type DraftSegment,
} from "./composer-model";
import type { SideChatQuoteSnapshot } from "./input-history";
import type { UserImage } from "./types";

export type ComposerEditSource = "input" | "ime" | "paste" | "cut" | "structural";

export type ComposerCaretPosition =
  | { kind: "end" }
  | { kind: "text"; segmentIndex: number; charOffset: number }
  | { kind: "beforeSegment"; segmentIndex: number }
  | { kind: "afterSegment"; segmentIndex: number };

export interface ComposerUndoSnapshot {
  segments: DraftSegment[];
  attachments: AttachmentItem[];
  caret: ComposerCaretPosition;
}

export interface SideChatUndoSnapshot {
  draft: string;
  attachments: AttachmentItem[];
  quotes: SideChatQuoteSnapshot[];
  selectionStart: number;
  selectionEnd: number;
}

export interface UndoRecordOptions {
  source?: ComposerEditSource;
  forceBreak?: boolean;
  now?: number;
}

interface SmartHistoryEntry<T> {
  snapshot: T;
  projection: string;
  attachmentsSig: string;
  timestamp: number;
  mode: "baseline" | "insert" | "delete" | "atomic";
  source: ComposerEditSource | "baseline";
  editStart: number;
  editEnd: number;
  runChars: number;
  closedAfterBoundary: boolean;
  endedWithWhitespace: boolean;
}

export interface SmartUndoAdapter<T> {
  clone: (snapshot: T) => T;
  isEqual: (a: T, b: T) => boolean;
  isCaretEqual: (a: T, b: T) => boolean;
  projectText: (snapshot: T) => string;
  projectAttachmentsSig: (snapshot: T) => string;
}

const MAX_UNDO_ENTRIES = 120;
const MAX_TRACKED_HISTORIES = 64;
const MAX_HYDRATED_ATTACHMENT_CACHE = 128;
const TYPING_PAUSE_MS = 700;
const SINGLE_CHAR_IME_PAUSE_MS = 500;
const MAX_INSERT_COALESCE_CHARS = 24;
const MAX_SINGLE_CHAR_IME_COALESCE = 6;
const MAX_DELETE_COALESCE_CHARS = 16;

const CHIP_SENTINEL_MENTION = "\uE001";
const CHIP_SENTINEL_QUOTE = "\uE002";
const CHIP_SENTINEL_PASTE = "\uE003";
const CHIP_SENTINEL_CODE_REF = "\uE004";

const HORIZONTAL_PUNCTUATION_RE = /^[,.!?;:，。！？；：、]+$/;
const HORIZONTAL_SPACE_RE = /^[ \t]+$/;

const CLAUSE_BOUNDARY_CHARS = new Set([
  "\n",
  ",",
  ".",
  "!",
  "?",
  ";",
  ":",
  "，",
  "。",
  "！",
  "？",
  "；",
  "：",
  "、",
]);

function isHorizontalWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t";
}

function isClauseBoundaryChar(ch: string): boolean {
  return CLAUSE_BOUNDARY_CHARS.has(ch);
}

function containsChipSentinel(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xe001 && code <= 0xe004) return true;
  }
  return false;
}

function countCodePoints(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

function lastCodePoint(text: string): string {
  let last = "";
  for (const ch of text) last = ch;
  return last;
}

function hasInternalClauseTransition(text: string): boolean {
  const chars = Array.from(text);
  for (let i = 0; i < chars.length - 1; i += 1) {
    if (isClauseBoundaryChar(chars[i]) && !isClauseBoundaryChar(chars[i + 1])) {
      return true;
    }
  }
  return false;
}

interface TextDiffSpan {
  prefixLen: number;
  removed: string;
  inserted: string;
}

function diffTextSpan(prev: string, next: string): TextDiffSpan {
  const minLen = Math.min(prev.length, next.length);
  let prefixLen = 0;
  while (prefixLen < minLen && prev.charCodeAt(prefixLen) === next.charCodeAt(prefixLen)) {
    prefixLen += 1;
  }
  // Avoid splitting surrogate pairs at prefix boundary.
  if (
    prefixLen > 0 &&
    prev.charCodeAt(prefixLen - 1) >= 0xd800 &&
    prev.charCodeAt(prefixLen - 1) <= 0xdbff
  ) {
    prefixLen -= 1;
  }

  let prevEnd = prev.length;
  let nextEnd = next.length;
  while (
    prevEnd > prefixLen &&
    nextEnd > prefixLen &&
    prev.charCodeAt(prevEnd - 1) === next.charCodeAt(nextEnd - 1)
  ) {
    prevEnd -= 1;
    nextEnd -= 1;
  }
  if (
    prevEnd < prev.length &&
    prev.charCodeAt(prevEnd) >= 0xdc00 &&
    prev.charCodeAt(prevEnd) <= 0xdfff
  ) {
    prevEnd += 1;
    nextEnd += 1;
  }

  return {
    prefixLen,
    removed: prev.slice(prefixLen, prevEnd),
    inserted: next.slice(prefixLen, nextEnd),
  };
}

export class SmartUndoHistory<T> {
  private readonly adapter: SmartUndoAdapter<T>;
  private entries: SmartHistoryEntry<T>[] = [];
  private index = -1;
  private armedArrowDownRedo = false;

  constructor(adapter: SmartUndoAdapter<T>, initial?: T) {
    this.adapter = adapter;
    if (initial !== undefined) {
      this.reset(initial);
    }
  }

  reset(initial: T): void {
    const cloned = this.adapter.clone(initial);
    const projection = this.adapter.projectText(cloned);
    this.entries = [
      {
        snapshot: cloned,
        projection,
        attachmentsSig: this.adapter.projectAttachmentsSig(cloned),
        timestamp: 0,
        mode: "baseline",
        source: "baseline",
        editStart: projection.length,
        editEnd: projection.length,
        runChars: 0,
        closedAfterBoundary: true,
        endedWithWhitespace: false,
      },
    ];
    this.index = 0;
    this.armedArrowDownRedo = false;
  }

  isInitialized(): boolean {
    return this.index >= 0 && this.entries.length > 0;
  }

  current(): T | null {
    if (this.index < 0 || this.index >= this.entries.length) return null;
    return this.adapter.clone(this.entries[this.index].snapshot);
  }

  canUndo(): boolean {
    return this.index > 0;
  }

  canRedo(): boolean {
    return this.index >= 0 && this.index < this.entries.length - 1;
  }

  canRedoOnArrowDown(): boolean {
    return this.armedArrowDownRedo && this.canRedo();
  }

  disarmArrowDownRedo(): void {
    this.armedArrowDownRedo = false;
  }

  /**
   * Synchronize baseline or caret when no user edit occurred, or adopt an
   * externally hydrated/restored initial state without adding a spurious undo step.
   */
  syncCaret(snapshot: T): void {
    if (!this.isInitialized()) {
      this.reset(snapshot);
      return;
    }
    const cur = this.entries[this.index];
    if (this.adapter.isEqual(cur.snapshot, snapshot)) {
      if (!this.adapter.isCaretEqual(cur.snapshot, snapshot)) {
        cur.snapshot = this.adapter.clone(snapshot);
      }
    }
  }

  record(snapshot: T, options?: UndoRecordOptions): void {
    if (!this.isInitialized()) {
      this.reset(snapshot);
      return;
    }

    const now = options?.now ?? Date.now();
    const source: ComposerEditSource = options?.source ?? "input";
    const forceBreak = Boolean(options?.forceBreak);
    const cur = this.entries[this.index];

    if (this.adapter.isEqual(cur.snapshot, snapshot)) {
      if (!this.adapter.isCaretEqual(cur.snapshot, snapshot)) {
        cur.snapshot = this.adapter.clone(snapshot);
      }
      return;
    }

    // Any real content mutation branches history and disarms ArrowDown-redo.
    if (this.index < this.entries.length - 1) {
      this.entries.splice(this.index + 1);
    }
    this.armedArrowDownRedo = false;

    const cloned = this.adapter.clone(snapshot);
    const nextProj = this.adapter.projectText(cloned);
    const nextAttSig = this.adapter.projectAttachmentsSig(cloned);
    const diff = diffTextSpan(cur.projection, nextProj);

    const hasStructuralChange =
      forceBreak ||
      source === "paste" ||
      source === "cut" ||
      source === "structural" ||
      cur.attachmentsSig !== nextAttSig ||
      containsChipSentinel(diff.removed) ||
      containsChipSentinel(diff.inserted);

    if (hasStructuralChange || (diff.removed.length > 0 && diff.inserted.length > 0)) {
      this.pushEntry({
        snapshot: cloned,
        projection: nextProj,
        attachmentsSig: nextAttSig,
        timestamp: now,
        mode: "atomic",
        source,
        editStart: diff.prefixLen,
        editEnd: diff.prefixLen + diff.inserted.length,
        runChars: countCodePoints(diff.inserted) || countCodePoints(diff.removed),
        closedAfterBoundary: true,
        endedWithWhitespace: false,
      });
      return;
    }

    // Pure insertion
    if (diff.inserted.length > 0) {
      const insertedPoints = countCodePoints(diff.inserted);
      const lastCh = lastCodePoint(diff.inserted);
      const endsAtClause = isClauseBoundaryChar(lastCh);
      const endsAtSpace = isHorizontalWhitespace(lastCh);
      const onlySpaces = HORIZONTAL_SPACE_RE.test(diff.inserted);
      const onlyHorizPunct = HORIZONTAL_PUNCTUATION_RE.test(diff.inserted);

      let shouldCoalesce = false;
      let nextClosedAfterBoundary = endsAtClause || (source === "ime" && insertedPoints >= 2);

      if (
        this.index > 0 &&
        cur.mode === "insert" &&
        diff.prefixLen === cur.editEnd &&
        now - cur.timestamp <= TYPING_PAUSE_MS
      ) {
        if (onlyHorizPunct && insertedPoints <= 2 && !cur.endedWithWhitespace) {
          shouldCoalesce = true;
          nextClosedAfterBoundary = true;
        } else if (onlySpaces && insertedPoints <= 4) {
          shouldCoalesce = true;
          nextClosedAfterBoundary = cur.closedAfterBoundary;
        } else if (!cur.closedAfterBoundary && !hasInternalClauseTransition(diff.inserted)) {
          if (source === "ime") {
            // Multi-character IME phrase commits are distinct undo checkpoints;
            // rapid single-character commits coalesce briefly into compact chunks.
            if (
              cur.source === "ime" &&
              insertedPoints === 1 &&
              now - cur.timestamp <= SINGLE_CHAR_IME_PAUSE_MS &&
              cur.runChars + 1 <= MAX_SINGLE_CHAR_IME_COALESCE &&
              !cur.endedWithWhitespace
            ) {
              shouldCoalesce = true;
            }
          } else if (
            cur.source === "input" &&
            insertedPoints <= 4 &&
            cur.runChars + insertedPoints <= MAX_INSERT_COALESCE_CHARS &&
            !cur.endedWithWhitespace
          ) {
            shouldCoalesce = true;
          }
        }
      }

      if (shouldCoalesce) {
        cur.snapshot = cloned;
        cur.projection = nextProj;
        cur.attachmentsSig = nextAttSig;
        cur.timestamp = now;
        cur.editEnd = diff.prefixLen + diff.inserted.length;
        cur.runChars += insertedPoints;
        cur.closedAfterBoundary = nextClosedAfterBoundary;
        cur.endedWithWhitespace = endsAtSpace;
        return;
      }

      this.pushEntry({
        snapshot: cloned,
        projection: nextProj,
        attachmentsSig: nextAttSig,
        timestamp: now,
        mode: "insert",
        source,
        editStart: diff.prefixLen,
        editEnd: diff.prefixLen + diff.inserted.length,
        runChars: insertedPoints,
        closedAfterBoundary: nextClosedAfterBoundary,
        endedWithWhitespace: endsAtSpace,
      });
      return;
    }

    // Pure deletion
    const removedPoints = countCodePoints(diff.removed);
    const removedChars = Array.from(diff.removed);
    const removedClause = removedChars.some((ch) => isClauseBoundaryChar(ch));
    const removedSpace = removedChars.some((ch) => isHorizontalWhitespace(ch));
    const canCoalesceDelete =
      this.index > 0 &&
      cur.mode === "delete" &&
      !cur.closedAfterBoundary &&
      removedPoints === 1 &&
      now - cur.timestamp <= TYPING_PAUSE_MS &&
      cur.runChars + 1 <= MAX_DELETE_COALESCE_CHARS &&
      (diff.prefixLen + diff.removed.length === cur.editStart || diff.prefixLen === cur.editStart);

    if (canCoalesceDelete) {
      cur.snapshot = cloned;
      cur.projection = nextProj;
      cur.attachmentsSig = nextAttSig;
      cur.timestamp = now;
      cur.editStart = diff.prefixLen;
      cur.editEnd = diff.prefixLen;
      cur.runChars += removedPoints;
      cur.closedAfterBoundary = removedClause || removedSpace;
      return;
    }

    this.pushEntry({
      snapshot: cloned,
      projection: nextProj,
      attachmentsSig: nextAttSig,
      timestamp: now,
      mode: removedPoints === 1 ? "delete" : "atomic",
      source,
      editStart: diff.prefixLen,
      editEnd: diff.prefixLen,
      runChars: removedPoints,
      closedAfterBoundary: removedPoints > 1 || removedClause,
      endedWithWhitespace: false,
    });
  }

  undo(): T | null {
    if (!this.canUndo()) return null;
    this.index -= 1;
    this.armedArrowDownRedo = true;
    return this.current();
  }

  redo(): T | null {
    if (!this.canRedo()) return null;
    this.index += 1;
    if (!this.canRedo()) {
      this.armedArrowDownRedo = false;
    }
    return this.current();
  }

  redoFromArrowDown(): T | null {
    if (!this.canRedoOnArrowDown()) return null;
    this.index += 1;
    this.armedArrowDownRedo = this.canRedo();
    return this.current();
  }

  cloneStack(): SmartUndoHistory<T> {
    const copy = new SmartUndoHistory<T>(this.adapter);
    copy.entries = this.entries.map((entry) => ({
      ...entry,
      snapshot: this.adapter.clone(entry.snapshot),
    }));
    copy.index = this.index;
    copy.armedArrowDownRedo = this.armedArrowDownRedo;
    return copy;
  }

  private pushEntry(entry: SmartHistoryEntry<T>): void {
    this.entries.push(entry);
    if (this.entries.length > MAX_UNDO_ENTRIES) {
      const overflow = this.entries.length - MAX_UNDO_ENTRIES;
      this.entries.splice(0, overflow);
    }
    this.index = this.entries.length - 1;
  }
}

function cloneComposerCaret(caret: ComposerCaretPosition): ComposerCaretPosition {
  return { ...caret };
}

function caretPositionsEqual(a: ComposerCaretPosition, b: ComposerCaretPosition): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "end") return true;
  if (a.kind === "text" && b.kind === "text") {
    return a.segmentIndex === b.segmentIndex && a.charOffset === b.charOffset;
  }
  if (
    (a.kind === "beforeSegment" && b.kind === "beforeSegment") ||
    (a.kind === "afterSegment" && b.kind === "afterSegment")
  ) {
    return a.segmentIndex === b.segmentIndex;
  }
  return false;
}

function attachmentsEqualByIdentity(
  a: readonly AttachmentItem[],
  b: readonly AttachmentItem[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].id !== b[i].id ||
      a[i].index !== b[i].index ||
      a[i].path !== b[i].path ||
      a[i].name !== b[i].name
    ) {
      return false;
    }
  }
  return true;
}

function projectSegmentsForUndo(segments: readonly DraftSegment[]): string {
  let out = "";
  for (const seg of segments) {
    if (seg.type === "text") {
      out += seg.text;
    } else if (seg.type === "mention") {
      out += `${CHIP_SENTINEL_MENTION}[${seg.attachmentId}]`;
    } else if (seg.type === "quote") {
      out += `${CHIP_SENTINEL_QUOTE}[${seg.id}:${seg.text.length}]`;
    } else if (seg.type === "codeRef") {
      out += `${CHIP_SENTINEL_CODE_REF}[${seg.id}:${seg.path}:${seg.startLine}-${seg.endLine}]`;
    } else {
      out += `${CHIP_SENTINEL_PASTE}[${seg.id}:${seg.text.length}]`;
    }
  }
  return out;
}

export const composerUndoAdapter: SmartUndoAdapter<ComposerUndoSnapshot> = {
  clone: (snap) => ({
    segments: snap.segments.map((seg) => ({ ...seg })),
    attachments: snap.attachments.slice(),
    caret: cloneComposerCaret(snap.caret),
  }),
  isEqual: (a, b) =>
    segmentsStructurallyEqual(a.segments, b.segments) &&
    attachmentsEqualByIdentity(a.attachments, b.attachments),
  isCaretEqual: (a, b) => caretPositionsEqual(a.caret, b.caret),
  projectText: (snap) => projectSegmentsForUndo(snap.segments),
  projectAttachmentsSig: (snap) => snap.attachments.map((att) => att.id).join(","),
};

function quotesEqual(
  a: readonly SideChatQuoteSnapshot[],
  b: readonly SideChatQuoteSnapshot[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].id !== b[i].id || a[i].text !== b[i].text) return false;
  }
  return true;
}

export const sideChatUndoAdapter: SmartUndoAdapter<SideChatUndoSnapshot> = {
  clone: (snap) => ({
    draft: snap.draft,
    attachments: snap.attachments.slice(),
    quotes: snap.quotes.map((q) => ({ ...q })),
    selectionStart: snap.selectionStart,
    selectionEnd: snap.selectionEnd,
  }),
  isEqual: (a, b) =>
    a.draft === b.draft &&
    attachmentsEqualByIdentity(a.attachments, b.attachments) &&
    quotesEqual(a.quotes, b.quotes),
  isCaretEqual: (a, b) =>
    a.selectionStart === b.selectionStart && a.selectionEnd === b.selectionEnd,
  projectText: (snap) => snap.draft,
  projectAttachmentsSig: (snap) =>
    `${snap.attachments.map((att) => att.id).join(",")}|${snap.quotes.map((q) => q.id).join(",")}`,
};

export function createComposerUndoHistory(
  initial?: ComposerUndoSnapshot,
): SmartUndoHistory<ComposerUndoSnapshot> {
  return new SmartUndoHistory(composerUndoAdapter, initial);
}

export function createSideChatUndoHistory(
  initial?: SideChatUndoSnapshot,
): SmartUndoHistory<SideChatUndoSnapshot> {
  return new SmartUndoHistory(sideChatUndoAdapter, initial);
}

const hydratedAttachmentCache = new Map<string, AttachmentItem>();

export function rememberHydratedAttachments(items: readonly AttachmentItem[]): void {
  for (const item of items) {
    if (!item.id) continue;
    const prev = hydratedAttachmentCache.get(item.id);
    const merged: AttachmentItem = prev
      ? {
          ...prev,
          ...item,
          size: item.size ?? prev.size,
          mediaType: item.mediaType ?? prev.mediaType,
          data: item.data ?? prev.data,
          previewUrl: item.previewUrl ?? prev.previewUrl,
        }
      : { ...item };
    if (hydratedAttachmentCache.has(item.id)) {
      hydratedAttachmentCache.delete(item.id);
    } else if (hydratedAttachmentCache.size >= MAX_HYDRATED_ATTACHMENT_CACHE) {
      const oldest = hydratedAttachmentCache.keys().next().value;
      if (oldest !== undefined) hydratedAttachmentCache.delete(oldest);
    }
    hydratedAttachmentCache.set(item.id, merged);
  }
}

export function clearHydratedAttachmentCacheForTest(): void {
  hydratedAttachmentCache.clear();
}

/**
 * Merge latest hydrated metadata (image base64 data, video previewUrl, file size)
 * into restored undo/redo attachment items so async hydration completed after a
 * snapshot was recorded is never lost on undo/redo.
 */
export function mergeHydratedAttachments(
  restored: readonly AttachmentItem[],
  knownSources: readonly (readonly AttachmentItem[])[],
): { attachments: AttachmentItem[]; images: UserImage[] } {
  for (const list of knownSources) {
    rememberHydratedAttachments(list);
  }

  const attachments = reindexAttachments(
    restored.map((att) => {
      const hydrated = hydratedAttachmentCache.get(att.id);
      return {
        ...att,
        ...(hydrated?.size !== undefined ? { size: hydrated.size } : {}),
        ...(hydrated?.mediaType ? { mediaType: hydrated.mediaType } : {}),
        ...(hydrated?.data ? { data: hydrated.data } : {}),
        ...(hydrated?.previewUrl ? { previewUrl: hydrated.previewUrl } : {}),
      };
    }),
  );
  return {
    attachments,
    images: attachmentsToUserImages(attachments),
  };
}

export function sideChatUndoKey(tabId: string, threadId: string): string {
  return `${tabId}::${threadId}`;
}

interface TabUndoEntry<T> {
  active: SmartUndoHistory<T>;
  savedDraftStack: SmartUndoHistory<T> | null;
}

class KeyedUndoRegistry<T> {
  private readonly map = new Map<string, TabUndoEntry<T>>();
  private readonly adapter: SmartUndoAdapter<T>;

  constructor(adapter: SmartUndoAdapter<T>) {
    this.adapter = adapter;
  }

  get(key: string, initial: T): SmartUndoHistory<T> {
    const existing = this.map.get(key);
    if (existing) {
      this.map.delete(key);
      this.map.set(key, existing);
      return existing.active;
    }
    const created = new SmartUndoHistory(this.adapter, initial);
    this.evictIfNeeded();
    this.map.set(key, { active: created, savedDraftStack: null });
    return created;
  }

  reset(key: string, initial: T): SmartUndoHistory<T> {
    const created = new SmartUndoHistory(this.adapter, initial);
    this.map.delete(key);
    this.evictIfNeeded();
    this.map.set(key, { active: created, savedDraftStack: null });
    return created;
  }

  /**
   * Stash the unsent draft's undo history while browsing prompt history with Up/Down,
   * giving the viewed history item its own isolated undo baseline, and restore the
   * unsent draft's full undo/redo stack once the user returns to their draft.
   */
  onHistoryStep(
    key: string,
    nextSnapshot: T,
    enteringOrRemainingInHistory: boolean,
    wasAlreadyInHistory = false,
  ): SmartUndoHistory<T> {
    const existing = this.map.get(key);
    if (enteringOrRemainingInHistory) {
      const savedDraftStack = existing
        ? wasAlreadyInHistory
          ? existing.savedDraftStack ?? existing.active.cloneStack()
          : existing.active.cloneStack()
        : null;
      const viewedHistoryStack = new SmartUndoHistory(this.adapter, nextSnapshot);
      this.map.delete(key);
      this.evictIfNeeded();
      this.map.set(key, { active: viewedHistoryStack, savedDraftStack });
      return viewedHistoryStack;
    }

    if (existing?.savedDraftStack) {
      const restoredStack = existing.savedDraftStack;
      const restoredCurrent = restoredStack.current();
      if (restoredCurrent && this.adapter.isEqual(restoredCurrent, nextSnapshot)) {
        restoredStack.disarmArrowDownRedo();
        restoredStack.syncCaret(nextSnapshot);
        this.map.delete(key);
        this.map.set(key, { active: restoredStack, savedDraftStack: null });
        return restoredStack;
      }
    }

    return this.reset(key, nextSnapshot);
  }

  hasSavedDraftStack(key: string): boolean {
    return Boolean(this.map.get(key)?.savedDraftStack);
  }

  delete(key: string): void {
    this.map.delete(key);
  }

  deleteByPrefix(prefix: string): void {
    for (const key of Array.from(this.map.keys())) {
      if (key.startsWith(prefix)) {
        this.map.delete(key);
      }
    }
  }

  clearForTest(): void {
    this.map.clear();
  }

  private evictIfNeeded(): void {
    while (this.map.size >= MAX_TRACKED_HISTORIES) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }
}

export const mainComposerUndoRegistry = new KeyedUndoRegistry(composerUndoAdapter);
export const sideChatUndoRegistry = new KeyedUndoRegistry(sideChatUndoAdapter);
