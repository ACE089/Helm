import { msg } from "../locale";

export interface FileDraftGuard {
  getDirtyPaths: () => string[];
  discardDrafts: (paths: readonly string[]) => void;
}

const guards = new Map<string, FileDraftGuard>();
// Mirror dirty paths outside React effect lifecycles so <Activity mode="hidden"> cleanup on
// inactive tabs cannot hide unsaved drafts from session/worktree close checks.
const dirtyPathsByRightTab = new Map<string, Set<string>>();
const pendingDiscardPathsByRightTab = new Map<string, Set<string>>();

export function registerFileDraftGuard(rightTabId: string, guard: FileDraftGuard): () => void {
  guards.set(rightTabId, guard);
  const pending = pendingDiscardPathsByRightTab.get(rightTabId);
  if (pending && pending.size > 0) {
    pendingDiscardPathsByRightTab.delete(rightTabId);
    guard.discardDrafts(Array.from(pending));
  }
  return () => {
    if (guards.get(rightTabId) === guard) {
      guards.delete(rightTabId);
    }
  };
}

export function syncDirtyPathsForRightTab(rightTabId: string, paths: readonly string[]): void {
  if (paths.length === 0) {
    dirtyPathsByRightTab.delete(rightTabId);
    return;
  }
  dirtyPathsByRightTab.set(rightTabId, new Set(paths));
}

export function clearRightTabDraftTracking(rightTabId: string): void {
  dirtyPathsByRightTab.delete(rightTabId);
  pendingDiscardPathsByRightTab.delete(rightTabId);
}

export function getDirtyPathsForRightTab(rightTabId: string): string[] {
  const live = guards.get(rightTabId);
  if (live) return live.getDirtyPaths();
  return Array.from(dirtyPathsByRightTab.get(rightTabId) ?? []);
}

export function discardDraftsForRightTab(rightTabId: string, paths: readonly string[]): void {
  if (paths.length === 0) return;
  const tracked = dirtyPathsByRightTab.get(rightTabId);
  if (tracked) {
    for (const path of paths) tracked.delete(path);
    if (tracked.size === 0) dirtyPathsByRightTab.delete(rightTabId);
  }
  const live = guards.get(rightTabId);
  if (live) {
    live.discardDrafts(paths);
    return;
  }
  let pending = pendingDiscardPathsByRightTab.get(rightTabId);
  if (!pending) {
    pending = new Set();
    pendingDiscardPathsByRightTab.set(rightTabId, pending);
  }
  for (const path of paths) pending.add(path);
}

export function confirmDiscardFileDrafts(paths: readonly string[]): boolean {
  if (paths.length === 0) return true;
  if (typeof window === "undefined" || typeof window.confirm !== "function") return true;
  return window.confirm(
    paths.length === 1
      ? msg("此文件有未保存的修改，确定关闭并丢弃更改吗？")
      : msg("有 {count} 个文件包含未保存的修改，确定关闭并丢弃这些更改吗？", { count: paths.length }),
  );
}
