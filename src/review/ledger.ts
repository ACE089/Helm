import type {
  Bridge,
  GitFileDiff,
  TreeDiffStatus,
  TreeFileDiff,
  WorkspaceTreeCapture,
} from "../bridge/types";
import type { Checkpoint, RepoTreeRef, TurnFile, TurnRecord } from "./types";

export const DEFAULT_LEDGER_STORAGE_BUDGET_CHARS = 1_600_000;
export const MAX_PERSISTED_SESSIONS = 60;
export const MAX_PERSISTED_TURNS_PER_SESSION = 80;
export const DEFAULT_MAX_FILES_WITH_HUNKS = 40;
export const DEFAULT_MAX_HUNK_BYTES_PER_TURN = 256 * 1024;
const MAX_RAW_SNIPPET_CHARS = 8_192;

export interface ComputeTurnDiffOptions {
  maxFilesWithHunks?: number;
  maxHunkBytesPerTurn?: number;
}

export interface BaselineDiffFile {
  repoRelPath: string;
  path: string;
  oldPath: string | null;
  workspaceRelPath: string;
  status: TreeDiffStatus;
  additions: number | null;
  deletions: number | null;
  isBinary: boolean;
  baseTree: string;
  targetTree: string;
}

export interface BaselineDiffSummary {
  cwd: string;
  baseRepos: RepoTreeRef[];
  files: BaselineDiffFile[];
  totalAdditions: number;
  totalDeletions: number;
  truncated: boolean;
  computedAtMs: number;
}

export function normalizeReviewPath(value: string): string {
  const cleaned = value
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .replace(/\/{2,}/g, "/")
    .replace(/\/+$/, "");
  return cleaned;
}

export function joinWorkspaceRelPath(repoRelPath: string, filePath: string): string {
  const normRepo = normalizeReviewPath(repoRelPath);
  const normFile = normalizeReviewPath(filePath);
  if (!normRepo || normRepo === ".") return normFile;
  if (!normFile) return normRepo;
  return `${normRepo}/${normFile}`;
}

/** Deterministic FNV-1a 32-bit hex hash. */
export function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function computePromptHash(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  return fnv1aHex(normalized);
}

export function makePromptPreview(text: string, maxLen = 80): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function makeTurnKey(sessionKey: string, turnIndex: number): string {
  return `${sessionKey}#${turnIndex}`;
}

export function resolveSessionKey(tab: { id: string; chat: { sessionId?: string } }): string {
  return tab.chat.sessionId || tab.id;
}

export function toRepoTreeRefs(capture: WorkspaceTreeCapture): RepoTreeRef[] {
  return capture.repos.map((repo) => ({
    relPath: repo.relPath,
    head: repo.head,
    tree: repo.tree,
    excludedPaths: [...repo.excludedPaths],
    error: repo.error,
  }));
}

export function hasValidTree(repos: readonly RepoTreeRef[] | null | undefined): boolean {
  return Boolean(repos && repos.some((r) => typeof r.tree === "string" && r.tree.length > 0));
}

export function areTreeCapturesEqual(
  a: readonly RepoTreeRef[],
  b: readonly RepoTreeRef[],
): boolean {
  if (a.length !== b.length) return false;
  const bMap = new Map<string, string | null>();
  for (const repo of b) {
    bMap.set(normalizeReviewPath(repo.relPath) || ".", repo.tree);
  }
  for (const repo of a) {
    const key = normalizeReviewPath(repo.relPath) || ".";
    if (!bMap.has(key) || bMap.get(key) !== repo.tree) return false;
  }
  return true;
}

function compactDiffForStorage(diff: GitFileDiff): GitFileDiff {
  const meta: Pick<GitFileDiff, "oldBlobOid" | "oldPath"> = {};
  if (diff.oldBlobOid !== undefined) meta.oldBlobOid = diff.oldBlobOid;
  if (diff.oldPath !== undefined) meta.oldPath = diff.oldPath;
  if (diff.rawSnippet.length <= MAX_RAW_SNIPPET_CHARS) {
    return {
      repoRelPath: diff.repoRelPath,
      filePath: diff.filePath,
      workspaceRelPath: diff.workspaceRelPath,
      staged: diff.staged,
      hunks: diff.hunks,
      additions: diff.additions,
      deletions: diff.deletions,
      firstChangedLine: diff.firstChangedLine,
      isBinary: diff.isBinary,
      isTruncated: diff.isTruncated,
      rawSnippet: diff.rawSnippet,
      ...meta,
    };
  }
  return {
    repoRelPath: diff.repoRelPath,
    filePath: diff.filePath,
    workspaceRelPath: diff.workspaceRelPath,
    staged: diff.staged,
    hunks: diff.hunks,
    additions: diff.additions,
    deletions: diff.deletions,
    firstChangedLine: diff.firstChangedLine,
    isBinary: diff.isBinary,
    isTruncated: diff.isTruncated,
    rawSnippet: "",
    ...meta,
  };
}

export async function computeTurnDiffFiles(
  diffBridge: Pick<Bridge, "reviewTreeDiffFiles" | "reviewTreeFileDiff">,
  cwd: string,
  start: readonly RepoTreeRef[],
  end: readonly RepoTreeRef[] | null,
  opts?: ComputeTurnDiffOptions,
): Promise<{ files: TurnFile[]; end: RepoTreeRef[]; hunksDropped: boolean }> {
  const maxFilesWithHunks = opts?.maxFilesWithHunks ?? DEFAULT_MAX_FILES_WITH_HUNKS;
  const maxHunkBytesPerTurn = opts?.maxHunkBytesPerTurn ?? DEFAULT_MAX_HUNK_BYTES_PER_TURN;

  const endByRepo = new Map<string, RepoTreeRef>();
  for (const repo of end ?? []) {
    endByRepo.set(normalizeReviewPath(repo.relPath) || ".", repo);
  }

  const files: TurnFile[] = [];
  const resolvedEnd: RepoTreeRef[] = [];
  let hunksDropped = false;
  let fetchedHunkFiles = 0;
  let hunkBytes = 0;

  for (const startRepo of start) {
    const repoKey = normalizeReviewPath(startRepo.relPath) || ".";
    const matchedEnd = endByRepo.get(repoKey);

    if (!startRepo.tree) {
      if (matchedEnd) resolvedEnd.push(matchedEnd);
      else resolvedEnd.push({ ...startRepo });
      continue;
    }

    if (matchedEnd && matchedEnd.tree && matchedEnd.tree === startRepo.tree) {
      resolvedEnd.push(matchedEnd);
      continue;
    }

    try {
      const diffListing = await diffBridge.reviewTreeDiffFiles(
        cwd,
        startRepo.relPath,
        startRepo.tree,
        matchedEnd?.tree ?? null,
      );

      resolvedEnd.push(
        matchedEnd
          ? { ...matchedEnd, tree: matchedEnd.tree ?? diffListing.targetTree }
          : {
              relPath: startRepo.relPath,
              head: startRepo.head,
              tree: diffListing.targetTree,
              excludedPaths: [...startRepo.excludedPaths],
              error: null,
            },
      );

      if (diffListing.truncated) {
        hunksDropped = true;
      }

      for (const entry of diffListing.files) {
        const workspaceRelPath = joinWorkspaceRelPath(startRepo.relPath, entry.path);
        let diff: GitFileDiff | null = null;

        if (!entry.isBinary) {
          if (fetchedHunkFiles < maxFilesWithHunks && hunkBytes < maxHunkBytesPerTurn) {
            try {
              const fetched = await diffBridge.reviewTreeFileDiff(
                cwd,
                startRepo.relPath,
                startRepo.tree,
                diffListing.targetTree,
                entry.path,
                entry.oldPath,
              );
              const compacted = compactDiffForStorage(fetched);
              const approxBytes = JSON.stringify(compacted).length;
              if (hunkBytes + approxBytes <= maxHunkBytesPerTurn) {
                diff = compacted;
                hunkBytes += approxBytes;
                fetchedHunkFiles += 1;
              } else {
                hunksDropped = true;
              }
            } catch {
              hunksDropped = true;
            }
          } else {
            hunksDropped = true;
          }
        }

        files.push({
          path: entry.path,
          oldPath: entry.oldPath,
          workspaceRelPath,
          repoRelPath: startRepo.relPath,
          status: entry.status,
          additions: entry.additions ?? diff?.additions ?? null,
          deletions: entry.deletions ?? diff?.deletions ?? null,
          isBinary: entry.isBinary || Boolean(diff?.isBinary),
          diff,
        });
      }
    } catch {
      resolvedEnd.push(matchedEnd ?? { ...startRepo });
      hunksDropped = true;
    }
  }

  return { files, end: resolvedEnd, hunksDropped };
}

export async function computeDiffFromBaseline(
  diffBridge: Pick<Bridge, "reviewTreeDiffFiles">,
  cwd: string,
  baseline: readonly RepoTreeRef[],
  target?: readonly RepoTreeRef[] | null,
): Promise<BaselineDiffSummary> {
  const targetByRepo = new Map<string, RepoTreeRef>();
  for (const repo of target ?? []) {
    targetByRepo.set(normalizeReviewPath(repo.relPath) || ".", repo);
  }

  const files: BaselineDiffFile[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;
  let truncated = false;

  for (const baseRepo of baseline) {
    if (!baseRepo.tree) continue;
    const repoKey = normalizeReviewPath(baseRepo.relPath) || ".";
    const targetRepo = targetByRepo.get(repoKey);
    if (targetRepo && targetRepo.tree && targetRepo.tree === baseRepo.tree) {
      continue;
    }

    try {
      const listing = await diffBridge.reviewTreeDiffFiles(
        cwd,
        baseRepo.relPath,
        baseRepo.tree,
        targetRepo?.tree ?? null,
      );
      if (listing.truncated) truncated = true;
      for (const entry of listing.files) {
        const workspaceRelPath = joinWorkspaceRelPath(baseRepo.relPath, entry.path);
        totalAdditions += entry.additions ?? 0;
        totalDeletions += entry.deletions ?? 0;
        files.push({
          repoRelPath: baseRepo.relPath,
          path: entry.path,
          oldPath: entry.oldPath,
          workspaceRelPath,
          status: entry.status,
          additions: entry.additions,
          deletions: entry.deletions,
          isBinary: entry.isBinary,
          baseTree: listing.baseTree,
          targetTree: listing.targetTree,
        });
      }
    } catch {
      // Ignore single-repo capture errors so other repos still render
    }
  }

  return {
    cwd,
    baseRepos: [...baseline],
    files,
    totalAdditions,
    totalDeletions,
    truncated,
    computedAtMs: Date.now(),
  };
}

export async function loadBaselineFileDiff(
  diffBridge: Pick<Bridge, "reviewTreeFileDiff">,
  cwd: string,
  file: Pick<BaselineDiffFile, "repoRelPath" | "baseTree" | "targetTree" | "path" | "oldPath">,
): Promise<TreeFileDiff> {
  return diffBridge.reviewTreeFileDiff(
    cwd,
    file.repoRelPath,
    file.baseTree,
    file.targetTree,
    file.path,
    file.oldPath,
  );
}

export function matchTurnForAssistantGroup(
  turns: readonly TurnRecord[],
  opts: {
    userItemId?: string | null;
    turnIndex?: number | null;
    promptText?: string | null;
  },
): TurnRecord | null {
  if (turns.length === 0) return null;

  if (opts.userItemId) {
    const byId = turns.find((turn) => turn.userItemId === opts.userItemId);
    if (byId) return byId;
  }

  const promptHash =
    opts.promptText && opts.promptText.trim().length > 0
      ? computePromptHash(opts.promptText)
      : null;

  if (opts.turnIndex !== undefined && opts.turnIndex !== null) {
    const byIdx = turns.find((turn) => turn.turnIndex === opts.turnIndex);
    if (byIdx) {
      if (!promptHash || !byIdx.promptHash || byIdx.promptHash === promptHash) {
        return byIdx;
      }
    }
    if (promptHash) {
      const hashMatches = turns.filter((turn) => turn.promptHash === promptHash);
      if (hashMatches.length > 0) {
        hashMatches.sort(
          (a, b) => Math.abs(a.turnIndex - opts.turnIndex!) - Math.abs(b.turnIndex - opts.turnIndex!),
        );
        return hashMatches[0];
      }
    }
    return byIdx ?? null;
  }

  if (promptHash) {
    return turns.find((turn) => turn.promptHash === promptHash) ?? null;
  }

  return null;
}

export function getSessionBaselineRepos(
  turns: readonly TurnRecord[],
  checkpoints: readonly Checkpoint[],
): RepoTreeRef[] | null {
  const sessionStartCheckpoint = checkpoints
    .filter((cp) => cp.kind === "session_start" && hasValidTree(cp.repos))
    .sort((a, b) => a.createdAtMs - b.createdAtMs)[0];

  const earliestTurn = turns
    .filter((turn) => hasValidTree(turn.start))
    .sort((a, b) => a.turnIndex - b.turnIndex || a.startedAtMs - b.startedAtMs)[0];

  if (sessionStartCheckpoint && earliestTurn) {
    return sessionStartCheckpoint.createdAtMs <= earliestTurn.startedAtMs
      ? sessionStartCheckpoint.repos
      : earliestTurn.start;
  }
  return sessionStartCheckpoint?.repos ?? earliestTurn?.start ?? null;
}

export function pruneTurnsForBudget(
  turnsBySession: Record<string, TurnRecord[]>,
  maxChars = DEFAULT_LEDGER_STORAGE_BUDGET_CHARS,
): Record<string, TurnRecord[]> {
  // 1. Cap turns per session and cap total sessions by most recent activity
  const sessionEntries = Object.entries(turnsBySession)
    .filter(([, list]) => list.length > 0)
    .map(([sessionKey, list]) => {
      const sorted = [...list].sort((a, b) => a.turnIndex - b.turnIndex || a.startedAtMs - b.startedAtMs);
      const trimmed =
        sorted.length > MAX_PERSISTED_TURNS_PER_SESSION
          ? sorted.slice(sorted.length - MAX_PERSISTED_TURNS_PER_SESSION)
          : sorted;
      const latestTs = trimmed[trimmed.length - 1]?.startedAtMs ?? 0;
      return { sessionKey, turns: trimmed, latestTs };
    })
    .sort((a, b) => b.latestTs - a.latestTs)
    .slice(0, MAX_PERSISTED_SESSIONS);

  const result: Record<string, TurnRecord[]> = {};
  for (const entry of sessionEntries) {
    result[entry.sessionKey] = entry.turns.map((t) => ({
      ...t,
      files: t.files.map((f) => ({ ...f })),
    }));
  }

  let serializedLen = JSON.stringify(result).length;
  if (serializedLen <= maxChars) return result;

  // 2. Drop hunks from oldest turns first while keeping tree refs & file metadata
  const allRefs: { sessionKey: string; index: number; startedAtMs: number; hasHunks: boolean }[] = [];
  for (const [sessionKey, list] of Object.entries(result)) {
    for (let i = 0; i < list.length; i += 1) {
      const hasHunks = list[i].files.some((f) => f.diff !== null);
      if (hasHunks) {
        allRefs.push({ sessionKey, index: i, startedAtMs: list[i].startedAtMs, hasHunks });
      }
    }
  }
  allRefs.sort((a, b) => a.startedAtMs - b.startedAtMs);

  for (const ref of allRefs) {
    if (serializedLen <= maxChars) break;
    const turn = result[ref.sessionKey]?.[ref.index];
    if (!turn) continue;
    let saved = 0;
    const nextFiles = turn.files.map((f) => {
      if (f.diff === null) return f;
      saved += JSON.stringify(f.diff).length;
      return { ...f, diff: null };
    });
    if (saved > 0) {
      result[ref.sessionKey][ref.index] = {
        ...turn,
        files: nextFiles,
        hunksDropped: true,
      };
      serializedLen = Math.max(0, serializedLen - saved);
    }
  }

  serializedLen = JSON.stringify(result).length;
  if (serializedLen <= maxChars) return result;

  // 3. Still over budget: drop oldest sessions/turns entirely
  const flatTurns: { sessionKey: string; key: string; startedAtMs: number }[] = [];
  for (const [sessionKey, list] of Object.entries(result)) {
    for (const turn of list) {
      flatTurns.push({ sessionKey, key: turn.key, startedAtMs: turn.startedAtMs });
    }
  }
  flatTurns.sort((a, b) => a.startedAtMs - b.startedAtMs);

  for (const victim of flatTurns) {
    if (serializedLen <= maxChars) break;
    const list = result[victim.sessionKey];
    if (!list) continue;
    const idx = list.findIndex((t) => t.key === victim.key);
    if (idx < 0) continue;
    const [removed] = list.splice(idx, 1);
    if (list.length === 0) {
      delete result[victim.sessionKey];
    }
    serializedLen = Math.max(0, serializedLen - JSON.stringify(removed).length);
  }

  return result;
}
