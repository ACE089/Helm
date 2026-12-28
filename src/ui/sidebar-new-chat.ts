import { useApp, type AppState } from "../app-store";
import { bridge } from "../bridge";
import { resolveTopLevelProjectCwd } from "../sidebar-order";

export function resolvePrimaryNewChatCwd(
  state: Pick<
    AppState,
    | "workspace"
    | "activeTabId"
    | "tasksOpen"
    | "tabs"
    | "welcomeTab"
    | "recentProjects"
    | "sessions"
    | "sidebarProject"
  > = useApp.getState(),
): string | undefined {
  const archived = new Set(state.workspace.archivedIds);
  const active = state.activeTabId ? state.tabs[state.activeTabId] : undefined;
  const activeCwd = active && !archived.has(active.chat.sessionId ?? active.id) && active.cwd;
  const welcomeCwd = !state.activeTabId && !state.tasksOpen && state.welcomeTab.cwd;
  const selected =
    state.workspace.sidebarView === "cards" &&
    state.workspace.sidebarTab === "active" &&
    state.sidebarProject;
  return (
    selected ||
    activeCwd ||
    welcomeCwd ||
    state.recentProjects.find(Boolean) ||
    state.workspace.managedProjects.find(Boolean) ||
    state.sessions.find((session) => session.cwd && !archived.has(session.id))?.cwd ||
    Object.values(state.tabs).find(
      (tab) => tab.cwd && !archived.has(tab.chat.sessionId ?? tab.id),
    )?.cwd ||
    state.workspace.worktreeSpaces[0]?.parentCwd
  );
}

export function startSidebarChat(cwd: string, selectProject = false): void {
  const state = useApp.getState();
  state.newChat(cwd);
  const { activeTabId, tabs, workspace } = useApp.getState();
  const tab = activeTabId ? tabs[activeTabId] : null;
  if (!tab || tab.cwd !== cwd) return;
  if (workspace.sidebarTab !== "active") state.setSidebarTab("active");
  if (workspace.sidebarView === "cards" && (selectProject || state.sidebarProject)) {
    state.setSidebarProject(resolveTopLevelProjectCwd(cwd, workspace.worktreeSpaces));
  }
  if (workspace.sidebarHarnessFilter !== "all" && workspace.sidebarHarnessFilter !== tab.harness) {
    state.setSidebarHarnessFilter("all");
  }
}

export async function startPrimaryNewChat(): Promise<void> {
  const cwd = resolvePrimaryNewChatCwd(useApp.getState()) || (await bridge.pickDirectory());
  if (cwd) startSidebarChat(cwd);
}
