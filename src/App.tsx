import { useEffect, useState } from "react";
import { bridge } from "./bridge";
import { useApp, type TabState } from "./app-store";
import { isAcp } from "./harness";
import { AuthCard } from "./ui/AuthCard";
import { Composer } from "./ui/Composer";
import { EmptyState } from "./ui/EmptyState";
import { Header } from "./ui/Header";
import { IconAlertCircle, IconCheckCircle } from "./ui/Icons";
import { MessageList } from "./ui/MessageList";
import { PermissionDock } from "./ui/PermissionDock";
import { ProviderPanel } from "./ui/ProviderPanel";
import { RightWorkbenchPane } from "./ui/RightWorkbenchPane";
import { SettingsPopover } from "./ui/SettingsPopover";
import { WorktreeDialogHost } from "./ui/WorktreeDialog";
import { Sidebar } from "./ui/Sidebar";

export default function App() {
  const boot = useApp((state) => state.boot);
  const activeTab = useApp((state) =>
    state.activeTabId ? state.tabs[state.activeTabId] : undefined,
  );
  const sidebarCollapsed = useApp((state) => state.workspace.sidebarCollapsed);
  const settingsOpen = useApp((state) => state.settingsOpen);
  const providerOpen = useApp((state) => state.providerOpen);
  const toast = useApp((state) => state.toast);
  const { dismissToast } = useApp.getState();
  const [draggingFiles, setDraggingFiles] = useState(false);

  useEffect(() => {
    void boot();
  }, [boot]);

  useEffect(() => {
    let unlistenDrop: (() => void) | undefined;
    let unlistenDrag: (() => void) | undefined;
    let cancelled = false;

    void bridge
      .onFileDrop((paths) => {
        setDraggingFiles(false);
        void useApp.getState().addFilePaths(paths);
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
    <div className="flex h-full bg-canvas text-ink">
      {!sidebarCollapsed && <Sidebar />}
      <main className="flex min-w-0 flex-1 flex-col">
        {activeTab ? (
          <ChatPane tab={activeTab} draggingFiles={draggingFiles} />
        ) : (
          <EmptyState draggingFiles={draggingFiles} />
        )}
      </main>
      {settingsOpen && <SettingsPopover />}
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
          className="popover-panel toast-enter fixed left-1/2 top-14 z-50 flex max-w-[min(480px,90vw)] -translate-x-1/2 items-center gap-2 rounded-full px-3.5 py-1.5 text-[12.5px] font-medium text-ink transition-colors hover:bg-hover"
        >
          {toast.level === "error" ? (
            <IconAlertCircle size={14} className="shrink-0 text-danger" />
          ) : toast.level === "warn" ? (
            <IconAlertCircle size={14} className="shrink-0 text-warn" />
          ) : (
            <IconCheckCircle size={14} className="shrink-0 text-ok" />
          )}
          <span className="truncate">{toast.text}</span>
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
  const canLaunch = useApp((state) => state.guard?.canLaunch === true);
  const providerApplied = useApp((state) => state.provider?.activeProfileId != null);
  const rightPanel = useApp((state) => state.rightPanels[tab.id]);
  const rightPanelOpen = rightPanel?.open === true;
  const rightPanelFullscreen = rightPanelOpen && rightPanel?.fullscreen === true;

  const showAuth =
    !isAcp(tab.harness) &&
    canLaunch &&
    (providerApplied
      ? tab.chat.authRequired
      : tab.chat.authRequired || authLoggedIn === false);

  const mainChatBody = (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <MessageList tab={tab} />
      <div className="mx-auto w-full max-w-[760px] px-6 pb-5">
        {showAuth && <AuthCard tab={tab} custom={providerApplied} />}
        <PermissionDock tab={tab} />
        <Composer tab={tab} draggingOver={draggingFiles} />
      </div>
    </div>
  );

  if (rightPanelFullscreen) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <RightWorkbenchPane tab={tab} fullscreen mainChatSlot={mainChatBody} />
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0">
      <div className="flex min-w-0 flex-1 flex-col">
        <Header tab={tab} />
        {mainChatBody}
      </div>
      {rightPanelOpen && <RightWorkbenchPane tab={tab} fullscreen={false} />}
    </div>
  );
}
