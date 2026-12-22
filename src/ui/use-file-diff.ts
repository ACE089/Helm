import { useCallback, useEffect, useState } from "react";
import { bridge } from "../bridge";
import type { GitFileDiff, RepoFileChange, RepoSummary } from "../bridge/types";

interface DiffResult {
  targetKey: string;
  contentKey: string;
  revision: string | RepoSummary;
  attempt: number;
  data: GitFileDiff | null;
  error: string | null;
}

export function diffTargetKey(
  cwd: string,
  repoRelPath: string,
  filePath: string,
  staged: boolean,
  loadDiffKey?: string,
): string {
  return JSON.stringify([cwd, repoRelPath, filePath, staged, loadDiffKey ?? null]);
}

// All three viewers keep the last successful result while the same file is
// revalidated (including when its worktree hash or line counts update on live
// edits). Swapping in a loading placeholder would flash empty and clamp scroll.
export function useFileDiff(
  cwd: string,
  repo: RepoSummary,
  file: RepoFileChange,
  loadDiff?: () => Promise<GitFileDiff | null>,
  loadDiffKey?: string,
) {
  const targetKey = diffTargetKey(cwd, repo.relPath, file.path, file.staged, loadDiffKey);
  const contentKey = JSON.stringify([
    targetKey, repo.branch, file.oldPath, file.status,
    file.worktreeHash, file.additions, file.deletions,
  ]);
  // With no content stamp (e.g. untracked files), recheck on the next snapshot.
  const revision = loadDiffKey ?? (file.worktreeHash && repo.indexStamp ? repo.indexStamp : repo);
  const [result, setResult] = useState<DiffResult>();
  const [attempt, setAttempt] = useState(0);

  const retry = useCallback(() => {
    setAttempt((n) => n + 1);
  }, []);

  useEffect(() => {
    if (
      result?.targetKey === targetKey &&
      result.contentKey === contentKey &&
      result.revision === revision &&
      result.attempt === attempt &&
      !result.error
    ) {
      return;
    }
    let cancelled = false;
    const promise = loadDiff
      ? loadDiff()
      : bridge.gitFileDiff(cwd, repo.relPath, file.path, file.staged, file.status === "untracked");
    promise.then(
      (data) => {
        if (!cancelled) {
          setResult({ targetKey, contentKey, revision, attempt, data, error: null });
        }
      },
      (err: unknown) => {
        if (cancelled) return;
        const error = err && typeof err === "object" && "message" in err ? String(err.message) : String(err);
        setResult((prev) => ({
          targetKey,
          contentKey,
          revision,
          attempt,
          data: prev?.targetKey === targetKey ? prev.data : null,
          error,
        }));
      },
    );
    return () => { cancelled = true; };
  }, [targetKey, contentKey, revision, attempt]);

  const current = result?.targetKey === targetKey ? result : null;
  return {
    key: targetKey,
    diffData: current?.data ?? null,
    error: current?.error ?? null,
    loading: !current,
    retry,
  };
}
