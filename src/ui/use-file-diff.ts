import { useEffect, useState } from "react";
import { bridge } from "../bridge";
import type { GitFileDiff, RepoFileChange, RepoSummary } from "../bridge/types";

interface DiffResult {
  key: string;
  revision: string | RepoSummary;
  data: GitFileDiff | null;
  error: string | null;
}

// All three viewers keep the last successful result while the same file is
// revalidated. Swapping in a loading placeholder would clamp the scroll offset.
export function useFileDiff(
  cwd: string,
  repo: RepoSummary,
  file: RepoFileChange,
  loadDiff?: () => Promise<GitFileDiff | null>,
  loadDiffKey?: string,
) {
  const key = JSON.stringify([
    cwd, repo.relPath, repo.branch, file.path, file.oldPath, file.staged, file.status,
    file.worktreeHash, file.additions, file.deletions, loadDiffKey,
  ]);
  // With no content stamp (e.g. untracked files), recheck on the next snapshot.
  const revision = loadDiffKey ?? (file.worktreeHash && repo.indexStamp ? repo.indexStamp : repo);
  const [result, setResult] = useState<DiffResult>();

  useEffect(() => {
    if (result?.key === key && result.revision === revision && !result.error) return;
    let cancelled = false;
    const promise = loadDiff
      ? loadDiff()
      : bridge.gitFileDiff(cwd, repo.relPath, file.path, file.staged, file.status === "untracked");
    promise.then(
      (data) => {
        if (!cancelled) setResult({ key, revision, data, error: null });
      },
      (err: unknown) => {
        if (cancelled) return;
        const error = err && typeof err === "object" && "message" in err ? String(err.message) : String(err);
        setResult({ key, revision, data: null, error });
      },
    );
    return () => { cancelled = true; };
  }, [key, revision]);

  const current = result?.key === key ? result : null;
  return { key, diffData: current?.data ?? null, error: current?.error ?? null, loading: !current };
}
