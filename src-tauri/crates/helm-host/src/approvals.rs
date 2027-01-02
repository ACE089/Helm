//! M5 Approval Gate: classification, deduplication (`dedupCount`), TTL expiry,
//! staleness verification `(requestId, runId, stepId, target, contentVersion)`,
//! exact-match pre-authorization, and first-valid-reply idempotency.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use tokio::sync::oneshot;

use helm_core::headless_ops::sha256_hex;
use helm_core::protocol::{
    ApprovalCategory, ApprovalId, ApprovalParamField, ApprovalRequest, ApprovalResponseRequest,
    ApprovalResponseResult, ApprovalStalenessToken, ApprovalStatus, CloudEventPayload, CoreError,
    RequestId, RequestReceipt, RequestReceiptStatus, RunId, StepId, WorkflowId,
};

use crate::store::{generate_id, now_ms, HostStore};

const DEFAULT_APPROVAL_TTL_MS: u64 = 12 * 3600 * 1000; // 12h

#[derive(Debug, Clone)]
pub struct CreateApprovalInput {
    pub workflow_id: Option<WorkflowId>,
    pub workflow_name: Option<String>,
    pub run_id: RunId,
    pub step_id: StepId,
    pub step_title: String,
    pub repo_names: Vec<String>,
    pub category: ApprovalCategory,
    pub summary: String,
    pub raw_request: String,
    pub impact: String,
    pub target: String,
    pub content_version: String,
    pub ttl_ms: Option<u64>,
    pub allowed_actions: Vec<String>,
    pub param_schema: Option<Vec<ApprovalParamField>>,
}

#[derive(Debug, Clone)]
pub struct ResolvedApprovalOutcome {
    pub decision: String,
    pub params: Option<std::collections::BTreeMap<String, String>>,
    pub note: Option<String>,
}

#[derive(Clone, Default)]
pub struct ApprovalWaiters {
    waiters: Arc<Mutex<HashMap<ApprovalId, Vec<oneshot::Sender<ResolvedApprovalOutcome>>>>>,
}

impl ApprovalWaiters {
    pub(crate) fn resolve_status(&self, id: &ApprovalId, approved: bool) {
        self.notify(id, ResolvedApprovalOutcome {
            decision: if approved { "approveOnce" } else { "deny" }.to_owned(),
            params: None,
            note: None,
        });
    }

    pub fn register(&self, approval_id: &ApprovalId) -> oneshot::Receiver<ResolvedApprovalOutcome> {
        let (tx, rx) = oneshot::channel();
        self.waiters
            .lock()
            .unwrap()
            .entry(approval_id.clone())
            .or_default()
            .push(tx);
        rx
    }

    pub fn notify(&self, approval_id: &ApprovalId, outcome: ResolvedApprovalOutcome) {
        if let Some(senders) = self.waiters.lock().unwrap().remove(approval_id) {
            for tx in senders {
                let _ = tx.send(outcome.clone());
            }
        }
    }

    pub fn cancel_all(&self) {
        self.waiters.lock().unwrap().clear();
    }
}

/// Checks whether a tool permission request matches an exact pre-authorized rule.
/// Never expands scope or matches wildcards beyond explicit entries (§5).
pub fn matches_exact_preauth(pre_authorized: &[String], requested_action: &str) -> bool {
    let req = requested_action.trim();
    if req.is_empty() {
        return false;
    }
    pre_authorized.iter().any(|rule| rule.trim() == req)
}

pub fn compute_dedup_key(
    run_id: &RunId,
    step_id: &StepId,
    category: ApprovalCategory,
    target: &str,
    raw_request: &str,
) -> String {
    let payload = format!(
        "{}\0{}\0{:?}\0{}\0{}",
        run_id.as_str(),
        step_id.as_str(),
        category,
        target.trim(),
        raw_request.trim()
    );
    sha256_hex(payload.as_bytes())[..32].to_owned()
}

/// Creates a new pending approval or deduplicates against an identical still-pending
/// approval (incrementing `dedup_count` without widening scope).
pub fn create_or_dedup_approval(
    store: &HostStore,
    input: CreateApprovalInput,
) -> Result<(ApprovalRequest, bool), CoreError> {
    let dedup_key = compute_dedup_key(
        &input.run_id,
        &input.step_id,
        input.category,
        &input.target,
        &input.raw_request,
    );
    let now = now_ms();

    if let Some(mut existing) = store.find_pending_approval_by_dedup_key(&dedup_key)? {
        // Check TTL expiry first; expired requests are NOT deduped.
        if existing.expires_at_ms.is_some_and(|exp| now >= exp) {
            existing.status = ApprovalStatus::Expired;
            existing.resolved_at_ms = Some(now);
            store.save_approval(&existing, &dedup_key)?;
            let _ = store.append_event(CloudEventPayload::ApprovalUpdated {
                approval: existing,
            });
        } else {
            existing.dedup_count = existing.dedup_count.saturating_add(1);
            store.save_approval(&existing, &dedup_key)?;
            let _ = store.append_event(CloudEventPayload::ApprovalUpdated {
                approval: existing.clone(),
            });
            return Ok((existing, true));
        }
    }

    let meta = store.host_meta()?;
    let approval_id = ApprovalId::from(generate_id("apr"));
    let request_id = RequestId::from(generate_id("areq"));
    let ttl = input.ttl_ms.unwrap_or(DEFAULT_APPROVAL_TTL_MS);

    let approval = ApprovalRequest {
        approval_id: approval_id.clone(),
        host_id: meta.host_id,
        host_label: meta.label,
        workflow_id: input.workflow_id,
        workflow_name: input.workflow_name,
        run_id: input.run_id.clone(),
        step_id: input.step_id.clone(),
        step_title: input.step_title,
        repo_names: input.repo_names,
        category: input.category,
        status: ApprovalStatus::Pending,
        summary: input.summary,
        raw_request: input.raw_request,
        impact: input.impact,
        dedup_count: 1,
        created_at_ms: now,
        expires_at_ms: Some(now.saturating_add(ttl)),
        staleness: ApprovalStalenessToken {
            request_id,
            run_id: input.run_id,
            step_id: input.step_id,
            target: input.target,
            content_version: input.content_version,
        },
        workspace_drifted: false,
        resolved_at_ms: None,
        allowed_actions: if input.allowed_actions.is_empty() {
            vec!["approveOnce".to_owned(), "deny".to_owned()]
        } else {
            input.allowed_actions
        },
        param_schema: input.param_schema,
    };

    store.save_approval(&approval, &dedup_key)?;
    let _ = store.append_event(CloudEventPayload::ApprovalCreated {
        approval: approval.clone(),
    });
    Ok((approval, false))
}

/// Scans pending approvals and marks any past their `expires_at_ms` as `Expired`.
pub fn expire_overdue_approvals(store: &HostStore) -> Result<Vec<ApprovalRequest>, CoreError> {
    expire_overdue_approvals_with_waiters(store, None)
}

/// Scans pending approvals, marks overdue entries `Expired`, and wakes any in-memory
/// workflow waiters so suspended runs do not hang past expiry.
pub fn expire_overdue_approvals_with_waiters(
    store: &HostStore,
    waiters: Option<&ApprovalWaiters>,
) -> Result<Vec<ApprovalRequest>, CoreError> {
    let now = now_ms();
    let pending = store.list_approvals(Some(ApprovalStatus::Pending))?;
    let mut expired = Vec::new();
    for mut item in pending {
        if item.expires_at_ms.is_some_and(|exp| now >= exp) {
            item.status = ApprovalStatus::Expired;
            item.resolved_at_ms = Some(now);
            let dedup_key = store
                .get_approval(&item.approval_id)?
                .map(|(_, k)| k)
                .unwrap_or_default();
            store.save_approval(&item, &dedup_key)?;
            if let Some(w) = waiters {
                w.resolve_status(&item.approval_id, false);
            }
            let _ = store.append_event(CloudEventPayload::ApprovalUpdated {
                approval: item.clone(),
            });
            expired.push(item);
        }
    }
    Ok(expired)
}

/// Marks a pending approval as drifted/stale when the underlying workspace content changed.
pub fn mark_approval_workspace_drifted(
    store: &HostStore,
    approval_id: &ApprovalId,
    new_content_version: &str,
) -> Result<Option<ApprovalRequest>, CoreError> {
    let Some((mut approval, dedup_key)) = store.get_approval(approval_id)? else {
        return Ok(None);
    };
    if approval.status != ApprovalStatus::Pending {
        return Ok(Some(approval));
    }
    if approval.staleness.content_version != new_content_version {
        approval.workspace_drifted = true;
        approval.staleness.content_version = new_content_version.to_owned();
        store.save_approval(&approval, &dedup_key)?;
        let _ = store.append_event(CloudEventPayload::ApprovalUpdated {
            approval: approval.clone(),
        });
    }
    Ok(Some(approval))
}

/// Handles a user's response to a pending approval with full M5 guards:
/// - Idempotent `requestId` lookup (returns recorded response on retry).
/// - Rejects duplicate replies when approval is no longer `Pending` (only accepts first valid).
/// - Rejects expired approvals (`rejectedReason: "expired"`).
/// - Rejects stale decisions whenever `expectedStaleness != current staleness` or
///   `current_workspace_content_version` drifted (`rejectedReason: "stale"`).
pub fn respond_to_approval(
    store: &HostStore,
    waiters: &ApprovalWaiters,
    req: &ApprovalResponseRequest,
    current_content_version: Option<&str>,
) -> Result<ApprovalResponseResult, CoreError> {
    // 1. Idempotency check by requestId
    if let Some((_, Some(cached), _)) = store.get_idempotent_request(&req.request_id)? {
        if let Ok(parsed) = serde_json::from_value::<ApprovalResponseResult>(cached) {
            return Ok(parsed);
        }
    }

    let now = now_ms();
    let Some((mut approval, dedup_key)) = store.get_approval(&req.approval_id)? else {
        return Err(CoreError::bad_request(format!(
            "未找到待审批请求 {}",
            req.approval_id
        )));
    };

    // 2. Duplicate reply check: only accept first valid decision.
    if approval.status != ApprovalStatus::Pending {
        let receipt = RequestReceipt {
            request_id: req.request_id.clone(),
            status: RequestReceiptStatus::Failed,
            action: "approval.respond".to_owned(),
            updated_at_ms: now,
            detail: Some("该审批已处理或已失效，重复答复不会生效".to_owned()),
        };
        let result = ApprovalResponseResult {
            receipt: receipt.clone(),
            approval,
            rejected_reason: Some("duplicate".to_owned()),
        };
        let _ = store.save_idempotent_request(
            &receipt,
            Some(&serde_json::to_value(&result).unwrap_or_default()),
            None,
        );
        return Ok(result);
    }

    // 3. TTL expiration check.
    if approval.expires_at_ms.is_some_and(|exp| now >= exp) {
        approval.status = ApprovalStatus::Expired;
        approval.resolved_at_ms = Some(now);
        store.save_approval(&approval, &dedup_key)?;
        waiters.resolve_status(&approval.approval_id, false);
        let _ = store.append_event(CloudEventPayload::ApprovalUpdated {
            approval: approval.clone(),
        });
        let receipt = RequestReceipt {
            request_id: req.request_id.clone(),
            status: RequestReceiptStatus::Failed,
            action: "approval.respond".to_owned(),
            updated_at_ms: now,
            detail: Some("审批请求已超时作废，请刷新后重新触发".to_owned()),
        };
        let result = ApprovalResponseResult {
            receipt: receipt.clone(),
            approval,
            rejected_reason: Some("expired".to_owned()),
        };
        let _ = store.save_idempotent_request(
            &receipt,
            Some(&serde_json::to_value(&result).unwrap_or_default()),
            None,
        );
        return Ok(result);
    }

    // 4. Staleness guard: `(requestId, runId, stepId, target, contentVersion)` + live workspace drift.
    let live = if approval.staleness.content_version.starts_with("manifest:") {
        Some(crate::executor::approval_content_version(store, &approval.run_id)
            .unwrap_or_else(|_| "unavailable".to_owned()))
    } else {
        None
    };
    let live_drifted = live.as_deref().or(current_content_version)
        .is_some_and(|live| !live.is_empty() && live != approval.staleness.content_version);
    if approval.workspace_drifted || live_drifted || req.expected_staleness != approval.staleness {
        approval.status = ApprovalStatus::Stale;
        approval.workspace_drifted = true;
        approval.resolved_at_ms = Some(now);
        store.save_approval(&approval, &dedup_key)?;
        waiters.resolve_status(&approval.approval_id, false);
        let _ = store.append_event(CloudEventPayload::ApprovalUpdated {
            approval: approval.clone(),
        });
        let receipt = RequestReceipt {
            request_id: req.request_id.clone(),
            status: RequestReceiptStatus::Failed,
            action: "approval.respond".to_owned(),
            updated_at_ms: now,
            detail: Some("审批期间工作区或目标内容已变化，已拒绝执行旧决定".to_owned()),
        };
        let result = ApprovalResponseResult {
            receipt: receipt.clone(),
            approval,
            rejected_reason: Some("stale".to_owned()),
        };
        let _ = store.save_idempotent_request(
            &receipt,
            Some(&serde_json::to_value(&result).unwrap_or_default()),
            None,
        );
        return Ok(result);
    }

    // 5. Validate decision against allowed actions.
    if !approval.allowed_actions.iter().any(|a| a == &req.decision) {
        return Err(CoreError::bad_request(format!(
            "不支持的审批动作：{}",
            req.decision
        )));
    }

    approval.status = match req.decision.as_str() {
        "deny" => ApprovalStatus::Denied,
        "approveOnce" | "submitParams" | "reauth" => ApprovalStatus::Approved,
        _ => ApprovalStatus::Denied,
    };
    approval.resolved_at_ms = Some(now);
    store.save_approval(&approval, &dedup_key)?;

    let receipt = RequestReceipt {
        request_id: req.request_id.clone(),
        status: RequestReceiptStatus::Confirmed,
        action: "approval.respond".to_owned(),
        updated_at_ms: now,
        detail: Some(format!("已记录审批决定：{}", req.decision)),
    };
    let result = ApprovalResponseResult {
        receipt: receipt.clone(),
        approval: approval.clone(),
        rejected_reason: None,
    };
    store.save_idempotent_request(
        &receipt,
        Some(&serde_json::to_value(&result).unwrap_or_default()),
        None,
    )?;
    let _ = store.append_event(CloudEventPayload::ApprovalUpdated { approval });
    let _ = store.append_event(CloudEventPayload::ReceiptUpdated { receipt });

    // Wake any suspended workflow step waiting on this approval.
    waiters.notify(
        &req.approval_id,
        ResolvedApprovalOutcome {
            decision: req.decision.clone(),
            params: req.params.clone(),
            note: req.note.clone(),
        },
    );

    Ok(result)
}
