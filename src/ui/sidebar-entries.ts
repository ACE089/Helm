import type { TabState } from "../app-store";
import type { HarnessId } from "../harness";
import { routerPath } from "../router/ledger";
import type { WorkspaceMeta } from "../settings";
import { collectSidebarProjects, projectNameOf, resolveTopLevelProjectCwd, type Entry, type EntryStatus } from "../sidebar-order";
import { groupOf } from "../tasks";

export type PriorityStatus = "pending" | "error" | "running" | "unread";

const PRIORITY_ORDER: readonly PriorityStatus[] = ["pending", "error", "running", "unread"];

export interface GroupStatusSummary {
  status: PriorityStatus;
  count: number;
  harness?: HarnessId;
}

export interface ProjectArchivePlan {
  idleKeys: string[];
  busyCount: number;
}

export interface MenuAnchorRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export function collectVisibleSidebar({ entries, workspace, recentProjects, activeCwd, routerRoots }: {
  entries: Entry[];
  workspace: Pick<WorkspaceMeta, "managedProjects" | "worktreeSpaces">;
  recentProjects: readonly string[];
  activeCwd?: string;
  routerRoots: readonly string[];
}) {
  if (!routerRoots.length) return { entries, ...collectSidebarProjects(entries, workspace, recentProjects, activeCwd) };

  const isVisible = (cwd: string) => !routerPath(cwd, routerRoots) &&
    !routerPath(resolveTopLevelProjectCwd(cwd, workspace.worktreeSpaces), routerRoots);
  const visibleEntries = entries.filter(entry => isVisible(entry.cwd));
  const { projects, removable } = collectSidebarProjects(visibleEntries, workspace, recentProjects, activeCwd);
  return {
    entries: visibleEntries,
    projects: projects.filter(isVisible),
    removable: new Set([...removable].filter(isVisible)),
  };
}

/**
 * For project paths whose basename collides with another path in `cwds`,
 * return the shortest trailing parent segment(s) needed to tell them apart.
 * Non-colliding paths are omitted so normal single-name projects stay quiet.
 */
export function disambiguateProjectParents(cwds: readonly string[]): Map<string, string> {
  const unique = [...new Set(cwds.filter(Boolean))];
  const byName = new Map<string, string[]>();
  for (const cwd of unique) {
    const name = projectNameOf(cwd);
    const list = byName.get(name);
    if (list) list.push(cwd);
    else byName.set(name, [cwd]);
  }
  const hints = new Map<string, string>();
  for (const group of byName.values()) {
    if (group.length < 2) continue;
    const parentSegments = group.map((cwd) => {
      const parts = cwd.split("/").filter(Boolean);
      return parts.slice(0, -1);
    });
    const maxDepth = Math.max(1, ...parentSegments.map((parts) => parts.length));
    let depth = 1;
    while (depth < maxDepth) {
      const candidates = parentSegments.map((parts) => parts.slice(-depth).join("/"));
      if (new Set(candidates).size === group.length) break;
      depth += 1;
    }
    group.forEach((cwd, idx) => {
      const parts = parentSegments[idx];
      const hint = parts.length > 0 ? parts.slice(-depth).join("/") : "/";
      hints.set(cwd, hint);
    });
  }
  return hints;
}

/**
 * Position a floating menu relative to an anchor rect while keeping it inside
 * the viewport. Flips above the anchor when there is not enough room below.
 */
export function computeMenuPosition(
  anchor: MenuAnchorRect,
  menu: { width: number; height: number },
  viewport: { width: number; height: number },
  alignLeft = false,
  margin = 8,
  gap = 4,
): { top: number; left: number } {
  const maxTop = Math.max(margin, viewport.height - menu.height - margin);
  const below = anchor.bottom + gap;
  const above = anchor.top - menu.height - gap;
  let top: number;
  if (below + menu.height <= viewport.height - margin) {
    top = below;
  } else if (above >= margin) {
    top = above;
  } else {
    top = Math.min(Math.max(margin, below), maxTop);
  }
  const rawLeft = alignLeft ? anchor.left : anchor.right - menu.width;
  const maxLeft = Math.max(margin, viewport.width - menu.width - margin);
  const left = Math.min(Math.max(margin, rawLeft), maxLeft);
  return { top, left };
}

/**
 * Return the highest-priority status (pending > error > running > unread) and the number
 * of entries in the provided matching set with that status, or null when none match.
 */
export function summarizeGroupStatus(
  entries: readonly { status: EntryStatus; harness?: HarnessId }[],
): GroupStatusSummary | null {
  for (const status of PRIORITY_ORDER) {
    const matches = entries.filter(entry => entry.status === status);
    if (!matches.length) continue;
    const harness = matches[0].harness;
    return {
      status, count: matches.length,
      ...(harness && matches.every(entry => entry.harness === harness) ? { harness } : {}),
    };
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
