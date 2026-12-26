//! A single user-requested commit draft is independent of any persistent chat.
use super::*;
use crate::harness;
use tokio::sync::Notify;

const CANCEL_WAIT_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Default)]
pub(super) struct CommitRegistry {
    jobs: Mutex<HashMap<String, Arc<CancelState>>>,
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

    pub(crate) fn cancel_all(&self) {
        let states: Vec<_> = self.jobs.lock().unwrap().values().cloned().collect();
        for state in states {
            state.trigger();
            state.kill_standalone();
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

    pub(super) fn kill_standalone(&self) {
        if let Some(pid) = self.standalone_pid.lock().unwrap().take() {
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

    pub(crate) fn is_commit_session(&self, id: &str) -> bool {
        self.commit_jobs.jobs.lock().unwrap().values()
            .any(|job| job.agy_session.lock().unwrap().as_deref() == Some(id))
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
        self, launch: &AcpLaunch, cwd: &Path, prompt: &str, model: Option<&str>, effort: Option<&str>,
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
            self.state.set_standalone_pid(None);
            return Err(err);
        }
        if self.state.is_cancelled() {
            rpc.stop().await;
            self.state.set_standalone_pid(None);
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
                self.state.set_standalone_pid(None);
                return Err(if self.state.is_cancelled() { RpcError::cancelled() } else { err });
            }
            Err(_) => {
                rpc.stop().await;
                self.state.set_standalone_pid(None);
                return Err(if self.state.is_cancelled() {
                    RpcError::cancelled()
                } else {
                    RpcError::io("Antigravity 创建临时会话超时")
                });
            }
        };
        let Some(id) = created["sessionId"].as_str().filter(|id| harness::valid_session_id(id)) else {
            rpc.stop().await;
            self.state.set_standalone_pid(None);
            return Err(RpcError::io("Antigravity 未返回有效的临时会话 ID"));
        };
        if self.manager.tabs.lock().unwrap().values().any(|tab| tab.session_id.lock().unwrap().as_deref() == Some(id))
            || self.manager.is_commit_session(id)
        {
            rpc.stop().await;
            self.state.set_standalone_pid(None);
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

        // Always close the ACP writer before asking the CLI to delete this one conversation.
        let _ = tokio::time::timeout(Duration::from_secs(1), async {
            if result.is_err() {
                let _ = rpc.write(json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":id}})).await;
            }
            let _ = rpc.request(7, "session/close", json!({"sessionId":id})).await;
        }).await;
        rpc.stop().await;
        self.state.set_standalone_pid(None);
        let spec = harness::acp_harness("antigravity").unwrap();
        let mut args = spec.delete_args.clone();
        args.push(id);
        let (success, stdout, stderr) = crate::commands::run_harness_command(launch, &args).await;
        let count = harness::parse_deleted_count(&stdout).or_else(|| harness::parse_deleted_count(&stderr));
        if result.is_ok() && (!success || count == Some(0)) {
            return Err(RpcError::io("Antigravity 临时会话清理失败，请检查会话历史"));
        }
        result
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
