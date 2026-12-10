import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { useApp, type RightWorkbenchTab, type TabState } from "../app-store";
import { harnessLabel, isAcp } from "../harness";
import { GuardPill, LeaseLine, useLeaseRemaining } from "./GuardPill";
import { isImeComposing } from "./ime";
import {
  IconCornerUpLeft,
  IconFile,
  IconFileDiff,
  IconMaximize,
  IconMinimize,
  IconPanelRight,
  IconPlus,
  IconSearch,
  IconSideChat,
  IconSidebar,
  IconSparkles,
  IconX,
} from "./Icons";
import { FilesPane } from "./FilesPane";
import { ReviewPane } from "./ReviewPane";
import { SideChatView } from "./SideChatPane";
import { shortcutLabel } from "./shortcuts";
import { startColumnDrag } from "./column-drag";
import {
  evaluateRightPanelDrag,
  resolveRightPanelDragEnd,
  RIGHT_PANEL_MIN,
  SPLIT_MAIN_MIN,
} from "./right-panel-resize";

interface LauncherEntry {
  kind: "review" | "files" | "side_chat";
  title: string;
  subtitle: string;
  keywords: string;
}

const LAUNCHER_ENTRIES: LauncherEntry[] = [
  {
    kind: "review",
    title: "改动 / Review",
    subtitle: "查看多仓库 Git 状态与逐行 Diff，或本会话文件改动",
    keywords: "改动 review git diff changes 代码 审查 多仓库",
  },
  {
    kind: "files",
    title: "查看文件",
    subtitle: "浏览工作区目录树、搜索并预览文件内容",
    keywords: "查看文件 files explorer tree 目录 文件 浏览 搜索 预览",
  },
  {
    kind: "side_chat",
    title: "侧边聊天",
    subtitle: "在不打断主对话的情况下开启独立 /btw 对话",
    keywords: "侧边聊天 side chat btw 提问 副对话",
  },
];

function tabIcon(kind: RightWorkbenchTab["kind"]) {
  switch (kind) {
    case "review":
      return <IconFileDiff size={13} className="shrink-0 opacity-80" />;
    case "files":
      return <IconFile size={13} className="shrink-0 opacity-80" />;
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
  const guard = useApp((state) => state.guard);
  const leaseRemaining = useLeaseRemaining(guard);
  const rightPanel = useApp((state) => state.rightPanels[tab.id]);
  const sideChat = useApp((state) => state.sideChats[tab.id]);
  const rightPanelWidth = useApp((state) => state.workspace.rightPanelWidth);
  const sidebarCollapsed = useApp((state) => state.workspace.sidebarCollapsed);
  const sessionAliases = useApp((state) => state.workspace.sessionAliases);
  const readingBookmark = useApp((state) => state.readingBookmark);

  const {
    toggleRightPanel,
    openRightLauncher,
    chooseLauncherEntry,
    selectRightTab,
    closeRightTab,
    setRightPanelFullscreen,
    toggleRightPanelFullscreen,
    selectFullscreenMain,
    setRightPanelWidth,
    toggleSidebarCollapsed,
    returnToReadingPosition,
  } = useApp.getState();

  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const [approachingFullscreen, setApproachingFullscreen] = useState(false);

  const tabs = rightPanel?.tabs ?? [];
  const activeTab =
    tabs.find((item) => item.id === rightPanel?.activeId) ?? tabs[0] ?? null;
  const fullscreenMainActive = Boolean(fullscreen && rightPanel?.fullscreenMainActive);
  const showReturnBookmark =
    Boolean(readingBookmark) &&
    (!fullscreenMainActive || readingBookmark?.tabId !== tab.id);

  const firstPrompt = tab.chat.items.find((item) => item.kind === "user");
  const sessionKey = tab.chat.sessionId ?? tab.id;
  const mainTitle =
    sessionAliases[sessionKey] ??
    tab.title ??
    (firstPrompt?.kind === "user" && firstPrompt.text ? firstPrompt.text.slice(0, 40) : "新会话");
  const mainRunning = tab.chat.status === "running" || tab.chat.status === "starting";
  const mainPending = tab.chat.pending.length > 0;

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
      aria-label="右侧工作台"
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
          ? "relative flex h-full min-h-0 min-w-0 flex-1 flex-col bg-canvas"
          : `relative flex h-full min-h-0 shrink-0 flex-col border-l border-line bg-canvas ${
              isDragging ? "transition-none" : "transition-[width] duration-150 ease-out"
            }`
      }
    >
      {!fullscreen && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整右侧工作台宽度"
          title="拖动调整宽度，向左拉至边缘或双击进入全屏"
          onMouseDown={handleResizeMouseDown}
          onDoubleClick={() => toggleRightPanelFullscreen(tab.id)}
          className="group absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize"
        >
          <div
            className={`mx-auto h-full transition-colors ${
              approachingFullscreen
                ? "w-0.5 bg-blue"
                : isDragging
                  ? "w-0.5 bg-blue/70"
                  : "w-px bg-transparent group-hover:bg-blue/60"
            }`}
          />
        </div>
      )}

      {/* Top Bar */}
      <div
        onDoubleClick={handleHeaderDoubleClick}
        className={`relative flex h-12 shrink-0 items-center gap-1.5 border-b border-line/70 px-3 ${
          fullscreen && sidebarCollapsed ? "pl-[76px]" : ""
        }`}
      >
        {fullscreen && sidebarCollapsed && (
          <button
            type="button"
            onClick={() => toggleSidebarCollapsed()}
            title={`展开侧边栏 (${shortcutLabel("sidebar")})`}
            aria-label="展开侧边栏"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <IconSidebar size={16} />
          </button>
        )}

        {/* Multi-tab Strip */}
        <div
          role="tablist"
          aria-label="右侧工作台标签"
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
                title={`主会话 · ${mainTitle}${autoFullscreen ? "" : "（双击退出全屏）"}`}
                className={`flex shrink-0 cursor-pointer items-center gap-1.5 rounded-[9px] px-2.5 py-1 text-[12.5px] transition-colors ${
                  fullscreenMainActive
                    ? "bg-active font-medium text-ink"
                    : "text-muted hover:bg-hover hover:text-ink"
                }`}
              >
                <IconSideChat size={13} className="shrink-0 opacity-80" />
                <span className="max-w-[160px] truncate">{mainTitle}</span>
                {mainPending ? (
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" aria-label="待确认" />
                ) : mainRunning ? (
                  <span className="pulse-dot shrink-0 bg-blue" aria-label="运行中" />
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
            const threadRunning =
              thread?.chat.status === "running" || thread?.chat.status === "starting";

            return (
              <div
                key={rt.id}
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
                title={rt.title}
                className={`group flex shrink-0 cursor-pointer items-center gap-1.5 rounded-[9px] px-2.5 py-1 text-[12.5px] transition-colors ${
                  isActive
                    ? "bg-active font-medium text-ink"
                    : "text-muted hover:bg-hover hover:text-ink"
                }`}
              >
                {tabIcon(rt.kind)}
                <span className="max-w-[140px] truncate">{rt.title}</span>
                {threadRunning && (
                  <span className="pulse-dot shrink-0 bg-blue" aria-label="运行中" />
                )}
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    closeRightTab(rt.id, tab.id);
                  }}
                  onDoubleClick={(event) => event.stopPropagation()}
                  title="关闭标签"
                  aria-label={`关闭 ${rt.title}`}
                  className={`flex h-4 w-4 shrink-0 items-center justify-center rounded text-muted transition-colors hover:bg-hover hover:text-ink ${
                    isActive ? "opacity-75 hover:opacity-100" : "opacity-0 group-hover:opacity-100"
                  }`}
                >
                  <IconX size={12} />
                </button>
              </div>
            );
          })}
          <button
            type="button"
            onClick={() => openRightLauncher(tab.id)}
            title="新建标签"
            aria-label="新建标签"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <IconPlus size={14} />
          </button>
        </div>

        {/* Right Controls */}
        {fullscreen ? (
          <div className="flex min-w-0 max-w-[60%] shrink-0 items-center gap-2">
            {showReturnBookmark && (
              <button
                type="button"
                onClick={() => returnToReadingPosition()}
                title={
                  readingBookmark?.label
                    ? `返回刚才的阅读位置（${readingBookmark.label}）`
                    : "返回刚才的阅读位置"
                }
                aria-label="返回阅读位置"
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11.5px] font-medium text-blue transition-colors hover:bg-blue-soft"
              >
                <IconCornerUpLeft size={13} />
                <span>返回阅读位置</span>
              </button>
            )}
            {isAcp(tab.harness) ? <span className="min-w-0 truncate px-2 py-0.5 text-[11px] text-muted">{harnessLabel(tab.harness)} {tab.chat.acp?.agentVersion ?? ""}</span>
              : <GuardPill guard={guard} leaseRemaining={leaseRemaining} />}
            <button
              type="button"
              onClick={() => autoFullscreen ? toggleRightPanel(tab.id) : setRightPanelFullscreen(false, tab.id)}
              title={autoFullscreen ? `收起右侧工作台 (${shortcutLabel("workbench")})` : "退出全屏视图（也可双击标签栏切换）"}
              aria-label={autoFullscreen ? "收起工作台" : "退出全屏"}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              {autoFullscreen ? <IconPanelRight size={15} /> : <IconMinimize size={14} />}
            </button>
          </div>
        ) : (
          <div className="flex shrink-0 items-center gap-0.5">
            {showReturnBookmark && (
              <button
                type="button"
                onClick={() => returnToReadingPosition()}
                title={
                  readingBookmark?.label
                    ? `返回刚才的阅读位置（${readingBookmark.label}）`
                    : "返回刚才的阅读位置"
                }
                aria-label="返回阅读位置"
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11.5px] font-medium text-blue transition-colors hover:bg-blue-soft"
              >
                <IconCornerUpLeft size={13} />
                <span>返回阅读位置</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => toggleRightPanelFullscreen(tab.id)}
              title="全屏视图（也可双击标签栏切换）"
              aria-label="全屏视图"
              className="flex h-7 w-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconMaximize size={14} />
            </button>
            <button
              type="button"
              onClick={() => toggleRightPanel(tab.id)}
              title={`收起右侧工作台 (${shortcutLabel("workbench")})`}
              aria-label="收起右侧工作台"
              className="flex h-7 w-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconPanelRight size={15} />
            </button>
          </div>
        )}

        {fullscreen && !isAcp(tab.harness) && <LeaseLine guard={guard} leaseRemaining={leaseRemaining} />}
      </div>

      {/* Body */}
      {fullscreen && fullscreenMainActive && mainChatSlot ? (
        mainChatSlot
      ) : activeTab?.kind === "review" ? (
        <ReviewPane
          tab={tab}
          fullscreen={fullscreen}
          onRequestFullscreen={() => setRightPanelFullscreen(true, tab.id)}
        />
      ) : activeTab?.kind === "files" ? (
        <FilesPane
          tab={tab}
          fullscreen={fullscreen}
          onRequestFullscreen={() => setRightPanelFullscreen(true, tab.id)}
        />
      ) : activeTab?.kind === "launcher" ? (
        <LauncherView
          tabId={tab.id}
          allowSideChat
          launcherTabId={activeTab.id}
          fullscreen={fullscreen}
          onChoose={(kind) => chooseLauncherEntry(kind, tab.id, activeTab.id)}
          onCancel={() => closeRightTab(activeTab.id, tab.id)}
          onToggleFullscreen={() => { if (!autoFullscreen) toggleRightPanelFullscreen(tab.id); }}
        />
      ) : (
        <SideChatView
          tab={tab}
          threadId={activeTab?.threadId}
          fullscreen={fullscreen}
          autoFullscreen={autoFullscreen}
        />
      )}
    </aside>
  );
}

function LauncherView({
  tabId,
  allowSideChat,
  launcherTabId,
  fullscreen,
  onChoose,
  onCancel,
  onToggleFullscreen,
}: {
  tabId: string;
  allowSideChat: boolean;
  launcherTabId: string;
  fullscreen: boolean;
  onChoose: (kind: "review" | "files" | "side_chat") => void;
  onCancel: () => void;
  onToggleFullscreen: () => void;
}) {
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
    const entries = allowSideChat ? LAUNCHER_ENTRIES : LAUNCHER_ENTRIES.filter((entry) => entry.kind !== "side_chat");
    if (!q) return entries;
    return entries.filter(
      (entry) =>
        entry.title.toLowerCase().includes(q) ||
        entry.subtitle.toLowerCase().includes(q) ||
        entry.keywords.toLowerCase().includes(q),
    );
  }, [query, allowSideChat]);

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
      className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-8"
    >
      <div
        className={`w-full rounded-[14px] border border-line bg-surface/60 p-3 shadow-sm ${
          fullscreen ? "max-w-[520px]" : "max-w-[400px]"
        }`}
      >
        <div className="flex items-center gap-2 rounded-[10px] border border-line bg-canvas px-3 py-2">
          <IconSearch size={14} className="shrink-0 text-muted" />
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
            placeholder="搜索功能或打开新标签…"
            className="w-full bg-transparent text-[13px] text-ink outline-none placeholder:text-subtle"
          />
        </div>

        <div className="mt-2.5 flex flex-col gap-1" role="listbox" aria-label="新建工作台标签选项">
          {filtered.length === 0 ? (
            <div className="px-3 py-4 text-center text-[12.5px] text-muted">
              未找到匹配的工作台功能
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
                  className={`flex w-full items-start gap-3 rounded-[10px] px-3 py-2.5 text-left transition-colors ${
                    active ? "bg-active text-ink" : "text-ink hover:bg-hover"
                  }`}
                >
                  <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px] border border-line bg-canvas text-muted">
                    {entry.kind === "review" ? (
                      <IconFileDiff size={15} />
                    ) : entry.kind === "files" ? (
                      <IconFile size={15} />
                    ) : (
                      <IconSideChat size={15} />
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[13px] font-medium text-ink">
                      {entry.title}
                    </span>
                    <span className="mt-0.5 block text-[11.5px] leading-[1.45] text-muted">
                      {entry.subtitle}
                    </span>
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
