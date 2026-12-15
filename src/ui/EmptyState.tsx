import { TaskEntry } from "./TaskEntry";
import { useMemo } from "react";
import { bridge } from "../bridge";
import { canLaunchClaude, useApp } from "../app-store";
import { HARNESSES, isPluginId, harnessLabel, isAcp, type HarnessId } from "../harness";
import { t } from "../locale";
import { AuthCard } from "./AuthCard";
import { Composer } from "./Composer";
import { GuardPill, useLeaseRemaining } from "./GuardPill";
import { HarnessIcon, IconRefresh, IconSidebar } from "./Icons";
import { WorkspacePicker, collectKnownProjects } from "./WorkspacePicker";
import { shortcutLabel } from "./shortcuts";
import { WelcomeGreeting } from "./WelcomeGreeting";

export function EmptyState({ draggingFiles = false }: { draggingFiles?: boolean }) {
  const shortcuts = useApp((state) => state.settings.shortcuts);
  const needsLogin = useApp((state) => canLaunchClaude(state) && state.authLoggedIn === false && !state.provider?.activeProfileId);
  const guard = useApp((state) => state.guard);
  const guardEnabled = useApp((state) => state.guardEnabled === true);
  const harnessStatuses = useApp((state) => state.harnessStatuses);
  const needsHarnessChoice = useApp((state) => state.needsHarnessChoice);
  const detecting = useApp((state) => state.detectingHarnesses);
  const claudeAvailability = useApp((state): "yes" | "no" | "unknown" =>
    state.guardEnabled === true ? "yes"
      : state.guardEnabled === false ? (state.localClaudeBin ? "yes" : state.localClaudeBin === null ? "no" : "unknown")
        : "unknown");
  const guardMode = useApp((state) => state.guardEnabled === true);
  const guardCanLaunch = useApp((state) => state.guard?.canLaunch === true);
  const welcomeTab = useApp((state) => state.welcomeTab);
  const recentProjects = useApp((state) => state.recentProjects);
  const managedProjects = useApp((state) => state.workspace.managedProjects);
  const sessions = useApp((state) => state.sessions);
  const sidebarCollapsed = useApp((state) => state.workspace.sidebarCollapsed);
  const { setWelcomeCwd, addProject, toggleSidebarCollapsed, setHarness, refreshEnvironments, setSettingsOpen } = useApp.getState();
  const availability = (id: HarnessId): "yes" | "no" | "unknown" =>
    id === "claude" ? claudeAvailability : harnessStatuses[id] === undefined ? "unknown" : harnessStatuses[id]?.installed ? "yes" : "no";
  const showChooser = needsHarnessChoice || (isPluginId(welcomeTab.harness) && !harnessStatuses[welcomeTab.harness]?.installed) || availability(welcomeTab.harness) === "no";
  const allUnavailable = HARNESSES.every((item) => availability(item.id) === "no");
  const stateLabel = (id: HarnessId, state: "yes" | "no" | "unknown") =>
    state === "no" ? t("statusMissing")
      : state === "unknown" ? (detecting ? t("statusDetecting") : t("statusUnconfirmed"))
        : id === "claude" && guardMode && !guardCanLaunch ? t("statusNeedsCheck") : t("statusDetected");
  const INSTALL_COMMAND: Record<HarnessId, string> = { claude: "claude", codex: "codex", antigravity: "agy", pi: "pi 和 pi-acp", opencode: "opencode" };
  const harnessIcon = (id: HarnessId) =>
    <HarnessIcon id={id} size={14} />;
  const leaseRemaining = useLeaseRemaining(guard, guardEnabled && !isAcp(welcomeTab.harness));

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
    <div className="welcome-home helm-sheet flex h-full flex-col overflow-hidden">
      <div
        data-tauri-drag-region
        className={`flex h-12 shrink-0 items-center justify-between px-4 ${sidebarCollapsed ? "pl-[72px]" : ""}`}
      >
        <div className="flex items-center gap-1">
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

          {showChooser && (
            <div className="mb-2 flex flex-wrap items-center gap-1.5 text-[12px]" role="group" aria-label={t("chooserLabel")}>
              {HARNESSES.map((item) => {
                const state = availability(item.id);
                const active = welcomeTab.harness === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    disabled={state === "no"}
                    aria-pressed={active}
                    onClick={() => setHarness(item.id)}
                    title={state === "no" ? t("missingTitle", undefined, { label: item.label, command: INSTALL_COMMAND[item.id] }) : undefined}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                      active ? "border-line-strong bg-active text-ink" : "border-line text-muted hover:bg-hover hover:text-ink"
                    }`}
                  >
                    {harnessIcon(item.id)}
                    <span>{item.label}</span>
                    <span className="text-[11px] text-subtle">{stateLabel(item.id, state)}</span>
                  </button>
                );
              })}
              <button
                type="button"
                disabled={detecting}
                onClick={() => void refreshEnvironments()}
                className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-60"
              >
                <IconRefresh size={12} className={detecting ? "animate-spin" : ""} />
                {detecting ? t("rescanning") : t("rescan")}
              </button>
              {HARNESSES.filter((item) => availability(item.id) === "no" && (allUnavailable || item.id === welcomeTab.harness)).map((item) => (
                <span key={item.id} className="basis-full text-[11.5px] text-muted">
                  {t("installHint", undefined, { label: item.label, command: INSTALL_COMMAND[item.id] })}
                  <button
                    type="button"
                    onClick={() => setSettingsOpen(true, isPluginId(item.id) ? "harness-plugins" : item.id)}
                    className="text-ink underline-offset-2 hover:underline"
                  >
                    {t("viewSettings", undefined, { label: item.label })}
                  </button>
                </span>
              ))}
            </div>
          )}

          {needsLogin && !isAcp(welcomeTab.harness) && <AuthCard tab={welcomeTab} />}
          <Composer tab={welcomeTab} draggingOver={draggingFiles} />
        </div>
      </div>
    </div>
  );
}
