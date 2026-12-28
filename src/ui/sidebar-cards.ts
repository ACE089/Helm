import { msg } from "../locale";
import type { WorkspaceMeta } from "../settings";
import { ARCHIVED_CARD_ID, resolveTopLevelProjectCwd, sortProjectGroups, type Entry } from "../sidebar-order";
import { summarizeGroupStatus, type GroupStatusSummary } from "./sidebar-entries";

export { ARCHIVED_CARD_ID };

export interface ProjectCard {
  id: string;
  kind: "all" | "project" | "archived";
  cwd: string | null;
  count: number;
  summary: GroupStatusSummary | null;
}

export function buildProjectCards(
  projects: string[],
  entries: Entry[],
  workspace: Pick<
    WorkspaceMeta,
    "worktreeSpaces" | "sidebarHarnessFilter" | "sidebarSort" | "manualProjectOrder" | "archivedIds" | "archivedCardIndex"
  >,
): ProjectCard[] {
  const groups = new Map<string, { cwd: string; time: number; entries: Entry[] }>();
  const groupFor = (path: string) => {
    const cwd = resolveTopLevelProjectCwd(path, workspace.worktreeSpaces);
    let group = groups.get(cwd);
    if (!group) {
      group = { cwd, time: 0, entries: [] };
      groups.set(cwd, group);
    }
    return group;
  };
  for (const path of projects) groupFor(path);
  const all: Entry[] = [];
  let archivedCount = 0;
  for (const entry of entries) {
    if (workspace.sidebarHarnessFilter !== "all" && entry.harness !== workspace.sidebarHarnessFilter) continue;
    if (entry.archived) {
      archivedCount += 1;
      continue;
    }
    all.push(entry);
    if (!entry.cwd) continue;
    const group = groupFor(entry.cwd);
    group.time = Math.max(group.time, entry.time);
    group.entries.push(entry);
  }
  const sorted = sortProjectGroups([...groups.values()], workspace.sidebarSort, workspace.manualProjectOrder);
  const movable: ProjectCard[] = sorted.map((group): ProjectCard => ({
    id: group.cwd,
    kind: "project",
    cwd: group.cwd,
    count: group.entries.length,
    summary: summarizeGroupStatus(group.entries),
  }));
  if (workspace.archivedIds.length > 0) {
    const archivedCard: ProjectCard = {
      id: ARCHIVED_CARD_ID,
      kind: "archived",
      cwd: null,
      count: archivedCount,
      summary: null,
    };
    const index = workspace.sidebarSort === "manual"
      ? Math.max(0, Math.min(movable.length, workspace.archivedCardIndex))
      : 0;
    movable.splice(index, 0, archivedCard);
  }
  return [
    { id: "", kind: "all", cwd: null, count: all.length, summary: summarizeGroupStatus(all) },
    ...movable,
  ];
}

export function visibleProjectCards(cards: ProjectCard[], selected: string | null, expanded: boolean): ProjectCard[] {
  const limit = 6;
  if (expanded || cards.length <= limit) return cards;
  const target = selected ?? "";
  const visible = cards.slice(0, limit);
  const selectedIndex = cards.findIndex((card) => card.id === target);
  if (selectedIndex >= limit) visible[limit - 1] = cards[selectedIndex];
  return visible;
}

// Compare local midnights so the boundaries also work on 23- and 25-hour days.
export function cardSections(entries: Entry[], now: number) {
  const date = new Date(now);
  const midnight = (daysAgo: number) =>
    new Date(date.getFullYear(), date.getMonth(), date.getDate() - daysAgo).getTime();
  const today = midnight(0);
  const yesterday = midnight(1);
  const week = midnight(7);
  const sections = {
    pinned: { label: msg("置顶会话"), entries: [] as Entry[] },
    working: { label: msg("进行中"), entries: [] as Entry[] },
    today: { label: msg("今天"), entries: [] as Entry[] },
    yesterday: { label: msg("昨天"), entries: [] as Entry[] },
    week: { label: msg("过去 7 天"), entries: [] as Entry[] },
    older: { label: msg("更早"), entries: [] as Entry[] },
  };
  for (const entry of entries) {
    const key = entry.pinned ? "pinned"
      : entry.status === "running" || entry.status === "pending" ? "working"
      : entry.time >= today ? "today"
      : entry.time >= yesterday ? "yesterday"
      : entry.time >= week ? "week" : "older";
    sections[key].entries.push(entry);
  }
  return Object.entries(sections).filter(([, section]) => section.entries.length);
}
