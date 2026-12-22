import type { WorktreeRepoInfo } from "../bridge/types";
import { fallbackRemoteBase } from "../git/branch-actions";
import { msg } from "../locale";

export function displayRef(fullRef: string): string {
  return fullRef.replace(/^refs\/remotes\//, "").replace(/^refs\/heads\//, "");
}

const MAX_SPACE_NAME_CHARS = 80;

export function validateSpaceName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return msg("空间名称不能为空");
  if ([...trimmed].length > MAX_SPACE_NAME_CHARS) return msg("空间名称过长（最多 80 个字符）");
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..")) {
    return msg("空间名称不能包含路径分隔符或 ..");
  }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return msg("空间名称包含非法字符");
  if (trimmed.startsWith("-") || trimmed.startsWith(".")) {
    return msg("空间名称不能以 - 或 . 开头");
  }
  return null;
}

export interface RepoBaseResolution {
  relPath: string;
  baseRef: string | null;
  error: string | null;
}

function repoHasRef(repo: WorktreeRepoInfo, ref: string): boolean {
  return repo.remoteBranches.includes(ref) || repo.localBranches.includes(ref);
}

export function resolveRepoBases(
  repos: WorktreeRepoInfo[],
  selected: string[],
  unifiedBase: string | null,
  overrides: Record<string, string>,
  branch: string,
): RepoBaseResolution[] {
  const branchRef = `refs/heads/${branch}`;
  return selected.map((relPath) => {
    const repo = repos.find((r) => r.relPath === relPath);
    if (!repo) return { relPath, baseRef: null, error: msg("仓库不存在") };

    const override = overrides[relPath];
    const attempted = override ?? unifiedBase;
    let baseRef: string | null = null;
    let error: string | null = null;
    if (attempted && repoHasRef(repo, attempted)) {
      baseRef = attempted;
    } else {
      error = msg("没有 {base}，请单独选择基线", {
        base: attempted ? displayRef(attempted) : msg("可用基线"),
      });
    }
    if (branch && repo.localBranches.includes(branchRef)) {
      error = msg("已存在同名分支 {branch}", { branch });
    }
    return { relPath, baseRef, error };
  });
}

export function pickDefaultBase(
  repos: WorktreeRepoInfo[],
  remembered?: string,
): string | null {
  if (
    remembered &&
    repos.some((r) => r.remoteBranches.includes(remembered) || r.localBranches.includes(remembered))
  ) {
    return remembered;
  }
  const freq = new Map<string, number>();
  for (const repo of repos) {
    if (repo.defaultBase) freq.set(repo.defaultBase, (freq.get(repo.defaultBase) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [ref, count] of freq) {
    if (count > bestCount) {
      best = ref;
      bestCount = count;
    }
  }
  if (best) return best;
  const first = repos[0];
  if (!first) return null;
  return fallbackRemoteBase(first.remoteBranches) ?? first.localBranches[0] ?? null;
}

export interface NestedWorktreeSpace<S, G> {
  space: S;
  group: G;
}

export type GroupWithSpaces<G, S> = G & { spaces: NestedWorktreeSpace<S, G>[] };

export function nestWorktreeSpaces<
  G extends { cwd: string; time: number },
  S extends { path: string; parentCwd: string },
>(
  groups: G[],
  spaces: S[],
  createGroup: (cwd: string) => G,
): GroupWithSpaces<G, S>[] {
  const spaceByPath = new Map(spaces.map((s) => [s.path, s]));
  const groupByCwd = new Map(groups.map((g) => [g.cwd, g]));
  const topGroups = new Map<string, GroupWithSpaces<G, S>>();
  const attachments = new Map<string, { space: S; group: G }[]>();

  const attach = (space: S, group: G) => {
    const list = attachments.get(space.parentCwd) ?? [];
    list.push({ space, group });
    attachments.set(space.parentCwd, list);
  };

  for (const group of groups) {
    const space = spaceByPath.get(group.cwd);
    if (space) {
      spaceByPath.delete(group.cwd);
      attach(space, group);
    } else {
      topGroups.set(group.cwd, { ...group, spaces: [] });
    }
  }
  for (const [spacePath, space] of spaceByPath) {
    attach(space, createGroup(spacePath));
  }

  for (const [parentCwd, list] of attachments) {
    let parent = topGroups.get(parentCwd);
    if (!parent) {
      parent = { ...(groupByCwd.get(parentCwd) ?? createGroup(parentCwd)), spaces: [] };
      topGroups.set(parentCwd, parent);
    }
    for (const att of list) {
      parent.spaces.push(att);
      if (att.group.time > parent.time) parent.time = att.group.time;
    }
    parent.spaces.sort((a, b) => a.space.path.localeCompare(b.space.path));
  }

  return [...topGroups.values()];
}
