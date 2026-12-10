import { useId, useMemo } from "react";
import { bridge } from "../bridge";
import { useApp } from "../app-store";
import { harnessLabel, isAcp } from "../harness";
import { Composer } from "./Composer";
import { GuardPill, useLeaseRemaining } from "./GuardPill";
import { IconSidebar } from "./Icons";
import { WorkspacePicker, collectKnownProjects } from "./WorkspacePicker";
import { shortcutLabel } from "./shortcuts";

const HELM_SPOKE_ANGLES = [0, 60, 120, 180, 240, 300] as const;

function greetingForHour(hour: number): string {
  if (hour >= 5 && hour <= 11) return "早上好，接下来想做什么？";
  if (hour >= 12 && hour <= 17) return "下午好，接下来想做什么？";
  if (hour >= 18 && hour <= 22) return "晚上好，接下来想做什么？";
  return "夜深了，接下来想做什么？";
}

function HelmMark() {
  const gradId = useId();
  const fill = `url(#${gradId})`;

  return (
    <svg
      width={56}
      height={56}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      className="text-ink"
    >
      <defs>
        <linearGradient
          id={gradId}
          gradientUnits="userSpaceOnUse"
          x1="32"
          y1="4"
          x2="32"
          y2="60"
        >
          <stop offset="0%" stopColor="currentColor" stopOpacity={0.34} />
          <stop offset="100%" stopColor="currentColor" stopOpacity={0.07} />
        </linearGradient>
      </defs>
      <circle cx="32" cy="32" r="18" stroke={fill} strokeWidth="4.6" />
      <circle cx="32" cy="32" r="6.2" fill={fill} />
      {HELM_SPOKE_ANGLES.map((deg) => (
        <g key={deg} transform={`rotate(${deg} 32 32)`}>
          <rect x="29.8" y="16" width="4.4" height="10.2" fill={fill} />
          <rect x="29.8" y="4.2" width="4.4" height="7.8" rx="1.4" fill={fill} />
        </g>
      ))}
    </svg>
  );
}

export function EmptyState({ draggingFiles = false }: { draggingFiles?: boolean }) {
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
    <div className="flex h-full flex-col bg-canvas">
      <div
        data-tauri-drag-region
        className={`flex h-12 shrink-0 items-center justify-between px-4 ${sidebarCollapsed ? "pl-[76px]" : ""}`}
      >
        <div className="flex items-center">
          {sidebarCollapsed && (
            <button
              type="button"
              onClick={() => toggleSidebarCollapsed()}
              title={`展开侧边栏 (${shortcutLabel("sidebar")})`}
              aria-label="展开侧边栏"
              className="flex h-7 w-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconSidebar size={16} />
            </button>
          )}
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
        <div className="mx-auto my-auto w-full max-w-[760px] px-6 pb-14 pt-6">
          <div className="mb-6 flex flex-col items-center select-none">
            <HelmMark />
            <h1 className="mt-3.5 text-center text-[24px] font-medium tracking-[-0.02em] text-ink/90 sm:text-[26px]">
              {greetingForHour(new Date().getHours())}
            </h1>
          </div>

          <div className="mb-2 flex items-center justify-start px-1.5">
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
