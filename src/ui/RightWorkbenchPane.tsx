import { MenuPresence } from "./MenuPresence";
import { hasCapability } from "../harness";
import { Activity, lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { TabStrip, type StripTab } from "./TabStrip";
import { HoverHighlight } from "./SelectionMotion";
import { MAIN_CHAT_TAB, useApp, type LauncherKind, type RightWorkbenchTab, type TabState } from "../app-store";
import { bridge } from "../bridge";
import type { WorkspaceFileEntry } from "../bridge/types";
import { formatDisplayPath } from "../git/path-format";
import { harnessLabel, isAcp } from "../harness";
import { FileTypeBadge } from "./FileTypeBadge";
import { GuardPill, LeaseLine, useLeaseRemaining } from "./GuardPill";
import { isImeComposing, useImeGuard } from "./ime";
import {
  IconChevronRight,
  IconFile,
  IconGitGraph,
  IconList,
  IconMaximize,
  IconMinimize,
  IconPanelRight,
  IconPlus,
  IconSearch,
  IconSideChat,
  IconSparkles,
  IconSubagent,
  IconTerminal,
  IconX,
} from "./Icons";
import { BackgroundTasksPane } from "./BackgroundTasksPane";
import { FilesPane } from "./FilesPane";
import { ReviewPane } from "./ReviewPane";
import { SideChatView } from "./SideChatPane";
import { SubagentsPane } from "./SubagentsPane";
import { SwarmPanel } from "./SwarmPanel";
import { shortcutLabel } from "./shortcuts";
import {
  RIGHT_PANEL_MIN,
  SPLIT_MAIN_MIN,
  startRightPanelResize,
} from "./right-panel-resize";
import { clampPopoverPosition } from "./quote-menu-position";
import { msg, useUiLanguage } from "../locale";

const TerminalPane = lazy(() => import("./TerminalPane"));

const filesFullscreenCallbacks = new Map<string, () => void>();

function getFilesRequestFullscreen(tabId: string): () => void {
  let callback = filesFullscreenCallbacks.get(tabId);
  if (!callback) {
    callback = () => {
      useApp.getState().setRightPanelFullscreen(true, tabId);
    };
    filesFullscreenCallbacks.set(tabId, callback);
  }
  return callback;
}

interface LauncherEntry {
  kind: LauncherKind;
  title: string;
  subtitle: string;
}

const LAUNCHER_SEARCH_DEBOUNCE_MS = 160;
const LAUNCHER_LINE_SUFFIX_RE =
  /^(.*?)(?::(\d+)(?::\d+|[-–](\d+))?|#L(\d+)(?:-L?(\d+))?)$/i;

export interface ParsedLauncherFileQuery {
  query: string;
  line?: number;
  endLine?: number;
}

export function parseLauncherFileQuery(raw: string): ParsedLauncherFileQuery {
  const trimmed = raw.trim().replaceAll("\\", "/");
  if (!trimmed) return { query: "" };
  const match = LAUNCHER_LINE_SUFFIX_RE.exec(trimmed);
  if (match) {
    const base = match[1].trim();
    const rawStart = match[2] ?? match[4];
    const rawEnd = match[3] ?? match[5];
    const start = Number.parseInt(rawStart, 10);
    if (base && Number.isFinite(start) && start > 0) {
      const parsedEnd = rawEnd ? Number.parseInt(rawEnd, 10) : undefined;
      const endLine =
        parsedEnd !== undefined && Number.isFinite(parsedEnd) && parsedEnd >= start
          ? parsedEnd
          : undefined;
      return {
        query: base,
        line: start,
        ...(endLine !== undefined ? { endLine } : {}),
      };
    }
  }
  return { query: trimmed };
}

export function shouldIncludeHiddenFiles(query: string): boolean {
  return query.startsWith(".") || query.includes("/.");
}

function getLauncherEntries(): LauncherEntry[] {
  return [
    {
      kind: "review",
      title: "Git",
      subtitle: msg("管理分支、提交与推送，查看工作区和会话改动"),
    },
    {
      kind: "files",
      title: msg("查看文件"),
      subtitle: msg("浏览工作区目录树、搜索并预览文件内容"),
    },
    {
      kind: "side_chat",
      title: msg("侧边聊天"),
      subtitle: msg("在不打断主对话的情况下开启独立 /btw 对话"),
    },
    {
      kind: "subagents",
      title: msg("子智能体"),
      subtitle: msg("查看当前会话中活跃与已结束的子智能体及完整对话"),
    },
    {
      kind: "terminal",
      title: msg("终端"),
      subtitle: msg("在当前工作区运行命令和交互式程序"),
    },
  ];
}

export interface WorkbenchQuickMenuEntry {
  kind: LauncherKind;
  title: string;
}

export function getWorkbenchQuickMenuEntries(opts: {
  allowSideChat: boolean;
  allowSubagents: boolean;
}): WorkbenchQuickMenuEntry[] {
  const entries: WorkbenchQuickMenuEntry[] = [];
  if (opts.allowSideChat) {
    entries.push({ kind: "side_chat", title: msg("新建子会话") });
  }
  entries.push(
    { kind: "terminal", title: msg("终端") },
    { kind: "review", title: "Git" },
    { kind: "files", title: msg("查看文件") },
  );
  if (opts.allowSubagents) {
    entries.push({ kind: "subagents", title: msg("子智能体") });
  }
  return entries;
}

function WorkbenchAddMenu({
  tabId,
  allowSideChat,
  allowSubagents,
  onChoose,
}: {
  tabId: string;
  allowSideChat: boolean;
  allowSubagents: boolean;
  onChoose: (kind: LauncherKind) => void;
}) {
  const lang = useUiLanguage();
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const entries = useMemo(
    () => getWorkbenchQuickMenuEntries({ allowSideChat, allowSubagents }),
    [allowSideChat, allowSubagents, lang],
  );

  useEffect(() => {
    setOpen(false);
  }, [tabId]);

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    const triggerRect = triggerRef.current.getBoundingClientRect();
    const menuRect = menuRef.current?.getBoundingClientRect();
    const width = menuRect?.width ?? 188;
    const height = menuRect?.height ?? entries.length * 34 + 8;
    setPos(
      clampPopoverPosition({
        x: triggerRect.left,
        y: triggerRect.bottom + 6,
        width,
        height,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      }),
    );
  }, [open, entries.length]);

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onMouseDown = (event: globalThis.MouseEvent) => {
      const target = event.target as Node | null;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        if (entries.length > 0) setActiveIndex((prev) => (prev + 1) % entries.length);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        if (entries.length > 0) setActiveIndex((prev) => (prev - 1 + entries.length) % entries.length);
      } else if (event.key === "Enter") {
        event.preventDefault();
        const chosen = entries[activeIndex] ?? entries[0];
        if (chosen) {
          setOpen(false);
          onChoose(chosen.kind);
        }
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
    };
  }, [open, entries, activeIndex, onChoose]);

  const menuIcon = (kind: LauncherKind) => {
    const props = { size: 14.5, className: "shrink-0 text-muted" };
    switch (kind) {
      case "review":
        return <IconGitGraph {...props} />;
      case "files":
        return <IconFile {...props} />;
      case "subagents":
        return <IconSubagent {...props} />;
      case "terminal":
        return <IconTerminal {...props} />;
      case "side_chat":
      default:
        return <IconSideChat {...props} />;
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onDoubleClick={(event) => event.stopPropagation()}
        onClick={() => {
          setActiveIndex(0);
          setOpen((prev) => {
            if (!prev && triggerRef.current) {
              const rect = triggerRef.current.getBoundingClientRect();
              setPos({ left: rect.left, top: rect.bottom + 6 });
            }
            return !prev;
          });
        }}
        title={msg("新建标签")}
        aria-label={msg("新建标签")}
        className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-hover hover:text-ink ${
          open ? "bg-hover text-ink" : "text-muted"
        }`}
      >
        <IconPlus size={14} />
      </button>
      <MenuPresence portal>
        {open && pos && (
          <div
            ref={menuRef}
            role="menu"
            aria-label={msg("新建工作台标签选项")}
            style={{ top: pos.top, left: pos.left }}
            onContextMenu={(event) => event.preventDefault()}
            className="popover-panel fixed z-50 flex min-w-[176px] w-max max-w-[calc(100vw-16px)] flex-col gap-0.5 p-1 isolate"
          >
            <HoverHighlight />
            {entries.map((entry, idx) => {
              const active = idx === activeIndex;
              return (
                <button
                  key={entry.kind}
                  type="button"
                  role="menuitem"
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => {
                    setOpen(false);
                    onChoose(entry.kind);
                  }}
                  className={`menu-option flex w-full items-center gap-2.5 whitespace-nowrap rounded-[8px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors ${
                    active ? "bg-hover/60" : ""
                  }`}
                >
                  {menuIcon(entry.kind)}
                  <span className="font-medium">{entry.title}</span>
                </button>
              );
            })}
          </div>
        )}
      </MenuPresence>
    </>
  );
}

function displayRightTabTitle(rt: RightWorkbenchTab): string {
  if (rt.kind === "review") return "Git";
  if (rt.kind === "files") return msg("文件");
  if (rt.kind === "terminal" && rt.title === "终端") return msg("终端");
  if (rt.kind === "subagents" && rt.title === "子智能体") return msg("子智能体");
  if (rt.kind === "tasks" && rt.title === "后台任务") return msg("后台任务");
  if (rt.kind === "launcher" && rt.title === "新建标签") return msg("新建标签");
  if (rt.kind === "side_chat") {
    if (rt.title === "侧边聊天") return msg("侧边聊天");
    const numbered = /^侧边聊天 (\d+)$/.exec(rt.title);
    if (numbered) return msg("侧边聊天 {count}", { count: Number(numbered[1]) });
  }
  return rt.title;
}

function tabIcon(kind: RightWorkbenchTab["kind"]) {
  switch (kind) {
    case "review":
      return <IconGitGraph size={13} className="shrink-0 opacity-80" />;
    case "files":
      return <IconFile size={13} className="shrink-0 opacity-80" />;
    case "subagents":
      return <IconSubagent size={13} className="shrink-0 opacity-80" />;
    case "tasks":
      return <IconList size={13} className="shrink-0 opacity-80" />;
    case "terminal":
      return <IconTerminal size={13} className="shrink-0 opacity-80" />;
    case "launcher":
      return <IconSparkles size={13} className="shrink-0 opacity-80" />;
    case "side_chat":
    default:
      return <IconSideChat size={13} className="shrink-0 opacity-80" />;
  }
}

export function RightWorkbenchPane({
  tab,
  fullscreen = false,
  mainChatSlot,
  width,
  maxWidth = RIGHT_PANEL_MIN,
  paneWidth,
  autoFullscreen = false,
  draggingSideThreadId = null,
}: {
  tab: TabState;
  fullscreen?: boolean;
  mainChatSlot?: ReactNode;
  width?: number;
  maxWidth?: number;
  paneWidth?: number;
  autoFullscreen?: boolean;
  draggingSideThreadId?: string | null;
}) {
  const shortcuts = useApp((state) => state.settings.shortcuts);
  const guard = useApp((state) => state.guard);
  const guardEnabled = useApp((state) => state.guardEnabled === true);
  const leaseRemaining = useLeaseRemaining(guard, fullscreen && guardEnabled && !isAcp(tab.harness));
  const rightPanel = useApp((state) => state.rightPanels[tab.id]);
  const sideChat = useApp((state) => state.sideChats[tab.id]);
  const rightPanelWidth = useApp((state) => state.workspace.rightPanelWidth);
  const sessionAliases = useApp((state) => state.workspace.sessionAliases);

  const {
    toggleRightPanel,
    chooseLauncherEntry,
    selectRightTab,
    closeRightTab,
    setRightPanelFullscreen,
    toggleRightPanelFullscreen,
    selectFullscreenMain,
    selectSubagentInWorkbench,
    setRightPanelWidth,
  } = useApp.getState();

  const allowSideChat = hasCapability(tab.harness, "chat.side");
  const allowSubagents =
    hasCapability(tab.harness, "chat.subagents") ||
    Object.keys(tab.chat.subagents ?? {}).length > 0;

  const panelRef = useRef<HTMLElement>(null);
  const cancelResize = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => {
    cancelResize.current?.();
    cancelResize.current = null;
  }, [tab.id, fullscreen, paneWidth]);

  const tabs = rightPanel?.tabs ?? [];
  const activeTab =
    tabs.find((item) => item.id === rightPanel?.activeId) ?? tabs[0] ?? null;
  const fullscreenMainActive = Boolean(fullscreen && rightPanel?.fullscreenMainActive);
  const showingMainChat = Boolean(fullscreenMainActive && mainChatSlot);
  const firstPrompt = tab.chat.items.find((item) => item.kind === "user");
  const sessionKey = tab.chat.sessionId ?? tab.id;
  const alias = sessionAliases[sessionKey];
  const rawMainTitle =
    alias ??
    tab.title ??
    (firstPrompt?.kind === "user" && firstPrompt.text ? firstPrompt.text.slice(0, 40) : "");
  const mainTitle =
    alias !== undefined ? alias : !rawMainTitle || rawMainTitle === "新会话" ? msg("新会话") : rawMainTitle;
  const mainRunning =
    tab.chat.status === "running" ||
    tab.chat.status === "starting" ||
    (tab.injectedPrompts?.length ?? 0) > 0;
  const mainPending = tab.chat.pending.length > 0;

  const statusDot = (pending: boolean, running: boolean) => pending ? (
    <span className="size-1.5 shrink-0 rounded-full bg-warn" aria-label={msg("待确认")} />
  ) : running ? <span className="pulse-dot shrink-0 bg-blue" aria-label={msg("运行中")} /> : null;
  const stripTabs: StripTab[] = tabs.map((rt) => {
    const thread = rt.kind === "side_chat" && sideChat?.threads.find((t) => t.id === rt.threadId);
    const running = rt.kind === "subagents"
      ? Object.values(tab.chat.subagents ?? {}).some((item) => item.status === "running")
      : !!thread && (
          thread.chat.status === "running" ||
          thread.chat.status === "starting" ||
          (thread.injectedPrompts?.length ?? 0) > 0
        );
    return {
      id: rt.id,
      label: displayRightTabTitle(rt),
      icon: tabIcon(rt.kind),
      status: statusDot(!!thread && thread.chat.pending.length > 0, running),
      onSelect: () => selectRightTab(rt.id, tab.id),
      onClose: () => closeRightTab(rt.id, tab.id),
    };
  });
  if (fullscreen) {
    stripTabs.unshift({
      id: MAIN_CHAT_TAB,
      label: mainTitle,
      title: autoFullscreen ? msg("主会话 · {title}", { title: mainTitle }) : msg("主会话 · {title}（双击退出全屏）", { title: mainTitle }),
      icon: tabIcon("side_chat"),
      status: statusDot(mainPending, mainRunning),
      onSelect: () => selectFullscreenMain(tab.id, autoFullscreen),
    });
  }

  const requestFilesFullscreen = getFilesRequestFullscreen(tab.id);

  const handleHeaderDoubleClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (autoFullscreen || target?.closest("button")) return;
    toggleRightPanelFullscreen(tab.id);
  };

  const handleResizeMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    if (fullscreen || event.button !== 0 || !panelRef.current) return;
    cancelResize.current?.();
    cancelResize.current = startRightPanelResize(
      event,
      panelRef.current,
      Math.max(RIGHT_PANEL_MIN, paneWidth ?? maxWidth + SPLIT_MAIN_MIN),
      setRightPanelWidth,
      () => setRightPanelFullscreen(true, tab.id),
    );
  };

  const restingWidth = Math.max(RIGHT_PANEL_MIN, Math.min(maxWidth, width ?? rightPanelWidth));

  return (
    <aside
      ref={panelRef}
      aria-label={msg("右侧工作台")}
      style={
        fullscreen
          ? undefined
          : {
              "--workbench-width": `${restingWidth}px`,
              minWidth: RIGHT_PANEL_MIN,
            } as CSSProperties
      }
      className={
        fullscreen
          ? "helm-sheet relative flex h-full min-h-0 min-w-0 flex-1 flex-col"
          : "helm-sheet group/workbench relative flex h-full min-h-0 w-(--workbench-width) shrink-0 flex-col transition-[width] duration-150 ease-out data-resizing:transition-none motion-reduce:transition-none"
      }
    >
      {!fullscreen && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={msg("调整右侧工作台宽度")}
          title={msg("拖动调整宽度，向左拉至边缘或双击进入全屏")}
          onMouseDown={handleResizeMouseDown}
          onDoubleClick={() => toggleRightPanelFullscreen(tab.id)}
          className="absolute inset-y-2 -left-[10px] z-20 flex w-3 cursor-col-resize items-center justify-center"
        >
          <div className="h-8 w-[3px] rounded-full bg-transparent opacity-0 transition-[opacity,height,width,background-color] duration-150 ease-out motion-reduce:transition-none group-data-resizing/workbench:opacity-100 group-data-[resizing=split]/workbench:h-10 group-data-[resizing=split]/workbench:bg-ink/25 group-data-[resizing=fullscreen]/workbench:h-16 group-data-[resizing=fullscreen]/workbench:w-1 group-data-[resizing=fullscreen]/workbench:bg-blue" />
        </div>
      )}

      <div className="helm-sheet-clip flex min-h-0 flex-1 flex-col overflow-hidden rounded-[inherit] [corner-shape:inherit]">
      {/* Top Bar */}
      <div
        onDoubleClick={handleHeaderDoubleClick}
        className="workbench-tabs relative flex h-12 shrink-0 items-center gap-1.5 border-b border-line px-3"
      >

        <div className="flex min-w-0 flex-1 items-center gap-1">
          <TabStrip
            key={tab.id}
            label={msg("右侧工作台标签")}
            tabs={stripTabs}
            activeId={fullscreenMainActive ? MAIN_CHAT_TAB : activeTab?.id}
            onMove={(id, over) => useApp.getState().moveRightTab(tab.id, id, over)}
            pinFirstTab={fullscreen}
          />
          <WorkbenchAddMenu
            tabId={tab.id}
            allowSideChat={allowSideChat}
            allowSubagents={allowSubagents}
            onChoose={(kind) => chooseLauncherEntry(kind, tab.id)}
          />
        </div>

        {/* Right Controls */}
        {fullscreen ? (
          <div className="flex min-w-0 max-w-[60%] shrink-0 items-center gap-2">
            {isAcp(tab.harness) ? <span className="min-w-0 truncate px-2 py-0.5 text-ui-xs text-muted">{harnessLabel(tab.harness)} {tab.chat.acp?.agentVersion ?? ""}</span>
              : guardEnabled ? <GuardPill guard={guard} leaseRemaining={leaseRemaining} /> : null}
            <button
              type="button"
              onClick={() => autoFullscreen ? toggleRightPanel(tab.id) : setRightPanelFullscreen(false, tab.id)}
              title={autoFullscreen ? msg("收起右侧工作台 ({shortcut})", { shortcut: shortcutLabel("workbench", shortcuts) }) : msg("退出全屏视图（也可双击标签栏切换）")}
              aria-label={autoFullscreen ? msg("收起工作台") : msg("退出全屏")}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              {autoFullscreen ? <IconPanelRight size={15} /> : <IconMinimize size={14} />}
            </button>
          </div>
        ) : (
          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              onClick={() => toggleRightPanelFullscreen(tab.id)}
              title={msg("全屏视图（也可双击标签栏切换）")}
              aria-label={msg("全屏视图")}
              className="flex h-7 w-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconMaximize size={14} />
            </button>
            <button
              type="button"
              onClick={() => toggleRightPanel(tab.id)}
              title={msg("收起右侧工作台 ({shortcut})", { shortcut: shortcutLabel("workbench", shortcuts) })}
              aria-label={msg("收起右侧工作台")}
              className="flex h-7 w-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconPanelRight size={15} />
            </button>
          </div>
        )}

        {fullscreen && guardEnabled && !isAcp(tab.harness) && <LeaseLine guard={guard} leaseRemaining={leaseRemaining} />}
      </div>

      {/* Body */}
      {showingMainChat ? (
        mainChatSlot
      ) : activeTab?.kind === "terminal" ? (
        <Suspense fallback={null}>
          <TerminalPane mainId={tab.id} tabId={activeTab.id} cwd={tab.cwd} />
        </Suspense>
      ) : activeTab?.kind === "launcher" ? (
        <LauncherView
          tabId={tab.id}
          cwd={tab.cwd}
          allowSideChat={allowSideChat}
          allowSubagents={allowSubagents}
          launcherTabId={activeTab.id}
          fullscreen={fullscreen}
          onChoose={(kind) => chooseLauncherEntry(kind, tab.id, activeTab.id)}
          onOpenFile={(path, line, endLine) => {
            void useApp.getState().openFileInWorkbench(path, {
              tabId: tab.id,
              knownRelative: true,
              launcherTabId: activeTab.id,
              ...(line !== undefined ? { line } : {}),
              ...(endLine !== undefined ? { endLine } : {}),
            });
          }}
          onCancel={() => closeRightTab(activeTab.id, tab.id)}
          onToggleFullscreen={() => {
            if (!autoFullscreen) toggleRightPanelFullscreen(tab.id);
          }}
        />
      ) : !activeTab ? (
        <SideChatView
          tab={tab}
          threadId={undefined}
          fullscreen={fullscreen}
          autoFullscreen={autoFullscreen}
        />
      ) : null}
      {tabs.map((rt) => {
        const visible = !showingMainChat && activeTab?.id === rt.id;
        const instanceKey = `${tab.id}:${rt.id}`;
        const mode = visible ? "visible" : "hidden";

        switch (rt.kind) {
          case "review":
            return (
              <Activity key={instanceKey} mode={mode}>
                <ReviewPane
                  tab={tab}
                  fullscreen={fullscreen}
                  onRequestFullscreen={() => setRightPanelFullscreen(true, tab.id)}
                />
              </Activity>
            );
          case "subagents":
            return (
              <Activity key={instanceKey} mode={mode}>
                {tab.harness === "antigravity" ? (
                  <SwarmPanel
                    tab={tab}
                    selectedSubagentId={rt.subagentId ?? null}
                    onSelectSubagent={(id) => selectSubagentInWorkbench(tab.id, id)}
                  />
                ) : (
                  <SubagentsPane
                    tab={tab}
                    selectedSubagentId={rt.subagentId ?? null}
                    onSelectSubagent={(id) => selectSubagentInWorkbench(tab.id, id)}
                  />
                )}
              </Activity>
            );
          case "tasks":
            return (
              <Activity key={instanceKey} mode={mode}>
                <BackgroundTasksPane
                  tab={tab}
                  taskId={rt.shellTask?.id}
                  threadId={rt.shellTask?.threadId}
                />
              </Activity>
            );
          case "side_chat":
            return (
              <Activity key={instanceKey} mode={mode}>
                <SideChatView
                  tab={tab}
                  threadId={rt.threadId}
                  fullscreen={fullscreen}
                  autoFullscreen={autoFullscreen}
                  draggingOver={Boolean(draggingSideThreadId && draggingSideThreadId === rt.threadId)}
                />
              </Activity>
            );
          case "files":
            return (
              <div
                key={instanceKey}
                hidden={!visible}
                className={visible ? "flex min-h-0 flex-1 flex-col" : "hidden"}
              >
                <FilesPane
                  tab={tab}
                  workbenchTabId={rt.id}
                  fileTabs={rt.fileTabs}
                  fileRevealRequest={rt.fileRevealRequest}
                  active={visible}
                  fullscreen={fullscreen}
                  onRequestFullscreen={requestFilesFullscreen}
                />
              </div>
            );
          case "terminal":
          case "launcher":
          default:
            return null;
        }
      })}
      </div>
    </aside>
  );
}

function LauncherView({
  tabId,
  cwd,
  allowSideChat,
  allowSubagents,
  launcherTabId,
  fullscreen,
  onChoose,
  onOpenFile,
  onCancel,
  onToggleFullscreen,
}: {
  tabId: string;
  cwd: string;
  allowSideChat: boolean;
  allowSubagents: boolean;
  launcherTabId: string;
  fullscreen: boolean;
  onChoose: (kind: LauncherKind) => void;
  onOpenFile: (path: string, line?: number, endLine?: number) => void;
  onCancel: () => void;
  onToggleFullscreen: () => void;
}) {
  const lang = useUiLanguage();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<WorkspaceFileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [composing, setComposing] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchSeqRef = useRef(0);
  const imeGuard = useImeGuard();

  const hasWorkspace = cwd.trim().length > 0;
  const parsedQuery = useMemo(() => parseLauncherFileQuery(query), [query]);
  const searchTerm = parsedQuery.query;
  const isSearching = hasWorkspace && searchTerm.length > 0;

  const entries = useMemo(
    () =>
      getLauncherEntries().filter((entry) => {
        if (entry.kind === "side_chat" && !allowSideChat) return false;
        if (entry.kind === "subagents" && !allowSubagents) return false;
        return true;
      }),
    [allowSideChat, allowSubagents, lang],
  );

  const itemCount = isSearching ? results.length : entries.length;

  useEffect(() => {
    searchSeqRef.current += 1;
    setQuery("");
    setResults([]);
    setLoading(false);
    setError(null);
    setSelectedIndex(0);
    setComposing(false);
    inputRef.current?.focus();
  }, [tabId, launcherTabId, cwd]);

  useEffect(() => {
    const seq = ++searchSeqRef.current;
    setResults([]);
    setSelectedIndex(0);
    setError(null);
    if (!hasWorkspace || !searchTerm) {
      setLoading(false);
      return;
    }
    if (composing) {
      setLoading(true);
      return;
    }
    if (!bridge?.searchWorkspaceFiles) {
      setLoading(false);
      return;
    }
    setLoading(true);
    const timer = setTimeout(() => {
      bridge
        .searchWorkspaceFiles(cwd, searchTerm, shouldIncludeHiddenFiles(searchTerm))
        .then((found) => {
          if (searchSeqRef.current !== seq) return;
          setResults(found.filter((entry) => !entry.isDir));
          setLoading(false);
        })
        .catch((err: unknown) => {
          if (searchSeqRef.current !== seq) return;
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        });
    }, LAUNCHER_SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [cwd, hasWorkspace, searchTerm, composing]);

  useEffect(() => {
    if (selectedIndex >= itemCount) {
      setSelectedIndex(Math.max(0, itemCount - 1));
    }
  }, [itemCount, selectedIndex]);

  useEffect(() => {
    if (!isSearching) return;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-index="${selectedIndex}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [isSearching, selectedIndex, results]);

  const openResult = (entry: WorkspaceFileEntry | undefined) => {
    if (!entry) return;
    onOpenFile(entry.path, parsedQuery.line, parsedQuery.endLine);
  };

  const handleBlankDoubleClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest("input, button, [role='option']")) return;
    onToggleFullscreen();
  };

  return (
    <div
      onDoubleClick={handleBlankDoubleClick}
      className="workbench-launcher flex min-h-0 flex-1 flex-col items-center overflow-hidden px-6 py-6"
    >
      <div
        className={`my-auto flex w-full flex-col ${
          fullscreen
            ? "h-[min(520px,100%)] max-w-[540px]"
            : "h-[min(420px,100%)] max-w-[460px]"
        }`}
      >
        {hasWorkspace && (
          <div className="flex h-11 shrink-0 items-center gap-2.5 rounded-[10px] border border-line bg-surface px-3.5 transition-colors focus-within:border-line-strong">
            <IconSearch size={16} className="shrink-0 text-muted" />
            <input
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              autoComplete="off"
              ref={inputRef}
              type="text"
              autoFocus
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setSelectedIndex(0);
              }}
              onCompositionStart={() => {
                imeGuard.onCompositionStart();
                setComposing(true);
              }}
              onCompositionEnd={() => {
                imeGuard.onCompositionEnd();
                setComposing(false);
              }}
              onKeyDown={(event) => {
                if (imeGuard.isImeEvent(event)) return;
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  if (itemCount > 0) {
                    setSelectedIndex((prev) => (prev + 1) % itemCount);
                  }
                } else if (event.key === "ArrowUp") {
                  event.preventDefault();
                  if (itemCount > 0) {
                    setSelectedIndex((prev) => (prev - 1 + itemCount) % itemCount);
                  }
                } else if (event.key === "Enter") {
                  event.preventDefault();
                  if (isSearching) {
                    if (!loading && !composing) {
                      openResult(results[selectedIndex] ?? results[0]);
                    }
                  } else {
                    const target = entries[selectedIndex] ?? entries[0];
                    if (target) onChoose(target.kind);
                  }
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  if (query) {
                    setQuery("");
                    setSelectedIndex(0);
                  } else {
                    onCancel();
                  }
                }
              }}
              placeholder={msg("搜索工作区文件…")}
              aria-label={msg("搜索文件")}
              className="surface-label min-w-0 flex-1 bg-transparent text-ink outline-none placeholder:text-subtle"
            />
            {query && (
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  setSelectedIndex(0);
                  inputRef.current?.focus();
                }}
                title={msg("清空搜索")}
                aria-label={msg("清空搜索")}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                <IconX size={13} />
              </button>
            )}
          </div>
        )}

        <div
          ref={listRef}
          className={`relative isolate flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto ${hasWorkspace ? "mt-3" : ""}`}
          role="listbox"
          aria-label={isSearching ? msg("文件搜索结果") : msg("新建工作台标签选项")}
        >
          <HoverHighlight />
          {isSearching ? (
            loading || composing ? (
              <div className="surface-meta flex items-center justify-center gap-2 px-3 py-8 text-muted">
                <span className="spinner !h-3.5 !w-3.5" />
                <span>{msg("正在搜索文件…")}</span>
              </div>
            ) : error ? (
              <div className="surface-meta px-3 py-6 text-center text-danger">
                {msg("搜索失败：{error}", { error })}
              </div>
            ) : results.length === 0 ? (
              <div className="surface-meta px-3 py-8 text-center text-muted">
                {msg("未找到匹配的文件")}
              </div>
            ) : (
              results.map((entry, idx) => {
                const active = idx === selectedIndex;
                const formatted = formatDisplayPath(entry.path);
                return (
                  <button
                    key={entry.path}
                    type="button"
                    role="option"
                    aria-selected={active}
                    data-index={idx}
                    title={entry.path}
                    onMouseEnter={() => setSelectedIndex(idx)}
                    onClick={() => openResult(entry)}
                    className={`menu-option flex w-full shrink-0 items-center gap-3 rounded-[10px] px-3.5 py-2.5 text-left transition-colors ${
                      active ? "bg-hover/65 text-ink" : "text-ink"
                    } ${entry.isHidden ? "opacity-80" : ""}`}
                  >
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center">
                      <FileTypeBadge fileName={entry.name} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="surface-label block truncate text-ink">
                        {formatted.fileName}
                      </span>
                      {formatted.compactDir && (
                        <span className="surface-meta mt-0.5 block truncate font-mono text-subtle">
                          {formatted.compactDir}
                        </span>
                      )}
                    </span>
                    {active && <IconChevronRight size={15} className="shrink-0 text-muted" />}
                  </button>
                );
              })
            )
          ) : (
            entries.map((entry, idx) => {
              const active = idx === selectedIndex;
              return (
                <button
                  key={entry.kind}
                  type="button"
                  role="option"
                  aria-selected={active}
                  onMouseEnter={() => setSelectedIndex(idx)}
                  onClick={() => onChoose(entry.kind)}
                  className={`menu-option flex w-full shrink-0 items-center gap-3.5 rounded-[10px] px-3.5 py-3 text-left transition-colors ${
                    active ? "bg-hover/65 text-ink" : "text-ink"
                  }`}
                >
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center text-muted">
                    {entry.kind === "review" ? (
                      <IconGitGraph size={18} />
                    ) : entry.kind === "files" ? (
                      <IconFile size={18} />
                    ) : entry.kind === "subagents" ? (
                      <IconSubagent size={18} />
                    ) : entry.kind === "terminal" ? (
                      <IconTerminal size={18} />
                    ) : (
                      <IconSideChat size={18} />
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="surface-label block text-ink">
                      {entry.title}
                    </span>
                    <span className="surface-meta mt-0.5 block text-muted">
                      {entry.subtitle}
                    </span>
                  </span>
                  {active && <IconChevronRight size={15} className="shrink-0 text-muted" />}
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
