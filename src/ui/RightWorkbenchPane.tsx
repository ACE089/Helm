import { hasCapability } from "../harness";
import { Activity, lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useApp, type LauncherKind, type RightWorkbenchTab, type TabState } from "../app-store";
import { harnessLabel, isAcp } from "../harness";
import { GuardPill, LeaseLine, useLeaseRemaining } from "./GuardPill";
import { isImeComposing } from "./ime";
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
import { startColumnDrag } from "./column-drag";
import {
  evaluateRightPanelDrag,
  resolveRightPanelDragEnd,
  RIGHT_PANEL_MIN,
  SPLIT_MAIN_MIN,
} from "./right-panel-resize";
import { clampPopoverPosition } from "./quote-menu-position";
import { msg, useUiLanguage } from "../locale";

const TerminalPane = lazy(() => import("./TerminalPane"));

interface LauncherEntry {
  kind: LauncherKind;
  title: string;
  subtitle: string;
  keywords: string;
}

function getLauncherEntries(): LauncherEntry[] {
  return [
    {
      kind: "review",
      title: "Git",
      subtitle: msg("管理分支、提交与推送，查看工作区和会话改动"),
      keywords: "改动 review git diff changes 代码 审查 多仓库",
    },
    {
      kind: "files",
      title: msg("查看文件"),
      subtitle: msg("浏览工作区目录树、搜索并预览文件内容"),
      keywords: "查看文件 files explorer tree 目录 文件 浏览 搜索 预览",
    },
    {
      kind: "side_chat",
      title: msg("侧边聊天"),
      subtitle: msg("在不打断主对话的情况下开启独立 /btw 对话"),
      keywords: "侧边聊天 side chat btw 提问 副对话",
    },
    {
      kind: "subagents",
      title: msg("子智能体"),
      subtitle: msg("查看当前会话中活跃与已结束的子智能体及完整对话"),
      keywords: "子智能体 子代理 subagent agent 协作 后台任务",
    },
    {
      kind: "terminal",
      title: msg("终端"),
      subtitle: msg("在当前工作区运行命令和交互式程序"),
      keywords: "终端 terminal shell zsh bash 命令行 控制台",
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
      {open &&
        pos &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label={msg("新建工作台标签选项")}
            style={{ top: pos.top, left: pos.left }}
            onContextMenu={(event) => event.preventDefault()}
            className="popover-panel fixed z-50 flex min-w-[176px] w-max max-w-[calc(100vw-16px)] flex-col gap-0.5 p-1"
          >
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
                  className={`flex w-full items-center gap-2.5 whitespace-nowrap rounded-[8px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors ${
                    active ? "bg-hover" : "hover:bg-hover"
                  }`}
                >
                  {menuIcon(entry.kind)}
                  <span className="font-medium">{entry.title}</span>
                </button>
              );
            })}
          </div>,
          document.body,
        )}
    </>
  );
}

function displayRightTabTitle(rt: RightWorkbenchTab): string {
  if (rt.kind === "review") return "Git";
  if (rt.kind === "files" && rt.title === "查看文件") return msg("查看文件");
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
}: {
  tab: TabState;
  fullscreen?: boolean;
  mainChatSlot?: ReactNode;
  width?: number;
  maxWidth?: number;
  paneWidth?: number;
  autoFullscreen?: boolean;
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

  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const [approachingFullscreen, setApproachingFullscreen] = useState(false);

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
  const mainRunning = tab.chat.status === "running" || tab.chat.status === "starting";
  const mainPending = tab.chat.pending.length > 0;

  const activeTabRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    activeTabRef.current?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
  }, [activeTab?.id, fullscreenMainActive]);

  const handleHeaderDoubleClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (autoFullscreen || target?.closest("button")) return;
    toggleRightPanelFullscreen(tab.id);
  };

  const handleResizeMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    if (fullscreen) return;
    const totalPaneWidth = Math.max(
      RIGHT_PANEL_MIN,
      paneWidth ?? maxWidth + SPLIT_MAIN_MIN,
    );
    const startWidth = Math.max(
      RIGHT_PANEL_MIN,
      Math.min(width ?? rightPanelWidth, maxWidth),
    );
    startColumnDrag(event, {
      startWidth,
      direction: -1,
      min: RIGHT_PANEL_MIN,
      max: totalPaneWidth,
      onChange: (_clamped, _overshoot, rawWidth) => {
        const snap = evaluateRightPanelDrag(rawWidth, totalPaneWidth);
        if (snap.triggerFullscreen) {
          setDragWidth(null);
          setApproachingFullscreen(false);
          setRightPanelFullscreen(true, tab.id);
          return false;
        }
        setDragWidth(snap.width);
        setApproachingFullscreen(snap.approachingFullscreen);
      },
      onEnd: (_clamped, _overshoot, moved, rawWidth) => {
        setDragWidth(null);
        setApproachingFullscreen(false);
        if (!moved) return;
        const resolved = resolveRightPanelDragEnd(rawWidth, totalPaneWidth);
        if (resolved.enterFullscreen) {
          setRightPanelFullscreen(true, tab.id);
        } else {
          setRightPanelWidth(resolved.width);
        }
      },
    });
  };

  const isDragging = dragWidth !== null;
  const restingWidth = Math.max(RIGHT_PANEL_MIN, Math.min(maxWidth, width ?? rightPanelWidth));
  const effectiveWidth = dragWidth ?? restingWidth;

  return (
    <aside
      aria-label={msg("右侧工作台")}
      style={
        fullscreen
          ? undefined
          : {
              width: `${effectiveWidth}px`,
              minWidth: `${RIGHT_PANEL_MIN}px`,
            }
      }
      className={
        fullscreen
          ? "helm-sheet relative flex h-full min-h-0 min-w-0 flex-1 flex-col"
          : `helm-sheet relative flex h-full min-h-0 shrink-0 flex-col ${
              isDragging ? "transition-none" : "transition-[width] duration-150 ease-out"
            }`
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
          className="group absolute inset-y-2 -left-[10px] z-20 flex w-3 cursor-col-resize items-center justify-center"
        >
          <div
            className={`h-full rounded-full transition-colors ${
              approachingFullscreen
                ? "w-0.5 bg-blue"
                : isDragging
                  ? "w-0.5 bg-blue/70"
                  : "w-px bg-transparent group-hover:bg-line-strong"
            }`}
          />
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[12px]">
      {/* Top Bar */}
      <div
        onDoubleClick={handleHeaderDoubleClick}
        className="workbench-tabs relative flex h-12 shrink-0 items-center gap-1.5 border-b border-line px-3"
      >

        {/* Multi-tab Strip */}
        <div
          role="tablist"
          aria-label={msg("右侧工作台标签")}
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
        >
          {fullscreen && (
            <>
              <div
                role="tab"
                tabIndex={0}
                aria-selected={fullscreenMainActive}
                onClick={() => selectFullscreenMain(tab.id, autoFullscreen)}
                onKeyDown={(event) => {
                  if (isImeComposing(event)) return;
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    selectFullscreenMain(tab.id, autoFullscreen);
                  }
                }}
                title={autoFullscreen ? msg("主会话 · {title}", { title: mainTitle }) : msg("主会话 · {title}（双击退出全屏）", { title: mainTitle })}
                className={`flex shrink-0 cursor-pointer items-center gap-1.5 text-ui-sm rounded-[8px] px-2.5 py-1 transition-colors ${
                  fullscreenMainActive
                    ? "bg-active font-medium text-ink-strong"
                    : "text-muted hover:bg-hover hover:text-ink"
                }`}
              >
                <IconSideChat size={13} className="shrink-0 opacity-80" />
                <span className="max-w-[160px] truncate">{mainTitle}</span>
                {mainPending ? (
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" aria-label={msg("待确认")} />
                ) : mainRunning ? (
                  <span className="pulse-dot shrink-0 bg-blue" aria-label={msg("运行中")} />
                ) : null}
              </div>
              <div className="mx-0.5 h-4 w-px shrink-0 bg-line/80" aria-hidden="true" />
            </>
          )}

          {tabs.map((rt) => {
            const isActive = !fullscreenMainActive && rt.id === activeTab?.id;
            const thread =
              rt.kind === "side_chat" && rt.threadId
                ? sideChat?.threads.find((t) => t.id === rt.threadId)
                : undefined;
            const threadPending = (thread?.chat.pending.length ?? 0) > 0;
            const threadRunning =
              thread?.chat.status === "running" || thread?.chat.status === "starting";
            const subagentsRunning =
              rt.kind === "subagents" &&
              Object.values(tab.chat.subagents ?? {}).some((item) => item.status === "running");
            const rtTitle = displayRightTabTitle(rt);

            return (
              <div
                key={rt.id}
                ref={isActive ? activeTabRef : undefined}
                role="tab"
                tabIndex={0}
                aria-selected={isActive}
                onClick={() => selectRightTab(rt.id, tab.id)}
                onMouseDown={(event) => {
                  if (event.button === 1) {
                    event.preventDefault();
                    closeRightTab(rt.id, tab.id);
                  }
                }}
                onKeyDown={(event) => {
                  if (isImeComposing(event)) return;
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    selectRightTab(rt.id, tab.id);
                  }
                }}
                title={rt.fileRevealRequest?.path ?? rtTitle}
                className={`group flex shrink-0 cursor-pointer items-center gap-1.5 text-ui-sm rounded-[8px] px-2.5 py-1 transition-colors ${
                  isActive
                    ? "bg-active font-medium text-ink-strong"
                    : "text-muted hover:bg-hover hover:text-ink"
                }`}
              >
                {tabIcon(rt.kind)}
                <span className="max-w-[140px] truncate">{rtTitle}</span>
                {threadPending ? (
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" aria-label={msg("待确认")} />
                ) : (threadRunning || subagentsRunning) ? (
                  <span className="pulse-dot shrink-0 bg-blue" aria-label={msg("运行中")} />
                ) : null}
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    closeRightTab(rt.id, tab.id);
                  }}
                  onDoubleClick={(event) => event.stopPropagation()}
                  title={msg("关闭标签")}
                  aria-label={msg("关闭 {title}", { title: rtTitle })}
                  className={`flex h-4 w-4 shrink-0 items-center justify-center rounded text-muted transition-colors hover:bg-hover hover:text-ink ${
                    isActive ? "opacity-75 hover:opacity-100" : "opacity-0 group-hover:opacity-100"
                  }`}
                >
                  <IconX size={12} />
                </button>
              </div>
            );
          })}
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
          allowSideChat={allowSideChat}
          allowSubagents={allowSubagents}
          launcherTabId={activeTab.id}
          fullscreen={fullscreen}
          onChoose={(kind) => chooseLauncherEntry(kind, tab.id, activeTab.id)}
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
                  fileRevealRequest={rt.fileRevealRequest}
                  active={visible}
                  fullscreen={fullscreen}
                  onRequestFullscreen={() => setRightPanelFullscreen(true, tab.id)}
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
  allowSideChat,
  allowSubagents,
  launcherTabId,
  fullscreen,
  onChoose,
  onCancel,
  onToggleFullscreen,
}: {
  tabId: string;
  allowSideChat: boolean;
  allowSubagents: boolean;
  launcherTabId: string;
  fullscreen: boolean;
  onChoose: (kind: LauncherKind) => void;
  onCancel: () => void;
  onToggleFullscreen: () => void;
}) {
  const lang = useUiLanguage();
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setQuery("");
    setSelectedIndex(0);
    inputRef.current?.focus();
  }, [tabId, launcherTabId]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const entries = getLauncherEntries().filter((entry) => {
      if (entry.kind === "side_chat" && !allowSideChat) return false;
      if (entry.kind === "subagents" && !allowSubagents) return false;
      return true;
    });
    if (!q) return entries;
    return entries.filter(
      (entry) =>
        entry.title.toLowerCase().includes(q) ||
        entry.subtitle.toLowerCase().includes(q) ||
        entry.keywords.toLowerCase().includes(q),
    );
  }, [query, allowSideChat, allowSubagents, lang]);

  useEffect(() => {
    if (selectedIndex >= filtered.length) {
      setSelectedIndex(Math.max(0, filtered.length - 1));
    }
  }, [filtered.length, selectedIndex]);

  const handleBlankDoubleClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest("input, button, [role='option']")) return;
    onToggleFullscreen();
  };

  return (
    <div
      onDoubleClick={handleBlankDoubleClick}
      className="workbench-launcher flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-6 py-6"
    >
      <div className={`my-auto w-full ${fullscreen ? "max-w-[540px]" : "max-w-[460px]"}`}>
        <div className="flex h-11 items-center gap-2.5 rounded-[10px] border border-line bg-surface px-3.5 transition-colors focus-within:border-line-strong">
          <IconSearch size={16} className="shrink-0 text-muted" />
          <input
            ref={inputRef}
            type="text"
            autoFocus
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setSelectedIndex(0);
            }}
            onKeyDown={(event) => {
              if (isImeComposing(event)) return;
              if (event.key === "ArrowDown") {
                event.preventDefault();
                if (filtered.length > 0) {
                  setSelectedIndex((prev) => (prev + 1) % filtered.length);
                }
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                if (filtered.length > 0) {
                  setSelectedIndex((prev) => (prev - 1 + filtered.length) % filtered.length);
                }
              } else if (event.key === "Enter") {
                event.preventDefault();
                const target = filtered[selectedIndex] ?? filtered[0];
                if (target) onChoose(target.kind);
              } else if (event.key === "Escape") {
                event.preventDefault();
                onCancel();
              }
            }}
            placeholder={msg("搜索功能或打开新标签…")}
            className="surface-label w-full bg-transparent text-ink outline-none placeholder:text-subtle"
          />
        </div>

        <div className="mt-3 flex flex-col gap-0.5" role="listbox" aria-label={msg("新建工作台标签选项")}>
          {filtered.length === 0 ? (
            <div className="surface-meta px-3 py-4 text-center text-muted">
              {msg("未找到匹配的工作台功能")}
            </div>
          ) : (
            filtered.map((entry, idx) => {
              const active = idx === selectedIndex;
              return (
                <button
                  key={entry.kind}
                  type="button"
                  role="option"
                  aria-selected={active}
                  onMouseEnter={() => setSelectedIndex(idx)}
                  onClick={() => onChoose(entry.kind)}
                  className={`flex w-full items-center gap-3.5 rounded-[10px] px-3.5 py-3 text-left transition-colors ${
                    active ? "bg-hover text-ink" : "text-ink hover:bg-hover/60"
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
