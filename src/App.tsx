import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { applyTypography } from "./typography";
import { TaskCenter } from "./ui/TaskCenter";
import { UsageDashboard } from "./ui/UsageDashboard";
import { bridge } from "./bridge";
import { canLaunchClaude, useApp, type TabState } from "./app-store";
import { isAcp } from "./harness";
import { AuthCard } from "./ui/AuthCard";
import { BackgroundTasks } from "./ui/BackgroundTasks";
import { Composer } from "./ui/Composer";
import { EmptyState } from "./ui/EmptyState";
import { Header } from "./ui/Header";
import { IconAlertCircle, IconCheckCircle } from "./ui/Icons";
import { MessageList } from "./ui/MessageList";
import { PermissionDock } from "./ui/PermissionDock";
import { ProviderPanel } from "./ui/ProviderPanel";
import { RightWorkbenchPane } from "./ui/RightWorkbenchPane";
import { computeSplitMaxWidth, RIGHT_PANEL_MIN, SPLIT_MAIN_MIN } from "./ui/right-panel-resize";
import { CodexWelcomeImport } from "./ui/CodexImport";
import { SettingsPage } from "./ui/SettingsPage";
import { FilePicker } from "./ui/FilePicker";
import { installRouter } from "./router/controller";
import { RouterSetup } from "./router/Setup";
import { WorktreeDialogHost } from "./ui/WorktreeDialog";
import { Sidebar } from "./ui/Sidebar";
import { startPrimaryNewChat } from "./ui/sidebar-new-chat";
import { matchShortcut } from "./ui/shortcuts";
import { isImeComposing } from "./ui/ime";

export default function App() {
  const settings = useApp(state => state.settings);
  useLayoutEffect(() => applyTypography(settings), [settings]);

  const tasksOpen = useApp(s=>s.tasksOpen);
  const globalPage = useApp(s=>s.globalPage);
  const boot = useApp((state) => state.boot);
  const booted = useApp((state) => state.booted);
  const activeTab = useApp((state) =>
    state.activeTabId ? state.tabs[state.activeTabId] : undefined,
  );
  const sidebarCollapsed = useApp((state) => state.workspace.sidebarCollapsed);
  const settingsOpen = useApp((state) => state.settingsOpen);
  const providerOpen = useApp((state) => state.providerOpen);
  const toast = useApp((state) => state.toast);
  const { dismissToast } = useApp.getState();
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const swarmSyncEnabled = Boolean(
    activeTab?.harness === "antigravity" &&
      (
        activeTab.chat.status === "running" ||
        activeTab.chat.status === "starting" ||
        Object.values(activeTab.chat.subagents ?? {}).some(
          (member) => member.status === "running" || member.status === "waiting",
        )
      ),
  );

  useEffect(() => {
    void boot().then(installRouter);
  }, [boot]);

  useEffect(() => {
    if (!booted) return;
    const initialTimer = setTimeout(() => {
      void useApp.getState().checkHarnessUpdates();
    }, 2500);
    const interval = setInterval(() => {
      void useApp.getState().checkHarnessUpdates();
    }, 4 * 60 * 60 * 1000);
    return () => {
      clearTimeout(initialTimer);
      clearInterval(interval);
    };
  }, [booted]);

  useEffect(() => {
    if (!booted) return;
    let inFlight = false;
    const syncProvider = () => {
      if (inFlight || document.visibilityState === "hidden") return;
      inFlight = true;
      void useApp.getState().refreshProvider().finally(() => {
        inFlight = false;
      });
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") syncProvider();
    };
    window.addEventListener("focus", syncProvider);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("focus", syncProvider);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [booted]);

  useEffect(() => {
    const tabId = activeTab?.id;
    if (!tabId || !activeTab?.chat.sessionId || !swarmSyncEnabled) return;
    let inFlight = false;
    const sync = () => {
      if (inFlight || document.visibilityState === "hidden") return;
      inFlight = true;
      void useApp.getState().syncTabSubagents(tabId).finally(() => {
        inFlight = false;
      });
    };
    sync();
    const interval = setInterval(sync, 4000);
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") sync();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [activeTab?.id, activeTab?.chat.sessionId, activeTab?.harness, swarmSyncEnabled]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      const mac = /Mac|iPhone|iPad/.test(navigator.platform);
      if (document.querySelector('[role="dialog"][aria-modal="true"], dialog[open]')) return;
      const state = useApp.getState();
      const shortcut = matchShortcut(event, mac, state.settings.shortcuts);
      if (!shortcut) return;
      if (shortcut.id === "file-find") return;
      if (shortcut.id !== "settings" && state.settingsOpen) return;
      if (shortcut.id === "quick-open" && (state.tasksOpen || !(state.activeTabId && state.tabs[state.activeTabId]?.cwd))) return;
      event.preventDefault();
      switch (shortcut.id) {
        case "new-chat": void startPrimaryNewChat(); break;
        case "sidebar": state.toggleSidebarCollapsed(); break;
        case "workbench": if (!state.tasksOpen && state.activeTabId) state.toggleRightPanel(state.activeTabId); break;
        case "settings": state.setSettingsOpen(true); break;
        case "quick-open": setQuickOpen(true); break;
        case "search":
          if (state.workspace.sidebarCollapsed) state.toggleSidebarCollapsed();
          requestAnimationFrame(() => document.querySelector<HTMLInputElement>("[data-session-search]")?.focus());
          break;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    let unlistenDrop: (() => void) | undefined;
    let unlistenDrag: (() => void) | undefined;
    let cancelled = false;

    void bridge
      .onFileDrop((paths, position) => {
        setDraggingFiles(false);
        const state = useApp.getState();
        if (state.settingsOpen) return;
        if (!state.tasksOpen) {
          void state.addFilePaths(paths);
          return;
        }
        if (position) {
          const dpr = window.devicePixelRatio || 1;
          const target = document
            .elementFromPoint(position.x / dpr, position.y / dpr)
            ?.closest<HTMLElement>("[data-task-queue-drop]");
          const tabId = target?.dataset.taskQueueDrop;
          if (tabId) void state.addTaskImagePaths(tabId, paths);
        }
      })
      .then((off) => {
        if (cancelled) off();
        else unlistenDrop = off;
      });

    void bridge.onFileDragState(setDraggingFiles).then((off) => {
      if (cancelled) off();
      else unlistenDrag = off;
    });

    let dragDepth = 0;
    const hasFiles = (event: DragEvent) =>
      Boolean(event.dataTransfer?.types?.includes("Files"));

    const onDragEnter = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      dragDepth += 1;
      setDraggingFiles(true);
    };
    const onDragOver = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
    };
    const onDragLeave = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) setDraggingFiles(false);
    };
    const onDrop = (event: DragEvent) => {
      event.preventDefault();
      dragDepth = 0;
      setDraggingFiles(false);
    };

    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);

    return () => {
      cancelled = true;
      unlistenDrop?.();
      unlistenDrag?.();
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, []);

  return (
    <div className="flex h-full bg-desk text-ink">
      <div inert={settingsOpen} className={settingsOpen ? "invisible absolute inset-0 flex" : "flex min-w-0 flex-1"}>
        {!sidebarCollapsed && <Sidebar />}
        <main className={`relative flex min-w-0 flex-1 flex-col ${sidebarCollapsed ? "p-2" : "p-2 pl-0"}`}>
          <div
            inert={tasksOpen}
            className={
              tasksOpen
                ? sidebarCollapsed
                  ? "invisible absolute inset-2 flex flex-col"
                  : "invisible absolute inset-y-2 left-0 right-2 flex flex-col"
                : "flex min-h-0 flex-1 flex-col"
            }
          >
            {activeTab ? (
              <ChatPane tab={activeTab} draggingFiles={draggingFiles} />
            ) : (
              <EmptyState draggingFiles={draggingFiles} />
            )}
          </div>
          {tasksOpen && (
            <div className="helm-sheet flex min-h-0 flex-1 flex-col overflow-hidden">
              {globalPage === 'usage' ? <UsageDashboard /> : <TaskCenter />}
            </div>
          )}
        </main>
      </div>
      {settingsOpen && <SettingsPage />}
      {quickOpen && activeTab?.cwd && (
        <FilePicker cwd={activeTab.cwd} tabId={activeTab.id} onClose={() => setQuickOpen(false)} />
      )}
      <RouterSetup />
      <CodexWelcomeImport />
      {providerOpen && <ProviderPanel />}
      <WorktreeDialogHost />
      {toast && (
        <button
          key={toast.id}
          type="button"
          role="status"
          aria-live="polite"
          onClick={() => dismissToast()}
          title="点击关闭"
          className="popover-panel toast-enter fixed left-1/2 top-14 z-50 flex max-w-[min(480px,90vw)] -translate-x-1/2 items-center gap-2 rounded-2xl px-3.5 py-1.5 text-ui-sm font-medium text-ink transition-colors hover:bg-hover"
        >
          {toast.level === "error" ? (
            <IconAlertCircle size={14} className="shrink-0 text-danger" />
          ) : toast.level === "warn" ? (
            <IconAlertCircle size={14} className="shrink-0 text-warn" />
          ) : (
            <IconCheckCircle size={14} className="shrink-0 text-ok" />
          )}
          <span className="line-clamp-4 min-w-0 text-left [overflow-wrap:anywhere]">{toast.text}</span>
        </button>
      )}
    </div>
  );
}

function ChatPane({
  tab,
  draggingFiles,
}: {
  tab: TabState;
  draggingFiles: boolean;
}) {
  const authLoggedIn = useApp((state) => state.authLoggedIn);
  const canLaunch = useApp(canLaunchClaude);
  const providerApplied = useApp((state) => state.provider?.activeProfileId != null);
  const rightPanel = useApp((state) => state.rightPanels[tab.id]);
  const storedWidth = useApp((state) => state.workspace.rightPanelWidth);
  const rightPanelOpen = rightPanel?.open === true;
  const paneRef = useRef<HTMLDivElement>(null);
  const [paneWidth, setPaneWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    const update = () => setPaneWidth(pane.getBoundingClientRect().width);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(pane);
    return () => observer.disconnect();
  }, []);
  const autoFullscreen = rightPanelOpen && paneWidth !== null && paneWidth - SPLIT_MAIN_MIN < RIGHT_PANEL_MIN;
  const rightPanelFullscreen = rightPanelOpen && (rightPanel?.fullscreen === true || autoFullscreen);
  const fullscreenMainActive = rightPanelFullscreen && rightPanel?.fullscreenMainActive === true;
  const hideMainChat = rightPanelFullscreen && !fullscreenMainActive;
  const maxWidth = computeSplitMaxWidth(paneWidth, storedWidth);
  const effectiveWidth = Math.max(RIGHT_PANEL_MIN, Math.min(storedWidth, maxWidth));

  const showAuth =
    !isAcp(tab.harness) &&
    canLaunch &&
    (providerApplied
      ? tab.chat.authRequired
      : tab.chat.authRequired || authLoggedIn === false);

  const mainChatBody = (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <MessageList tab={tab} visible={!hideMainChat} />
      <div className="mx-auto w-full max-w-[760px] px-6 pb-5">
        {showAuth && <AuthCard tab={tab} custom={providerApplied} />}
        <PermissionDock tab={tab} />
        <BackgroundTasks key={tab.id} chat={tab.chat} tabId={tab.id} />
        <Composer tab={tab} draggingOver={draggingFiles} visible={!hideMainChat} />
      </div>
    </div>
  );

  return (
    <div
      ref={paneRef}
      className={`relative isolate flex h-full min-h-0 min-w-0 ${
        rightPanelOpen && !rightPanelFullscreen ? "gap-2" : ""
      }`}
    >
      {/* Keep main chat mounted at a stable tree slot across split/fullscreen transitions
          so MessageList retains its exact scrollTop and DOM state. */}
      <div
        aria-hidden={hideMainChat || undefined}
        className={
          rightPanelFullscreen
            ? fullscreenMainActive
              ? "absolute inset-x-0 bottom-0 top-12 z-10 flex min-w-0 flex-col overflow-hidden rounded-b-[12px] bg-canvas"
              : "pointer-events-none invisible absolute inset-x-0 bottom-0 top-12 -z-10 flex min-w-0 flex-col overflow-hidden"
            : "helm-sheet flex min-w-0 flex-1 flex-col overflow-hidden"
        }
      >
        {!rightPanelFullscreen && <Header tab={tab} />}
        {mainChatBody}
      </div>
      {rightPanelOpen && (
        <RightWorkbenchPane
          tab={tab}
          fullscreen={rightPanelFullscreen}
          autoFullscreen={rightPanelFullscreen && autoFullscreen && !rightPanel?.fullscreen}
          mainChatSlot={rightPanelFullscreen ? <div className="min-h-0 flex-1" aria-hidden="true" /> : undefined}
          width={rightPanelFullscreen ? undefined : effectiveWidth}
          maxWidth={maxWidth}
          paneWidth={paneWidth ?? undefined}
        />
      )}
    </div>
  );
}
