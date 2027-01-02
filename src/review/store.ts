import { create } from "zustand";
import { bridge } from "../bridge";
import type { GitDiffHunk, GitFileDiff, TreeFileDiff, WorkspaceTreeCapture } from "../bridge/types";
import {
  buildRestorePreview,
  displayCheckpointLabel,
  executeRestoreCheckpoint,
  listSessionCheckpoints,
  type RestoreExecutionResult,
  type RestorePreview,
  type UnifiedCheckpoint,
} from "./checkpoints";
import { computeDiffFingerprint, computeHunkFingerprints, hunkFingerprint } from "./hunk-ops";
import {
  computeDiffFromBaseline,
  computePromptHash,
  computeTurnDiffFiles,
  DEFAULT_LEDGER_STORAGE_BUDGET_CHARS,
  getSessionBaselineRepos,
  hasValidTree,
  loadBaselineFileDiff as loadBaselineFileDiffHelper,
  makePromptPreview,
  makeTurnKey,
  matchTurnForAssistantGroup,
  normalizeReviewPath,
  pruneTurnsForBudget,
  resolveSessionKey,
  toRepoTreeRefs,
  type BaselineDiffFile,
  type BaselineDiffSummary,
} from "./ledger";
import {
  attributeFileToTurns,
  attributeHunkToTurns,
  lookupTurnChanges,
  lookupTurnsTouchingFile,
  type FileProvenance,
  type TurnAttribution,
} from "./provenance";
import {
  applyMarkFileRead,
  applyMarkHunkRead,
  getFileReadStatus,
  isFileRead,
  isHunkRead,
  summarizeReadProgress,
  type FileReadEntry,
  type FileReadStatus,
  type ReadProgressSummary,
} from "./read-progress";
import type { Checkpoint, RepoTreeRef, ReviewScope, SnapshotTreeSource, TurnFile, TurnRecord } from "./types";

const TURNS_STORAGE_KEY = "claude-helm.review.turns";
const CHECKPOINTS_STORAGE_KEY = "claude-helm.review.checkpoints";
const READ_PROGRESS_STORAGE_KEY = "claude-helm.review.read-progress";
const REPO_ORDER_STORAGE_KEY = "claude-helm.review.repo-order";

const MAX_CHECKPOINT_SESSIONS = 60;
const MAX_CHECKPOINTS_PER_SESSION = 40;
const MAX_READ_PROGRESS_SESSIONS = 80;

/**
 * Namespaces a session key or cwd by remote host + workspace copy so identical
 * directory names/paths on Mac and Linux hosts never share ledger or read state.
 */
export function scopedReviewKey(baseKey: string, scope?: ReviewScope | null): string {
  if (!scope?.hostId) return baseKey;
  const host = scope.hostId.trim();
  const copy = scope.workspaceCopyId?.trim();
  return copy ? `remote:${host}:${copy}::${baseKey}` : `remote:${host}::${baseKey}`;
}

export function repoTreeSnapshotId(ref: RepoTreeRef): string | null {
  if (ref.snapshotSource?.kind === "file_snapshot") return ref.snapshotSource.snapshotId;
  if (ref.snapshotSource?.kind === "git_tree") return ref.snapshotSource.tree;
  return ref.tree;
}

export function isFileSnapshotRef(ref: RepoTreeRef): boolean {
  return ref.snapshotSource?.kind === "file_snapshot";
}

export {
  attributeFileToTurns,
  attributeHunkToTurns,
  computeDiffFingerprint,
  computeHunkFingerprints,
  displayCheckpointLabel,
  getFileReadStatus,
  getSessionBaselineRepos,
  hunkFingerprint,
  isFileRead,
  isHunkRead,
  listSessionCheckpoints,
  lookupTurnChanges,
  lookupTurnsTouchingFile,
  matchTurnForAssistantGroup,
  normalizeReviewPath,
  resolveSessionKey,
  summarizeReadProgress,
};

export type {
  BaselineDiffFile,
  BaselineDiffSummary,
  Checkpoint,
  FileProvenance,
  FileReadEntry,
  FileReadStatus,
  ReadProgressSummary,
  RepoTreeRef,
  RestoreExecutionResult,
  RestorePreview,
  ReviewScope,
  SnapshotTreeSource,
  TurnAttribution,
  TurnFile,
  TurnRecord,
  UnifiedCheckpoint,
};

export interface ReviewStoreState {
  repoOrderByCwd: Record<string, string[]>;
  setRepoOrder: (cwd: string, paths: string[], scope?: ReviewScope | null) => void;
  getRepoOrder: (cwd: string, scope?: ReviewScope | null) => string[] | undefined;
  turnsBySession: Record<string, TurnRecord[]>;
  /** Host-owned turn ledgers (e.g. offline runs on helm-host), kept separate from Mac localStorage. */
  hostTurnsByScope: Record<string, TurnRecord[]>;
  checkpointsBySession: Record<string, Checkpoint[]>;
  readProgressBySession: Record<string, Record<string, FileReadEntry>>;
  hydrateHostTurns: (sessionKey: string, turns: TurnRecord[], scope?: ReviewScope | null) => void;
  getScopedTurns: (sessionKey: string, scope?: ReviewScope | null) => TurnRecord[];
  markScopedFileRead: (params: {
    sessionKey: string;
    scope?: ReviewScope | null;
    workspaceRelPath: string;
    read: boolean;
    worktreeHash?: string | null;
    diffFingerprint?: string | null;
    hunkFingerprints?: readonly string[];
  }) => void;

  // Lifecycle (called by app-store.ts on turn start / turn end / sessionId assignment)
  beginTurnCapture: (params: {
    sessionKey: string;
    cwd: string;
    turnIndex: number;
    userItemId: string;
    promptText: string;
    now?: number;
    prefetchedCapture?: Promise<WorkspaceTreeCapture | null>;
    signal?: AbortSignal;
  }) => Promise<TurnRecord | null>;
  finishTurnCapture: (params: {
    sessionKey: string;
    cwd: string;
    turnKey?: string;
    now?: number;
  }) => Promise<TurnRecord | null>;
  migrateSessionKey: (fromKey: string, toKey: string) => void;

  // 顺位 1: Per-turn real diffs
  getSessionTurns: (sessionKey: string) => TurnRecord[];
  findTurnRecord: (
    sessionKey: string,
    opts: { userItemId?: string | null; turnIndex?: number | null; promptText?: string | null },
  ) => TurnRecord | null;
  getTurnByKey: (sessionKey: string, turnKey: string) => TurnRecord | null;
  loadTurnFileDiff: (turn: TurnRecord, file: TurnFile) => Promise<GitFileDiff | null>;

  // 顺位 4: Change provenance
  attributeHunk: (sessionKey: string, workspaceRelPath: string, hunk: GitDiffHunk) => TurnAttribution[];
  attributeFile: (
    sessionKey: string,
    workspaceRelPath: string,
    diff?: GitFileDiff | null,
  ) => FileProvenance;

  // 顺位 8: Per-file & per-hunk read progress
  markFileRead: (params: {
    sessionKey: string;
    workspaceRelPath: string;
    read: boolean;
    worktreeHash?: string | null;
    diffFingerprint?: string | null;
    hunkFingerprints?: readonly string[];
  }) => void;
  toggleFileRead: (params: {
    sessionKey: string;
    workspaceRelPath: string;
    worktreeHash?: string | null;
    diffFingerprint?: string | null;
    hunkFingerprints?: readonly string[];
  }) => boolean;
  markHunkRead: (params: {
    sessionKey: string;
    workspaceRelPath: string;
    hunkFingerprint: string;
    read: boolean;
    worktreeHash?: string | null;
    diffFingerprint?: string | null;
    allHunkFingerprints?: readonly string[];
  }) => void;
  toggleHunkRead: (params: {
    sessionKey: string;
    workspaceRelPath: string;
    hunkFingerprint: string;
    worktreeHash?: string | null;
    diffFingerprint?: string | null;
    allHunkFingerprints?: readonly string[];
  }) => boolean;
  clearSessionReadProgress: (sessionKey: string) => void;

  // 顺位 10: Session checkpoints & restore preview
  createManualCheckpoint: (
    cwd: string,
    sessionKey: string,
    label?: string,
  ) => Promise<Checkpoint | null>;
  deleteCheckpoint: (sessionKey: string, checkpointId: string) => void;
  getSessionCheckpoints: (sessionKey: string) => UnifiedCheckpoint[];
  previewRestoreCheckpoint: (
    cwd: string,
    sessionKey: string,
    checkpoint: UnifiedCheckpoint,
  ) => Promise<RestorePreview>;
  restoreCheckpoint: (
    cwd: string,
    sessionKey: string,
    checkpoint: UnifiedCheckpoint,
    opts?: { files?: string[] | null },
  ) => Promise<RestoreExecutionResult>;

  // 顺位 11: AI-only diff vs full Git diff
  getAiBaselineRepos: (sessionKey: string) => RepoTreeRef[] | null;
  computeAiOnlyDiff: (cwd: string, sessionKey: string) => Promise<BaselineDiffSummary | null>;
  loadBaselineFileDiff: (cwd: string, file: BaselineDiffFile) => Promise<TreeFileDiff>;

  // Utility
  resetForTest: () => void;
}

const sessionKeyAliases = new Map<string, string>();
const inFlightStartCaptures = new Map<string, Promise<TurnRecord | null>>();
const turnDiffMemoryCache = new Map<string, GitFileDiff>();
const turnDiffCacheSizes = new Map<string, number>();
let turnDiffCacheBytes = 0;
const MAX_TURN_DIFF_CACHE_ENTRIES = 80;
const MAX_TURN_DIFF_CACHE_BYTES = 32 * 1024 * 1024;

function estimateTurnDiffBytes(diff: GitFileDiff): number {
  let chars = diff.rawSnippet?.length ?? 0;
  for (const hunk of diff.hunks) {
    chars += hunk.header.length + hunk.sectionHeading.length;
    for (const line of hunk.lines) chars += line.text.length + 8;
  }
  return chars * 2 + 256;
}

function rememberTurnDiff(key: string, diff: GitFileDiff): void {
  const size = estimateTurnDiffBytes(diff);
  if (size > MAX_TURN_DIFF_CACHE_BYTES) return;
  if (turnDiffMemoryCache.has(key)) {
    turnDiffMemoryCache.delete(key);
    turnDiffCacheBytes -= turnDiffCacheSizes.get(key) ?? 0;
  }
  turnDiffMemoryCache.set(key, diff);
  turnDiffCacheSizes.set(key, size);
  turnDiffCacheBytes += size;
  while (
    turnDiffMemoryCache.size > MAX_TURN_DIFF_CACHE_ENTRIES ||
    turnDiffCacheBytes > MAX_TURN_DIFF_CACHE_BYTES
  ) {
    const oldest = turnDiffMemoryCache.keys().next().value;
    if (oldest === undefined) break;
    turnDiffMemoryCache.delete(oldest);
    turnDiffCacheBytes -= turnDiffCacheSizes.get(oldest) ?? 0;
    turnDiffCacheSizes.delete(oldest);
  }
}

function resolveMigratedKey(key: string): string {
  let current = key;
  const visited = new Set<string>();
  while (sessionKeyAliases.has(current) && !visited.has(current)) {
    visited.add(current);
    current = sessionKeyAliases.get(current)!;
  }
  return current;
}

function safeReadJson<T>(storageKey: string, fallback: T): T {
  try {
    if (typeof localStorage === "undefined") return fallback;
    const raw = localStorage.getItem(storageKey);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fallback;
    return parsed as T;
  } catch {
    return fallback;
  }
}

function safeWriteJson(storageKey: string, value: unknown): boolean {
  try {
    if (typeof localStorage === "undefined") return false;
    localStorage.setItem(storageKey, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function persistTurns(turnsBySession: Record<string, TurnRecord[]>): void {
  const pruned = pruneTurnsForBudget(turnsBySession, DEFAULT_LEDGER_STORAGE_BUDGET_CHARS);
  if (!safeWriteJson(TURNS_STORAGE_KEY, pruned)) {
    // Retry once under tighter budget when localStorage is near quota
    const tighter = pruneTurnsForBudget(pruned, Math.floor(DEFAULT_LEDGER_STORAGE_BUDGET_CHARS / 3));
    safeWriteJson(TURNS_STORAGE_KEY, tighter);
  }
}

function persistCheckpoints(checkpointsBySession: Record<string, Checkpoint[]>): void {
  const entries = Object.entries(checkpointsBySession)
    .filter(([, list]) => list.length > 0)
    .map(([sessionKey, list]) => {
      const sorted = [...list].sort((a, b) => b.createdAtMs - a.createdAtMs).slice(0, MAX_CHECKPOINTS_PER_SESSION);
      return { sessionKey, list: sorted, latestTs: sorted[0]?.createdAtMs ?? 0 };
    })
    .sort((a, b) => b.latestTs - a.latestTs)
    .slice(0, MAX_CHECKPOINT_SESSIONS);
  const pruned = Object.fromEntries(entries.map((e) => [e.sessionKey, e.list]));
  safeWriteJson(CHECKPOINTS_STORAGE_KEY, pruned);
}

function persistReadProgress(
  readProgressBySession: Record<string, Record<string, FileReadEntry>>,
): void {
  const entries = Object.entries(readProgressBySession)
    .filter(([, map]) => Object.keys(map).length > 0)
    .map(([sessionKey, map]) => {
      let latest = 0;
      for (const entry of Object.values(map)) {
        if (entry.updatedAtMs > latest) latest = entry.updatedAtMs;
      }
      return { sessionKey, map, latest };
    })
    .sort((a, b) => b.latest - a.latest)
    .slice(0, MAX_READ_PROGRESS_SESSIONS);
  const pruned = Object.fromEntries(entries.map((e) => [e.sessionKey, e.map]));
  safeWriteJson(READ_PROGRESS_STORAGE_KEY, pruned);
}


function makeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function loadInitialTurns(): Record<string, TurnRecord[]> {
  return safeReadJson<Record<string, TurnRecord[]>>(TURNS_STORAGE_KEY, {});
}

function loadInitialCheckpoints(): Record<string, Checkpoint[]> {
  return safeReadJson<Record<string, Checkpoint[]>>(CHECKPOINTS_STORAGE_KEY, {});
}

function loadInitialReadProgress(): Record<string, Record<string, FileReadEntry>> {
  return safeReadJson<Record<string, Record<string, FileReadEntry>>>(READ_PROGRESS_STORAGE_KEY, {});
}


export const useReviewStore = create<ReviewStoreState>((set, get) => ({
  repoOrderByCwd: safeReadJson<Record<string, string[]>>(REPO_ORDER_STORAGE_KEY, {}),
  setRepoOrder: (cwd, paths, scope) => {
    const key = scopedReviewKey(cwd, scope);
    const repoOrderByCwd = { ...get().repoOrderByCwd, [key]: paths };
    safeWriteJson(REPO_ORDER_STORAGE_KEY, repoOrderByCwd);
    set({ repoOrderByCwd });
  },
  getRepoOrder: (cwd, scope) => get().repoOrderByCwd[scopedReviewKey(cwd, scope)],
  turnsBySession: loadInitialTurns(),
  hostTurnsByScope: {},
  checkpointsBySession: loadInitialCheckpoints(),
  readProgressBySession: loadInitialReadProgress(),

  hydrateHostTurns: (sessionKey, turns, scope) => {
    const key = scopedReviewKey(resolveMigratedKey(sessionKey), scope);
    const normalized = turns.map((t) => ({
      ...t,
      hostOwned: true,
      ...(scope ? { scope } : {}),
    }));
    set((state) => ({
      hostTurnsByScope: { ...state.hostTurnsByScope, [key]: normalized },
    }));
  },

  getScopedTurns: (sessionKey, scope) => {
    const resolved = resolveMigratedKey(sessionKey);
    const scoped = scopedReviewKey(resolved, scope);
    if (scope?.hostId) {
      return get().hostTurnsByScope[scoped] ?? [];
    }
    return get().turnsBySession[resolved] ?? get().hostTurnsByScope[scoped] ?? [];
  },

  markScopedFileRead: ({ sessionKey, scope, workspaceRelPath, read, worktreeHash, diffFingerprint, hunkFingerprints }) => {
    const scoped = scopedReviewKey(resolveMigratedKey(sessionKey), scope);
    get().markFileRead({
      sessionKey: scoped,
      workspaceRelPath,
      read,
      worktreeHash,
      diffFingerprint,
      hunkFingerprints,
    });
  },

  beginTurnCapture: async ({ sessionKey, cwd, turnIndex, userItemId, promptText, now, prefetchedCapture, signal }) => {
    if (!cwd || !sessionKey) return null;
    const startedAtMs = now ?? Date.now();
    const initialKey = resolveMigratedKey(sessionKey);

    const task = (async (): Promise<TurnRecord | null> => {
      let repos: RepoTreeRef[];
      try {
        const capture = prefetchedCapture
          ? await prefetchedCapture
          : await bridge.reviewCaptureTrees(cwd);
        if (!capture) return null;
        repos = toRepoTreeRefs(capture);
      } catch {
        return null;
      }

      if (signal?.aborted || !hasValidTree(repos)) return null;

      const resolvedKey = resolveMigratedKey(initialKey);
      const turnKey = makeTurnKey(resolvedKey, turnIndex);
      const record: TurnRecord = {
        key: turnKey,
        sessionKey: resolvedKey,
        cwd,
        turnIndex,
        userItemId,
        promptHash: computePromptHash(promptText),
        promptPreview: makePromptPreview(promptText),
        status: "running",
        startedAtMs,
        endedAtMs: null,
        start: repos,
        end: null,
        files: [],
        hunksDropped: false,
      };

      // Startup can still be cancelled after the snapshot, including after a
      // session key migration. Only roll back the turn owned by this capture.
      signal?.addEventListener("abort", () => set(state => {
        const key = resolveMigratedKey(initialKey);
        const turns = state.turnsBySession[key] ?? [];
        const remaining = turns.filter(t => t.start !== repos || t.status !== "running");
        if (remaining.length === turns.length) return state;
        const turnsBySession = { ...state.turnsBySession, [key]: remaining };
        persistTurns(turnsBySession);
        if (remaining.length) return { turnsBySession };
        const checkpoints = state.checkpointsBySession[key] ?? [];
        const kept = checkpoints.filter(cp => cp.kind !== "session_start" || cp.repos !== repos);
        if (kept.length === checkpoints.length) return { turnsBySession };
        const checkpointsBySession = { ...state.checkpointsBySession, [key]: kept };
        persistCheckpoints(checkpointsBySession);
        return { turnsBySession, checkpointsBySession };
      }), { once: true });

      set((state) => {
        const existingTurns = state.turnsBySession[resolvedKey] ?? [];
        const idx = existingTurns.findIndex((t) => t.key === turnKey || t.turnIndex === turnIndex);
        const nextTurns =
          idx >= 0
            ? existingTurns.map((t, i) => (i === idx ? record : t))
            : [...existingTurns, record].sort((a, b) => a.turnIndex - b.turnIndex);
        const turnsBySession = { ...state.turnsBySession, [resolvedKey]: nextTurns };
        persistTurns(turnsBySession);

        // Automatically record a session_start checkpoint once when the session has none
        const existingCheckpoints = state.checkpointsBySession[resolvedKey] ?? [];
        const hasSessionStart = existingCheckpoints.some((cp) => cp.kind === "session_start");
        let checkpointsBySession = state.checkpointsBySession;
        if (!hasSessionStart && existingTurns.length === 0) {
          const startCp: Checkpoint = {
            id: makeId("cp-start"),
            sessionKey: resolvedKey,
            cwd,
            label: "会话开始",
            kind: "session_start",
            createdAtMs: startedAtMs,
            repos,
          };
          checkpointsBySession = {
            ...state.checkpointsBySession,
            [resolvedKey]: [startCp, ...existingCheckpoints],
          };
          persistCheckpoints(checkpointsBySession);
        }

        return { turnsBySession, checkpointsBySession };
      });

      return record;
    })();

    inFlightStartCaptures.set(initialKey, task);
    try {
      return await task;
    } finally {
      if (inFlightStartCaptures.get(initialKey) === task) {
        inFlightStartCaptures.delete(initialKey);
      }
    }
  },

  finishTurnCapture: async ({ sessionKey, cwd, turnKey, now }) => {
    if (!cwd || !sessionKey) return null;
    const resolvedKey = resolveMigratedKey(sessionKey);

    // Wait for any in-flight start capture for this session or any alias pointing to it
    const pendingTasks: Promise<TurnRecord | null>[] = [];
    for (const [k, promise] of inFlightStartCaptures.entries()) {
      if (k === resolvedKey || resolveMigratedKey(k) === resolvedKey) {
        pendingTasks.push(promise);
      }
    }
    if (pendingTasks.length > 0) {
      await Promise.allSettled(pendingTasks);
    }

    const finalKey = resolveMigratedKey(resolvedKey);
    const currentTurns = get().turnsBySession[finalKey] ?? [];
    const target =
      (turnKey ? currentTurns.find((t) => t.key === turnKey) : undefined) ??
      [...currentTurns].reverse().find((t) => t.status === "running");

    if (!target || !hasValidTree(target.start)) return null;

    let endRepos: RepoTreeRef[] | null = null;
    try {
      const endCapture = await bridge.reviewCaptureTrees(cwd);
      endRepos = toRepoTreeRefs(endCapture);
    } catch {
      endRepos = null;
    }

    const { files, end, hunksDropped } = await computeTurnDiffFiles(
      bridge,
      cwd,
      target.start,
      endRepos,
    );

    const endedAtMs = now ?? Date.now();
    const updated: TurnRecord = {
      ...target,
      sessionKey: finalKey,
      key: makeTurnKey(finalKey, target.turnIndex),
      status: "done",
      endedAtMs,
      end: end.length > 0 ? end : target.start,
      files,
      hunksDropped,
    };

    set((state) => {
      const list = state.turnsBySession[finalKey] ?? [];
      const idx = list.findIndex((t) => t.key === target.key || t.turnIndex === target.turnIndex);
      const nextList =
        idx >= 0
          ? list.map((t, i) => (i === idx ? updated : t))
          : [...list, updated].sort((a, b) => a.turnIndex - b.turnIndex);
      const turnsBySession = { ...state.turnsBySession, [finalKey]: nextList };
      persistTurns(turnsBySession);
      return { turnsBySession };
    });

    return updated;
  },

  migrateSessionKey: (fromKey, toKey) => {
    if (!fromKey || !toKey || fromKey === toKey) return;
    sessionKeyAliases.set(fromKey, toKey);

    set((state) => {
      let changed = false;

      let turnsBySession = state.turnsBySession;
      if (state.turnsBySession[fromKey]) {
        changed = true;
        const fromTurns = state.turnsBySession[fromKey].map((t) => ({
          ...t,
          sessionKey: toKey,
          key: makeTurnKey(toKey, t.turnIndex),
        }));
        const existing = state.turnsBySession[toKey] ?? [];
        const mergedMap = new Map<number, TurnRecord>();
        for (const t of existing) mergedMap.set(t.turnIndex, t);
        for (const t of fromTurns) mergedMap.set(t.turnIndex, t);
        const merged = [...mergedMap.values()].sort((a, b) => a.turnIndex - b.turnIndex);
        turnsBySession = { ...state.turnsBySession, [toKey]: merged };
        delete turnsBySession[fromKey];
        persistTurns(turnsBySession);
      }

      let checkpointsBySession = state.checkpointsBySession;
      if (state.checkpointsBySession[fromKey]) {
        changed = true;
        const fromCps = state.checkpointsBySession[fromKey].map((cp) => ({
          ...cp,
          sessionKey: toKey,
        }));
        const existing = state.checkpointsBySession[toKey] ?? [];
        const seen = new Set(existing.map((cp) => cp.id));
        const merged = [...existing, ...fromCps.filter((cp) => !seen.has(cp.id))].sort(
          (a, b) => b.createdAtMs - a.createdAtMs,
        );
        checkpointsBySession = { ...state.checkpointsBySession, [toKey]: merged };
        delete checkpointsBySession[fromKey];
        persistCheckpoints(checkpointsBySession);
      }

      let readProgressBySession = state.readProgressBySession;
      if (state.readProgressBySession[fromKey]) {
        changed = true;
        const fromEntries = state.readProgressBySession[fromKey];
        const existing = state.readProgressBySession[toKey] ?? {};
        const merged: Record<string, FileReadEntry> = { ...existing };
        for (const [path, entry] of Object.entries(fromEntries)) {
          if (!merged[path] || entry.updatedAtMs >= merged[path].updatedAtMs) {
            merged[path] = { ...entry, sessionKey: toKey };
          }
        }
        readProgressBySession = { ...state.readProgressBySession, [toKey]: merged };
        delete readProgressBySession[fromKey];
        persistReadProgress(readProgressBySession);
      }


      if (!changed) return {};
      return {
        turnsBySession,
        checkpointsBySession,
        readProgressBySession,
      };
    });
  },

  getSessionTurns: (sessionKey) => {
    const resolved = resolveMigratedKey(sessionKey);
    return get().turnsBySession[resolved] ?? [];
  },

  findTurnRecord: (sessionKey, opts) => {
    const turns = get().getSessionTurns(sessionKey);
    return matchTurnForAssistantGroup(turns, opts);
  },

  getTurnByKey: (sessionKey, turnKey) => {
    const turns = get().getSessionTurns(sessionKey);
    return turns.find((t) => t.key === turnKey) ?? null;
  },

  loadTurnFileDiff: async (turn, file) => {
    if (file.diff) return file.diff;
    if (file.isBinary) return null;

    const repoNorm = normalizeReviewPath(file.repoRelPath) || ".";
    const startRepo = turn.start.find((r) => (normalizeReviewPath(r.relPath) || ".") === repoNorm);
    const endRepo = turn.end?.find((r) => (normalizeReviewPath(r.relPath) || ".") === repoNorm);
    if (!startRepo?.tree) return null;

    const cacheKey = `${scopedReviewKey(turn.cwd, turn.scope)}::${file.repoRelPath}::${startRepo.tree}::${endRepo?.tree ?? "now"}::${file.path}`;
    const cached = turnDiffMemoryCache.get(cacheKey);
    if (cached) {
      // Refresh recency order for LRU eviction.
      turnDiffMemoryCache.delete(cacheKey);
      turnDiffMemoryCache.set(cacheKey, cached);
      return cached;
    }

    try {
      const fetched = await bridge.reviewTreeFileDiff(
        turn.cwd,
        file.repoRelPath,
        startRepo.tree,
        endRepo?.tree ?? null,
        file.path,
        file.oldPath,
      );
      rememberTurnDiff(cacheKey, fetched);
      return fetched;
    } catch {
      return null;
    }
  },

  attributeHunk: (sessionKey, workspaceRelPath, hunk) => {
    const turns = get().getSessionTurns(sessionKey);
    return attributeHunkToTurns(workspaceRelPath, hunk, turns);
  },

  attributeFile: (sessionKey, workspaceRelPath, diff) => {
    const turns = get().getSessionTurns(sessionKey);
    return attributeFileToTurns(workspaceRelPath, turns, diff);
  },

  markFileRead: ({ sessionKey, workspaceRelPath, read, worktreeHash, diffFingerprint, hunkFingerprints }) => {
    const resolvedKey = resolveMigratedKey(sessionKey);
    const normPath = normalizeReviewPath(workspaceRelPath);
    if (!normPath) return;

    set((state) => {
      const sessionMap = state.readProgressBySession[resolvedKey] ?? {};
      const nextEntry = applyMarkFileRead(sessionMap[normPath], {
        sessionKey: resolvedKey,
        workspaceRelPath: normPath,
        read,
        worktreeHash,
        diffFingerprint,
        hunkFingerprints,
      });
      const nextSessionMap = { ...sessionMap, [normPath]: nextEntry };
      const readProgressBySession = {
        ...state.readProgressBySession,
        [resolvedKey]: nextSessionMap,
      };
      persistReadProgress(readProgressBySession);
      return { readProgressBySession };
    });
  },

  toggleFileRead: ({ sessionKey, workspaceRelPath, worktreeHash, diffFingerprint, hunkFingerprints }) => {
    const resolvedKey = resolveMigratedKey(sessionKey);
    const normPath = normalizeReviewPath(workspaceRelPath);
    const entry = get().readProgressBySession[resolvedKey]?.[normPath];
    const currentlyRead = isFileRead(entry, { worktreeHash, diffFingerprint, hunkFingerprints });
    const nextRead = !currentlyRead;
    get().markFileRead({
      sessionKey: resolvedKey,
      workspaceRelPath: normPath,
      read: nextRead,
      worktreeHash,
      diffFingerprint,
      hunkFingerprints,
    });
    return nextRead;
  },

  markHunkRead: ({
    sessionKey,
    workspaceRelPath,
    hunkFingerprint: fp,
    read,
    worktreeHash,
    diffFingerprint,
    allHunkFingerprints,
  }) => {
    const resolvedKey = resolveMigratedKey(sessionKey);
    const normPath = normalizeReviewPath(workspaceRelPath);
    if (!normPath) return;

    set((state) => {
      const sessionMap = state.readProgressBySession[resolvedKey] ?? {};
      const nextEntry = applyMarkHunkRead(sessionMap[normPath], {
        sessionKey: resolvedKey,
        workspaceRelPath: normPath,
        hunkFingerprint: fp,
        read,
        worktreeHash,
        diffFingerprint,
        allHunkFingerprints,
      });
      const nextSessionMap = { ...sessionMap, [normPath]: nextEntry };
      const readProgressBySession = {
        ...state.readProgressBySession,
        [resolvedKey]: nextSessionMap,
      };
      persistReadProgress(readProgressBySession);
      return { readProgressBySession };
    });
  },

  toggleHunkRead: ({
    sessionKey,
    workspaceRelPath,
    hunkFingerprint: fp,
    worktreeHash,
    diffFingerprint,
    allHunkFingerprints,
  }) => {
    const resolvedKey = resolveMigratedKey(sessionKey);
    const normPath = normalizeReviewPath(workspaceRelPath);
    const entry = get().readProgressBySession[resolvedKey]?.[normPath];
    const currentlyRead = isHunkRead(entry, fp, { worktreeHash, diffFingerprint });
    const nextRead = !currentlyRead;
    get().markHunkRead({
      sessionKey: resolvedKey,
      workspaceRelPath: normPath,
      hunkFingerprint: fp,
      read: nextRead,
      worktreeHash,
      diffFingerprint,
      allHunkFingerprints,
    });
    return nextRead;
  },

  clearSessionReadProgress: (sessionKey) => {
    const resolvedKey = resolveMigratedKey(sessionKey);
    set((state) => {
      if (!(resolvedKey in state.readProgressBySession)) return {};
      const readProgressBySession = { ...state.readProgressBySession };
      delete readProgressBySession[resolvedKey];
      persistReadProgress(readProgressBySession);
      return { readProgressBySession };
    });
  },

  createManualCheckpoint: async (cwd, sessionKey, label) => {
    if (!cwd || !sessionKey) return null;
    const resolvedKey = resolveMigratedKey(sessionKey);
    try {
      const capture = await bridge.reviewCaptureTrees(cwd);
      const repos = toRepoTreeRefs(capture);
      if (!hasValidTree(repos)) return null;
      const now = capture.capturedAtMs || Date.now();
      const clock = new Date(now);
      const hh = String(clock.getHours()).padStart(2, "0");
      const mm = String(clock.getMinutes()).padStart(2, "0");
      const checkpoint: Checkpoint = {
        id: makeId("cp-manual"),
        sessionKey: resolvedKey,
        cwd,
        label: label?.trim() || `手动检查点 ${hh}:${mm}`,
        kind: "manual",
        createdAtMs: now,
        repos,
      };
      set((state) => {
        const existing = state.checkpointsBySession[resolvedKey] ?? [];
        const checkpointsBySession = {
          ...state.checkpointsBySession,
          [resolvedKey]: [checkpoint, ...existing],
        };
        persistCheckpoints(checkpointsBySession);
        return { checkpointsBySession };
      });
      return checkpoint;
    } catch {
      return null;
    }
  },

  deleteCheckpoint: (sessionKey, checkpointId) => {
    const resolvedKey = resolveMigratedKey(sessionKey);
    set((state) => {
      const existing = state.checkpointsBySession[resolvedKey];
      if (!existing) return {};
      const next = existing.filter((cp) => cp.id !== checkpointId);
      const checkpointsBySession = { ...state.checkpointsBySession, [resolvedKey]: next };
      if (next.length === 0) delete checkpointsBySession[resolvedKey];
      persistCheckpoints(checkpointsBySession);
      return { checkpointsBySession };
    });
  },

  getSessionCheckpoints: (sessionKey) => {
    const resolvedKey = resolveMigratedKey(sessionKey);
    const explicit = get().checkpointsBySession[resolvedKey] ?? [];
    const turns = get().turnsBySession[resolvedKey] ?? [];
    return listSessionCheckpoints(explicit, turns);
  },

  previewRestoreCheckpoint: async (cwd, sessionKey, checkpoint) => {
    const turns = get().getSessionTurns(sessionKey);
    return buildRestorePreview(bridge, cwd, checkpoint, turns);
  },

  restoreCheckpoint: async (cwd, sessionKey, checkpoint, opts) => {
    const resolvedKey = resolveMigratedKey(sessionKey);
    const result = await executeRestoreCheckpoint(bridge, cwd, resolvedKey, checkpoint, opts);
    if (result.preRestoreCheckpoint) {
      const safetyCp = result.preRestoreCheckpoint;
      set((state) => {
        const existing = state.checkpointsBySession[resolvedKey] ?? [];
        const checkpointsBySession = {
          ...state.checkpointsBySession,
          [resolvedKey]: [safetyCp, ...existing],
        };
        persistCheckpoints(checkpointsBySession);
        return { checkpointsBySession };
      });
    }
    return result;
  },

  getAiBaselineRepos: (sessionKey) => {
    const resolvedKey = resolveMigratedKey(sessionKey);
    const turns = get().turnsBySession[resolvedKey] ?? [];
    const checkpoints = get().checkpointsBySession[resolvedKey] ?? [];
    return getSessionBaselineRepos(turns, checkpoints);
  },

  computeAiOnlyDiff: async (cwd, sessionKey) => {
    const baseline = get().getAiBaselineRepos(sessionKey);
    if (!baseline || !hasValidTree(baseline)) return null;
    return computeDiffFromBaseline(bridge, cwd, baseline, null);
  },

  loadBaselineFileDiff: async (cwd, file) => {
    return loadBaselineFileDiffHelper(bridge, cwd, file);
  },

  resetForTest: () => {
    sessionKeyAliases.clear();
    inFlightStartCaptures.clear();
    turnDiffMemoryCache.clear();
    turnDiffCacheSizes.clear();
    turnDiffCacheBytes = 0;
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.removeItem(TURNS_STORAGE_KEY);
        localStorage.removeItem(CHECKPOINTS_STORAGE_KEY);
        localStorage.removeItem(READ_PROGRESS_STORAGE_KEY);
        localStorage.removeItem(REPO_ORDER_STORAGE_KEY);
      }
    } catch {
      // ignore
    }
    set({
      turnsBySession: {},
      hostTurnsByScope: {},
      checkpointsBySession: {},
      readProgressBySession: {},
      repoOrderByCwd: {},
    });
  },
}));
