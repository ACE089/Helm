import { useEffect, useState } from "react";
import { useApp } from "../../app-store";
import {
  countActiveCloudRuns,
  countPendingCloudApprovals,
  useCloudStore,
} from "../../cloud/store";
import type {
  CloudSection,
  HostId,
  SyncDirection,
  WorkflowId,
  WorkspaceCopyId,
  WorkspaceEntryMode,
} from "../../cloud/types";
import { useWorkflowStore } from "../../cloud/workflow-store";
import { msg, useUiLanguage } from "../../locale";
import {
  IconCloud,
  IconDiagram,
  IconFolderTree,
  IconHistory,
  IconRefresh,
  IconSliders,
} from "../Icons";
import { SelectionThumb } from "../SelectionMotion";
import { HostsSection } from "./hosts/HostsSection";
import { RunsApprovalsSection } from "./runs/RunsApprovalsSection";
import { WorkflowCanvasView } from "./workflow/WorkflowCanvasView";
import { WorkspacesSection } from "./workspaces/WorkspacesSection";
import "./cloud.css";

export function CloudPage() {
  useUiLanguage();
  const isPageActive = useApp((s) => s.tasksOpen && s.globalPage === "cloud");
  const cloudTarget = useApp((s) => s.cloudTarget);

  const activeSection = useCloudStore((s) => s.activeSection);
  const loaded = useCloudStore((s) => s.loaded);
  const loading = useCloudStore((s) => s.loading);
  const hosts = useCloudStore((s) => s.hosts);
  const approvals = useCloudStore((s) => s.approvals);
  const runs = useCloudStore((s) => s.runs);
  const {
    setActiveSection,
    refreshAll,
    selectHost,
    selectWorkspace,
    selectRun,
  } = useCloudStore.getState();

  const [pendingEntryRequest, setPendingEntryRequest] = useState<{
    mode: WorkspaceEntryMode;
    localCwd?: string;
    hostId?: HostId;
  } | null>(null);
  const [pendingSyncDirection, setPendingSyncDirection] = useState<SyncDirection | null>(null);
  const [workflowContext, setWorkflowContext] = useState<{
    hostId?: HostId;
    workspaceCopyId?: WorkspaceCopyId;
    workflowId?: WorkflowId;
    openTemplate?: boolean;
  }>({});

  useEffect(() => {
    if (!isPageActive) return;
    if (!loaded) {
      void refreshAll();
    }
    if (!useWorkflowStore.getState().loaded) {
      void useWorkflowStore.getState().refreshWorkflows();
    }
  }, [isPageActive, loaded, refreshAll]);

  // Apply deep links from project menus, Header, or notifications
  useEffect(() => {
    if (!cloudTarget) return;
    if (cloudTarget.hostId) selectHost(cloudTarget.hostId);
    if (cloudTarget.workspaceCopyId) selectWorkspace(cloudTarget.workspaceCopyId);
    if (cloudTarget.runId) selectRun(cloudTarget.runId);
    if (cloudTarget.section) {
      setActiveSection(cloudTarget.section);
    } else if (cloudTarget.workflowId || cloudTarget.action === "newWorkflow") {
      setActiveSection("workflows");
    } else if (cloudTarget.runId || cloudTarget.approvalId) {
      setActiveSection("runs");
    } else {
      setActiveSection("workspaces");
    }

    if (cloudTarget.action === "continueInCloud") {
      setPendingEntryRequest({
        mode: "continueInCloud",
        localCwd: cloudTarget.localProjectCwd,
        hostId: cloudTarget.hostId,
      });
    } else if (cloudTarget.action === "compare" || cloudTarget.action === "pull") {
      setPendingSyncDirection("toLocal");
    } else if (cloudTarget.action === "send") {
      setPendingSyncDirection("toRemote");
    } else if (cloudTarget.action === "newWorkflow" || cloudTarget.workflowId) {
      setWorkflowContext({
        hostId: cloudTarget.hostId,
        workspaceCopyId: cloudTarget.workspaceCopyId,
        workflowId: cloudTarget.workflowId,
        openTemplate: cloudTarget.action === "newWorkflow",
      });
    }

    useApp.setState({ cloudTarget: undefined });
  }, [cloudTarget, selectHost, selectWorkspace, selectRun, setActiveSection]);

  const pendingApprovals = countPendingCloudApprovals(approvals);
  const activeRuns = countActiveCloudRuns(runs);
  const connectedHosts = hosts.filter((h) => h.connectionState === "connected").length;

  const tabs: Array<{ id: CloudSection; label: string; icon: React.ReactNode; badge?: number; badgeTone?: string }> = [
    { id: "workspaces", label: msg("工作区"), icon: <IconFolderTree size={13.5} /> },
    { id: "workflows", label: msg("工作流"), icon: <IconDiagram size={13.5} /> },
    {
      id: "runs",
      label: msg("审批与运行"),
      icon: <IconHistory size={13.5} />,
      badge: pendingApprovals > 0 ? pendingApprovals : activeRuns > 0 ? activeRuns : undefined,
      badgeTone: pendingApprovals > 0 ? "bg-warn-soft text-warn" : "bg-blue-soft text-blue",
    },
    { id: "hosts", label: msg("主机"), icon: <IconSliders size={13.5} /> },
  ];

  return (
    <div className="cloud-page">
      <header data-tauri-drag-region className="cloud-header">
        <div className="flex min-w-0 items-center gap-2.5">
          <IconCloud size={17} className="shrink-0 text-muted" />
          <h1 className="text-[15px] font-semibold tracking-tight text-ink-strong">{msg("云端")}</h1>
        </div>

        <div role="tablist" aria-label={msg("云端导航")} className="seg-track p-[3px]">
          <SelectionThumb value={activeSection} />
          {tabs.map((tab) => {
            const active = activeSection === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveSection(tab.id)}
                className={`inline-flex h-7 items-center justify-center gap-1.5 rounded-[7px] px-3 text-ui-sm font-medium transition-colors ${
                  active ? "seg-thumb text-ink-strong" : "text-muted hover:text-ink"
                }`}
              >
                {tab.icon}
                <span>{tab.label}</span>
                {tab.badge != null && (
                  <span className={`rounded-full px-1.5 py-px text-[10px] font-semibold tabular-nums ${tab.badgeTone}`}>
                    {tab.badge > 99 ? "99+" : tab.badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        <div className="flex items-center gap-2">
          <span className="cloud-host-count inline-flex items-center gap-2 text-ui-xs text-muted tabular-nums">
            <span className={`size-1.5 rounded-full ${connectedHosts ? "bg-ok" : "bg-subtle"}`} />
            {msg("{connected}/{total} 主机在线", { connected: connectedHosts, total: hosts.length })}
          </span>
          <button
            type="button"
            disabled={loading}
            title={msg("刷新云端状态")}
            aria-label={msg("刷新云端状态")}
            onClick={() => {
              void refreshAll();
              void useWorkflowStore.getState().refreshWorkflows();
            }}
            className="cloud-icon-btn"
          >
            <IconRefresh size={14} />
          </button>
        </div>
      </header>

      <div className="cloud-body">
        {activeSection === "workspaces" && (
          <WorkspacesSection
            active={isPageActive && activeSection === "workspaces"}
            pendingEntryRequest={pendingEntryRequest}
            onClearPendingEntry={() => setPendingEntryRequest(null)}
            pendingSyncDirection={pendingSyncDirection}
            onClearPendingSync={() => setPendingSyncDirection(null)}
            onOpenWorkflowForWorkspace={(ws) => {
              setWorkflowContext({ hostId: ws.hostId, workspaceCopyId: ws.workspaceCopyId });
              setActiveSection("workflows");
            }}
            onOpenRuns={() => setActiveSection("runs")}
          />
        )}

        {activeSection === "workflows" && (
          <WorkflowCanvasView
            visible={isPageActive && activeSection === "workflows"}
            initialHostId={workflowContext.hostId}
            initialWorkspaceCopyId={workflowContext.workspaceCopyId}
            initialWorkflowId={workflowContext.workflowId}
            initialOpenTemplate={workflowContext.openTemplate}
            onConsumeWorkflowContext={() => setWorkflowContext({})}
            onOpenHostSettings={(hostId) => {
              selectHost(hostId);
              setActiveSection("hosts");
            }}
            onOpenRunReport={(runId) => {
              selectRun(runId);
              setActiveSection("runs");
            }}
            onOpenWorkspace={(workspaceCopyId) => {
              selectWorkspace(workspaceCopyId);
              setActiveSection("workspaces");
            }}
          />
        )}

        {activeSection === "runs" && (
          <RunsApprovalsSection
            active={isPageActive && activeSection === "runs"}
            onOpenHost={(hostId) => {
              selectHost(hostId);
              setActiveSection("hosts");
            }}
            onOpenWorkspace={(workspaceCopyId) => {
              selectWorkspace(workspaceCopyId);
              setActiveSection("workspaces");
            }}
          />
        )}

        {activeSection === "hosts" && (
          <HostsSection active={isPageActive && activeSection === "hosts"} />
        )}
      </div>
    </div>
  );
}
