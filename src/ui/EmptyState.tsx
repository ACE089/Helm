import { TaskEntry } from "./TaskEntry";
import { useMemo } from "react";
import { bridge } from "../bridge";
import { useApp } from "../app-store";
import { harnessLabel, isAcp } from "../harness";
import { Composer } from "./Composer";
import { GuardPill, useLeaseRemaining } from "./GuardPill";
import { IconSidebar } from "./Icons";
import { WorkspacePicker, collectKnownProjects } from "./WorkspacePicker";
import { shortcutLabel } from "./shortcuts";
import { WelcomeGreeting } from "./WelcomeGreeting";

export function EmptyState({ draggingFiles = false }: { draggingFiles?: boolean }) {
  const shortcuts = useApp((state) => state.settings.shortcuts);
  const guard = useApp((state) => state.guard);
  const harnessStatuses = useApp((state) => state.harnessStatuses);
  const welcomeTab = useApp((state) => state.welcomeTab);
  const recentProjects = useApp((state) => state.recentProjects);
  const managedProjects = useApp((state) => state.workspace.managedProjects);
  const sessions = useApp((state) => state.sessions);
  const sidebarCollapsed = useApp((state) => state.workspace.sidebarCollapsed);
  const { setWelcomeCwd, addProject, toggleSidebarCollapsed } = useApp.getState();
  const leaseRemaining = useLeaseRemaining(guard);

  const knownProjects = useMemo(
    () =>
      collectKnownProjects(
        recentProjects,
        managedProjects,
        sessions.map((item) => item.cwd),
        welcomeTab.cwd || null,
      ),
    [recentProjects, managedProjects, sessions, welcomeTab.cwd],
  );

  const handlePickOther = async () => {
    const cwd = await bridge.pickDirectory();
    if (cwd) {
      addProject(cwd);
      setWelcomeCwd(cwd);
    }
  };

  return (
    <div className="welcome-home flex h-full flex-col bg-canvas">
      <div
        data-tauri-drag-region
        className={`flex h-12 shrink-0 items-center justify-between px-4 ${sidebarCollapsed ? "pl-[76px]" : ""}`}
      >
        <div className="flex items-center">
          {sidebarCollapsed && (
            <button
              type="button"
              onClick={() => toggleSidebarCollapsed()}
              title={`展开侧边栏 (${shortcutLabel("sidebar", shortcuts)})`}
              aria-label="展开侧边栏"
              className="flex h-7 w-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconSidebar size={16} />
            </button>
          )}
          {sidebarCollapsed && <TaskEntry compact />}
        </div>
        <div className="flex shrink-0 items-center">
          {isAcp(welcomeTab.harness) ? (
            <span className="rounded-full px-2 py-0.5 text-[11px] text-muted">
              {harnessLabel(welcomeTab.harness)} {harnessStatuses[welcomeTab.harness]?.version ?? ""}
            </span>
          ) : <GuardPill guard={guard} leaseRemaining={leaseRemaining} />}
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <div className="@container flex min-h-40 w-full flex-1 items-center justify-center">
          <WelcomeGreeting />
        </div>
        <div className="welcome-composer relative mx-auto w-full max-w-[800px] shrink-0 px-6 pb-5">
          <div className="mb-2 flex items-center justify-start gap-2">
            <WorkspacePicker
              selectedCwd={welcomeTab.cwd || null}
              projects={knownProjects}
              onSelect={(cwd) => setWelcomeCwd(cwd)}
              onPickOther={handlePickOther}
            />
          </div>

          <Composer tab={welcomeTab} draggingOver={draggingFiles} />
        </div>
      </div>
    </div>
  );
}
