import type { SideChatQuote } from "./app-store";
import type { RemoteSessionMeta } from "./cloud/types";
import type { AttachmentItem, AttachmentKind, DraftSegment } from "./chat/composer-model";
import { isHarnessId, type HarnessId } from "./harness";

export const DRAFTS_STORAGE_KEY = "helm.drafts.v1";
export const WORKSPACE_STATE_STORAGE_KEY = "helm.workspace-state.v1";
export const DRAFTS_SCHEMA_VERSION = 1 as const;
export const WORKSPACE_STATE_SCHEMA_VERSION = 1 as const;

export const DEFAULT_DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const DEFAULT_WORKSPACE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const MAX_DRAFTS_BYTES = 512 * 1024;
export const MAX_WORKSPACE_STATE_BYTES = 256 * 1024;

const MAX_DRAFT_TEXT_CHARS = 64 * 1024;
const MAX_QUOTE_TEXT_CHARS = 16 * 1024;
const MAX_COMMIT_MESSAGE_CHARS = 16 * 1024;
const MAX_SEGMENTS = 200;
const MAX_ATTACHMENTS = 50;
const MAX_QUOTES = 50;
const MAX_TITLE_CHARS = 240;
const MAX_OPEN_TABS = 40;
const MAX_FILE_TABS_PER_SESSION = 24;
const MAX_WORKBENCH_SESSIONS = 40;

const VALID_ATTACHMENT_KINDS = new Set<AttachmentKind>(["image", "video", "code", "doc", "file"]);

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface PersistenceOptions {
  storage?: StorageLike | null;
  now?: number;
  ttlMs?: number;
  maxBytes?: number;
}

export interface PersistedAttachment {
  id: string;
  kind: AttachmentKind;
  index: number;
  name: string;
  path: string;
  size?: number;
  mediaType?: string;
}

export interface PersistedMainDraft {
  draft: string;
  segments: DraftSegment[];
  attachments: PersistedAttachment[];
  droppedEphemeralCount?: number;
  updatedAtMs: number;
}

export interface PersistedSideChatDraft {
  draft: string;
  quotes: SideChatQuote[];
  updatedAtMs: number;
}

export interface PersistedCommitDraft {
  message: string;
  updatedAtMs: number;
}

export interface DraftStoreState {
  version: typeof DRAFTS_SCHEMA_VERSION;
  main: Record<string, PersistedMainDraft>;
  side: Record<string, PersistedSideChatDraft>;
  commit: Record<string, PersistedCommitDraft>;
}

export interface PersistedSessionRef {
  harness: HarnessId;
  sessionId: string;
  cwd: string;
  title?: string;
}

export interface PersistedOpenFileTab {
  path: string;
  line?: number;
  endLine?: number;
  scrollTop?: number;
  selectionStartLine?: number;
  selectionEndLine?: number;
  selectionText?: string;
  selectionStartOffset?: number;
  selectionEndOffset?: number;
}

export interface PersistedSessionWorkspace {
  rightPanelOpen: boolean;
  rightPanelWidth?: number;
  activeWorkbenchTabKey?: string;
  fileTabs: PersistedOpenFileTab[];
  chatScrollTop?: number;
  chatAnchor?: { index: number; offset: number };
  chatAtBottom?: boolean;
  updatedAtMs: number;
}

export interface PersistedWorkspaceState {
  version: typeof WORKSPACE_STATE_SCHEMA_VERSION;
  activeSession?: PersistedSessionRef;
  welcomeCwd?: string;
  openTabs: PersistedSessionRef[];
  sessions: Record<string, PersistedSessionWorkspace>;
  updatedAtMs: number;
}

export interface DebouncedSaver {
  schedule(fn: () => void): void;
  flush(): void;
  cancel(): void;
  hasPending(): boolean;
}

const pendingFlushers = new Set<() => void>();

export function registerPendingFlush(flusher: () => void): () => void {
  pendingFlushers.add(flusher);
  return () => {
    pendingFlushers.delete(flusher);
  };
}

export function flushPendingPersistence(): void {
  for (const flusher of Array.from(pendingFlushers)) {
    try {
      flusher();
    } catch {
      // Never let a persistence flush interrupt lifecycle teardown.
    }
  }
}

export function createDebouncedSaver(delayMs = 300): DebouncedSaver {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pendingFn: (() => void) | null = null;
  let unregister: (() => void) | null = null;

  const clearRegistration = () => {
    if (unregister) {
      unregister();
      unregister = null;
    }
  };

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const flush = () => {
    clearTimer();
    const fn = pendingFn;
    pendingFn = null;
    clearRegistration();
    if (fn) fn();
  };

  const cancel = () => {
    clearTimer();
    pendingFn = null;
    clearRegistration();
  };

  const schedule = (fn: () => void) => {
    pendingFn = fn;
    if (!unregister) {
      unregister = registerPendingFlush(flush);
    }
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      const run = pendingFn;
      pendingFn = null;
      clearRegistration();
      if (run) run();
    }, delayMs);
  };

  return {
    schedule,
    flush,
    cancel,
    hasPending: () => pendingFn !== null,
  };
}

/**
 * Bind page lifecycle listeners so debounced drafts and layout state flush before exit/hide.
 * Returns an unsubscribe callback.
 */
export function bindPersistenceFlushListeners(targetWindow?: Window, targetDocument?: Document): () => void {
  const win = targetWindow ?? (typeof window !== "undefined" ? window : undefined);
  const doc = targetDocument ?? (typeof document !== "undefined" ? document : undefined);
  const onFlush = () => flushPendingPersistence();
  const onVisibilityChange = () => {
    if (doc?.visibilityState === "hidden") {
      flushPendingPersistence();
    }
  };
  win?.addEventListener("beforeunload", onFlush);
  win?.addEventListener("pagehide", onFlush);
  doc?.addEventListener("visibilitychange", onVisibilityChange);
  return () => {
    win?.removeEventListener("beforeunload", onFlush);
    win?.removeEventListener("pagehide", onFlush);
    doc?.removeEventListener("visibilitychange", onVisibilityChange);
  };
}

function defaultStorage(): StorageLike | null {
  try {
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

function resolveStorage(opts?: PersistenceOptions): StorageLike | null {
  if (opts && "storage" in opts) return opts.storage ?? null;
  return defaultStorage();
}

function utf8ByteLength(value: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(value).byteLength;
  }
  return value.length * 3;
}

function isQuotaError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const candidate = err as { name?: unknown; code?: unknown };
  return (
    candidate.name === "QuotaExceededError" ||
    candidate.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
    candidate.code === 22 ||
    candidate.code === 1014
  );
}

function clampString(value: unknown, maxChars: number): string | null {
  if (typeof value !== "string") return null;
  return value.length > maxChars ? value.slice(0, maxChars) : value;
}

function finiteNonNegative(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return value;
}

function positiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) return undefined;
  return value;
}

function validTimestamp(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function normalizeCwd(cwd: string): string {
  const normalized = cwd.replaceAll("\\", "/").trim();
  if (normalized.length > 1) return normalized.replace(/\/+$/, "");
  return normalized;
}

export interface RemoteScopeRef {
  hostId?: string | null;
  workspaceCopyId?: string | null;
}

function remoteScopePrefix(remote?: RemoteScopeRef | RemoteSessionMeta | null): string {
  if (!remote?.hostId) return "";
  const host = remote.hostId.trim();
  const copy = remote.workspaceCopyId?.trim();
  return copy ? `remote:${host}:${copy}:` : `remote:${host}:`;
}

export function draftSessionKey(
  harness: HarnessId,
  sessionId: string,
  remote?: RemoteScopeRef | RemoteSessionMeta | null,
): string {
  return `${remoteScopePrefix(remote)}${harness}:${sessionId.trim()}`;
}

export function draftWelcomeKey(
  cwd: string,
  remote?: RemoteScopeRef | RemoteSessionMeta | null,
): string {
  return `${remoteScopePrefix(remote)}welcome:${normalizeCwd(cwd)}`;
}

export function sideChatDraftKey(sessionKey: string, threadId: string): string {
  return `${sessionKey}\n${threadId.trim()}`;
}

export function commitDraftKey(
  cwd: string,
  repoRelPath: string,
  remote?: RemoteScopeRef | RemoteSessionMeta | null,
): string {
  const repo = repoRelPath.trim() || ".";
  return `${remoteScopePrefix(remote)}${normalizeCwd(cwd)}\n${repo}`;
}

function emptyDraftStore(): DraftStoreState {
  return {
    version: DRAFTS_SCHEMA_VERSION,
    main: {},
    side: {},
    commit: {},
  };
}

function emptyWorkspaceState(now: number): PersistedWorkspaceState {
  return {
    version: WORKSPACE_STATE_SCHEMA_VERSION,
    openTabs: [],
    sessions: {},
    updatedAtMs: now,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Strip inline base64 data / preview URLs and drop clipboard-only images without a disk path.
 */
export function sanitizeAttachmentsForPersistence(
  attachments: readonly AttachmentItem[],
): { persisted: PersistedAttachment[]; droppedEphemeralCount: number; keptIds: Set<string> } {
  const persisted: PersistedAttachment[] = [];
  const keptIds = new Set<string>();
  let droppedEphemeralCount = 0;

  for (const att of attachments) {
    if (!att || typeof att.id !== "string" || !att.id || !VALID_ATTACHMENT_KINDS.has(att.kind)) {
      continue;
    }
    const path = typeof att.path === "string" ? att.path.trim() : "";
    if (!path) {
      droppedEphemeralCount += 1;
      continue;
    }
    if (persisted.length >= MAX_ATTACHMENTS) break;
    const item: PersistedAttachment = {
      id: att.id,
      kind: att.kind,
      index: positiveInt(att.index) ?? persisted.length + 1,
      name: clampString(att.name, 512) ?? path.split("/").pop() ?? "file",
      path: clampString(path, 4096) ?? path,
    };
    const size = finiteNonNegative(att.size);
    if (size !== undefined) item.size = size;
    if (typeof att.mediaType === "string" && att.mediaType.trim()) {
      item.mediaType = clampString(att.mediaType.trim(), 128) ?? undefined;
    }
    persisted.push(item);
    keptIds.add(item.id);
  }

  return { persisted, droppedEphemeralCount, keptIds };
}

export function rehydratePersistedAttachments(
  persisted: readonly PersistedAttachment[],
): AttachmentItem[] {
  return persisted.map((att) => ({
    id: att.id,
    kind: att.kind,
    index: att.index,
    name: att.name,
    path: att.path,
    ...(att.size !== undefined ? { size: att.size } : {}),
    ...(att.mediaType ? { mediaType: att.mediaType } : {}),
  }));
}

function sanitizeSegments(
  rawSegments: unknown,
  keptAttachmentIds?: Set<string>,
): DraftSegment[] {
  if (!Array.isArray(rawSegments)) return [];
  const result: DraftSegment[] = [];
  for (const entry of rawSegments) {
    if (result.length >= MAX_SEGMENTS || !isRecord(entry)) continue;
    if (entry.type === "text") {
      const text = clampString(entry.text, MAX_DRAFT_TEXT_CHARS);
      if (text !== null && text.length > 0) {
        result.push({ type: "text", text });
      }
    } else if (entry.type === "quote") {
      const id = clampString(entry.id, 128);
      const text = clampString(entry.text, MAX_QUOTE_TEXT_CHARS);
      if (id && text !== null) {
        result.push({ type: "quote", id, text });
      }
    } else if (entry.type === "paste") {
      const id = clampString(entry.id, 128);
      const text = clampString(entry.text, MAX_DRAFT_TEXT_CHARS);
      if (id && text !== null && text.length > 0) {
        result.push({ type: "paste", id, text });
      }
    } else if (entry.type === "mention") {
      const attachmentId = clampString(entry.attachmentId, 128);
      const label = clampString(entry.label, 256);
      const kind = entry.kind;
      if (
        !attachmentId ||
        !label ||
        typeof kind !== "string" ||
        !VALID_ATTACHMENT_KINDS.has(kind as AttachmentKind)
      ) {
        continue;
      }
      if (keptAttachmentIds && !keptAttachmentIds.has(attachmentId)) {
        continue;
      }
      const path = typeof entry.path === "string" ? clampString(entry.path.trim(), 4096) ?? undefined : undefined;
      result.push({
        type: "mention",
        attachmentId,
        label,
        kind: kind as AttachmentKind,
        ...(path ? { path } : {}),
      });
    }
  }
  return result;
}

function sanitizePersistedAttachment(raw: unknown): PersistedAttachment | null {
  if (!isRecord(raw)) return null;
  const id = clampString(raw.id, 128);
  const path = typeof raw.path === "string" ? clampString(raw.path.trim(), 4096) : null;
  const kind = raw.kind;
  if (
    !id ||
    !path ||
    typeof kind !== "string" ||
    !VALID_ATTACHMENT_KINDS.has(kind as AttachmentKind)
  ) {
    return null;
  }
  const name = clampString(raw.name, 512) ?? path.split("/").pop() ?? "file";
  const index = positiveInt(raw.index) ?? 1;
  const size = finiteNonNegative(raw.size);
  const mediaType =
    typeof raw.mediaType === "string" && raw.mediaType.trim()
      ? clampString(raw.mediaType.trim(), 128) ?? undefined
      : undefined;
  return {
    id,
    kind: kind as AttachmentKind,
    index,
    name,
    path,
    ...(size !== undefined ? { size } : {}),
    ...(mediaType ? { mediaType } : {}),
  };
}

function sanitizeMainDraft(raw: unknown): PersistedMainDraft | null {
  if (!isRecord(raw)) return null;
  const updatedAtMs = validTimestamp(raw.updatedAtMs);
  const draft = clampString(raw.draft, MAX_DRAFT_TEXT_CHARS);
  if (updatedAtMs === null || draft === null) return null;

  const attachments: PersistedAttachment[] = [];
  const keptIds = new Set<string>();
  if (Array.isArray(raw.attachments)) {
    for (const entry of raw.attachments) {
      if (attachments.length >= MAX_ATTACHMENTS) break;
      const att = sanitizePersistedAttachment(entry);
      if (att && !keptIds.has(att.id)) {
        attachments.push(att);
        keptIds.add(att.id);
      }
    }
  }
  const segments = sanitizeSegments(raw.segments, keptIds);
  const dropped = positiveInt(raw.droppedEphemeralCount);
  if (draft.length === 0 && segments.length === 0 && attachments.length === 0) {
    return null;
  }
  return {
    draft,
    segments,
    attachments,
    ...(dropped ? { droppedEphemeralCount: dropped } : {}),
    updatedAtMs,
  };
}

function sanitizeQuotes(raw: unknown): SideChatQuote[] {
  if (!Array.isArray(raw)) return [];
  const quotes: SideChatQuote[] = [];
  for (const entry of raw) {
    if (quotes.length >= MAX_QUOTES || !isRecord(entry)) continue;
    const id = clampString(entry.id, 128);
    const text = clampString(entry.text, MAX_QUOTE_TEXT_CHARS);
    if (id && text !== null && text.length > 0) {
      quotes.push({ id, text });
    }
  }
  return quotes;
}

function sanitizeSideChatDraft(raw: unknown): PersistedSideChatDraft | null {
  if (!isRecord(raw)) return null;
  const updatedAtMs = validTimestamp(raw.updatedAtMs);
  const draft = clampString(raw.draft, MAX_DRAFT_TEXT_CHARS);
  if (updatedAtMs === null || draft === null) return null;
  const quotes = sanitizeQuotes(raw.quotes);
  if (draft.length === 0 && quotes.length === 0) return null;
  return { draft, quotes, updatedAtMs };
}

function sanitizeCommitDraft(raw: unknown): PersistedCommitDraft | null {
  if (!isRecord(raw)) return null;
  const updatedAtMs = validTimestamp(raw.updatedAtMs);
  const message = clampString(raw.message, MAX_COMMIT_MESSAGE_CHARS);
  if (updatedAtMs === null || message === null || message.trim().length === 0) return null;
  return { message, updatedAtMs };
}

export function pruneDraftStore(
  store: DraftStoreState,
  now = Date.now(),
  ttlMs = DEFAULT_DRAFT_TTL_MS,
): DraftStoreState {
  const cutoff = now - ttlMs;
  const keep = (ts: number) => ts >= cutoff && ts <= now + 60_000;
  const next = emptyDraftStore();
  for (const [k, v] of Object.entries(store.main)) {
    if (keep(v.updatedAtMs)) next.main[k] = v;
  }
  for (const [k, v] of Object.entries(store.side)) {
    if (keep(v.updatedAtMs)) next.side[k] = v;
  }
  for (const [k, v] of Object.entries(store.commit)) {
    if (keep(v.updatedAtMs)) next.commit[k] = v;
  }
  return next;
}

function evictOldestDraft(store: DraftStoreState): boolean {
  let oldestBucket: "main" | "side" | "commit" | null = null;
  let oldestKey: string | null = null;
  let oldestTs = Number.POSITIVE_INFINITY;

  for (const bucket of ["main", "side", "commit"] as const) {
    for (const [k, v] of Object.entries(store[bucket])) {
      if (v.updatedAtMs < oldestTs) {
        oldestTs = v.updatedAtMs;
        oldestBucket = bucket;
        oldestKey = k;
      }
    }
  }
  if (!oldestBucket || oldestKey === null) return false;
  delete store[oldestBucket][oldestKey];
  return true;
}

function cloneDraftStore(store: DraftStoreState): DraftStoreState {
  return {
    version: DRAFTS_SCHEMA_VERSION,
    main: { ...store.main },
    side: { ...store.side },
    commit: { ...store.commit },
  };
}

export function loadDraftStore(opts?: PersistenceOptions): DraftStoreState {
  const storage = resolveStorage(opts);
  if (!storage) return emptyDraftStore();
  let raw: string | null = null;
  try {
    raw = storage.getItem(DRAFTS_STORAGE_KEY);
  } catch {
    return emptyDraftStore();
  }
  if (!raw) return emptyDraftStore();

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyDraftStore();
  }
  if (!isRecord(parsed) || parsed.version !== DRAFTS_SCHEMA_VERSION) {
    return emptyDraftStore();
  }

  const store = emptyDraftStore();
  if (isRecord(parsed.main)) {
    for (const [k, v] of Object.entries(parsed.main)) {
      const clean = sanitizeMainDraft(v);
      if (k && clean) store.main[k] = clean;
    }
  }
  if (isRecord(parsed.side)) {
    for (const [k, v] of Object.entries(parsed.side)) {
      const clean = sanitizeSideChatDraft(v);
      if (k && clean) store.side[k] = clean;
    }
  }
  if (isRecord(parsed.commit)) {
    for (const [k, v] of Object.entries(parsed.commit)) {
      const clean = sanitizeCommitDraft(v);
      if (k && clean) store.commit[k] = clean;
    }
  }
  return pruneDraftStore(store, opts?.now ?? Date.now(), opts?.ttlMs ?? DEFAULT_DRAFT_TTL_MS);
}

export function saveDraftStore(store: DraftStoreState, opts?: PersistenceOptions): boolean {
  const storage = resolveStorage(opts);
  if (!storage) return false;
  const now = opts?.now ?? Date.now();
  const ttlMs = opts?.ttlMs ?? DEFAULT_DRAFT_TTL_MS;
  const maxBytes = opts?.maxBytes ?? MAX_DRAFTS_BYTES;
  const working = pruneDraftStore(cloneDraftStore(store), now, ttlMs);

  let serialized = JSON.stringify(working);
  while (utf8ByteLength(serialized) > maxBytes && evictOldestDraft(working)) {
    serialized = JSON.stringify(working);
  }

  const hasEntries =
    Object.keys(working.main).length > 0 ||
    Object.keys(working.side).length > 0 ||
    Object.keys(working.commit).length > 0;
  if (!hasEntries && storage.removeItem) {
    try {
      storage.removeItem(DRAFTS_STORAGE_KEY);
      return true;
    } catch {
      return false;
    }
  }

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      storage.setItem(DRAFTS_STORAGE_KEY, serialized);
      return true;
    } catch (err) {
      if (!isQuotaError(err)) return false;
      // Evict oldest records until storage accepts the trimmed payload.
      let evicted = false;
      const before =
        Object.keys(working.main).length +
        Object.keys(working.side).length +
        Object.keys(working.commit).length;
      const targetDrops = Math.max(1, Math.ceil(before / 2));
      for (let i = 0; i < targetDrops; i += 1) {
        if (!evictOldestDraft(working)) break;
        evicted = true;
      }
      if (!evicted) return false;
      serialized = JSON.stringify(working);
    }
  }
  return false;
}

export function saveMainDraft(
  key: string,
  input: {
    draft: string;
    segments?: readonly DraftSegment[];
    attachments?: readonly AttachmentItem[];
  },
  opts?: PersistenceOptions,
): boolean {
  const cleanKey = key.trim();
  if (!cleanKey) return false;
  const store = loadDraftStore(opts);
  const maxBytes = opts?.maxBytes ?? MAX_DRAFTS_BYTES;
  const draft = clampString(input.draft, MAX_DRAFT_TEXT_CHARS) ?? "";
  const { persisted, droppedEphemeralCount, keptIds } = sanitizeAttachmentsForPersistence(
    input.attachments ?? [],
  );
  let segments = sanitizeSegments(input.segments ?? [], keptIds);

  if (draft.length === 0 && segments.length === 0 && persisted.length === 0) {
    delete store.main[cleanKey];
  } else {
    let entry: PersistedMainDraft = {
      draft,
      segments,
      attachments: persisted,
      ...(droppedEphemeralCount > 0 ? { droppedEphemeralCount } : {}),
      updatedAtMs: opts?.now ?? Date.now(),
    };
    // Ensure a single oversized draft (e.g. multiple large CJK PasteChips) cannot evict all other
    // tabs' drafts and self-evict the entire store.
    const singleEntryBudget = Math.max(512, maxBytes - 512);
    const entryBytes = () => utf8ByteLength(JSON.stringify({ [cleanKey]: entry }));
    if (entryBytes() > singleEntryBudget) {
      // First trim paste/text segments proportionally, keeping metadata/mentions/quotes intact.
      let pasteCharCap = Math.min(MAX_DRAFT_TEXT_CHARS, 16 * 1024);
      while (entryBytes() > singleEntryBudget && pasteCharCap >= 256) {
        segments = segments.map((seg) =>
          seg.type === "paste" || seg.type === "text"
            ? { ...seg, text: seg.text.slice(0, pasteCharCap) }
            : seg,
        );
        entry = {
          ...entry,
          draft: entry.draft.slice(0, pasteCharCap),
          segments,
        };
        pasteCharCap = Math.floor(pasteCharCap / 2);
      }
      if (entryBytes() > singleEntryBudget) {
        // Still over budget (e.g. tiny custom maxBytes): drop raw paste bodies from storage rather
        // than wiping unrelated tabs.
        entry = {
          ...entry,
          draft: entry.draft.slice(0, 256),
          segments: segments.filter((seg) => seg.type !== "paste"),
        };
      }
    }
    store.main[cleanKey] = entry;
  }
  return saveDraftStore(store, opts);
}

export function loadMainDraft(key: string, opts?: PersistenceOptions): PersistedMainDraft | null {
  const cleanKey = key.trim();
  if (!cleanKey) return null;
  return loadDraftStore(opts).main[cleanKey] ?? null;
}

export function clearMainDraft(key: string, opts?: PersistenceOptions): boolean {
  const cleanKey = key.trim();
  if (!cleanKey) return false;
  const store = loadDraftStore(opts);
  if (!(cleanKey in store.main)) return true;
  delete store.main[cleanKey];
  return saveDraftStore(store, opts);
}

export function migrateMainDraft(
  fromKey: string,
  toKey: string,
  opts?: PersistenceOptions,
): boolean {
  const src = fromKey.trim();
  const dst = toKey.trim();
  if (!src || !dst || src === dst) return false;
  const store = loadDraftStore(opts);
  const existing = store.main[src];
  if (!existing) return false;
  const target = store.main[dst];
  if (!target || existing.updatedAtMs >= target.updatedAtMs) {
    store.main[dst] = existing;
  }
  delete store.main[src];
  return saveDraftStore(store, opts);
}

export function saveSideChatDraft(
  sessionKey: string,
  threadId: string,
  input: { draft: string; quotes?: readonly SideChatQuote[] },
  opts?: PersistenceOptions,
): boolean {
  const key = sideChatDraftKey(sessionKey, threadId);
  const store = loadDraftStore(opts);
  const draft = clampString(input.draft, MAX_DRAFT_TEXT_CHARS) ?? "";
  const quotes = sanitizeQuotes(input.quotes ?? []);

  if (draft.length === 0 && quotes.length === 0) {
    delete store.side[key];
  } else {
    store.side[key] = {
      draft,
      quotes,
      updatedAtMs: opts?.now ?? Date.now(),
    };
  }
  return saveDraftStore(store, opts);
}

export function loadSideChatDraft(
  sessionKey: string,
  threadId: string,
  opts?: PersistenceOptions,
): PersistedSideChatDraft | null {
  return loadDraftStore(opts).side[sideChatDraftKey(sessionKey, threadId)] ?? null;
}

export function clearSideChatDraft(
  sessionKey: string,
  threadId: string,
  opts?: PersistenceOptions,
): boolean {
  const key = sideChatDraftKey(sessionKey, threadId);
  const store = loadDraftStore(opts);
  if (!(key in store.side)) return true;
  delete store.side[key];
  return saveDraftStore(store, opts);
}

export function clearSideChatDraftsForSession(
  sessionKey: string,
  opts?: PersistenceOptions,
): boolean {
  const prefix = `${sessionKey}\n`;
  const store = loadDraftStore(opts);
  let changed = false;
  for (const key of Object.keys(store.side)) {
    if (key.startsWith(prefix)) {
      delete store.side[key];
      changed = true;
    }
  }
  return changed ? saveDraftStore(store, opts) : true;
}

export function listSideChatDraftsForSession(
  sessionKey: string,
  opts?: PersistenceOptions,
): Array<{ threadId: string; draft: PersistedSideChatDraft }> {
  const prefix = `${sessionKey}\n`;
  const store = loadDraftStore(opts);
  const out: Array<{ threadId: string; draft: PersistedSideChatDraft }> = [];
  for (const [key, draft] of Object.entries(store.side)) {
    if (!key.startsWith(prefix)) continue;
    const threadId = key.slice(prefix.length);
    if (threadId) out.push({ threadId, draft });
  }
  out.sort((a, b) => a.draft.updatedAtMs - b.draft.updatedAtMs);
  return out;
}

export function saveCommitDraft(
  cwd: string,
  repoRelPath: string,
  message: string,
  opts?: PersistenceOptions,
): boolean {
  const key = commitDraftKey(cwd, repoRelPath);
  const store = loadDraftStore(opts);
  const clamped = clampString(message, MAX_COMMIT_MESSAGE_CHARS) ?? "";

  if (clamped.trim().length === 0) {
    delete store.commit[key];
  } else {
    store.commit[key] = {
      message: clamped,
      updatedAtMs: opts?.now ?? Date.now(),
    };
  }
  return saveDraftStore(store, opts);
}

export function loadCommitDraft(
  cwd: string,
  repoRelPath: string,
  opts?: PersistenceOptions,
): PersistedCommitDraft | null {
  return loadDraftStore(opts).commit[commitDraftKey(cwd, repoRelPath)] ?? null;
}

export function clearCommitDraft(
  cwd: string,
  repoRelPath: string,
  opts?: PersistenceOptions,
): boolean {
  const key = commitDraftKey(cwd, repoRelPath);
  const store = loadDraftStore(opts);
  if (!(key in store.commit)) return true;
  delete store.commit[key];
  return saveDraftStore(store, opts);
}

export function listCommitDraftsForCwd(
  cwd: string,
  opts?: PersistenceOptions,
): Array<{ repoRelPath: string; draft: PersistedCommitDraft }> {
  const prefix = `${normalizeCwd(cwd)}\n`;
  const store = loadDraftStore(opts);
  const out: Array<{ repoRelPath: string; draft: PersistedCommitDraft }> = [];
  for (const [key, draft] of Object.entries(store.commit)) {
    if (!key.startsWith(prefix)) continue;
    const repoRelPath = key.slice(prefix.length) || ".";
    out.push({ repoRelPath, draft });
  }
  return out;
}

function sanitizeSessionRef(raw: unknown): PersistedSessionRef | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.harness !== "string" || !isHarnessId(raw.harness)) return null;
  const sessionId = typeof raw.sessionId === "string" ? raw.sessionId.trim() : "";
  const cwd = typeof raw.cwd === "string" ? normalizeCwd(raw.cwd) : "";
  if (!sessionId || !cwd) return null;
  const title =
    typeof raw.title === "string" && raw.title.trim()
      ? clampString(raw.title.trim(), MAX_TITLE_CHARS) ?? undefined
      : undefined;
  return {
    harness: raw.harness,
    sessionId,
    cwd,
    ...(title ? { title } : {}),
  };
}

function sanitizeOpenFileTab(raw: unknown): PersistedOpenFileTab | null {
  if (!isRecord(raw)) return null;
  const path = typeof raw.path === "string" ? raw.path.trim() : "";
  if (!path || path.includes("\0") || /^(?:data|blob):/i.test(path)) return null;
  const clean: PersistedOpenFileTab = { path: clampString(path, 4096) ?? path };
  const line = positiveInt(raw.line);
  const endLine = positiveInt(raw.endLine);
  const scrollTop = finiteNonNegative(raw.scrollTop);
  if (line !== undefined) clean.line = line;
  if (endLine !== undefined && (line === undefined || endLine >= line)) clean.endLine = endLine;
  if (scrollTop !== undefined) clean.scrollTop = scrollTop;
  const selStartLine = positiveInt(raw.selectionStartLine);
  const selEndLine = positiveInt(raw.selectionEndLine);
  const selStartOffset = finiteNonNegative(raw.selectionStartOffset);
  const selEndOffset = finiteNonNegative(raw.selectionEndOffset);
  if (selStartLine !== undefined) clean.selectionStartLine = selStartLine;
  if (selEndLine !== undefined && selStartLine !== undefined && selEndLine >= selStartLine) {
    clean.selectionEndLine = selEndLine;
  }
  if (typeof raw.selectionText === "string" && raw.selectionText) {
    const text = clampString(raw.selectionText, 64_000);
    if (text) clean.selectionText = text;
  }
  if (selStartOffset !== undefined && selEndOffset !== undefined && selEndOffset >= selStartOffset) {
    clean.selectionStartOffset = Math.floor(selStartOffset);
    clean.selectionEndOffset = Math.floor(selEndOffset);
  }
  return clean;
}

export function filterRestorableFileTabs(
  tabs: readonly PersistedOpenFileTab[],
  opts?: { skipExternal?: boolean; existingPaths?: ReadonlySet<string> },
): PersistedOpenFileTab[] {
  const seen = new Set<string>();
  const out: PersistedOpenFileTab[] = [];
  for (const tab of tabs) {
    const clean = sanitizeOpenFileTab(tab);
    if (!clean) continue;
    const isExternal = clean.path.startsWith("external:");
    const isJar = clean.path.startsWith("jar:");
    const isJdk = clean.path.startsWith("jdk:/");
    const isVirtual = isJar || isJdk;

    if (isJar) {
      const body = clean.path.slice("jar:".length);
      const bangIdx = body.lastIndexOf("!");
      if (bangIdx <= 0) continue;
      const jarPath = body.slice(0, bangIdx).replaceAll("\\", "/");
      const entryPath = body.slice(bangIdx + 1).replaceAll("\\", "/");
      if (!jarPath.trim() || !entryPath.replace(/^\/+/, "").trim()) continue;
      if (jarPath.split("/").includes("..") || entryPath.split("/").includes("..")) continue;
    } else if (isJdk) {
      const jdkPath = clean.path.slice("jdk:/".length).replaceAll("\\", "/");
      if (!jdkPath.trim() || jdkPath.split("/").includes("..")) continue;
    } else {
      const stripped = isExternal ? clean.path.slice("external:".length) : clean.path;
      if (stripped.replaceAll("\\", "/").split("/").includes("..")) continue;
    }

    if (opts?.skipExternal && (isExternal || isVirtual)) continue;
    if (opts?.existingPaths && !opts.existingPaths.has(clean.path)) continue;
    if (seen.has(clean.path)) continue;
    seen.add(clean.path);
    out.push(clean);
    if (out.length >= MAX_FILE_TABS_PER_SESSION) break;
  }
  return out;
}

function sanitizeSessionWorkspace(raw: unknown): PersistedSessionWorkspace | null {
  if (!isRecord(raw)) return null;
  const updatedAtMs = validTimestamp(raw.updatedAtMs);
  if (updatedAtMs === null) return null;
  const fileTabs = Array.isArray(raw.fileTabs)
    ? filterRestorableFileTabs(
        raw.fileTabs
          .map(sanitizeOpenFileTab)
          .filter((entry): entry is PersistedOpenFileTab => entry !== null),
      )
    : [];
  const rightPanelWidth = finiteNonNegative(raw.rightPanelWidth);
  const chatScrollTop = finiteNonNegative(raw.chatScrollTop);
  const anchor = raw.chatAnchor;
  const chatAnchor = isRecord(anchor) && typeof anchor.index === "number" &&
    Number.isSafeInteger(anchor.index) && anchor.index >= 0 &&
    typeof anchor.offset === "number" && Number.isFinite(anchor.offset)
    ? { index: anchor.index, offset: anchor.offset } : undefined;
  const activeWorkbenchTabKey =
    typeof raw.activeWorkbenchTabKey === "string" && raw.activeWorkbenchTabKey.trim()
      ? clampString(raw.activeWorkbenchTabKey.trim(), 512) ?? undefined
      : undefined;
  return {
    rightPanelOpen: Boolean(raw.rightPanelOpen),
    ...(rightPanelWidth !== undefined ? { rightPanelWidth } : {}),
    ...(activeWorkbenchTabKey ? { activeWorkbenchTabKey } : {}),
    fileTabs,
    ...(chatScrollTop !== undefined ? { chatScrollTop } : {}),
    ...(chatAnchor ? { chatAnchor } : {}),
    ...(typeof raw.chatAtBottom === "boolean" ? { chatAtBottom: raw.chatAtBottom } : {}),
    updatedAtMs,
  };
}

function pruneWorkspaceSessions(
  sessions: Record<string, PersistedSessionWorkspace>,
  now: number,
  ttlMs: number,
): Record<string, PersistedSessionWorkspace> {
  const cutoff = now - ttlMs;
  const entries = Object.entries(sessions)
    .filter(([, v]) => v.updatedAtMs >= cutoff && v.updatedAtMs <= now + 60_000)
    .sort((a, b) => b[1].updatedAtMs - a[1].updatedAtMs)
    .slice(0, MAX_WORKBENCH_SESSIONS);
  return Object.fromEntries(entries);
}

function evictOldestWorkspaceSession(state: PersistedWorkspaceState): boolean {
  let oldestKey: string | null = null;
  let oldestTs = Number.POSITIVE_INFINITY;
  for (const [key, value] of Object.entries(state.sessions)) {
    if (value.updatedAtMs < oldestTs) {
      oldestTs = value.updatedAtMs;
      oldestKey = key;
    }
  }
  if (oldestKey !== null) {
    delete state.sessions[oldestKey];
    return true;
  }
  if (state.openTabs.length > 0) {
    state.openTabs.pop();
    return true;
  }
  return false;
}

export function loadWorkspaceState(opts?: PersistenceOptions): PersistedWorkspaceState {
  const now = opts?.now ?? Date.now();
  const ttlMs = opts?.ttlMs ?? DEFAULT_WORKSPACE_TTL_MS;
  const storage = resolveStorage(opts);
  if (!storage) return emptyWorkspaceState(now);

  let raw: string | null = null;
  try {
    raw = storage.getItem(WORKSPACE_STATE_STORAGE_KEY);
  } catch {
    return emptyWorkspaceState(now);
  }
  if (!raw) return emptyWorkspaceState(now);

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyWorkspaceState(now);
  }
  if (!isRecord(parsed) || parsed.version !== WORKSPACE_STATE_SCHEMA_VERSION) {
    return emptyWorkspaceState(now);
  }

  const updatedAtMs = validTimestamp(parsed.updatedAtMs) ?? now;
  if (updatedAtMs < now - ttlMs) {
    return emptyWorkspaceState(now);
  }

  const activeSession = sanitizeSessionRef(parsed.activeSession) ?? undefined;
  const welcomeCwd =
    typeof parsed.welcomeCwd === "string" && parsed.welcomeCwd.trim()
      ? normalizeCwd(parsed.welcomeCwd)
      : undefined;

  const seenTabs = new Set<string>();
  const openTabs: PersistedSessionRef[] = [];
  if (Array.isArray(parsed.openTabs)) {
    for (const entry of parsed.openTabs) {
      const ref = sanitizeSessionRef(entry);
      if (!ref) continue;
      const key = draftSessionKey(ref.harness, ref.sessionId);
      if (seenTabs.has(key)) continue;
      seenTabs.add(key);
      openTabs.push(ref);
      if (openTabs.length >= MAX_OPEN_TABS) break;
    }
  }

  const rawSessions: Record<string, PersistedSessionWorkspace> = {};
  if (isRecord(parsed.sessions)) {
    for (const [k, v] of Object.entries(parsed.sessions)) {
      const clean = sanitizeSessionWorkspace(v);
      if (k && clean) rawSessions[k] = clean;
    }
  }

  return {
    version: WORKSPACE_STATE_SCHEMA_VERSION,
    ...(activeSession ? { activeSession } : {}),
    ...(welcomeCwd ? { welcomeCwd } : {}),
    openTabs,
    sessions: pruneWorkspaceSessions(rawSessions, now, ttlMs),
    updatedAtMs,
  };
}

export function saveWorkspaceState(
  state: PersistedWorkspaceState,
  opts?: PersistenceOptions,
): boolean {
  const storage = resolveStorage(opts);
  if (!storage) return false;
  const now = opts?.now ?? Date.now();
  const ttlMs = opts?.ttlMs ?? DEFAULT_WORKSPACE_TTL_MS;
  const maxBytes = opts?.maxBytes ?? MAX_WORKSPACE_STATE_BYTES;
  const working: PersistedWorkspaceState = {
    version: WORKSPACE_STATE_SCHEMA_VERSION,
    ...(state.activeSession ? { activeSession: state.activeSession } : {}),
    ...(state.welcomeCwd ? { welcomeCwd: normalizeCwd(state.welcomeCwd) } : {}),
    openTabs: state.openTabs.slice(0, MAX_OPEN_TABS),
    sessions: pruneWorkspaceSessions({ ...state.sessions }, now, ttlMs),
    updatedAtMs: state.updatedAtMs ?? now,
  };

  let serialized = JSON.stringify(working);
  while (utf8ByteLength(serialized) > maxBytes && evictOldestWorkspaceSession(working)) {
    serialized = JSON.stringify(working);
  }

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      storage.setItem(WORKSPACE_STATE_STORAGE_KEY, serialized);
      return true;
    } catch (err) {
      if (!isQuotaError(err)) return false;
      if (!evictOldestWorkspaceSession(working)) return false;
      serialized = JSON.stringify(working);
    }
  }
  return false;
}

export function setActiveWorkspaceSession(
  active: PersistedSessionRef | { welcomeCwd: string } | null,
  opts?: PersistenceOptions,
): boolean {
  const now = opts?.now ?? Date.now();
  const state = loadWorkspaceState(opts);
  delete state.activeSession;
  delete state.welcomeCwd;
  if (active && "sessionId" in active) {
    const clean = sanitizeSessionRef(active);
    if (clean) state.activeSession = clean;
  } else if (active && "welcomeCwd" in active && active.welcomeCwd.trim()) {
    state.welcomeCwd = normalizeCwd(active.welcomeCwd);
  }
  state.updatedAtMs = now;
  return saveWorkspaceState(state, opts);
}

export function setWorkspaceOpenTabs(
  tabs: readonly PersistedSessionRef[],
  opts?: PersistenceOptions,
): boolean {
  const now = opts?.now ?? Date.now();
  const state = loadWorkspaceState(opts);
  const seen = new Set<string>();
  const next: PersistedSessionRef[] = [];
  for (const tab of tabs) {
    const clean = sanitizeSessionRef(tab);
    if (!clean) continue;
    const key = draftSessionKey(clean.harness, clean.sessionId);
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(clean);
    if (next.length >= MAX_OPEN_TABS) break;
  }
  state.openTabs = next;
  state.updatedAtMs = now;
  return saveWorkspaceState(state, opts);
}

export function saveSessionWorkspace(
  sessionKey: string,
  patch: Partial<Omit<PersistedSessionWorkspace, "updatedAtMs">>,
  opts?: PersistenceOptions,
): boolean {
  const key = sessionKey.trim();
  if (!key) return false;
  const now = opts?.now ?? Date.now();
  const state = loadWorkspaceState(opts);
  const prev = state.sessions[key] ?? {
    rightPanelOpen: false,
    fileTabs: [],
    updatedAtMs: now,
  };
  const merged = sanitizeSessionWorkspace({
    ...prev,
    ...patch,
    updatedAtMs: now,
  });
  if (!merged) return false;
  state.sessions[key] = merged;
  state.updatedAtMs = now;
  return saveWorkspaceState(state, opts);
}

export function loadSessionWorkspace(
  sessionKey: string,
  opts?: PersistenceOptions,
): PersistedSessionWorkspace | null {
  const key = sessionKey.trim();
  if (!key) return null;
  return loadWorkspaceState(opts).sessions[key] ?? null;
}

export function clearSessionWorkspace(
  sessionKey: string,
  opts?: PersistenceOptions,
): boolean {
  const key = sessionKey.trim();
  if (!key) return false;
  const state = loadWorkspaceState(opts);
  if (!(key in state.sessions)) return true;
  delete state.sessions[key];
  state.updatedAtMs = opts?.now ?? Date.now();
  return saveWorkspaceState(state, opts);
}
