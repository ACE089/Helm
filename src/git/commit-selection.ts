import type { RepoSummary } from "../bridge/types";

type Repository = Pick<RepoSummary, "relPath" | "branch" | "detached">;
type ChangedFile = { path: string };

export function commitFileKey(repo: Repository, path: string): string {
  return JSON.stringify([repo.relPath, repo.branch, repo.detached, path]);
}

// A group checkbox operates on just the visible paths in that group.
export function toggleCommitFiles(
  selection: ReadonlySet<string>,
  repo: Repository,
  files: readonly ChangedFile[],
): ReadonlySet<string> {
  const keys = files.map(({ path }) => commitFileKey(repo, path));
  const remove = keys.every((key) => selection.has(key));
  const next = new Set(selection);
  for (const key of keys) {
    if (remove) next.delete(key);
    else next.add(key);
  }
  return next;
}

// Do not revive an old checkmark if a path disappears and changes again later.
export function retainCommitFiles(
  selection: ReadonlySet<string>,
  repos: readonly (Repository & { staged: ChangedFile[]; unstaged: ChangedFile[] })[],
): ReadonlySet<string> {
  if (!selection.size) return selection;
  const next = new Set<string>();
  for (const repo of repos) {
    for (const files of [repo.staged, repo.unstaged]) {
      for (const { path } of files) {
        const key = commitFileKey(repo, path);
        if (selection.has(key)) next.add(key);
      }
    }
  }
  return next.size === selection.size ? selection : next;
}
