import { MenuPresence } from "./MenuPresence";
import { RailTooltip } from "./RailTooltip";
import { HoverHighlight, SelectionThumb } from "./SelectionMotion";
import { AutomationEntry, CloudEntry, ScheduleEntry, TaskEntry, UsageEntry } from "./TaskEntry";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { bridge } from "../bridge";
import { useApp } from "../app-store";
import { pluginProblem } from "../plugins";
import { BUILTINS, formatSessionIdForCopy, harnessLabel, isAcp, isPluginId, nativeSessionId, removesLocally } from "../harness";
import { relativeTime } from "../format";
import { DEFAULT_WORKSPACE_META, type SidebarTab } from "../settings";
import {
  applyPreviewOrder,
  buildEntries,
  groupEntriesByProject,
  projectNameOf,
  resolveTopLevelProjectCwd,
  sliceVisibleSessions,
  sortEntries,
  sortProjectGroups,
  sortProjectsTabList,
  type Entry,
  type ProjectGroup,
} from "../sidebar-order";
import { nestWorktreeSpaces } from "../worktree/worktree-form";
import {
  IconArchive,
  IconCheck,
  IconCheckCircle,
  IconChevronDown,
  IconChevronRight,
  IconChevronsDownUp,
  IconChevronsUpDown,
  IconCloud,
  IconCompose,
  IconCopy,
  IconEdit,
  IconFolder,
  IconFolderPlus,
  IconFork,
  IconGitBranch,
  IconGrid,
  HarnessIcon,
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
import { resolvePrimaryNewChatCwd, startPrimaryNewChat, startSidebarChat } from "./sidebar-new-chat";
import { startColumnDrag } from "./column-drag";
import { startListReorderDrag } from "./list-drag";
import { useReorderMotion } from "./use-reorder-motion";
import { isImeComposing } from "./ime";
import {
  GROUPED_RAIL_WIDTH,
  maxGroupedRailContentWidth,
  maxSidebarWidth,
} from "./sidebar-width";
import { HarnessUpdateCard } from "./HarnessUpdateCard";
import { AppUpdateCard } from "./AppUpdateCard";
import { ParticleGlyph, SidebarStatus, StatusDot } from "./SidebarStatus";
import { ProjectCards } from "./ProjectCards";
import { ARCHIVED_CARD_ID, buildProjectCards, cardSections } from "./sidebar-cards";
import { formatWorkspacePath } from "./WorkspacePicker";
import { useRouter } from "../router/ledger";
import { SidebarQuota } from "./SidebarQuota";
import {
  canStartInlineRename,
  collectProjectGroupEntries,
  collectVisibleSidebar,
  computeMenuPosition,
  disambiguateProjectParents,
  planProjectArchive,
  resolveInlineRenameCommit,
  summarizeGroupStatus,
  type GroupStatusSummary,
  type InlineRenamePointerDown,
  type MenuAnchorRect,
} from "./sidebar-entries";
import { msg, useUiLanguage } from "../locale";
import { searchSessionHistory, type SessionSearchProgress } from "../search/session-search";
import { writeClipboardText } from "./clipboard";

interface RowMenuAnchor {
  entry: Entry;
  siblings: Entry[];
  order: Entry[];
  anchor: MenuAnchorRect;
  alignLeft: boolean;
  top: number;
  left: number;
  returnFocusTo: HTMLElement | null;
}

type DeleteConfirm =
  | { kind: "single"; key: string; title: string; localOnly: boolean }
  | { kind: "bulk"; keys: string[] };

type ArchiveConfirm =
  | { kind: "mixed"; projectName: string; busyCount: number; idleKeys: string[] }
  | { kind: "all-busy"; projectName: string; busyCount: number };

function ArchiveConfirmDialog({
  confirm,
  onClose,
  onConfirm,
}: {
  confirm: ArchiveConfirm;
  onClose: () => void;
  onConfirm: (keys: string[]) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current!;
    dialog.showModal();
    cancelRef.current?.focus();
    return () => dialog.close();
  }, []);

  const isMixed = confirm.kind === "mixed";
  const title = isMixed ? msg("部分会话仍在运行") : msg("暂时无法归档");
  const body = isMixed
    ? msg("{name} 下有 {busy} 个会话正在工作或等待确认。是否先归档其余 {count} 个会话？", {
        name: confirm.projectName,
        busy: confirm.busyCount,
        count: confirm.idleKeys.length,
      })
    : msg("{name} 下的 {busy} 个会话都在工作或等待确认，暂时无法归档。", {
        name: confirm.projectName,
        busy: confirm.busyCount,
      });

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="archive-confirm-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onKeyDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      className="popover-panel m-auto w-[min(400px,92vw)] rounded-[14px] p-0 text-ink backdrop:bg-black/35 backdrop:backdrop-blur-[2px]"
    >
      <div className="flex flex-col gap-3 p-5">
        <h3 id="archive-confirm-title" className="text-[15px] font-semibold text-ink">
          {title}
        </h3>
        <p className="break-words [overflow-wrap:anywhere] text-[13px] leading-[1.6] text-muted">
          {body}
        </p>
        <div className="mt-1 flex items-center justify-end gap-2">
          <button
            ref={cancelRef}
            type="button"
            onClick={onClose}
            className="rounded-[9px] border border-line bg-surface-2 px-3.5 py-1.5 text-[13px] font-medium text-ink transition-colors hover:bg-hover"
          >
            {isMixed ? msg("取消") : msg("关闭")}
          </button>
          {isMixed && (
            <button
              type="button"
              onClick={() => onConfirm(confirm.idleKeys)}
              className="rounded-[9px] bg-accent px-3.5 py-1.5 text-[13px] font-medium text-accent-ink transition-opacity hover:opacity-90"
            >
              {msg("归档其余 {count} 个会话", { count: confirm.idleKeys.length })}
            </button>
          )}
        </div>
      </div>
    </dialog>
  );
}

type ActiveDragState =
  | {
      kind: "project";
      scope: "active" | "archived" | "projects";
      sourceCwd: string;
      label: string;
      subtitle?: string;
      isSpace?: boolean;
      sourceIndex: number;
      targetIndex: number;
      left: number;
      width: number;
      height: number;
    }
  | {
      kind: "session";
      scopeKey: string;
      sourceKey: string;
      entry: Entry;
      sourceIndex: number;
      targetIndex: number;
      left: number;
      width: number;
      height: number;
    };

function displayProjectName(name: string): string {
  return name === "未选择文件夹" ? msg("未选择文件夹") : name;
}

function GroupStatusBadge({ summary }: { summary: GroupStatusSummary }) {
  if (summary.status === "pending") {
    const label = `${msg("等待确认")} · ${summary.count}`;
    return (
      <span
        className="inline-flex shrink-0 items-center gap-1 rounded-[5px] bg-warn-soft px-1 py-px text-ui-xs font-medium tabular-nums text-warn"
        title={label}
        aria-label={label}
      >
        <span className="pulse-dot !h-[5px] !w-[5px] bg-warn" aria-hidden="true" />
        <span>{summary.count}</span>
      </span>
    );
  }
  const label = `${summary.status === "error" ? msg("出错") : summary.status === "running" ? msg("运行中") : msg("有新回复")} · ${summary.count}`;
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 px-1 py-px text-ui-xs font-medium tabular-nums text-muted"
      title={label}
      aria-label={label}
    >
      {summary.status === "running"
        ? <ParticleGlyph state="running" harness={summary.harness} size={14} />
        : <StatusDot tone={summary.status} size={7} />}
      <span>{summary.count}</span>
    </span>
  );
}

export interface SessionRowProps {
  entry: Entry;
  title?: string;
  projectSubtitle?: string;
  tooltip?: string;
  active: boolean;
  canClickRename?: boolean;
  editing: boolean;
  editingValue: string;
  menuOpen: boolean;
  reorderEnabled: boolean;
  now: number;
  outerRef: (el: HTMLElement | null) => void;
  onSelect: () => void;
  onStartRename?: () => void;
  onToggleArchive: () => void;
  onDismissError?: () => void;
  onRequestDelete?: () => void;
  onOpenMenu: (rect: DOMRect, alignLeft?: boolean) => void;
  onEditChange: (value: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onPointerDragStart: (event: ReactMouseEvent<HTMLDivElement>, rowEl: HTMLDivElement) => void;
}

export function SessionRow({
  entry,
  title,
  projectSubtitle,
  tooltip,
  active,
  canClickRename,
  editing,
  editingValue,
  menuOpen,
  reorderEnabled,
  now,
  outerRef,
  onSelect,
  onStartRename,
  onToggleArchive,
  onDismissError,
  onRequestDelete,
  onOpenMenu,
  onEditChange,
  onCommitRename,
  onCancelRename,
  onPointerDragStart,
}: SessionRowProps) {
  const rowRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const settledRef = useRef(false);
  const titleDownRef = useRef<InlineRenamePointerDown | null>(null);
  const renameable = Boolean((canClickRename ?? active) && active && onStartRename && !editing);

  useEffect(() => {
    titleDownRef.current = null;
    if (editing) {
      settledRef.current = false;
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing, active]);

  const displayTitle = title ?? entry.title;

  const commitInlineRename = (refocusRow = false) => {
    if (settledRef.current) return;
    settledRef.current = true;
    onCommitRename();
    if (refocusRow) rowRef.current?.focus({ preventScroll: true });
  };

  const cancelInlineRename = (refocusRow = false) => {
    if (settledRef.current) return;
    settledRef.current = true;
    onCancelRename();
    if (refocusRow) rowRef.current?.focus({ preventScroll: true });
  };

  const titleNode = editing ? (
    <input
      autoCorrect="off"
      autoCapitalize="off"
      spellCheck={false}
      ref={inputRef}
      aria-label={msg("重命名会话")}
      value={editingValue}
      onChange={(event) => onEditChange(event.target.value)}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onBlur={() => commitInlineRename(false)}
      onKeyDown={(event) => {
        if (isImeComposing(event)) return;
        event.stopPropagation();
        if (event.key === "Enter") {
          event.preventDefault();
          commitInlineRename(true);
        } else if (event.key === "Escape") {
          event.preventDefault();
          cancelInlineRename(true);
        }
      }}
      className="sidebar-label sidebar-title-input"
    />
  ) : (
    <span
      data-session-title=""
      data-renameable={renameable ? "true" : undefined}
      onMouseDown={(event) => {
        titleDownRef.current = {
          x: event.clientX,
          y: event.clientY,
          canRename: renameable,
          menuOpen,
          button: event.button,
          modified: event.metaKey || event.ctrlKey || event.altKey || event.shiftKey,
        };
      }}
      onClick={(event) => {
        const pointerDown = titleDownRef.current;
        titleDownRef.current = null;
        const dragging =
          typeof document !== "undefined" && document.body?.dataset?.helmDragging === "true";
        const selection = typeof window !== "undefined" ? window.getSelection?.() : null;
        const hasSelection = Boolean(
          selection &&
          selection.toString() &&
          (event.currentTarget.contains(selection.anchorNode) ||
            event.currentTarget.contains(selection.focusNode)),
        );
        if (
          canStartInlineRename({
            canRename: renameable,
            editing,
            menuOpen,
            dragging,
            button: event.button,
            detail: event.detail,
            metaKey: event.metaKey,
            ctrlKey: event.ctrlKey,
            altKey: event.altKey,
            shiftKey: event.shiftKey,
            clientX: event.clientX,
            clientY: event.clientY,
            hasSelection,
            pointerDown,
          })
        ) {
          event.stopPropagation();
          onStartRename?.();
        }
      }}
      className="sidebar-label sidebar-title-text block max-w-full min-w-0 truncate"
    >
      {displayTitle}
    </span>
  );

  return (
    <div ref={outerRef} className="w-full">
      <div
        ref={rowRef}
        role="button"
        tabIndex={0}
        title={editing ? undefined : (tooltip ?? displayTitle)}
        aria-current={active ? "page" : undefined}
        data-session-key={entry.key}
        data-active={active ? "true" : undefined}
        data-editing={editing ? "true" : undefined}
        data-menu-open={menuOpen ? "true" : undefined}
        onMouseDown={(event) => {
          if (!reorderEnabled || editing || event.button !== 0) return;
          if ((event.target as HTMLElement).closest("button, input, textarea, select, a")) return;
          onPointerDragStart(event, event.currentTarget);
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
          if (editing || event.target !== event.currentTarget) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onSelect();
          }
        }}
        className={`sidebar-row relative flex min-h-[30px] w-full items-center gap-1.5 rounded-[8px] px-1.5 py-1.5 text-left outline-none transition-colors focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-blue/60 ${
          editing ? "cursor-default" : "cursor-pointer"
        } ${
          reorderEnabled && !editing ? "select-none" : ""
        } ${
          active
            ? "text-ink-strong"
            : menuOpen
              ? "text-ink"
              : "text-ink/90"
        }`}
      >
      <span className="flex shrink-0 items-center text-muted" title={harnessLabel(entry.harness)}>
        <HarnessIcon id={entry.harness} size={14} />
      </span>

      {projectSubtitle ? (
        <span className="flex min-w-0 flex-1 flex-col items-start">
          <span className="flex w-full min-w-0 items-center">{titleNode}</span>
          <span className="sidebar-time max-w-full min-w-0 truncate text-subtle">{projectSubtitle}</span>
        </span>
      ) : (
        <span className="flex min-w-0 flex-1 items-center">{titleNode}</span>
      )}

      {!editing && (
        <>
          <div className="sidebar-row-meta flex shrink-0 items-center gap-1">
            {entry.pinned && <IconPin size={11} className="shrink-0 text-muted/80" />}
            <SidebarStatus entry={entry}>
              {entry.time !== 0 && (
                <span className="sidebar-time whitespace-nowrap tabular-nums text-subtle">
                  {relativeTime(entry.time, now)}
                </span>
              )}
            </SidebarStatus>
          </div>

          <div className="sidebar-row-actions absolute inset-y-0 right-0 flex items-center gap-0.5 rounded-r-[8px] pl-3 pr-1">
            {onDismissError && (
              <button
                type="button"
                title={msg("清除失败标记")}
                aria-label={msg("清除失败标记")}
                onClick={(event) => {
                  event.stopPropagation();
                  onDismissError();
                }}
                className="flex h-5 w-5 items-center justify-center rounded-[5px] text-muted transition-colors hover:bg-active hover:text-ink"
              >
                <IconCheckCircle size={12.5} />
              </button>
            )}
            <button
              type="button"
              title={entry.archived ? msg("取消归档") : msg("归档会话")}
              aria-label={entry.archived ? msg("取消归档") : msg("归档会话")}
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
                title={removesLocally(entry.harness) ? msg("从 Helm 移除") : msg("永久删除会话")}
                aria-label={removesLocally(entry.harness) ? msg("从 Helm 移除") : msg("永久删除会话")}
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
              title={msg("更多操作")}
              aria-label={msg("更多操作")}
              onClick={(event) => {
                event.stopPropagation();
                onOpenMenu(event.currentTarget.getBoundingClientRect());
              }}
              className="flex h-5 w-5 items-center justify-center rounded-[5px] text-muted transition-colors hover:bg-active hover:text-ink"
            >
              <IconMoreHorizontal size={13} />
            </button>
          </div>
        </>
      )}
      </div>
    </div>
  );
}

export interface ProjectGroupHeaderProps {
  cwd: string;
  projectName: string;
  parentHint?: string;
  collapsed: boolean;
  canReorder: boolean;
  count?: number;
  statusSummary?: GroupStatusSummary | null;
  onToggleCollapse: () => void;
  onPointerDragStart: (event: ReactMouseEvent<HTMLDivElement>, headerEl: HTMLDivElement) => void;
  extraActions?: ReactNode;
}

export function ProjectGroupHeader({
  cwd,
  projectName,
  parentHint,
  collapsed,
  canReorder,
  count,
  statusSummary,
  onToggleCollapse,
  onPointerDragStart,
  extraActions,
}: ProjectGroupHeaderProps) {
  return (
    <div
      role="button"
      tabIndex={0}
      aria-expanded={!collapsed}
      title={cwd}
      onMouseDown={(event) => {
        if (!canReorder || event.button !== 0) return;
        if ((event.target as HTMLElement).closest("button, input, textarea, select, a")) return;
        onPointerDragStart(event, event.currentTarget);
      }}
      onClick={onToggleCollapse}
      onKeyDown={(event) => {
        if (isImeComposing(event)) return;
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onToggleCollapse();
        }
      }}
      className={`sidebar-row relative flex cursor-pointer items-center justify-between gap-1.5 rounded-[7px] px-1.5 py-1.5 outline-none transition-colors focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-blue/60 ${
        canReorder ? "select-none" : ""
      }`}
    >
      <div className="sidebar-label flex min-w-0 flex-1 items-center gap-1.5 text-left text-ink-strong transition-colors">
        {collapsed ? <IconChevronRight size={13} className="shrink-0 text-muted" /> : <IconChevronDown size={13} className="shrink-0 text-muted" />}
        <IconFolder size={14} className="shrink-0 text-muted" />
        <span className="min-w-0 truncate font-semibold">{projectName}</span>
        {parentHint && (
          <span className="max-w-[42%] shrink-0 truncate text-ui-xs font-normal text-subtle">
            {parentHint}
          </span>
        )}
      </div>
      {(statusSummary || count !== undefined) && (
        <div
          className={`flex shrink-0 items-center gap-1 pr-0.5 ${
            extraActions ? "sidebar-row-meta" : ""
          }`}
        >
          {statusSummary && <GroupStatusBadge summary={statusSummary} />}
          {count !== undefined && (
            <span className="sidebar-caption shrink-0 tabular-nums text-subtle">{count}</span>
          )}
        </div>
      )}
      {extraActions && (
        <div className="sidebar-row-actions absolute inset-y-0 right-0 flex items-center gap-0.5 rounded-r-[7px] pl-3 pr-1">
          {extraActions}
        </div>
      )}
    </div>
  );
}

function getSidebarTabs(): { id: SidebarTab; label: string }[] {
  return [
    { id: "active", label: msg("会话") },
    { id: "archived", label: msg("已归档") },
    { id: "projects", label: msg("项目") },
  ];
}

export function nextMenuItemIndex(currentIndex: number, count: number, key: string): number | null {
  if (count <= 0) return null;
  if (key === "ArrowDown") {
    return currentIndex < 0 ? 0 : (currentIndex + 1) % count;
  }
  if (key === "ArrowUp") {
    return currentIndex < 0 ? count - 1 : (currentIndex - 1 + count) % count;
  }
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

export function shouldHandleSidebarMenuEscape(
  event: Pick<KeyboardEvent, "key" | "defaultPrevented" | "isComposing" | "keyCode">,
  container: Element | null,
  doc: ParentNode = document,
): boolean {
  if (isImeComposing(event as KeyboardEvent) || event.key !== "Escape" || event.defaultPrevented) {
    return false;
  }
  if (container?.closest("[inert]")) return false;
  for (const el of doc.querySelectorAll('[role="dialog"][aria-modal="true"], dialog[open]')) {
    if (!el.closest("[inert]")) return false;
  }
  return true;
}

export function Sidebar() {
  const lang = useUiLanguage();
  const shortcuts = useApp((state) => state.settings.shortcuts);
  const sessions = useApp((state) => state.sessions);
  const tabs = useApp((state) => state.tabs);
  const tasksOpen = useApp(state => state.tasksOpen);
  const currentTab = useApp(state => state.activeTabId);
  const welcomeTab = useApp(state => state.welcomeTab);
  const welcome = !tasksOpen && !currentTab;
  const activeTabId = tasksOpen ? null : currentTab;
  const mainChatHidden = useApp((state) =>
    Boolean(
      state.activeTabId &&
      state.rightPanels[state.activeTabId]?.open &&
      state.rightPanels[state.activeTabId]?.fullscreen &&
      !state.rightPanels[state.activeTabId]?.fullscreenMainActive,
    ),
  );
  const forkingTabs = useApp((state) => state.forkingTabs);
  const plugins = useApp(state => state.plugins);
  const problems = plugins.filter(pluginProblem);
  const recentProjects = useApp((state) => state.recentProjects);
  const workspace = useApp((state) => state.workspace);
  const sidebarProject = useApp(state => state.sidebarProject);
  const routerRoots = useRouter((state) => state.prefs.roots);
  const cardsLayout = workspace.sidebarView === "cards";
  const cardsView = cardsLayout && workspace.sidebarTab === "active";
  const groupedView = workspace.sidebarView === "grouped";
  const groupedRailLayout = groupedView && workspace.sidebarNavStyle === "rail";
  const {
    openSession,
    selectTab,
    setSettingsOpen,
    stopProcess,
    ignoreTaskError,
    forkFromMessage,
    togglePin,
    toggleArchive,
    archiveSessions,
    deleteArchivedSession,
    deleteAllArchivedSessions,
    addProject,
    removeProject,
    renameSession,
    setSidebarTab,
    setSidebarProject,
    setSidebarView,
    setSidebarSort,
    setSidebarWidth,
    setSidebarHarnessFilter,
    toggleSidebarCollapsed,
    toggleProjectCollapsed,
    moveSessionOrder,
    moveProjectOrder,
    moveProjectCard,
    openWorktreeDialog,
    openWorktreeRemoveDialog,
    showCloud,
    showToast,
  } = useApp.getState();

  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [bodySearch, setBodySearch] = useState<SessionSearchProgress | null>(null);
  const [expandedScopes, setExpandedScopes] = useState<Record<string, boolean>>({});
  const [newMenuOpen, setNewMenuOpen] = useState(false);
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  const [rowMenu, setRowMenu] = useState<RowMenuAnchor | null>(null);
  const [rowMenuPath, setRowMenuPath] = useState<{ key: string; path: string | null } | null>(null);
  const rowMenuPathReqRef = useRef<{ key: string; promise: Promise<string | null> } | null>(null);
  const [renamingKey, setRenamingKey] = useState<string | null>(null);
  const [renamingTitle, setRenamingTitle] = useState("");
  const [dragState, setDragState] = useState<ActiveDragState | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState<DeleteConfirm | null>(null);
  const [archiveConfirm, setArchiveConfirm] = useState<ArchiveConfirm | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const [windowWidth, setWindowWidth] = useState(() => window.innerWidth);
  const contentMaxWidth = groupedRailLayout
    ? maxGroupedRailContentWidth(windowWidth)
    : maxSidebarWidth(windowWidth);
  const sidebarWidth = Math.min(dragWidth ?? workspace.sidebarWidth, contentMaxWidth);
  const totalSidebarWidth = groupedRailLayout
    ? Math.min(windowWidth, sidebarWidth + GROUPED_RAIL_WIDTH)
    : sidebarWidth;

  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth);
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const newMenuRef = useRef<HTMLDivElement>(null);
  const viewMenuRef = useRef<HTMLDivElement>(null);
  const rowMenuRef = useRef<HTMLDivElement>(null);
  const searchTriggerRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const deleteCancelRef = useRef<HTMLButtonElement>(null);
  const scrollListRef = useRef<HTMLDivElement>(null);
  const wasFilteredRef = useRef(false);
  const preFilterScrollTopRef = useRef(0);
  const selectedDuringFilterRef = useRef<string | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const sessionRowElsRef = useRef<Map<string, HTMLElement>>(new Map());
  const projectGroupElsRef = useRef<Map<string, HTMLElement>>(new Map());
  const motion = useReorderMotion(dragState?.targetIndex);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const now = useNow(60_000);

  useEffect(() => () => {
    dragCleanupRef.current?.();
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
  }, []);

  const tabValues = useMemo(() => Object.values(tabs), [tabs]);
  const entries = useMemo(() => buildEntries(sessions, tabValues, workspace), [sessions, tabValues, workspace, lang]);
  const activeCwd = activeTabId ? tabs[activeTabId]?.cwd : undefined;
  const { entries: allEntries, projects: allProjects, removable } = useMemo(
    () => collectVisibleSidebar({ entries, workspace, recentProjects, activeCwd, routerRoots }),
    [entries, workspace, recentProjects, activeCwd, routerRoots],
  );
  const entryTitle = (entry: Entry) =>
    workspace.sessionAliases[entry.key] !== undefined
      ? entry.title
      : entry.title === "新会话"
        ? msg("新会话")
        : entry.title;
  const projectParentHints = useMemo(
    () =>
      disambiguateProjectParents(
        allProjects.filter((cwd) => !workspace.worktreeSpaces.some((space) => space.path === cwd)),
      ),
    [allProjects, workspace.worktreeSpaces],
  );
  const projectLabel = (cwd: string) => {
    const space = workspace.worktreeSpaces.find((item) => item.path === cwd);
    if (space) {
      const parentHint = projectParentHints.get(space.parentCwd);
      const base = parentHint ? `${parentHint}/${projectNameOf(space.parentCwd)}` : projectNameOf(space.parentCwd);
      return `${base} / ${space.name}`;
    }
    const hint = projectParentHints.get(cwd);
    return hint ? `${projectNameOf(cwd)} (${hint})` : projectNameOf(cwd);
  };
  const hasMultipleProjects = useMemo(
    () => new Set(allEntries.map((entry) => entry.cwd).filter(Boolean)).size > 1,
    [allEntries],
  );
  const entryProjectSubtitle = (entry: Entry) => {
    const space = workspace.worktreeSpaces.find((item) => item.path === entry.cwd);
    if (space) return `${projectNameOf(space.parentCwd)} / ${space.name}`;
    const hint = projectParentHints.get(entry.cwd);
    const name = displayProjectName(entry.projectName);
    return hint ? `${name} · ${hint}` : name;
  };

  const filter = query.trim().toLowerCase();
  const searchVisible = searchOpen || query.length > 0;
  const harnessFilter = workspace.sidebarHarnessFilter;
  const cards = useMemo(
    () => cardsLayout ? buildProjectCards(allProjects, allEntries, workspace) : [],
    [cardsLayout, allProjects, allEntries, workspace],
  );
  const selectedProject = cardsView && cards.some(card => card.kind === "project" && card.cwd === sidebarProject) ? sidebarProject : null;
  const selectedCardId = workspace.sidebarTab === "archived" ? ARCHIVED_CARD_ID : selectedProject;
  const primaryNewChatCwd = useMemo(
    () =>
      resolvePrimaryNewChatCwd({
        workspace,
        activeTabId: currentTab,
        tasksOpen,
        tabs,
        welcomeTab,
        recentProjects,
        sessions,
        sidebarProject: selectedProject,
      }),
    [workspace, currentTab, tasksOpen, tabs, welcomeTab, recentProjects, sessions, selectedProject],
  );
  const inSelectedProject = (entry: Entry) => !selectedProject ||
    resolveTopLevelProjectCwd(entry.cwd, workspace.worktreeSpaces) === selectedProject;

  // Follow navigation from outside the list without overriding a manual filter on the current tab.
  const lastTab = useRef(currentTab);
  useEffect(() => {
    const changed = lastTab.current !== currentTab;
    lastTab.current = currentTab;
    if (!cardsView || !sidebarProject) return;
    const cwd = currentTab && tabs[currentTab]?.cwd;
    if (changed && cwd) setSidebarProject(resolveTopLevelProjectCwd(cwd, workspace.worktreeSpaces));
    else if (!selectedProject) setSidebarProject(null);
  }, [cardsView, currentTab, selectedProject, sidebarProject, tabs, workspace.worktreeSpaces, setSidebarProject]);

  const searchSourceRef = useRef({ entries: allEntries, tabs });
  searchSourceRef.current = { entries: allEntries, tabs };
  useEffect(() => {
    const controller = new AbortController();
    setBodySearch(null);
    if (!query.trim()) return () => controller.abort();
    const timer = window.setTimeout(() => {
      const source = searchSourceRef.current;
      void searchSessionHistory({ query, entries: source.entries.filter(entry =>
        (harnessFilter === "all" || entry.harness === harnessFilter) && inSelectedProject(entry)), tabs: source.tabs,
        signal: controller.signal, onProgress: setBodySearch });
    }, 250);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [query, harnessFilter, sessions, selectedProject, workspace.worktreeSpaces, routerRoots]);

  const matchesFilter = (entry: Entry) =>
    (harnessFilter === "all" || entry.harness === harnessFilter) && (!filter ||
    entryTitle(entry).toLowerCase().includes(filter) ||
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
  const archivedKeys = useMemo(
    () => entries.filter((entry) => entry.archived).map((entry) => entry.key),
    [entries],
  );

  // Archive membership is available before any harness finishes loading history.
  const hasArchivedSessions = workspace.archivedIds.length > 0;
  useEffect(() => {
    if (!cardsLayout) return;
    if (workspace.sidebarTab === "projects" || (workspace.sidebarTab === "archived" && !hasArchivedSessions)) {
      setSidebarTab("active");
    }
  }, [cardsLayout, workspace.sidebarTab, hasArchivedSessions, setSidebarTab]);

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

  const scopedEntries = useMemo(
    () => selectedProject ? flatActiveEntries.filter(inSelectedProject) : flatActiveEntries,
    [flatActiveEntries, selectedProject, workspace.worktreeSpaces],
  );
  const sections = useMemo(
    () => cardsView ? cardSections(scopedEntries, now) : [],
    [cardsView, scopedEntries, now, lang],
  );

  const groupedActiveProjects = useMemo<ProjectGroup[]>(
    () =>
      groupEntriesByProject(unpinnedActiveEntries, {
        managedProjects: workspace.managedProjects,
        filter,
        harnessFilter,
        sidebarSort: workspace.sidebarSort,
        manualOrder: workspace.manualOrder,
      }),
    [unpinnedActiveEntries, workspace.managedProjects, workspace.sidebarSort, workspace.manualOrder, filter, harnessFilter],
  );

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
      sortProjectGroups(
        nestWorktreeSpaces(groupedActiveProjects, visibleSpaces, (cwd) => ({
          cwd,
          projectName: projectNameOf(cwd),
          time: 0,
          entries: [],
        })),
        workspace.sidebarSort,
        workspace.manualProjectOrder,
      ),
    [groupedActiveProjects, visibleSpaces, workspace.sidebarSort, workspace.manualProjectOrder],
  );

  const groupedArchivedProjects = useMemo<ProjectGroup[]>(
    () =>
      sortProjectGroups(
        groupEntriesByProject(archivedEntries, {
          sidebarSort: workspace.sidebarSort,
          manualOrder: workspace.manualOrder,
          projectCwd: (cwd) => resolveTopLevelProjectCwd(cwd, workspace.worktreeSpaces),
        }),
        workspace.sidebarSort,
        workspace.manualProjectOrder,
      ),
    [archivedEntries, workspace.sidebarSort, workspace.manualOrder, workspace.manualProjectOrder, workspace.worktreeSpaces],
  );

  const projectCountMap = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of allEntries) {
      if (!entry.archived && (harnessFilter === "all" || entry.harness === harnessFilter)) {
        counts.set(entry.cwd, (counts.get(entry.cwd) ?? 0) + 1);
      }
    }
    return counts;
  }, [allEntries, harnessFilter]);

  const projectsTabList = useMemo(
    () =>
      sortProjectsTabList(
        allProjects,
        allEntries,
        workspace.sidebarSort,
        workspace.manualProjectOrder,
        spacePaths,
        workspace.worktreeSpaces,
      ),
    [allProjects, allEntries, workspace.sidebarSort, workspace.manualProjectOrder, spacePaths, workspace.worktreeSpaces],
  );

  const filteredProjects = useMemo(
    () =>
      projectsTabList.filter(
        (cwd) => !filter || projectLabel(cwd).toLowerCase().includes(filter) || cwd.toLowerCase().includes(filter),
      ),
    [projectsTabList, filter, workspace.worktreeSpaces],
  );

  const groupedTabProjects = useMemo(() => {
    const spaceParentByPath = new Map(workspace.worktreeSpaces.map((s) => [s.path, s.parentCwd]));
    const items: { cwd: string; spaces: string[]; isOrphanSpace?: boolean }[] = [];
    const byTop = new Map<string, { cwd: string; spaces: string[] }>();
    for (const cwd of filteredProjects) {
      if (!spacePaths.has(cwd)) {
        const item = { cwd, spaces: [] as string[] };
        items.push(item);
        byTop.set(cwd, item);
      } else {
        const parent = spaceParentByPath.get(cwd);
        const owner = parent ? byTop.get(parent) : undefined;
        if (owner) owner.spaces.push(cwd);
        else items.push({ cwd, spaces: [], isOrphanSpace: true });
      }
    }
    return items;
  }, [filteredProjects, spacePaths, workspace.worktreeSpaces]);

  useEffect(() => {
    if (!newMenuOpen) return;
    const onDown = (event: MouseEvent) => {
      if (!newMenuRef.current?.contains(event.target as Node)) setNewMenuOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (!shouldHandleSidebarMenuEscape(event, newMenuRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      setNewMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [newMenuOpen]);

  useEffect(() => {
    if (!viewMenuOpen) return;
    const onDown = (event: MouseEvent) => {
      if (!viewMenuRef.current?.contains(event.target as Node)) setViewMenuOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (!shouldHandleSidebarMenuEscape(event, viewMenuRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      setViewMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [viewMenuOpen]);

  const isFiltered = Boolean(filter) || harnessFilter !== "all";

  useLayoutEffect(() => {
    if (!rowMenu || !rowMenuRef.current) return;
    const rect = rowMenuRef.current.getBoundingClientRect();
    const pos = computeMenuPosition(
      rowMenu.anchor,
      { width: Math.ceil(rect.width) || 172, height: Math.ceil(rect.height) || 200 },
      { width: window.innerWidth, height: window.innerHeight },
      rowMenu.alignLeft,
    );
    if (pos.top !== rowMenu.top || pos.left !== rowMenu.left) {
      setRowMenu((prev) => (prev ? { ...prev, top: pos.top, left: pos.left } : null));
    }
  }, [rowMenu?.entry.key, rowMenu?.anchor.top, rowMenu?.anchor.left]);

  useEffect(() => {
    if (!rowMenu || !rowMenu.entry.sessionId || isPluginId(rowMenu.entry.harness)) {
      setRowMenuPath(null);
      rowMenuPathReqRef.current = null;
      return;
    }
    const { harness, sessionId, summary } = rowMenu.entry;
    const key = `${harness}:${sessionId}`;
    const hintPath = summary?.path || null;
    const promise = bridge.resolveSessionPath
      ? bridge
          .resolveSessionPath(harness, nativeSessionId(harness, sessionId), hintPath)
          .catch(() => null)
      : Promise.resolve(hintPath);
    rowMenuPathReqRef.current = { key, promise };
    let cancelled = false;
    void promise.then((path) => {
      if (!cancelled) setRowMenuPath({ key, path });
    });
    return () => {
      cancelled = true;
    };
  }, [rowMenu?.entry.harness, rowMenu?.entry.sessionId, rowMenu?.entry.summary?.path]);

  useEffect(() => {
    if (!rowMenu) return;
    rowMenuRef.current?.focus({ preventScroll: true });
    const onDown = (event: MouseEvent) => {
      if (!rowMenuRef.current?.contains(event.target as Node)) setRowMenu(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (!shouldHandleSidebarMenuEscape(event, rowMenuRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      const returnTo = rowMenu.returnFocusTo;
      setRowMenu(null);
      if (returnTo && returnTo.isConnected) returnTo.focus({ preventScroll: true });
    };
    const onScroll = () => setRowMenu(null);
    const scrollEl = scrollListRef.current;
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    scrollEl?.addEventListener("scroll", onScroll);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
      scrollEl?.removeEventListener("scroll", onScroll);
    };
  }, [rowMenu]);

  useEffect(() => {
    const scrollEl = scrollListRef.current;
    if (isFiltered && !wasFilteredRef.current) {
      preFilterScrollTopRef.current = scrollEl?.scrollTop ?? 0;
      selectedDuringFilterRef.current = null;
    } else if (!isFiltered && wasFilteredRef.current) {
      const pickedKey = selectedDuringFilterRef.current;
      selectedDuringFilterRef.current = null;
      const savedScrollTop = preFilterScrollTopRef.current;
      requestAnimationFrame(() => {
        const container = scrollListRef.current;
        if (!container) return;
        const findTarget = () => {
          if (pickedKey) {
            for (const node of container.querySelectorAll<HTMLElement>("[data-session-key]")) {
              if (node.dataset.sessionKey === pickedKey) return node;
            }
          }
          return pickedKey ? container.querySelector<HTMLElement>('[data-active="true"]') : null;
        };
        const target = findTarget();
        if (target) {
          const cRect = container.getBoundingClientRect();
          const tRect = target.getBoundingClientRect();
          const inView = tRect.top >= cRect.top + 8 && tRect.bottom <= cRect.bottom - 8;
          if (!inView) {
            target.scrollIntoView({ block: "center" });
          }
          target.classList.remove("jump-flash");
          void target.offsetWidth;
          target.classList.add("jump-flash");
          if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
          flashTimerRef.current = window.setTimeout(() => {
            target.classList.remove("jump-flash");
            flashTimerRef.current = null;
          }, 420);
        } else {
          container.scrollTop = savedScrollTop;
        }
      });
    }
    wasFilteredRef.current = isFiltered;
  }, [isFiltered]);

  useEffect(() => {
    if (!deleteConfirm) return;
    deleteCancelRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape" && !deleting) setDeleteConfirm(null);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [deleteConfirm, deleting]);

  const handleArchiveProject = (projectName: string, projectEntries: Entry[]) => {
    const { idleKeys, busyCount } = planProjectArchive(projectEntries, useApp.getState().tabs);
    if (idleKeys.length === 0 && busyCount === 0) return;
    if (busyCount === 0) {
      archiveSessions(idleKeys);
      return;
    }
    if (idleKeys.length === 0) {
      setArchiveConfirm({ kind: "all-busy", projectName, busyCount });
      return;
    }
    setArchiveConfirm({ kind: "mixed", projectName, busyCount, idleKeys });
  };

  const handleConfirmDelete = async () => {
    if (!deleteConfirm || deleting) return;
    setDeleting(true);
    try {
      if (deleteConfirm.kind === "single") {
        await deleteArchivedSession(deleteConfirm.key);
      } else {
        await deleteAllArchivedSessions(deleteConfirm.keys);
      }
      setDeleteConfirm(null);
    } finally {
      setDeleting(false);
    }
  };

  const newChat = (cwd: string) => {
    setQuery("");
    setSearchOpen(false);
    startSidebarChat(cwd, true);
    if (scrollListRef.current) scrollListRef.current.scrollTop = 0;
  };

  const handleSelectCard = (id: string | null) => {
    setRowMenu(null);
    setViewMenuOpen(false);
    if (id === ARCHIVED_CARD_ID) {
      setSidebarProject(null);
      if (workspace.sidebarTab !== "archived") setSidebarTab("archived");
      return;
    }
    if (workspace.sidebarTab !== "active") setSidebarTab("active");
    setSidebarProject(id);
  };

  const openSearch = () => {
    setSearchOpen(true);
    requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  };

  const closeSearch = () => {
    setQuery("");
    setSearchOpen(false);
    searchTriggerRef.current?.focus();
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

  const handleSelectEntry = (entry: Entry, scopeKey?: string) => {
    if (isFiltered) {
      selectedDuringFilterRef.current = entry.key;
      const topCwd = resolveTopLevelProjectCwd(entry.cwd, workspace.worktreeSpaces);
      if (workspace.collapsedProjects.includes(topCwd)) toggleProjectCollapsed(topCwd);
      if (entry.cwd !== topCwd && workspace.collapsedProjects.includes(entry.cwd)) {
        toggleProjectCollapsed(entry.cwd);
      }
      if (scopeKey && expandedScopes[scopeKey] === false) {
        setExpandedScopes((prev) => {
          const next = { ...prev };
          delete next[scopeKey];
          return next;
        });
      }
    }
    if (entry.tabId) selectTab(entry.tabId);
    else if (entry.summary) void openSession(entry.summary);
  };

  const handleOpenRowMenu = (entry: Entry, siblings: Entry[], order: Entry[], rect: DOMRect, alignLeft = false) => {
    if (!alignLeft && rowMenu?.entry.key === entry.key) {
      setRowMenu(null);
      return;
    }
    const anchor: MenuAnchorRect = {
      top: rect.top,
      bottom: rect.bottom,
      left: rect.left,
      right: rect.right,
    };
    const pos = computeMenuPosition(
      anchor,
      { width: 172, height: 220 },
      { width: window.innerWidth, height: window.innerHeight },
      alignLeft,
    );
    const returnFocusTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setRowMenu({ entry, siblings, order, anchor, alignLeft, top: pos.top, left: pos.left, returnFocusTo });
  };

  const startSessionDrag = (
    entry: Entry,
    siblings: Entry[],
    order: Entry[],
    scopeKey: string,
    event: ReactMouseEvent<HTMLDivElement>,
    rowEl: HTMLDivElement,
  ) => {
    const sourceIndex = siblings.findIndex((s) => s.key === entry.key);
    if (sourceIndex < 0 || siblings.length < 2) return;
    dragCleanupRef.current?.();
    const siblingKeys = order.map((s) => s.key);
    const getItems = () => {
      const preview = applyPreviewOrder(
        siblings,
        sourceIndex,
        motion.renderedIndex.current ?? sourceIndex,
      );
      return preview.flatMap((sibling) => {
        const element = sessionRowElsRef.current.get(sibling.key);
        return element ? [{ id: sibling.key, element }] : [];
      });
    };
    dragCleanupRef.current = startListReorderDrag(event, {
      sourceId: entry.key,
      sourceIndex,
      sourceElement: rowEl,
      getItems,
      scrollContainer: scrollListRef.current,
      onDragStart: (info) => {
        const { rect } = info;
        motion.start(info, entry.key, getItems);
        setRowMenu(null);
        setDragState({
          kind: "session",
          scopeKey,
          sourceKey: entry.key,
          entry,
          sourceIndex,
          targetIndex: sourceIndex,
          left: rect.left,
          width: rect.width,
          height: rect.height,
        });
      },
      onPointerMove: motion.move,
      onTargetIndexChange: (targetIndex) => {
        setDragState((prev) => (prev ? { ...prev, targetIndex } : null));
      },
      onCommit: (targetIndex) => {
        const target = siblings[targetIndex];
        if (target && target.key !== entry.key) {
          moveSessionOrder(entry.key, target.key, siblingKeys);
        }
      },
      onEnd: () => {
        dragCleanupRef.current = null;
        setDragState(null);
      },
    });
  };

  const startProjectDrag = (
    opts: {
      scope: "active" | "archived" | "projects";
      cwd: string;
      label: string;
      subtitle?: string;
      isSpace?: boolean;
      cwds: string[];
    },
    event: ReactMouseEvent<HTMLDivElement>,
    sourceEl: HTMLDivElement,
  ) => {
    const sourceIndex = opts.cwds.indexOf(opts.cwd);
    if (sourceIndex < 0 || opts.cwds.length < 2) return;
    dragCleanupRef.current?.();
    const getItems = () => {
      const preview = applyPreviewOrder(
        opts.cwds,
        sourceIndex,
        motion.renderedIndex.current ?? sourceIndex,
      );
      return preview.flatMap((itemCwd) => {
        const element = projectGroupElsRef.current.get(itemCwd);
        return element ? [{ id: itemCwd, element }] : [];
      });
    };
    dragCleanupRef.current = startListReorderDrag(event, {
      sourceId: opts.cwd,
      sourceIndex,
      sourceElement: sourceEl,
      getItems,
      scrollContainer: scrollListRef.current,
      onDragStart: (info) => {
        const { rect } = info;
        motion.start(info, opts.cwd, getItems);
        setRowMenu(null);
        setDragState({
          kind: "project",
          scope: opts.scope,
          sourceCwd: opts.cwd,
          label: opts.label,
          subtitle: opts.subtitle,
          isSpace: opts.isSpace,
          sourceIndex,
          targetIndex: sourceIndex,
          left: rect.left,
          width: rect.width,
          height: rect.height,
        });
      },
      onPointerMove: motion.move,
      onTargetIndexChange: (targetIndex) => {
        setDragState((prev) => (prev ? { ...prev, targetIndex } : null));
      },
      onCommit: (targetIndex) => {
        const targetCwd = opts.cwds[targetIndex];
        if (targetCwd && targetCwd !== opts.cwd) {
          moveProjectOrder(opts.cwd, targetCwd, opts.cwds);
        }
      },
      onEnd: () => {
        dragCleanupRef.current = null;
        setDragState(null);
      },
    });
  };

  const collapsedSet = new Set(workspace.collapsedProjects);
  const currentGroups =
    workspace.sidebarTab === "archived" ? groupedArchivedProjects : nestedActiveProjects;
  const currentSpacePaths =
    workspace.sidebarTab === "archived"
      ? []
      : nestedActiveProjects.flatMap((g) => g.spaces.map((s) => s.space.path));
  const anyCollapsed =
    currentGroups.some((g) => collapsedSet.has(g.cwd)) ||
    currentSpacePaths.some((path) => collapsedSet.has(path));

  const toggleAllGroups = () => {
    if (anyCollapsed) {
      for (const g of currentGroups) {
        if (collapsedSet.has(g.cwd)) toggleProjectCollapsed(g.cwd);
      }
      for (const path of currentSpacePaths) {
        if (collapsedSet.has(path)) toggleProjectCollapsed(path);
      }
    } else {
      for (const g of currentGroups) {
        if (!collapsedSet.has(g.cwd)) toggleProjectCollapsed(g.cwd);
      }
    }
    setViewMenuOpen(false);
  };

  const modeLabel = cardsLayout
    ? msg("工作区")
    : workspace.sidebarTab === "projects"
      ? msg("项目")
      : workspace.sidebarTab === "archived"
        ? msg("已归档")
        : workspace.sidebarView === "flat"
          ? msg("平铺列表")
          : msg("项目");

  const renderFoldToggle = (scope: string, expanded: boolean, hidden: number) => (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={() => setExpandedScopes(prev => ({ ...prev, [scope]: !expanded }))}
      className="sidebar-caption flex w-full items-center gap-1.5 rounded-[7px] px-2 py-1 text-left text-muted transition-colors hover:bg-hover hover:text-ink"
    >
      <IconChevronDown size={11.5} className={`shrink-0 opacity-75 transition-transform ${expanded ? "rotate-180" : ""}`} />
      {expanded ? msg("收起会话") : msg("展开其余 {count} 个会话", { count: hidden })}
    </button>
  );

  const renderSessionList = (
    entries: Entry[],
    scopeKey: string,
    options?: { collapsible?: boolean; showProject?: boolean },
  ) => {
    const sliced = options?.collapsible
      ? sliceVisibleSessions(entries, {
          expandedState: expandedScopes[scopeKey],
          forceExpand: Boolean(filter),
          activeIndex: activeTabId ? entries.findIndex(entry => entry.tabId === activeTabId) : -1,
        })
      : null;
    // Drag indices refer to visible rows. Seed the manual order with the full list
    // so a move doesn't discard the ordering of collapsed sessions.
    const siblings = sliced?.visible ?? entries;
    const isDraggingThisScope = dragState?.kind === "session" && dragState.scopeKey === scopeKey;
    const displayEntries = isDraggingThisScope
      ? applyPreviewOrder(siblings, dragState.sourceIndex, dragState.targetIndex)
      : siblings;
    const reorderEnabled = workspace.sidebarSort === "manual" && siblings.length >= 2;
    const projectCardCount = cards.filter((card) => card.kind === "project").length;
    const showProjectSubtitle = Boolean(
      options?.showProject && (hasMultipleProjects || (cardsLayout && projectCardCount > 1)),
    );
    return (
      <>
        {displayEntries.map((entry) => {
          if (isDraggingThisScope && entry.key === dragState.sourceKey) {
            return (
              <div
                key={entry.key}
                ref={(el) => {
                  if (el) sessionRowElsRef.current.set(entry.key, el);
                  else sessionRowElsRef.current.delete(entry.key);
                }}
                style={{ height: Math.max(28, dragState.height) }}
                className="w-full reorder-slot rounded-[9px]"
              />
            );
          }
          const active = entry.tabId !== null && entry.tabId === activeTabId;
          const editing = renamingKey === entry.key;
          const displayTitle = entryTitle(entry);
          const subtitle = showProjectSubtitle || (cardsView && spacePaths.has(entry.cwd)) ? entryProjectSubtitle(entry) : undefined;
          const tooltip = options?.showProject || cardsView
            ? `${displayTitle}\n${entryProjectSubtitle(entry)} · ${entry.cwd}`
            : displayTitle;
          return (
            <SessionRow
              key={entry.key}
              entry={entry}
              title={displayTitle}
              projectSubtitle={subtitle}
              tooltip={tooltip}
              active={active}
              canClickRename={active && !mainChatHidden}
              editing={editing}
              editingValue={editing ? renamingTitle : ""}
              menuOpen={rowMenu?.entry.key === entry.key}
              reorderEnabled={reorderEnabled}
              now={now}
              outerRef={(el) => {
                if (el) sessionRowElsRef.current.set(entry.key, el);
                else sessionRowElsRef.current.delete(entry.key);
              }}
              onSelect={() => handleSelectEntry(entry, scopeKey)}
              onStartRename={() => {
                setRowMenu(null);
                setRenamingKey(entry.key);
                setRenamingTitle(displayTitle);
              }}
              onToggleArchive={() => toggleArchive(entry.key)}
              onDismissError={
                entry.status === "error" && !entry.archived && entry.tabId
                  ? () => ignoreTaskError(entry.tabId!)
                  : undefined
              }
              onRequestDelete={
                workspace.sidebarTab === "archived" && entry.archived
                  ? () => setDeleteConfirm({ kind: "single", key: entry.key, title: entryTitle(entry), localOnly: removesLocally(entry.harness) })
                  : undefined
              }
              onOpenMenu={(rect, alignLeft) => handleOpenRowMenu(entry, siblings, entries, rect, alignLeft)}
              onEditChange={setRenamingTitle}
              onCommitRename={() => {
                const { shouldCommit, nextTitle } = resolveInlineRenameCommit(
                  renamingTitle,
                  displayTitle,
                  workspace.sessionAliases[entry.key] !== undefined,
                );
                if (shouldCommit) renameSession(entry.key, nextTitle);
                setRenamingKey(null);
              }}
              onCancelRename={() => setRenamingKey(null)}
              onPointerDragStart={(event, rowEl) => startSessionDrag(entry, siblings, entries, scopeKey, event, rowEl)}
            />
          );
        })}
        {sliced?.canToggle && renderFoldToggle(scopeKey, sliced.expanded, sliced.hiddenCount)}
      </>
    );
  };

  const sidebarMainColumn = (
    <>
      <div className={`sidebar-nav relative z-10 flex flex-col gap-0.5 ${groupedRailLayout ? "px-2 pb-1.5 pt-0.5" : "px-2.5 pb-2"}`}>
        {!groupedRailLayout && <HoverHighlight />}
        {!cardsLayout && !groupedRailLayout && (
        <div ref={newMenuRef} className="relative">
          <div className="nav-row group/new flex items-center" data-active={welcome || undefined}>
            <button
              type="button"
              aria-current={welcome ? "page" : undefined}
              onClick={() => { setQuery(""); setSearchOpen(false); void startPrimaryNewChat(); }}
              title={
                primaryNewChatCwd
                  ? msg("在 {name} 新建会话 ({shortcut})", {
                      name: projectLabel(primaryNewChatCwd),
                      shortcut: shortcutLabel("new-chat", shortcuts),
                    })
                  : msg("新建会话 ({shortcut})", { shortcut: shortcutLabel("new-chat", shortcuts) })
              }
              className="sidebar-label flex min-h-[34px] min-w-0 flex-1 items-center gap-2.5 rounded-[8px] pl-2 pr-1 text-left"
            >
              <IconCompose size={16} className="shrink-0" />
              <span className="min-w-0 flex-1 truncate font-medium">{msg("新建会话")}</span>
              <kbd
                aria-hidden="true"
                className="pointer-events-none shrink-0 text-ui-sm font-normal leading-none tabular-nums text-muted/80 select-none"
              >
                {shortcutLabel("new-chat", shortcuts)}
              </kbd>
            </button>
            <button
              type="button"
              onClick={() => setNewMenuOpen((open) => !open)}
              aria-expanded={newMenuOpen}
              title={msg("选择项目新建会话")}
              aria-label={msg("选择项目新建会话")}
              className={`mr-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] text-muted transition-colors hover:bg-active hover:text-ink ${
                newMenuOpen ? "bg-active text-ink opacity-100" : "opacity-60 group-hover/new:opacity-100"
              }`}
            >
              <IconChevronDown size={13} className="menu-chevron" />
            </button>
          </div>
          <MenuPresence>{newMenuOpen && (
            <div data-sidebar-menu="" className="popover-panel absolute left-0 right-0 top-full z-20 mt-1.5 flex max-h-[260px] flex-col gap-0.5 overflow-y-auto p-1">
              <HoverHighlight />
              {allProjects
                .map((cwd) => (
                  <div
                    key={cwd}
                    className="group/item menu-option flex items-center gap-1 rounded-[7px] transition-colors"
                  >
                    <button
                      type="button"
                      title={cwd}
                      onClick={() => {
                        setNewMenuOpen(false);
                        newChat(cwd);
                      }}
                      className="flex min-w-0 flex-1 flex-col items-start px-2.5 py-1.5 text-left"
                    >
                      <span className="flex max-w-full items-center gap-1.5 text-ui-sm text-ink">
                        {spacePaths.has(cwd) ? <IconGitBranch size={13} className="shrink-0 text-muted" /> : <IconFolder size={13} className="shrink-0 text-muted" />}
                        <span className="truncate">{cwd === activeCwd ? msg("当前项目 · {name}", { name: projectLabel(cwd) }) : projectLabel(cwd)}</span>
                      </span>
                      <span className="max-w-full truncate font-mono text-code-sm text-muted">{cwd}</span>
                    </button>
                    {!spacePaths.has(cwd) && (
                      <button
                        type="button"
                        onClick={() => {
                          setNewMenuOpen(false);
                          openWorktreeDialog(cwd);
                        }}
                        title={msg("在 {name} 新建 Worktree 空间", { name: projectNameOf(cwd) })}
                        aria-label={msg("在 {name} 新建 Worktree 空间", { name: projectNameOf(cwd) })}
                        className="pointer-events-none mr-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] text-muted opacity-0 transition-all hover:bg-active hover:text-ok group-hover/item:pointer-events-auto group-hover/item:opacity-100 group-focus-within/item:pointer-events-auto group-focus-within/item:opacity-100"
                      >
                        <IconGitBranch size={13} />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setNewMenuOpen(false);
                        showCloud({ section: "workspaces", action: "continueInCloud", localProjectCwd: cwd });
                      }}
                      title={msg("在云端继续")}
                      aria-label={msg("在云端继续：{name}", { name: projectNameOf(cwd) })}
                      className="pointer-events-none mr-1.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] text-muted opacity-0 transition-all hover:bg-active hover:text-blue group-hover/item:pointer-events-auto group-hover/item:opacity-100 group-focus-within/item:pointer-events-auto group-focus-within/item:opacity-100"
                    >
                      <IconCloud size={13} />
                    </button>
                  </div>
                ))}
              {allProjects.length > 0 && <div className="my-0.5 border-t border-line" />}
              <button
                type="button"
                onClick={() => void chooseFolderForChat()}
                className="menu-option flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-ui-sm text-ink transition-colors"
              >
                <IconFolderPlus size={14} className="text-muted" />
                <span>{msg("选择文件夹…")}</span>
              </button>
            </div>
          )}</MenuPresence>
        </div>
        )}

        {cardsLayout ? (
          <div className="sidebar-shortcuts mb-1 grid grid-cols-2 gap-0.5">
            <TaskEntry />
            <ScheduleEntry />
            <UsageEntry />
            <AutomationEntry />
            <CloudEntry />
          </div>
        ) : !groupedRailLayout ? (
          <>
            <TaskEntry />
            <ScheduleEntry />
            <UsageEntry />
            <AutomationEntry />
            <CloudEntry />
            {/* Seamless search row */}
            <div className="nav-row group/search flex min-h-[34px] items-center px-2 focus-within:bg-hover focus-within:ring-1 focus-within:ring-inset focus-within:ring-blue/50">
              <IconSearch size={15} />
              <input
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                ref={searchInputRef}
                data-session-search
                title={msg("搜索会话 ({shortcut})", { shortcut: shortcutLabel("search", shortcuts) })}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (isImeComposing(event)) return;
                  if (event.key === "Escape") {
                    event.preventDefault();
                    if (query) setQuery("");
                    else event.currentTarget.blur();
                  } else if (event.key === "ArrowDown") {
                    const firstRow =
                      scrollListRef.current?.querySelector<HTMLElement>("[data-session-key], button[data-search-result]") ??
                      scrollListRef.current?.querySelector<HTMLElement>('[role="button"][tabindex="0"], button[data-search-result]');
                    if (firstRow) {
                      event.preventDefault();
                      firstRow.focus();
                    }
                  }
                }}
                placeholder={msg("搜索")}
                className="sidebar-label min-w-0 flex-1 bg-transparent pl-2.5 text-ink outline-none placeholder:text-inherit"
              />
              {query ? (
                <button
                  type="button"
                  onClick={() => {
                    setQuery("");
                    searchInputRef.current?.focus();
                  }}
                  title={msg("清除搜索")}
                  aria-label={msg("清除搜索")}
                  className="ml-1 flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] text-muted transition-colors hover:bg-active hover:text-ink"
                >
                  <IconX size={12} />
                </button>
              ) : (
                <kbd
                  aria-hidden="true"
                  className="pointer-events-none ml-1.5 shrink-0 text-ui-sm font-normal leading-none tabular-nums text-muted/80 select-none"
                >
                  {shortcutLabel("search", shortcuts)}
                </kbd>
              )}
            </div>
          </>
        ) : null}

        {!cardsLayout && (
        <div className={`seg-track grid grid-cols-3 ${groupedRailLayout ? "" : "mt-2"}`}>
          <SelectionThumb value={workspace.sidebarTab} />
          {getSidebarTabs().map((tab) => {
            const active = workspace.sidebarTab === tab.id;
            return (
              <button
                key={tab.id}
                aria-pressed={active}
                type="button"
                onClick={() => {
                  setSidebarTab(tab.id);
                  setRowMenu(null);
                  setViewMenuOpen(false);
                }}
                className={`sidebar-caption rounded-[6px] py-1 text-center whitespace-nowrap transition-colors ${
                  active
                    ? "seg-thumb font-medium text-ink-strong"
                    : "text-muted hover:text-ink"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
        )}

        {/* Toolbar row */}
        <div className="relative mt-1 flex items-center justify-between px-1.5 pt-0.5">
          <span className="sidebar-section-title">{modeLabel}</span>
          <div className="flex items-center gap-0.5">
            {cardsLayout && (
            <button
              type="button"
              ref={searchTriggerRef}
              data-session-search-trigger
              onClick={() => {
                if (searchVisible && !query) setSearchOpen(false);
                else openSearch();
              }}
              title={msg("搜索会话 ({shortcut})", { shortcut: shortcutLabel("search", shortcuts) })}
              aria-label={msg("搜索")}
              aria-expanded={searchVisible}
              className={`flex h-6 w-6 items-center justify-center rounded-[6px] transition-colors hover:bg-hover hover:text-ink ${
                searchVisible ? "bg-hover text-ink" : "text-muted"
              }`}
            >
              <IconSearch size={13.5} />
            </button>
            )}
            {workspace.sidebarTab !== "projects" &&
              groupedView &&
              currentGroups.length > 0 && (
                <button
                  type="button"
                  onClick={toggleAllGroups}
                  title={anyCollapsed ? msg("展开全部分组") : msg("收起全部分组")}
                  aria-label={anyCollapsed ? msg("展开全部分组") : msg("收起全部分组")}
                  className="flex h-6 w-6 items-center justify-center rounded-[6px] text-muted transition-colors hover:bg-hover hover:text-ink"
                >
                  {anyCollapsed ? <IconChevronsUpDown size={13.5} /> : <IconChevronsDownUp size={13.5} />}
                </button>
              )}
            <button
              type="button"
              onClick={() => void handleNewProject()}
              title={msg("新建项目")}
              aria-label={msg("新建项目")}
              className="flex h-6 items-center justify-center gap-1 rounded-[6px] px-1.5 text-ui-sm text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconFolderPlus size={14} />
              {!cardsLayout && workspace.sidebarTab === "projects" && msg("新建项目")}
            </button>
              <div ref={viewMenuRef} className="relative">
                <button
                  type="button"
                  onClick={() => setViewMenuOpen((open) => !open)}
                  aria-expanded={viewMenuOpen}
                  title={msg("视图与排序")}
                  aria-label={msg("视图与排序")}
                  className={`relative flex h-6 w-6 items-center justify-center rounded-[6px] transition-colors hover:bg-hover hover:text-ink ${
                    viewMenuOpen ? "bg-hover text-ink" : "text-muted"
                  }`}
                >
                  <IconSliders size={13.5} />
                  {harnessFilter !== "all" && <span className="absolute right-0 top-0 h-1.5 w-1.5 rounded-full bg-blue" />}
                </button>
                <MenuPresence>{viewMenuOpen && (
                  <div data-sidebar-menu="" className="popover-panel absolute right-0 top-full z-20 mt-1.5 max-h-[60vh] w-[176px] overflow-y-auto p-1.5">
                    <HoverHighlight />
                    <div className="px-2 pb-1 pt-0.5 text-ui-xs font-medium text-subtle">{msg("智能体")}</div>
                    {["all" as const, ...BUILTINS.map(h => h.id), ...plugins.map(p => p.id)].map((id) => (
                      <button key={id} type="button" onClick={() => { setSidebarHarnessFilter(id); setViewMenuOpen(false); }}
                        className="menu-option flex w-full items-center gap-2 rounded-[7px] px-2 py-1.5 text-left text-ui-sm text-ink transition-colors">
                        {id !== "all" ? <HarnessIcon id={id} size={13.5} className="text-muted" /> : <span className="w-[13.5px]" />}
                        <span className="min-w-0 flex-1 truncate">{id === "all" ? msg("全部") : harnessLabel(id)}</span>
                        {harnessFilter === id && <IconCheck size={13} className="text-ink-strong" />}
                      </button>
                    ))}
                    <div className="my-1 border-t border-line" />
                    <div className="px-2 pb-1 pt-0.5 text-ui-xs font-medium text-subtle">{msg("视图")}</div>
                    {([
                      ["flat", msg("平铺列表"), IconList],
                      ["grouped", msg("按项目分组"), IconLayers],
                      ["cards", msg("项目卡片"), IconGrid],
                    ] as const).map(([view, label, Icon]) => (
                      <button key={view} type="button"
                        onClick={() => { setSidebarView(view); setViewMenuOpen(false); }}
                        className="menu-option flex w-full items-center gap-2 rounded-[7px] px-2 py-1.5 text-left text-ui-sm text-ink transition-colors"
                      >
                        <Icon size={13.5} className="text-muted" />
                        <span className="flex-1">{label}</span>
                        {workspace.sidebarView === view && <IconCheck size={13} className="text-ink-strong" />}
                      </button>
                    ))}
                    <div className="my-1 border-t border-line" />
                    <div className="px-2 pb-1 pt-0.5 text-ui-xs font-medium text-subtle">{msg("排序")}</div>
                    <button
                      type="button"
                      onClick={() => {
                        setSidebarSort("manual");
                        setViewMenuOpen(false);
                      }}
                      className="menu-option flex w-full items-center gap-2 rounded-[7px] px-2 py-1.5 text-left text-ui-sm text-ink transition-colors"
                    >
                      <span className="flex-1 pl-0.5">{msg("手动排序")}</span>
                      {workspace.sidebarSort === "manual" && <IconCheck size={13} className="text-ink-strong" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setSidebarSort("recent");
                        setViewMenuOpen(false);
                      }}
                      className="menu-option flex w-full items-center gap-2 rounded-[7px] px-2 py-1.5 text-left text-ui-sm text-ink transition-colors"
                    >
                      <span className="flex-1 pl-0.5">{msg("按最近活动")}</span>
                      {workspace.sidebarSort === "recent" && <IconCheck size={13} className="text-ink-strong" />}
                    </button>

                    {groupedView && currentGroups.length > 0 && (
                      <>
                        <div className="my-1 border-t border-line" />
                        <button
                          type="button"
                          onClick={toggleAllGroups}
                          className="menu-option flex w-full items-center gap-2 rounded-[7px] px-2 py-1.5 text-left text-ui-sm text-ink transition-colors"
                        >
                          <span className="flex-1 pl-0.5">{anyCollapsed ? msg("全部展开") : msg("全部折叠")}</span>
                        </button>
                      </>
                    )}
                  </div>
                )}</MenuPresence>
              </div>
          </div>
        </div>
        {(cardsLayout || groupedRailLayout) && searchVisible && (
          <div
            onBlur={(event) => {
              const next = event.relatedTarget;
              if (query || next === searchTriggerRef.current || (next instanceof Node && event.currentTarget.contains(next))) return;
              setSearchOpen(false);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || isImeComposing(event)) return;
              event.preventDefault();
              closeSearch();
            }}
            className="mt-1 flex min-h-8 items-center rounded-[9px] bg-ink/5 px-2.5 text-muted focus-within:ring-1 focus-within:ring-inset focus-within:ring-blue/50"
          >
            <IconSearch size={14} />
            <input
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              ref={searchInputRef}
              data-session-search
              title={msg("搜索会话 ({shortcut})", { shortcut: shortcutLabel("search", shortcuts) })}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (isImeComposing(event)) return;
                if (event.key === "ArrowDown") {
                  const firstRow =
                    scrollListRef.current?.querySelector<HTMLElement>("[data-session-key], button[data-search-result]") ??
                    scrollListRef.current?.querySelector<HTMLElement>('[role="button"][tabindex="0"], button[data-search-result]');
                  if (firstRow) {
                    event.preventDefault();
                    firstRow.focus();
                  }
                }
              }}
              placeholder={msg("搜索")}
              className="min-w-0 flex-1 bg-transparent pl-2 text-ui text-ink outline-none placeholder:text-muted"
            />
            <button
              type="button"
              onClick={() => {
                if (query) {
                  setQuery("");
                  searchInputRef.current?.focus();
                } else {
                  closeSearch();
                }
              }}
              title={query ? msg("清除搜索") : msg("收起")}
              aria-label={query ? msg("清除搜索") : msg("收起")}
              className="ml-1 flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] text-muted transition-colors hover:bg-active hover:text-ink"
            >
              <IconX size={12} />
            </button>
          </div>
        )}
      </div>

      {/* Main list area */}
      <div ref={scrollListRef} data-popover-bounds className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {harnessFilter !== "all" && <div className="mb-1 flex items-center px-1.5">
          <span className="inline-flex items-center gap-1 rounded-full bg-active px-2 py-0.5 text-ui-xs text-muted">
            {msg("仅显示 {name}", { name: harnessLabel(harnessFilter) })}
            <button type="button" aria-label={msg("显示全部智能体")} onClick={() => setSidebarHarnessFilter("all")}><IconX size={12} /></button>
          </span>
        </div>}
        {cardsLayout && !filter && <ProjectCards cards={cards} selected={selectedCardId} projectLabel={projectLabel}
          onSelect={handleSelectCard} onNewChat={newChat} onCreateWorktree={openWorktreeDialog}
          onCloudAction={(cwd, action) =>
            showCloud(
              action === "open"
                ? { section: "workspaces", localProjectCwd: cwd }
                : { section: "workspaces", action, localProjectCwd: cwd },
            )
          }
          removable={removable} onRemove={removeProject}
          canReorder={workspace.sidebarSort === "manual"} scrollContainerRef={scrollListRef}
          onReorder={(fromId, toId) => moveProjectCard(fromId, toId, cards.filter((card) => card.kind !== "all").map((card) => card.id))} />}
        {filter && (selectedProject || (cardsLayout && workspace.sidebarTab === "archived")) && (
          <button
            type="button"
            onClick={() => handleSelectCard(null)}
            className="mb-1 flex max-w-full items-center gap-1 rounded-full bg-active px-2 py-0.5 text-ui-xs text-muted"
          >
            <span className="truncate">{selectedProject ? projectLabel(selectedProject) : msg("已归档")}</span>
            <IconX size={12} />
          </button>
        )}
        {filter && <div className="sidebar-caption px-2 pb-1 text-muted">{msg("会话标题和项目")}</div>}
        <div className={`relative isolate ${filter ? "max-h-[35vh] overflow-y-auto" : ""}`}>
          <HoverHighlight />
        {workspace.sidebarTab === "projects" ? (
          <div className="flex flex-col gap-0.5">
            {groupedTabProjects.length === 0 ? (
              <div className="px-2 py-6 text-center text-ui-sm text-subtle">
                {filter ? msg("没有匹配的项目") : msg("暂无项目，点击上方新建")}
              </div>
            ) : (
              (() => {
                const reorderableItems = groupedTabProjects.filter((item) => !item.isOrphanSpace);
                const orphanItems = groupedTabProjects.filter((item) => item.isOrphanSpace);
                const reorderableCwds = reorderableItems.map((item) => item.cwd);
                const canReorderTabProjects = workspace.sidebarSort === "manual" && reorderableCwds.length >= 2;
                const isDraggingTabProjects = dragState?.kind === "project" && dragState.scope === "projects";
                const displayItems = isDraggingTabProjects
                  ? applyPreviewOrder(reorderableItems, dragState.sourceIndex, dragState.targetIndex)
                  : reorderableItems;

                const renderProjectTabRow = (cwd: string, isSpace: boolean, canDrag: boolean) => {
                  const canRemove = removable.has(cwd);
                  const count = projectCountMap.get(cwd) ?? 0;
                  return (
                    <div
                      key={cwd}
                      onMouseDown={(event) => {
                        if (!canDrag || event.button !== 0) return;
                        if ((event.target as HTMLElement).closest("button, input, textarea, select, a")) return;
                        startProjectDrag(
                          {
                            scope: "projects",
                            cwd,
                            label: projectLabel(cwd),
                            subtitle: cwd,
                            isSpace,
                            cwds: reorderableCwds,
                          },
                          event,
                          event.currentTarget,
                        );
                      }}
                      className={`sidebar-row group/project relative flex items-center gap-2 rounded-[8px] px-2 py-2 transition-colors ${
                        canDrag ? "cursor-pointer select-none" : ""
                      }`}
                    >
                      {isSpace ? <IconGitBranch size={14.5} className="shrink-0 text-muted" /> : <IconFolder size={14.5} className="shrink-0 text-muted" />}
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="sidebar-label truncate text-ink" title={cwd}>
                            {projectLabel(cwd)}
                          </span>
                          <span className="sidebar-caption shrink-0 font-mono text-subtle">
                            {count}
                          </span>
                        </div>
                        <div className="sidebar-caption mt-0.5 truncate text-muted" title={cwd}>
                          {formatWorkspacePath(cwd)}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-0.5">
                        <div className="flex w-0 items-center gap-0.5 overflow-hidden group-hover/project:w-auto group-focus-within/project:w-auto">
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              newChat(cwd);
                            }}
                            title={msg("在 {name} 新建会话", { name: projectNameOf(cwd) })}
                            aria-label={msg("在 {name} 新建会话", { name: projectNameOf(cwd) })}
                            className="flex h-6 w-6 items-center justify-center rounded-[6px] text-muted transition-colors hover:bg-active hover:text-ink"
                          >
                            <IconPlus size={13} />
                          </button>
                          {!isSpace && (
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                openWorktreeDialog(cwd);
                              }}
                              title={msg("在 {name} 新建 Worktree 空间", { name: projectNameOf(cwd) })}
                              aria-label={msg("在 {name} 新建 Worktree 空间", { name: projectNameOf(cwd) })}
                              className="flex h-6 w-6 items-center justify-center rounded-[6px] text-muted transition-colors hover:bg-active hover:text-ok"
                            >
                              <IconGitBranch size={12.5} />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              showCloud({ section: "workspaces", action: "continueInCloud", localProjectCwd: cwd });
                            }}
                            title={msg("在云端继续")}
                            aria-label={msg("在云端继续：{name}", { name: projectNameOf(cwd) })}
                            className="flex h-6 w-6 items-center justify-center rounded-[6px] text-muted transition-colors hover:bg-active hover:text-blue"
                          >
                            <IconCloud size={12.5} />
                          </button>
                        </div>
                        {canRemove && (
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              removeProject(cwd);
                            }}
                            title={msg("从项目列表移除")}
                            aria-label={msg("从列表移除 {name}", { name: projectLabel(cwd) })}
                            className="h-6 rounded-md px-1.5 text-ui-sm text-muted transition-colors hover:bg-danger-soft hover:text-danger"
                          >
                            {msg("移除")}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                };

                return (
                  <>
                    {displayItems.map((item) => {
                      if (isDraggingTabProjects && item.cwd === dragState.sourceCwd) {
                        return (
                          <div
                            key={item.cwd}
                            ref={(el) => {
                              if (el) projectGroupElsRef.current.set(item.cwd, el);
                              else projectGroupElsRef.current.delete(item.cwd);
                            }}
                            style={{ height: Math.max(40, Math.min(dragState.height, 56)) }}
                            className="reorder-slot rounded-[9px]"
                          />
                        );
                      }
                      return (
                        <div
                          key={item.cwd}
                          ref={(el) => {
                            if (el) projectGroupElsRef.current.set(item.cwd, el);
                            else projectGroupElsRef.current.delete(item.cwd);
                          }}
                        >
                          <div className="flex flex-col gap-0.5">
                            {renderProjectTabRow(item.cwd, false, canReorderTabProjects)}
                            {item.spaces.map((spaceCwd) => renderProjectTabRow(spaceCwd, true, false))}
                          </div>
                        </div>
                      );
                    })}
                    {orphanItems.map((item) => renderProjectTabRow(item.cwd, true, false))}
                  </>
                );
              })()
            )}
          </div>
        ) : workspace.sidebarTab === "archived" ? (
          flatArchivedEntries.length === 0 ? (
            <div className="px-3 py-8 text-center text-ui-sm text-subtle">
              {filter ? msg("没有匹配的归档会话") : harnessFilter !== "all" ? msg("没有 {name} 的会话", { name: harnessLabel(harnessFilter) }) : msg("暂无已归档会话")}
            </div>
          ) : (
            <>
              <div className="sidebar-caption mb-1.5 flex items-center justify-between gap-2 px-1.5 py-0.5 text-muted">
                <span>{msg("共 {count} 个已归档会话", { count: archivedEntries.length })}</span>
                {!filter && archivedKeys.length > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      setDeleteConfirm({ kind: "bulk", keys: archivedKeys })
                    }
                    className="inline-flex items-center gap-1 rounded-[6px] px-1.5 py-0.5 text-ui-xs text-muted transition-colors hover:bg-danger-soft hover:text-danger"
                  >
                    <IconTrash size={11.5} />
                    <span>{msg("清空已归档")}</span>
                  </button>
                )}
              </div>
              {workspace.sidebarView === "flat" || cardsLayout ? (
                <div className="flex flex-col gap-0.5">
                  {renderSessionList(flatArchivedEntries, "archived-flat", { showProject: true })}
                </div>
              ) : (
                (() => {
                  const archivedCwds = groupedArchivedProjects.map((g) => g.cwd);
                  const canReorderArchived = workspace.sidebarSort === "manual" && archivedCwds.length >= 2;
                  const isDraggingArchived = dragState?.kind === "project" && dragState.scope === "archived";
                  const displayGroups = isDraggingArchived
                    ? applyPreviewOrder(groupedArchivedProjects, dragState.sourceIndex, dragState.targetIndex)
                    : groupedArchivedProjects;
                  return displayGroups.map((group) => {
                    if (isDraggingArchived && group.cwd === dragState.sourceCwd) {
                      return (
                        <div
                          key={group.cwd}
                          ref={(el) => {
                            if (el) projectGroupElsRef.current.set(group.cwd, el);
                            else projectGroupElsRef.current.delete(group.cwd);
                          }}
                          className="mb-3"
                        >
                          <div
                            style={{ height: Math.max(28, Math.min(dragState.height, 44)) }}
                            className="reorder-slot rounded-[9px]"
                          />
                        </div>
                      );
                    }
                    const collapsed = !filter && collapsedSet.has(group.cwd);
                    const statusSummary = collapsed ? summarizeGroupStatus(group.entries) : null;
                    return (
                      <div
                        key={group.cwd}
                        ref={(el) => {
                          if (el) projectGroupElsRef.current.set(group.cwd, el);
                          else projectGroupElsRef.current.delete(group.cwd);
                        }}
                        className="mb-3"
                      >
                        <div>
                          <ProjectGroupHeader
                            cwd={group.cwd}
                            projectName={displayProjectName(group.projectName)}
                            parentHint={projectParentHints.get(group.cwd)}
                            collapsed={collapsed}
                            canReorder={canReorderArchived}
                            count={group.entries.length}
                            statusSummary={statusSummary}
                            onToggleCollapse={() => {
                              if (!filter) toggleProjectCollapsed(group.cwd);
                            }}
                            onPointerDragStart={(event, headerEl) =>
                              startProjectDrag(
                                {
                                  scope: "archived",
                                  cwd: group.cwd,
                                  label: displayProjectName(group.projectName),
                                  cwds: archivedCwds,
                                },
                                event,
                                headerEl,
                              )
                            }
                          />
                          {!collapsed && (
                            <div className="ml-[12px] mt-0.5 flex flex-col gap-0.5 border-l border-line-default pl-2">
                              {renderSessionList(group.entries, `archived:${group.cwd}`, { collapsible: true })}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  });
                })()
              )}
            </>
          )
        ) : cardsView ? (
          sections.length === 0 ? (
            <div className="px-3 py-6 text-center text-ui-sm text-subtle">
              {filter ? msg("没有匹配的会话") : harnessFilter !== "all" ? msg("没有 {name} 的会话", { name: harnessLabel(harnessFilter) }) : msg("暂无会话")}
            </div>
          ) : (
            sections.map(([id, section]) => (
              <section key={id} className="mb-4">
                <h3 className="sidebar-section-title px-2 pb-1.5">{section.label}</h3>
                <div className="flex flex-col gap-0.5">
                  {renderSessionList(section.entries, `cards:${id}`, { showProject: !selectedProject })}
                </div>
              </section>
            ))
          )
        ) : flatActiveEntries.length === 0 && nestedActiveProjects.length === 0 ? (
          <div className="px-3 py-8 text-center text-ui-sm text-subtle">
            {filter ? msg("没有匹配的会话") : harnessFilter !== "all" ? msg("没有 {name} 的会话", { name: harnessLabel(harnessFilter) }) : msg("点击上方「新建会话」开始")}
          </div>
        ) : workspace.sidebarView === "flat" ? (
          <div className="flex flex-col gap-0.5">
            {renderSessionList(flatActiveEntries, "active-flat", { showProject: true })}
          </div>
        ) : (
          <>
            {pinnedActiveEntries.length > 0 && (
              <div className="mb-3">
                <div className="sidebar-caption flex items-center gap-1 px-2 pb-1 text-muted">
                  <IconPin size={11.5} className="text-muted/80" />
                  <span>{msg("置顶会话")}</span>
                </div>
                <div className="flex flex-col gap-0.5">
                  {renderSessionList(pinnedActiveEntries, "active-pinned", { showProject: true })}
                </div>
              </div>
            )}

            {(() => {
              const activeCwds = nestedActiveProjects.map((g) => g.cwd);
              const canReorderActive = workspace.sidebarSort === "manual" && activeCwds.length >= 2;
              const isDraggingActive = dragState?.kind === "project" && dragState.scope === "active";
              const displayGroups = isDraggingActive
                ? applyPreviewOrder(nestedActiveProjects, dragState.sourceIndex, dragState.targetIndex)
                : nestedActiveProjects;
              return displayGroups.map((group) => {
                if (isDraggingActive && group.cwd === dragState.sourceCwd) {
                  return (
                    <div
                      key={group.cwd}
                      ref={(el) => {
                        if (el) projectGroupElsRef.current.set(group.cwd, el);
                        else projectGroupElsRef.current.delete(group.cwd);
                      }}
                      className="mb-3"
                    >
                      <div
                        style={{ height: Math.max(28, Math.min(dragState.height, 44)) }}
                        className="reorder-slot rounded-[9px]"
                      />
                    </div>
                  );
                }
                const collapsed = !filter && collapsedSet.has(group.cwd);
                const projectEntries = collectProjectGroupEntries(group);
                const projectStatusSummary = collapsed ? summarizeGroupStatus(projectEntries) : null;
                const projectDisplayName = displayProjectName(group.projectName);
                return (
                  <div
                    key={group.cwd}
                    ref={(el) => {
                      if (el) projectGroupElsRef.current.set(group.cwd, el);
                      else projectGroupElsRef.current.delete(group.cwd);
                    }}
                    className="mb-3"
                  >
                    <div>
                      <ProjectGroupHeader
                        cwd={group.cwd}
                        projectName={projectDisplayName}
                        parentHint={projectParentHints.get(group.cwd)}
                        collapsed={collapsed}
                        canReorder={canReorderActive}
                        count={projectEntries.length}
                        statusSummary={projectStatusSummary}
                        onToggleCollapse={() => {
                          if (!filter) toggleProjectCollapsed(group.cwd);
                        }}
                        onPointerDragStart={(event, headerEl) =>
                          startProjectDrag(
                            {
                              scope: "active",
                              cwd: group.cwd,
                              label: projectDisplayName,
                              cwds: activeCwds,
                            },
                            event,
                            headerEl,
                          )
                        }
                        extraActions={
                          <>
                            {projectEntries.length > 0 && (
                              <button
                                type="button"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  handleArchiveProject(projectDisplayName, projectEntries);
                                }}
                                title={msg("归档 {name} 下的 {count} 个会话", {
                                  name: projectDisplayName,
                                  count: projectEntries.length,
                                })}
                                aria-label={msg("归档 {name} 下的 {count} 个会话", {
                                  name: projectDisplayName,
                                  count: projectEntries.length,
                                })}
                                className="flex h-5 w-5 items-center justify-center rounded-[5px] text-muted transition-colors hover:bg-active hover:text-ink"
                              >
                                <IconArchive size={11.5} />
                              </button>
                            )}
                            {!spacePaths.has(group.cwd) && (
                              <button
                                type="button"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  openWorktreeDialog(group.cwd);
                                }}
                                title={msg("在 {name} 新建 Worktree 空间", { name: projectDisplayName })}
                                aria-label={msg("在 {name} 新建 Worktree 空间", { name: projectDisplayName })}
                                className="flex h-5 w-5 items-center justify-center rounded-[5px] text-muted transition-colors hover:bg-active hover:text-ok"
                              >
                                <IconGitBranch size={11.5} />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                newChat(group.cwd);
                              }}
                              title={msg("在 {name} 新建会话", { name: projectDisplayName })}
                              aria-label={msg("在 {name} 新建会话", { name: projectDisplayName })}
                              className="flex h-5 w-5 items-center justify-center rounded-[5px] text-muted transition-colors hover:bg-active hover:text-ink"
                            >
                              <IconPlus size={12} />
                            </button>
                          </>
                        }
                      />
                      {!collapsed && (
                        <div className="ml-[12px] mt-0.5 flex flex-col gap-0.5 border-l border-line-default pl-2">
                        {group.entries.length === 0 && group.spaces.length === 0 ? (
                          <div className="px-2 py-1 text-ui-xs text-subtle">{msg("暂无会话")}</div>
                        ) : (
                          <>
                            {group.spaces.length > 0 && (
                              <div className="flex flex-col gap-0.5">
                                {group.spaces.map(({ space, group: spaceGroup }) => {
                                  const spaceCollapsed = !filter && collapsedSet.has(space.path);
                                  const spaceStatusSummary = spaceCollapsed
                                    ? summarizeGroupStatus(spaceGroup.entries)
                                    : null;
                                  return (
                                    <div key={space.path}>
                                      <div className="sidebar-row relative flex items-center gap-1 rounded-[7px] px-1 py-1 transition-colors">
                                        <button
                                          type="button"
                                          aria-expanded={!spaceCollapsed}
                                          onClick={() => {
                                            if (!filter) toggleProjectCollapsed(space.path);
                                          }}
                                          className="sidebar-caption flex min-w-0 flex-1 items-center gap-1 text-left text-muted outline-none transition-colors hover:text-ink focus-visible:text-ink"
                                          title={msg("分支 {branch} · {path}", { branch: space.branch, path: space.path })}
                                        >
                                          {spaceCollapsed ? (
                                            <IconChevronRight size={11} className="shrink-0" />
                                          ) : (
                                            <IconChevronDown size={11} className="shrink-0" />
                                          )}
                                          <IconGitBranch size={11} className="shrink-0 text-muted/80" />
                                          <span className="min-w-0 flex-1 truncate">{space.name}</span>
                                        </button>
                                        <div className="sidebar-row-meta flex shrink-0 items-center gap-1 pr-0.5">
                                          {spaceStatusSummary && <GroupStatusBadge summary={spaceStatusSummary} />}
                                          <span className="sidebar-caption shrink-0 tabular-nums text-subtle">
                                            {spaceGroup.entries.length}
                                          </span>
                                        </div>
                                        <div className="sidebar-row-actions absolute inset-y-0 right-0 flex items-center gap-0.5 rounded-r-[7px] pl-3 pr-0.5">
                                          <button
                                            type="button"
                                            onClick={() => newChat(space.path)}
                                            title={msg("在 {name} 新建会话", { name: space.name })}
                                            aria-label={msg("在 {name} 新建会话", { name: space.name })}
                                            className="flex h-5 w-5 items-center justify-center rounded-[5px] text-muted transition-colors hover:bg-active hover:text-ink"
                                          >
                                            <IconPlus size={11} />
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() => openWorktreeRemoveDialog(space)}
                                            title={msg("移除 Worktree 空间 {name}", { name: space.name })}
                                            aria-label={msg("移除 Worktree 空间 {name}", { name: space.name })}
                                            className="flex h-5 w-5 items-center justify-center rounded-[5px] text-muted transition-colors hover:bg-active hover:text-danger"
                                          >
                                            <IconTrash size={10.5} />
                                          </button>
                                        </div>
                                      </div>
                                      {!spaceCollapsed && (
                                        <div className="ml-[9px] mt-0.5 flex flex-col gap-0.5 border-l border-line-default pl-1.5">
                                          {spaceGroup.entries.length === 0 ? (
                                            <div className="px-2 py-1 text-ui-xs text-subtle">{msg("暂无会话")}</div>
                                          ) : (
                                            renderSessionList(spaceGroup.entries, `space:${space.path}`, { collapsible: true })
                                          )}
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                            {group.entries.length > 0 &&
                              renderSessionList(group.entries, `active:${group.cwd}`, { collapsible: true })}
                          </>
                        )}
                      </div>
                    )}
                    </div>
                  </div>
                );
              });
            })()}
          </>
        )}
        </div>
        {filter && <section aria-label={msg("会话正文")} className="mb-3">
          <div className="sidebar-caption flex items-center justify-between px-2 pb-1 text-muted">
            <span>{msg("会话正文")}</span>
            {(!bodySearch || bodySearch.searching) && <span className="spinner !h-2.5 !w-2.5" aria-label={msg("正在搜索本地历史…")} />}
          </div>
          <div className="flex flex-col gap-0.5">
            {bodySearch?.hits.map((hit, index) => <button
              key={`${hit.entry.harness}:${hit.entry.key}:${hit.itemId ?? index}`}
              type="button" data-search-result
              onClick={() => {
                selectedDuringFilterRef.current = hit.entry.key;
                void useApp.getState().openSessionSearchResult(hit);
              }}
              className="flex w-full flex-col gap-0.5 rounded-[8px] px-2 py-1.5 text-left transition-colors hover:bg-hover focus-visible:outline-blue/60"
            >
              <span className="flex w-full min-w-0 items-center gap-1 text-ui text-ink">
                <HarnessIcon id={hit.entry.harness} size={11} className="shrink-0 text-subtle" />
                <span className="truncate">{entryTitle(hit.entry)}</span>
              </span>
              <span className="w-full truncate text-ui-xs text-subtle">{entryProjectSubtitle(hit.entry)} · {hit.role === "user" ? msg("用户") : msg("助手")}{hit.entry.archived ? ` · ${msg("已归档")}` : ""}</span>
              <span className="line-clamp-3 w-full break-words text-ui-sm text-muted [overflow-wrap:anywhere]">{hit.snippet}</span>
            </button>)}
          </div>
          <div role="status" className="px-2 pt-1 text-ui-xs text-subtle">
            {!bodySearch || bodySearch.searching ? msg("正在搜索本地历史…") : bodySearch.hits.length === 0 ? msg("没有匹配的正文") : null}
            {bodySearch?.limited && <div>{msg("已达到搜索上限，请缩小关键词范围")}</div>}
            {!!bodySearch?.unavailable && <div>{msg("部分会话仅搜索已加载的正文，历史不可用或超出读取范围")}</div>}
          </div>
        </section>}
      </div>

      {/* Floating row action menu */}
      {rowMenu && (
        <div
          ref={rowMenuRef}
          role="menu"
          tabIndex={-1}
          aria-label={msg("更多操作")}
          style={{ top: rowMenu.top, left: rowMenu.left }}
          onKeyDown={(event) => {
            if (isImeComposing(event)) return;
            const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')];
            if (items.length === 0) return;
            const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
            const nextIndex = nextMenuItemIndex(currentIndex, items.length, event.key);
            if (nextIndex === null) return;
            event.preventDefault();
            items[nextIndex]?.focus();
          }}
          className="popover-panel fixed z-40 flex w-[172px] flex-col gap-0.5 p-1 outline-none"
        >
          {rowMenu.entry.status === "error" && rowMenu.entry.tabId && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const tabId = rowMenu.entry.tabId;
                setRowMenu(null);
                if (tabId) ignoreTaskError(tabId);
              }}
              className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none"
            >
              <IconCheckCircle size={13.5} className="text-muted" />
              <span>{msg("清除失败标记")}</span>
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              toggleArchive(rowMenu.entry.key);
              setRowMenu(null);
            }}
            className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none"
          >
            <IconArchive size={13.5} className="text-muted" />
            <span>{rowMenu.entry.archived ? msg("取消归档") : msg("归档会话")}</span>
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              togglePin(rowMenu.entry.key);
              setRowMenu(null);
            }}
            className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none"
          >
            <IconPin size={13.5} className="text-muted" />
            <span>{rowMenu.entry.pinned ? msg("取消置顶") : msg("置顶会话")}</span>
          </button>

          {(rowMenu.entry.archived || isAcp(rowMenu.entry.harness)) && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const target = rowMenu.entry;
                setRowMenu(null);
                setDeleteConfirm({ kind: "single", key: target.key, title: entryTitle(target), localOnly: removesLocally(target.harness) });
              }}
              className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-ui-sm text-danger transition-colors hover:bg-danger-soft focus-visible:bg-danger-soft focus-visible:outline-none"
            >
              <IconTrash size={13.5} />
              <span>{removesLocally(rowMenu.entry.harness) ? msg("从 Helm 移除") : msg("永久删除")}</span>
            </button>
          )}

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setRenamingKey(rowMenu.entry.key);
              setRenamingTitle(entryTitle(rowMenu.entry));
              setRowMenu(null);
            }}
            className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none"
          >
            <IconEdit size={13.5} className="text-muted" />
            <span>{msg("重命名")}</span>
          </button>

          {rowMenu.entry.sessionId && (() => {
            const { harness, sessionId, summary } = rowMenu.entry;
            const copiedSessionId = formatSessionIdForCopy(harness, sessionId);
            const menuPathKey = `${harness}:${sessionId}`;
            const prefetchedPath = rowMenuPath?.key === menuPathKey ? rowMenuPath.path : undefined;
            return (
              <>
                <button
                  type="button"
                  role="menuitem"
                  title={copiedSessionId}
                  onClick={() => {
                    setRowMenu(null);
                    if (!copiedSessionId) return;
                    void writeClipboardText(copiedSessionId).then((ok) =>
                      showToast(ok ? msg("已复制会话 ID") : msg("复制会话 ID 失败"), ok ? "info" : "error"),
                    );
                  }}
                  className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none"
                >
                  <IconCopy size={13.5} className="text-muted" />
                  <span>{msg("复制会话 ID")}</span>
                </button>
                {!isPluginId(harness) && (
                  <button
                    type="button"
                    role="menuitem"
                    title={prefetchedPath ?? (summary?.path || undefined)}
                    onClick={() => {
                      const cachedPath = prefetchedPath;
                      const inFlight =
                        rowMenuPathReqRef.current?.key === menuPathKey
                          ? rowMenuPathReqRef.current.promise
                          : null;
                      setRowMenu(null);
                      const copyResolved = (resolved: string | null) => {
                        if (!resolved) {
                          showToast(msg("未找到该会话的本地路径"), "warn");
                          return;
                        }
                        void writeClipboardText(resolved).then((ok) =>
                          showToast(
                            ok ? msg("已复制会话路径") : msg("复制会话路径失败"),
                            ok ? "info" : "error",
                          ),
                        );
                      };
                      if (cachedPath !== undefined) {
                        copyResolved(cachedPath);
                        return;
                      }
                      const pending =
                        inFlight ??
                        (bridge.resolveSessionPath
                          ? bridge
                              .resolveSessionPath(harness, nativeSessionId(harness, sessionId), summary?.path || null)
                              .catch(() => null)
                          : Promise.resolve(summary?.path || null));
                      void pending.then(copyResolved);
                    }}
                    className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none"
                  >
                    <IconFolder size={13.5} className="text-muted" />
                    <span>{msg("复制会话路径")}</span>
                  </button>
                )}
              </>
            );
          })()}

          {rowMenu.entry.tabId && !isAcp(rowMenu.entry.harness) && (
            <button
              type="button"
              role="menuitem"
              disabled={Boolean(forkingTabs[rowMenu.entry.tabId])}
              onClick={() => {
                const tabId = rowMenu.entry.tabId;
                setRowMenu(null);
                if (tabId) void forkFromMessage(tabId, null);
              }}
              className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none"
            >
              {forkingTabs[rowMenu.entry.tabId] ? (
                <span className="spinner !h-3 !w-3 !border-blue !border-t-transparent" aria-hidden="true" />
              ) : (
                <IconFork size={13.5} className="text-muted" />
              )}
              <span>{msg("从此处分叉")}</span>
            </button>
          )}

          {workspace.sidebarSort === "manual" &&
            (() => {
              const idx = rowMenu.siblings.findIndex((s) => s.key === rowMenu.entry.key);
              if (idx < 0 || rowMenu.siblings.length < 2) return null;
              const prev = idx > 0 ? rowMenu.siblings[idx - 1] : null;
              const next = idx < rowMenu.siblings.length - 1 ? rowMenu.siblings[idx + 1] : null;
              const siblingKeys = rowMenu.order.map((s) => s.key);
              return (
                <>
                  <div className="my-0.5 border-t border-line" />
                  {prev && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        moveSessionOrder(rowMenu.entry.key, prev.key, siblingKeys);
                        setRowMenu(null);
                      }}
                      className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-ui-sm text-ink transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none"
                    >
                      <span className="pl-5">{msg("上移")}</span>
                    </button>
                  )}
                  {next && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        moveSessionOrder(rowMenu.entry.key, next.key, siblingKeys);
                        setRowMenu(null);
                      }}
                      className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-ui-sm text-ink transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none"
                    >
                      <span className="pl-5">{msg("下移")}</span>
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
                role="menuitem"
                onClick={() => {
                  const tabId = rowMenu.entry.tabId;
                  setRowMenu(null);
                  if (tabId) void stopProcess(tabId);
                }}
                className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-danger transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none"
              >
                <IconX size={13.5} />
                <span>{msg("结束进程")}</span>
              </button>
            </>
          )}
        </div>
      )}

      {/* Floating slider card while dragging */}
      {dragState && (
        <div
          ref={motion.preview}
          aria-hidden="true"
          style={{ left: dragState.left, width: dragState.width, height: dragState.height }}
          className="reorder-preview fixed top-0 z-50 flex items-center gap-2 rounded-[9px] px-2.5 text-ink"
        >
          {dragState.kind === "project" ? (
            dragState.subtitle ? (
              <div className="flex min-w-0 flex-1 items-center gap-2 py-0.5">
                {dragState.isSpace ? (
                  <IconGitBranch size={14.5} className="shrink-0 text-muted" />
                ) : (
                  <IconFolder size={14.5} className="shrink-0 text-muted" />
                )}
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-medium text-ink">{dragState.label}</div>
                  <div className="mt-0.5 truncate font-mono text-[11px] text-subtle">
                    {dragState.subtitle}
                  </div>
                </div>
              </div>
            ) : (
              <div className="flex min-w-0 flex-1 items-center gap-1.5 text-[12px] font-medium text-ink">
                <IconFolder size={13} className="shrink-0 text-muted" />
                <span className="truncate">{dragState.label}</span>
              </div>
            )
          ) : (
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <HarnessIcon id={dragState.entry.harness} size={14} className="text-muted" />
              <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">
                {entryTitle(dragState.entry)}
              </span>
              <SidebarStatus entry={dragState.entry} />
            </div>
          )}
        </div>
      )}

      {/* Delete confirmation modal */}
      {deleteConfirm && (() => {
        const modal = (
          <div
            className="helm-modal-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4 backdrop-blur-[2px]"
            onMouseDown={() => {
              if (!deleting) setDeleteConfirm(null);
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label={
                deleteConfirm.kind === "single"
                  ? deleteConfirm.localOnly ? msg("从 Helm 移除") : msg("永久删除会话")
                  : msg("清空已归档")
              }
              onMouseDown={(event) => event.stopPropagation()}
              className="popover-panel flex w-[min(400px,92vw)] flex-col gap-3 rounded-[14px] p-5"
            >
              <h3 className="text-[15px] font-semibold text-ink">
                {deleteConfirm.kind === "single"
                  ? deleteConfirm.localOnly ? msg("从 Helm 移除") : msg("永久删除会话？")
                  : msg("清空已归档？")}
              </h3>
              <p className="text-[13px] leading-[1.6] text-muted">
                {deleteConfirm.kind === "single"
                  ? deleteConfirm.localOnly
                    ? msg("原会话会保留在对应的 CLI 中。")
                    : msg("确定永久删除「{title}」吗？将同时删除本地会话记录文件，此操作无法恢复。", { title: deleteConfirm.title })
                  : msg("确定清空 {count} 个已归档会话吗？Pi、OpenCode 和 Kimi Code 只会从 Helm 移除，Claude、Codex 和 Antigravity 的本地记录将永久删除。", { count: deleteConfirm.keys.length })}
              </p>
              <div className="mt-1 flex items-center justify-end gap-2">
                <button
                  ref={deleteCancelRef}
                  type="button"
                  disabled={deleting}
                  onClick={() => setDeleteConfirm(null)}
                  className="rounded-[9px] border border-line bg-surface-2 px-3.5 py-1.5 text-[13px] font-medium text-ink transition-colors hover:bg-hover"
                >
                  {msg("取消")}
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
                      <span>{msg("删除中…")}</span>
                    </>
                  ) : (
                    <span>
                      {deleteConfirm.kind === "single"
                        ? deleteConfirm.localOnly ? msg("移除") : msg("永久删除")
                        : msg("全部删除")}
                    </span>
                  )}
                </button>
              </div>
            </div>
          </div>
        );
        return typeof document !== "undefined" ? createPortal(modal, document.body) : modal;
      })()}

      {/* Project archive confirmation modal */}
      {archiveConfirm && (
        <ArchiveConfirmDialog
          confirm={archiveConfirm}
          onClose={() => setArchiveConfirm(null)}
          onConfirm={(keys) => {
            setArchiveConfirm(null);
            archiveSessions(keys);
          }}
        />
      )}

      {/* Bottom footer */}
      <div className={`sidebar-footer flex flex-col gap-0.5 py-2 ${groupedRailLayout ? "px-2" : "px-2.5"}`}>
        <AppUpdateCard />
        <HarnessUpdateCard />
        <SidebarQuota />
        {!groupedRailLayout && (
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            title={msg("设置 ({shortcut})", { shortcut: shortcutLabel("settings", shortcuts) })}
            aria-label={msg("设置")}
            className="group/settings sidebar-label flex h-8 min-w-0 flex-1 items-center gap-2.5 rounded-[8px] px-2 text-left text-ink/85 transition-colors hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60"
          >
            <span className="flex h-4 w-4 shrink-0 items-center justify-center text-muted transition-colors group-hover/settings:text-ink">
              <IconSettings size={15} />
            </span>
            <span className="min-w-0 truncate">{msg("设置")}</span>
          </button>
          <button
            type="button"
            onClick={() => setSettingsOpen(true, "harness-plugins")}
            title={problems.length ? problems.map(p => p.name + " · " + p.message).join("\n") : msg("导入或管理运行环境插件")}
            aria-label={problems.length ? (problems.some(p => p.status === "incompatible") ? msg("插件需更新") : msg("插件异常")) : msg("运行环境插件")}
            className={
              problems.length
                ? "sidebar-caption flex h-7 max-w-[55%] shrink-0 items-center gap-1.5 rounded-[7px] px-2 text-warn transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60"
                : "flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] text-muted transition-colors hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60"
            }
          >
            <HarnessIcon id="plugin.settings" size={14.5} className="shrink-0" />
            {problems.length > 0 && (
              <span className="truncate">
                {problems.some(p => p.status === "incompatible") ? msg("插件需更新") : msg("插件异常")}
              </span>
            )}
          </button>
        </div>
        )}
      </div>
    </>
  );

  return (
    <aside
      style={{ width: totalSidebarWidth }}
      data-view={workspace.sidebarView}
      data-nav-style={groupedView ? workspace.sidebarNavStyle : undefined}
      className="workspace-sidebar relative flex h-full shrink-0 flex-col bg-transparent"
    >
      {/* Top drag header */}
      <div data-tauri-drag-region className="flex h-10 shrink-0 items-center justify-end px-2.5">
        <button
          type="button"
          onClick={toggleSidebarCollapsed}
          title={msg("收起侧边栏 ({shortcut})", { shortcut: shortcutLabel("sidebar", shortcuts) })}
          aria-label={msg("收起侧边栏")}
          className="flex h-7 w-7 items-center justify-center rounded-[7px] text-muted transition-colors hover:bg-hover hover:text-ink"
        >
          <IconSidebar size={15} />
        </button>
      </div>

      {groupedRailLayout ? (
        <div className="flex min-h-0 flex-1">
          <nav
            aria-label={msg("侧边栏导航")}
            className="sidebar-icon-rail relative flex w-[50px] shrink-0 flex-col items-center border-r border-line pb-2.5 pt-0.5"
          >
            <div className="relative isolate flex flex-col items-center gap-1">
              <HoverHighlight />
              <RailTooltip
                label={msg("新建会话")}
                shortcut={shortcutLabel("new-chat", shortcuts)}
              >
                <button
                  type="button"
                  onClick={() => {
                    setQuery("");
                    setSearchOpen(false);
                    void startPrimaryNewChat();
                  }}
                  aria-label={
                    primaryNewChatCwd
                      ? msg("在 {name} 新建会话 ({shortcut})", {
                          name: projectLabel(primaryNewChatCwd),
                          shortcut: shortcutLabel("new-chat", shortcuts),
                        })
                      : msg("新建会话 ({shortcut})", { shortcut: shortcutLabel("new-chat", shortcuts) })
                  }
                  aria-current={welcome ? "page" : undefined}
                  className="nav-row flex size-9 shrink-0 items-center justify-center"
                >
                  <IconCompose size={16} />
                </button>
              </RailTooltip>
              <RailTooltip
                label={msg("搜索")}
                shortcut={shortcutLabel("search", shortcuts)}
              >
                <button
                  type="button"
                  ref={searchTriggerRef}
                  data-session-search-trigger
                  onClick={() => {
                    if (searchVisible && !query) setSearchOpen(false);
                    else openSearch();
                  }}
                  aria-label={msg("搜索会话 ({shortcut})", { shortcut: shortcutLabel("search", shortcuts) })}
                  aria-expanded={searchVisible}
                  aria-pressed={searchVisible}
                  className="nav-row flex size-9 shrink-0 items-center justify-center"
                >
                  <IconSearch size={16} />
                </button>
              </RailTooltip>
              <TaskEntry rail="compact" />
              <ScheduleEntry rail="compact" />
              <UsageEntry rail="compact" />
              <AutomationEntry rail="compact" />
              <CloudEntry rail="compact" />
            </div>

            <div data-tauri-drag-region className="min-h-4 w-full flex-1" />

            <div className="relative isolate flex shrink-0 flex-col items-center gap-1">
              <HoverHighlight />
              <RailTooltip
                label={
                  problems.length
                    ? problems.some((p) => p.status === "incompatible")
                      ? msg("插件需更新")
                      : msg("插件异常")
                    : msg("运行环境插件")
                }
                detail={problems.length ? problems.map((p) => p.name).join(" · ") : undefined}
              >
                <button
                  type="button"
                  onClick={() => setSettingsOpen(true, "harness-plugins")}
                  aria-label={
                    problems.length
                      ? problems.some((p) => p.status === "incompatible")
                        ? msg("插件需更新")
                        : msg("插件异常")
                      : msg("运行环境插件")
                  }
                  className={`nav-row relative flex size-9 shrink-0 items-center justify-center ${
                    problems.length ? "text-warn hover:text-warn" : ""
                  }`}
                >
                  <HarnessIcon id="plugin.settings" size={16} />
                  {problems.length > 0 && (
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute right-1.5 top-1.5 size-2 rounded-full bg-warn ring-2 ring-desk"
                    />
                  )}
                </button>
              </RailTooltip>
              <RailTooltip
                label={msg("设置")}
                shortcut={shortcutLabel("settings", shortcuts)}
              >
                <button
                  type="button"
                  onClick={() => setSettingsOpen(true)}
                  aria-label={msg("设置 ({shortcut})", { shortcut: shortcutLabel("settings", shortcuts) })}
                  className="nav-row flex size-9 shrink-0 items-center justify-center"
                >
                  <IconSettings size={16} />
                </button>
              </RailTooltip>
            </div>
          </nav>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {sidebarMainColumn}
          </div>
        </div>
      ) : (
        sidebarMainColumn
      )}

      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={msg("调整侧边栏宽度")}
        onMouseDown={(event) => {
          const max = groupedRailLayout
            ? maxGroupedRailContentWidth(window.innerWidth)
            : maxSidebarWidth(window.innerWidth);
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
        className="group absolute inset-y-2 -right-1 z-20 flex w-2.5 cursor-col-resize items-center justify-center"
      >
        <div className="h-full w-px rounded-full bg-transparent transition-colors group-hover:bg-line-strong" />
      </div>
    </aside>
  );
}
