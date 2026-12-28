import { useApp } from "../app-store";
import { bridge } from "../bridge";

export async function startPrimaryNewChat(): Promise<void> {
  const state = useApp.getState();
  const activeCwd = state.activeTabId ? state.tabs[state.activeTabId]?.cwd : undefined;
  const selected = state.workspace.sidebarView === "cards" && state.workspace.sidebarTab === "active" && state.sidebarProject;
  const cwd = selected || activeCwd || state.workspace.managedProjects.find(Boolean) || state.recentProjects.find(Boolean) ||
    state.sessions.find((session) => session.cwd)?.cwd || Object.values(state.tabs).find((tab) => tab.cwd)?.cwd ||
    state.workspace.worktreeSpaces[0]?.parentCwd || await bridge.pickDirectory();
  if (cwd) useApp.getState().newChat(cwd);
}
