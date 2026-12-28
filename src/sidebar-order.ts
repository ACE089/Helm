import type { TabState } from "./app-store";
import type { SessionSummary } from "./bridge/types";
import type { HarnessId } from "./harness";
import type { Settings, SidebarSort, WorkspaceMeta } from "./settings";
import { msg } from "./locale";
import { groupOf } from "./tasks";
import { nestWorktreeSpaces, validateSpaceName } from "./worktree/worktree-form";

export const ARCHIVED_CARD_ID = "__helm_archived__";

export type EntryStatus = "pending" | "running" | "error" | "unread" | "live" | "idle";

export interface Entry {
  harness: HarnessId;
  key: string;
  sessionId: string | null;
  title: string;
  cwd: string;
  projectName: string;
  time: number;
  tabId: string | null;
  summary: SessionSummary | null;
  status: EntryStatus;
  error?: string;
  startedAt?: number;
  finishedAt?: number;
  live: boolean;
  pinned: boolean;
  archived: boolean;
}

export interface ProjectGroup {
  cwd: string;
  projectName: string;
  time: number;
  entries: Entry[];
}

export function projectNameOf(cwd: string): string {
  return cwd.split("/").filter(Boolean).pop() ?? cwd;
}

function firstUserText(tab: TabState): string | null {
  const first = tab.chat.items.find((item) => item.kind === "user");
  return first?.kind === "user" && first.text ? first.text.slice(0, 40) : null;
}

function resolveStatus(tab: TabState | undefined): EntryStatus {
  if (!tab) return "idle";
  const group = groupOf(tab);
  if (group === "pending" || group === "running" || group === "error" || group === "unread") return group;
  if (tab.live) return "live";
  return "idle";
}

function tabActivityTime(tab: TabState): number {
  return tab.updatedAt ?? tab.task?.started ?? tab.lastActiveAt;
}

function sessionLookupKey(harness: HarnessId, id: string): string {
  return `${harness}:${id}`;
}

function preferTab(candidate: TabState, current: TabState): boolean {
  const priority = (tab: TabState) => {
    const status = resolveStatus(tab);
    return status === "pending" ? 2 : status === "running" ? 1 : 0;
  };
  const difference = priority(candidate) - priority(current);
  if (difference) return difference > 0;
  if (candidate.live !== current.live) return candidate.live;
  const activity = tabActivityTime(candidate) - tabActivityTime(current);
  if (activity) return activity > 0;
  if (candidate.lastActiveAt !== current.lastActiveAt) return candidate.lastActiveAt > current.lastActiveAt;
  return candidate.id < current.id;
}

export function buildEntries(
  sessions: SessionSummary[],
  tabs: TabState[],
  workspace: WorkspaceMeta,
): Entry[] {
  const pinnedSet = new Set(workspace.pinnedIds);
  const archivedSet = new Set(workspace.archivedIds);
  const tabBySession = new Map<string, TabState>();
  for (const tab of tabs) {
    if (!tab.chat.sessionId) continue;
    const key = sessionLookupKey(tab.harness, tab.chat.sessionId);
    const current = tabBySession.get(key);
    if (!current || preferTab(tab, current)) tabBySession.set(key, tab);
  }
  const summarized = new Set(sessions.map((summary) => sessionLookupKey(summary.harness, summary.id)));

  const result: Entry[] = [];
  for (const summary of sessions) {
    const tab = tabBySession.get(sessionLookupKey(summary.harness, summary.id));
    const key = summary.id;
    const title =
      workspace.sessionAliases[key] ??
      tab?.title ??
      summary.title ??
      (tab ? firstUserText(tab) : null) ??
      msg("新会话");
    const status = resolveStatus(tab);
    const time = tab && (status === "running" || status === "pending")
      ? Math.max(summary.modifiedAtMs, tabActivityTime(tab))
      : Math.max(summary.modifiedAtMs, tab?.task?.finished ?? 0);
    result.push({
      harness: summary.harness,
      key,
      sessionId: summary.id || null,
      title,
      cwd: summary.cwd,
      projectName: summary.projectName || projectNameOf(summary.cwd),
      time,
      tabId: tab?.id ?? null,
      summary,
      status,
      error: status === "error" ? tab?.task?.error : undefined,
      startedAt: tab?.task?.started,
      finishedAt: tab?.task?.finished,
      live: tab?.live ?? false,
      pinned: pinnedSet.has(key),
      archived: archivedSet.has(key),
    });
  }

  for (const tab of tabs) {
    if (tab.chat.sessionId) {
      const lookup = sessionLookupKey(tab.harness, tab.chat.sessionId);
      if (summarized.has(lookup) || tabBySession.get(lookup) !== tab) continue;
    }
    const key = tab.chat.sessionId ?? tab.id;
    const title =
      workspace.sessionAliases[key] ??
      tab.title ??
      firstUserText(tab) ??
      msg("新会话");
    const status = resolveStatus(tab);
    result.push({
      harness: tab.harness,
      key,
      sessionId: tab.chat.sessionId ?? null,
      title,
      cwd: tab.cwd,
      projectName: tab.projectName || projectNameOf(tab.cwd),
      time: tabActivityTime(tab),
      tabId: tab.id,
      summary: null,
      status,
      error: status === "error" ? tab.task?.error : undefined,
      startedAt: tab.task?.started,
      finishedAt: tab.task?.finished,
      live: tab.live,
      pinned: pinnedSet.has(key),
      archived: archivedSet.has(key),
    });
  }

  return result;
}

export function sortEntries<T extends { key: string; time: number }>(
  entries: T[],
  sort: SidebarSort,
  manualOrder: string[],
): T[] {
  if (sort !== "manual") {
    return [...entries].sort((a, b) => b.time - a.time);
  }
  const indexByKey = new Map<string, number>();
  manualOrder.forEach((key, idx) => indexByKey.set(key, idx));
  // Strict 3-tier order so newly created / unranked sessions stay at the top above older
  // manually-ordered history, while preserving explicit manual order (including undated items)
  // and keeping unranked undated items at the bottom.
  const tierOf = (entry: T): number => {
    if (indexByKey.has(entry.key)) return 1;
    return entry.time > 0 ? 0 : 2;
  };
  return [...entries].sort((a, b) => {
    const ta = tierOf(a);
    const tb = tierOf(b);
    if (ta !== tb) return ta - tb;
    if (ta === 1) return indexByKey.get(a.key)! - indexByKey.get(b.key)!;
    return b.time - a.time;
  });
}

export function sortProjectGroups<T extends { cwd: string; time: number }>(
  groups: T[],
  sort: SidebarSort,
  manualProjectOrder: string[],
): T[] {
  if (sort !== "manual") {
    return [...groups].sort((a, b) => b.time - a.time);
  }
  const indexByCwd = new Map<string, number>();
  manualProjectOrder.forEach((cwd, idx) => indexByCwd.set(cwd, idx));
  return [...groups].sort((a, b) => {
    const ia = indexByCwd.get(a.cwd);
    const ib = indexByCwd.get(b.cwd);
    if (ia !== undefined && ib !== undefined) return ia - ib;
    if (ia !== undefined) return -1;
    if (ib !== undefined) return 1;
    return b.time - a.time;
  });
}

export function reorderManualList(
  currentOrder: string[],
  fromItem: string,
  toItem: string,
  seedItems?: string[],
): string[] {
  if (!fromItem || !toItem || fromItem === toItem) return currentOrder;
  const order = [...currentOrder];
  if (seedItems && seedItems.length > 0) {
    const cleanSeeds: string[] = [];
    const seedSet = new Set<string>();
    for (const item of seedItems) {
      if (item && !seedSet.has(item)) {
        seedSet.add(item);
        cleanSeeds.push(item);
      }
    }
    const others = order.filter((item) => !seedSet.has(item));
    order.length = 0;
    order.push(...others, ...cleanSeeds);
  }
  if (!order.includes(fromItem)) order.push(fromItem);
  if (!order.includes(toItem)) order.push(toItem);
  const fromIndex = order.indexOf(fromItem);
  const toIndex = order.indexOf(toItem);
  if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return currentOrder;
  order.splice(fromIndex, 1);
  order.splice(toIndex, 0, fromItem);
  return order;
}

export function mergeMissingOrder(currentOrder: string[], visibleItems: string[]): string[] {
  if (visibleItems.length === 0) return currentOrder;
  const seen = new Set(currentOrder);
  const additions: string[] = [];
  for (const item of visibleItems) {
    if (item && !seen.has(item)) {
      seen.add(item);
      additions.push(item);
    }
  }
  return additions.length > 0 ? [...currentOrder, ...additions] : currentOrder;
}

export function applyPreviewOrder<T>(
  items: readonly T[],
  sourceIndex: number,
  targetIndex: number,
): T[] {
  if (
    sourceIndex < 0 ||
    targetIndex < 0 ||
    sourceIndex >= items.length ||
    targetIndex >= items.length ||
    sourceIndex === targetIndex
  ) {
    return items as T[];
  }
  const next = [...items];
  const [moved] = next.splice(sourceIndex, 1);
  next.splice(targetIndex, 0, moved);
  return next;
}

type SpacePath = { path: string; parentCwd: string; name?: string };

export function resolveProjectLocation(cwd: string, spaces: readonly SpacePath[]) {
  let projectCwd = cwd;
  let spaceName: string | undefined;
  const visited = new Set<string>();
  while (!visited.has(projectCwd)) {
    visited.add(projectCwd);
    let registered: SpacePath | undefined;
    for (const space of spaces) {
      if (
        (projectCwd === space.path || projectCwd.startsWith(space.path + "/")) &&
        (!registered || space.path.length > registered.path.length)
      ) {
        registered = space;
      }
    }
    if (registered) {
      spaceName ??= registered.name || projectNameOf(registered.path);
      projectCwd = registered.parentCwd;
      continue;
    }
    // Removing a space drops its registration, but history keeps the original cwd.
    const match = /^(.*)\/\.worktree\/([^/]+)(?:\/|$)/.exec(projectCwd);
    if (!match || !projectCwd.startsWith("/") || validateSpaceName(match[2])) break;
    spaceName ??= match[2];
    projectCwd = match[1] || "/";
  }
  return { projectCwd, spaceName };
}

export function resolveTopLevelProjectCwd(
  cwd: string,
  worktreeSpaces: readonly SpacePath[],
): string {
  return resolveProjectLocation(cwd, worktreeSpaces).projectCwd;
}

// Use unfiltered entries here. A harness filter can make a busy project look empty.
export function collectSidebarProjects(
  entries: readonly Entry[],
  workspace: Pick<WorkspaceMeta, "managedProjects" | "worktreeSpaces">,
  recent: readonly string[],
  activeCwd?: string,
) {
  const spaces = workspace.worktreeSpaces;
  const spacePaths = new Set(spaces.map(space => space.path));
  const roots = new Set<string>();
  const occupied = new Set<string>();
  const rootOf = (path: string) => resolveTopLevelProjectCwd(path, spaces);
  const add = (path: string) => {
    if (path && !spacePaths.has(path)) roots.add(rootOf(path));
  };
  // Opening archived history must not recreate a removed project.
  if (activeCwd && entries.some(e => !e.archived && e.cwd === activeCwd)) add(activeCwd);
  workspace.managedProjects.forEach(add);
  recent.forEach(add);
  for (const entry of entries) {
    if (entry.archived || !entry.cwd) continue;
    const root = rootOf(entry.cwd);
    roots.add(root);
    occupied.add(root);
  }
  for (const space of spaces) {
    roots.add(space.parentCwd);
    occupied.add(space.parentCwd);
  }
  const projects = [...roots].flatMap(cwd => [
    cwd, ...spaces.filter(space => space.parentCwd === cwd).map(space => space.path),
  ]);
  return { projects, removable: new Set([...roots].filter(cwd => !occupied.has(cwd))) };
}

export function groupEntriesByProject(
  entries: Entry[],
  opts: {
    managedProjects?: string[];
    filter?: string;
    harnessFilter?: "all" | HarnessId;
    sidebarSort: SidebarSort;
    manualOrder: string[];
    projectCwd?: (cwd: string) => string;
  },
): ProjectGroup[] {
  const filter = opts.filter ?? "";
  const harnessFilter = opts.harnessFilter ?? "all";
  const managedProjects = opts.managedProjects ?? [];
  const byCwd = new Map<string, ProjectGroup>();

  if (!filter && harnessFilter === "all") {
    for (const cwd of managedProjects) {
      byCwd.set(cwd, {
        cwd,
        projectName: projectNameOf(cwd),
        time: 0,
        entries: [],
      });
    }
  }

  for (const entry of entries) {
    const cwd = opts.projectCwd?.(entry.cwd) ?? entry.cwd;
    const group = byCwd.get(cwd) ?? {
      cwd,
      projectName: cwd === entry.cwd ? entry.projectName : projectNameOf(cwd),
      time: 0,
      entries: [],
    };
    group.entries.push(entry);
    group.time = Math.max(group.time, entry.time);
    byCwd.set(cwd, group);
  }

  if (filter && harnessFilter === "all") {
    for (const cwd of managedProjects) {
      const name = projectNameOf(cwd);
      if (!byCwd.has(cwd) && (name.toLowerCase().includes(filter) || cwd.toLowerCase().includes(filter))) {
        byCwd.set(cwd, { cwd, projectName: name, time: 0, entries: [] });
      }
    }
  }

  return [...byCwd.values()].map((group) => ({
    ...group,
    entries: sortEntries(group.entries, opts.sidebarSort, opts.manualOrder),
  }));
}

export function computeCurrentProjectOrder(input: {
  sessions: SessionSummary[];
  tabs: TabState[];
  workspace: WorkspaceMeta;
  recentProjects: string[];
}): string[] {
  const entries = buildEntries(input.sessions, input.tabs, input.workspace);
  const unpinnedActive = entries.filter((entry) => !entry.archived && !entry.pinned);
  const activeGroups = groupEntriesByProject(unpinnedActive, {
    managedProjects: input.workspace.managedProjects,
    sidebarSort: "manual",
    manualOrder: input.workspace.manualOrder,
  });
  const nestedActive = nestWorktreeSpaces(
    activeGroups,
    input.workspace.worktreeSpaces,
    (cwd) => ({
      cwd,
      projectName: projectNameOf(cwd),
      time: 0,
      entries: [],
    }),
  );
  const sortedActive = sortProjectGroups(nestedActive, "manual", input.workspace.manualProjectOrder);

  const groupCwdsByActivity = (list: Entry[]): string[] => {
    const maxTimeByCwd = new Map<string, number>();
    for (const entry of list) {
      const topCwd = resolveTopLevelProjectCwd(entry.cwd, input.workspace.worktreeSpaces);
      const prev = maxTimeByCwd.get(topCwd) ?? 0;
      if (entry.time > prev || !maxTimeByCwd.has(topCwd)) {
        maxTimeByCwd.set(topCwd, Math.max(prev, entry.time));
      }
    }
    const groups = [...maxTimeByCwd.entries()].map(([cwd, time]) => ({ cwd, time }));
    return sortProjectGroups(groups, "manual", input.workspace.manualProjectOrder).map((g) => g.cwd);
  };

  const pinnedCwds = groupCwdsByActivity(entries.filter((entry) => !entry.archived && entry.pinned));
  const archivedCwds = groupCwdsByActivity(entries.filter((entry) => entry.archived));
  const recentCwds = input.recentProjects.map((cwd) =>
    resolveTopLevelProjectCwd(cwd, input.workspace.worktreeSpaces),
  );

  const seen = new Set<string>();
  const result: string[] = [];
  for (const cwd of [...sortedActive.map((g) => g.cwd), ...pinnedCwds, ...archivedCwds, ...recentCwds]) {
    if (!cwd || seen.has(cwd)) continue;
    seen.add(cwd);
    result.push(cwd);
  }
  return result;
}

export function sortProjectsTabList(
  allProjects: string[],
  allEntries: Entry[],
  sort: SidebarSort,
  manualProjectOrder: string[],
  spacePaths: Set<string>,
  worktreeSpaces: readonly { path: string; parentCwd: string }[],
): string[] {
  if (sort !== "manual") return allProjects;
  const maxTimeByTopCwd = new Map<string, number>();
  for (const entry of allEntries) {
    const topCwd = resolveTopLevelProjectCwd(entry.cwd, worktreeSpaces);
    const prev = maxTimeByTopCwd.get(topCwd) ?? 0;
    if (entry.time > prev || !maxTimeByTopCwd.has(topCwd)) {
      maxTimeByTopCwd.set(topCwd, Math.max(prev, entry.time));
    }
  }
  const spaceParentByPath = new Map(worktreeSpaces.map((s) => [s.path, s.parentCwd]));
  const topLevel = allProjects.filter((cwd) => !spacePaths.has(cwd));
  const sortedTopLevel = sortProjectGroups(
    topLevel.map((cwd) => ({ cwd, time: maxTimeByTopCwd.get(cwd) ?? 0 })),
    "manual",
    manualProjectOrder,
  ).map((g) => g.cwd);
  return sortedTopLevel.flatMap((cwd) => [
    cwd,
    ...allProjects.filter((path) => spaceParentByPath.get(path) === cwd),
  ]);
}

export const DEFAULT_VISIBLE_SESSIONS = 5;

/** Choose by activity across the whole project, before splitting into dates or spaces.
 * Keep the user's display order intact and always surface sessions needing attention. */
export function olderProjectSessions(
  entries: readonly Entry[],
  spaces: readonly SpacePath[],
  activeTabId: string | null,
  rule: Settings["sessionFold"],
  now: number,
): Set<Entry> {
  const counts = new Map<string, number>();
  const older = new Set<Entry>();
  if (rule.mode === "off") return older;
  const candidates = entries.filter(entry => !entry.archived && !entry.pinned &&
    (entry.status === "idle" || entry.status === "live"));
  if (rule.mode === "days") {
    const cutoff = now - rule.days * 86_400_000;
    for (const entry of candidates) {
      if (entry.time < cutoff && !(activeTabId && entry.tabId === activeTabId)) older.add(entry);
    }
    return older;
  }
  for (const entry of candidates.sort((a, b) => b.time - a.time)) {
    const cwd = resolveTopLevelProjectCwd(entry.cwd, spaces);
    const count = (counts.get(cwd) ?? 0) + 1;
    counts.set(cwd, count);
    if (count > rule.count && !(activeTabId && entry.tabId === activeTabId)) older.add(entry);
  }
  return older;
}

export interface VisibleSessionsResult<T> {
  visible: T[];
  hiddenCount: number;
  expanded: boolean;
  canToggle: boolean;
}

/**
 * Partition a group's session list into visible and folded items.
 * Never folds when searching (`forceExpand`), or when folding would hide only 1 item.
 * When `expandedState` is undefined (auto), automatically expands if the active item
 * sits past `limit` so the active session stays visible.
 */
export function sliceVisibleSessions<T>(
  entries: readonly T[],
  options: {
    limit?: number;
    expandedState?: boolean;
    forceExpand?: boolean;
    activeIndex?: number;
  } = {},
): VisibleSessionsResult<T> {
  const limit = options.limit ?? DEFAULT_VISIBLE_SESSIONS;
  const forceExpand = options.forceExpand ?? false;
  if (forceExpand || entries.length <= limit + 1) {
    return {
      visible: entries as T[],
      hiddenCount: 0,
      expanded: false,
      canToggle: false,
    };
  }
  const activeIndex = options.activeIndex ?? -1;
  const expanded =
    options.expandedState !== undefined
      ? options.expandedState
      : activeIndex >= limit;
  if (expanded) {
    return {
      visible: entries as T[],
      hiddenCount: 0,
      expanded: true,
      canToggle: true,
    };
  }
  return {
    visible: entries.slice(0, limit),
    hiddenCount: entries.length - limit,
    expanded: false,
    canToggle: true,
  };
}
