import { useEffect, useMemo, useRef, useState } from "react";
import { bridge } from "../bridge";
import type { SessionSummary } from "../bridge/types";
import { useApp, type TabState } from "../app-store";
import { harnessLabel, isAcp, type HarnessId } from "../harness";
import { relativeTime } from "../format";
import { DEFAULT_WORKSPACE_META, type SidebarSort, type SidebarTab, type SidebarView, type WorkspaceMeta } from "../settings";
import { nestWorktreeSpaces } from "../worktree/worktree-form";
import {
  IconArchive,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconEdit,
  IconFolder,
  IconFolderPlus,
  IconFork,
  IconGitBranch,
  IconHarnessClaude,
  IconHarnessAntigravity,
  IconLayers,
  IconList,
  IconMoreHorizontal,
  IconPin,
  IconPlus,
  IconSearch,
  IconSettings,
  IconSidebar,
  IconSliders,
  IconTrash,
  IconX,
} from "./Icons";
import { useNow } from "./use-now";
import { shortcutLabel } from "./shortcuts";
import { startPrimaryNewChat } from "./sidebar-new-chat";
import { startColumnDrag } from "./column-drag";
import { isImeComposing } from "./ime";
import { maxSidebarWidth } from "./sidebar-width";

type EntryStatus = "pending" | "running" | "error" | "unread" | "live" | "idle";

interface Entry {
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
  live: boolean;
  pinned: boolean;
  archived: boolean;
}

interface ProjectGroup {
  cwd: string;
  projectName: string;
  time: number;
  entries: Entry[];
}

interface RowMenuAnchor {
  entry: Entry;
  siblings: Entry[];
  top: number;
  left: number;
}

type DeleteConfirm =
  | { kind: "single"; key: string; title: string }
  | { kind: "bulk"; count: number };

function firstUserText(tab: TabState): string | null {
  const first = tab.chat.items.find((item) => item.kind === "user");
  return first?.kind === "user" && first.text ? first.text.slice(0, 40) : null;
}

function projectNameOf(cwd: string): string {
  return cwd.split("/").filter(Boolean).pop() ?? cwd;
}

function resolveStatus(tab: TabState | undefined): EntryStatus {
  if (!tab) return "idle";
  if (tab.chat.pending.length > 0) return "pending";
  if (tab.chat.status === "running" || tab.chat.status === "starting") return "running";
  if (tab.lastError) return "error";
  if (tab.unread) return "unread";
  if (tab.live) return "live";
  return "idle";
}

function buildEntries(
  sessions: SessionSummary[],
  tabs: TabState[],
  workspace: WorkspaceMeta,
): Entry[] {
  const pinnedSet = new Set(workspace.pinnedIds);
  const archivedSet = new Set(workspace.archivedIds);
  const tabBySession = new Map<string, TabState>();
  for (const tab of tabs) {
    if (tab.chat.sessionId) tabBySession.set(tab.chat.sessionId, tab);
  }

  const result: Entry[] = [];
  for (const summary of sessions) {
    const tab = tabBySession.get(summary.id);
    const key = summary.id;
    const title =
      workspace.sessionAliases[key] ??
      tab?.title ??
      summary.title ??
      (tab ? firstUserText(tab) : null) ??
      "新会话";
    const status = resolveStatus(tab);
    const time =
      summary.modifiedAtMs === 0 ? 0 : tab && (status === "running" || status === "pending")
        ? Math.max(summary.modifiedAtMs, tab.lastActiveAt)
        : summary.modifiedAtMs;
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
      live: tab?.live ?? false,
      pinned: pinnedSet.has(key),
      archived: archivedSet.has(key),
    });
  }

  for (const tab of tabs) {
    const hasSession = tab.chat.sessionId && sessions.some((item) => item.id === tab.chat.sessionId);
    if (hasSession) continue;
    const key = tab.chat.sessionId ?? tab.id;
    const title =
      workspace.sessionAliases[key] ??
      tab.title ??
      firstUserText(tab) ??
      "新会话";
    result.push({
      harness: tab.harness,
      key,
      sessionId: tab.chat.sessionId ?? null,
      title,
      cwd: tab.cwd,
      projectName: tab.projectName || projectNameOf(tab.cwd),
      time: tab.lastActiveAt,
      tabId: tab.id,
      summary: null,
      status: resolveStatus(tab),
      live: tab.live,
      pinned: pinnedSet.has(key),
      archived: archivedSet.has(key),
    });
  }

  return result;
}

function sortEntries(entries: Entry[], sort: SidebarSort, manualOrder: string[]): Entry[] {
  if (sort !== "manual") {
    return [...entries].sort((a, b) => b.time - a.time);
  }
  const indexByKey = new Map<string, number>();
  manualOrder.forEach((key, idx) => indexByKey.set(key, idx));
  return [...entries].sort((a, b) => {
    if ((a.time === 0) !== (b.time === 0)) return a.time === 0 ? 1 : -1;
    const ia = indexByKey.get(a.key);
    const ib = indexByKey.get(b.key);
    if (ia !== undefined && ib !== undefined) return ia - ib;
    if (ia !== undefined) return -1;
    if (ib !== undefined) return 1;
    return b.time - a.time;
  });
}

function StatusIndicator({ status }: { status: EntryStatus }) {
  if (status === "pending") {
    return <span className="pulse-dot shrink-0 bg-warn" title="等待确认" />;
  }
  if (status === "running") {
    return <span className="spinner shrink-0 !border-blue !border-t-transparent" title="运行中" />;
  }
  if (status === "error") {
    return <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-danger" title="出错" />;
  }
  if (status === "unread") {
    return <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-blue" title="有新回复" />;
  }
  if (status === "live") {
    return <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-ok" title="进程存活" />;
  }
  return <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-transparent" />;
}

function ProviderFooterRow({ guardText, guardDot }: { guardText: string; guardDot: string }) {
  const provider = useApp((state) => state.provider);
  const { openProvider } = useApp.getState();
  const active = provider?.activeProfileId
    ? provider.profiles.find((p) => p.id === provider.activeProfileId)
    : null;
  return (
    <div className="group/prov flex items-center justify-between gap-1 rounded-[8px] px-2 py-1.5 transition-colors hover:bg-hover">
      <button
        type="button"
        onClick={() => openProvider()}
        className="flex min-w-0 flex-1 items-center gap-2 text-left text-[12px] text-muted transition-colors group-hover/prov:text-ink"
      >
        <IconHarnessClaude size={14} className="shrink-0" />
        <span className="shrink-0">Claude</span>
        <span className="truncate">· {active?.name ?? "官方登录"}</span>
        <span className="shrink-0">·</span>
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${guardDot}`} />
        <span className="truncate">{guardText}</span>
      </button>
      {active && (
        <button
          type="button"
          onClick={() => openProvider("restore")}
          className="shrink-0 rounded-[6px] px-1.5 py-0.5 text-[11px] text-muted opacity-0 transition-all hover:bg-active hover:text-ink group-hover/prov:opacity-100"
        >
          恢复
        </button>
      )}
    </div>
  );
}

interface SessionRowProps {
  entry: Entry;
  active: boolean;
  editing: boolean;
  editingValue: string;
  menuOpen: boolean;
  draggable: boolean;
  now: number;
  showHarness: boolean;
  onSelect: () => void;
  onToggleArchive: () => void;
  onRequestDelete?: () => void;
  onOpenMenu: (rect: DOMRect, alignLeft?: boolean) => void;
  onEditChange: (value: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onDragStart: () => void;
  onDropOn: () => void;
}

function SessionRow({
  entry,
  active,
  editing,
  editingValue,
  menuOpen,
  draggable,
  now,
  showHarness,
  onSelect,
  onToggleArchive,
  onRequestDelete,
  onOpenMenu,
  onEditChange,
  onCommitRename,
  onCancelRename,
  onDragStart,
  onDropOn,
}: SessionRowProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const cancelledRef = useRef(false);
  const [dragOver, setDragOver] = useState(false);

  useEffect(() => {
    if (editing) {
      cancelledRef.current = false;
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  return (
    <div
      role="button"
      tabIndex={0}
      draggable={draggable && !editing}
      onDragStart={(event) => {
        if (!draggable || editing) return;
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", entry.key);
        onDragStart();
      }}
      onDragOver={(event) => {
        if (!draggable) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        if (!dragOver) setDragOver(true);
      }}
      onDragLeave={() => {
        if (dragOver) setDragOver(false);
      }}
      onDrop={(event) => {
        if (!draggable) return;
        event.preventDefault();
        setDragOver(false);
        onDropOn();
      }}
      onClick={() => {
        if (!editing) onSelect();
      }}
      onContextMenu={(event) => {
        if (editing) return;
        event.preventDefault();
        onOpenMenu(new DOMRect(event.clientX, event.clientY, 0, 0), true);
      }}
      onKeyDown={(event) => {
        if (isImeComposing(event)) return;
        if (editing) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect();
        }
      }}
      className={`group relative flex w-full cursor-pointer items-center gap-2 rounded-[9px] px-2 py-1.5 text-left transition-colors ${
        active ? "bg-active text-ink" : menuOpen ? "bg-hover text-ink" : "text-ink/90 hover:bg-hover"
      } ${dragOver ? "ring-1 ring-blue/60 bg-blue-soft/30" : ""}`}
    >
      <StatusIndicator status={entry.status} />
      {showHarness && (entry.harness === "claude" ? <IconHarnessClaude size={11} className="shrink-0 text-subtle" /> : <IconHarnessAntigravity size={11} className="shrink-0 text-subtle" />)}

      {editing ? (
        <input
          ref={inputRef}
          value={editingValue}
          onChange={(event) => onEditChange(event.target.value)}
          onClick={(event) => event.stopPropagation()}
          onBlur={() => {
            if (!cancelledRef.current) onCommitRename();
          }}
          onKeyDown={(event) => {
            if (isImeComposing(event)) return;
            event.stopPropagation();
            if (event.key === "Enter") {
              event.preventDefault();
              onCommitRename();
            } else if (event.key === "Escape") {
              event.preventDefault();
              cancelledRef.current = true;
              onCancelRename();
            }
          }}
          className="min-w-0 flex-1 rounded border border-line-strong bg-canvas px-1.5 py-0.5 text-[12.5px] text-ink outline-none"
        />
      ) : (
        <span className={`min-w-0 flex-1 truncate text-[13px] ${active ? "font-medium" : ""}`}>
          {entry.title}
        </span>
      )}

      {!editing && entry.status === "pending" && (
        <span className="shrink-0 rounded bg-warn/15 px-1 py-px text-[10px] font-medium text-warn group-hover:hidden">
          待确认
        </span>
      )}

      {!editing && (
        <div
          className={`shrink-0 items-center gap-0.5 ${
            menuOpen ? "flex" : "hidden group-hover:flex"
          }`}
        >
          <button
            type="button"
            title={entry.archived ? "取消归档" : "归档会话"}
            aria-label={entry.archived ? "取消归档" : "归档会话"}
            onClick={(event) => {
              event.stopPropagation();
              onToggleArchive();
            }}
            className="flex h-5 w-5 items-center justify-center rounded-[5px] text-muted transition-colors hover:bg-active hover:text-ink"
          >
            <IconArchive size={12} />
          </button>
          {onRequestDelete && (
            <button
              type="button"
              title="永久删除会话"
              aria-label="永久删除会话"
              onClick={(event) => {
                event.stopPropagation();
                onRequestDelete();
              }}
              className="flex h-5 w-5 items-center justify-center rounded-[5px] text-muted transition-colors hover:bg-active hover:text-danger"
            >
              <IconTrash size={12} />
            </button>
          )}
          <button
            type="button"
            title="更多操作"
            aria-label="更多操作"
            onClick={(event) => {
              event.stopPropagation();
              onOpenMenu(event.currentTarget.getBoundingClientRect());
            }}
            className="flex h-5 w-5 items-center justify-center rounded-[5px] text-muted transition-colors hover:bg-active hover:text-ink"
          >
            <IconMoreHorizontal size={13} />
          </button>
        </div>
      )}

      {!editing && (
        <div
          className={`shrink-0 items-center gap-1 ${
            menuOpen ? "hidden" : "flex group-hover:hidden"
          }`}
        >
          {entry.pinned && <IconPin size={11} className="text-muted/80" />}
          {entry.time !== 0 && <span className="tabular-nums text-[11px] text-subtle">
            {relativeTime(entry.time, now)}
          </span>}
        </div>
      )}
    </div>
  );
}

const TAB_LABELS: { id: SidebarTab; label: string }[] = [
  { id: "active", label: "进行中" },
  { id: "archived", label: "已归档" },
  { id: "projects", label: "项目" },
];

export function Sidebar() {
  const sessions = useApp((state) => state.sessions);
  const tabs = useApp((state) => state.tabs);
  const activeTabId = useApp((state) => state.activeTabId);
  const forkingTabs = useApp((state) => state.forkingTabs);
  const antigravityStatus = useApp((state) => state.harnessStatuses.antigravity);
  const guard = useApp((state) => state.guard);
  const recentProjects = useApp((state) => state.recentProjects);
  const workspace = useApp((state) => state.workspace);
  const {
    newChat,
    openSession,
    selectTab,
    setSettingsOpen,
    stopProcess,
    forkFromMessage,
    togglePin,
    toggleArchive,
    deleteArchivedSession,
    deleteAllArchivedSessions,
    addProject,
    removeProject,
    renameSession,
    setSidebarTab,
    setSidebarView,
    setSidebarSort,
    setSidebarWidth,
    setSidebarHarnessFilter,
    toggleSidebarCollapsed,
    toggleProjectCollapsed,
    moveSessionOrder,
    openWorktreeDialog,
    openWorktreeRemoveDialog,
    showToast,
  } = useApp.getState();

  const [query, setQuery] = useState("");
  const [newMenuOpen, setNewMenuOpen] = useState(false);
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  const [rowMenu, setRowMenu] = useState<RowMenuAnchor | null>(null);
  const [renamingKey, setRenamingKey] = useState<string | null>(null);
  const [renamingTitle, setRenamingTitle] = useState("");
  const [draggingKey, setDraggingKey] = useState<string | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState<DeleteConfirm | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const [windowWidth, setWindowWidth] = useState(() => window.innerWidth);
  const sidebarWidth = Math.min(dragWidth ?? workspace.sidebarWidth, maxSidebarWidth(windowWidth));

  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const newMenuRef = useRef<HTMLDivElement>(null);
  const viewMenuRef = useRef<HTMLDivElement>(null);
  const rowMenuRef = useRef<HTMLDivElement>(null);
  const scrollListRef = useRef<HTMLDivElement>(null);
  const now = useNow(60_000);

  const tabValues = Object.values(tabs);
  const allEntries = useMemo(
    () => buildEntries(sessions, tabValues, workspace),
    [sessions, tabValues, workspace],
  );
  const showHarness = new Set(allEntries.map((entry) => entry.harness)).size > 1;
  const activeCwd = activeTabId ? tabs[activeTabId]?.cwd : undefined;
  const allProjects = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    const push = (cwd: string) => {
      if (!cwd || seen.has(cwd)) return;
      seen.add(cwd);
      list.push(cwd);
    };
    if (activeCwd) push(activeCwd);
    for (const cwd of workspace.managedProjects) push(cwd);
    for (const cwd of recentProjects) push(cwd);
    for (const entry of allEntries) push(entry.cwd);
    for (const space of workspace.worktreeSpaces) { push(space.parentCwd); push(space.path); }
    const spaces = new Map(workspace.worktreeSpaces.map((space) => [space.path, space]));
    return list.filter((cwd) => !spaces.has(cwd)).flatMap((cwd) =>
      [cwd, ...list.filter((path) => spaces.get(path)?.parentCwd === cwd)]);
  }, [activeCwd, workspace.managedProjects, recentProjects, allEntries, workspace.worktreeSpaces]);
  const projectLabel = (cwd: string) => {
    const space = workspace.worktreeSpaces.find((item) => item.path === cwd);
    return space ? `${projectNameOf(space.parentCwd)} / ${space.name}` : projectNameOf(cwd);
  };

  const filter = query.trim().toLowerCase();
  const harnessFilter = workspace.sidebarHarnessFilter;
  const matchesFilter = (entry: Entry) =>
    (harnessFilter === "all" || entry.harness === harnessFilter) && (!filter ||
    entry.title.toLowerCase().includes(filter) ||
    entry.projectName.toLowerCase().includes(filter) ||
    entry.cwd.toLowerCase().includes(filter) ||
    (entry.sessionId?.toLowerCase().includes(filter) ?? false));

  const activeEntries = useMemo(
    () => allEntries.filter((entry) => !entry.archived && matchesFilter(entry)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [allEntries, filter, harnessFilter],
  );
  const archivedEntries = useMemo(
    () => allEntries.filter((entry) => entry.archived && matchesFilter(entry)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [allEntries, filter, harnessFilter],
  );
  const totalArchivedCount = useMemo(
    () => allEntries.filter((entry) => entry.archived).length,
    [allEntries],
  );

  const pinnedActiveEntries = useMemo(
    () => sortEntries(activeEntries.filter((e) => e.pinned), workspace.sidebarSort, workspace.manualOrder),
    [activeEntries, workspace.sidebarSort, workspace.manualOrder],
  );

  const unpinnedActiveEntries = useMemo(
    () => sortEntries(activeEntries.filter((e) => !e.pinned), workspace.sidebarSort, workspace.manualOrder),
    [activeEntries, workspace.sidebarSort, workspace.manualOrder],
  );

  const flatActiveEntries = useMemo(
    () => [...pinnedActiveEntries, ...unpinnedActiveEntries],
    [pinnedActiveEntries, unpinnedActiveEntries],
  );

  const groupedActiveProjects = useMemo<ProjectGroup[]>(() => {
    const byCwd = new Map<string, ProjectGroup>();
    if (!filter && harnessFilter === "all") {
      for (const cwd of workspace.managedProjects) {
        byCwd.set(cwd, {
          cwd,
          projectName: projectNameOf(cwd),
          time: 0,
          entries: [],
        });
      }
    }
    for (const entry of unpinnedActiveEntries) {
      const group = byCwd.get(entry.cwd) ?? {
        cwd: entry.cwd,
        projectName: entry.projectName,
        time: 0,
        entries: [],
      };
      group.entries.push(entry);
      group.time = Math.max(group.time, entry.time);
      byCwd.set(entry.cwd, group);
    }
    if (filter && harnessFilter === "all") {
      for (const cwd of workspace.managedProjects) {
        const name = projectNameOf(cwd);
        if (!byCwd.has(cwd) && (name.toLowerCase().includes(filter) || cwd.toLowerCase().includes(filter))) {
          byCwd.set(cwd, { cwd, projectName: name, time: 0, entries: [] });
        }
      }
    }
    return [...byCwd.values()]
      .map((group) => ({
        ...group,
        entries: sortEntries(group.entries, workspace.sidebarSort, workspace.manualOrder),
      }))
      .sort((a, b) => b.time - a.time);
  }, [unpinnedActiveEntries, workspace.managedProjects, workspace.sidebarSort, workspace.manualOrder, filter, harnessFilter]);

  const flatArchivedEntries = useMemo(
    () => sortEntries(archivedEntries, workspace.sidebarSort, workspace.manualOrder),
    [archivedEntries, workspace.sidebarSort, workspace.manualOrder],
  );

  const spacePaths = useMemo(
    () => new Set(workspace.worktreeSpaces.map((s) => s.path)),
    [workspace.worktreeSpaces],
  );
  const visibleSpaces = useMemo(() => {
    if (harnessFilter !== "all") {
      const paths = new Set(groupedActiveProjects.filter((g) => g.entries.length > 0).map((g) => g.cwd));
      return workspace.worktreeSpaces.filter((space) => paths.has(space.path));
    }
    if (!filter) return workspace.worktreeSpaces;
    const spaceCwdsWithEntries = new Set(
      groupedActiveProjects.filter((g) => g.entries.length > 0).map((g) => g.cwd),
    );
    return workspace.worktreeSpaces.filter(
      (s) =>
        s.name.toLowerCase().includes(filter) ||
        s.path.toLowerCase().includes(filter) ||
        s.branch.toLowerCase().includes(filter) ||
        spaceCwdsWithEntries.has(s.path),
    );
  }, [workspace.worktreeSpaces, filter, groupedActiveProjects, harnessFilter]);
  const nestedActiveProjects = useMemo(
    () =>
      nestWorktreeSpaces(groupedActiveProjects, visibleSpaces, (cwd) => ({
        cwd,
        projectName: projectNameOf(cwd),
        time: 0,
        entries: [],
      })),
    [groupedActiveProjects, visibleSpaces],
  );

  const groupedArchivedProjects = useMemo<ProjectGroup[]>(() => {
    const byCwd = new Map<string, ProjectGroup>();
    for (const entry of archivedEntries) {
      const group = byCwd.get(entry.cwd) ?? {
        cwd: entry.cwd,
        projectName: entry.projectName,
        time: 0,
        entries: [],
      };
      group.entries.push(entry);
      group.time = Math.max(group.time, entry.time);
      byCwd.set(entry.cwd, group);
    }
    return [...byCwd.values()]
      .map((group) => ({
        ...group,
        entries: sortEntries(group.entries, workspace.sidebarSort, workspace.manualOrder),
      }))
      .sort((a, b) => b.time - a.time);
  }, [archivedEntries, workspace.sidebarSort, workspace.manualOrder]);

  const projectCountMap = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of allEntries) {
      if (!entry.archived && (harnessFilter === "all" || entry.harness === harnessFilter)) {
        counts.set(entry.cwd, (counts.get(entry.cwd) ?? 0) + 1);
      }
    }
    return counts;
  }, [allEntries, harnessFilter]);

  const filteredProjects = useMemo(
    () =>
      allProjects.filter(
        (cwd) => !filter || projectLabel(cwd).toLowerCase().includes(filter) || cwd.toLowerCase().includes(filter),
      ),
    [allProjects, filter, workspace.worktreeSpaces],
  );

  useEffect(() => {
    if (!newMenuOpen) return;
    const onDown = (event: MouseEvent) => {
      if (!newMenuRef.current?.contains(event.target as Node)) setNewMenuOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") setNewMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [newMenuOpen]);

  useEffect(() => {
    if (!viewMenuOpen) return;
    const onDown = (event: MouseEvent) => {
      if (!viewMenuRef.current?.contains(event.target as Node)) setViewMenuOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") setViewMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [viewMenuOpen]);

  useEffect(() => {
    if (!rowMenu) return;
    const onDown = (event: MouseEvent) => {
      if (!rowMenuRef.current?.contains(event.target as Node)) setRowMenu(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") setRowMenu(null);
    };
    const onScroll = () => setRowMenu(null);
    const scrollEl = scrollListRef.current;
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    scrollEl?.addEventListener("scroll", onScroll);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      scrollEl?.removeEventListener("scroll", onScroll);
    };
  }, [rowMenu]);

  useEffect(() => {
    if (!deleteConfirm) return;
    const onKey = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape" && !deleting) setDeleteConfirm(null);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [deleteConfirm, deleting]);

  if (workspace.sidebarCollapsed) return null;

  const handleConfirmDelete = async () => {
    if (!deleteConfirm || deleting) return;
    setDeleting(true);
    try {
      if (deleteConfirm.kind === "single") {
        await deleteArchivedSession(deleteConfirm.key);
      } else {
        await deleteAllArchivedSessions();
      }
      setDeleteConfirm(null);
    } finally {
      setDeleting(false);
    }
  };

  const chooseFolderForChat = async () => {
    setNewMenuOpen(false);
    const cwd = await bridge.pickDirectory();
    if (cwd) newChat(cwd);
  };

  const handleNewProject = async () => {
    const cwd = await bridge.pickDirectory();
    if (cwd) {
      addProject(cwd);
      newChat(cwd);
    }
  };

  const handleSelectEntry = (entry: Entry) => {
    if (entry.tabId) selectTab(entry.tabId);
    else if (entry.summary) void openSession(entry.summary);
  };

  const handleOpenRowMenu = (entry: Entry, siblings: Entry[], rect: DOMRect, alignLeft = false) => {
    if (!alignLeft && rowMenu?.entry.key === entry.key) {
      setRowMenu(null);
      return;
    }
    const menuWidth = 172;
    const estimatedHeight = 256;
    const top = Math.min(rect.bottom + 4, window.innerHeight - estimatedHeight - 12);
    const rawLeft = alignLeft ? rect.left : rect.right - menuWidth;
    const left = Math.min(Math.max(8, rawLeft), window.innerWidth - menuWidth - 8);
    setRowMenu({ entry, siblings, top, left });
  };

  const ensureManualOrderThenMove = (siblings: Entry[], fromKey: string, toKey: string) => {
    if (fromKey === toKey) return;
    const keys = siblings.map((s) => s.key);
    const currentOrder = useApp.getState().workspace.manualOrder;
    const missingAny = keys.some((k) => !currentOrder.includes(k));
    if (missingAny && keys.length >= 2) {
      // Seed siblings into manualOrder in their exact current visual order so moveSessionOrder lands adjacently.
      const ordered = [...currentOrder];
      const missing = keys.filter((k) => !ordered.includes(k));
      if (ordered.length === 0 && missing.length >= 2) {
        moveSessionOrder(missing[1], missing[0]);
        for (let i = 2; i < missing.length; i++) {
          moveSessionOrder(missing[i], missing[i - 1]);
          moveSessionOrder(missing[i - 1], missing[i]);
        }
      } else {
        for (const k of missing) {
          const prev = ordered[ordered.length - 1];
          if (prev) {
            moveSessionOrder(k, prev);
            moveSessionOrder(prev, k);
            ordered.push(k);
          }
        }
      }
    }
    moveSessionOrder(fromKey, toKey);
  };

  const collapsedSet = new Set(workspace.collapsedProjects);
  const currentGroups =
    workspace.sidebarTab === "archived" ? groupedArchivedProjects : nestedActiveProjects;
  const anyCollapsed = currentGroups.some((g) => collapsedSet.has(g.cwd));

  const toggleAllGroups = () => {
    if (anyCollapsed) {
      for (const g of currentGroups) {
        if (collapsedSet.has(g.cwd)) toggleProjectCollapsed(g.cwd);
      }
    } else {
      for (const g of currentGroups) {
        if (!collapsedSet.has(g.cwd)) toggleProjectCollapsed(g.cwd);
      }
    }
    setViewMenuOpen(false);
  };

  const modeLabel =
    workspace.sidebarTab === "projects"
      ? "项目"
      : workspace.sidebarTab === "archived"
        ? "已归档"
        : workspace.sidebarView === "flat"
          ? "平铺列表"
          : "项目";

  const guardText = !guard
    ? "检查中"
    : !guard.reachable
      ? "ClaudeGuard 未运行"
      : guard.gateOpen
        ? `已放行 · ${guard.exitCountry ?? "--"}`
        : "闸门关闭";
  const guardDot = !guard || !guard.reachable ? "bg-muted" : guard.gateOpen ? "bg-ok" : "bg-danger";

  const renderEntryRow = (entry: Entry, siblings: Entry[]) => {
    const active = entry.tabId !== null && entry.tabId === activeTabId;
    const editing = renamingKey === entry.key;
    return (
      <SessionRow
        key={entry.key}
        entry={entry}
        active={active}
        editing={editing}
        editingValue={editing ? renamingTitle : ""}
        menuOpen={rowMenu?.entry.key === entry.key}
        draggable={workspace.sidebarSort === "manual"}
        now={now}
        showHarness={showHarness}
        onSelect={() => handleSelectEntry(entry)}
        onToggleArchive={() => toggleArchive(entry.key)}
        onRequestDelete={
          workspace.sidebarTab === "archived" && entry.archived
            ? () => setDeleteConfirm({ kind: "single", key: entry.key, title: entry.title })
            : undefined
        }
        onOpenMenu={(rect, alignLeft) => handleOpenRowMenu(entry, siblings, rect, alignLeft)}
        onEditChange={setRenamingTitle}
        onCommitRename={() => {
          renameSession(entry.key, renamingTitle);
          setRenamingKey(null);
        }}
        onCancelRename={() => setRenamingKey(null)}
        onDragStart={() => setDraggingKey(entry.key)}
        onDropOn={() => {
          if (draggingKey && draggingKey !== entry.key && siblings.some((s) => s.key === draggingKey)) {
            ensureManualOrderThenMove(siblings, draggingKey, entry.key);
          }
          setDraggingKey(null);
        }}
      />
    );
  };

  return (
    <aside style={{ width: sidebarWidth }} className="relative flex h-full shrink-0 flex-col border-r border-line/60 bg-surface">
      {/* Top drag header */}
      <div data-tauri-drag-region className="flex h-10 shrink-0 items-center justify-end px-2.5">
        <button
          type="button"
          onClick={toggleSidebarCollapsed}
          title={`收起侧边栏 (${shortcutLabel("sidebar")})`}
          aria-label="收起侧边栏"
          className="flex h-7 w-7 items-center justify-center rounded-[7px] text-muted transition-colors hover:bg-hover hover:text-ink"
        >
          <IconSidebar size={15} />
        </button>
      </div>

      {/* Top controls: borderless flat rows matching Codex / Antigravity / Kimi Code */}
      <div className="flex flex-col gap-0.5 px-2 pb-2">
        <div ref={newMenuRef} className="relative">
          <div className="group/new flex items-center rounded-[8px] transition-colors hover:bg-hover">
            <button
              type="button"
              onClick={() => void startPrimaryNewChat()}
              title={`新建会话 (${shortcutLabel("new-chat")})`}
              className="flex min-w-0 flex-1 items-center gap-2 px-2.5 py-1.5 text-left text-[13px] font-medium text-ink/90 transition-colors group-hover/new:text-ink"
            >
              <IconPlus size={14.5} className="shrink-0 text-muted transition-colors group-hover/new:text-ink" />
              <span className="truncate">新建会话</span>
            </button>
            <button
              type="button"
              onClick={() => setNewMenuOpen((open) => !open)}
              title="选择项目新建会话"
              aria-label="选择项目新建会话"
              className={`mr-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] text-muted transition-all hover:bg-active hover:text-ink ${
                newMenuOpen ? "bg-active text-ink opacity-100" : "opacity-60 group-hover/new:opacity-100"
              }`}
            >
              <IconChevronDown size={13} />
            </button>
          </div>
          {newMenuOpen && (
            <div className="popover-panel absolute left-0 right-0 top-full z-20 mt-1.5 flex max-h-[260px] flex-col gap-0.5 overflow-y-auto p-1">
              {allProjects
                .map((cwd) => (
                  <div
                    key={cwd}
                    className="group/item flex items-center gap-1 rounded-[7px] transition-colors hover:bg-hover"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setNewMenuOpen(false);
                        newChat(cwd);
                      }}
                      className="flex min-w-0 flex-1 flex-col items-start px-2.5 py-1.5 text-left"
                    >
                      <span className="flex max-w-full items-center gap-1.5 text-[12.5px] text-ink">
                        {spacePaths.has(cwd) ? <IconGitBranch size={13} className="shrink-0 text-muted" /> : <IconFolder size={13} className="shrink-0 text-muted" />}
                        <span className="truncate">{cwd === activeCwd ? "当前项目 · " : ""}{projectLabel(cwd)}</span>
                      </span>
                      <span className="max-w-full truncate font-mono text-[10.5px] text-muted">{cwd}</span>
                    </button>
                    {!spacePaths.has(cwd) && (
                      <button
                        type="button"
                        onClick={() => {
                          setNewMenuOpen(false);
                          openWorktreeDialog(cwd);
                        }}
                        title={`在 ${projectNameOf(cwd)} 新建 Worktree 空间`}
                        aria-label={`在 ${projectNameOf(cwd)} 新建 Worktree 空间`}
                        className="mr-1.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] text-muted opacity-0 transition-all hover:bg-active hover:text-ok group-hover/item:opacity-100"
                      >
                        <IconGitBranch size={13} />
                      </button>
                    )}
                  </div>
                ))}
              {allProjects.length > 0 && <div className="my-0.5 border-t border-line" />}
              <button
                type="button"
                onClick={() => void chooseFolderForChat()}
                className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
              >
                <IconFolderPlus size={14} className="text-muted" />
                <span>选择文件夹…</span>
              </button>
            </div>
          )}
        </div>

        {/* Seamless search row */}
        <div className="group/search flex items-center rounded-[8px] px-2.5 py-1.5 text-muted transition-colors hover:bg-hover focus-within:bg-hover">
          <IconSearch size={14} className="shrink-0 text-muted transition-colors group-hover/search:text-ink group-focus-within/search:text-ink" />
          <input
            data-session-search
            title={`搜索会话 (${shortcutLabel("search")})`}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索"
            className="min-w-0 flex-1 bg-transparent pl-2 text-[13px] text-ink outline-none placeholder:text-muted"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              title="清除搜索"
              aria-label="清除搜索"
              className="ml-1 flex h-4 w-4 shrink-0 items-center justify-center rounded text-muted hover:bg-active hover:text-ink"
            >
              <IconX size={12} />
            </button>
          )}
        </div>

        {/* Soft 3-Segment Control */}
        <div className="mt-1 grid grid-cols-3 rounded-[9px] bg-hover/70 p-0.5">
          {TAB_LABELS.map((tab) => {
            const active = workspace.sidebarTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  setSidebarTab(tab.id);
                  setRowMenu(null);
                  setViewMenuOpen(false);
                }}
                className={`rounded-[7px] py-1 text-center text-[12px] transition-all ${
                  active
                    ? "bg-surface-elevated font-medium text-ink shadow-xs"
                    : "text-muted hover:text-ink"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* Toolbar row */}
        <div className="relative mt-1 flex items-center justify-between px-1.5 pt-0.5">
          <span className="text-[11.5px] font-medium text-muted">{modeLabel}</span>
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              onClick={() => void handleNewProject()}
              title="新建项目"
              aria-label="新建项目"
              className="flex h-6 w-6 items-center justify-center rounded-[6px] text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconFolderPlus size={14} />
            </button>
              <div ref={viewMenuRef} className="relative">
                <button
                  type="button"
                  onClick={() => setViewMenuOpen((open) => !open)}
                  title="视图与排序"
                  aria-label="视图与排序"
                  className={`relative flex h-6 w-6 items-center justify-center rounded-[6px] transition-colors hover:bg-hover hover:text-ink ${
                    viewMenuOpen ? "bg-hover text-ink" : "text-muted"
                  }`}
                >
                  <IconSliders size={13.5} />
                  {harnessFilter !== "all" && <span className="absolute right-0 top-0 h-1.5 w-1.5 rounded-full bg-blue" />}
                </button>
                {viewMenuOpen && (
                  <div className="popover-panel absolute right-0 top-full z-20 mt-1.5 w-[176px] p-1.5">
                    <div className="px-2 pb-1 pt-0.5 text-[11px] font-medium text-subtle">智能体</div>
                    {(["all", "claude", "antigravity"] as const).map((id) => (
                      <button key={id} type="button" onClick={() => { setSidebarHarnessFilter(id); setViewMenuOpen(false); }}
                        className="flex w-full items-center gap-2 rounded-[7px] px-2 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover">
                        {id === "claude" ? <IconHarnessClaude size={13.5} className="text-muted" /> : id === "antigravity" ? <IconHarnessAntigravity size={13.5} className="text-muted" /> : <span className="w-[13.5px]" />}
                        <span className="flex-1">{id === "all" ? "全部" : harnessLabel(id)}</span>
                        {harnessFilter === id && <IconCheck size={13} className="text-ink" />}
                      </button>
                    ))}
                    <div className="my-1 border-t border-line" />
                    <div className="px-2 pb-1 pt-0.5 text-[11px] font-medium text-subtle">视图</div>
                    <button
                      type="button"
                      onClick={() => {
                        setSidebarView("flat" as SidebarView);
                        setViewMenuOpen(false);
                      }}
                      className="flex w-full items-center gap-2 rounded-[7px] px-2 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
                    >
                      <IconList size={13.5} className="text-muted" />
                      <span className="flex-1">平铺列表</span>
                      {workspace.sidebarView === "flat" && <IconCheck size={13} className="text-ink" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setSidebarView("grouped" as SidebarView);
                        setViewMenuOpen(false);
                      }}
                      className="flex w-full items-center gap-2 rounded-[7px] px-2 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
                    >
                      <IconLayers size={13.5} className="text-muted" />
                      <span className="flex-1">按项目分组</span>
                      {workspace.sidebarView === "grouped" && <IconCheck size={13} className="text-ink" />}
                    </button>

                    <div className="my-1 border-t border-line" />
                    <div className="px-2 pb-1 pt-0.5 text-[11px] font-medium text-subtle">排序</div>
                    <button
                      type="button"
                      onClick={() => {
                        setSidebarSort("recent");
                        setViewMenuOpen(false);
                      }}
                      className="flex w-full items-center gap-2 rounded-[7px] px-2 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
                    >
                      <span className="flex-1 pl-0.5">按最近活动</span>
                      {workspace.sidebarSort === "recent" && <IconCheck size={13} className="text-ink" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setSidebarSort("manual");
                        setViewMenuOpen(false);
                      }}
                      className="flex w-full items-center gap-2 rounded-[7px] px-2 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
                    >
                      <span className="flex-1 pl-0.5">手动排序</span>
                      {workspace.sidebarSort === "manual" && <IconCheck size={13} className="text-ink" />}
                    </button>

                    {workspace.sidebarView === "grouped" && currentGroups.length > 0 && (
                      <>
                        <div className="my-1 border-t border-line" />
                        <button
                          type="button"
                          onClick={toggleAllGroups}
                          className="flex w-full items-center gap-2 rounded-[7px] px-2 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
                        >
                          <span className="flex-1 pl-0.5">{anyCollapsed ? "全部展开" : "全部折叠"}</span>
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
          </div>
        </div>
      </div>

      {/* Main list area */}
      <div ref={scrollListRef} className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {harnessFilter !== "all" && <div className="mb-1 flex items-center px-1.5">
          <span className="inline-flex items-center gap-1 rounded-full bg-active px-2 py-0.5 text-[11px] text-muted">
            仅显示 {harnessLabel(harnessFilter)}
            <button type="button" aria-label="显示全部智能体" onClick={() => setSidebarHarnessFilter("all")}><IconX size={12} /></button>
          </span>
        </div>}
        {workspace.sidebarTab === "projects" ? (
          <div className="flex flex-col gap-0.5">
            <button
              type="button"
              onClick={() => void handleNewProject()}
              className="flex items-center gap-2 rounded-[8px] px-2.5 py-1.5 text-left text-[13px] text-ink/90 transition-colors hover:bg-hover hover:text-ink"
            >
              <IconFolderPlus size={14.5} className="shrink-0 text-muted" />
              <span>新建项目</span>
            </button>

            {filteredProjects.length === 0 ? (
              <div className="px-2 py-6 text-center text-[12px] text-subtle">
                {filter ? "没有匹配的项目" : "暂无项目，点击上方新建"}
              </div>
            ) : (
              filteredProjects.map((cwd) => {
                const isManaged = workspace.managedProjects.includes(cwd);
                const count = projectCountMap.get(cwd) ?? 0;
                return (
                  <div
                    key={cwd}
                    className="group relative flex items-center gap-2 rounded-[8px] px-2.5 py-2 transition-colors hover:bg-hover"
                  >
                    {spacePaths.has(cwd) ? <IconGitBranch size={14.5} className="shrink-0 text-muted" /> : <IconFolder size={14.5} className="shrink-0 text-muted" />}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[13px] font-medium text-ink">
                          {projectLabel(cwd)}
                        </span>
                        <span className="shrink-0 font-mono text-[11px] text-subtle">
                          {count}
                        </span>
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[11px] text-subtle" title={cwd}>
                        {cwd}
                      </div>
                    </div>
                    <div className="absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5 rounded-[8px] bg-hover opacity-0 transition-opacity group-hover:opacity-100">
                      <button
                        type="button"
                        onClick={() => newChat(cwd)}
                        title={`在 ${projectNameOf(cwd)} 新建会话`}
                        aria-label={`在 ${projectNameOf(cwd)} 新建会话`}
                        className="flex h-6 w-6 items-center justify-center rounded-[6px] text-muted transition-colors hover:bg-active hover:text-ink"
                      >
                        <IconPlus size={13} />
                      </button>
                      {!spacePaths.has(cwd) && (
                        <button
                          type="button"
                          onClick={() => openWorktreeDialog(cwd)}
                          title={`在 ${projectNameOf(cwd)} 新建 Worktree 空间`}
                          aria-label={`在 ${projectNameOf(cwd)} 新建 Worktree 空间`}
                          className="flex h-6 w-6 items-center justify-center rounded-[6px] text-muted transition-colors hover:bg-active hover:text-ok"
                        >
                          <IconGitBranch size={12.5} />
                        </button>
                      )}
                      {isManaged && (
                        <button
                          type="button"
                          onClick={() => removeProject(cwd)}
                          title="从项目列表移除"
                          aria-label="从项目列表移除"
                          className="flex h-6 w-6 items-center justify-center rounded-[6px] text-muted transition-colors hover:bg-active hover:text-danger"
                        >
                          <IconTrash size={12.5} />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        ) : workspace.sidebarTab === "archived" ? (
          flatArchivedEntries.length === 0 ? (
            <div className="px-3 py-8 text-center text-[12px] text-subtle">
              {harnessFilter !== "all" ? `没有 ${harnessLabel(harnessFilter)} 的会话` : filter ? "没有匹配的归档会话" : "暂无已归档会话"}
            </div>
          ) : (
            <>
              <div className="mb-1.5 flex items-center justify-between gap-2 px-1.5 py-0.5 text-[11.5px] text-muted">
                <span>共 {archivedEntries.length} 个已归档会话</span>
                {!filter && totalArchivedCount > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      setDeleteConfirm({ kind: "bulk", count: totalArchivedCount })
                    }
                    className="inline-flex items-center gap-1 rounded-[6px] px-1.5 py-0.5 text-[11.5px] text-muted transition-colors hover:bg-danger/10 hover:text-danger"
                  >
                    <IconTrash size={11.5} />
                    <span>清空已归档</span>
                  </button>
                )}
              </div>
              {workspace.sidebarView === "flat" ? (
                <div className="flex flex-col gap-0.5">
                  {flatArchivedEntries.map((entry) => renderEntryRow(entry, flatArchivedEntries))}
                </div>
              ) : (
                groupedArchivedProjects.map((group) => {
                  const collapsed = collapsedSet.has(group.cwd);
                  return (
                    <div key={group.cwd} className="mb-2.5">
                      <div className="group/hdr flex items-center justify-between px-1.5 pb-1">
                        <button
                          type="button"
                          onClick={() => toggleProjectCollapsed(group.cwd)}
                          className="flex min-w-0 flex-1 items-center gap-1 text-left text-[11.5px] font-medium text-muted transition-colors hover:text-ink"
                        >
                          {collapsed ? <IconChevronRight size={12.5} /> : <IconChevronDown size={12.5} />}
                          <IconFolder size={12.5} className="text-muted/80" />
                          <span className="truncate">{group.projectName}</span>
                        </button>
                      </div>
                      {!collapsed && (
                        <div className="flex flex-col gap-0.5">
                          {group.entries.map((entry) => renderEntryRow(entry, group.entries))}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </>
          )
        ) : flatActiveEntries.length === 0 && nestedActiveProjects.length === 0 ? (
          <div className="px-3 py-8 text-center text-[12px] text-subtle">
            {harnessFilter !== "all" ? `没有 ${harnessLabel(harnessFilter)} 的会话` : filter ? "没有匹配的会话" : "点击上方「新建会话」开始"}
          </div>
        ) : workspace.sidebarView === "flat" ? (
          <div className="flex flex-col gap-0.5">
            {flatActiveEntries.map((entry) => renderEntryRow(entry, flatActiveEntries))}
          </div>
        ) : (
          <>
            {pinnedActiveEntries.length > 0 && (
              <div className="mb-2.5">
                <div className="flex items-center gap-1 px-2 pb-1 text-[11.5px] font-medium text-muted">
                  <IconPin size={11.5} className="text-muted/80" />
                  <span>置顶会话</span>
                </div>
                <div className="flex flex-col gap-0.5">
                  {pinnedActiveEntries.map((entry) => renderEntryRow(entry, pinnedActiveEntries))}
                </div>
              </div>
            )}

            {nestedActiveProjects.map((group) => {
              const collapsed = collapsedSet.has(group.cwd);
              return (
                <div key={group.cwd} className="mb-2.5">
                  <div className="group/hdr flex items-center justify-between px-1.5 pb-1">
                    <button
                      type="button"
                      onClick={() => toggleProjectCollapsed(group.cwd)}
                      className="flex min-w-0 flex-1 items-center gap-1 text-left text-[11.5px] font-medium text-muted transition-colors hover:text-ink"
                      title={group.cwd}
                    >
                      {collapsed ? <IconChevronRight size={12.5} /> : <IconChevronDown size={12.5} />}
                      <IconFolder size={12.5} className="text-muted/80" />
                      <span className="truncate">{group.projectName}</span>
                    </button>
                    <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/hdr:opacity-100">
                      {!spacePaths.has(group.cwd) && (
                        <button
                          type="button"
                          onClick={() => openWorktreeDialog(group.cwd)}
                          title={`在 ${group.projectName} 新建 Worktree 空间`}
                          aria-label={`在 ${group.projectName} 新建 Worktree 空间`}
                          className="flex h-5 w-5 items-center justify-center rounded-[5px] text-muted transition-colors hover:bg-hover hover:text-ok"
                        >
                          <IconGitBranch size={11.5} />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => newChat(group.cwd)}
                        title={`在 ${group.projectName} 新建会话`}
                        aria-label={`在 ${group.projectName} 新建会话`}
                        className="flex h-5 w-5 items-center justify-center rounded-[5px] text-muted transition-colors hover:bg-hover hover:text-ink"
                      >
                        <IconPlus size={12} />
                      </button>
                    </div>
                  </div>
                  {!collapsed && (
                    <div className="flex flex-col gap-0.5">
                      {group.entries.length === 0 && group.spaces.length === 0 ? (
                        <div className="px-6 py-1 text-[11.5px] text-subtle">暂无会话</div>
                      ) : (
                        group.entries.map((entry) => renderEntryRow(entry, group.entries))
                      )}
                      {group.spaces.length > 0 && (
                        <div className="ml-3 mt-0.5 flex flex-col gap-0.5 border-l border-line/60 pl-2">
                          {group.spaces.map(({ space, group: spaceGroup }) => {
                            const spaceCollapsed = collapsedSet.has(space.path);
                            return (
                              <div key={space.path}>
                                <div className="group/shdr flex items-center justify-between px-1 py-0.5">
                                  <button
                                    type="button"
                                    onClick={() => toggleProjectCollapsed(space.path)}
                                    className="flex min-w-0 flex-1 items-center gap-1 text-left text-[11px] font-medium text-muted transition-colors hover:text-ink"
                                    title={`分支 ${space.branch} · ${space.path}`}
                                  >
                                    {spaceCollapsed ? (
                                      <IconChevronRight size={11} />
                                    ) : (
                                      <IconChevronDown size={11} />
                                    )}
                                    <IconGitBranch size={11} className="text-muted/80" />
                                    <span className="truncate">{space.name}</span>
                                  </button>
                                  <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/shdr:opacity-100">
                                    <button
                                      type="button"
                                      onClick={() => newChat(space.path)}
                                      title={`在 ${space.name} 新建会话`}
                                      aria-label={`在 ${space.name} 新建会话`}
                                      className="flex h-5 w-5 items-center justify-center rounded-[5px] text-muted transition-colors hover:bg-hover hover:text-ink"
                                    >
                                      <IconPlus size={11} />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => openWorktreeRemoveDialog(space)}
                                      title={`移除 Worktree 空间 ${space.name}`}
                                      aria-label={`移除 Worktree 空间 ${space.name}`}
                                      className="flex h-5 w-5 items-center justify-center rounded-[5px] text-muted transition-colors hover:bg-hover hover:text-danger"
                                    >
                                      <IconTrash size={10.5} />
                                    </button>
                                  </div>
                                </div>
                                {!spaceCollapsed && (
                                  <div className="flex flex-col gap-0.5">
                                    {spaceGroup.entries.length === 0 ? (
                                      <div className="px-5 py-1 text-[11px] text-subtle">暂无会话</div>
                                    ) : (
                                      spaceGroup.entries.map((entry) =>
                                        renderEntryRow(entry, spaceGroup.entries),
                                      )
                                    )}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </>
        )}
      </div>

      {/* Floating row action menu */}
      {rowMenu && (
        <div
          ref={rowMenuRef}
          style={{ top: rowMenu.top, left: rowMenu.left }}
          className="popover-panel fixed z-40 flex w-[172px] flex-col gap-0.5 p-1"
        >
          <button
            type="button"
            onClick={() => {
              toggleArchive(rowMenu.entry.key);
              setRowMenu(null);
            }}
            className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
          >
            <IconArchive size={13.5} className="text-muted" />
            <span>{rowMenu.entry.archived ? "取消归档" : "归档会话"}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              togglePin(rowMenu.entry.key);
              setRowMenu(null);
            }}
            className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
          >
            <IconPin size={13.5} className="text-muted" />
            <span>{rowMenu.entry.pinned ? "取消置顶" : "置顶会话"}</span>
          </button>

          {(rowMenu.entry.archived || isAcp(rowMenu.entry.harness)) && (
            <button
              type="button"
              onClick={() => {
                const target = rowMenu.entry;
                setRowMenu(null);
                setDeleteConfirm({ kind: "single", key: target.key, title: target.title });
              }}
              className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-danger transition-colors hover:bg-danger/10"
            >
              <IconTrash size={13.5} />
              <span>永久删除</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              setRenamingKey(rowMenu.entry.key);
              setRenamingTitle(rowMenu.entry.title);
              setRowMenu(null);
            }}
            className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
          >
            <IconEdit size={13.5} className="text-muted" />
            <span>重命名</span>
          </button>

          {rowMenu.entry.sessionId && (
            <button
              type="button"
              title={rowMenu.entry.sessionId}
              onClick={() => {
                const sessionId = rowMenu.entry.sessionId;
                setRowMenu(null);
                if (!sessionId) return;
                void navigator.clipboard
                  .writeText(sessionId)
                  .then(() => showToast("已复制会话 ID", "info"))
                  .catch(() => showToast("复制会话 ID 失败", "error"));
              }}
              className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
            >
              <IconCopy size={13.5} className="text-muted" />
              <span>复制会话 ID</span>
            </button>
          )}

          {rowMenu.entry.tabId && !isAcp(rowMenu.entry.harness) && (
            <button
              type="button"
              disabled={Boolean(forkingTabs[rowMenu.entry.tabId])}
              onClick={() => {
                const tabId = rowMenu.entry.tabId;
                setRowMenu(null);
                if (tabId) void forkFromMessage(tabId, null);
              }}
              className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
            >
              {forkingTabs[rowMenu.entry.tabId] ? (
                <span className="spinner !h-3 !w-3 !border-blue !border-t-transparent" aria-hidden="true" />
              ) : (
                <IconFork size={13.5} className="text-muted" />
              )}
              <span>从此处分叉</span>
            </button>
          )}

          {workspace.sidebarSort === "manual" &&
            (() => {
              const idx = rowMenu.siblings.findIndex((s) => s.key === rowMenu.entry.key);
              if (idx < 0 || rowMenu.siblings.length < 2) return null;
              const prev = idx > 0 ? rowMenu.siblings[idx - 1] : null;
              const next = idx < rowMenu.siblings.length - 1 ? rowMenu.siblings[idx + 1] : null;
              return (
                <>
                  <div className="my-0.5 border-t border-line" />
                  {prev && (
                    <button
                      type="button"
                      onClick={() => {
                        ensureManualOrderThenMove(rowMenu.siblings, rowMenu.entry.key, prev.key);
                        setRowMenu(null);
                      }}
                      className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
                    >
                      <span className="pl-5">上移</span>
                    </button>
                  )}
                  {next && (
                    <button
                      type="button"
                      onClick={() => {
                        ensureManualOrderThenMove(rowMenu.siblings, rowMenu.entry.key, next.key);
                        setRowMenu(null);
                      }}
                      className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover"
                    >
                      <span className="pl-5">下移</span>
                    </button>
                  )}
                </>
              );
            })()}

          {rowMenu.entry.live && rowMenu.entry.tabId && (
            <>
              <div className="my-0.5 border-t border-line" />
              <button
                type="button"
                onClick={() => {
                  const tabId = rowMenu.entry.tabId;
                  setRowMenu(null);
                  if (tabId) void stopProcess(tabId);
                }}
                className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-danger transition-colors hover:bg-hover"
              >
                <IconX size={13.5} />
                <span>结束进程</span>
              </button>
            </>
          )}
        </div>
      )}

      {/* Delete confirmation modal */}
      {deleteConfirm && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4 backdrop-blur-[2px]"
          onMouseDown={() => {
            if (!deleting) setDeleteConfirm(null);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={
              deleteConfirm.kind === "single" ? "永久删除会话" : "清空已归档"
            }
            onMouseDown={(event) => event.stopPropagation()}
            className="popover-panel flex w-[min(400px,92vw)] flex-col gap-3 rounded-[14px] p-5"
          >
            <h3 className="text-[15px] font-semibold text-ink">
              {deleteConfirm.kind === "single" ? "永久删除会话？" : "清空已归档？"}
            </h3>
            <p className="text-[13px] leading-[1.6] text-muted">
              {deleteConfirm.kind === "single"
                ? `确定永久删除「${deleteConfirm.title}」吗？将同时删除本地会话记录文件，此操作无法恢复。`
                : `确定永久删除 ${deleteConfirm.count} 个可删除的已归档会话及其本地记录文件吗？无法删除的会话将保留。此操作无法恢复。`}
            </p>
            <div className="mt-1 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={deleting}
                onClick={() => setDeleteConfirm(null)}
                className="rounded-[9px] border border-line bg-surface-2 px-3.5 py-1.5 text-[13px] font-medium text-ink transition-colors hover:bg-hover"
              >
                取消
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={() => void handleConfirmDelete()}
                className="inline-flex items-center gap-1.5 rounded-[9px] bg-danger px-3.5 py-1.5 text-[13px] font-medium text-white transition-opacity hover:opacity-90"
              >
                {deleting ? (
                  <>
                    <span className="spinner !border-white !border-t-transparent" />
                    <span>删除中…</span>
                  </>
                ) : (
                  <span>{deleteConfirm.kind === "single" ? "永久删除" : "全部删除"}</span>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Bottom footer */}
      <div className="flex flex-col gap-0.5 border-t border-line/60 px-2 py-2">
        <ProviderFooterRow guardText={guardText} guardDot={guardDot} />
        <button type="button" onClick={() => setSettingsOpen(true, "antigravity")} className="flex min-w-0 items-center gap-2 rounded-[8px] px-2 py-1.5 text-left text-[12px] text-muted transition-colors hover:bg-hover hover:text-ink">
          <IconHarnessAntigravity size={14} className="shrink-0" />
          <span>Antigravity</span>
          <span className="truncate">· {antigravityStatus ? antigravityStatus.installed ? antigravityStatus.version ?? "已安装" : "未安装" : "检测中"}</span>
        </button>
        <div className="flex items-center justify-between gap-1">
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            title={`设置 (${shortcutLabel("settings")})`}
            aria-label="设置"
            className="flex shrink-0 items-center gap-1.5 rounded-[8px] px-2 py-1.5 text-[12px] text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <IconSettings size={14} />
            <span>设置</span>
          </button>
        </div>
      </div>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="调整侧边栏宽度"
        onMouseDown={(event) => {
          const max = maxSidebarWidth(window.innerWidth);
          startColumnDrag(event, {
            startWidth: sidebarWidth,
            direction: 1,
            min: Math.min(220, max),
            max,
            onChange: (width) => setDragWidth(width),
            onEnd: (width, _overshoot, moved) => {
              setDragWidth(null);
              if (moved) setSidebarWidth(width);
            },
          });
        }}
        onDoubleClick={() => setSidebarWidth(DEFAULT_WORKSPACE_META.sidebarWidth)}
        className="group absolute inset-y-0 -right-1 z-20 w-2 cursor-col-resize"
      >
        <div className="mx-auto h-full w-px bg-transparent transition-colors group-hover:bg-blue/60" />
      </div>
    </aside>
  );
}
