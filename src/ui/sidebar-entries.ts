import type { TabState } from "../app-store";
import type { Entry, EntryStatus } from "../sidebar-order";
import { groupOf } from "../tasks";

export type PriorityStatus = "pending" | "error" | "running";

const PRIORITY_ORDER: readonly PriorityStatus[] = ["pending", "error", "running"];

export interface GroupStatusSummary {
  status: PriorityStatus;
  count: number;
}

export interface ProjectArchivePlan {
  idleKeys: string[];
  busyCount: number;
}

/**
 * Return the highest-priority status (pending > error > running) and the number
 * of entries in the provided matching set with that status, or null when none match.
 */
export function summarizeGroupStatus(
  entries: readonly { status: EntryStatus }[],
): GroupStatusSummary | null {
  let pending = 0;
  let error = 0;
  let running = 0;
  for (const entry of entries) {
    if (entry.status === "pending") pending += 1;
    else if (entry.status === "error") error += 1;
    else if (entry.status === "running") running += 1;
  }
  const counts: Record<PriorityStatus, number> = { pending, error, running };
  for (const status of PRIORITY_ORDER) {
    if (counts[status] > 0) return { status, count: counts[status] };
  }
  return null;
}

/**
 * Collect all matching entries for a top-level project group, including entries
 * inside nested Worktree spaces.
 */
export function collectProjectGroupEntries<E>(
  group: { entries: readonly E[]; spaces?: readonly { group: { entries: readonly E[] } }[] },
): E[] {
  if (!group.spaces || group.spaces.length === 0) return [...group.entries];
  return [
    ...group.entries,
    ...group.spaces.flatMap((space) => space.group.entries),
  ];
}

export function isBusyTab(tab: TabState): boolean {
  const group = groupOf(tab);
  return group === "running" || group === "pending";
}

/**
 * Split a project group's displayed entries into archivable idle keys and a count
 * of busy entries based on active task state (`groupOf(tab)` running/pending).
 */
export function planProjectArchive(
  entries: readonly Pick<Entry, "key" | "tabId">[],
  tabs: Record<string, TabState>,
): ProjectArchivePlan {
  const busyKeys = new Set<string>();
  const busyTabIds = new Set<string>();
  for (const tab of Object.values(tabs)) {
    if (!isBusyTab(tab)) continue;
    const tabKey = tab.chat.sessionId ?? tab.id;
    if (tabKey) busyKeys.add(tabKey);
    busyTabIds.add(tab.id);
  }
  const seen = new Set<string>();
  const idleKeys: string[] = [];
  let busyCount = 0;
  for (const entry of entries) {
    if (!entry.key || seen.has(entry.key)) continue;
    seen.add(entry.key);
    const busy = busyKeys.has(entry.key) || (entry.tabId ? busyTabIds.has(entry.tabId) : false);
    if (busy) busyCount += 1;
    else idleKeys.push(entry.key);
  }
  return { idleKeys, busyCount };
}
