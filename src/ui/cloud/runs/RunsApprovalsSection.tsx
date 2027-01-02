import { useEffect, useMemo, useState } from "react";
import { useApp } from "../../../app-store";
import { useCloudStore } from "../../../cloud/store";
import type {
  ApprovalRequest,
  RepoRunOutcome,
  RunStatus,
  StepAttemptStatus,
  WorkspaceCopyId,
} from "../../../cloud/types";
import { relativeTime } from "../../../format";
import { msg, useUiLanguage } from "../../../locale";
import { Alert } from "../../Alert";
import { Disclosure } from "../../AnimatedHeight";
import {
  IconAlertCircle,
  IconCheck,
  IconCheckCircle,
  IconChevronDown,
  IconClock,
  IconFileDiff,
  IconGitBranch,
  IconGitCommit,
  IconRefresh,
  IconShieldQuestion,
  IconStop,
  IconX,
} from "../../Icons";
import { CloudList } from "../CloudList";
import { useNow } from "../../use-now";

function runStatusMeta(status: RunStatus): { label: string; tone: string } {
  switch (status) {
    case "succeeded":
      return { label: msg("已完成"), tone: "bg-ok-soft text-ok" };
    case "partialSuccess":
      return { label: msg("部分成功"), tone: "bg-warn-soft text-warn" };
    case "waitingApproval":
      return { label: msg("等待审批"), tone: "bg-warn-soft text-warn" };
    case "running":
      return { label: msg("运行中"), tone: "bg-blue-soft text-blue" };
    case "queued":
      return { label: msg("排队中"), tone: "bg-hover text-muted" };
    case "pendingVerification":
      return { label: msg("待核实"), tone: "bg-warn-soft text-warn" };
    case "cancelled":
      return { label: msg("已取消"), tone: "bg-hover text-muted" };
    case "failed":
    default:
      return { label: msg("失败"), tone: "bg-danger-soft text-danger" };
  }
}

function stepStatusTone(status: StepAttemptStatus): string {
  switch (status) {
    case "succeeded":
      return "text-ok";
    case "running":
      return "text-blue";
    case "waitingApproval":
    case "reworkTriggered":
      return "text-warn";
    case "failed":
      return "text-danger";
    default:
      return "text-muted";
  }
}

function pushStatusLabel(status: RepoRunOutcome["pushStatus"]): { label: string; tone: string } {
  switch (status) {
    case "pushed":
      return { label: msg("已推送新分支"), tone: "bg-ok-soft text-ok" };
    case "awaitingReview":
      return { label: msg("提交后待确认"), tone: "bg-blue-soft text-blue" };
    case "skippedNoChanges":
      return { label: msg("无变更跳过"), tone: "bg-hover text-muted" };
    case "failed":
      return { label: msg("推送失败"), tone: "bg-danger-soft text-danger" };
    case "branchAlreadyExists":
      return { label: msg("同名分支已存在"), tone: "bg-warn-soft text-warn" };
    case "pendingVerification":
      return { label: msg("待核实"), tone: "bg-warn-soft text-warn" };
    case "notRequested":
    default:
      return { label: msg("未请求推送"), tone: "bg-hover text-muted" };
  }
}

function formatTtl(expiresAtMs: number | null | undefined, now: number): string | null {
  if (!expiresAtMs) return null;
  const rem = expiresAtMs - now;
  if (rem <= 0) return msg("已过期");
  const mins = Math.ceil(rem / 60_000);
  if (mins < 60) return msg("剩余 {min} 分钟", { min: mins });
  const hrs = Math.floor(mins / 60);
  return msg("剩余 {hr} 小时 {min} 分", { hr: hrs, min: mins % 60 });
}

function ApprovalCard({
  approval,
  now,
  onOpenHost,
  onOpenWorkspace,
}: {
  approval: ApprovalRequest;
  now: number;
  onOpenHost: (hostId: string) => void;
  onOpenWorkspace?: () => void;
}) {
  const { respondApproval } = useCloudStore.getState();
  const [paramValues, setParamValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  const ttl = formatTtl(approval.expiresAtMs, now);
  const expired = Boolean(approval.expiresAtMs && approval.expiresAtMs <= now);

  const handleDecision = async (decision: "approveOnce" | "deny" | "submitParams" | "reauth") => {
    if (decision === "reauth") {
      onOpenHost(approval.hostId);
      return;
    }
    setBusy(true);
    try {
      const res = await respondApproval({
        approvalId: approval.approvalId,
        decision,
        expectedStaleness: approval.staleness,
        ...(decision === "submitParams" ? { params: paramValues } : {}),
      });
      if (res.rejectedReason === "stale") {
        useApp.getState().showToast(msg("工作区内容已变化，旧审批已拒绝执行"), "warn");
      } else if (res.rejectedReason === "duplicate") {
        useApp.getState().showToast(msg("该审批已处理，忽略重复答复"), "info");
      } else if (res.receipt.detail) {
        useApp.getState().showToast(res.receipt.detail, res.receipt.status === "failed" ? "warn" : "info");
      }
    } catch (err) {
      useApp.getState().showToast(err && typeof err === "object" && "message" in err ? String((err as { message: unknown }).message) : String(err), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <article
      data-status={approval.status === "pending" ? "pending" : undefined}
      className="cloud-panel-card space-y-3 p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <IconShieldQuestion size={14} className="shrink-0 text-warn" />
            <span className="text-ui font-semibold text-ink-strong">{approval.stepTitle}</span>
            <span className="text-ui-xs text-muted">
              {[approval.hostLabel, ...approval.repoNames].join(" · ")}
            </span>
            {approval.dedupCount > 1 && (
              <span className="cloud-badge bg-blue-soft text-blue">
                {msg("合并 {count} 次相同请求", { count: approval.dedupCount })}
              </span>
            )}
          </div>
          <p className="text-ui-sm text-ink">{approval.summary}</p>
        </div>

        <div className="flex shrink-0 items-center gap-1.5 text-ui-xs">
          {approval.status === "pending" && ttl && (
            <span className={`cloud-badge ${expired ? "bg-danger-soft text-danger" : "bg-warn-soft text-warn"}`}>
              <IconClock size={11} />
              {ttl}
            </span>
          )}
        </div>
      </div>

      <pre className="overflow-x-auto rounded-lg bg-surface px-3 py-2 font-mono text-code-sm text-ink">
        {approval.rawRequest}
      </pre>

      <p className="text-ui-xs text-muted">
        {msg("影响范围：")}
        {approval.impact}
      </p>

      {approval.workspaceDrifted && (
        <Alert
          variant="card"
          tone="warn"
          compact
          role="alert"
          title={msg("工作区内容已变化")}
          actions={
            onOpenWorkspace && (
              <button
                type="button"
                onClick={onOpenWorkspace}
                className="helm-alert-btn"
              >
                {msg("查看最新差异")}
              </button>
            )
          }
        >
          {msg("请求时的版本（{ver}）已过期，批准将被拒绝，请先查看最新差异。", { ver: approval.staleness.contentVersion })}
        </Alert>
      )}

      {approval.status === "pending" && approval.category === "businessQuestion" && approval.paramSchema && approval.paramSchema.length > 0 && (
        <div className="flex flex-col gap-3">
          {approval.paramSchema.map((field) => (
            <label key={field.key} className="flex flex-col gap-1.5">
              <span className="text-ui-xs font-medium text-muted">{field.label}</span>
              <input
                value={paramValues[field.key] ?? ""}
                onChange={(e) => setParamValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
                placeholder={field.placeholder}
                className="drawer-field h-9 w-full px-3 text-ui-sm outline-none"
              />
            </label>
          ))}
        </div>
      )}

      {approval.status === "pending" ? (
        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleDecision("deny")}
            className="inline-flex h-8 items-center gap-1 rounded-lg border border-line bg-canvas px-3 text-ui-xs font-medium text-ink hover:bg-hover disabled:opacity-50"
          >
            <IconX size={13} />
            {msg("拒绝并停止")}
          </button>
          {approval.allowedActions.includes("reauth") ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleDecision("reauth")}
              className="h-8 rounded-lg bg-accent px-3.5 text-ui-xs font-medium text-accent-ink hover:opacity-90"
            >
              {msg("去远端重新登录")}
            </button>
          ) : approval.allowedActions.includes("submitParams") ? (
            <button
              type="button"
              disabled={busy || expired}
              onClick={() => void handleDecision("submitParams")}
              className="h-8 rounded-lg bg-accent px-3.5 text-ui-xs font-medium text-accent-ink hover:opacity-90 disabled:opacity-45"
            >
              {msg("提交参数并继续")}
            </button>
          ) : (
            <button
              type="button"
              disabled={busy || expired}
              onClick={() => void handleDecision("approveOnce")}
              className="inline-flex h-8 items-center gap-1 rounded-lg bg-accent px-3.5 text-ui-xs font-medium text-accent-ink hover:opacity-90 disabled:opacity-45"
            >
              <IconCheck size={13} />
              {msg("仅本次允许")}
            </button>
          )}
        </div>
      ) : (
        <div className="text-right text-ui-xs text-subtle">
          {approval.status === "approved"
            ? msg("已仅本次允许")
            : approval.status === "denied"
              ? msg("已拒绝")
              : approval.status === "stale"
                ? msg("已因内容变化作废")
                : msg("已结束")}
        </div>
      )}
    </article>
  );
}

export function RunsApprovalsSection({
  active,
  onOpenHost,
  onOpenWorkspace,
}: {
  active: boolean;
  onOpenHost: (hostId: string) => void;
  onOpenWorkspace: (workspaceCopyId: WorkspaceCopyId) => void;
}) {
  useUiLanguage();
  const runs = useCloudStore((s) => s.runs);
  const runReportsById = useCloudStore((s) => s.runReportsById);
  const receiptsById = useCloudStore((s) => s.receiptsById);
  const selectedRunId = useCloudStore((s) => s.selectedRunId);
  const approvals = useCloudStore((s) => s.approvals);
  const {
    selectRun,
    loadRunReport,
    retryPartialPush,
    cancelRun,
    reconcileReceipt,
    refreshRuns,
    refreshApprovals,
  } = useCloudStore.getState();

  const now = useNow(active ? 15_000 : null);
  const [expandedStepLog, setExpandedStepLog] = useState<Record<string, boolean>>({});
  const [busyAction, setBusyAction] = useState(false);

  const selectedSummary = useMemo(
    () => runs.find((r) => r.runId === selectedRunId) ?? runs[0] ?? null,
    [runs, selectedRunId],
  );

  useEffect(() => {
    if (!active || !selectedSummary) return;
    if (!runReportsById[selectedSummary.runId]) {
      void loadRunReport(selectedSummary.runId);
    }
  }, [active, selectedSummary?.runId, runReportsById, loadRunReport]);

  const activeReport = selectedSummary ? runReportsById[selectedSummary.runId] ?? null : null;
  const activeReceipt = activeReport?.receipt
    ? receiptsById[activeReport.receipt.requestId] ?? activeReport.receipt
    : null;
  const pendingApprovals = useMemo(() => approvals.filter((a) => a.status === "pending"), [approvals]);
  const pastApprovals = approvals.filter((a) => a.status !== "pending");
  const renderApproval = (appr: ApprovalRequest) => {
    const copyId = runs.find((run) => run.runId === appr.runId && run.hostId === appr.hostId)?.workspaceCopyId;
    return (
      <ApprovalCard
        key={appr.approvalId}
        approval={appr}
        now={now}
        onOpenHost={onOpenHost}
        onOpenWorkspace={copyId ? () => onOpenWorkspace(copyId) : undefined}
      />
    );
  };
  const failedRetryRepos = useMemo(
    () => (activeReport?.repos ?? []).filter((r) => r.retryable),
    [activeReport],
  );

  const handleRetryFailed = async () => {
    if (!activeReport || failedRetryRepos.length === 0) return;
    setBusyAction(true);
    try {
      const res = await retryPartialPush(
        activeReport.runId,
        failedRetryRepos.map((r) => r.repoId),
      );
      useApp.getState().showToast(res.receipt.detail || msg("补推完成"), "info");
    } catch (err) {
      useApp.getState().showToast(err && typeof err === "object" && "message" in err ? String((err as { message: unknown }).message) : String(err), "error");
    } finally {
      setBusyAction(false);
    }
  };

  const handleReconcile = async () => {
    if (!activeReport?.receipt) return;
    setBusyAction(true);
    try {
      const rec = await reconcileReceipt(activeReport.hostId, activeReport.receipt.requestId);
      useApp.getState().showToast(rec.detail || msg("状态已核实"), "info");
      await loadRunReport(activeReport.runId);
    } catch (err) {
      useApp.getState().showToast(err && typeof err === "object" && "message" in err ? String((err as { message: unknown }).message) : String(err), "error");
    } finally {
      setBusyAction(false);
    }
  };

  return (
    <div className="cloud-split">
      {/* Left Run History List */}
      <CloudList
        title={msg("运行记录")}
        count={runs.length}
        selectedId={selectedSummary?.runId}
        action={
          <button
            type="button"
            aria-label={msg("刷新")}
            title={msg("刷新")}
            onClick={() => {
              void refreshRuns();
              void refreshApprovals();
            }}
            className="cloud-icon-btn"
          >
            <IconRefresh size={13.5} />
          </button>
        }
      >
        {runs.length === 0 ? (
          <div className="px-3 py-8 text-center text-ui-sm text-muted">
            {msg("暂无运行记录。启动一个工作流后，可在这里查看每个仓库与步骤的结果。")}
          </div>
        ) : (
          runs.map((run) => {
            const badge = runStatusMeta(run.status);
            const isSelected = selectedSummary?.runId === run.runId;
            return (
              <button
                key={run.runId}
                type="button"
                data-active={isSelected || undefined}
                aria-current={isSelected ? "true" : undefined}
                onClick={() => {
                  selectRun(run.runId);
                  void loadRunReport(run.runId);
                }}
                className="sidebar-row flex w-full flex-col gap-1.5 px-3 py-2.5 text-left transition-colors"
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span className="truncate text-ui font-medium text-ink-strong">{run.workflowName}</span>
                  <span className={`cloud-badge ${badge.tone}`}>{badge.label}</span>
                </div>
                <div className="flex w-full items-center justify-between gap-2 text-ui-xs text-muted">
                  <span className="truncate">{run.hostLabel}</span>
                  <span className="shrink-0 tabular-nums">{relativeTime(run.startedAtMs, now)}</span>
                </div>
              </button>
            );
          })
        )}
      </CloudList>

      {/* Right Queue & Run Report Detail */}
      <section className="cloud-detail-pane">
        <div className="cloud-content">
          {/* Pending Approvals Queue */}
          {pendingApprovals.length > 0 && (
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-[15px] font-semibold text-ink-strong">
                  {msg("待审批")} ({pendingApprovals.length})
                </h2>
                <span className="text-ui-xs text-muted">
                  {msg("离线不切换为全放行，仅阻塞依赖该审批的步骤")}
                </span>
              </div>
              <div className="space-y-2.5">
                {pendingApprovals.map(renderApproval)}
              </div>
            </div>
          )}

          {/* Selected Run Report */}
          {activeReport ? (
            <div className="space-y-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="cloud-title">
                      {activeReport.workflowName}
                    </h2>
                    <span className={`cloud-badge ${runStatusMeta(activeReport.status).tone}`}>
                      {runStatusMeta(activeReport.status).label}
                    </span>
                    <span className="font-mono text-ui-xs text-muted">#{activeReport.runId}</span>
                  </div>
                  <p className="mt-1 text-ui-sm text-muted">{activeReport.summary}</p>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {activeReport.workspaceCopyId && (
                    <button
                      type="button"
                      onClick={() => onOpenWorkspace(activeReport.workspaceCopyId!)}
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-canvas px-3 text-ui-xs font-medium text-ink hover:bg-hover"
                    >
                      <IconFileDiff size={13} />
                      {msg("查看工作区与对比")}
                    </button>
                  )}
                  {(activeReport.status === "running" || activeReport.status === "waitingApproval") && (
                    <button
                      type="button"
                      disabled={busyAction}
                      onClick={async () => {
                        setBusyAction(true);
                        try {
                          await cancelRun(activeReport.runId);
                          await loadRunReport(activeReport.runId);
                        } catch (err) {
                          useApp.getState().showToast(err && typeof err === "object" && "message" in err ? String((err as { message: unknown }).message) : String(err), "error");
                        } finally {
                          setBusyAction(false);
                        }
                      }}
                      className="inline-flex h-8 items-center gap-1 rounded-lg border border-danger/35 bg-danger-soft/50 px-3 text-ui-xs font-medium text-danger hover:bg-danger-soft"
                    >
                      <IconStop size={12.5} />
                      {msg("取消运行")}
                    </button>
                  )}
                </div>
              </div>

              {/* Pending Verification Receipt Banner (§5) */}
              {activeReceipt && activeReceipt.status === "pendingVerification" && (
                <Alert
                  variant="card"
                  tone="warn"
                  role="status"
                  title={
                    <>
                      {msg("待核实")} · <span className="font-mono text-ui-xs font-medium text-muted">{activeReceipt.requestId}</span>
                    </>
                  }
                  actions={
                    <button
                      type="button"
                      disabled={busyAction}
                      onClick={() => void handleReconcile()}
                      className="helm-alert-btn helm-alert-btn-primary"
                    >
                      {msg("核实结果")}
                    </button>
                  }
                >
                  {activeReceipt.detail}
                </Alert>
              )}

              {/* Snapshots & Retention Metadata */}
              <div className="cloud-panel-card grid grid-cols-1 gap-3 p-4 text-ui-xs @lg:grid-cols-3">
                <div>
                  <div className="text-muted">{msg("起点快照")}</div>
                  <div className="mt-0.5 font-mono text-ink-strong">
                    {activeReport.startSnapshotId ?? "—"}
                  </div>
                </div>
                <div>
                  <div className="text-muted">{msg("结束快照")}</div>
                  <div className="mt-0.5 font-mono text-ink-strong">
                    {activeReport.endSnapshotId ?? "—"}
                  </div>
                </div>
                <div>
                  <div className="text-muted">{msg("执行主机与耗时")}</div>
                  <div className="mt-0.5 text-ink-strong">
                    {activeReport.hostLabel}
                    {activeReport.durationMs != null
                      ? ` · ${Math.max(1, Math.round(activeReport.durationMs / 60_000))} min`
                      : ""}
                  </div>
                </div>
                {activeReport.cleanupBlockedReason && (
                  <div className="@lg:col-span-3 border-t border-line pt-2 text-muted">
                    {activeReport.cleanupBlockedReason}
                  </div>
                )}
              </div>

              {/* Per-Repo Outcomes + Partial Push Retry */}
              {activeReport.repos.length > 0 && (
                <div className="cloud-panel-card overflow-hidden">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
                    <span className="text-ui-sm font-semibold text-ink-strong">
                      {msg("各仓库测试、提交与推送结果")}
                    </span>
                    {failedRetryRepos.length > 0 && (
                      <button
                        type="button"
                        disabled={busyAction}
                        onClick={() => void handleRetryFailed()}
                        className="inline-flex h-7 items-center gap-1 rounded-lg bg-accent px-3 text-ui-xs font-medium text-accent-ink hover:opacity-90 disabled:opacity-45"
                      >
                        <IconRefresh size={12} />
                        {msg("仅补推失败仓库")} ({failedRetryRepos.length})
                      </button>
                    )}
                  </div>
                  <div className="divide-y divide-line">
                    {activeReport.repos.map((repo) => {
                      const ps = pushStatusLabel(repo.pushStatus);
                      return (
                        <div key={repo.repoId} className="space-y-1.5 px-4 py-3 text-ui-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-mono text-ui-sm font-semibold text-ink-strong">
                                {repo.repoName}
                              </span>
                              {repo.targetBranch && (
                                <span className="inline-flex items-center gap-1 font-mono text-muted">
                                  <IconGitBranch size={11.5} />
                                  {repo.targetBranch}
                                </span>
                              )}
                              {repo.commitHash && (
                                <span className="inline-flex items-center gap-1 font-mono text-subtle">
                                  <IconGitCommit size={11.5} />
                                  {repo.commitHash}
                                </span>
                              )}
                            </div>
                            <span className={`cloud-badge ${ps.tone}`}>{ps.label}</span>
                          </div>
                          {repo.commitMessage && (
                            <p className="font-mono text-ink">{repo.commitMessage}</p>
                          )}
                          {repo.error && (
                            <p className="flex items-center gap-1.5 text-danger">
                              <IconAlertCircle size={13} className="shrink-0" />
                              {repo.error}
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Step Attempts Timeline */}
              {activeReport.stepAttempts.length > 0 && (
                <div className="cloud-panel-card overflow-hidden">
                  <div className="border-b border-line px-4 py-2.5 text-ui-sm font-semibold text-ink-strong">
                    {msg("步骤执行记录")}
                  </div>
                  <div className="divide-y divide-line">
                    {activeReport.stepAttempts.map((step) => {
                      const logKey = JSON.stringify([activeReport.runId, step.stepId, step.attempt]);
                      const logOpen = Boolean(expandedStepLog[logKey]);
                      return (
                        <div key={logKey} className="px-4 py-2.5 text-ui-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <IconCheckCircle size={13.5} className={stepStatusTone(step.status)} />
                              <span className="font-medium text-ink-strong">{step.nodeTitle}</span>
                              {step.attempt > 1 && (
                                <span className="cloud-badge bg-warn-soft text-warn">
                                  {msg("第 {n} 次尝试", { n: step.attempt })}
                                </span>
                              )}
                              {step.exitCode != null && (
                                <span className="font-mono text-subtle">exit {step.exitCode}</span>
                              )}
                            </div>
                            {step.logTail && (
                              <button
                                type="button"
                                aria-expanded={logOpen}
                                onClick={() =>
                                  setExpandedStepLog((prev) => ({ ...prev, [logKey]: !prev[logKey] }))
                                }
                                className="inline-flex items-center gap-1 text-muted hover:text-ink"
                              >
                                {msg("日志")}
                                <IconChevronDown size={12} className={logOpen ? "rotate-180" : ""} />
                              </button>
                            )}
                          </div>
                          {step.summary && <p className="mt-1 pl-5 text-muted">{step.summary}</p>}
                          <Disclosure>
                            {logOpen && Boolean(step.logTail) && (
                              <pre className="mt-2 overflow-x-auto rounded-lg border border-line bg-canvas p-2.5 font-mono text-code-sm text-ink">
                                {step.logTail}
                              </pre>
                            )}
                          </Disclosure>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="py-12 text-center text-ui-sm text-muted">
              {msg("选择左侧一条运行记录查看详情。")}
            </div>
          )}

          {pastApprovals.length > 0 && (
            <details className="cloud-disclosure">
              <summary className="flex items-center gap-2 py-2 text-ui-sm font-medium text-muted">
                <IconChevronDown size={14} className="cloud-chevron" />
                {msg("审批历史")} ({pastApprovals.length})
              </summary>
              <div className="space-y-2.5">{pastApprovals.map(renderApproval)}</div>
            </details>
          )}
        </div>
      </section>
    </div>
  );
}
