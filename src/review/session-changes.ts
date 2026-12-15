import { bridge } from "../bridge";
import type { GitFileDiff, TreeDiffStatus } from "../bridge/types";
import { isInterruptedUserText } from "../chat/reducer";
import { groupChatItems, type AssistantItem } from "../chat/turn-groups";
import type { Block, Item } from "../chat/types";
import { displayPath } from "../format";
import { matchTurnForAssistantGroup, normalizeReviewPath } from "./ledger";
import { useReviewStore } from "./store";
import type { TurnFile, TurnRecord } from "./types";
import { extractChangedFiles, type ChangedFileSummary } from "../ui/ChangesDrawer";

/**
 * Tools known to be strictly read-only. Turns containing only text, thinking,
 * or these tools cannot explain workspace file mutations.
 */
export const READ_ONLY_TOOL_NAMES = new Set([
  "Read",
  "Grep",
  "Glob",
  "WebSearch",
  "WebFetch",
  "AskUserQuestion",
  "TodoWrite",
  "LS",
  "ListDir",
  "list_agents",
  "list_agent_models",
  "listAgents",
]);

export interface AggregatedSessionFile {
  key: string;
  repoRelPath: string;
  path: string;
  oldPath: string | null;
  workspaceRelPath: string;
  status: TreeDiffStatus;
  additions: number | null;
  deletions: number | null;
  isBinary: boolean;
  firstTurn: TurnRecord;
  lastTurn: TurnRecord;
  latestFile: TurnFile;
  turnCount: number;
}

/**
 * Returns true only when an assistant turn has zero subagent blocks and every
 * tool block (if any) belongs to `READ_ONLY_TOOL_NAMES`.
 */
export function isReadOnlyAssistantTurn(assistants: readonly AssistantItem[]): boolean {
  for (const assistant of assistants) {
    for (const block of assistant.blocks) {
      if (block.kind === "subagent") return false;
      if (block.kind === "tool" && !READ_ONLY_TOOL_NAMES.has(block.name)) {
        return false;
      }
    }
  }
  return true;
}

function isRealUserItem(item: Extract<Item, { kind: "user" }>): boolean {
  if (item.inlineReply) return false;
  if (item.images.length === 0 && isInterruptedUserText(item.text)) return false;
  return true;
}

/**
 * Filters completed `TurnRecord` entries with file diffs, excluding any turn
 * that corresponds to a strictly read-only chat turn (so external manual edits
 * overlapping a Q&A turn are not misattributed to the session).
 */
export function filterActiveSessionTurns(
  turns: readonly TurnRecord[],
  chatItems: readonly Item[],
): TurnRecord[] {
  const doneTurns = turns
    .filter((turn) => turn.status === "done" && turn.files.length > 0)
    .sort((a, b) => a.turnIndex - b.turnIndex || a.startedAtMs - b.startedAtMs);

  if (doneTurns.length === 0) return [];
  if (chatItems.length === 0) return doneTurns;

  const entries = groupChatItems(chatItems as Item[], false);
  const turnNonReadOnly = new Map<string, boolean>();

  let currentTurnIndex = -1;
  let currentUserId: string | null = null;
  let currentPromptText: string | null = null;

  for (const entry of entries) {
    if (entry.kind === "user") {
      if (isRealUserItem(entry.item)) {
        currentTurnIndex += 1;
        currentUserId = entry.item.id;
        currentPromptText = entry.item.text;
      }
      continue;
    }
    if (entry.kind !== "assistant_turn" || currentTurnIndex < 0) continue;

    const matched = matchTurnForAssistantGroup(doneTurns, {
      userItemId: currentUserId,
      turnIndex: currentTurnIndex,
      promptText: currentPromptText,
    });
    if (!matched) continue;

    const hasNonReadOnlyWork = !isReadOnlyAssistantTurn(entry.assistants);
    const prev = turnNonReadOnly.get(matched.key) ?? false;
    turnNonReadOnly.set(matched.key, prev || hasNonReadOnlyWork);
  }

  return doneTurns.filter((turn) => turnNonReadOnly.get(turn.key) !== false);
}

function sumNullableCounts(a: number | null, b: number | null): number | null {
  if (a === null && b === null) return null;
  return (a ?? 0) + (b ?? 0);
}

interface AggregatedFileAccumulator {
  key: string;
  repoRelPath: string;
  path: string;
  initialOldPath: string | null;
  workspaceRelPath: string;
  existedBefore: boolean;
  existsAfter: boolean;
  everRenamed: boolean;
  hasExactLineDelta: boolean;
  netLineDelta: number;
  sumAdditions: number | null;
  sumDeletions: number | null;
  isBinary: boolean;
  firstTurn: TurnRecord;
  lastTurn: TurnRecord;
  latestFile: TurnFile;
  turnCount: number;
}

/**
 * Aggregates per-turn file changes across all active session turns,
 * deduplicating by `repoRelPath::path` across both single-repo and multi-repo
 * workspaces while tracking net lifecycle transitions (e.g. dropping files
 * created and later deleted within the same session).
 */
export function aggregateSessionTurnFiles(
  activeTurns: readonly TurnRecord[],
): AggregatedSessionFile[] {
  const sortedTurns = [...activeTurns].sort(
    (a, b) => a.turnIndex - b.turnIndex || a.startedAtMs - b.startedAtMs,
  );

  const byKey = new Map<string, AggregatedFileAccumulator>();

  for (const turn of sortedTurns) {
    for (const tf of turn.files) {
      const repoNorm = normalizeReviewPath(tf.repoRelPath) || ".";
      const fileNorm = normalizeReviewPath(tf.path);
      const key = `${repoNorm}::${fileNorm}`;
      const oldKey =
        tf.status === "renamed" && tf.oldPath
          ? `${repoNorm}::${normalizeReviewPath(tf.oldPath)}`
          : null;

      let existing = byKey.get(key);
      if (!existing && oldKey && oldKey !== key) {
        const renamedFrom = byKey.get(oldKey);
        if (renamedFrom) {
          byKey.delete(oldKey);
          existing = renamedFrom;
          existing.key = key;
          existing.path = tf.path;
          existing.workspaceRelPath = tf.workspaceRelPath;
          if (existing.existedBefore) {
            existing.initialOldPath = existing.initialOldPath ?? tf.oldPath;
            existing.everRenamed = true;
          } else {
            existing.initialOldPath = null;
          }
          byKey.set(key, existing);
        }
      }

      const exactDelta =
        !tf.isBinary && typeof tf.additions === "number" && typeof tf.deletions === "number";
      const delta = exactDelta ? (tf.additions ?? 0) - (tf.deletions ?? 0) : 0;

      if (!existing) {
        byKey.set(key, {
          key,
          repoRelPath: tf.repoRelPath,
          path: tf.path,
          initialOldPath: tf.status === "renamed" ? tf.oldPath : null,
          workspaceRelPath: tf.workspaceRelPath,
          existedBefore: tf.status !== "added",
          existsAfter: tf.status !== "deleted",
          everRenamed: tf.status === "renamed",
          hasExactLineDelta: exactDelta,
          netLineDelta: delta,
          sumAdditions: tf.additions,
          sumDeletions: tf.deletions,
          isBinary: tf.isBinary,
          firstTurn: turn,
          lastTurn: turn,
          latestFile: tf,
          turnCount: 1,
        });
        continue;
      }

      const prevExistsAfter = existing.existsAfter;
      existing.path = tf.path;
      existing.workspaceRelPath = tf.workspaceRelPath;
      existing.existsAfter = tf.status !== "deleted";
      if (tf.status === "renamed") {
        if (existing.existedBefore) {
          existing.initialOldPath = existing.initialOldPath ?? tf.oldPath;
          existing.everRenamed = true;
        } else {
          existing.initialOldPath = null;
        }
      }

      if (!existing.existedBefore && !prevExistsAfter && tf.status === "added") {
        // Recreating a file that didn't exist before this session starts fresh at 0 base lines.
        existing.hasExactLineDelta = exactDelta;
        existing.netLineDelta = delta;
        existing.sumAdditions = tf.additions;
        existing.sumDeletions = tf.deletions;
        existing.isBinary = tf.isBinary;
      } else {
        existing.hasExactLineDelta = existing.hasExactLineDelta && exactDelta;
        if (existing.hasExactLineDelta) {
          existing.netLineDelta += delta;
        }
        existing.sumAdditions = sumNullableCounts(existing.sumAdditions, tf.additions);
        existing.sumDeletions = sumNullableCounts(existing.sumDeletions, tf.deletions);
        existing.isBinary = existing.isBinary || tf.isBinary;
      }

      existing.lastTurn = turn;
      existing.latestFile = tf;
      existing.turnCount += 1;
    }
  }

  const results: AggregatedSessionFile[] = [];
  for (const acc of byKey.values()) {
    // Created and then deleted within the same session -> no remaining net change.
    if (!acc.existedBefore && !acc.existsAfter) continue;

    let status: TreeDiffStatus;
    let oldPath: string | null = null;
    if (!acc.existedBefore && acc.existsAfter) {
      status = "added";
    } else if (acc.existedBefore && !acc.existsAfter) {
      status = "deleted";
    } else if (
      acc.everRenamed &&
      acc.initialOldPath &&
      normalizeReviewPath(acc.initialOldPath) !== normalizeReviewPath(acc.path)
    ) {
      status = "renamed";
      oldPath = acc.initialOldPath;
    } else {
      status = "modified";
    }

    let additions = acc.sumAdditions;
    let deletions = acc.sumDeletions;
    if (acc.turnCount === 1) {
      additions = acc.latestFile.additions;
      deletions = acc.latestFile.deletions;
    } else if (status === "added" && acc.hasExactLineDelta) {
      additions = Math.max(0, acc.netLineDelta);
      deletions = 0;
    } else if (status === "deleted" && acc.hasExactLineDelta) {
      additions = 0;
      deletions = Math.max(0, -acc.netLineDelta);
    }

    results.push({
      key: acc.key,
      repoRelPath: acc.repoRelPath,
      path: acc.path,
      oldPath,
      workspaceRelPath: acc.workspaceRelPath,
      status,
      additions,
      deletions,
      isBinary: acc.isBinary,
      firstTurn: acc.firstTurn,
      lastTurn: acc.lastTurn,
      latestFile: acc.latestFile,
      turnCount: acc.turnCount,
    });
  }

  return results;
}

/**
 * Refines multi-turn aggregated session entries using Git tree diffs between
 * each entry's `firstTurn.start` and `lastTurn.end`, replacing gross per-turn
 * sums with exact net status/line counts and dropping files that reverted to
 * their original state.
 */
export async function resolveNetSessionFiles(
  entries: readonly AggregatedSessionFile[],
): Promise<AggregatedSessionFile[]> {
  const multiTurn = entries.filter(
    (entry) => entry.turnCount > 1 && entry.firstTurn.key !== entry.lastTurn.key,
  );
  if (multiTurn.length === 0) return [...entries];

  interface TreePairQuery {
    cwd: string;
    repoRelPath: string;
    startTree: string;
    endTree: string;
  }

  const queries = new Map<string, TreePairQuery>();
  const entryPairKey = new Map<string, string>();
  const identicalTreeKeys = new Set<string>();

  for (const entry of multiTurn) {
    const startTree = findRepoTree(entry.firstTurn, entry.repoRelPath, "start");
    const endTree = findRepoTree(entry.lastTurn, entry.repoRelPath, "end");
    if (!startTree || !endTree) continue;
    if (startTree === endTree) {
      identicalTreeKeys.add(entry.key);
      continue;
    }
    const repoNorm = normalizeReviewPath(entry.repoRelPath) || ".";
    const pairKey = `${entry.lastTurn.cwd}::${repoNorm}::${startTree}::${endTree}`;
    entryPairKey.set(entry.key, pairKey);
    if (!queries.has(pairKey)) {
      queries.set(pairKey, {
        cwd: entry.lastTurn.cwd,
        repoRelPath: entry.repoRelPath,
        startTree,
        endTree,
      });
    }
  }

  const listings = new Map<
    string,
    { byPath: Map<string, { path: string; oldPath: string | null; status: TreeDiffStatus; additions: number | null; deletions: number | null; isBinary: boolean }>; truncated: boolean }
  >();

  await Promise.all(
    [...queries.entries()].map(async ([pairKey, query]) => {
      try {
        const res = await bridge.reviewTreeDiffFiles(
          query.cwd,
          query.repoRelPath,
          query.startTree,
          query.endTree,
        );
        const byPath = new Map<
          string,
          { path: string; oldPath: string | null; status: TreeDiffStatus; additions: number | null; deletions: number | null; isBinary: boolean }
        >();
        for (const f of res.files) {
          byPath.set(normalizeReviewPath(f.path), f);
        }
        listings.set(pairKey, { byPath, truncated: res.truncated });
      } catch {
        // Keep synchronous aggregation if base/end tree was GC'd or unavailable.
      }
    }),
  );

  const resolved: AggregatedSessionFile[] = [];
  for (const entry of entries) {
    if (identicalTreeKeys.has(entry.key)) continue;
    const pairKey = entryPairKey.get(entry.key);
    if (!pairKey) {
      resolved.push(entry);
      continue;
    }
    const listing = listings.get(pairKey);
    if (!listing) {
      resolved.push(entry);
      continue;
    }
    const netFile = listing.byPath.get(normalizeReviewPath(entry.path));
    if (netFile) {
      resolved.push({
        ...entry,
        status: netFile.status,
        oldPath: netFile.oldPath,
        additions: netFile.additions,
        deletions: netFile.deletions,
        isBinary: netFile.isBinary,
      });
    } else if (listing.truncated) {
      // Listing was truncated so we cannot prove the file reverted to unchanged.
      resolved.push(entry);
    }
    // Otherwise: file has zero net diff between firstTurn.start and lastTurn.end -> omit.
  }

  return resolved;
}

function findRepoTree(turn: TurnRecord, repoRelPath: string, side: "start" | "end"): string | null {
  const repoNorm = normalizeReviewPath(repoRelPath) || ".";
  const list = side === "start" ? turn.start : turn.end;
  const repo = list?.find((item) => (normalizeReviewPath(item.relPath) || ".") === repoNorm);
  return repo?.tree ?? null;
}

/**
 * Loads the net Git diff for an aggregated session file from its earliest
 * `firstTurn.start` tree to its latest `lastTurn.end` tree, working even after
 * changes have been committed.
 */
export async function loadAggregatedSessionFileDiff(
  entry: AggregatedSessionFile,
): Promise<GitFileDiff | null> {
  if (entry.turnCount <= 1 || entry.firstTurn.key === entry.lastTurn.key) {
    return useReviewStore.getState().loadTurnFileDiff(entry.lastTurn, entry.latestFile);
  }
  if (entry.isBinary) return null;

  const firstStartTree = findRepoTree(entry.firstTurn, entry.repoRelPath, "start");
  const lastEndTree = findRepoTree(entry.lastTurn, entry.repoRelPath, "end");

  if (firstStartTree) {
    try {
      return await bridge.reviewTreeFileDiff(
        entry.lastTurn.cwd,
        entry.repoRelPath,
        firstStartTree,
        lastEndTree,
        entry.path,
        entry.oldPath,
      );
    } catch {
      // Fall back to the latest turn diff if the base tree was GC'd or missing.
    }
  }

  return useReviewStore.getState().loadTurnFileDiff(entry.lastTurn, entry.latestFile);
}

/**
 * Converts a completed `TurnRecord`'s files into `ChangedFileSummary[]` so
 * `ChatChangesCard` can summarize command-based or subagent-based edits.
 */
export function turnFilesToChangedSummaries(
  turn: TurnRecord,
  cwd: string,
): ChangedFileSummary[] {
  const cleanCwd = cwd.replace(/\/+$/, "");
  return turn.files.map((tf) => {
    const wsPath = tf.workspaceRelPath || tf.path;
    const absPath = wsPath.startsWith("/") || !cleanCwd ? wsPath : `${cleanCwd}/${wsPath.replace(/^\.\//, "")}`;
    const relPath = displayPath(absPath, cwd) || wsPath;
    const slash = relPath.lastIndexOf("/");
    return {
      filePath: absPath,
      relPath,
      fileName: relPath.slice(slash + 1),
      dirPath: slash > 0 ? relPath.slice(0, slash) : "",
      added: tf.additions ?? tf.diff?.additions ?? 0,
      removed: tf.deletions ?? tf.diff?.deletions ?? 0,
      pending: false,
      operations: [],
    };
  });
}

export function resolveTurnChangesForDisplay(params: {
  toolChangedFiles: ChangedFileSummary[];
  sessionTurns: readonly TurnRecord[];
  turnIsLive: boolean;
  isTurnReadOnly: boolean;
  isLastGroupOfTurn: boolean;
  userItemId: string | null;
  turnIndex: number | null;
  promptText: string | null;
  cwd: string;
}): { matchedLedgerTurn: TurnRecord | null; files: ChangedFileSummary[] } {
  const {
    toolChangedFiles,
    sessionTurns,
    turnIsLive,
    isTurnReadOnly,
    isLastGroupOfTurn,
    userItemId,
    turnIndex,
    promptText,
    cwd,
  } = params;

  if (!turnIsLive && sessionTurns.length > 0 && !isTurnReadOnly) {
    const matched = matchTurnForAssistantGroup(sessionTurns, {
      userItemId,
      turnIndex,
      promptText,
    });
    if (matched && matched.status === "done" && matched.files.length > 0) {
      return {
        matchedLedgerTurn: matched,
        files: isLastGroupOfTurn ? turnFilesToChangedSummaries(matched, cwd) : [],
      };
    }
  }

  return {
    matchedLedgerTurn: null,
    files: toolChangedFiles,
  };
}

export function assistantHasNonReadOnlyWork(blocks: readonly Block[]): boolean {
  return blocks.some(
    (block) =>
      block.kind === "subagent" ||
      (block.kind === "tool" && !READ_ONLY_TOOL_NAMES.has(block.name)),
  );
}

/**
 * Resolves the file change summary shown in a turn's `ChatChangesCard`.
 * Prefers the Git tree-snapshot `TurnRecord` for completed non-read-only turns
 * (matching the Review panel's exact net diff with zero JS diff work), and
 * falls back to `extractChangedFiles` while a turn is live or outside Git.
 */
export function resolveTurnChanges(params: {
  assistants: readonly AssistantItem[];
  isLive: boolean;
  sessionTurns: readonly TurnRecord[];
  turnUser: { id: string; text: string } | null;
  turnIndex: number | null;
  cwd: string;
}): { files: ChangedFileSummary[]; turnKey?: string } {
  const { assistants, isLive, sessionTurns, turnUser, turnIndex, cwd } = params;
  if (!isLive && sessionTurns.length > 0 && !isReadOnlyAssistantTurn(assistants)) {
    const matched = matchTurnForAssistantGroup(sessionTurns, {
      userItemId: turnUser?.id ?? null,
      turnIndex,
      promptText: turnUser?.text ?? null,
    });
    if (matched && matched.status === "done" && matched.files.length > 0) {
      return {
        files: turnFilesToChangedSummaries(matched, cwd),
        turnKey: matched.key,
      };
    }
  }
  return {
    files: extractChangedFiles(assistants, cwd),
  };
}
