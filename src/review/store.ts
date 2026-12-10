import { create } from "zustand";
import { bridge } from "../bridge";
import type { GitDiffHunk, GitFileDiff, HunkApplyResult, TreeFileDiff } from "../bridge/types";
import {
  buildRestorePreview,
  computeSinceLastReviewDiff,
  executeRestoreCheckpoint,
  listSessionCheckpoints,
  type LastReviewedSnapshot,
  type RestoreExecutionResult,
  type RestorePreview,
  type UnifiedCheckpoint,
} from "./checkpoints";
import {
  buildRevertHunkPatch,
  buildUndoHunkPatch,
  computeDiffFingerprint,
  computeHunkFingerprints,
  detectHunkOverlapWithLaterTurns,
  hunkFingerprint,
  makeHunkLabel,
  type HunkOverlapInfo,
} from "./hunk-ops";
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
import type { Checkpoint, HunkRevertRecord, RepoTreeRef, TurnFile, TurnRecord } from "./types";

const TURNS_STORAGE_KEY = "claude-helm.review.turns";
const CHECKPOINTS_STORAGE_KEY = "claude-helm.review.checkpoints";
const READ_PROGRESS_STORAGE_KEY = "claude-helm.review.read-progress";
const LAST_REVIEWED_STORAGE_KEY = "claude-helm.review.last-reviewed";
const HUNK_REVERTS_STORAGE_KEY = "claude-helm.review.hunk-reverts";

const MAX_CHECKPOINT_SESSIONS = 60;
const MAX_CHECKPOINTS_PER_SESSION = 40;
const MAX_READ_PROGRESS_SESSIONS = 80;
const MAX_LAST_REVIEWED_SESSIONS = 80;
const MAX_HUNK_REVERT_SESSIONS = 40;
const MAX_HUNK_REVERTS_PER_SESSION = 50;

export {
  attributeFileToTurns,
  attributeHunkToTurns,
  buildRevertHunkPatch,
  buildUndoHunkPatch,
  computeDiffFingerprint,
  computeHunkFingerprints,
  detectHunkOverlapWithLaterTurns,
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
  HunkOverlapInfo,
  HunkRevertRecord,
  LastReviewedSnapshot,
  ReadProgressSummary,
  RepoTreeRef,
  RestoreExecutionResult,
  RestorePreview,
  TurnAttribution,
  TurnFile,
  TurnRecord,
  UnifiedCheckpoint,
};

export interface ReviewStoreState {
  turnsBySession: Record<string, TurnRecord[]>;
  checkpointsBySession: Record<string, Checkpoint[]>;
  readProgressBySession: Record<string, Record<string, FileReadEntry>>;
  lastReviewedBySession: Record<string, LastReviewedSnapshot>;
  hunkRevertsBySession: Record<string, HunkRevertRecord[]>;

  // Lifecycle (called by app-store.ts on turn start / turn end / sessionId assignment)
  beginTurnCapture: (params: {
    sessionKey: string;
    cwd: string;
    turnIndex: number;
    userItemId: string;
    promptText: string;
    now?: number;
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

  // 顺位 3: Per-hunk revert & undo + overlap detection
  revertHunk: (params: {
    sessionKey: string;
    cwd: string;
    repoRelPath: string;
    workspaceRelPath: string;
    hunk: GitDiffHunk;
    label?: string;
  }) => Promise<{ result: HunkApplyResult; record: HunkRevertRecord | null }>;
  undoLastHunkRevert: (
    sessionKey: string,
    workspaceRelPath?: string,
  ) => Promise<{ result: HunkApplyResult; undone: HunkRevertRecord | null }>;
  undoHunkRevertById: (
    sessionKey: string,
    recordId: string,
  ) => Promise<{ result: HunkApplyResult; undone: HunkRevertRecord | null }>;
  getHunkRevertStack: (sessionKey: string, workspaceRelPath?: string) => HunkRevertRecord[];
  checkHunkOverlap: (params: {
    sessionKey: string;
    workspaceRelPath: string;
    hunk: GitDiffHunk;
    sourceTurnIndex?: number | null;
  }) => HunkOverlapInfo;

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

  // 顺位 9: Since-last-review delta
  markReviewCheckpointNow: (cwd: string, sessionKey: string) => Promise<LastReviewedSnapshot | null>;
  clearLastReviewed: (sessionKey: string) => void;
  computeSinceLastReview: (cwd: string, sessionKey: string) => Promise<BaselineDiffSummary | null>;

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

function persistLastReviewed(lastReviewedBySession: Record<string, LastReviewedSnapshot>): void {
  const entries = Object.entries(lastReviewedBySession)
    .sort((a, b) => b[1].markedAtMs - a[1].markedAtMs)
    .slice(0, MAX_LAST_REVIEWED_SESSIONS);
  safeWriteJson(LAST_REVIEWED_STORAGE_KEY, Object.fromEntries(entries));
}

function persistHunkReverts(hunkRevertsBySession: Record<string, HunkRevertRecord[]>): void {
  const entries = Object.entries(hunkRevertsBySession)
    .filter(([, list]) => list.length > 0)
    .map(([sessionKey, list]) => {
      const trimmed = list.slice(-MAX_HUNK_REVERTS_PER_SESSION);
      const latest = trimmed[trimmed.length - 1]?.appliedAtMs ?? 0;
      return { sessionKey, list: trimmed, latest };
    })
    .sort((a, b) => b.latest - a.latest)
    .slice(0, MAX_HUNK_REVERT_SESSIONS);
  safeWriteJson(HUNK_REVERTS_STORAGE_KEY, Object.fromEntries(entries.map((e) => [e.sessionKey, e.list])));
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

function loadInitialLastReviewed(): Record<string, LastReviewedSnapshot> {
  return safeReadJson<Record<string, LastReviewedSnapshot>>(LAST_REVIEWED_STORAGE_KEY, {});
}

function loadInitialHunkReverts(): Record<string, HunkRevertRecord[]> {
  return safeReadJson<Record<string, HunkRevertRecord[]>>(HUNK_REVERTS_STORAGE_KEY, {});
}

export const useReviewStore = create<ReviewStoreState>((set, get) => ({
  turnsBySession: loadInitialTurns(),
  checkpointsBySession: loadInitialCheckpoints(),
  readProgressBySession: loadInitialReadProgress(),
  lastReviewedBySession: loadInitialLastReviewed(),
  hunkRevertsBySession: loadInitialHunkReverts(),

  beginTurnCapture: async ({ sessionKey, cwd, turnIndex, userItemId, promptText, now }) => {
    if (!cwd || !sessionKey) return null;
    const startedAtMs = now ?? Date.now();
    const initialKey = resolveMigratedKey(sessionKey);

    const task = (async (): Promise<TurnRecord | null> => {
      let repos: RepoTreeRef[];
      try {
        const capture = await bridge.reviewCaptureTrees(cwd);
        repos = toRepoTreeRefs(capture);
      } catch {
        return null;
      }

      if (!hasValidTree(repos)) return null;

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

      let lastReviewedBySession = state.lastReviewedBySession;
      if (state.lastReviewedBySession[fromKey]) {
        changed = true;
        const fromSnap = { ...state.lastReviewedBySession[fromKey], sessionKey: toKey };
        const existing = state.lastReviewedBySession[toKey];
        lastReviewedBySession = {
          ...state.lastReviewedBySession,
          [toKey]: !existing || fromSnap.markedAtMs >= existing.markedAtMs ? fromSnap : existing,
        };
        delete lastReviewedBySession[fromKey];
        persistLastReviewed(lastReviewedBySession);
      }

      let hunkRevertsBySession = state.hunkRevertsBySession;
      if (state.hunkRevertsBySession[fromKey]) {
        changed = true;
        const fromReverts = state.hunkRevertsBySession[fromKey].map((r) => ({
          ...r,
          sessionKey: toKey,
        }));
        const existing = state.hunkRevertsBySession[toKey] ?? [];
        hunkRevertsBySession = {
          ...state.hunkRevertsBySession,
          [toKey]: [...existing, ...fromReverts].sort((a, b) => a.appliedAtMs - b.appliedAtMs),
        };
        delete hunkRevertsBySession[fromKey];
        persistHunkReverts(hunkRevertsBySession);
      }

      if (!changed) return {};
      return {
        turnsBySession,
        checkpointsBySession,
        readProgressBySession,
        lastReviewedBySession,
        hunkRevertsBySession,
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

    const cacheKey = `${turn.cwd}::${file.repoRelPath}::${startRepo.tree}::${endRepo?.tree ?? "now"}::${file.path}`;
    const cached = turnDiffMemoryCache.get(cacheKey);
    if (cached) return cached;

    try {
      const fetched = await bridge.reviewTreeFileDiff(
        turn.cwd,
        file.repoRelPath,
        startRepo.tree,
        endRepo?.tree ?? null,
        file.path,
        file.oldPath,
      );
      turnDiffMemoryCache.set(cacheKey, fetched);
      return fetched;
    } catch {
      return null;
    }
  },

  revertHunk: async ({ sessionKey, cwd, repoRelPath, workspaceRelPath, hunk, label }) => {
    const resolvedKey = resolveMigratedKey(sessionKey);
    const patch = buildRevertHunkPatch(hunk);
    if (!patch) {
      return {
        result: {
          ok: false,
          code: "invalid",
          message: "此差异块缺少可定位的上下文行，无法按块回滚",
          appliedAtLine: null,
          nearby: null,
        },
        record: null,
      };
    }

    const result = await bridge.reviewApplyHunk(cwd, workspaceRelPath, patch);
    if (!result.ok) {
      return { result, record: null };
    }

    const record: HunkRevertRecord = {
      id: makeId("hrev"),
      sessionKey: resolvedKey,
      cwd,
      repoRelPath,
      workspaceRelPath: normalizeReviewPath(workspaceRelPath),
      patch,
      appliedAtMs: Date.now(),
      appliedAtLine: result.appliedAtLine,
      label: label ?? makeHunkLabel(hunk),
    };

    set((state) => {
      const prev = state.hunkRevertsBySession[resolvedKey] ?? [];
      const next = [...prev, record].slice(-MAX_HUNK_REVERTS_PER_SESSION);
      const hunkRevertsBySession = { ...state.hunkRevertsBySession, [resolvedKey]: next };
      persistHunkReverts(hunkRevertsBySession);
      return { hunkRevertsBySession };
    });

    return { result, record };
  },

  undoLastHunkRevert: async (sessionKey, workspaceRelPath) => {
    const resolvedKey = resolveMigratedKey(sessionKey);
    const stack = get().hunkRevertsBySession[resolvedKey] ?? [];
    const normFilter = workspaceRelPath ? normalizeReviewPath(workspaceRelPath) : null;

    let target: HunkRevertRecord | undefined;
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      if (!normFilter || normalizeReviewPath(stack[i].workspaceRelPath) === normFilter) {
        target = stack[i];
        break;
      }
    }

    if (!target) {
      return {
        result: {
          ok: false,
          code: "not_found",
          message: "没有可撤销的块回滚记录",
          appliedAtLine: null,
          nearby: null,
        },
        undone: null,
      };
    }

    return get().undoHunkRevertById(resolvedKey, target.id);
  },

  undoHunkRevertById: async (sessionKey, recordId) => {
    const resolvedKey = resolveMigratedKey(sessionKey);
    const stack = get().hunkRevertsBySession[resolvedKey] ?? [];
    const target = stack.find((r) => r.id === recordId);
    if (!target) {
      return {
        result: {
          ok: false,
          code: "not_found",
          message: "未找到对应的回滚记录",
          appliedAtLine: null,
          nearby: null,
        },
        undone: null,
      };
    }

    const undoPatch = buildUndoHunkPatch(target);
    if (!undoPatch) {
      return {
        result: {
          ok: false,
          code: "invalid",
          message: "此回滚移除了全部内容且无上下文行，无法直接撤销回滚",
          appliedAtLine: null,
          nearby: null,
        },
        undone: null,
      };
    }

    const result = await bridge.reviewApplyHunk(target.cwd, target.workspaceRelPath, undoPatch);
    if (!result.ok) {
      return { result, undone: null };
    }

    set((state) => {
      const next = (state.hunkRevertsBySession[resolvedKey] ?? []).filter((r) => r.id !== target.id);
      const hunkRevertsBySession = { ...state.hunkRevertsBySession, [resolvedKey]: next };
      if (next.length === 0) delete hunkRevertsBySession[resolvedKey];
      persistHunkReverts(hunkRevertsBySession);
      return { hunkRevertsBySession };
    });

    return { result, undone: target };
  },

  getHunkRevertStack: (sessionKey, workspaceRelPath) => {
    const resolvedKey = resolveMigratedKey(sessionKey);
    const stack = get().hunkRevertsBySession[resolvedKey] ?? [];
    if (!workspaceRelPath) return stack;
    const norm = normalizeReviewPath(workspaceRelPath);
    return stack.filter((r) => normalizeReviewPath(r.workspaceRelPath) === norm);
  },

  checkHunkOverlap: ({ sessionKey, workspaceRelPath, hunk, sourceTurnIndex }) => {
    const turns = get().getSessionTurns(sessionKey);
    return detectHunkOverlapWithLaterTurns({
      workspaceRelPath,
      hunk,
      sourceTurnIndex,
      turns,
    });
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

  markReviewCheckpointNow: async (cwd, sessionKey) => {
    if (!cwd || !sessionKey) return null;
    const resolvedKey = resolveMigratedKey(sessionKey);
    try {
      const capture = await bridge.reviewCaptureTrees(cwd);
      const repos = toRepoTreeRefs(capture);
      if (!hasValidTree(repos)) return null;
      const snapshot: LastReviewedSnapshot = {
        sessionKey: resolvedKey,
        cwd,
        markedAtMs: capture.capturedAtMs || Date.now(),
        repos,
      };
      set((state) => {
        const lastReviewedBySession = {
          ...state.lastReviewedBySession,
          [resolvedKey]: snapshot,
        };
        persistLastReviewed(lastReviewedBySession);
        return { lastReviewedBySession };
      });
      return snapshot;
    } catch {
      return null;
    }
  },

  clearLastReviewed: (sessionKey) => {
    const resolvedKey = resolveMigratedKey(sessionKey);
    set((state) => {
      if (!(resolvedKey in state.lastReviewedBySession)) return {};
      const lastReviewedBySession = { ...state.lastReviewedBySession };
      delete lastReviewedBySession[resolvedKey];
      persistLastReviewed(lastReviewedBySession);
      return { lastReviewedBySession };
    });
  },

  computeSinceLastReview: async (cwd, sessionKey) => {
    const resolvedKey = resolveMigratedKey(sessionKey);
    const snapshot = get().lastReviewedBySession[resolvedKey];
    if (!snapshot || !hasValidTree(snapshot.repos)) return null;
    return computeSinceLastReviewDiff(bridge, cwd, snapshot);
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
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.removeItem(TURNS_STORAGE_KEY);
        localStorage.removeItem(CHECKPOINTS_STORAGE_KEY);
        localStorage.removeItem(READ_PROGRESS_STORAGE_KEY);
        localStorage.removeItem(LAST_REVIEWED_STORAGE_KEY);
        localStorage.removeItem(HUNK_REVERTS_STORAGE_KEY);
      }
    } catch {
      // ignore
    }
    set({
      turnsBySession: {},
      checkpointsBySession: {},
      readProgressBySession: {},
      lastReviewedBySession: {},
      hunkRevertsBySession: {},
    });
  },
}));
