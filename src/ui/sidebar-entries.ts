import type { EntryStatus } from "../sidebar-order";

export type PriorityStatus = "pending" | "error" | "running";

const PRIORITY_ORDER: readonly PriorityStatus[] = ["pending", "error", "running"];

export interface GroupStatusSummary {
  status: PriorityStatus;
  count: number;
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
