import type { GitFileDiff, HunkPatchSpec, TreeDiffStatus } from "../bridge/types";

/**
 * Review ledger: what each turn of a session really changed.
 *
 * A capture (bridge.reviewCaptureTrees) stores every repo's working tree as a git tree object. The
 * ledger keeps, per turn, the trees captured at turn start and turn end plus the real diff between
 * them, so an old turn still shows the lines it added or removed at that time.
 */

/** One repo's working tree captured at one moment. */
export interface RepoTreeRef {
  /** Repo path relative to the workspace cwd ("." = the cwd itself). */
  relPath: string;
  head: string | null;
  /** Tree object id, or null when the capture failed (see `error`). */
  tree: string | null;
  /** Untracked files that were too large to capture and are therefore not in the tree. */
  excludedPaths: string[];
  error: string | null;
}

export interface TurnFile {
  /** Repo-relative path on the "end" side (the new path for renames). */
  path: string;
  oldPath: string | null;
  /** Path relative to the workspace cwd. */
  workspaceRelPath: string;
  repoRelPath: string;
  status: TreeDiffStatus;
  additions: number | null;
  deletions: number | null;
  isBinary: boolean;
  /** Hunks of diff(turn start → turn end). Null when they were not stored (binary, over budget, failed). */
  diff: GitFileDiff | null;
}

export type TurnStatus = "running" | "done";

export interface TurnRecord {
  /** `${sessionKey}#${turnIndex}` */
  key: string;
  sessionKey: string;
  cwd: string;
  /** 0-based index of the turn's user message among the user items of the session. */
  turnIndex: number;
  /** Chat item id of the user message that started the turn (only valid in the live session). */
  userItemId: string;
  /** Short stable hash of the user prompt; validates the record after a history replay. */
  promptHash: string;
  promptPreview: string;
  status: TurnStatus;
  startedAtMs: number;
  endedAtMs: number | null;
  start: RepoTreeRef[];
  end: RepoTreeRef[] | null;
  files: TurnFile[];
  /** True when hunks were dropped for some files to stay inside the storage budget. */
  hunksDropped: boolean;
}

export type CheckpointKind = "session_start" | "manual" | "pre_restore";

/** A restorable capture. Every turn start is implicitly a checkpoint ("before turn N"). */
export interface Checkpoint {
  id: string;
  sessionKey: string;
  cwd: string;
  label: string;
  kind: CheckpointKind;
  createdAtMs: number;
  repos: RepoTreeRef[];
}

/** A hunk that was reverted (or re-applied) in a working file, so the action can be undone. */
export interface HunkRevertRecord {
  id: string;
  sessionKey: string;
  cwd: string;
  repoRelPath: string;
  workspaceRelPath: string;
  /** The patch exactly as it was applied: `find` = lines present before, `replace` = lines written. */
  patch: HunkPatchSpec;
  appliedAtMs: number;
  appliedAtLine: number | null;
  /** Display label, e.g. the hunk header. */
  label: string;
}
