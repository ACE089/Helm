import { bridge } from "../bridge";
import type { GitStashEntry, GitStashRequest, RepoSummary } from "../bridge/types";
import { msg } from "../locale";
import { formatGitError } from "./branch-actions";

export interface StashItem { repo: RepoSummary; entry: GitStashEntry }
export interface StashGroup { key: string; title: string; timestamp: number; items: StashItem[] }
export interface StashTarget { repo: RepoSummary; paths: string[] }
export interface StashOutcome { repo: RepoSummary; ok: boolean; message: string }

export function stashFiles(repo: RepoSummary) {
  const paths = new Map<string, boolean>();
  for (const file of [...repo.staged, ...repo.unstaged]) {
    paths.set(file.path, file.status === "untracked");
  }
  return Array.from(paths, ([path, untracked]) => ({ path, untracked }));
}

// One action has one ID. Reflog ordinals move, and users often reuse the same note.
// Keep the ID in Git so workspace moves, restarts and partial pops require no sidecar.
const groupTag = /\s*\[helm:([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\]$/;

export function groupStashes(records: StashItem[]): StashGroup[] {
  const groups = new Map<string, StashGroup>();
  for (const { repo, entry } of records) {
    const tag = groupTag.exec(entry.subject);
    const key = tag?.[1] ?? JSON.stringify([repo.relPath, entry.index, entry.oid]);
    const subject = tag ? entry.subject.slice(0, tag.index) : entry.subject;
    const title = subject.replace(/^(?:On|WIP on) [^:]+:\s*/, "").trim() || msg("未命名储藏");
    const group = groups.get(key) ?? { key, title, timestamp: entry.timestamp, items: [] };
    group.items.push({ repo, entry: { ...entry, subject } });
    group.timestamp = Math.max(group.timestamp, entry.timestamp);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => b.timestamp - a.timestamp);
}

export async function listStashGroups(cwd: string, repos: RepoSummary[]): Promise<StashGroup[]> {
  const records = await Promise.all(repos.filter(repo => !repo.error && repo.stashCount !== 0).map(async repo =>
    (await bridge.gitStashList(cwd, repo.relPath)).map(entry => ({ repo, entry })),
  ));
  return groupStashes(records.flat());
}

async function runGroup(cwd: string, plans: { repo: RepoSummary; request: GitStashRequest }[]): Promise<StashOutcome[]> {
  const outcomes: StashOutcome[] = [];
  for (const { repo, request } of plans) {
    try {
      const result = await bridge.gitStash(cwd, repo.relPath, request);
      outcomes.push({ repo, ...result });
    } catch (error) {
      outcomes.push({ repo, ok: false, message: formatGitError(error) });
    }
  }
  return outcomes;
}

export function saveStashGroup(cwd: string, targets: StashTarget[], message: string) {
  const note = message.trim().replace(groupTag, "").trimEnd();
  const subject = targets.length > 1 ? `${note} [helm:${crypto.randomUUID()}]`.trimStart() : note;
  return runGroup(cwd, targets.map(({ repo, paths }) => {
    const selected = new Set(paths);
    const includeUntracked = repo.unstaged.some(f => f.status === "untracked" && selected.has(f.path));
    return { repo, request: { kind: "push", stamp: repo.indexStamp ?? "", message: subject, paths, includeUntracked } };
  }));
}

export function restoreStashGroup(cwd: string, items: StashItem[], keep: boolean) {
  return runGroup(cwd, items.map(({ repo, entry }) => ({
    repo, request: { kind: "pop", stamp: repo.indexStamp ?? "", index: entry.index, oid: entry.oid, keep },
  })));
}

export function dropStashGroup(cwd: string, items: StashItem[]) {
  // Drop higher indices first in case two items ever point at the same repository.
  const ordered = [...items].sort((a, b) => b.entry.index - a.entry.index);
  return runGroup(cwd, ordered.map(({ repo, entry }) => ({
    repo, request: { kind: "drop", index: entry.index, oid: entry.oid },
  })));
}
