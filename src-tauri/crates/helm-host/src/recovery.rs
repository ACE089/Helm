//! M5 Startup Checkpoint Recovery & Idempotent Request Reconciliation.
//!
//! - On daemon restart (`recover_on_startup`): reconciles interrupted runs/steps,
//!   verifies whether any tracked PIDs are still alive, expires stale in-flight
//!   approvals that can no longer be resumed in-memory, and preserves completed
//!   commits/snapshots/artifacts on disk without silently re-running side effects.
//! - On lost receipts / timeouts (`reconcile_request`): inspects real external
//!   state (`git ls-remote` for pushes, SQLite run/step state for runs/cancels)
//!   instead of blindly re-executing mutating actions (§5).

use std::collections::HashMap;
use std::path::Path;

use serde_json::Value;

use helm_core::headless_ops::{process_exists, resolve_git_bin};
use helm_core::protocol::{
    ApprovalStatus, CloudEventPayload, CoreError, RepoId, RepoPushStatus, RequestId,
    RequestReceipt, RequestReceiptStatus, RunId, RunStatus, StepAttemptStatus,
};
use helm_core::publish::reconcile_push_receipt;

use crate::doctor::effective_service_path;
use crate::store::{now_ms, HostStore};

#[derive(Debug, Clone, Default)]
pub struct RecoverySummary {
    pub recovered_runs: usize,
    pub expired_approvals: usize,
    pub reconciled_pushes: usize,
}

/// Runs once when `helm-host daemon` starts up after a crash or restart.
pub async fn recover_on_startup(store: &HostStore) -> Result<RecoverySummary, CoreError> {
    let mut summary = RecoverySummary::default();
    let now = now_ms();
    let service_path = effective_service_path();
    let git_bin = resolve_git_bin(Some(&service_path));

    // 1. Reconcile in-progress runs persisted before the previous daemon exited.
    let active_runs = store.list_in_progress_runs()?;
    for mut ctx in active_runs {
        let mut changed = false;

        // Verify any repo pushes stuck in PendingVerification via `git ls-remote`.
        for repo in &mut ctx.report.repos {
            if repo.push_status == RepoPushStatus::PendingVerification {
                if let Some(pr) = store.get_publish_receipt(&ctx.run_id, &repo.repo_id)? {
                    let outcome = reconcile_push_receipt(
                        &git_bin,
                        Path::new(&pr.repo_dir),
                        &pr.remote_name,
                        &pr.target_branch,
                        &pr.commit_oid,
                        &HashMap::new(),
                    )
                    .await;
                    repo.push_status = outcome.status;
                    repo.retryable = outcome.retryable;
                    repo.error = (outcome.status != RepoPushStatus::Pushed).then_some(outcome.detail);
                    summary.reconciled_pushes += 1;
                    changed = true;
                }
            }
        }

        let pid_alive = ctx.active_pid.is_some_and(process_exists);

        // Mark running steps whose host process died as cancelled/interrupted, preserving checkpoint.
        if !pid_alive && matches!(ctx.status, RunStatus::Running | RunStatus::Queued) {
            for step in &mut ctx.report.step_attempts {
                if matches!(step.status, StepAttemptStatus::Running | StepAttemptStatus::Pending) {
                    step.status = StepAttemptStatus::Cancelled;
                    step.ended_at_ms = Some(now);
                    step.summary = Some("常驻服务重启：已保留重启前检查点与任务目录成果".to_owned());
                    if !ctx.report.unfinished_step_ids.contains(&step.step_id) {
                        ctx.report.unfinished_step_ids.push(step.step_id.clone());
                    }
                }
            }
            ctx.report.summary.status = RunStatus::Failed;
            ctx.report.summary.ended_at_ms = Some(now);
            ctx.report.duration_ms = Some(now.saturating_sub(ctx.report.summary.started_at_ms));
            ctx.report.summary.summary =
                "常驻服务已重启：原进行中的步骤已中止，已完成成果和工作目录已保留".to_owned();
            ctx.report.cleanup_blocked_reason =
                Some("任务因服务重启中断，保留现场等待用户确认".to_owned());
            if let Some(ref ws_id) = ctx.report.summary.workspace_copy_id {
                let _ = store.set_workspace_active_run(ws_id, None);
            }
            changed = true;
        } else if ctx.status == RunStatus::WaitingApproval {
            // Preserve WaitingApproval checkpoint; expire overdue approvals below.
            if let Some(ref ws_id) = ctx.report.summary.workspace_copy_id {
                let _ = store.set_workspace_active_run(ws_id, None);
            }
        }

        if changed {
            store.save_run_report(&ctx.report, &ctx.rework_counts, None)?;
            let _ = store.append_event(CloudEventPayload::RunUpdated {
                run: ctx.report.summary.clone(),
            });
            summary.recovered_runs += 1;
        }
    }

    // 2. Expire overdue pending approvals, and mark approvals for dead runs as Expired.
    let pending = store.list_approvals(Some(ApprovalStatus::Pending))?;
    for mut apr in pending {
        let overdue = apr.expires_at_ms.is_some_and(|exp| now >= exp);
        let run_terminal = store
            .get_run_context(&apr.run_id)?
            .is_some_and(|r| {
                !matches!(
                    r.status,
                    RunStatus::WaitingApproval | RunStatus::Running | RunStatus::Queued
                )
            });
        if overdue || run_terminal {
            apr.status = ApprovalStatus::Expired;
            apr.resolved_at_ms = Some(now);
            let dedup_key = store
                .get_approval(&apr.approval_id)?
                .map(|(_, k)| k)
                .unwrap_or_default();
            store.save_approval(&apr, &dedup_key)?;
            let _ = store.append_event(CloudEventPayload::ApprovalUpdated { approval: apr });
            summary.expired_approvals += 1;
        }
    }

    Ok(summary)
}

/// Reconciles an idempotent request whose receipt was lost or marked `pendingVerification`.
/// Verifies actual external state (remote Git branch via `ls-remote`, run status in SQLite,
/// or approval status) before returning a confirmed or failed receipt.
pub async fn reconcile_request(
    store: &HostStore,
    request_id: &RequestId,
) -> Result<RequestReceipt, CoreError> {
    let now = now_ms();
    let Some((mut receipt, cached_resp, context_meta)) = store.get_idempotent_request(request_id)?
    else {
        return Ok(RequestReceipt {
            request_id: request_id.clone(),
            status: RequestReceiptStatus::Failed,
            action: "unknown".to_owned(),
            updated_at_ms: now,
            detail: Some("未找到该请求 ID 的服务端记录（请求可能未送达主机）".to_owned()),
        });
    };

    if receipt.status == RequestReceiptStatus::Confirmed {
        return Ok(receipt);
    }

    // Attempt active external verification when status is PendingVerification.
    if receipt.status == RequestReceiptStatus::PendingVerification {
        if let Some(meta) = &context_meta {
            match meta.get("kind").and_then(Value::as_str) {
                Some("push") => {
                    let direct_target = if let (Some(run_id), Some(repo_id)) = (
                        meta.get("runId").and_then(Value::as_str),
                        meta.get("repoId").and_then(Value::as_str),
                    ) {
                        store
                            .get_publish_receipt(&RunId::from(run_id), &RepoId::from(repo_id))?
                            .map(|pr| {
                                (
                                    Some((run_id.to_owned(), repo_id.to_owned())),
                                    pr.repo_dir,
                                    pr.remote_name,
                                    pr.target_branch,
                                    pr.commit_oid,
                                )
                            })
                    } else if let (
                        Some(repo_dir),
                        Some(remote_name),
                        Some(target_branch),
                        Some(commit_oid),
                    ) = (
                        meta.get("repoDir").and_then(Value::as_str),
                        meta.get("remoteName").and_then(Value::as_str),
                        meta.get("targetBranch").and_then(Value::as_str),
                        meta.get("expectedCommitOid").and_then(Value::as_str),
                    ) {
                        Some((
                            None,
                            repo_dir.to_owned(),
                            remote_name.to_owned(),
                            target_branch.to_owned(),
                            commit_oid.to_owned(),
                        ))
                    } else {
                        None
                    };

                    if let Some((run_repo, repo_dir, remote_name, target_branch, commit_oid)) =
                        direct_target
                    {
                        let service_path = effective_service_path();
                        let git_bin = resolve_git_bin(Some(&service_path));
                        let outcome = reconcile_push_receipt(
                            &git_bin,
                            Path::new(&repo_dir),
                            &remote_name,
                            &target_branch,
                            &commit_oid,
                            &HashMap::new(),
                        )
                        .await;
                        receipt.updated_at_ms = now;
                        receipt.detail = Some(outcome.detail.clone());
                        receipt.status = match outcome.status {
                            RepoPushStatus::Pushed => RequestReceiptStatus::Confirmed,
                            RepoPushStatus::PendingVerification => {
                                RequestReceiptStatus::PendingVerification
                            }
                            _ => RequestReceiptStatus::Failed,
                        };
                        // Also update the persisted RunReport repo outcome when tied to a run.
                        if let Some((run_id, repo_id)) = run_repo {
                            if let Some(mut ctx) = store.get_run_context(&RunId::from(run_id))? {
                                if let Some(ro) = ctx
                                    .report
                                    .repos
                                    .iter_mut()
                                    .find(|r| r.repo_id.as_str() == repo_id)
                                {
                                    ro.push_status = outcome.status;
                                    ro.retryable = outcome.retryable;
                                    ro.error = (outcome.status != RepoPushStatus::Pushed)
                                        .then_some(outcome.detail);
                                }
                                store.save_run_report(
                                    &ctx.report,
                                    &ctx.rework_counts,
                                    ctx.active_pid,
                                )?;
                            }
                        }
                        store.save_idempotent_request(
                            &receipt,
                            cached_resp.as_ref(),
                            context_meta.as_ref(),
                        )?;
                        let _ = store.append_event(CloudEventPayload::ReceiptUpdated {
                            receipt: receipt.clone(),
                        });
                        return Ok(receipt);
                    }
                }
                Some("run") | Some("cancel") => {
                    if let Some(run_id) = meta.get("runId").and_then(Value::as_str) {
                        if let Some(report) = store.get_run_report(&RunId::from(run_id))? {
                            let expected_cancel =
                                meta.get("kind").and_then(Value::as_str) == Some("cancel");
                            receipt.updated_at_ms = now;
                            if expected_cancel {
                                if report.summary.status == RunStatus::Cancelled {
                                    receipt.status = RequestReceiptStatus::Confirmed;
                                    receipt.detail = Some("已核实任务处于已取消状态".to_owned());
                                } else if matches!(
                                    report.summary.status,
                                    RunStatus::Succeeded | RunStatus::Failed | RunStatus::PartialSuccess
                                ) {
                                    receipt.status = RequestReceiptStatus::Failed;
                                    receipt.detail =
                                        Some("任务在取消前已结束，未误报为已停止".to_owned());
                                }
                            } else {
                                receipt.status = RequestReceiptStatus::Confirmed;
                                receipt.detail = Some(format!(
                                    "已核实任务 {} 当前状态：{:?}",
                                    run_id, report.summary.status
                                ));
                            }
                            store.save_idempotent_request(
                                &receipt,
                                cached_resp.as_ref(),
                                context_meta.as_ref(),
                            )?;
                            let _ = store.append_event(CloudEventPayload::ReceiptUpdated {
                                receipt: receipt.clone(),
                            });
                            return Ok(receipt);
                        }
                    }
                }
                _ => {}
            }
        }
    }

    Ok(receipt)
}
