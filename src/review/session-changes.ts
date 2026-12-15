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
  const readOnlyTurnKeys = new Set<string>();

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

    if (isReadOnlyAssistantTurn(entry.assistants)) {
      const matched = matchTurnForAssistantGroup(doneTurns, {
        userItemId: currentUserId,
        turnIndex: currentTurnIndex,
        promptText: currentPromptText,
      });
      if (matched) {
        readOnlyTurnKeys.add(matched.key);
      }
    }
  }

  return doneTurns.filter((turn) => !readOnlyTurnKeys.has(turn.key));
}

function sumNullableCounts(a: number | null, b: number | null): number | null {
  if (a === null && b === null) return null;
  return (a ?? 0) + (b ?? 0);
}

function mergeStatus(first: TreeDiffStatus, next: TreeDiffStatus): TreeDiffStatus {
  if (next === "deleted") return "deleted";
  if (first === "added") return "added";
  return next;
}

/**
 * Aggregates per-turn file changes across all active session turns,
 * deduplicating by `repoRelPath::path` across both single-repo and multi-repo
 * workspaces.
 */
export function aggregateSessionTurnFiles(
  activeTurns: readonly TurnRecord[],
): AggregatedSessionFile[] {
  const sortedTurns = [...activeTurns].sort(
    (a, b) => a.turnIndex - b.turnIndex || a.startedAtMs - b.startedAtMs,
  );

  const byKey = new Map<string, AggregatedSessionFile>();

  for (const turn of sortedTurns) {
    for (const tf of turn.files) {
      const repoNorm = normalizeReviewPath(tf.repoRelPath) || ".";
      const fileNorm = normalizeReviewPath(tf.path);
      const key = `${repoNorm}::${fileNorm}`;
      const existing = byKey.get(key);

      if (!existing) {
        byKey.set(key, {
          key,
          repoRelPath: tf.repoRelPath,
          path: tf.path,
          oldPath: tf.oldPath,
          workspaceRelPath: tf.workspaceRelPath,
          status: tf.status,
          additions: tf.additions,
          deletions: tf.deletions,
          isBinary: tf.isBinary,
          firstTurn: turn,
          lastTurn: turn,
          latestFile: tf,
          turnCount: 1,
        });
        continue;
      }

      existing.status = mergeStatus(existing.status, tf.status);
      existing.additions = sumNullableCounts(existing.additions, tf.additions);
      existing.deletions = sumNullableCounts(existing.deletions, tf.deletions);
      existing.isBinary = existing.isBinary || tf.isBinary;
      existing.lastTurn = turn;
      existing.latestFile = tf;
      existing.turnCount += 1;
    }
  }

  return [...byKey.values()];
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
