//! Generate a Git commit message once on an isolated, ephemeral read-only Codex thread.
use super::*;
use crate::harness;
use tokio::sync::Notify;

const READ_ONLY: &str = ":read-only";
const THREAD_SOURCE: &str = "commit_message";
const COMMIT_TIMEOUT: Duration = Duration::from_secs(90);
const RPC_TIMEOUT: Duration = Duration::from_secs(15);
const CLEANUP_TIMEOUT: Duration = Duration::from_secs(2);
const STANDALONE_INIT_TIMEOUT: Duration = Duration::from_secs(15);
const STANDALONE_CLEANUP_TIMEOUT: Duration = Duration::from_millis(600);
const STANDALONE_WAIT_TIMEOUT: Duration = Duration::from_millis(400);
const CANCEL_WAIT_TIMEOUT: Duration = Duration::from_secs(3);
pub(super) const MAX_COMMIT_BYTES: usize = 16 * 1024;

#[derive(Default)]
pub(crate) struct CommitRegistry {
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

struct RegistryGuard<'a> {
    registry: &'a CommitRegistry,
    request_id: String,
    state: Arc<CancelState>,
}

impl Drop for RegistryGuard<'_> {
    fn drop(&mut self) {
        self.registry.finish(&self.request_id, &self.state);
    }
}

#[derive(Default)]
struct CancelState {
    cancelled: AtomicBool,
    done: AtomicBool,
    notify: Notify,
    done_notify: Notify,
    standalone_pid: Mutex<Option<u32>>,
}

impl CancelState {
    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    fn trigger(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    fn mark_done(&self) {
        self.done.store(true, Ordering::SeqCst);
        self.done_notify.notify_waiters();
    }

    fn set_standalone_pid(&self, pid: Option<u32>) {
        *self.standalone_pid.lock().unwrap() = pid;
        if self.is_cancelled() {
            self.kill_standalone();
        }
    }

    fn kill_standalone(&self) {
        if let Some(pid) = self.standalone_pid.lock().unwrap().take() {
            terminate_pid(pid);
        }
    }

    async fn cancelled(&self) {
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

#[derive(Default)]
pub(crate) struct LiveCommitState {
    isolated_threads: Mutex<HashSet<String>>,
    pending: Mutex<HashMap<String, PendingTurn>>,
}

struct PendingTurn {
    turn_id: Option<String>,
    acc: MessageAccumulator,
    done: oneshot::Sender<Result<String, RpcError>>,
}

impl LiveCommitState {
    fn track_thread(&self, thread_id: &str) {
        self.isolated_threads.lock().unwrap().insert(thread_id.to_owned());
    }

    fn untrack_thread(&self, thread_id: &str) {
        self.isolated_threads.lock().unwrap().remove(thread_id);
        self.pending.lock().unwrap().remove(thread_id);
    }

    fn register_pending(&self, thread_id: &str, done: oneshot::Sender<Result<String, RpcError>>) {
        self.pending.lock().unwrap().insert(
            thread_id.to_owned(),
            PendingTurn {
                turn_id: None,
                acc: MessageAccumulator::default(),
                done,
            },
        );
    }

    fn set_turn_id(&self, thread_id: &str, turn_id: String) {
        if let Some(job) = self.pending.lock().unwrap().get_mut(thread_id) {
            job.turn_id = Some(turn_id);
        }
    }

    fn remove_pending(&self, thread_id: &str) {
        self.pending.lock().unwrap().remove(thread_id);
    }

    pub(super) fn handles_thread(&self, thread_id: Option<&str>) -> bool {
        let Some(thread_id) = thread_id else { return false };
        self.isolated_threads.lock().unwrap().contains(thread_id)
    }

    pub(super) fn receive(&self, method: &str, params: &Value) {
        let Some(thread_id) = params["threadId"].as_str() else { return };
        let finished = {
            let mut pending = self.pending.lock().unwrap();
            let Some(job) = pending.get_mut(thread_id) else { return };
            let notif_turn = params["turnId"]
                .as_str()
                .or_else(|| params["turn"]["id"].as_str());
            if let (Some(expected), Some(actual)) = (job.turn_id.as_deref(), notif_turn) {
                if !actual.is_empty() && actual != expected {
                    return;
                }
            }
            match method {
                "item/agentMessage/delta" => {
                    job.acc.push_delta(params["itemId"].as_str(), string(&params["delta"]));
                    None
                }
                "item/completed" if params["item"]["type"] == "agentMessage" => {
                    if let Some(text) = params["item"]["text"].as_str() {
                        job.acc.set_completed(params["item"]["id"].as_str(), text);
                    }
                    None
                }
                "turn/completed" => {
                    let status = string(&params["turn"]["status"]).to_owned();
                    let err_msg = params["turn"]["error"]["message"].as_str().map(str::to_owned);
                    pending.remove(thread_id).map(|job| {
                        let result = job.acc.finish(&status, err_msg.as_deref());
                        (job.done, result)
                    })
                }
                _ => None,
            }
        };
        if let Some((done, result)) = finished {
            let _ = done.send(result);
        }
    }

    pub(crate) fn close_all(&self) {
        let pending: Vec<_> = self.pending.lock().unwrap().drain().collect();
        self.isolated_threads.lock().unwrap().clear();
        for (_, job) in pending {
            let _ = job.done.send(Err(RpcError::io("Codex 会话已关闭")));
        }
    }
}

struct LiveThreadGuard<'a> {
    state: &'a LiveCommitState,
    thread_id: String,
}

impl Drop for LiveThreadGuard<'_> {
    fn drop(&mut self) {
        self.state.untrack_thread(&self.thread_id);
    }
}

struct PendingRpcGuard<'a> {
    shared: &'a Shared,
    id: u64,
    active: bool,
}

impl Drop for PendingRpcGuard<'_> {
    fn drop(&mut self) {
        if self.active {
            self.shared.pending.lock().unwrap().remove(&self.id);
        }
    }
}

#[derive(Default)]
struct MessageAccumulator {
    items: Vec<MessageItem>,
    total_bytes: usize,
    overflowed: bool,
}

struct MessageItem {
    id: Option<String>,
    delta: String,
    completed: Option<String>,
}

impl MessageAccumulator {
    fn push_delta(&mut self, item_id: Option<&str>, delta: &str) {
        if delta.is_empty() || self.overflowed {
            return;
        }
        let next_total = self.total_bytes.saturating_add(delta.len());
        if next_total > MAX_COMMIT_BYTES {
            self.overflowed = true;
            return;
        }
        let id = item_id.filter(|s| !s.is_empty());
        let item = self.find_or_push(id);
        item.delta.push_str(delta);
        self.total_bytes = next_total;
    }

    fn set_completed(&mut self, item_id: Option<&str>, text: &str) {
        if text.len() > MAX_COMMIT_BYTES {
            self.overflowed = true;
            return;
        }
        let id = item_id.filter(|s| !s.is_empty());
        let replaced_len = {
            let item = self.find_or_push(id);
            let old = item.completed.as_ref().map_or(item.delta.len(), String::len);
            item.completed = Some(text.to_owned());
            old
        };
        let next_total = self.total_bytes.saturating_sub(replaced_len).saturating_add(text.len());
        if next_total > MAX_COMMIT_BYTES {
            self.overflowed = true;
        } else {
            self.total_bytes = next_total;
        }
    }

    fn find_or_push(&mut self, id: Option<&str>) -> &mut MessageItem {
        if let Some(pos) = self.items.iter().position(|item| item.id.as_deref() == id) {
            return &mut self.items[pos];
        }
        if id.is_none() {
            if let Some(pos) = self.items.iter().position(|item| item.id.is_none()) {
                return &mut self.items[pos];
            }
        }
        self.items.push(MessageItem {
            id: id.map(str::to_owned),
            delta: String::new(),
            completed: None,
        });
        self.items.last_mut().unwrap()
    }

    fn finish(self, status: &str, error_message: Option<&str>) -> Result<String, RpcError> {
        match status {
            "completed" => {}
            "interrupted" => return Err(RpcError::cancelled()),
            _ => {
                let message = error_message
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Codex 生成提交信息失败");
                return Err(RpcError::io(message));
            }
        }
        if self.overflowed {
            return Err(RpcError::io("Codex 返回的提交信息过长"));
        }
        let combined = self
            .items
            .iter()
            .filter_map(|item| {
                item.completed
                    .as_deref()
                    .or_else(|| (!item.delta.is_empty()).then_some(item.delta.as_str()))
            })
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");
        let trimmed = combined.trim();
        if trimmed.is_empty() {
            return Err(RpcError::io("Codex 未返回提交信息"));
        }
        Ok(trimmed.to_owned())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ModelChoice {
    id: String,
    effort: Option<String>,
}

#[derive(Debug)]
enum ThreadValidationError {
    Security(RpcError),
    ModelMismatch(RpcError),
}

fn sanitize_config_overrides(
    loaded: &Value,
) -> Result<(serde_json::Map<String, Value>, serde_json::Map<String, Value>), RpcError> {
    let config = loaded["config"]
        .as_object()
        .ok_or_else(|| RpcError::io("Missing Codex config"))?;
    let mut servers = serde_json::Map::new();
    if let Some(mcp) = config.get("mcp_servers") {
        for name in mcp
            .as_object()
            .ok_or_else(|| RpcError::io("Invalid MCP config"))?
            .keys()
        {
            servers.insert(name.clone(), json!({"enabled": false}));
        }
    }
    let mut plugins = serde_json::Map::new();
    if let Some(raw_plugins) = config.get("plugins") {
        if let Some(obj) = raw_plugins.as_object() {
            for name in obj.keys() {
                plugins.insert(name.clone(), json!({"enabled": false}));
            }
        }
    }
    Ok((servers, plugins))
}

fn build_thread_start_params(
    cwd: &str,
    model: Option<&str>,
    servers: serde_json::Map<String, Value>,
    plugins: serde_json::Map<String, Value>,
) -> Value {
    let mut params = json!({
        "allowProviderModelFallback": false,
        "cwd": cwd,
        "threadSource": THREAD_SOURCE,
        "ephemeral": true,
        "approvalPolicy": "never",
        "permissions": READ_ONLY,
        "runtimeWorkspaceRoots": [],
        "environments": [],
        "dynamicTools": [],
        "selectedCapabilityRoots": [],
        "config": {
            "mcp_servers": servers,
            "plugins": plugins,
            "web_search": "disabled",
            "project_doc_max_bytes": 0,
            "features": {
                "apps": false,
                "plugins": false,
                "hooks": false,
                "memories": false,
                "code_mode": false,
                "code_mode_only": false,
                "shell_tool": false,
                "shell_snapshot": false,
                "unified_exec": false,
                "view_image": false,
                "image_generation": false,
                "multi_agent": false,
                "multi_agent_v2": false,
                "computer_use": false,
                "browser_use": false,
                "browser_use_external": false,
                "request_permissions_tool": false,
                "skip_host_skill_discovery": true,
                "skill_mcp_dependency_install": false
            },
            "skills.include_instructions": false,
            "cloud.skills.enabled": false,
            "tools.experimental_request_user_input.enabled": false,
            "tools.update_plan.enabled": false
        }
    });
    if let Some(model) = model.map(str::trim).filter(|m| !m.is_empty()) {
        params["model"] = json!(model);
    }
    params
}

fn validate_thread_start(
    started: &Value,
    parent_thread_id: Option<&str>,
    expected_model: Option<&str>,
) -> Result<String, (Option<String>, ThreadValidationError)> {
    let thread_id = started["thread"]["id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or_else(|| {
            (
                None,
                ThreadValidationError::Security(RpcError::io("Codex 未返回临时线程 ID")),
            )
        })?
        .to_owned();
    if parent_thread_id.is_some_and(|parent| parent == thread_id) {
        return Err((
            None,
            ThreadValidationError::Security(RpcError::io(
                "Codex 返回了主会话线程 ID，已拒绝发送提交信息请求",
            )),
        ));
    }
    if started["thread"]["ephemeral"] != true
        || started["approvalPolicy"] != "never"
        || started["sandbox"]["type"] != "readOnly"
        || started["sandbox"]["networkAccess"] != false
    {
        return Err((
            Some(thread_id),
            ThreadValidationError::Security(RpcError::io(
                "Codex 未应用临时只读且禁网的沙箱策略，已拒绝发送提交信息请求",
            )),
        ));
    }
    if let Some(expected) = expected_model.filter(|m| !m.is_empty()) {
        if started["model"] != expected {
            return Err((
                Some(thread_id),
                ThreadValidationError::ModelMismatch(RpcError::io(
                    "Codex 未按请求使用指定模型",
                )),
            ));
        }
    }
    Ok(thread_id)
}

fn build_turn_start_params(
    thread_id: &str,
    model: Option<&str>,
    effort: Option<&str>,
    prompt: &str,
) -> Value {
    let mut params = json!({
        "threadId": thread_id,
        "permissions": READ_ONLY,
        "runtimeWorkspaceRoots": [],
        "input": [{"type": "text", "text": prompt}],
    });
    if let Some(model) = model.map(str::trim).filter(|m| !m.is_empty()) {
        params["model"] = json!(model);
    }
    if let Some(effort) = effort.map(str::trim).filter(|e| !e.is_empty()) {
        params["effort"] = json!(effort);
    }
    params
}

fn choose_models(models: &[Value], requested: Option<&str>) -> Vec<Option<ModelChoice>> {
    let make_choice = |m: &Value| {
        let id = string(&m["model"]).trim();
        if id.is_empty() {
            return None;
        }
        let supported = levels(m);
        let effort = if supported.iter().any(|e| e == "low") {
            Some("low".to_owned())
        } else {
            m["defaultReasoningEffort"]
                .as_str()
                .map(str::trim)
                .filter(|e| !e.is_empty())
                .map(str::to_owned)
        };
        Some(ModelChoice {
            id: id.to_owned(),
            effort,
        })
    };
    let mut out: Vec<Option<ModelChoice>> = Vec::new();
    if let Some(req) = requested.map(str::trim).filter(|m| !m.is_empty()) {
        if let Some(found) = models
            .iter()
            .find(|m| string(&m["model"]) == req)
            .and_then(make_choice)
        {
            out.push(Some(found));
        }
    }
    // `model_list()` sorts `isDefault == true` first.
    if let Some(default) = models.first().and_then(make_choice) {
        if !out
            .iter()
            .any(|c| c.as_ref().is_some_and(|choice| choice.id == default.id))
        {
            out.push(Some(default));
        }
    }
    if out.is_empty() {
        out.push(None);
    }
    out
}

pub(super) fn deny_server_request(method: &str, id: &Value) -> Value {
    match method {
        "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => {
            json!({"id": id, "result": {"decision": "decline"}})
        }
        "item/permissions/requestApproval" => {
            json!({"id": id, "result": {"permissions": {}, "scope": "turn"}})
        }
        "item/tool/requestUserInput" => {
            json!({"id": id, "result": {"answers": {}}})
        }
        "item/tool/call" => {
            json!({
                "id": id,
                "result": {
                    "success": false,
                    "contentItems": [{"type": "inputText", "text": "Tools are disabled for commit message generation"}]
                }
            })
        }
        _ => {
            json!({
                "id": id,
                "error": {"code": -32601, "message": "Unsupported client request on ephemeral commit thread"}
            })
        }
    }
}

pub(super) async fn deny_live_request(shared: &Shared, method: &str, id: &Value) {
    let _ = shared.write(&deny_server_request(method, id)).await;
}

async fn resolve_codex_launch() -> Result<AcpLaunch, RpcError> {
    let spec = harness::acp_harness("codex")
        .ok_or_else(|| RpcError::io("未找到 Codex 运行环境配置"))?;
    let base: HashMap<String, String> = std::env::vars().collect();
    let shell = harness::login_shell(&base);
    let login = harness::read_login_env(shell).await;
    let mut env = harness::user_env(&base, login.as_ref());
    env.remove(PLUGIN_ID_ENV);
    #[cfg(debug_assertions)]
    let override_bin = std::env::var_os("HELM_CODEX_BIN").map(PathBuf::from);
    #[cfg(not(debug_assertions))]
    let override_bin: Option<PathBuf> = None;
    let bin = match override_bin {
        Some(path) if path.is_file() => Some(path),
        Some(_) => None,
        None => harness::find_in_path(
            spec.runtime.command,
            env.get("PATH").map(String::as_str).unwrap_or(""),
        ),
    }
    .ok_or_else(|| RpcError::io(spec.install_hint))?;
    Ok(AcpLaunch {
        bin,
        args: spec.runtime.args.iter().map(|s| s.to_string()).collect(),
        env,
    })
}

async fn live_request(
    shared: &Shared,
    method: &str,
    params: Value,
    timeout: Duration,
    cancel: &CancelState,
) -> Result<Value, RpcError> {
    let (id, response) = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(RpcError::cancelled()),
        sent = shared.send_request(method, params) => sent?,
    };
    let mut guard = PendingRpcGuard {
        shared,
        id,
        active: true,
    };
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(RpcError::cancelled()),
        res = tokio::time::timeout(timeout, response) => {
            guard.active = false;
            match res {
                Ok(Ok(value)) => value,
                Ok(Err(_)) => Err(RpcError::io("Codex 进程已退出")),
                Err(_) => {
                    shared.pending.lock().unwrap().remove(&id);
                    Err(RpcError::io(format!("读取 {method} 超时")))
                }
            }
        }
    }
}

async fn live_cleanup_request(shared: &Shared, method: &str, params: Value) {
    let Ok((id, response)) = shared.send_request(method, params).await else {
        return;
    };
    let mut guard = PendingRpcGuard {
        shared,
        id,
        active: true,
    };
    let res = tokio::time::timeout(CLEANUP_TIMEOUT, response).await;
    if res.is_ok() {
        guard.active = false;
    }
}

async fn run_live(
    shared: &Arc<Shared>,
    cwd: &str,
    prompt: &str,
    requested_model: Option<&str>,
    cancel: &CancelState,
) -> Result<String, RpcError> {
    let state = shared.codex.as_ref().ok_or_else(|| RpcError::io("Codex 未就绪"))?;
    let parent = shared.session_id().map_err(RpcError::io)?;
    let loaded = live_request(shared, "config/read", json!({"cwd": cwd}), RPC_TIMEOUT, cancel).await?;
    let (servers, plugins) = sanitize_config_overrides(&loaded)?;

    let mut models = state.models.lock().unwrap().clone();
    if models.is_empty() {
        if let Ok(result) = live_request(shared, "model/list", json!({"limit": 100}), RPC_TIMEOUT, cancel).await {
            models = model_list(&result);
        }
    }
    let choices = choose_models(&models, requested_model);
    let mut last_err: Option<RpcError> = None;

    for choice in choices {
        if cancel.is_cancelled() {
            return Err(RpcError::cancelled());
        }
        if shared.stopped.load(Ordering::SeqCst) || !shared.alive.load(Ordering::SeqCst) {
            return Err(RpcError::io("Codex 会话已关闭"));
        }
        let expected_model = choice.as_ref().map(|c| c.id.as_str());
        let effort = choice.as_ref().and_then(|c| c.effort.as_deref());
        let params = build_thread_start_params(cwd, expected_model, servers.clone(), plugins.clone());
        let started = match live_request(shared, "thread/start", params, RPC_TIMEOUT, cancel).await {
            Ok(started) => started,
            Err(err) if err.is_cancelled() => return Err(err),
            Err(err) => {
                last_err = Some(err);
                continue;
            }
        };
        let thread_id = match validate_thread_start(&started, Some(&parent), expected_model) {
            Ok(id) => id,
            Err((Some(bad_id), ThreadValidationError::Security(err))) => {
                live_cleanup_request(shared, "thread/unsubscribe", json!({"threadId": bad_id})).await;
                return Err(err);
            }
            Err((None, ThreadValidationError::Security(err))) => return Err(err),
            Err((Some(bad_id), ThreadValidationError::ModelMismatch(err))) => {
                live_cleanup_request(shared, "thread/unsubscribe", json!({"threadId": bad_id})).await;
                last_err = Some(err);
                continue;
            }
            Err((None, ThreadValidationError::ModelMismatch(err))) => {
                last_err = Some(err);
                continue;
            }
        };

        state.commit.track_thread(&thread_id);
        let _thread_guard = LiveThreadGuard {
            state: &state.commit,
            thread_id: thread_id.clone(),
        };
        let (done_tx, done_rx) = oneshot::channel();
        state.commit.register_pending(&thread_id, done_tx);

        let active_model = expected_model.or_else(|| started["model"].as_str());
        let turn_params = build_turn_start_params(&thread_id, active_model, effort, prompt);
        let turn_res = live_request(shared, "turn/start", turn_params, RPC_TIMEOUT, cancel).await;
        let result = match turn_res {
            Ok(turn) => {
                let turn_id = turn["turn"]["id"].as_str().map(str::to_owned);
                if let Some(ref tid) = turn_id {
                    state.commit.set_turn_id(&thread_id, tid.clone());
                }
                if cancel.is_cancelled() {
                    if let Some(ref tid) = turn_id {
                        live_cleanup_request(
                            shared,
                            "turn/interrupt",
                            json!({"threadId": thread_id, "turnId": tid}),
                        )
                        .await;
                    }
                    Err(RpcError::cancelled())
                } else {
                    tokio::select! {
                        biased;
                        _ = cancel.cancelled() => {
                            if let Some(ref tid) = turn_id {
                                live_cleanup_request(
                                    shared,
                                    "turn/interrupt",
                                    json!({"threadId": thread_id, "turnId": tid}),
                                )
                                .await;
                            }
                            Err(RpcError::cancelled())
                        }
                        res = done_rx => match res {
                            Ok(val) => val,
                            Err(_) => Err(RpcError::io("Codex 会话已关闭")),
                        }
                    }
                }
            }
            Err(err) => Err(err),
        };
        state.commit.remove_pending(&thread_id);
        live_cleanup_request(shared, "thread/unsubscribe", json!({"threadId": thread_id})).await;
        return result;
    }

    Err(last_err.unwrap_or_else(|| RpcError::io("无法启动 Codex 提交信息线程")))
}

struct StandaloneClient {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
    buf: Vec<u8>,
    next_id: u64,
    cancel: Arc<CancelState>,
}

impl StandaloneClient {
    async fn connect(
        launch: &AcpLaunch,
        cwd: &Path,
        cancel: Arc<CancelState>,
    ) -> Result<Self, RpcError> {
        let mut child = spawn(launch, cwd, false).map_err(RpcError::io)?;
        cancel.set_standalone_pid(child.id());
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| RpcError::io("stdin unavailable"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| RpcError::io("stdout unavailable"))?;
        if let Some(stderr) = child.stderr.take() {
            tokio::spawn(read_capped_lines(BufReader::new(stderr), |_| {}));
        }
        let mut client = Self {
            child,
            stdin: Some(stdin),
            stdout: BufReader::with_capacity(256 * 1024, stdout),
            buf: Vec::new(),
            next_id: 1,
            cancel,
        };
        let init_res = tokio::time::timeout(STANDALONE_INIT_TIMEOUT, async {
            client.request("initialize", initialize(), None).await?;
            client
                .write_json(&json!({"method": "initialized", "params": {}}))
                .await
        })
        .await;
        match init_res {
            Ok(Ok(())) => Ok(client),
            Ok(Err(err)) => {
                client.close().await;
                Err(err)
            }
            Err(_) => {
                client.close().await;
                Err(RpcError::io("启动 Codex 超时"))
            }
        }
    }

    async fn write_json(&mut self, value: &Value) -> Result<(), RpcError> {
        let stdin = self
            .stdin
            .as_mut()
            .ok_or_else(|| RpcError::io("Codex 进程已关闭"))?;
        let mut bytes = serde_json::to_vec(value).map_err(RpcError::io)?;
        bytes.push(b'\n');
        stdin.write_all(&bytes).await.map_err(RpcError::io)?;
        stdin.flush().await.map_err(RpcError::io)
    }

    async fn read_message(&mut self) -> Result<Value, RpcError> {
        loop {
            self.buf.clear();
            match read_capped_line(&mut self.stdout, &mut self.buf)
                .await
                .map_err(RpcError::io)?
            {
                LineRead::Line => {}
                LineRead::Eof => return Err(RpcError::io("Codex 进程已退出")),
                LineRead::Oversized => {
                    return Err(RpcError::io("Codex 输出超过单行长度限制"));
                }
            }
            if let Ok(value) = serde_json::from_slice::<Value>(&self.buf) {
                return Ok(value);
            }
        }
    }

    async fn request(
        &mut self,
        method: &str,
        params: Value,
        mut on_notification: Option<&mut StandaloneTurn>,
    ) -> Result<Value, RpcError> {
        let id = self.next_id;
        self.next_id += 1;
        self.write_json(&json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))
            .await?;
        let cancel = self.cancel.clone();
        loop {
            let message = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(RpcError::cancelled()),
                msg = self.read_message() => msg?,
            };
            if let Some(msg_method) = message.get("method").and_then(Value::as_str) {
                if let Some(req_id) = message.get("id") {
                    let reply = deny_server_request(msg_method, req_id);
                    let _ = self.write_json(&reply).await;
                } else if let Some(turn) = on_notification.as_deref_mut() {
                    turn.receive(msg_method, &message["params"]);
                }
            } else if message.get("id").and_then(Value::as_u64) == Some(id) {
                if let Some(error) = message.get("error") {
                    return Err(RpcError::from_value(error));
                }
                return Ok(message.get("result").cloned().unwrap_or(Value::Null));
            }
        }
    }

    async fn wait_turn(&mut self, turn: &mut StandaloneTurn) -> Result<String, RpcError> {
        let cancel = self.cancel.clone();
        loop {
            if let Some(result) = turn.completed.take() {
                return result;
            }
            let message = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(RpcError::cancelled()),
                msg = self.read_message() => msg?,
            };
            if let Some(msg_method) = message.get("method").and_then(Value::as_str) {
                if let Some(req_id) = message.get("id") {
                    let reply = deny_server_request(msg_method, req_id);
                    let _ = self.write_json(&reply).await;
                } else {
                    turn.receive(msg_method, &message["params"]);
                }
            }
        }
    }

    async fn best_effort_cleanup(&mut self, method: &str, params: Value) {
        let id = self.next_id;
        self.next_id += 1;
        let payload = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
        let _ = tokio::time::timeout(STANDALONE_CLEANUP_TIMEOUT, async {
            self.write_json(&payload).await?;
            loop {
                let message = self.read_message().await?;
                if let Some(msg_method) = message.get("method").and_then(Value::as_str) {
                    if let Some(req_id) = message.get("id") {
                        let _ = self.write_json(&deny_server_request(msg_method, req_id)).await;
                    }
                } else if message.get("id").and_then(Value::as_u64) == Some(id) {
                    return Ok::<(), RpcError>(());
                }
            }
        })
        .await;
    }

    async fn close(&mut self) {
        self.cancel.set_standalone_pid(None);
        drop(self.stdin.take());
        if tokio::time::timeout(STANDALONE_WAIT_TIMEOUT, self.child.wait())
            .await
            .is_err()
        {
            let _ = self.child.kill().await;
            let _ = self.child.wait().await;
        }
    }
}

impl Drop for StandaloneClient {
    fn drop(&mut self) {
        self.cancel.kill_standalone();
        let _ = self.child.start_kill();
    }
}

struct StandaloneTurn {
    thread_id: String,
    turn_id: Option<String>,
    acc: MessageAccumulator,
    completed: Option<Result<String, RpcError>>,
}

impl StandaloneTurn {
    fn new(thread_id: String) -> Self {
        Self {
            thread_id,
            turn_id: None,
            acc: MessageAccumulator::default(),
            completed: None,
        }
    }

    fn receive(&mut self, method: &str, params: &Value) {
        if params["threadId"].as_str() != Some(self.thread_id.as_str()) {
            return;
        }
        let notif_turn = params["turnId"]
            .as_str()
            .or_else(|| params["turn"]["id"].as_str());
        if let (Some(expected), Some(actual)) = (self.turn_id.as_deref(), notif_turn) {
            if !actual.is_empty() && actual != expected {
                return;
            }
        }
        match method {
            "item/agentMessage/delta" => {
                self.acc
                    .push_delta(params["itemId"].as_str(), string(&params["delta"]));
            }
            "item/completed" if params["item"]["type"] == "agentMessage" => {
                if let Some(text) = params["item"]["text"].as_str() {
                    self.acc.set_completed(params["item"]["id"].as_str(), text);
                }
            }
            "turn/completed" if self.completed.is_none() => {
                let status = string(&params["turn"]["status"]);
                let err_msg = params["turn"]["error"]["message"].as_str();
                let acc = std::mem::take(&mut self.acc);
                self.completed = Some(acc.finish(status, err_msg));
            }
            _ => {}
        }
    }
}

async fn run_standalone(
    launch: &AcpLaunch,
    cwd: &str,
    prompt: &str,
    requested_model: Option<&str>,
    cancel: Arc<CancelState>,
) -> Result<String, RpcError> {
    let cwd_path = Path::new(cwd);
    if !cwd_path.is_dir() {
        return Err(RpcError::io("工作目录不存在或不可访问"));
    }
    let mut client = StandaloneClient::connect(launch, cwd_path, cancel.clone()).await?;
    let result = run_standalone_inner(&mut client, cwd, prompt, requested_model, &cancel).await;
    client.close().await;
    result
}

async fn run_standalone_inner(
    client: &mut StandaloneClient,
    cwd: &str,
    prompt: &str,
    requested_model: Option<&str>,
    cancel: &CancelState,
) -> Result<String, RpcError> {
    let loaded = tokio::time::timeout(
        RPC_TIMEOUT,
        client.request("config/read", json!({"cwd": cwd}), None),
    )
    .await
    .map_err(|_| RpcError::io("读取 Codex 配置超时"))??;
    let (servers, plugins) = sanitize_config_overrides(&loaded)?;

    let models = match tokio::time::timeout(
        RPC_TIMEOUT,
        client.request("model/list", json!({"limit": 100}), None),
    )
    .await
    {
        Ok(Ok(value)) => model_list(&value),
        _ => Vec::new(),
    };
    let choices = choose_models(&models, requested_model);
    let mut last_err: Option<RpcError> = None;

    for choice in choices {
        if cancel.is_cancelled() {
            return Err(RpcError::cancelled());
        }
        let expected_model = choice.as_ref().map(|c| c.id.as_str());
        let effort = choice.as_ref().and_then(|c| c.effort.as_deref());
        let params = build_thread_start_params(cwd, expected_model, servers.clone(), plugins.clone());
        let started = match tokio::time::timeout(
            RPC_TIMEOUT,
            client.request("thread/start", params, None),
        )
        .await
        {
            Ok(Ok(value)) => value,
            Ok(Err(err)) if err.is_cancelled() => return Err(err),
            Ok(Err(err)) => {
                last_err = Some(err);
                continue;
            }
            Err(_) => {
                last_err = Some(RpcError::io("启动 Codex 临时线程超时"));
                continue;
            }
        };
        let thread_id = match validate_thread_start(&started, None, expected_model) {
            Ok(id) => id,
            Err((Some(bad_id), ThreadValidationError::Security(err))) => {
                client
                    .best_effort_cleanup("thread/unsubscribe", json!({"threadId": bad_id}))
                    .await;
                return Err(err);
            }
            Err((None, ThreadValidationError::Security(err))) => return Err(err),
            Err((Some(bad_id), ThreadValidationError::ModelMismatch(err))) => {
                client
                    .best_effort_cleanup("thread/unsubscribe", json!({"threadId": bad_id}))
                    .await;
                last_err = Some(err);
                continue;
            }
            Err((None, ThreadValidationError::ModelMismatch(err))) => {
                last_err = Some(err);
                continue;
            }
        };

        let mut turn = StandaloneTurn::new(thread_id.clone());
        let active_model = expected_model.or_else(|| started["model"].as_str());
        let turn_params = build_turn_start_params(&thread_id, active_model, effort, prompt);
        let turn_res = tokio::time::timeout(
            RPC_TIMEOUT,
            client.request("turn/start", turn_params, Some(&mut turn)),
        )
        .await;
        let result = match turn_res {
            Ok(Ok(started_turn)) => {
                let turn_id = started_turn["turn"]["id"].as_str().map(str::to_owned);
                turn.turn_id = turn_id.clone();
                if cancel.is_cancelled() {
                    if let Some(ref tid) = turn_id {
                        client
                            .best_effort_cleanup(
                                "turn/interrupt",
                                json!({"threadId": thread_id, "turnId": tid}),
                            )
                            .await;
                    }
                    Err(RpcError::cancelled())
                } else {
                    let outcome = client.wait_turn(&mut turn).await;
                    if outcome.as_ref().is_err_and(RpcError::is_cancelled) {
                        if let Some(ref tid) = turn_id {
                            client
                                .best_effort_cleanup(
                                    "turn/interrupt",
                                    json!({"threadId": thread_id, "turnId": tid}),
                                )
                                .await;
                        }
                    }
                    outcome
                }
            }
            Ok(Err(err)) => Err(err),
            Err(_) => Err(RpcError::io("启动 Codex 提交信息轮次超时")),
        };
        client
            .best_effort_cleanup("thread/unsubscribe", json!({"threadId": thread_id}))
            .await;
        return result;
    }

    Err(last_err.unwrap_or_else(|| RpcError::io("无法启动 Codex 提交信息线程")))
}

pub(crate) async fn generate(
    registry: &CommitRegistry,
    request_id: String,
    live: Option<Arc<Shared>>,
    launch: Option<&AcpLaunch>,
    cwd: String,
    prompt: String,
    model: Option<String>,
) -> Result<String, RpcError> {
    if request_id.trim().is_empty() {
        return Err(RpcError::io("提交信息请求 ID 不能为空"));
    }
    if prompt.trim().is_empty() {
        return Err(RpcError::io("提交信息提示词为空"));
    }
    let cancel = registry.register(&request_id)?;
    let _guard = RegistryGuard {
        registry,
        request_id,
        state: cancel.clone(),
    };
    let future = async {
        if let Some(shared) = live {
            run_live(&shared, &cwd, &prompt, model.as_deref(), &cancel).await
        } else {
            let resolved;
            let launch = match launch {
                Some(launch) => launch,
                None => {
                    resolved = tokio::select! {
                        biased;
                        _ = cancel.cancelled() => return Err(RpcError::cancelled()),
                        res = resolve_codex_launch() => res?,
                    };
                    &resolved
                }
            };
            run_standalone(launch, &cwd, &prompt, model.as_deref(), cancel.clone()).await
        }
    };
    let deadline = tokio::time::Instant::now() + COMMIT_TIMEOUT;
    let timed_out = AtomicBool::new(false);
    let result = {
        tokio::pin!(future);
        tokio::select! {
            res = &mut future => res,
            _ = tokio::time::sleep_until(deadline) => {
                timed_out.store(true, Ordering::SeqCst);
                cancel.trigger();
                tokio::time::timeout(CLEANUP_TIMEOUT * 2, &mut future)
                    .await
                    .unwrap_or_else(|_| Err(RpcError::io("Codex 生成提交信息超时")))
            }
        }
    };
    if timed_out.load(Ordering::SeqCst) {
        cancel.kill_standalone();
        return Err(RpcError::io("Codex 生成提交信息超时"));
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_config_disables_all_mcp_servers_and_plugins() {
        let loaded = json!({
            "config": {
                "mcp_servers": {
                    "filesystem": {"enabled": true, "command": "mcp-fs"},
                    "github": {"enabled": true}
                },
                "plugins": {
                    "extra": {"enabled": true}
                }
            }
        });
        let (servers, plugins) = sanitize_config_overrides(&loaded).unwrap();
        assert_eq!(servers["filesystem"], json!({"enabled": false}));
        assert_eq!(servers["github"], json!({"enabled": false}));
        assert_eq!(plugins["extra"], json!({"enabled": false}));

        let empty = sanitize_config_overrides(&json!({"config": {}})).unwrap();
        assert!(empty.0.is_empty());
        assert!(empty.1.is_empty());

        assert!(sanitize_config_overrides(&json!({})).is_err());
        assert!(sanitize_config_overrides(&json!({"config": {"mcp_servers": []}})).is_err());
    }

    #[test]
    fn thread_start_params_enforces_ephemeral_read_only_sandbox() {
        let mut servers = serde_json::Map::new();
        servers.insert("srv".into(), json!({"enabled": false}));
        let params = build_thread_start_params("/path/to/repo", Some("model-a"), servers, serde_json::Map::new());
        assert_eq!(params["ephemeral"], true);
        assert_eq!(params["approvalPolicy"], "never");
        assert_eq!(params["permissions"], ":read-only");
        assert_eq!(params["allowProviderModelFallback"], false);
        assert_eq!(params["model"], "model-a");
        assert_eq!(params["config"]["web_search"], "disabled");
        assert_eq!(params["config"]["mcp_servers"]["srv"]["enabled"], false);
        assert_eq!(params["config"]["features"]["shell_tool"], false);
        assert_eq!(params["config"]["features"]["apps"], false);
        assert_eq!(params["config"]["features"]["plugins"], false);
        assert_eq!(params["config"]["features"]["hooks"], false);
        assert_eq!(params["config"]["features"]["memories"], false);
        assert_eq!(params["config"]["features"]["multi_agent"], false);
        assert_eq!(params["config"]["features"]["browser_use"], false);
        assert_eq!(params["config"]["features"]["skip_host_skill_discovery"], true);
    }

    #[test]
    fn validate_thread_start_rejects_insecure_and_mismatched_responses() {
        let ok = json!({
            "thread": {"id": "ephemeral-1", "ephemeral": true},
            "model": "demo",
            "approvalPolicy": "never",
            "sandbox": {"type": "readOnly", "networkAccess": false}
        });
        assert_eq!(validate_thread_start(&ok, Some("main"), Some("demo")).unwrap(), "ephemeral-1");
        assert_eq!(validate_thread_start(&ok, None, None).unwrap(), "ephemeral-1");

        // Same thread as parent must be rejected without returning thread_id for unsubscribe.
        match validate_thread_start(&ok, Some("ephemeral-1"), Some("demo")) {
            Err((None, ThreadValidationError::Security(_))) => {}
            other => panic!("expected parent rejection without unsubscribe, got {:?}", other.err().map(|(id, _)| id)),
        }

        // Security invariants.
        for mutate in [
            |v: &mut Value| v["thread"]["ephemeral"] = json!(false),
            |v: &mut Value| v["approvalPolicy"] = json!("on-request"),
            |v: &mut Value| v["sandbox"]["type"] = json!("workspace-write"),
            |v: &mut Value| v["sandbox"]["networkAccess"] = json!(true),
        ] {
            let mut bad = ok.clone();
            mutate(&mut bad);
            match validate_thread_start(&bad, Some("main"), Some("demo")) {
                Err((Some(id), ThreadValidationError::Security(_))) => assert_eq!(id, "ephemeral-1"),
                _ => panic!("expected security rejection for {bad}"),
            }
        }

        // Model mismatch is distinct from security rejection.
        let mut wrong_model = ok.clone();
        wrong_model["model"] = json!("other-model");
        match validate_thread_start(&wrong_model, Some("main"), Some("demo")) {
            Err((Some(id), ThreadValidationError::ModelMismatch(_))) => assert_eq!(id, "ephemeral-1"),
            _ => panic!("expected model mismatch"),
        }
    }

    #[test]
    fn choose_models_prefers_requested_then_default_with_low_effort() {
        let models = vec![
            json!({
                "model": "default-model",
                "defaultReasoningEffort": "medium",
                "supportedReasoningEfforts": [{"reasoningEffort": "low"}, {"reasoningEffort": "medium"}]
            }),
            json!({
                "model": "selected-model",
                "defaultReasoningEffort": "high",
                "supportedReasoningEfforts": [{"reasoningEffort": "medium"}, {"reasoningEffort": "high"}]
            }),
        ];
        let picked = choose_models(&models, Some("selected-model"));
        assert_eq!(
            picked,
            vec![
                Some(ModelChoice { id: "selected-model".into(), effort: Some("high".into()) }),
                Some(ModelChoice { id: "default-model".into(), effort: Some("low".into()) }),
            ]
        );
        let fallback = choose_models(&models, Some("missing-model"));
        assert_eq!(
            fallback,
            vec![Some(ModelChoice { id: "default-model".into(), effort: Some("low".into()) })]
        );
        assert_eq!(choose_models(&[], Some("x")), vec![None]);
    }

    #[test]
    fn live_commit_state_isolates_events_and_handles_multiline_messages() {
        let state = LiveCommitState::default();
        let (tx, mut rx) = oneshot::channel();
        state.track_thread("ephemeral-1");
        state.register_pending("ephemeral-1", tx);
        assert!(state.handles_thread(Some("ephemeral-1")));
        assert!(!state.handles_thread(Some("main-thread")));

        // Reasoning items and unrelated thread notifications are ignored.
        state.receive("item/completed", &json!({
            "threadId": "main-thread",
            "item": {"type": "agentMessage", "id": "m0", "text": "main"}
        }));
        state.receive("item/completed", &json!({
            "threadId": "ephemeral-1",
            "item": {"type": "reasoning", "id": "r1", "text": "thinking"}
        }));
        // Deltas are replaced cleanly when completed agentMessage arrives with final text.
        state.receive("item/agentMessage/delta", &json!({
            "threadId": "ephemeral-1",
            "itemId": "m1",
            "delta": "feat: add commit "
        }));
        state.receive("item/completed", &json!({
            "threadId": "ephemeral-1",
            "item": {
                "type": "agentMessage",
                "id": "m1",
                "text": "feat(git): add commit generation\n\nReuse live Codex sessions safely."
            }
        }));
        state.receive("turn/completed", &json!({
            "threadId": "ephemeral-1",
            "turn": {"id": "t1", "status": "completed"}
        }));

        let output = rx.try_recv().unwrap().unwrap();
        assert_eq!(output, "feat(git): add commit generation\n\nReuse live Codex sessions safely.");
    }

    #[test]
    fn message_accumulator_supports_deltas_only_and_rejects_oversized_or_failed_turns() {
        let mut acc = MessageAccumulator::default();
        acc.push_delta(Some("a"), "fix: handle rename\n\n");
        acc.push_delta(Some("a"), "Include original path when committing.");
        assert_eq!(
            acc.finish("completed", None).unwrap(),
            "fix: handle rename\n\nInclude original path when committing."
        );

        // Multi-line message under 16 KB must never be truncated.
        let long_body = format!("feat: summary\n\n{}", "line content\n".repeat(400));
        assert!(long_body.len() < MAX_COMMIT_BYTES && long_body.len() > 4000);
        let mut big = MessageAccumulator::default();
        big.set_completed(Some("m"), &long_body);
        assert_eq!(big.finish("completed", None).unwrap(), long_body.trim());

        // Over 16 KB is rejected instead of silently truncating.
        let mut too_big = MessageAccumulator::default();
        too_big.set_completed(Some("m"), &"x".repeat(MAX_COMMIT_BYTES + 1));
        assert!(too_big.finish("completed", None).is_err());

        // Interrupted maps to cancelled error; failed maps to error message.
        let mut interrupted = MessageAccumulator::default();
        interrupted.push_delta(Some("a"), "partial");
        assert!(interrupted.finish("interrupted", None).unwrap_err().is_cancelled());

        let mut failed = MessageAccumulator::default();
        failed.push_delta(Some("a"), "partial");
        assert_eq!(failed.finish("failed", Some("model error")).unwrap_err().message, "model error");
    }

    #[test]
    fn deny_server_request_rejects_all_tool_and_permission_requests() {
        assert_eq!(
            deny_server_request("item/commandExecution/requestApproval", &json!(1)),
            json!({"id": 1, "result": {"decision": "decline"}})
        );
        assert_eq!(
            deny_server_request("item/fileChange/requestApproval", &json!(2)),
            json!({"id": 2, "result": {"decision": "decline"}})
        );
        assert_eq!(
            deny_server_request("item/permissions/requestApproval", &json!(3)),
            json!({"id": 3, "result": {"permissions": {}, "scope": "turn"}})
        );
        assert_eq!(
            deny_server_request("item/tool/requestUserInput", &json!(4)),
            json!({"id": 4, "result": {"answers": {}}})
        );
        assert_eq!(
            deny_server_request("item/tool/call", &json!(5))["result"]["success"],
            false
        );
        assert_eq!(
            deny_server_request("unknown/method", &json!(6))["error"]["code"],
            -32601
        );
    }

    #[tokio::test]
    async fn registry_rejects_duplicates_and_closes_pending_live_turns() {
        let registry = CommitRegistry::default();
        let state = registry.register("req-1").unwrap();
        assert!(registry.register("req-1").is_err());
        registry.cancel("req-1").await;
        assert!(state.is_cancelled());
        registry.finish("req-1", &state);
        assert!(registry.register("req-1").is_ok());

        let live = LiveCommitState::default();
        let (tx, mut rx) = oneshot::channel();
        live.track_thread("ephemeral-2");
        live.register_pending("ephemeral-2", tx);
        live.close_all();
        assert!(!live.handles_thread(Some("ephemeral-2")));
        assert!(rx.try_recv().unwrap().is_err());
    }
}
