import { useState } from "react";
import { useApp } from "../app-store";
import { bridge } from "../bridge";
import type { GitCommitDetail, GitCommitItem, GitCommitLogPage, RepoSummary } from "../bridge/types";
import { formatGitError } from "../git/branch-actions";
import { resolveResetPlan, resolveSmartCommitActions, type SmartCommitAction } from "../git/commit-history";
import { msg } from "../locale";
import { AnchoredMenu, GitModal } from "./GitControls";
import { IconAlertTriangle, IconChevronDown } from "./Icons";

interface CommitActionsProps {
  cwd: string;
  repo: RepoSummary;
  aiBusy: boolean;
  log: GitCommitLogPage;
  selectedCommit: GitCommitItem;
  selectedDetail: GitCommitDetail;
  onChanged: () => void;
}

// Mounted only for the checked-out ref. Re-check the actual checkout before any mutation.
export function GitCommitActions({
  cwd, repo, aiBusy, log, selectedCommit, selectedDetail, onChanged,
}: CommitActionsProps) {
  const { showToast } = useApp.getState();
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [pendingAction, setPendingAction] = useState<SmartCommitAction | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const resetPlan = resolveResetPlan(log.commits, selectedCommit.hash);
  const impact = selectedDetail.resetImpact;
  const resetImpact =
    impact?.head === log.head && impact?.target === resetPlan.targetHash ? impact : undefined;
  const smartPlan = resolveSmartCommitActions(selectedCommit, resetPlan, resetImpact);
  const blocked = log.operationInProgress || log.head !== log.tip || repo.detached !== log.detached ||
    (!log.detached && repo.branch !== log.branch);

  const cancel = () => {
    setPendingAction(null);
    setConfirmed(false);
  };

  const executeAction = async (action: SmartCommitAction) => {
    if (busy || blocked || !log.head) return;
    setBusy(true);
    setAnchor(null);
    const branch = log.detached ? null : log.branch;
    try {
      if (action.kind !== "revert" && !resetPlan.targetHash) return;
      const res = action.kind === "revert"
        ? await bridge.gitRevertCommit(cwd, repo.relPath, selectedCommit.hash, log.head, branch)
        : await bridge.gitResetCommit(cwd, repo.relPath, resetPlan.targetHash!,
            action.kind === "reset-hard" ? "hard" : "mixed", log.head, branch);
      showToast(res.message, res.ok ? "info" : "error");
      if (res.ok) onChanged();
    } catch (err) {
      showToast(formatGitError(err), "error");
    } finally {
      setBusy(false);
      cancel();
    }
  };

  const handleSelectAction = (action: SmartCommitAction) => {
    setAnchor(null);
    if (action.requiresConfirm) setPendingAction(action);
    else void executeAction(action);
  };

  const describeMenuAction = (action: SmartCommitAction): { title: string; desc: string } => {
    const targetShort = resetPlan.targetShortHash ?? "";
    const count = resetImpact?.count ?? 1;
    const pushedCount = resetImpact?.pushedCount ?? 0;

    if (action.kind === "revert") {
      return {
        title: msg("生成反向提交"),
        desc: msg("仅抵消 {hash} 的改动，不改写分支历史", {
          hash: selectedCommit.shortHash,
        }),
      };
    }

    if (action.kind === "reset-mixed") {
      if (action.forcePush) {
        return {
          title: msg("强制回退至 {hash}（保留改动）", { hash: targetShort }),
          desc: msg("移除 {count} 个提交（含 {pushed} 个已推送），之后需强制推送", {
            count,
            pushed: pushedCount,
          }),
        };
      }
      return {
        title: resetPlan.isHeadSelection ? msg("撤销本次提交") : msg("回退到此提交"),
        desc: resetPlan.isHeadSelection
          ? msg("撤销提交，代码改动保留在工作区")
          : msg("移除 {count} 个提交，代码改动保留在工作区", { count }),
      };
    }

    // reset-hard
    if (action.forcePush) {
      return {
        title: msg("强制回退并丢弃改动"),
        desc: msg("移除 {count} 个提交（含 {pushed} 个已推送）并清空本地改动", {
          count,
          pushed: pushedCount,
        }),
      };
    }
    return {
      title: resetPlan.isHeadSelection ? msg("撤销并丢弃改动") : msg("回退并彻底丢弃改动"),
      desc: msg("永久移除所选提交及所有本地改动，无法恢复"),
    };
  };

  const pendingConfirmText = (() => {
    if (!pendingAction) return "";
    const count = resetImpact?.count ?? 1;
    const pushedCount = resetImpact?.pushedCount ?? 0;
    if (pendingAction.kind === "reset-hard") {
      if (pushedCount > 0) {
        return msg("我已了解将永久丢弃代码改动并改写已推送历史");
      }
      if (log.hasUncommittedChanges) {
        return msg("我已了解将永久丢弃所选提交及当前未提交修改");
      }
      return msg("我已了解将永久丢弃代码改动");
    }
    return msg("确认回退至 {hash}（移除 {count} 个提交，含 {pushed} 个已推送，之后需强制推送）", {
      hash: resetPlan.targetShortHash ?? "",
      count,
      pushed: pushedCount,
    });
  })();

  const pendingCtaLabel =
    pendingAction?.kind === "reset-hard" ? msg("彻底回退") : msg("确认强制回退");

  if (!smartPlan.actions.length || !log.head) return null;
  return (
    <>
      <button
        type="button"
        disabled={busy || blocked}
        aria-haspopup="menu"
        aria-expanded={Boolean(anchor)}
        title={blocked ? msg("仓库正在进行合并或变基操作，请先完成或中止后再执行") : undefined}
        onClick={event => setAnchor(anchor ? null : event.currentTarget)}
        className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-50"
      >
        {busy ? msg("执行中…") : msg("撤销 / 回退")}
        <IconChevronDown size={11} className="menu-chevron" />
      </button>
      {!blocked && (
        <AnchoredMenu anchor={anchor} width={298} onClose={() => setAnchor(null)} ariaLabel={msg("撤销或回退操作")}>
          {anchor && <div className="overflow-y-auto">
            {aiBusy && (
              <div className="git-history-menu-warn">
                <IconAlertTriangle size={12} className="mt-0.5 shrink-0" />
                <span>{msg("AI 会话运行中，操作可能影响当前任务")}</span>
              </div>
            )}

            {smartPlan.includesPushed && smartPlan.revertBlockedReason === "merge" && (
              <div className="git-history-menu-note">
                {msg("合并提交不支持反向提交")}
              </div>
            )}

            {smartPlan.actions.map((action, index) => {
              const copy = describeMenuAction(action);
              const showSep = index === 1 && smartPlan.actions[0]?.recommended;
              return (
                <div key={action.kind}>
                  {showSep && <div className="git-history-menu-sep" />}
                  <button
                    type="button"
                    role="menuitem"
                    disabled={busy}
                    onClick={() => handleSelectAction(action)}
                    className={`git-history-menu-item ${
                      action.danger ? "is-danger" : ""
                    }`}
                  >
                    <span className="git-history-menu-title">
                      <span className="truncate">{copy.title}</span>
                      {action.recommended && (
                        <span className="git-history-menu-rec">{msg("推荐")}</span>
                      )}
                    </span>
                    <span className="git-history-menu-desc">{copy.desc}</span>
                  </button>
                </div>
              );
            })}
          </div>}
        </AnchoredMenu>
      )}
      {pendingAction && (
        <GitModal
          title={describeMenuAction(pendingAction).title}
          width={430}
          busy={busy}
          onClose={cancel}
          footer={<>
            <button type="button" disabled={busy} onClick={cancel} className="git-btn git-btn-ghost">
              {msg("取消")}
            </button>
            <button
              type="button"
              disabled={busy || !confirmed || blocked}
              onClick={() => void executeAction(pendingAction)}
              className={`git-btn ${pendingAction.danger ? "git-btn-danger" : "git-btn-primary"}`}
            >
              {busy ? msg("执行中…") : pendingCtaLabel}
            </button>
          </>}
        >
          <p className="mb-3 break-words text-ui-sm text-ink">{repo.name} · {log.branch} · {selectedCommit.shortHash}</p>
          <label className="git-history-confirm" data-danger={pendingAction.danger}>
            <input type="checkbox" checked={confirmed} disabled={busy} onChange={e => setConfirmed(e.target.checked)} />
            <span>{pendingConfirmText}</span>
          </label>
        </GitModal>
      )}
    </>
  );
}
