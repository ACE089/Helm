import { msg, useUiLanguage } from "./locale";
import { Activity, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { applyTypography } from "./typography";
import { applyTheme } from "./settings";
import { bindFileDrag } from "./ui/file-drag";
import { TaskCenter } from "./ui/TaskCenter";
import { SchedulesPage } from "./ui/SchedulesPage";
import { installSchedules, useSchedules } from "./scheduled-messages";
import { installSleepPrevention } from "./power-guard";
import { UsageDashboard } from "./ui/UsageDashboard";
import { AutomationsPage } from "./ui/AutomationsPage";
import { CloudPage } from "./ui/cloud/CloudPage";
import { installCloudListeners, useCloudStore } from "./cloud/store";
import { installAutomationListeners } from "./automations-store";
import { bridge } from "./bridge";
import { useAppUpdate } from "./app-update";
import { canLaunchClaude, isBlankNewChatTab, rejectsSideChatImages, useApp, type TabState } from "./app-store";
import { attachSideChatFiles } from "./ui/side-chat-attachments";
import { dispatchQueuedEditDragState, dispatchQueuedEditDrop } from "./ui/queued-attachments";
import { hasCapability, isAcp } from "./harness";
import { AuthCard } from "./ui/AuthCard";
import { BackgroundTasks } from "./ui/BackgroundTasks";
import { Composer } from "./ui/Composer";
import { EmptyState } from "./ui/EmptyState";
import { Header } from "./ui/Header";
import { WorkspacePicker, collectKnownProjects } from "./ui/WorkspacePicker";
import { IconAlertCircle, IconAlertTriangle, IconCheckCircle } from "./ui/Icons";
import { MessageList, setLastPointerFindScope, type FindPaneTarget } from "./ui/MessageList";
import { PermissionDock } from "./ui/PermissionDock";
import { ProviderPanel } from "./ui/ProviderPanel";
import { RightWorkbenchPane } from "./ui/RightWorkbenchPane";
import { computeSplitMaxWidth, RIGHT_PANEL_MIN, SPLIT_MAIN_MIN } from "./ui/right-panel-resize";
import { CodexWelcomeImport } from "./ui/CodexImport";
import { KimiWelcomeImport } from "./ui/KimiImport";
import { SettingsPage } from "./ui/SettingsPage";
import { FilePicker } from "./ui/FilePicker";
import { AppContextMenu } from "./ui/AppContextMenu";
import { installRouter } from "./router/controller";
import { RouterSetup } from "./router/Setup";
import { WorktreeDialogHost } from "./ui/WorktreeDialog";
import { Sidebar } from "./ui/Sidebar";
import { SidebarRail, expandAndFocusSessionSearch } from "./ui/SidebarRail";
import { LiquidGlassBackdrop } from "./ui/LiquidGlassBackdrop";
import { startPrimaryNewChat } from "./ui/sidebar-new-chat";
import { matchShortcut } from "./ui/shortcuts";
import { isImeComposing } from "./ui/ime";
import { bindPersistenceFlushListeners } from "./persistence";

type FileDragTarget =
  | { kind: "main" }
  | { kind: "queued-edit"; tabId: string }
  | { kind: "side"; tabId: string; threadId: string }
  | null;

function sameDragTarget(a: FileDragTarget, b: FileDragTarget): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "main") return true;
  if (a.kind === "queued-edit") return b.kind === "queued-edit" && a.tabId === b.tabId;
  return b.kind === "side" && a.tabId === b.tabId && a.threadId === b.threadId;
}

function resolveDragTargetFromElement(el: Element | null | undefined): FileDragTarget {
  const queuedTarget = el?.closest<HTMLElement>("[data-queued-edit-drop]");
  if (queuedTarget) {
    const tabId = queuedTarget.dataset.queuedEditDrop;
    return tabId ? { kind: "queued-edit", tabId } : null;
  }
  const sideTarget = el?.closest<HTMLElement>("[data-side-chat-drop-tab]");
  if (sideTarget) {
    const { sideChatDropTab: tabId, sideChatDropThread: threadId } = sideTarget.dataset;
    return tabId && threadId ? { kind: "side", tabId, threadId } : null;
  }
  return { kind: "main" };
}

export default function App() {
  useUiLanguage();
  const settings = useApp(state => state.settings);
  useLayoutEffect(() => applyTheme(settings.theme, settings.liquidGlass), [settings.theme, settings.liquidGlass]);
  useLayoutEffect(() => applyTypography(settings), [settings]);
  useEffect(() => {
    let disposed = false;
    let requestSeq = 0;
    const syncNativeMaterial = () => {
      const seq = ++requestSeq;
      const dark = document.documentElement.dataset.theme === "dark";
      const apply = bridge.setWindowMaterial;
      const root = document.documentElement;
      const clearNativeGlass = () => {
        delete root.dataset.nativeGlass;
        delete root.dataset.glassFullscreen;
      };
      if (!apply) {
        clearNativeGlass();
        return;
      }
      const onFullscreen = (fullscreen: boolean) => {
        if (disposed || seq !== requestSeq) return;
        root.toggleAttribute("data-glass-fullscreen", fullscreen);
      };
      void apply(settings.liquidGlass, dark, onFullscreen).then(
        (nativeActive) => {
          if (disposed || seq !== requestSeq) return;
          if (nativeActive && settings.liquidGlass) {
            root.dataset.nativeGlass = "true";
          } else {
            clearNativeGlass();
          }
        },
        () => {
          if (disposed || seq !== requestSeq) return;
          clearNativeGlass();
        },
      );
    };
    syncNativeMaterial();
    const observer = new MutationObserver(syncNativeMaterial);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-material"],
    });
    return () => {
      disposed = true;
      observer.disconnect();
    };
  }, [settings.theme, settings.liquidGlass]);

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
  const [dragTarget, setDragTarget] = useState<FileDragTarget>(null);
  const [quickOpen, setQuickOpen] = useState(false);
  const [codexWelcomeSettled, setCodexWelcomeSettled] = useState(false);
  const hasActiveAntigravitySubagents = Boolean(
    activeTab?.harness === "antigravity" &&
      Object.values(activeTab.chat.subagents ?? {}).some(
        (member) => member.status === "running" || member.status === "waiting",
      ),
  );
  const swarmSyncEnabled = Boolean(
    activeTab?.harness === "antigravity" &&
      (
        activeTab.chat.status === "running" ||
        activeTab.chat.status === "starting" ||
        hasActiveAntigravitySubagents
      ),
  );

  useEffect(() => {
    let stopCloudListeners: (() => void) | undefined;
    let cancelled = false;
    void boot().then(() => {
      if (cancelled) return;
      installRouter();
      installAutomationListeners();
      stopCloudListeners = installCloudListeners();
      void useCloudStore.getState().refreshAll();
    });
    return () => {
      cancelled = true;
      stopCloudListeners?.();
    };
  }, [boot]);

  useEffect(() => bindPersistenceFlushListeners(), []);

  useEffect(() => {
    if (booted) return installSchedules();
  }, [booted]);

  useEffect(() => {
    // The day field saves on each keystroke. Apply only the final value after Settings closes.
    if (!booted || settingsOpen || !settings.autoArchiveEnabled) return;
    const check = () => {
      const { plans, ready, storageError } = useSchedules.getState();
      if (ready && !storageError) useApp.getState().archiveInactiveSessions(plans);
    };
    check();
    const off = useApp.subscribe((state, prev) => {
      if (state.sessions !== prev.sessions) check();
    });
    const interval = setInterval(check, 60_000);
    return () => {
      clearInterval(interval);
      off();
    };
  }, [booted, settingsOpen, settings.autoArchiveEnabled, settings.autoArchiveDays]);

  useEffect(() => installSleepPrevention(), []);

  useEffect(() => {
    if (!booted) return;
    const checkUpdates = () => {
      void useApp.getState().checkHarnessUpdates();
      void useAppUpdate.getState().check();
    };
    const initialTimer = setTimeout(checkUpdates, 2500);
    const interval = setInterval(checkUpdates, 4 * 60 * 60 * 1000);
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
      const state = useApp.getState();
      const activeHarness = (state.activeTabId ? state.tabs[state.activeTabId] : state.welcomeTab).harness;
      void Promise.allSettled([
        state.refreshProvider(),
        bridge.checkHarnessAuth?.(activeHarness, false),
      ]).finally(() => {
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
    const interval = setInterval(sync, hasActiveAntigravitySubagents ? 2000 : 4000);
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") sync();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [activeTab?.id, activeTab?.chat.sessionId, activeTab?.harness, swarmSyncEnabled, hasActiveAntigravitySubagents]);

  useEffect(() => {
    const scopeOf = (target: EventTarget | null): Exclude<FindPaneTarget, "none"> | null => {
      const el = target instanceof Element ? target : (target as Node | null)?.parentElement;
      const scope = el?.closest?.("[data-find-scope]")?.getAttribute("data-find-scope");
      return scope === "files" || scope === "side_chat" || scope === "main_chat" ? scope : null;
    };
    const onPointerDown = (event: PointerEvent) => {
      const scope = scopeOf(event.target);
      if (scope) setLastPointerFindScope(scope);
    };
    const onFocusIn = (event: FocusEvent) => {
      const scope = scopeOf(event.target);
      if (scope) setLastPointerFindScope(scope);
    };
    const onInput = (event: Event) => {
      const scope = scopeOf(event.target);
      if (scope) setLastPointerFindScope(scope);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("focusin", onFocusIn, true);
    window.addEventListener("input", onInput, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("focusin", onFocusIn, true);
      window.removeEventListener("input", onInput, true);
    };
  }, []);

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
      if (shortcut.id === "nav-back" || shortcut.id === "nav-forward") {
        if (!state.tasksOpen && state.activeTabId) {
          event.preventDefault();
          state.navigateFileHistory(shortcut.id === "nav-back" ? -1 : 1, state.activeTabId);
        }
        return;
      }
      if (shortcut.id === "quick-open" && (state.tasksOpen || !(state.activeTabId && state.tabs[state.activeTabId]?.cwd))) return;
      event.preventDefault();
      switch (shortcut.id) {
        case "new-chat": void startPrimaryNewChat(); break;
        case "sidebar": state.toggleSidebarCollapsed(); break;
        case "workbench": if (!state.tasksOpen && state.activeTabId) state.toggleRightPanel(state.activeTabId); break;
        case "settings": state.setSettingsOpen(true); break;
        case "quick-open": setQuickOpen(true); break;
        case "search":
          expandAndFocusSessionSearch();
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

    const updateDragTarget = (next: FileDragTarget) => {
      setDragTarget((prev) => (sameDragTarget(prev, next) ? prev : next));
    };

    const showTarget = (hit: Element | null, native = false) => {
      const state = useApp.getState();
      const zone = state.settingsOpen ? null : hit?.closest<HTMLElement>(
        "[data-queued-edit-drop], [data-task-queue-drop]",
      ) ?? null;
      dispatchQueuedEditDragState(zone);
      const inComposer = native || hit?.closest("[data-main-file-drop], [data-side-chat-drop-tab]");
      const target = !state.settingsOpen && !state.tasksOpen && inComposer
        ? resolveDragTargetFromElement(hit) : null;
      updateDragTarget(target);
      return Boolean(zone || target);
    };

    void bridge
      .onFileDrop((paths, position) => {
        dispatchQueuedEditDragState(null);
        updateDragTarget(null);
        const state = useApp.getState();
        if (state.settingsOpen) return;
        if (position) {
          const dpr = window.devicePixelRatio || 1;
          const hit = document.elementFromPoint(position.x / dpr, position.y / dpr);
          const queuedEditTarget = hit?.closest<HTMLElement>("[data-queued-edit-drop]");
          if (queuedEditTarget) {
            dispatchQueuedEditDrop(queuedEditTarget, paths);
            return;
          }
          if (state.tasksOpen) {
            const tabId = hit?.closest<HTMLElement>("[data-task-queue-drop]")?.dataset.taskQueueDrop;
            if (tabId) void state.addTaskImagePaths(tabId, paths);
            return;
          }
          const sideTarget = hit?.closest<HTMLElement>("[data-side-chat-drop-tab]");
          if (sideTarget) {
            const { sideChatDropTab: sideTabId, sideChatDropThread: sideThreadId } = sideTarget.dataset;
            if (!sideTabId || !sideThreadId) return;
            const mainTab = state.tabs[sideTabId];
            const thread = state.sideChats[sideTabId]?.threads.find((t) => t.id === sideThreadId);
            if (!mainTab || !thread) return;
            void attachSideChatFiles({
              files: paths,
              supportsImages: !rejectsSideChatImages(mainTab, thread),
              supportsFiles: hasCapability(mainTab.harness, "chat.files"),
              onAdd: (items) => state.addSideChatAttachments(items, sideTabId, sideThreadId),
              onToast: state.showToast,
            });
            return;
          }
        }
        if (!state.tasksOpen) {
          void state.addFilePaths(paths);
        }
      })
      .then((off) => {
        if (cancelled) off();
        else unlistenDrop = off;
      });

    void bridge
      .onFileDragState((dragging, position) => {
        if (!dragging) {
          dispatchQueuedEditDragState(null);
          updateDragTarget(null);
          return;
        }
        const dpr = window.devicePixelRatio || 1;
        showTarget(position ? document.elementFromPoint(position.x / dpr, position.y / dpr) : null, true);
      })
      .then((off) => {
        if (cancelled) off();
        else unlistenDrag = off;
      });

    const unbind = bindFileDrag((target) => showTarget(target instanceof Element ? target : null));
    return () => {
      cancelled = true;
      unlistenDrop?.();
      unlistenDrag?.();
      unbind();
      dispatchQueuedEditDragState(null);
    };
  }, []);

  return (
    <div className="helm-window relative isolate flex h-full bg-desk text-ink">
      <LiquidGlassBackdrop enabled={settings.liquidGlass} />
      <div inert={settingsOpen} className={settingsOpen ? "invisible absolute inset-0 z-10 flex" : "relative z-10 flex min-w-0 flex-1"}>
        {sidebarCollapsed && <SidebarRail />}
        <RetainedView visible={!sidebarCollapsed}><Sidebar /></RetainedView>
        <main className="relative flex min-w-0 flex-1 flex-col p-2 pl-0">
          <div
            inert={tasksOpen}
            className={
              tasksOpen
                ? "invisible absolute inset-y-2 left-0 right-2 flex flex-col"
                : "flex min-h-0 flex-1 flex-col"
            }
          >
            <WorkspacePane tab={activeTab ?? null} dragTarget={dragTarget} />
          </div>
          <RetainedView visible={tasksOpen && globalPage === "tasks"}>
            <div className="helm-sheet flex min-h-0 flex-1 flex-col overflow-hidden">
              <TaskCenter />
            </div>
          </RetainedView>
          <RetainedView visible={tasksOpen && globalPage === "schedules"}>
            <div className="helm-sheet flex min-h-0 flex-1 flex-col overflow-hidden">
              <SchedulesPage />
            </div>
          </RetainedView>
          <RetainedView visible={tasksOpen && globalPage === "usage"}>
            <div className="helm-sheet flex min-h-0 flex-1 flex-col overflow-hidden">
              <UsageDashboard />
            </div>
          </RetainedView>
          <RetainedView visible={tasksOpen && globalPage === "automations"}>
            <div className="helm-sheet flex min-h-0 flex-1 flex-col overflow-hidden">
              <AutomationsPage />
            </div>
          </RetainedView>
          <RetainedView visible={tasksOpen && globalPage === "cloud"}>
            <div className="helm-sheet flex min-h-0 flex-1 flex-col overflow-hidden">
              <CloudPage />
            </div>
          </RetainedView>
        </main>
      </div>
      {settingsOpen && <SettingsPage />}
      {quickOpen && activeTab?.cwd && (
        <FilePicker cwd={activeTab.cwd} tabId={activeTab.id} onClose={() => setQuickOpen(false)} />
      )}
      <RouterSetup />
      <AppContextMenu />
      <CodexWelcomeImport onSettled={() => setCodexWelcomeSettled(true)} />
      <KimiWelcomeImport ready={codexWelcomeSettled} />
      {providerOpen && <ProviderPanel />}
      <WorktreeDialogHost />
      {toast && (
        <div
          key={toast.id}
          role="status"
          aria-live="polite"
          className="popover-panel toast-enter fixed left-1/2 top-14 z-50 flex max-w-[min(480px,90vw)] -translate-x-1/2 items-center gap-1 rounded-2xl px-1.5 py-1 text-ui-sm font-medium text-ink"
        >
          <button type="button" onClick={dismissToast} title={msg("点击关闭")}
            className="flex min-w-0 items-center gap-2 rounded-xl px-2 py-0.5 transition-colors hover:bg-hover">
            {toast.level === "error" ? (
              <IconAlertCircle size={14} className="shrink-0 text-danger" />
            ) : toast.level === "warn" ? (
              <IconAlertTriangle size={14} className="shrink-0 text-warn" />
            ) : (
              <IconCheckCircle size={14} className="shrink-0 text-ok" />
            )}
            <span className="line-clamp-4 min-w-0 text-left [overflow-wrap:anywhere]">{toast.text}</span>
          </button>
          {toast.action && (
            <button type="button" className="shrink-0 rounded-xl px-2 py-0.5 text-blue transition-colors hover:bg-hover"
              onClick={() => { dismissToast(); toast.action?.run(); }}>
              {toast.action.label}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// Skip pages that have never been opened. Activity keeps their DOM and local
// state after the first visit, disconnecting listeners and timers while hidden.
function RetainedView({ visible, children }: { visible: boolean; children: ReactNode }) {
  const [visited, setVisited] = useState(visible);
  if (!visited && !visible) return null;
  if (!visited) setVisited(true);
  return <Activity mode={visible ? "visible" : "hidden"}>{children}</Activity>;
}

function WorkspacePane({
  tab,
  dragTarget,
}: {
  tab: TabState | null;
  dragTarget: FileDragTarget;
}) {
  const draggingMain = dragTarget?.kind === "main";
  const panels = useApp((state) => state.rightPanels);
  const covered = useApp((state) => state.tasksOpen || state.settingsOpen);
  const rightPanel = tab ? panels[tab.id] : undefined;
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
  const autoFullscreen = paneWidth !== null && paneWidth - SPLIT_MAIN_MIN < RIGHT_PANEL_MIN;
  const rightPanelFullscreen = rightPanelOpen && (rightPanel?.fullscreen === true || autoFullscreen);
  const fullscreenMainActive = rightPanelFullscreen && rightPanel?.fullscreenMainActive === true;
  const hideMainChat = rightPanelFullscreen && !fullscreenMainActive;

  return (
    <div
      ref={paneRef}
      className={`relative isolate flex h-full min-h-0 min-w-0 ${
        rightPanelOpen && !rightPanelFullscreen ? "gap-2" : ""
      }`}
    >
      {tab ? (
        <ChatPaneMain
          tab={tab}
          draggingFiles={draggingMain}
          rightPanelFullscreen={rightPanelFullscreen}
          fullscreenMainActive={fullscreenMainActive}
          hideMainChat={hideMainChat}
          covered={covered}
        />
      ) : (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <EmptyState draggingFiles={draggingMain} covered={covered} />
        </div>
      )}
      {Object.entries(panels).map(([id, panel]) => panel.tabs.length > 0 && (
        <RetainedView key={id} visible={!covered && tab?.id === id && panel.open}>
          <SessionWorkbench
            tabId={id}
            paneWidth={paneWidth}
            autoFullscreen={autoFullscreen}
            draggingSideThreadId={dragTarget?.kind === "side" && dragTarget.tabId === id ? dragTarget.threadId : null}
          />
        </RetainedView>
      ))}
    </div>
  );
}

function ChatPaneMain({
  tab,
  draggingFiles,
  rightPanelFullscreen,
  fullscreenMainActive,
  hideMainChat,
  covered,
}: {
  tab: TabState;
  draggingFiles: boolean;
  rightPanelFullscreen: boolean;
  fullscreenMainActive: boolean;
  hideMainChat: boolean;
  covered: boolean;
}) {
  const authLoggedIn = useApp((state) => state.authLoggedIn);
  const canLaunch = useApp(canLaunchClaude);
  const providerApplied = useApp((state) => state.provider?.activeProfileId != null);
  const recentProjects = useApp((state) => state.recentProjects);
  const managedProjects = useApp((state) => state.workspace.managedProjects);
  const worktreeSpaces = useApp((state) => state.workspace.worktreeSpaces);
  const archivedIds = useApp((state) => state.workspace.archivedIds);
  const sessions = useApp((state) => state.sessions);
  const hasSideThreads = useApp((state) => Boolean(state.sideChats[tab.id]?.threads.length));
  const { setTabCwd, addProject } = useApp.getState();

  const canPickWorkspace = isBlankNewChatTab(tab, hasSideThreads);
  const knownProjects = useMemo(
    () =>
      canPickWorkspace
        ? collectKnownProjects(
            recentProjects,
            managedProjects,
            [
              ...sessions.filter((item) => !archivedIds.includes(item.id)).map((item) => item.cwd),
              ...worktreeSpaces.map((space) => space.path),
            ],
            tab.cwd || null,
          )
        : [],
    [canPickWorkspace, recentProjects, managedProjects, archivedIds, sessions, worktreeSpaces, tab.cwd],
  );
  const handlePickWorkspace = async () => {
    const cwd = await bridge.pickDirectory();
    if (cwd) {
      addProject(cwd);
      setTabCwd(tab.id, cwd);
    }
  };

  const showAuth =
    !isAcp(tab.harness) &&
    canLaunch &&
    (providerApplied
      ? tab.chat.authRequired
      : tab.chat.authRequired || authLoggedIn === false);

  const mainVisible = !covered && !hideMainChat;
  const mainChatBody = (
    <div data-find-scope="main_chat" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <MessageList key={tab.id} tab={tab} visible={mainVisible} />
      <div className="mx-auto w-full max-w-[760px] px-6 pb-5">
        {canPickWorkspace && (
          <div className="mb-2 flex items-center justify-start gap-2">
            <WorkspacePicker
              selectedCwd={tab.cwd || null}
              projects={knownProjects}
              onSelect={(cwd) => setTabCwd(tab.id, cwd)}
              onPickOther={handlePickWorkspace}
            />
          </div>
        )}
        {showAuth && <AuthCard tab={tab} custom={providerApplied} />}
        <PermissionDock tab={tab} />
        <BackgroundTasks key={tab.id} chat={tab.chat} tabId={tab.id} />
        <Composer tab={tab} draggingOver={draggingFiles} visible={mainVisible} />
      </div>
    </div>
  );

  return (
    /* Keep main chat mounted at a stable tree slot across split/fullscreen transitions
       so MessageList retains its exact scrollTop and DOM state. */
    <div
      aria-hidden={hideMainChat || undefined}
      className={
        rightPanelFullscreen
          ? fullscreenMainActive
            ? "helm-fullscreen-main absolute inset-x-px bottom-px top-12 z-10 flex min-w-0 flex-col overflow-hidden rounded-b-[17px] bg-canvas"
            : "pointer-events-none invisible absolute inset-x-0 bottom-0 top-12 -z-10 flex min-w-0 flex-col overflow-hidden"
          : "helm-sheet flex min-w-0 flex-1 flex-col overflow-hidden"
      }
    >
      {!rightPanelFullscreen && <Header tab={tab} />}
      {mainChatBody}
    </div>
  );
}

// Keep only workbenches with open tabs, never a copy of every chat transcript.
const SessionWorkbench = memo(function SessionWorkbench({
  tabId, paneWidth, autoFullscreen, draggingSideThreadId,
}: {
  tabId: string;
  paneWidth: number | null;
  autoFullscreen: boolean;
  draggingSideThreadId: string | null;
}) {
  const tab = useApp((state) => state.tabs[tabId]);
  const fullscreen = useApp((state) => state.rightPanels[tabId]?.fullscreen);
  const storedWidth = useApp((state) => state.workspace.rightPanelWidth);
  if (!tab) return null;
  const expanded = fullscreen || autoFullscreen;
  const maxWidth = computeSplitMaxWidth(paneWidth, storedWidth);
  return (
    <RightWorkbenchPane
      tab={tab}
      fullscreen={expanded}
      autoFullscreen={autoFullscreen && !fullscreen}
      mainChatSlot={expanded ? <div className="min-h-0 flex-1" aria-hidden="true" /> : undefined}
      width={expanded ? undefined : Math.max(RIGHT_PANEL_MIN, Math.min(storedWidth, maxWidth))}
      maxWidth={maxWidth}
      paneWidth={paneWidth ?? undefined}
      draggingSideThreadId={draggingSideThreadId}
    />
  );
});
