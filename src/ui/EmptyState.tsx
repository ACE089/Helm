import { useMemo } from "react";
import { bridge } from "../bridge";
import { canLaunchClaude, useApp } from "../app-store";
import { HARNESSES, isPluginId, harnessLabel, isAcp, type HarnessId } from "../harness";
import { msg } from "../locale";
import { AuthCard } from "./AuthCard";
import { Composer } from "./Composer";
import { GuardPill, useLeaseRemaining } from "./GuardPill";
import { IconRefresh } from "./Icons";
import { WorkspacePicker, collectKnownProjects } from "./WorkspacePicker";
import { WelcomeGreeting } from "./WelcomeGreeting";

export function EmptyState({
  draggingFiles = false,
  covered = false,
}: {
  draggingFiles?: boolean;
  covered?: boolean;
}) {
  const needsLogin = useApp((state) => canLaunchClaude(state) && state.authLoggedIn === false && !state.provider?.activeProfileId);
  const guard = useApp((state) => state.guard);
  const guardEnabled = useApp((state) => state.guardEnabled === true);
  const harnessStatuses = useApp((state) => state.harnessStatuses);
  const detecting = useApp((state) => state.detectingHarnesses);
  const claudeAvailability = useApp((state): "yes" | "no" | "unknown" =>
    state.guardEnabled === true ? "yes"
      : state.guardEnabled === false ? (state.localClaudeBin ? "yes" : state.localClaudeBin === null ? "no" : "unknown")
        : "unknown");
  const welcomeTab = useApp((state) => state.welcomeTab);
  const recentProjects = useApp((state) => state.recentProjects);
  const managedProjects = useApp((state) => state.workspace.managedProjects);
  const archivedIds = useApp((state) => state.workspace.archivedIds);
  const sessions = useApp((state) => state.sessions);
  const { setWelcomeCwd, addProject, refreshEnvironments, setSettingsOpen } = useApp.getState();
  const availability = (id: HarnessId): "yes" | "no" | "unknown" =>
    id === "claude" ? claudeAvailability : harnessStatuses[id] === undefined ? "unknown" : harnessStatuses[id]?.installed ? "yes" : "no";
  const allUnavailable = HARNESSES.every((item) => availability(item.id) === "no");
  const currentUnavailable =
    (isPluginId(welcomeTab.harness) && harnessStatuses[welcomeTab.harness]?.installed === false) ||
    availability(welcomeTab.harness) === "no";
  const INSTALL_COMMAND: Record<HarnessId, string> = { claude: "claude", codex: "codex", antigravity: "agy", pi: msg("pi 和 pi-acp"), opencode: "opencode", kimi: "kimi" };
  const leaseRemaining = useLeaseRemaining(guard, guardEnabled && !isAcp(welcomeTab.harness));

  const knownProjects = useMemo(
    () =>
      collectKnownProjects(
        recentProjects,
        managedProjects,
        sessions.filter(item => !archivedIds.includes(item.id)).map(item => item.cwd),
        welcomeTab.cwd || null,
      ),
    [recentProjects, managedProjects, archivedIds, sessions, welcomeTab.cwd],
  );

  const handlePickOther = async () => {
    const cwd = await bridge.pickDirectory();
    if (cwd) {
      addProject(cwd);
      setWelcomeCwd(cwd);
    }
  };

  return (
    <div className="welcome-home helm-sheet flex h-full flex-col overflow-hidden">
      <div
        data-tauri-drag-region
        className="flex h-12 shrink-0 items-center justify-end px-4"
      >
        <div className="flex shrink-0 items-center">
          {isAcp(welcomeTab.harness) ? (
            <span className="rounded-full px-2 py-0.5 text-ui-xs text-muted">
              {harnessLabel(welcomeTab.harness)} {harnessStatuses[welcomeTab.harness]?.version ?? ""}
            </span>
          ) : guardEnabled ? <GuardPill guard={guard} leaseRemaining={leaseRemaining} /> : null}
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

          {(allUnavailable || currentUnavailable) && (
            <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-muted">
              {HARNESSES.filter((item) => availability(item.id) === "no" && (allUnavailable || item.id === welcomeTab.harness)).map((item) => (
                <span key={item.id}>
                  {msg("{label} 未安装：请安装 {command} 命令后重新检测，", { label: item.label, command: INSTALL_COMMAND[item.id] })}
                  <button
                    type="button"
                    onClick={() => setSettingsOpen(true, isPluginId(item.id) ? "harness-plugins" : item.id)}
                    className="text-ink underline-offset-2 hover:underline"
                  >
                    {msg("查看 {label} 设置", { label: item.label })}
                  </button>
                </span>
              ))}
              <button
                type="button"
                disabled={detecting}
                onClick={() => void refreshEnvironments()}
                className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-60"
              >
                <IconRefresh size={11} className={detecting ? "animate-spin" : ""} />
                {detecting ? msg("检测中…") : msg("重新检测")}
              </button>
            </div>
          )}

          {needsLogin && !isAcp(welcomeTab.harness) && <AuthCard tab={welcomeTab} />}
          <Composer tab={welcomeTab} draggingOver={draggingFiles} visible={!covered} />
        </div>
      </div>
    </div>
  );
}
