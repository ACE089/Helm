import { useEffect, useMemo, useState } from "react";
import type {
  AgentConfigStatus,
  CloudHost,
  EdgeId,
  HostId,
  NodeId,
  PreflightDiagnostic,
  PreflightQuickFix,
  PublishMode,
  RemoteAgentId,
  RemotePermissionMode,
  WorkflowDraft,
  WorkflowEdge,
  WorkflowEdgeCondition,
  WorkflowNode,
  WorkflowNodeConfig,
  WorkflowTriggerConfig,
  WorkflowValidationResult,
  WorkspaceCopy,
  WorkspaceCopyId,
} from "../../../cloud/types";
import {
  isReworkEdge,
  WORKFLOW_NODE_META,
} from "../../../cloud/workflow-graph";
import { useWorkflowStore } from "../../../cloud/workflow-store";
import { useApp } from "../../../app-store";
import type { ScheduleRuntime } from "../../../schedule";
import { WEEKDAYS } from "../../../schedule";
import { msg, uiLanguage } from "../../../locale";
import { Alert } from "../../Alert";
import { Disclosure } from "../../AnimatedHeight";
import {
  IconArrowRight,
  IconCheckCircle,
  IconChevronDown,
  IconPlus,
  IconRotateCcw,
  IconTrash,
  IconX,
} from "../../Icons";
import { ScheduleRuntimePicker } from "../../ScheduleRuntimePicker";
import { SelectionThumb } from "../../SelectionMotion";
import { SettingSelect } from "../../SettingSelect";
import { WorkflowNodeIcon } from "./WorkflowNodeCard";

export interface WorkflowInspectorProps {
  draft: WorkflowDraft;
  validation: WorkflowValidationResult | null;
  hosts: readonly CloudHost[];
  workspaces: readonly WorkspaceCopy[];
  agentStatuses: readonly AgentConfigStatus[];
  selectedNode: WorkflowNode | null;
  selectedEdge: WorkflowEdge | null;
  onSelectNode: (nodeId: NodeId | null) => void;
  onFocusNode: (nodeId: NodeId) => void;
  onCloseDrawer?: () => void;
  onUpdateDraftMeta: (
    patch: Partial<
      Pick<
        WorkflowDraft,
        "name" | "description" | "hostId" | "workspaceCopyId" | "publishMode" | "publishScope" | "trigger"
      >
    >,
  ) => void;
  onUpdateNode: (nodeId: NodeId, patch: { title?: string; config?: WorkflowNodeConfig }) => void;
  onSetPublishMode: (mode: PublishMode) => void;
  onConnectOutcome: (
    fromId: NodeId,
    toId: NodeId,
    condition: WorkflowEdgeCondition,
    maxRework?: number | null,
  ) => void;
  onDeleteEdge: (edgeId: EdgeId) => void;
  onRequestDeleteNode: (nodeId: NodeId) => void;
  onAddParallelAfter: (nodeId: NodeId) => void;
  onApplyQuickFix: (fix: PreflightQuickFix) => void;
  onOpenHostSettings?: (hostId: HostId) => void;
  onOpenWorkspace?: (workspaceCopyId: WorkspaceCopyId) => void;
}

function weekdayShort(day: number): string {
  return new Date(2024, 0, 7 + day).toLocaleDateString(uiLanguage(), { weekday: "short" });
}

function conditionLabel(cond: WorkflowEdgeCondition): string {
  switch (cond) {
    case "always":
      return msg("完成后继续");
    case "onSuccess":
      return msg("通过后去向");
    case "onFailure":
      return msg("失败后去向");
    case "onApproved":
      return msg("审阅通过后去向");
    case "onRework":
      return msg("需要修改时退回");
    case "onChanges":
      return msg("有变更时去向");
    case "onNoChanges":
      return msg("无变更时去向");
  }
}

function AdvancedToggle({
  open,
  onToggle,
  label,
}: {
  open: boolean;
  onToggle: () => void;
  label?: string;
}) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      className="flex w-full items-center justify-between rounded-lg px-1 py-1.5 text-[12px] font-medium text-muted transition-colors hover:text-ink"
    >
      <span>{label ?? msg("高级设置")}</span>
      <IconChevronDown
        size={13}
        className={`transition-transform duration-150 ${open ? "rotate-180" : ""}`}
      />
    </button>
  );
}

function defaultOnceAtMs(): number {
  const next = new Date(Date.now() + 60 * 60_000);
  next.setSeconds(0, 0);
  return next.getTime();
}

function formatDateTimeLocal(ms?: number | null): string {
  if (ms == null || !Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function TriggerFields({
  trigger,
  onChange,
  showAdvanced,
}: {
  trigger: WorkflowTriggerConfig;
  onChange: (next: WorkflowTriggerConfig) => void;
  showAdvanced: boolean;
}) {
  const modeOptions = [
    ["manual", msg("手动")],
    ["once", msg("仅一次")],
    ["daily", msg("每天")],
    ["weekly", msg("每周")],
    ["monthly", msg("每月")],
  ] as const;
  const activeMode = trigger.mode === "cron" ? "daily" : trigger.mode;
  const weekdays = trigger.weekdays ?? [1, 2, 3, 4, 5];
  const isWorkdays = weekdays.length === 5 && !weekdays.includes(0) && !weekdays.includes(6);

  return (
    <div className="space-y-2.5">
      <div className="seg-track flex flex-wrap p-[3px]">
        <SelectionThumb value={activeMode} />
        {modeOptions.map(([id, label]) => (
          <button
            key={id}
            type="button"
            aria-pressed={activeMode === id}
            onClick={() =>
              onChange({
                ...trigger,
                mode: id,
                atMs: id === "once" ? (trigger.atMs ?? defaultOnceAtMs()) : null,
                time: id === "manual" || id === "once" ? null : trigger.time ?? "01:00",
                weekdays: id === "weekly" ? (trigger.weekdays?.length ? trigger.weekdays : [1, 2, 3, 4, 5]) : trigger.weekdays,
                dayOfMonth: id === "monthly" ? (trigger.dayOfMonth ?? 1) : trigger.dayOfMonth,
              })
            }
            className={`h-7 flex-1 rounded-[7px] px-2 text-[11.5px] font-medium ${
              activeMode === id ? "seg-thumb text-ink-strong" : "text-muted"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {activeMode === "once" && (
        <div className="flex flex-col gap-1.5">
          <input
            type="datetime-local"
            aria-label={msg("单次执行时间")}
            value={formatDateTimeLocal(trigger.atMs)}
            onChange={(e) => {
              const parsed = e.target.value ? Date.parse(e.target.value) : NaN;
              onChange({
                ...trigger,
                atMs: Number.isFinite(parsed) ? parsed : null,
              });
            }}
            className="drawer-field h-9 w-full px-3 text-[12.5px] tabular-nums outline-none"
          />
          <span className="text-[11.5px] text-subtle">{trigger.timezone}</span>
        </div>
      )}

      {activeMode !== "manual" && activeMode !== "once" && (
        <div className="flex flex-col gap-2">
          {activeMode === "monthly" && (
            <SettingSelect
              fullWidth
              size="md"
              align="start"
              ariaLabel={msg("每月日期")}
              value={String(trigger.dayOfMonth ?? 1)}
              options={Array.from({ length: 31 }, (_, i) => ({
                value: String(i + 1),
                label: msg("每月 {day} 日", { day: i + 1 }),
              }))}
              onChange={(v) => onChange({ ...trigger, dayOfMonth: Number(v) })}
            />
          )}
          <div className="flex items-center gap-2">
            <input
              type="time"
              aria-label={msg("触发时间")}
              value={trigger.time ?? "01:00"}
              onChange={(e) => onChange({ ...trigger, time: e.target.value })}
              className="drawer-field h-9 min-w-0 flex-1 px-3 text-[12.5px] tabular-nums outline-none"
            />
            <span className="shrink-0 text-[11.5px] text-subtle">{trigger.timezone}</span>
          </div>
        </div>
      )}

      {activeMode === "weekly" && (
        <div className="flex flex-wrap items-center gap-1">
          {WEEKDAYS.map((d) => {
            const active = weekdays.includes(d);
            return (
              <button
                key={d}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  const next = active ? weekdays.filter((x) => x !== d) : [...weekdays, d];
                  if (next.length > 0) onChange({ ...trigger, weekdays: next });
                }}
                className="h-7 min-w-8 rounded-lg px-1.5 text-[11.5px] text-muted transition-colors hover:bg-hover aria-pressed:bg-blue-soft aria-pressed:font-medium aria-pressed:text-blue"
              >
                {weekdayShort(d)}
              </button>
            );
          })}
          <button
            type="button"
            aria-pressed={isWorkdays}
            onClick={() => onChange({ ...trigger, weekdays: [1, 2, 3, 4, 5] })}
            className="h-7 rounded-lg px-2 text-[11.5px] text-muted transition-colors hover:bg-hover aria-pressed:bg-blue-soft aria-pressed:font-medium aria-pressed:text-blue"
          >
            {msg("工作日")}
          </button>
        </div>
      )}

      <Disclosure>
        {showAdvanced && (
          <div className="drawer-group space-y-3 p-3 text-[12px]">
            <label className="flex flex-col gap-1.5">
              <span className="text-muted">{msg("时区")}</span>
              <input
                type="text"
                value={trigger.timezone}
                onChange={(e) => onChange({ ...trigger, timezone: e.target.value })}
                className="drawer-field h-9 w-full px-3 font-mono text-[12px] outline-none"
              />
            </label>
            <div className="flex flex-col gap-1.5">
              <span className="text-muted">{msg("错过执行策略")}</span>
              <SettingSelect
                fullWidth
                size="md"
                align="start"
                ariaLabel={msg("错过执行策略")}
                value={trigger.misfirePolicy}
                options={[
                  { value: "catchUpOnce", label: msg("错过多次最多补一次") },
                  { value: "skip", label: msg("跳过错过窗口") },
                ]}
                onChange={(v) =>
                  onChange({ ...trigger, misfirePolicy: v as WorkflowTriggerConfig["misfirePolicy"] })
                }
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="text-muted">{msg("运行重叠策略")}</span>
              <SettingSelect
                fullWidth
                size="md"
                align="start"
                ariaLabel={msg("运行重叠策略")}
                value={trigger.overlapPolicy}
                options={[
                  { value: "skip", label: msg("不并发（已有运行则跳过）") },
                  { value: "queue", label: msg("排队等待上一轮结束") },
                  { value: "cancelPrevious", label: msg("取消上一轮并重新运行") },
                ]}
                onChange={(v) =>
                  onChange({ ...trigger, overlapPolicy: v as WorkflowTriggerConfig["overlapPolicy"] })
                }
              />
            </div>
          </div>
        )}
      </Disclosure>
    </div>
  );
}

function PublishGateNotice({
  host,
  onOpenHostSettings,
}: {
  host: CloudHost | null;
  onOpenHostSettings?: (hostId: HostId) => void;
}) {
  if (!host) return null;
  const isSandbox = host.capabilities?.isolationMode === "osSandbox";
  if (isSandbox) {
    return (
      <Alert variant="inline" tone="ok" compact>
        {msg("当前主机已具备 OS 级隔离沙箱，通过受信任测试后可预授权自动推送到新任务分支。")}
      </Alert>
    );
  }
  if (!host.allowSingleUserAutoPush) {
    return (
      <Alert variant="inline" tone="warn" compact>
        <div className="space-y-1.5">
          <p>
            {msg("单用户主机默认停在提交后待确认；开启后仍将剥离智能体凭据、禁用 Git 钩子并校验已测试树版本。")}
          </p>
          {onOpenHostSettings && (
            <button
              type="button"
              onClick={() => onOpenHostSettings(host.hostId)}
              className="inline-flex items-center gap-1 font-medium text-blue hover:underline"
            >
              <span>{msg("前往主机设置开启单用户自动推送许可")}</span>
              <IconArrowRight size={12} />
            </button>
          )}
        </div>
      </Alert>
    );
  }
  return (
    <Alert variant="inline" tone="warn" compact>
      {msg("单用户主机已明确开启自动推送许可：发布时仍将剥离智能体凭据、禁用 Git 钩子并只推新建任务分支。")}
    </Alert>
  );
}

function DiagnosticsSection({
  diagnostics,
  onFocusNode,
  onApplyQuickFix,
}: {
  diagnostics: readonly PreflightDiagnostic[];
  onFocusNode: (nodeId: NodeId) => void;
  onApplyQuickFix: (fix: PreflightQuickFix) => void;
}) {
  if (diagnostics.length === 0) {
    return (
      <div className="flex items-center gap-2 border-t border-line px-4 py-2.5 text-[12px] text-ok">
        <IconCheckCircle size={14} className="shrink-0" />
        <span>{msg("静态预检通过，可保存或启用版本")}</span>
      </div>
    );
  }

  return (
    <section
      aria-label={msg("预检诊断")}
      className="max-h-[210px] shrink-0 space-y-1.5 overflow-y-auto border-t border-line bg-surface/50 px-3.5 py-2.5"
    >
      <div className="flex items-center justify-between text-[11.5px] font-medium text-muted">
        <span>{msg("预检问题（{count}）", { count: diagnostics.length })}</span>
      </div>
      {diagnostics.map((d) => (
        <Alert
          key={d.id}
          variant="accent"
          tone={d.severity === "error" ? "danger" : "warn"}
          compact
        >
          <div>
            <button
              type="button"
              onClick={() => {
                if (d.nodeId) onFocusNode(d.nodeId);
              }}
              className="text-left leading-snug text-ink hover:underline"
            >
              {d.message}
            </button>
            {d.quickFix && (
              <div className="mt-1.5">
                <button
                  type="button"
                  onClick={() => onApplyQuickFix(d.quickFix!)}
                  className="helm-alert-btn !h-6 !px-2 !text-[11.5px] text-blue"
                >
                  {d.quickFix.label}
                </button>
              </div>
            )}
          </div>
        </Alert>
      ))}
    </section>
  );
}

export function WorkflowInspector(props: WorkflowInspectorProps) {
  const {
    draft,
    validation,
    hosts,
    workspaces,
    agentStatuses,
    selectedNode,
    selectedEdge,
    onSelectNode,
    onFocusNode,
    onCloseDrawer,
    onUpdateDraftMeta,
    onUpdateNode,
    onSetPublishMode,
    onConnectOutcome,
    onDeleteEdge,
    onRequestDeleteNode,
    onAddParallelAfter,
    onApplyQuickFix,
    onOpenHostSettings,
    onOpenWorkspace,
  } = props;

  const [showFlowAdvanced, setShowFlowAdvanced] = useState(false);
  const [showStepAdvanced, setShowStepAdvanced] = useState(false);
  const [newOutcomeCond, setNewOutcomeCond] = useState<WorkflowEdgeCondition>("onSuccess");
  const [newOutcomeTarget, setNewOutcomeTarget] = useState<string>("");
  const [newReworkMax, setNewReworkMax] = useState(2);

  useEffect(() => {
    if (!selectedNode) return;
    const supported = WORKFLOW_NODE_META[selectedNode.kind].supportedOutcomes;
    if (supported.length > 0 && !supported.includes(newOutcomeCond)) {
      setNewOutcomeCond(supported[0]);
      setNewOutcomeTarget("");
    }
  }, [selectedNode?.id, selectedNode?.kind, newOutcomeCond]);

  const currentHost = useMemo(
    () => hosts.find((h) => h.hostId === draft.hostId) ?? null,
    [hosts, draft.hostId],
  );
  const currentWorkspace = useMemo(
    () => workspaces.find((w) => w.hostId === draft.hostId && w.workspaceCopyId === draft.workspaceCopyId) ?? null,
    [workspaces, draft.hostId, draft.workspaceCopyId],
  );
  const hostWorkspaces = useMemo(
    () => workspaces.filter((w) => w.hostId === draft.hostId),
    [workspaces, draft.hostId],
  );

  const outgoingEdges = useMemo(
    () => (selectedNode ? draft.edges.filter((e) => e.from === selectedNode.id) : []),
    [draft.edges, selectedNode],
  );

  const targetNodeOptions = useMemo(() => {
    if (!selectedNode) return [];
    return draft.nodes
      .filter((n) => n.id !== selectedNode.id && n.kind !== "trigger")
      .map((n) => ({ value: n.id, label: n.title }));
  }, [draft.nodes, selectedNode]);

  const reworkTargetOptions = useMemo(() => {
    if (!selectedNode) return [];
    return draft.nodes
      .filter(
        (n) =>
          n.id !== selectedNode.id &&
          n.kind !== "trigger" &&
          n.kind !== "report" &&
          n.kind !== "commit" &&
          n.kind !== "push",
      )
      .map((n) => ({ value: n.id, label: n.title }));
  }, [draft.nodes, selectedNode]);

  const triggerNode = useMemo(
    () => draft.nodes.find((n) => n.kind === "trigger") ?? null,
    [draft.nodes],
  );
  const workspaceNode = useMemo(
    () => draft.nodes.find((n) => n.kind === "workspace") ?? null,
    [draft.nodes],
  );

  const syncTrigger = (nextTrigger: WorkflowTriggerConfig) => {
    if (triggerNode) {
      onUpdateNode(triggerNode.id, { config: { kind: "trigger", trigger: nextTrigger } });
    } else {
      onUpdateDraftMeta({ trigger: nextTrigger });
    }
  };

  // --- Edge inspector ---
  if (selectedEdge && !selectedNode) {
    const fromNode = draft.nodes.find((n) => n.id === selectedEdge.from);
    const toNode = draft.nodes.find((n) => n.id === selectedEdge.to);
    const rework = isReworkEdge(selectedEdge);
    return (
      <aside aria-label={msg("步骤属性")} className="wf-inspector">
        <header className="flex items-center justify-between gap-2 border-b border-line px-4 py-3">
          <div className="min-w-0">
            <div className="text-[13px] font-semibold text-ink-strong">{msg("连线去向")}</div>
            <div className="truncate text-[11.5px] text-muted">
              {fromNode?.title ?? selectedEdge.from} → {toNode?.title ?? selectedEdge.to}
            </div>
          </div>
          {onCloseDrawer && (
            <button type="button" aria-label={msg("收起属性面板")} onClick={onCloseDrawer} className="wf-icon-btn">
              <IconX size={15} />
            </button>
          )}
        </header>
        <div data-popover-bounds className="relative min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4">
          <div className="flex flex-col gap-1.5">
            <span className="text-[12px] font-medium text-muted">{msg("触发条件")}</span>
            <SettingSelect
              fullWidth
              size="md"
              align="start"
              ariaLabel={msg("连线条件")}
              value={selectedEdge.condition}
              options={(["always", "onSuccess", "onFailure", "onApproved", "onRework", "onChanges", "onNoChanges"] as const).map(
                (c) => ({ value: c, label: conditionLabel(c) }),
              )}
              onChange={(cond) =>
                onConnectOutcome(
                  selectedEdge.from,
                  selectedEdge.to,
                  cond as WorkflowEdgeCondition,
                  cond === "onRework" ? (selectedEdge.maxRework ?? 2) : null,
                )
              }
            />
          </div>
          {(rework || selectedEdge.condition === "onRework") && (
            <label className="flex flex-col gap-1.5">
              <span className="text-[12px] font-medium text-muted">{msg("最多返工次数")}</span>
              <input
                type="number"
                min={0}
                max={10}
                value={selectedEdge.maxRework ?? 2}
                onChange={(e) =>
                  onConnectOutcome(
                    selectedEdge.from,
                    selectedEdge.to,
                    selectedEdge.condition,
                    Math.max(0, Number(e.target.value) || 0),
                  )
                }
                className="drawer-field h-9 w-full px-3 text-[13px] tabular-nums outline-none"
              />
            </label>
          )}
          <button
            type="button"
            onClick={() => onDeleteEdge(selectedEdge.id)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-danger/30 bg-danger-soft/50 px-3 py-1.5 text-[12.5px] font-medium text-danger transition-colors hover:bg-danger-soft"
          >
            <IconTrash size={13.5} />
            <span>{msg("删除这条连线")}</span>
          </button>
        </div>
        <DiagnosticsSection
          diagnostics={validation?.diagnostics ?? []}
          onFocusNode={onFocusNode}
          onApplyQuickFix={onApplyQuickFix}
        />
      </aside>
    );
  }

  // --- Blank selection -> 流程设置 (§4.2) ---
  if (!selectedNode) {
    return (
      <aside aria-label={msg("流程设置")} className="wf-inspector">
        <header className="flex items-center justify-between gap-2 border-b border-line px-4 py-3">
          <div className="min-w-0">
            <h3 className="text-[13.5px] font-semibold text-ink-strong">{msg("流程设置")}</h3>
            <p className="text-[11.5px] text-muted">{msg("选中步骤卡片可配置单步属性")}</p>
          </div>
          {onCloseDrawer && (
            <button type="button" aria-label={msg("收起属性面板")} onClick={onCloseDrawer} className="wf-icon-btn">
              <IconX size={15} />
            </button>
          )}
        </header>

        <div data-popover-bounds className="relative min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4">
          <label className="flex flex-col gap-1.5">
            <span className="text-[12px] font-medium text-muted">{msg("流程名称")}</span>
            <input
              type="text"
              value={draft.name}
              onChange={(e) => onUpdateDraftMeta({ name: e.target.value })}
              className="drawer-field h-9 w-full px-3 text-[13px] outline-none"
            />
          </label>

          {/* 1. 主机与项目 */}
          <div className="space-y-2">
            <span className="block text-[12px] font-medium text-muted">{msg("主机与项目")}</span>
            <SettingSelect
              fullWidth
              size="md"
              align="start"
              ariaLabel={msg("目标主机")}
              placeholder={msg("请先添加一台主机")}
              value={draft.hostId}
              options={hosts.map((h) => ({
                value: h.hostId,
                label: h.label,
                hint: h.capabilities?.isolationMode === "osSandbox" ? msg("隔离沙箱主机") : msg("单用户清理模式"),
              }))}
              onChange={(hostId) => onUpdateDraftMeta({ hostId })}
            />
            <SettingSelect
              fullWidth
              size="md"
              align="start"
              ariaLabel={msg("关联工作副本")}
              value={draft.workspaceCopyId ?? ""}
              options={[
                { value: "", label: msg("按运行时起点创建新副本") },
                ...hostWorkspaces.map((w) => ({
                  value: w.workspaceCopyId,
                  label: `${w.projectName} · ${w.taskTitle}`,
                  hint: w.remoteTaskPath,
                })),
              ]}
              onChange={(v) => onUpdateDraftMeta({ workspaceCopyId: v || null })}
            />
            {currentWorkspace && (
              <div className="drawer-group flex items-center justify-between gap-2 px-3 py-2 text-[11.5px]">
                <span className="min-w-0 truncate font-mono text-muted" title={currentWorkspace.remoteTaskPath}>
                  {currentWorkspace.remoteTaskPath}
                </span>
                {onOpenWorkspace && (
                  <button
                    type="button"
                    onClick={() => onOpenWorkspace(currentWorkspace.workspaceCopyId)}
                    className="shrink-0 font-medium text-blue hover:underline"
                  >
                    {msg("查看副本")}
                  </button>
                )}
              </div>
            )}
          </div>

          {/* 2. 代码起点 */}
          {workspaceNode && workspaceNode.config.kind === "workspace" && (
            <div className="space-y-1.5">
              <span className="block text-[12px] font-medium text-muted">{msg("代码起点")}</span>
              {draft.noGitMode ? (
                <div className="drawer-group px-3 py-2 text-[12px] text-muted">
                  {msg("无 Git 目录 · 基于已上传的文件快照创建独立副本")}
                </div>
              ) : (
                <div className="space-y-2">
                  <SettingSelect
                    fullWidth
                    size="md"
                    align="start"
                    ariaLabel={msg("代码起点模式")}
                    value={workspaceNode.config.sourceMode}
                    options={[
                      { value: "gitBranch", label: msg("运行时拉取 Git 分支") },
                      { value: "uploadedSnapshot", label: msg("已上传的本机快照") },
                      { value: "gitCommit", label: msg("指定 Git 提交") },
                      { value: "remoteDir", label: msg("直接使用服务器目录") },
                    ]}
                    onChange={(mode) => {
                      if (workspaceNode.config.kind !== "workspace") return;
                      onUpdateNode(workspaceNode.id, {
                        config: {
                          ...workspaceNode.config,
                          sourceMode: mode as typeof workspaceNode.config.sourceMode,
                          snapshotId: mode === "uploadedSnapshot" ? currentWorkspace?.originSnapshotId : null,
                        },
                      });
                    }}
                  />
                  {workspaceNode.config.sourceMode === "gitCommit" && (
                    <input
                      aria-label={msg("指定 Git 提交")}
                      placeholder={msg("指定 Git 提交")}
                      value={workspaceNode.config.pinnedCommit ?? ""}
                      onChange={(e) => {
                        if (workspaceNode.config.kind === "workspace") {
                          onUpdateNode(workspaceNode.id, {
                            config: { ...workspaceNode.config, pinnedCommit: e.target.value },
                          });
                        }
                      }}
                      className="drawer-field h-9 w-full px-3 font-mono text-[12px] outline-none"
                    />
                  )}
                  {workspaceNode.config.sourceMode === "gitBranch" && (
                    <input
                      type="text"
                      aria-label={msg("来源分支")}
                      value={workspaceNode.config.baseBranch ?? "origin/main"}
                      onChange={(e) => {
                        if (workspaceNode.config.kind !== "workspace") return;
                        onUpdateNode(workspaceNode.id, {
                          config: { ...workspaceNode.config, baseBranch: e.target.value },
                        });
                      }}
                      className="drawer-field h-9 w-full px-3 font-mono text-[12px] outline-none"
                    />
                  )}
                </div>
              )}
            </div>
          )}

          {/* 3. 何时运行 */}
          <div className="space-y-1.5">
            <span className="block text-[12px] font-medium text-muted">{msg("何时运行")}</span>
            <TriggerFields
              trigger={draft.trigger}
              onChange={syncTrigger}
              showAdvanced={showFlowAdvanced}
            />
          </div>

          {/* 4. 结果去向 */}
          <div className="space-y-2">
            <span className="block text-[12px] font-medium text-muted">{msg("结果去向")}</span>
            {draft.noGitMode ? (
              <div className="drawer-group px-3 py-2 text-[12px] text-muted">
                {msg("普通文件夹模式：完成后保存结果快照，在 Mac 对比并按需带回，不生成 .git。")}
              </div>
            ) : (
              <>
                <div className="space-y-1.5">
                  {(
                    [
                      ["keepChanges", msg("保留改动"), msg("仅留在服务器任务目录，不提交也不推送")],
                      ["commitAwaitReview", msg("提交后待确认"), msg("默认 · 测试通过后逐仓提交并停在待审阅")],
                      ["autoPushNewBranch", msg("自动推送到新任务分支"), msg("需预授权范围并通过受信任测试，不更新已有分支")],
                    ] as const
                  ).map(([mode, title, desc]) => {
                    const active = draft.publishMode === mode;
                    return (
                      <button
                        key={mode}
                        type="button"
                        aria-pressed={active}
                        onClick={() => onSetPublishMode(mode)}
                        className={`flex w-full flex-col rounded-[10px] border px-3 py-2 text-left transition-colors ${
                          active
                            ? "border-blue bg-blue-soft/35"
                            : "border-line bg-surface hover:border-line-strong"
                        }`}
                      >
                        <span className="text-[12.5px] font-medium text-ink-strong">{title}</span>
                        <span className="mt-0.5 text-[11.5px] text-muted">{desc}</span>
                      </button>
                    );
                  })}
                </div>
                {draft.publishMode === "autoPushNewBranch" && (
                  <PublishGateNotice host={currentHost} onOpenHostSettings={onOpenHostSettings} />
                )}
              </>
            )}
          </div>

          {/* Collapsed advanced workflow settings */}
          <div>
            <AdvancedToggle
              open={showFlowAdvanced}
              onToggle={() => setShowFlowAdvanced((v) => !v)}
              label={msg("高级设置（时区、错过策略、资源上限与授权范围）")}
            />
            <Disclosure>
              {showFlowAdvanced && (
                <div className="drawer-group mt-1.5 space-y-3 p-3 text-[12px]">
                  <label className="flex flex-col gap-1.5">
                    <span className="text-muted">{msg("总时长上限（分钟）")}</span>
                    <input
                      type="number"
                      min={5}
                      max={720}
                      value={draft.publishScope.maxDurationMinutes}
                      onChange={(e) =>
                        onUpdateDraftMeta({
                          publishScope: {
                            ...draft.publishScope,
                            maxDurationMinutes: Math.max(5, Number(e.target.value) || 60),
                          },
                        })
                      }
                      className="drawer-field h-9 w-full px-3 tabular-nums outline-none"
                    />
                  </label>
                  <label className="flex flex-col gap-1.5">
                    <span className="text-muted">{msg("智能体轮次上限")}</span>
                    <input
                      type="number"
                      min={1}
                      max={200}
                      value={draft.publishScope.maxAgentTurns}
                      onChange={(e) =>
                        onUpdateDraftMeta({
                          publishScope: {
                            ...draft.publishScope,
                            maxAgentTurns: Math.max(1, Number(e.target.value) || 20),
                          },
                        })
                      }
                      className="drawer-field h-9 w-full px-3 tabular-nums outline-none"
                    />
                  </label>
                  {!draft.noGitMode && (
                    <label className="flex flex-col gap-1.5">
                      <span className="text-muted">{msg("任务分支前缀")}</span>
                      <input
                        type="text"
                        value={draft.publishScope.branchPrefix}
                        onChange={(e) =>
                          onUpdateDraftMeta({
                            publishScope: { ...draft.publishScope, branchPrefix: e.target.value },
                          })
                        }
                        className="drawer-field h-9 w-full px-3 font-mono text-[12px] outline-none"
                      />
                    </label>
                  )}
                </div>
              )}
            </Disclosure>
          </div>
        </div>

        <DiagnosticsSection
          diagnostics={validation?.diagnostics ?? []}
          onFocusNode={onFocusNode}
          onApplyQuickFix={onApplyQuickFix}
        />
      </aside>
    );
  }

  // --- Card selected -> 步骤属性 (§4.2) ---
  const cfg = selectedNode.config;
  const meta = WORKFLOW_NODE_META[selectedNode.kind];
  const effectiveOutcomeCond: WorkflowEdgeCondition = meta.supportedOutcomes.includes(newOutcomeCond)
    ? newOutcomeCond
    : (meta.supportedOutcomes[0] ?? "always");
  const nodeDiagnostics = (validation?.diagnostics ?? []).filter((d) => d.nodeId === selectedNode.id);

  const renderNodeSpecificFields = () => {
    switch (cfg.kind) {
      case "trigger":
        return (
          <TriggerFields
            trigger={cfg.trigger}
            onChange={(next) => onUpdateNode(selectedNode.id, { config: { kind: "trigger", trigger: next } })}
            showAdvanced={showStepAdvanced}
          />
        );

      case "workspace":
        return (
          <div className="space-y-3">
            <div className="flex flex-col gap-1.5">
              <span className="text-[12px] font-medium text-muted">{msg("代码起点")}</span>
              <SettingSelect
                fullWidth
                size="md"
                align="start"
                ariaLabel={msg("任务空间起点")}
                value={cfg.sourceMode}
                options={
                  draft.noGitMode
                    ? [
                        { value: "uploadedSnapshot", label: msg("已上传的文件快照") },
                        { value: "remoteDir", label: msg("直接打开服务器目录") },
                      ]
                    : [
                        { value: "gitBranch", label: msg("运行时拉取 Git 分支") },
                        { value: "gitCommit", label: msg("指定 Git 提交") },
                        { value: "uploadedSnapshot", label: msg("已上传的本机快照") },
                        { value: "remoteDir", label: msg("直接打开服务器目录") },
                      ]
                }
                onChange={(mode) =>
                  onUpdateNode(selectedNode.id, {
                    config: {
                      ...cfg,
                      sourceMode: mode as typeof cfg.sourceMode,
                      snapshotId: mode === "uploadedSnapshot" ? currentWorkspace?.originSnapshotId : null,
                    },
                  })
                }
              />
            </div>
            {cfg.sourceMode === "uploadedSnapshot" && (
              <div className="break-all text-ui-xs text-muted">
                {cfg.snapshotId || msg("尚未上传本机快照到主机，启用夜间计划前请先上传并确认")}
                {currentWorkspace?.originSnapshotId && cfg.snapshotId !== currentWorkspace.originSnapshotId && (
                  <button
                    type="button"
                    className="wf-icon-btn"
                    onClick={() => onUpdateNode(selectedNode.id, {
                      config: { ...cfg, snapshotId: currentWorkspace.originSnapshotId },
                    })}
                  >
                    {msg("使用已上传的快照")}
                  </button>
                )}
              </div>
            )}
            {!draft.noGitMode && cfg.sourceMode === "gitCommit" && (
              <label className="flex flex-col gap-1.5">
                <span className="text-[12px] font-medium text-muted">{msg("指定 Git 提交")}</span>
                <input
                  type="text"
                  value={cfg.pinnedCommit ?? ""}
                  onChange={(e) =>
                    onUpdateNode(selectedNode.id, { config: { ...cfg, pinnedCommit: e.target.value } })
                  }
                  className="drawer-field h-9 w-full px-3 font-mono text-[12px] outline-none"
                />
              </label>
            )}
            {!draft.noGitMode && cfg.sourceMode === "gitBranch" && (
              <label className="flex flex-col gap-1.5">
                <span className="text-[12px] font-medium text-muted">{msg("基线分支")}</span>
                <input
                  type="text"
                  value={cfg.baseBranch ?? "origin/main"}
                  onChange={(e) =>
                    onUpdateNode(selectedNode.id, { config: { ...cfg, baseBranch: e.target.value } })
                  }
                  className="drawer-field h-9 w-full px-3 font-mono text-[12px] outline-none"
                />
              </label>
            )}
            {!draft.noGitMode && (
              <label className="flex flex-col gap-1.5">
                <span className="text-[12px] font-medium text-muted">{msg("任务分支前缀")}</span>
                <input
                  type="text"
                  value={cfg.branchPrefix}
                  onChange={(e) =>
                    onUpdateNode(selectedNode.id, { config: { ...cfg, branchPrefix: e.target.value } })
                  }
                  className="drawer-field h-9 w-full px-3 font-mono text-[12px] outline-none"
                />
              </label>
            )}
          </div>
        );

      case "agent": {
        const pickerRuntime: ScheduleRuntime = {
          harness: cfg.agent,
          mode:
            cfg.permissionMode === "readOnly"
              ? "plan"
              : cfg.permissionMode === "acceptEdits"
                ? "acceptEdits"
                : "default",
          model: cfg.agent === "claude" ? (cfg.model ?? null) : null,
          effort: cfg.agent === "claude" ? (cfg.effort ?? null) : null,
          acpConfig:
            cfg.agent !== "claude"
              ? {
                  ...(cfg.model ? { model: cfg.model } : {}),
                  ...(cfg.effort ? { thought_level: cfg.effort } : {}),
                  ...(cfg.agent === "codex"
                    ? {
                        mode:
                          cfg.permissionMode === "acceptEdits"
                            ? "review"
                            : cfg.permissionMode === "default"
                              ? "custom"
                              : "ask",
                      }
                    : {}),
                }
              : {},
        };
        return (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <span className="block text-[12px] font-medium text-muted">{msg("运行智能体（目标主机）")}</span>
              <div className="drawer-group p-1.5">
                <ScheduleRuntimePicker
                  runtime={pickerRuntime}
                  cwd={currentWorkspace?.remoteTaskPath ?? "/srv/tasks"}
                  runtimeSource={{
                    hostLabel: currentHost?.label,
                    agents: [...agentStatuses],
                    backgroundWorkflow: true,
                  }}
                  onChange={(next) => {
                    const nextModel = next.harness === "claude" ? next.model : next.acpConfig.model ?? null;
                    const nextEffort =
                      next.harness === "claude" ? next.effort : next.acpConfig.thought_level ?? null;
                    let nextPerm: RemotePermissionMode = cfg.permissionMode;
                    if (next.harness === "claude") {
                      if (next.mode === "plan") nextPerm = "readOnly";
                      else if (next.mode === "acceptEdits" || next.mode === "auto") nextPerm = "acceptEdits";
                      else nextPerm = cfg.permissionMode === "default" ? "default" : "review";
                    } else if (next.harness === "codex" && next.acpConfig.mode) {
                      if (next.acpConfig.mode === "review") nextPerm = "acceptEdits";
                      else if (next.acpConfig.mode === "custom") nextPerm = "default";
                      else nextPerm = cfg.permissionMode === "readOnly" ? "readOnly" : "review";
                    }
                    onUpdateNode(selectedNode.id, {
                      config: {
                        ...cfg,
                        agent: next.harness,
                        model: nextModel,
                        effort: nextEffort,
                        permissionMode: nextPerm,
                      },
                    });
                  }}
                />
              </div>
              <p className="text-[11px] text-subtle">
                {msg("后台工作流自动排除 Antigravity 与无审批全放行模式。")}
              </p>
            </div>

            <label className="flex flex-col gap-1.5">
              <span className="text-[12px] font-medium text-muted">{msg("要它做什么（任务提示词）")}</span>
              <textarea
                rows={4}
                value={cfg.prompt}
                onChange={(e) =>
                  onUpdateNode(selectedNode.id, { config: { ...cfg, prompt: e.target.value } })
                }
                placeholder={msg("描述目标改动、约束条件和验收标准…")}
                className="drawer-field w-full resize-y px-3 py-2 text-[12.5px] leading-relaxed outline-none placeholder:text-subtle"
              />
            </label>

            <Disclosure>
              {showStepAdvanced && (
                <div className="drawer-group space-y-3 p-3 text-[12px]">
                  <div className="flex flex-col gap-1.5">
                    <span className="text-muted">{msg("可用权限")}</span>
                    <SettingSelect
                      fullWidth
                      size="md"
                      align="start"
                      ariaLabel={msg("智能体权限")}
                      value={cfg.permissionMode}
                      options={[
                        { value: "readOnly", label: msg("只读检查") },
                        { value: "review", label: msg("按需审批") },
                        { value: "acceptEdits", label: msg("允许编辑任务副本") },
                      ]}
                      onChange={(v) =>
                        onUpdateNode(selectedNode.id, {
                          config: { ...cfg, permissionMode: v as RemotePermissionMode },
                        })
                      }
                    />
                  </div>
                  <label className="flex flex-col gap-1.5">
                    <span className="text-muted">{msg("超时上限（分钟）")}</span>
                    <input
                      type="number"
                      min={1}
                      max={360}
                      value={cfg.timeoutMinutes}
                      onChange={(e) =>
                        onUpdateNode(selectedNode.id, {
                          config: { ...cfg, timeoutMinutes: Math.max(1, Number(e.target.value) || 30) },
                        })
                      }
                      className="drawer-field h-9 w-full px-3 tabular-nums outline-none"
                    />
                  </label>
                  <label className="flex flex-col gap-1.5">
                    <span className="text-muted">{msg("独立副本标识（并行写入隔离）")}</span>
                    <input
                      type="text"
                      value={cfg.isolatedCopyKey ?? ""}
                      placeholder={msg("留空则共享任务空间")}
                      onChange={(e) =>
                        onUpdateNode(selectedNode.id, {
                          config: { ...cfg, isolatedCopyKey: e.target.value.trim() || null },
                        })
                      }
                      className="drawer-field h-9 w-full px-3 font-mono text-[12px] outline-none placeholder:text-subtle"
                    />
                  </label>
                </div>
              )}
            </Disclosure>
          </div>
        );
      }

      case "test":
        return (
          <div className="space-y-3">
            <label className="flex flex-col gap-1.5">
              <span className="text-[12px] font-medium text-muted">{msg("测试脚本名称")}</span>
              <input
                type="text"
                value={cfg.scriptName}
                onChange={(e) =>
                  onUpdateNode(selectedNode.id, { config: { ...cfg, scriptName: e.target.value } })
                }
                className="drawer-field h-9 w-full px-3 text-[12.5px] outline-none"
              />
            </label>
            <label className="flex flex-col gap-1.5">
              <span className="text-[12px] font-medium text-muted">{msg("执行命令")}</span>
              <textarea
                rows={2}
                value={cfg.command}
                onChange={(e) =>
                  onUpdateNode(selectedNode.id, {
                    config: { ...cfg, command: e.target.value, trusted: false, scriptDigest: null },
                  })
                }
                placeholder="pnpm typecheck && pnpm test"
                className="drawer-field w-full resize-y px-3 py-2 font-mono text-[12px] outline-none"
              />
            </label>
            <div className="drawer-group flex items-center justify-between gap-2 px-3 py-2 text-[12px]">
              <div className="min-w-0">
                <div className={cfg.trusted ? "font-medium text-ok" : "font-medium text-warn"}>
                  {cfg.trusted ? msg("已核对并信任脚本内容") : msg("脚本内容尚未信任")}
                </div>
                {cfg.scriptDigest && (
                  <div className="truncate font-mono text-[10.5px] text-subtle">{cfg.scriptDigest}</div>
                )}
              </div>
              <button
                type="button"
                disabled={!cfg.command.trim()}
                onClick={() => {
                  void useWorkflowStore.getState().toggleScriptTrust(selectedNode.id).catch(() =>
                    useApp.getState().showToast(msg("无法计算脚本指纹，请重新确认"), "error"),
                  );
                }}
                className="shrink-0 rounded-lg bg-hover px-2.5 py-1 text-[12px] font-medium text-ink transition-colors hover:bg-active disabled:opacity-45"
              >
                {cfg.trusted ? msg("撤销信任") : msg("信任此脚本")}
              </button>
            </div>
            <Disclosure>
              {showStepAdvanced && (
                <div className="drawer-group space-y-3 p-3 text-[12px]">
                  <label className="flex flex-col gap-1.5">
                    <span className="text-muted">{msg("超时（分钟）")}</span>
                    <input
                      type="number"
                      min={1}
                      max={180}
                      value={cfg.timeoutMinutes}
                      onChange={(e) =>
                        onUpdateNode(selectedNode.id, {
                          config: { ...cfg, timeoutMinutes: Math.max(1, Number(e.target.value) || 20) },
                        })
                      }
                      className="drawer-field h-9 w-full px-3 tabular-nums outline-none"
                    />
                  </label>
                  <label className="flex flex-col gap-1.5">
                    <span className="text-muted">{msg("命令级重试")}</span>
                    <input
                      type="number"
                      min={0}
                      max={5}
                      value={cfg.retries}
                      onChange={(e) =>
                        onUpdateNode(selectedNode.id, {
                          config: { ...cfg, retries: Math.max(0, Number(e.target.value) || 0) },
                        })
                      }
                      className="drawer-field h-9 w-full px-3 tabular-nums outline-none"
                    />
                  </label>
                </div>
              )}
            </Disclosure>
          </div>
        );

      case "review":
        return (
          <div className="space-y-3">
            <div className="flex flex-col gap-1.5">
              <span className="text-[12px] font-medium text-muted">{msg("谁来审阅")}</span>
              <SettingSelect
                fullWidth
                size="md"
                align="start"
                ariaLabel={msg("审阅方式")}
                value={cfg.reviewer}
                options={[
                  { value: "human", label: msg("需要我本人确认") },
                  { value: "agent", label: msg("智能体交叉审阅（Codex）") },
                ]}
                onChange={(v) =>
                  onUpdateNode(selectedNode.id, {
                    config: {
                      ...cfg,
                      reviewer: v as "human" | "agent",
                      agent: v === "agent" ? (cfg.agent ?? "codex") : null,
                    },
                  })
                }
              />
            </div>
            <label className="flex flex-col gap-1.5">
              <span className="text-[12px] font-medium text-muted">{msg("审阅要求")}</span>
              <textarea
                rows={3}
                value={cfg.instructions}
                onChange={(e) =>
                  onUpdateNode(selectedNode.id, { config: { ...cfg, instructions: e.target.value } })
                }
                className="drawer-field w-full resize-y px-3 py-2 text-[12.5px] outline-none"
              />
            </label>
            <Disclosure>
              {showStepAdvanced && (
                <div className="drawer-group space-y-3 p-3 text-[12px]">
                  <label className="flex items-center justify-between gap-2">
                    <span className="text-muted">{msg("退回返工时附带审阅意见")}</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={cfg.passFeedbackOnRework}
                      onClick={() =>
                        onUpdateNode(selectedNode.id, {
                          config: { ...cfg, passFeedbackOnRework: !cfg.passFeedbackOnRework },
                        })
                      }
                      className="setting-switch"
                    >
                      <span aria-hidden="true" />
                    </button>
                  </label>
                  <div className="flex flex-col gap-1.5">
                    <span className="text-muted">{msg("返工次数耗尽后")}</span>
                    <SettingSelect
                      fullWidth
                      size="md"
                      align="start"
                      ariaLabel={msg("返工耗尽后处理")}
                      value={cfg.onReworkExhausted}
                      options={[
                        { value: "preserveAndStop", label: msg("保留现场并结束报告") },
                        { value: "awaitApproval", label: msg("暂停等待本人审批") },
                      ]}
                      onChange={(v) =>
                        onUpdateNode(selectedNode.id, {
                          config: { ...cfg, onReworkExhausted: v as typeof cfg.onReworkExhausted },
                        })
                      }
                    />
                  </div>
                </div>
              )}
            </Disclosure>
          </div>
        );

      case "parallel":
        return (
          <div className="space-y-3">
            <div className="drawer-group space-y-2 p-3 text-[12px]">
              <div className="text-muted">{msg("当前并行分支会同时执行，并在汇合节点等待全部必需步骤通过。")}</div>
              <button
                type="button"
                onClick={() => onAddParallelAfter(selectedNode.id)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-hover px-2.5 py-1.5 text-[12px] font-medium text-ink hover:bg-active"
              >
                <IconPlus size={13} />
                <span>{msg("插入一组并行分支")}</span>
              </button>
            </div>
            <Disclosure>
              {showStepAdvanced && (
                <div className="drawer-group flex flex-col gap-1.5 p-3 text-[12px]">
                  <span className="text-muted">{msg("某一路失败时其他并行步骤")}</span>
                  <SettingSelect
                    fullWidth
                    size="md"
                    align="start"
                    ariaLabel={msg("并行失败策略")}
                    value={cfg.onSiblingFailure}
                    options={[
                      { value: "cancelOthers", label: msg("取消其余步骤并阻止发布") },
                      { value: "letFinish", label: msg("等待其余步骤结束但阻止发布") },
                    ]}
                    onChange={(v) =>
                      onUpdateNode(selectedNode.id, {
                        config: { ...cfg, onSiblingFailure: v as typeof cfg.onSiblingFailure },
                      })
                    }
                  />
                </div>
              )}
            </Disclosure>
          </div>
        );

      case "join":
        return (
          <div className="flex flex-col gap-1.5 text-[12px]">
            <span className="font-medium text-muted">{msg("汇合策略")}</span>
            <SettingSelect
              fullWidth
              size="md"
              align="start"
              ariaLabel={msg("汇合策略")}
              value={cfg.mergeStrategy}
              options={[
                { value: "distinctRepos", label: msg("各分支写入不同仓库或独立副本") },
                { value: "readOnly", label: msg("只读并行检查，共享同一版本") },
                { value: "mergeAndRetest", label: msg("合并后再复测") },
              ]}
              onChange={(v) =>
                onUpdateNode(selectedNode.id, {
                  config: { ...cfg, mergeStrategy: v as typeof cfg.mergeStrategy },
                })
              }
            />
          </div>
        );

      case "changeCheck":
        return (
          <div className="space-y-2.5 text-[12px]">
            <label className="drawer-group flex items-center justify-between gap-2 px-3 py-2">
              <span>
                {draft.noGitMode
                  ? msg("无实际改动时跳过保存快照")
                  : msg("无实际改动时跳过提交与发布")}
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={cfg.skipPublishOnNoChanges}
                onClick={() =>
                  onUpdateNode(selectedNode.id, {
                    config: { ...cfg, skipPublishOnNoChanges: !cfg.skipPublishOnNoChanges },
                  })
                }
                className="setting-switch"
              >
                <span aria-hidden="true" />
              </button>
            </label>
            <label className="drawer-group flex items-center justify-between gap-2 px-3 py-2">
              <span>{msg("提交前扫描敏感文件与私钥")}</span>
              <button
                type="button"
                role="switch"
                aria-checked={cfg.scanSecrets}
                onClick={() =>
                  onUpdateNode(selectedNode.id, {
                    config: { ...cfg, scanSecrets: !cfg.scanSecrets },
                  })
                }
                className="setting-switch"
              >
                <span aria-hidden="true" />
              </button>
            </label>
          </div>
        );

      case "commit":
        return (
          <div className="space-y-3 text-[12px]">
            <div className="flex flex-col gap-1.5">
              <span className="font-medium text-muted">{msg("提交说明生成环境")}</span>
              <SettingSelect
                fullWidth
                size="md"
                align="start"
                ariaLabel={msg("提交说明生成环境")}
                value={cfg.commitAgent}
                options={[
                  { value: "codex", label: "Codex" },
                  { value: "claude", label: "Claude Code" },
                ]}
                onChange={(v) =>
                  onUpdateNode(selectedNode.id, {
                    config: { ...cfg, commitAgent: v as RemoteAgentId },
                  })
                }
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="font-medium text-muted">{msg("提交说明语言")}</span>
              <SettingSelect
                fullWidth
                size="md"
                align="start"
                ariaLabel={msg("提交说明语言")}
                value={cfg.commitLanguage}
                options={[
                  { value: "auto", label: msg("跟随仓库历史") },
                  { value: "zh", label: msg("简体中文") },
                  { value: "en", label: "English" },
                ]}
                onChange={(v) =>
                  onUpdateNode(selectedNode.id, {
                    config: { ...cfg, commitLanguage: v as typeof cfg.commitLanguage },
                  })
                }
              />
            </div>
          </div>
        );

      case "push":
        return (
          <div className="space-y-3">
            <div className="flex flex-col gap-1.5">
              <span className="text-[12px] font-medium text-muted">{msg("发布策略")}</span>
              <SettingSelect
                fullWidth
                size="md"
                align="start"
                ariaLabel={msg("发布策略")}
                value={cfg.publishMode}
                options={[
                  { value: "commitAwaitReview", label: msg("提交后待确认") },
                  { value: "autoPushNewBranch", label: msg("自动推送到新任务分支") },
                  { value: "keepChanges", label: msg("保留改动") },
                ]}
                onChange={(v) => onSetPublishMode(v as PublishMode)}
              />
            </div>
            <label className="flex flex-col gap-1.5">
              <span className="text-[12px] font-medium text-muted">{msg("将创建的分支前缀")}</span>
              <input
                type="text"
                value={cfg.branchPrefix}
                onChange={(e) =>
                  onUpdateNode(selectedNode.id, {
                    config: { ...cfg, branchPrefix: e.target.value },
                  })
                }
                className="drawer-field h-9 w-full px-3 font-mono text-[12px] outline-none"
              />
              <span className="block font-mono text-[11px] text-subtle">
                {msg("分支示例：{example}", { example: `${cfg.branchPrefix}042` })}
              </span>
            </label>
            {cfg.publishMode === "autoPushNewBranch" && (
              <PublishGateNotice host={currentHost} onOpenHostSettings={onOpenHostSettings} />
            )}
          </div>
        );

      case "saveSnapshot":
        return (
          <label className="flex flex-col gap-1.5">
            <span className="text-[12px] font-medium text-muted">{msg("结果快照命名模板")}</span>
            <input
              type="text"
              value={cfg.labelTemplate}
              onChange={(e) =>
                onUpdateNode(selectedNode.id, { config: { ...cfg, labelTemplate: e.target.value } })
              }
              className="drawer-field h-9 w-full px-3 font-mono text-[12px] outline-none"
            />
          </label>
        );

      case "report":
        return (
          <div className="drawer-group space-y-2 p-3 text-[12px] text-muted">
            <div>{msg("运行结束后将汇总起点、变更文件、测试退出码、提交记录与待处理项。")}</div>
            <div>{msg("若结果尚未带回本机或仍有未推送改动，自动清理将跳过该副本。")}</div>
          </div>
        );
    }
  };

  return (
    <aside aria-label={msg("步骤属性")} className="wf-inspector">
      <header className="flex items-center justify-between gap-2 border-b border-line px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-hover text-ink">
            <WorkflowNodeIcon kind={selectedNode.kind} size={14} />
          </span>
          <div className="min-w-0">
            <div className="truncate text-[13px] font-semibold text-ink-strong">{meta.label()}</div>
            <button
              type="button"
              onClick={() => onSelectNode(null)}
              className="text-[11px] text-blue hover:underline"
            >
              {msg("返回流程设置")}
            </button>
          </div>
        </div>
        <div className="flex items-center gap-1">
          {meta.canDelete !== false && (
            <button
              type="button"
              title={msg("移除此步骤")}
              aria-label={msg("移除此步骤")}
              onClick={() => onRequestDeleteNode(selectedNode.id)}
              className="wf-icon-btn hover:!text-danger"
            >
              <IconTrash size={14} />
            </button>
          )}
          {onCloseDrawer && (
            <button type="button" aria-label={msg("收起属性面板")} onClick={onCloseDrawer} className="wf-icon-btn">
              <IconX size={15} />
            </button>
          )}
        </div>
      </header>

      <div data-popover-bounds className="relative min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4">
        <label className="flex flex-col gap-1.5">
          <span className="text-[12px] font-medium text-muted">{msg("步骤名称")}</span>
          <input
            type="text"
            value={selectedNode.title}
            onChange={(e) => onUpdateNode(selectedNode.id, { title: e.target.value })}
            className="drawer-field h-9 w-full px-3 text-[13px] outline-none"
          />
        </label>

        {renderNodeSpecificFields()}

        {["trigger", "agent", "test", "review", "parallel"].includes(cfg.kind) && (
          <AdvancedToggle
            open={showStepAdvanced}
            onToggle={() => setShowStepAdvanced((v) => !v)}
          />
        )}

        {/* Bidirectional Outcome & Rework routing (same Graph IR as drag wiring!) */}
        {selectedNode.kind !== "report" && (
          <section className="space-y-2 border-t border-line pt-3">
            <div className="text-[12px] font-medium text-muted">{msg("出口与流向")}</div>
            {outgoingEdges.length === 0 ? (
              <p className="text-[12px] text-subtle">{msg("尚无下游连线，可在下方添加去向或直接拖线")}</p>
            ) : (
              <div className="space-y-2">
                {outgoingEdges.map((edge) => {
                  const rework = isReworkEdge(edge);
                  return (
                    <div key={edge.id} className="drawer-group space-y-2 p-2.5 text-[12px]">
                      <div className="flex items-center justify-between gap-2">
                        <span className={rework ? "font-medium text-warn" : "font-medium text-ink"}>
                          {rework && <IconRotateCcw size={12} className="mr-1 inline" />}
                          {conditionLabel(edge.condition)}
                        </span>
                        <button
                          type="button"
                          aria-label={msg("删除这条连线")}
                          onClick={() => onDeleteEdge(edge.id)}
                          className="wf-icon-btn !h-6 !w-6 hover:!text-danger"
                        >
                          <IconX size={12} />
                        </button>
                      </div>
                      <SettingSelect
                        fullWidth
                        size="md"
                        align="start"
                        ariaLabel={conditionLabel(edge.condition)}
                        value={edge.to}
                        options={rework ? reworkTargetOptions : targetNodeOptions}
                        onChange={(nextTo) =>
                          onConnectOutcome(edge.from, nextTo, edge.condition, edge.maxRework ?? null)
                        }
                      />
                      {rework && (
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11.5px] text-muted">{msg("最多返工次数")}</span>
                          <input
                            type="number"
                            aria-label={msg("最多返工次数")}
                            min={0}
                            max={10}
                            value={edge.maxRework ?? 2}
                            onChange={(e) =>
                              onConnectOutcome(
                                edge.from,
                                edge.to,
                                edge.condition,
                                Math.max(0, Number(e.target.value) || 0),
                              )
                            }
                            className="drawer-field h-7 w-20 px-2 text-[12px] tabular-nums outline-none"
                          />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* Add new outcome or rework edge from form without dragging */}
            <div className="drawer-group space-y-2.5 p-2.5 text-[12px]">
              <div className="text-[11.5px] font-medium text-muted">{msg("新增去向或返工")}</div>
              <SettingSelect
                fullWidth
                size="md"
                align="start"
                ariaLabel={msg("选择出口结果")}
                value={effectiveOutcomeCond}
                options={meta.supportedOutcomes.map((c) => ({ value: c, label: conditionLabel(c) }))}
                onChange={(v) => setNewOutcomeCond(v as WorkflowEdgeCondition)}
              />
              <SettingSelect
                fullWidth
                size="md"
                align="start"
                ariaLabel={msg("选择目标步骤")}
                value={newOutcomeTarget}
                options={[
                  { value: "", label: msg("选择目标步骤…") },
                  ...(effectiveOutcomeCond === "onRework" ? reworkTargetOptions : targetNodeOptions),
                ]}
                onChange={setNewOutcomeTarget}
              />
              {effectiveOutcomeCond === "onRework" && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11.5px] text-muted">{msg("最多返工次数")}</span>
                  <input
                    type="number"
                    min={0}
                    max={10}
                    value={newReworkMax}
                    onChange={(e) => setNewReworkMax(Math.max(0, Number(e.target.value) || 0))}
                    className="drawer-field h-7 w-20 px-2 text-[12px] tabular-nums outline-none"
                  />
                </div>
              )}
              <button
                type="button"
                disabled={!newOutcomeTarget}
                onClick={() => {
                  if (!newOutcomeTarget) return;
                  onConnectOutcome(
                    selectedNode.id,
                    newOutcomeTarget,
                    effectiveOutcomeCond,
                    effectiveOutcomeCond === "onRework" ? newReworkMax : null,
                  );
                  setNewOutcomeTarget("");
                }}
                className="inline-flex h-7 items-center gap-1 rounded-lg bg-hover px-2.5 text-[12px] font-medium text-ink transition-colors hover:bg-active disabled:opacity-45"
              >
                <IconPlus size={12.5} />
                <span>{msg("添加去向")}</span>
              </button>
            </div>
          </section>
        )}

        {nodeDiagnostics.length > 0 && (
          <section className="space-y-1.5 border-t border-line pt-3">
            <div className="text-[12px] font-medium text-muted">{msg("此步骤预检提示")}</div>
            {nodeDiagnostics.map((d) => (
              <Alert
                key={d.id}
                variant="accent"
                tone={d.severity === "error" ? "danger" : "warn"}
                compact
              >
                <div>
                  <div>{d.message}</div>
                  {d.quickFix && (
                    <button
                      type="button"
                      onClick={() => onApplyQuickFix(d.quickFix!)}
                      className="helm-alert-btn mt-1.5 !h-6 !px-2 !text-[11.5px] text-blue"
                    >
                      {d.quickFix.label}
                    </button>
                  )}
                </div>
              </Alert>
            ))}
          </section>
        )}
      </div>

      <DiagnosticsSection
        diagnostics={validation?.diagnostics ?? []}
        onFocusNode={onFocusNode}
        onApplyQuickFix={onApplyQuickFix}
      />
    </aside>
  );
}
