import type { Bridge, TreeDiffStatus, TreeRestoreResult } from "../bridge/types";
import { msg } from "../locale";
import {
  hasValidTree,
  joinWorkspaceRelPath,
  normalizeReviewPath,
  toRepoTreeRefs,
} from "./ledger";
import type { Checkpoint, CheckpointKind, RepoTreeRef, TurnRecord } from "./types";

export type UnifiedCheckpointKind = CheckpointKind | "turn_start";

export interface UnifiedCheckpoint {
  id: string;
  sessionKey: string;
  cwd: string;
  label: string;
  kind: UnifiedCheckpointKind;
  createdAtMs: number;
  repos: RepoTreeRef[];
  turnIndex?: number;
  turnKey?: string;
}

export type RestoreChangeOrigin = "later_ai_turns" | "outside_turns";

// Generated labels are stored in the source language so saved checkpoints do not
// depend on the interface language that was active when they were created.
// Custom labels are returned as written.
export function displayCheckpointLabel(label: string): string {
  if (label === "会话开始") return msg("会话开始");
  const manual = /^手动检查点 (\d{2}:\d{2})$/.exec(label);
  if (manual) return msg("手动检查点 {time}", { time: manual[1] });
  const backup = /^恢复前自动备份（.+）$/.exec(label);
  if (backup) return msg("恢复前自动备份（{label}）", { label: displayCheckpointLabel(backup[1]) });
  return label;
}

export interface RestorePreviewFile {
  repoRelPath: string;
  path: string;
  oldPath: string | null;
  workspaceRelPath: string;
  status: TreeDiffStatus;
  additions: number | null;
  deletions: number | null;
  isBinary: boolean;
  origin: RestoreChangeOrigin;
  laterTurns: { turnKey: string; turnIndex: number; promptPreview: string }[];
  hasOutsideEdits: boolean;
}

export interface RestorePreview {
  checkpointId: string;
  checkpointLabel: string;
  cwd: string;
  targetRepos: RepoTreeRef[];
  aiTurnFiles: RestorePreviewFile[];
  outsideTurnFiles: RestorePreviewFile[];
  allFiles: RestorePreviewFile[];
  generatedAtMs: number;
}

export interface RestoreExecutionResult {
  ok: boolean;
  preRestoreCheckpoint: Checkpoint | null;
  results: TreeRestoreResult[];
  restoredCount: number;
  removedCount: number;
  skippedCount: number;
  errorMessage: string | null;
}

export function listSessionCheckpoints(
  explicitCheckpoints: readonly Checkpoint[],
  sessionTurns: readonly TurnRecord[],
): UnifiedCheckpoint[] {
  const list: UnifiedCheckpoint[] = [];

  for (const cp of explicitCheckpoints) {
    if (!hasValidTree(cp.repos)) continue;
    list.push({
      id: cp.id,
      sessionKey: cp.sessionKey,
      cwd: cp.cwd,
      label: cp.label,
      kind: cp.kind,
      createdAtMs: cp.createdAtMs,
      repos: cp.repos,
    });
  }

  for (const turn of sessionTurns) {
    if (!hasValidTree(turn.start)) continue;
    const preview = turn.promptPreview.trim();
    const label = preview
      ? msg("第 {turn} 轮前 · {preview}", {
          turn: turn.turnIndex + 1,
          preview: `${preview.slice(0, 32)}${preview.length > 32 ? "…" : ""}`,
        })
      : msg("第 {turn} 轮前", { turn: turn.turnIndex + 1 });
    list.push({
      id: `turn-start:${turn.key}`,
      sessionKey: turn.sessionKey,
      cwd: turn.cwd,
      label,
      kind: "turn_start",
      createdAtMs: turn.startedAtMs,
      repos: turn.start,
      turnIndex: turn.turnIndex,
      turnKey: turn.key,
    });
  }

  list.sort((a, b) => b.createdAtMs - a.createdAtMs);
  return list;
}

function findRepoTree(repos: readonly RepoTreeRef[] | null | undefined, repoRelPath: string): string | null {
  if (!repos) return null;
  const target = normalizeReviewPath(repoRelPath) || ".";
  const hit = repos.find((r) => (normalizeReviewPath(r.relPath) || ".") === target);
  return hit?.tree ?? null;
}

/**
 * Diff `checkpoint -> now` and classify every affected file into:
 * - "later_ai_turns" (modified only by AI turns after the checkpoint)
 * - "outside_turns" (modified outside any recorded turn, e.g. manual edits, or edited again after the last turn)
 */
export async function buildRestorePreview(
  diffBridge: Pick<Bridge, "reviewTreeDiffFiles">,
  cwd: string,
  checkpoint: UnifiedCheckpoint,
  sessionTurns: readonly TurnRecord[],
): Promise<RestorePreview> {
  const sortedTurns = [...sessionTurns].sort((a, b) => a.turnIndex - b.turnIndex);

  const laterTurns = sortedTurns.filter((turn) => {
    if (checkpoint.turnIndex !== undefined) {
      return turn.turnIndex >= checkpoint.turnIndex;
    }
    return turn.startedAtMs >= checkpoint.createdAtMs || (turn.endedAtMs ?? 0) >= checkpoint.createdAtMs;
  });

  // Index files touched by later AI turns
  const turnsByFile = new Map<string, { turnKey: string; turnIndex: number; promptPreview: string }[]>();
  for (const turn of laterTurns) {
    for (const file of turn.files) {
      const wsPath = normalizeReviewPath(file.workspaceRelPath);
      const list = turnsByFile.get(wsPath) ?? [];
      if (!list.some((item) => item.turnKey === turn.key)) {
        list.push({
          turnKey: turn.key,
          turnIndex: turn.turnIndex,
          promptPreview: turn.promptPreview,
        });
      }
      turnsByFile.set(wsPath, list);
      if (file.oldPath) {
        const oldWs = joinWorkspaceRelPath(file.repoRelPath, file.oldPath);
        const oldList = turnsByFile.get(oldWs) ?? [];
        if (!oldList.some((item) => item.turnKey === turn.key)) {
          oldList.push({
            turnKey: turn.key,
            turnIndex: turn.turnIndex,
            promptPreview: turn.promptPreview,
          });
        }
        turnsByFile.set(oldWs, oldList);
      }
    }
  }

  // Detect files modified outside turns (in gaps between turns or after the last completed turn)
  const outsideModifiedFiles = new Set<string>();
  const allFiles: RestorePreviewFile[] = [];

  for (const targetRepo of checkpoint.repos) {
    if (!targetRepo.tree) continue;

    let diffTargetToNow;
    try {
      diffTargetToNow = await diffBridge.reviewTreeDiffFiles(
        cwd,
        targetRepo.relPath,
        targetRepo.tree,
        null,
      );
    } catch {
      continue;
    }

    if (diffTargetToNow.files.length === 0) continue;

    const currentTree = diffTargetToNow.targetTree;

    // 1. Check gap between checkpoint -> first later turn's start
    const completedLaterTurns = laterTurns.filter((t) => hasValidTree(t.end));
    if (laterTurns.length > 0) {
      const firstStartTree = findRepoTree(laterTurns[0].start, targetRepo.relPath);
      if (firstStartTree && firstStartTree !== targetRepo.tree) {
        try {
          const preGap = await diffBridge.reviewTreeDiffFiles(
            cwd,
            targetRepo.relPath,
            targetRepo.tree,
            firstStartTree,
          );
          for (const f of preGap.files) {
            outsideModifiedFiles.add(joinWorkspaceRelPath(targetRepo.relPath, f.path));
          }
        } catch {
          // ignore gap check failure
        }
      }

      // 2. Check gaps between consecutive later turns (prev.end -> next.start)
      for (let i = 0; i < laterTurns.length - 1; i += 1) {
        const prevEnd = findRepoTree(laterTurns[i].end, targetRepo.relPath);
        const nextStart = findRepoTree(laterTurns[i + 1].start, targetRepo.relPath);
        if (prevEnd && nextStart && prevEnd !== nextStart) {
          try {
            const interGap = await diffBridge.reviewTreeDiffFiles(
              cwd,
              targetRepo.relPath,
              prevEnd,
              nextStart,
            );
            for (const f of interGap.files) {
              outsideModifiedFiles.add(joinWorkspaceRelPath(targetRepo.relPath, f.path));
            }
          } catch {
            // ignore gap check failure
          }
        }
      }
    }

    // 3. Check edits made after the latest completed turn's end tree -> now
    const lastCompleted = completedLaterTurns[completedLaterTurns.length - 1];
    const lastEndTree = lastCompleted ? findRepoTree(lastCompleted.end, targetRepo.relPath) : null;
    if (lastEndTree && lastEndTree !== currentTree) {
      try {
        const postGap = await diffBridge.reviewTreeDiffFiles(
          cwd,
          targetRepo.relPath,
          lastEndTree,
          currentTree,
        );
        for (const f of postGap.files) {
          outsideModifiedFiles.add(joinWorkspaceRelPath(targetRepo.relPath, f.path));
        }
      } catch {
        // ignore post-gap check failure
      }
    }

    for (const f of diffTargetToNow.files) {
      const wsPath = joinWorkspaceRelPath(targetRepo.relPath, f.path);
      const matchedTurns = turnsByFile.get(wsPath) ?? [];
      const hasOutsideEdits = matchedTurns.length === 0 || outsideModifiedFiles.has(wsPath);
      const origin: RestoreChangeOrigin = hasOutsideEdits ? "outside_turns" : "later_ai_turns";

      allFiles.push({
        repoRelPath: targetRepo.relPath,
        path: f.path,
        oldPath: f.oldPath,
        workspaceRelPath: wsPath,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        isBinary: f.isBinary,
        origin,
        laterTurns: matchedTurns,
        hasOutsideEdits,
      });
    }
  }

  const aiTurnFiles = allFiles.filter((f) => f.origin === "later_ai_turns");
  const outsideTurnFiles = allFiles.filter((f) => f.origin === "outside_turns");

  return {
    checkpointId: checkpoint.id,
    checkpointLabel: checkpoint.label,
    cwd,
    targetRepos: [...checkpoint.repos],
    aiTurnFiles,
    outsideTurnFiles,
    allFiles,
    generatedAtMs: Date.now(),
  };
}

/**
 * Automatically capture a `pre_restore` safety checkpoint, then restore working files
 * for every repo in `checkpoint.repos` (or filtered to `opts.files` workspace-relative paths).
 */
export async function executeRestoreCheckpoint(
  restoreBridge: Pick<Bridge, "reviewCaptureTrees" | "reviewRestoreTree">,
  cwd: string,
  sessionKey: string,
  checkpoint: UnifiedCheckpoint,
  opts?: { files?: string[] | null; now?: number },
): Promise<RestoreExecutionResult> {
  const now = opts?.now ?? Date.now();

  // 1. Always capture a safety `pre_restore` checkpoint before mutating any working file
  let preRestoreCheckpoint: Checkpoint | null = null;
  try {
    const capture = await restoreBridge.reviewCaptureTrees(cwd);
    const repos = toRepoTreeRefs(capture);
    if (hasValidTree(repos)) {
      preRestoreCheckpoint = {
        id: `cp-prerestore-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        sessionKey,
        cwd,
        label: `恢复前自动备份（${checkpoint.label.slice(0, 24)}）`,
        kind: "pre_restore",
        createdAtMs: now,
        repos,
      };
    }
  } catch {
    // Proceed even if pre-capture failed? Actually safetyTree from reviewRestoreTree also exists,
    // so we'll build a fallback pre_restore checkpoint from safetyTree if needed.
  }

  const selectedWsFiles = opts?.files
    ? new Set(opts.files.map((p) => normalizeReviewPath(p)))
    : null;

  const results: TreeRestoreResult[] = [];
  const safetyRepos: RepoTreeRef[] = [];
  let allOk = true;
  let errorMessage: string | null = null;

  for (const repo of checkpoint.repos) {
    if (!repo.tree) continue;

    let repoFiles: string[] | null = null;
    if (selectedWsFiles) {
      const repoNorm = normalizeReviewPath(repo.relPath);
      const matched: string[] = [];
      for (const wsPath of selectedWsFiles) {
        if (!repoNorm || repoNorm === ".") {
          matched.push(wsPath);
        } else if (wsPath.startsWith(`${repoNorm}/`)) {
          matched.push(wsPath.slice(repoNorm.length + 1));
        }
      }
      if (matched.length === 0) continue;
      repoFiles = matched;
    }

    try {
      const res = await restoreBridge.reviewRestoreTree(
        cwd,
        repo.relPath,
        repo.tree,
        repoFiles,
        repo.excludedPaths,
      );
      results.push(res);
      if (res.safetyTree) {
        safetyRepos.push({
          relPath: repo.relPath,
          head: repo.head,
          tree: res.safetyTree,
          excludedPaths: [...repo.excludedPaths],
          error: null,
        });
      }
      if (!res.ok) {
        allOk = false;
        if (!errorMessage) errorMessage = res.message || msg("恢复检查点失败");
      }
    } catch (error) {
      allOk = false;
      const msg = error instanceof Error ? error.message : String(error);
      if (!errorMessage) errorMessage = msg;
    }
  }

  if (!preRestoreCheckpoint && hasValidTree(safetyRepos)) {
    preRestoreCheckpoint = {
      id: `cp-prerestore-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      sessionKey,
      cwd,
      label: `恢复前自动备份（${checkpoint.label.slice(0, 24)}）`,
      kind: "pre_restore",
      createdAtMs: now,
      repos: safetyRepos,
    };
  }

  const restoredCount = results.reduce((sum, r) => sum + r.restored.length, 0);
  const removedCount = results.reduce((sum, r) => sum + r.removed.length, 0);
  const skippedCount = results.reduce((sum, r) => sum + r.skipped.length, 0);

  return {
    ok: allOk,
    preRestoreCheckpoint,
    results,
    restoredCount,
    removedCount,
    skippedCount,
    errorMessage,
  };
}
