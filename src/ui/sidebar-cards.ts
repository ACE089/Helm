import { msg } from "../locale";
import type { WorkspaceMeta } from "../settings";
import { resolveTopLevelProjectCwd, sortProjectGroups, type Entry } from "../sidebar-order";
import { summarizeGroupStatus } from "./sidebar-entries";

export function buildProjectCards(
  projects: string[],
  entries: Entry[],
  workspace: Pick<WorkspaceMeta, "worktreeSpaces" | "sidebarHarnessFilter" | "sidebarSort" | "manualProjectOrder">,
) {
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
  for (const entry of entries) {
    if (entry.archived || (workspace.sidebarHarnessFilter !== "all" && entry.harness !== workspace.sidebarHarnessFilter)) continue;
    all.push(entry);
    if (!entry.cwd) continue;
    const group = groupFor(entry.cwd);
    group.time = Math.max(group.time, entry.time);
    group.entries.push(entry);
  }
  const card = (cwd: string | null, rows: Entry[]) => ({
    cwd, count: rows.length, summary: summarizeGroupStatus(rows),
  });
  const sorted = sortProjectGroups([...groups.values()], workspace.sidebarSort, workspace.manualProjectOrder);
  return [card(null, all), ...sorted.map(group => card(group.cwd, group.entries))];
}

export type ProjectCard = ReturnType<typeof buildProjectCards>[number];

export function visibleProjectCards(cards: ProjectCard[], selected: string | null, expanded: boolean) {
  const limit = 6;
  if (expanded || cards.length <= limit) return cards;
  const visible = cards.slice(0, limit);
  const selectedIndex = cards.findIndex(card => card.cwd === selected);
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
