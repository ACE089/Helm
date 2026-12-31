//! A single user-requested commit draft is independent of any persistent chat.
use super::*;
use crate::antigravity_subagents::{conversation_summary_activity, SummaryActivity};
use crate::harness;
use tokio::sync::Notify;

const CANCEL_WAIT_TIMEOUT: Duration = Duration::from_secs(3);
const SUMMARY_IDLE_WAIT: Duration = Duration::from_secs(5);
const SUMMARY_CANCEL_WAIT: Duration = Duration::from_secs(2);
const SUMMARY_RECOVERY_WAIT: Duration = Duration::from_secs(4);
const SUMMARY_POLL_INTERVAL: Duration = Duration::from_millis(80);
const SESSION_CLOSE_TIMEOUT: Duration = Duration::from_secs(2);
const GRACEFUL_STOP_TIMEOUT: Duration = Duration::from_secs(2);
const CLEAN_RETRY_DELAYS: [Duration; 3] = [
    Duration::from_millis(300),
    Duration::from_millis(800),
    Duration::from_millis(1500),
];
const CLEAN_RECOVERY_SETTLE_DELAY: Duration = Duration::from_millis(300);
const CLEAN_ERROR_RETRY_DELAY: Duration = Duration::from_millis(250);
const CLEANUP_WARNING_MESSAGE: &str = "Antigravity 临时会话清理失败，请检查会话历史";

pub type CleanupWarningCallback = Arc<dyn Fn(String) + Send + Sync>;

#[derive(Default)]
pub(super) struct CommitRegistry {
    jobs: Mutex<HashMap<String, Arc<CancelState>>>,
    cleanups: Arc<CleanupRegistry>,
}

impl CommitRegistry {
    fn register(&self, request_id: &str) -> Result<Arc<CancelState>, RpcError> {
        let mut jobs = self.jobs.lock().unwrap();
        if jobs.contains_key(request_id) {
            return Err(RpcError::io("提交信息生成请求已在进行中"));
        }
        let state = Arc::new(CancelState::default());
        jobs.insert(request_id.to_owned(), state.clone());
        Ok(state)
    }

    fn finish(&self, request_id: &str, state: &Arc<CancelState>) {
        let mut jobs = self.jobs.lock().unwrap();
        if jobs.get(request_id).is_some_and(|current| Arc::ptr_eq(current, state)) {
            jobs.remove(request_id);
        }
        state.mark_done();
    }

    pub(crate) async fn cancel(&self, request_id: &str) {
        let state = self.jobs.lock().unwrap().get(request_id).cloned();
        let Some(state) = state else { return };
        state.trigger();
        if tokio::time::timeout(CANCEL_WAIT_TIMEOUT, state.wait_done()).await.is_err() {
            state.kill_standalone();
        }
    }

    pub(crate) fn cancel_all(&self) -> Vec<u32> {
        let states: Vec<_> = self.jobs.lock().unwrap().values().cloned().collect();
        let mut pids = Vec::new();
        for state in states {
            state.trigger();
            if let Some(pid) = state.take_standalone_pid() {
                pids.push(pid);
            }
        }
        pids.extend(self.cleanups.shutdown_all());
        pids
    }

    fn begin_cleanup(&self, session_id: String, pid: Option<u32>) -> CleanupGuard {
        self.cleanups.begin(session_id, pid)
    }

    fn is_commit_session(&self, id: &str) -> bool {
        self.jobs.lock().unwrap().values()
            .any(|job| job.agy_session.lock().unwrap().as_deref() == Some(id))
            || self.cleanups.is_session_tracked(id)
    }

    pub(crate) async fn wait_cleanups(&self) {
        self.cleanups.wait_idle().await;
    }
}

#[derive(Default)]
struct CleanupRegistry {
    state: Mutex<CleanupState>,
    idle: Notify,
}

#[derive(Default)]
struct CleanupState {
    shutdown: bool,
    active: HashMap<u64, CleanupEntry>,
    next_id: u64,
}

struct CleanupEntry {
    session_id: String,
    pid: Option<u32>,
}

struct CleanupGuard {
    registry: Arc<CleanupRegistry>,
    token: u64,
}

impl CleanupRegistry {
    fn begin(self: &Arc<Self>, session_id: String, pid: Option<u32>) -> CleanupGuard {
        let mut state = self.state.lock().unwrap();
        let token = state.next_id;
        state.next_id = state.next_id.wrapping_add(1);
        let kill_now = if state.shutdown { pid } else { None };
        let stored_pid = if state.shutdown { None } else { pid };
        state.active.insert(token, CleanupEntry { session_id, pid: stored_pid });
        drop(state);
        if let Some(pid) = kill_now {
            terminate_pid(pid);
        }
        CleanupGuard { registry: self.clone(), token }
    }

    fn is_session_tracked(&self, id: &str) -> bool {
        self.state.lock().unwrap().active.values().any(|entry| entry.session_id == id)
    }

    fn shutdown_all(&self) -> Vec<u32> {
        let mut state = self.state.lock().unwrap();
        state.shutdown = true;
        state.active.values_mut().filter_map(|entry| entry.pid.take()).collect()
    }

    async fn wait_idle(&self) {
        loop {
            let notified = self.idle.notified();
            if self.state.lock().unwrap().active.is_empty() {
                return;
            }
            notified.await;
        }
    }
}

impl CleanupGuard {
    fn set_pid(&self, pid: Option<u32>) {
        let mut state = self.registry.state.lock().unwrap();
        let shutdown = state.shutdown;
        let kill_now = if shutdown { pid } else { None };
        if let Some(entry) = state.active.get_mut(&self.token) {
            entry.pid = if shutdown { None } else { pid };
        }
        drop(state);
        if let Some(pid) = kill_now {
            terminate_pid(pid);
        }
    }

    fn is_shutdown(&self) -> bool {
        self.registry.state.lock().unwrap().shutdown
    }
}

impl Drop for CleanupGuard {
    fn drop(&mut self) {
        let mut state = self.registry.state.lock().unwrap();
        state.active.remove(&self.token);
        let empty = state.active.is_empty();
        drop(state);
        if empty {
            self.registry.idle.notify_waiters();
        }
    }
}

pub struct CommitJob<'a> {
    manager: &'a AcpManager,
    request_id: String,
    state: Arc<CancelState>,
}

impl Drop for CommitJob<'_> {
    fn drop(&mut self) {
        self.manager.commit_jobs.finish(&self.request_id, &self.state);
    }
}

#[derive(Default)]
pub(super) struct CancelState {
    agy_session: Mutex<Option<String>>,
    cancelled: AtomicBool,
    done: AtomicBool,
    notify: Notify,
    done_notify: Notify,
    standalone_pid: Mutex<Option<u32>>,
}

impl CancelState {
    pub(super) fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    pub(super) fn trigger(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    fn mark_done(&self) {
        self.done.store(true, Ordering::SeqCst);
        self.done_notify.notify_waiters();
    }

    pub(super) fn set_standalone_pid(&self, pid: Option<u32>) {
        *self.standalone_pid.lock().unwrap() = pid;
        if self.is_cancelled() {
            self.kill_standalone();
        }
    }

    fn clear_standalone_pid(&self) {
        *self.standalone_pid.lock().unwrap() = None;
    }

    fn take_standalone_pid(&self) -> Option<u32> {
        self.standalone_pid.lock().unwrap().take()
    }

    pub(super) fn kill_standalone(&self) {
        if let Some(pid) = self.take_standalone_pid() {
            terminate_pid(pid);
        }
    }

    pub(super) async fn cancelled(&self) {
        loop {
            let notified = self.notify.notified();
            if self.is_cancelled() {
                return;
            }
            notified.await;
        }
    }

    async fn wait_done(&self) {
        loop {
            let notified = self.done_notify.notified();
            if self.done.load(Ordering::SeqCst) {
                return;
            }
            notified.await;
        }
    }
}

impl AcpManager {
    // Reserve before resolving the CLI so a cancel during launch is not lost.
    pub fn commit_job(&self, request_id: String) -> Result<CommitJob<'_>, RpcError> {
        if request_id.trim().is_empty() {
            return Err(RpcError::io("提交信息请求 ID 不能为空"));
        }
        let state = self.commit_jobs.register(&request_id)?;
        Ok(CommitJob { manager: self, request_id, state })
    }

    pub fn is_commit_session(&self, id: &str) -> bool {
        self.commit_jobs.is_commit_session(id)
    }
}

impl CommitJob<'_> {
    pub async fn generate_codex(
        self, tab_id: Option<String>, cwd: String, prompt: String, model: Option<String>,
        effort: Option<String>, launch: Option<&AcpLaunch>,
    ) -> Result<String, RpcError> {
        let live = tab_id.as_deref().and_then(|id| self.manager.live_codex(id));
        codex::commit::generate(self.state.clone(), live, launch, cwd, prompt, model, effort).await
    }

    pub async fn generate_antigravity(
        self,
        launch: &AcpLaunch,
        cwd: &Path,
        prompt: &str,
        model: Option<&str>,
        effort: Option<&str>,
        on_cleanup_warning: Option<CleanupWarningCallback>,
    ) -> Result<String, RpcError> {
        if self.state.is_cancelled() {
            return Err(RpcError::cancelled());
        }
        let mut rpc = UtilityAcp::spawn(launch, cwd).map_err(RpcError::io)?;
        self.state.set_standalone_pid(rpc.pid());
        let init = tokio::select! {
            biased;
            _ = self.state.cancelled() => Err(RpcError::cancelled()),
            res = tokio::time::timeout(Duration::from_secs(15), rpc.initialize()) => {
                res.map_err(|_| RpcError::io("Antigravity 创建临时会话超时"))
                    .and_then(|r| r.map_err(RpcError::io))
            }
        };
        if let Err(err) = init {
            rpc.stop().await;
            self.state.clear_standalone_pid();
            return Err(err);
        }
        if self.state.is_cancelled() {
            rpc.stop().await;
            self.state.clear_standalone_pid();
            return Err(RpcError::cancelled());
        }
        // Once session/new is sent, collect its ID even if the user cancels during startup so it can be deleted.
        let created = match tokio::time::timeout(
            Duration::from_secs(15),
            rpc.request_raw(2, "session/new", json!({"cwd":cwd,"mcpServers":[]}), |_| {}),
        ).await {
            Ok(Ok(val)) => val,
            Ok(Err(err)) => {
                rpc.stop().await;
                self.state.clear_standalone_pid();
                return Err(if self.state.is_cancelled() { RpcError::cancelled() } else { err });
            }
            Err(_) => {
                rpc.stop().await;
                self.state.clear_standalone_pid();
                return Err(if self.state.is_cancelled() {
                    RpcError::cancelled()
                } else {
                    RpcError::io("Antigravity 创建临时会话超时")
                });
            }
        };
        let Some(id) = created["sessionId"].as_str().filter(|id| harness::valid_session_id(id)) else {
            rpc.stop().await;
            self.state.clear_standalone_pid();
            return Err(RpcError::io("Antigravity 未返回有效的临时会话 ID"));
        };
        if self.manager.tabs.lock().unwrap().values().any(|tab| tab.session_id.lock().unwrap().as_deref() == Some(id))
            || self.manager.is_commit_session(id)
        {
            rpc.stop().await;
            self.state.clear_standalone_pid();
            return Err(RpcError::io("Antigravity 返回了已有会话 ID，已停止生成"));
        }
        *self.state.agy_session.lock().unwrap() = Some(id.to_owned());
        let result = if self.state.is_cancelled() {
            Err(RpcError::cancelled())
        } else {
            tokio::select! {
                biased;
                _ = self.state.cancelled() => Err(RpcError::cancelled()),
                _ = tokio::time::sleep(Duration::from_secs(90)) => Err(RpcError::io("生成提交信息超时，请重试")),
                result = agy_turn(&mut rpc, id, &created, prompt, model, effort) => result,
            }
        };

        // Hand off cleanup to a background task so the caller gets the draft immediately while
        // keeping the session hidden via `is_commit_session` until deletion settles.
        let turn_succeeded = result.is_ok();
        let guard = self.manager.commit_jobs.begin_cleanup(id.to_owned(), rpc.pid());
        self.state.clear_standalone_pid();
        let launch = launch.clone();
        let cwd = cwd.to_path_buf();
        let session_id = id.to_owned();
        tokio::spawn(async move {
            cleanup_antigravity_session(
                rpc,
                launch,
                cwd,
                session_id,
                turn_succeeded,
                guard,
                on_cleanup_warning,
            )
            .await;
        });
        result
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CleanOutcome {
    Done,
    Skipped { active_or_locked: bool },
    Failed,
}

fn classify_clean_output(success: bool, stdout: &str, stderr: &str) -> CleanOutcome {
    let count = harness::parse_deleted_count(stdout)
        .or_else(|| harness::parse_deleted_count(stderr));
    if success && count.is_some_and(|n| n > 0) {
        return CleanOutcome::Done;
    }
    let combined = format!("{stdout}\n{stderr}");
    let lower = combined.to_ascii_lowercase();
    if lower.contains("not found") && lower.contains("conversation") {
        return CleanOutcome::Done;
    }
    let active_or_locked = lower.contains("locked or marked active")
        || lower.contains("marked active in summaries")
        || lower.contains("active in summaries");
    if active_or_locked
        || lower.contains("no conversations matched")
        || lower.contains("skipped ")
        || (success && count.unwrap_or(0) == 0)
    {
        return CleanOutcome::Skipped { active_or_locked };
    }
    CleanOutcome::Failed
}

fn antigravity_app_data_dir(launch: &AcpLaunch) -> Option<PathBuf> {
    let home = launch
        .env
        .get("HOME")
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(dirs::home_dir)?;
    Some(home.join(".gemini").join("antigravity-cli"))
}

async fn query_summary_activity(app_data_dir: &Path, session_id: &str) -> SummaryActivity {
    let dir = app_data_dir.to_path_buf();
    let sid = session_id.to_owned();
    tokio::task::spawn_blocking(move || conversation_summary_activity(&dir, &sid))
        .await
        .unwrap_or(SummaryActivity::Absent)
}

/// Wait until Antigravity flushes the conversation summary out of active/running state while
/// draining stdout notifications so the ACP child cannot block on pipe backpressure.
/// Returns `true` if the ACP child exited on its own during the wait.
async fn wait_for_summary_idle(
    rpc: &mut UtilityAcp,
    app_data_dir: Option<&Path>,
    session_id: &str,
    timeout: Duration,
    guard: &CleanupGuard,
) -> bool {
    let Some(dir) = app_data_dir else {
        return false;
    };
    let deadline = tokio::time::Instant::now() + timeout;
    let mut buf = Vec::new();
    loop {
        if guard.is_shutdown() {
            return false;
        }
        match query_summary_activity(dir, session_id).await {
            SummaryActivity::Absent | SummaryActivity::Idle => return false,
            SummaryActivity::Active | SummaryActivity::Busy => {}
        }
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return false;
        }
        let sleep = tokio::time::sleep((deadline - now).min(SUMMARY_POLL_INTERVAL));
        tokio::pin!(sleep);
        loop {
            tokio::select! {
                biased;
                _ = &mut sleep => break,
                read = rpc.read_message(&mut buf) => {
                    if read.is_err() {
                        return true;
                    }
                }
            }
        }
    }
}

async fn run_clean_once(launch: &AcpLaunch, delete_args: &[&str], session_id: &str) -> CleanOutcome {
    let mut args = delete_args.to_vec();
    args.push(session_id);
    let (success, stdout, stderr) = crate::commands::run_harness_command(launch, &args).await;
    classify_clean_output(success, &stdout, &stderr)
}

/// Re-open a session whose summary row stayed stuck at RUNNING via read-only `session/load` so
/// Antigravity itself reconciles `conversation_summaries.db` back to IDLE before retrying delete.
async fn recover_antigravity_summary(
    launch: &AcpLaunch,
    cwd: &Path,
    session_id: &str,
    app_data_dir: Option<&Path>,
    guard: &CleanupGuard,
) {
    if guard.is_shutdown() {
        return;
    }
    let Ok(mut rpc) = UtilityAcp::spawn(launch, cwd) else {
        return;
    };
    guard.set_pid(rpc.pid());
    if guard.is_shutdown() {
        rpc.stop().await;
        guard.set_pid(None);
        return;
    }
    let init_ok = tokio::time::timeout(Duration::from_secs(10), rpc.initialize())
        .await
        .is_ok_and(|res| res.is_ok());
    if init_ok && !guard.is_shutdown() {
        let loaded = tokio::time::timeout(
            Duration::from_secs(15),
            rpc.request_raw(
                2,
                "session/load",
                json!({"sessionId": session_id, "cwd": cwd, "mcpServers": []}),
                |_| {},
            ),
        )
        .await
        .is_ok_and(|res| res.is_ok());
        if loaded && !guard.is_shutdown() {
            let exited = wait_for_summary_idle(
                &mut rpc,
                app_data_dir,
                session_id,
                SUMMARY_RECOVERY_WAIT,
                guard,
            )
            .await;
            if !exited && !guard.is_shutdown() {
                let _ = tokio::time::timeout(
                    SESSION_CLOSE_TIMEOUT,
                    rpc.request(3, "session/close", json!({"sessionId": session_id})),
                )
                .await;
            }
        }
    }
    if guard.is_shutdown() {
        rpc.stop().await;
    } else {
        rpc.stop_gracefully(GRACEFUL_STOP_TIMEOUT).await;
    }
    guard.set_pid(None);
}

async fn delete_antigravity_session(
    launch: &AcpLaunch,
    cwd: &Path,
    session_id: &str,
    app_data_dir: Option<&Path>,
    guard: &CleanupGuard,
) -> bool {
    let spec = harness::acp_harness("antigravity").unwrap();
    if guard.is_shutdown() {
        return false;
    }
    let mut last_active_or_locked = match run_clean_once(launch, &spec.delete_args, session_id).await {
        CleanOutcome::Done => return true,
        CleanOutcome::Failed => {
            if guard.is_shutdown() {
                return false;
            }
            tokio::time::sleep(CLEAN_ERROR_RETRY_DELAY).await;
            if guard.is_shutdown() {
                return false;
            }
            return matches!(
                run_clean_once(launch, &spec.delete_args, session_id).await,
                CleanOutcome::Done
            );
        }
        CleanOutcome::Skipped { active_or_locked } => active_or_locked,
    };

    let mut recovered = false;
    for (attempt, delay) in CLEAN_RETRY_DELAYS.iter().copied().enumerate() {
        if guard.is_shutdown() {
            return false;
        }
        let summary = match app_data_dir {
            Some(dir) => query_summary_activity(dir, session_id).await,
            None => SummaryActivity::Absent,
        };
        let should_recover = !recovered
            && (summary == SummaryActivity::Active || (last_active_or_locked && attempt >= 1));
        if should_recover {
            recovered = true;
            recover_antigravity_summary(launch, cwd, session_id, app_data_dir, guard).await;
            if guard.is_shutdown() {
                return false;
            }
            tokio::time::sleep(CLEAN_RECOVERY_SETTLE_DELAY).await;
        } else {
            tokio::time::sleep(delay).await;
        }
        if guard.is_shutdown() {
            return false;
        }
        match run_clean_once(launch, &spec.delete_args, session_id).await {
            CleanOutcome::Done => return true,
            CleanOutcome::Skipped { active_or_locked } => {
                last_active_or_locked = active_or_locked;
            }
            CleanOutcome::Failed => {
                last_active_or_locked = false;
            }
        }
    }
    false
}

async fn cleanup_antigravity_session(
    mut rpc: UtilityAcp,
    launch: AcpLaunch,
    cwd: PathBuf,
    session_id: String,
    turn_succeeded: bool,
    guard: CleanupGuard,
    on_cleanup_warning: Option<CleanupWarningCallback>,
) {
    let app_data_dir = antigravity_app_data_dir(&launch);
    let mut exited = false;

    if !guard.is_shutdown() {
        if !turn_succeeded {
            let _ = tokio::time::timeout(
                Duration::from_secs(1),
                rpc.write(json!({
                    "jsonrpc": "2.0",
                    "method": "session/cancel",
                    "params": { "sessionId": session_id }
                })),
            )
            .await;
            exited = wait_for_summary_idle(
                &mut rpc,
                app_data_dir.as_deref(),
                &session_id,
                SUMMARY_CANCEL_WAIT,
                &guard,
            )
            .await;
        } else {
            // Wait for Antigravity to flush `conversation_summaries.db` to IDLE before closing
            // so `session/close` (ForceStopCascadeTree) and process exit do not freeze it at RUNNING.
            exited = wait_for_summary_idle(
                &mut rpc,
                app_data_dir.as_deref(),
                &session_id,
                SUMMARY_IDLE_WAIT,
                &guard,
            )
            .await;
        }
    }

    if !exited && !guard.is_shutdown() {
        let _ = tokio::time::timeout(
            SESSION_CLOSE_TIMEOUT,
            rpc.request(7, "session/close", json!({"sessionId": session_id})),
        )
        .await;
    }

    if guard.is_shutdown() {
        rpc.stop().await;
    } else {
        rpc.stop_gracefully(GRACEFUL_STOP_TIMEOUT).await;
    }
    guard.set_pid(None);

    if guard.is_shutdown() {
        return;
    }

    let cleaned = delete_antigravity_session(
        &launch,
        &cwd,
        &session_id,
        app_data_dir.as_deref(),
        &guard,
    )
    .await;

    if !cleaned && !guard.is_shutdown() {
        if let Some(callback) = on_cleanup_warning {
            callback(CLEANUP_WARNING_MESSAGE.to_owned());
        }
    }
}

pub(super) fn permission_outcome(session: &Value, request: &Value) -> Value {
    let option_of = |kind: &str| {
        request["options"].as_array().and_then(|options| {
            options.iter().find(|choice| choice["kind"] == kind)
        }).and_then(|choice| choice["optionId"].as_str())
    };
    if request["sessionId"] == *session && matches!(request["toolCall"]["kind"].as_str(),
        Some("read" | "search" | "execute")) {
        if let Some(id) = option_of("allow_once") {
            return json!({"outcome":"selected","optionId":id});
        }
    }
    if request["sessionId"] == *session {
        if let Some(id) = option_of("reject_once") {
            return json!({"outcome":"selected","optionId":id});
        }
    }
    json!({"outcome":"cancelled"})
}

async fn agy_turn(
    rpc: &mut UtilityAcp, id: &str, created: &Value, prompt: &str, model: Option<&str>, effort: Option<&str>,
) -> Result<String, RpcError> {
    let model = model.map(str::trim).filter(|s| !s.is_empty());
    let effort = effort.map(str::trim).filter(|s| !s.is_empty());
    let (mut options, legacy) = normalize_config(created, false);
    let unsupported = || RpcError::io("未能应用所选设置，请检查模型、思考强度和模式");
    if legacy {
        let current_mode = created["modes"]["currentModeId"].as_str().unwrap_or("");
        if current_mode != "default"
            && created["modes"]["availableModes"].as_array().is_some_and(|items| items.iter().any(|item| item["id"] == "default"))
        {
            rpc.request_raw(3, "session/set_mode", json!({"sessionId":id,"modeId":"default"}), |_| {}).await?;
        }
        if model.is_some() || effort.is_some() {
            let current = created["models"]["currentModelId"].as_str().unwrap_or("");
            let base = model.unwrap_or_else(|| current.rsplit_once('-').map_or(current, |(base, _)| base));
            let models = created["models"]["availableModels"].as_array().ok_or_else(unsupported)?;
            let ids: Vec<&str> = models.iter().filter_map(|item| item["modelId"].as_str()).collect();
            let value = if let Some(level) = effort {
                let target = format!("{base}-{level}");
                ids.iter().copied().find(|v| *v == target)
            } else {
                ids.iter().copied().find(|v| *v == base)
                    .or_else(|| ids.iter().copied().find(|v| *v == current && v.starts_with(&format!("{base}-"))))
                    .or_else(|| {
                        ["-low", "-medium", "-high", "-xhigh", "-max"].iter().find_map(|suffix| {
                            let candidate = format!("{base}{suffix}");
                            ids.iter().copied().find(|v| *v == candidate)
                        })
                    })
            }.ok_or_else(unsupported)?;
            if value != current {
                rpc.request_raw(4, "session/set_model", json!({"sessionId":id,"modelId":value}), |_| {}).await?;
            }
        }
    } else {
        if let Some(mode_opt) = initial_config_option(&options, "mode") {
            if mode_opt["currentValue"] != "default"
                && mode_opt["options"].as_array().is_some_and(|items| items.iter().any(|item| item["value"] == "default"))
            {
                let params = json!({"sessionId":id,"configId":mode_opt["id"],"value":"default"});
                let result = rpc.request_raw(3, "session/set_config_option", params, |_| {}).await?;
                if let Some(updated) = result["configOptions"].as_array() {
                    options = updated.clone();
                }
            }
        }
        // The effort menu can change after selecting a model.
        for (seq, key, requested) in [(4, "model", model), (5, "thought_level", effort)] {
            let Some(value) = requested else { continue };
            let option = initial_config_option(&options, key).ok_or_else(unsupported)?;
            if option["currentValue"] == value { continue; }
            if !option["options"].as_array().is_some_and(|items| items.iter().any(|item| item["value"] == value)) {
                return Err(unsupported());
            }
            let params = json!({"sessionId":id,"configId":option["id"],"value":value});
            let result = rpc.request_raw(seq, "session/set_config_option", params, |_| {}).await?;
            if let Some(updated) = result["configOptions"].as_array() {
                options = updated.clone();
                if !initial_config_option(&options, key).is_some_and(|item| item["currentValue"] == value) {
                    return Err(unsupported());
                }
            }
        }
    }
    let params = json!({"sessionId":id,"prompt":[{"type":"text","text":prompt}]});
    let mut text = String::new();
    let mut overflow = false;
    let result = rpc.request_raw(6, "session/prompt", params, |message| {
        let update = &message["params"]["update"];
        if message["method"] == "session/update" && message["params"]["sessionId"] == id
            && update["sessionUpdate"] == "agent_message_chunk" {
            if let Some(chunk) = update["content"]["text"].as_str() {
                if text.len() + chunk.len() <= codex::commit::MAX_COMMIT_BYTES {
                    text.push_str(chunk);
                } else {
                    overflow = true;
                }
            }
        }
    }).await?;
    if result["stopReason"] == "cancelled" { return Err(RpcError::cancelled()); }
    if result["stopReason"] != "end_turn" || overflow || text.trim().is_empty() {
        return Err(RpcError::io("未能提取到有效的提交信息"));
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_antigravity_clean_outcomes() {
        assert_eq!(
            classify_clean_output(true, "Deleted 1 conversation(s)\n", ""),
            CleanOutcome::Done
        );
        assert_eq!(
            classify_clean_output(
                false,
                "",
                "Error: conversation \"11111111-2222-3333-4444-555555555555\" not found\n"
            ),
            CleanOutcome::Done
        );
        assert_eq!(
            classify_clean_output(
                true,
                "No conversations matched.\nSkipped 1 conversation(s) locked or marked active in summaries.\n",
                ""
            ),
            CleanOutcome::Skipped { active_or_locked: true }
        );
        assert_eq!(
            classify_clean_output(
                true,
                "No conversations matched.\nSkipped 1 conversation(s) modified before deletion.\n",
                ""
            ),
            CleanOutcome::Skipped { active_or_locked: false }
        );
        assert_eq!(
            classify_clean_output(true, "Deleted 0 conversation(s)\n", ""),
            CleanOutcome::Skipped { active_or_locked: false }
        );
        assert_eq!(
            classify_clean_output(true, "", ""),
            CleanOutcome::Skipped { active_or_locked: false }
        );
        assert_eq!(
            classify_clean_output(false, "", "Error: database is locked\n"),
            CleanOutcome::Failed
        );
    }
}
