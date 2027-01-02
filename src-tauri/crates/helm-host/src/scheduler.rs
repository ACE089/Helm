//! Host-side background workflow scheduler (§4.3 & §6).
//!
//! Schedule slots are persisted before dispatch. Queued slots retain their
//! immutable workflow version and deterministic request ID so a restart or a
//! transient start failure cannot lose a trigger or create a second run.

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{watch, Mutex};

use helm_core::protocol::{CoreError, RequestId, RunId, RunWorkflowRequest};
use helm_core::workflow::{evaluate_misfire, next_fire_at_ms, MisfireAction};

use crate::approvals::expire_overdue_approvals_with_waiters;
use crate::executor::WorkflowExecutor;
use crate::store::{generate_id, now_ms, HostStore, QueuedScheduleSlot};

const DEFAULT_TICK_INTERVAL: Duration = Duration::from_secs(5);

pub struct HostScheduler {
    store: HostStore,
    executor: WorkflowExecutor,
    // `spawn` is the production single scheduler, but tick_at is also public
    // for tests and can be called by more than one task. Serialize it here.
    tick_lock: Arc<Mutex<()>>,
}

impl HostScheduler {
    pub fn new(store: HostStore, executor: WorkflowExecutor) -> Self {
        Self {
            store,
            executor,
            tick_lock: Arc::new(Mutex::new(())),
        }
    }

    /// Runs a single scheduler tick at `at_ms`. Exposed publicly so integration
    /// tests can deterministically advance scheduled runs without sleeping 60s.
    pub async fn tick_at(&self, at_ms: u64) -> Result<Vec<RunId>, CoreError> {
        let _tick_guard = self.tick_lock.lock().await;
        let _ = expire_overdue_approvals_with_waiters(&self.store, Some(&self.executor.waiters));
        let schedules = self.store.list_enabled_schedules()?;
        let mut started_runs = Vec::new();

        for (workflow_id, version_id, last_checked_ms) in schedules {
            let Some(version) = self.store.get_workflow_version(&version_id)? else {
                continue;
            };
            if !version.enabled {
                continue;
            }
            let trigger = &version.draft_snapshot.trigger;
            let next_fire = next_fire_at_ms(trigger, at_ms).ok().flatten();

            let active = self.store.list_active_run_ids_for_workflow(&workflow_id)?;
            if active.is_empty() {
                // Drain one persistent queued slot before considering a newer
                // trigger. The slot pins the version it was created with.
                if let Some(queued) = self.store.next_queued_schedule_slot(&workflow_id)? {
                    match self.dispatch_queued(&queued).await? {
                        Some(run_id) => started_runs.push(run_id),
                        None => continue,
                    }
                }
            }

            let has_active = self.store.has_active_run_for_workflow(&workflow_id)?;
            let action = match evaluate_misfire(trigger, last_checked_ms, at_ms, has_active) {
                Ok(action) => action,
                Err(_) => continue,
            };

            match action {
                MisfireAction::None => {
                    self.store.update_schedule_cursor_for_version(
                        &workflow_id,
                        &version_id,
                        at_ms,
                        next_fire,
                    )?;
                }
                MisfireAction::SkipOverlap => {
                    if let Some(scheduled_at_ms) = due_slot(trigger, last_checked_ms, at_ms)? {
                        self.store.skip_schedule_slot(
                            &workflow_id,
                            &version_id,
                            scheduled_at_ms,
                            at_ms,
                            next_fire,
                        )?;
                    }
                }
                MisfireAction::RunNow { scheduled_at_ms } => {
                    let inserted = self.store.queue_schedule_slot(
                        &workflow_id,
                        &version_id,
                        scheduled_at_ms,
                        at_ms,
                        next_fire,
                        false,
                    )?;
                    if inserted {
                        if let Some(queued) = self.store.next_queued_schedule_slot(&workflow_id)? {
                            if let Some(run_id) = self.dispatch_queued(&queued).await? {
                                started_runs.push(run_id);
                            }
                        }
                    }
                }
                MisfireAction::QueueRun { scheduled_at_ms } => {
                    self.store.queue_schedule_slot(
                        &workflow_id,
                        &version_id,
                        scheduled_at_ms,
                        at_ms,
                        next_fire,
                        false,
                    )?;
                }
                MisfireAction::CancelPreviousAndRun { scheduled_at_ms } => {
                    self.store.queue_schedule_slot(
                        &workflow_id,
                        &version_id,
                        scheduled_at_ms,
                        at_ms,
                        next_fire,
                        true,
                    )?;
                    // Cancellation is asynchronous. Keep the new slot queued
                    // until every prior run reaches a terminal state.
                    for run_id in active {
                        let _ = self
                            .executor
                            .cancel_run(&RequestId::from(generate_id("cancel")), &run_id);
                    }
                }
            }
        }

        Ok(started_runs)
    }

    async fn dispatch_queued(
        &self,
        queued: &QueuedScheduleSlot,
    ) -> Result<Option<RunId>, CoreError> {
        let Some(version) = self.store.get_workflow_version(&queued.version_id)? else {
            // A queued slot should always point at an immutable version. If a
            // database was edited or partially restored, leave it for review.
            return Ok(None);
        };
        let request_id = schedule_request_id(&queued.workflow_id, queued.scheduled_at_ms);
        let req = RunWorkflowRequest {
            request_id,
            workflow_id: queued.workflow_id.clone(),
            dry_run: Some(false),
        };
        let Ok((summary, _)) = self
            .executor
            .start_run(&req, "scheduled", Some(version))
            .await
        else {
            // The durable queue row remains available for the next tick.
            return Ok(None);
        };
        self.store.complete_queued_schedule_slot(
            &queued.workflow_id,
            queued.scheduled_at_ms,
            &summary.run_id,
        )?;
        Ok(Some(summary.run_id))
    }

    /// Spawns the background scheduler loop until `shutdown_rx` signals `true`.
    pub fn spawn(self, mut shutdown_rx: watch::Receiver<bool>) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    _ = tokio::time::sleep(DEFAULT_TICK_INTERVAL) => {
                        let _ = self.tick_at(now_ms()).await;
                    }
                }
            }
        })
    }
}

fn schedule_request_id(
    workflow_id: &helm_core::protocol::WorkflowId,
    scheduled_at_ms: u64,
) -> RequestId {
    RequestId::from(format!(
        "sched-{}-{}",
        workflow_id.as_str(),
        scheduled_at_ms
    ))
}

fn due_slot(
    trigger: &helm_core::protocol::WorkflowTriggerConfig,
    last_checked_ms: u64,
    at_ms: u64,
) -> Result<Option<u64>, CoreError> {
    let mut cursor = last_checked_ms;
    let mut latest = None;
    for _ in 0..10_000 {
        let Some(next) = next_fire_at_ms(trigger, cursor)? else {
            break;
        };
        if next > at_ms {
            break;
        }
        latest = Some(next);
        cursor = next;
    }
    Ok(latest)
}
