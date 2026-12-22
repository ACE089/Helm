import { applyPreviewOrder } from "../sidebar-order";

type RepoCard = { repo: { relPath: string } };

export function orderRepoCards<T extends RepoCard>(cards: T[], saved?: string[]): T[] {
  if (!Array.isArray(saved) || !saved.length || cards.length < 2) return cards;
  const rank = new Map(saved.map((path, index) => [path, index]));
  return [...cards].sort(
    (a, b) => (rank.get(a.repo.relPath) ?? saved.length) - (rank.get(b.repo.relPath) ?? saved.length),
  );
}

// A search or session can hide repositories. Only replace the visible slots.
export function moveRepoCard(
  workspacePaths: string[],
  visiblePaths: string[],
  from: number,
  to: number,
): string[] {
  const moved = applyPreviewOrder(visiblePaths, from, to);
  const visible = new Set(visiblePaths);
  const paths = new Set([...workspacePaths, ...visiblePaths]);
  let index = 0;
  return Array.from(paths, (path) => visible.has(path) ? moved[index++] : path);
}
