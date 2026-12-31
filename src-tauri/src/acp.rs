pub mod codex;
mod commit;
pub use commit::CommitJob;
mod elicitation;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{oneshot, watch};

use crate::harness::AcpLaunch;
use crate::protocol::{CommandInfo, ImageInput, LoadedSubagentSession, SessionEvent, SubagentSummary};
use crate::router::{self, RouterSession, TurnMode};
use crate::session::{
    process_exists, read_capped_line, read_capped_lines, terminate_pid, terminate_pids, EventSink,
    LineRead, MAX_LINE_BYTES, SessionError,
};

pub(crate) const PLUGIN_ID_ENV: &str = "HELM_HARNESS_PLUGIN_ID";
const PLUGIN_CALL_TIMEOUT: Duration = Duration::from_secs(8);
const PLUGIN_START_TIMEOUT: Duration = Duration::from_secs(20);

fn external_plugin(launch: &AcpLaunch) -> bool {
    launch.env.contains_key(PLUGIN_ID_ENV)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpConfigChoice {
    pub config_id: String,
    pub value: String,
}

#[derive(Debug, Clone)]
pub struct AcpStartArgs {
    pub tab_id: String,
    pub cwd: PathBuf,
    pub resume_session_id: Option<String>,
    pub resume_without_replay: bool,
    pub dangerously_skip_permissions: bool,
    pub initial_config: Vec<AcpConfigChoice>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpSessionInfo {
    pub session_id: String,
    pub cwd: String,
    pub title: String,
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone)]
pub struct RpcError {
    pub code: Option<i64>,
    pub message: String,
}

impl RpcError {
    pub const CANCELLED_CODE: i64 = -32800;

    fn from_value(error: &Value) -> Self {
        let message = error.get("data").and_then(Value::as_str).filter(|s| !s.is_empty())
            .or_else(|| error.get("message").and_then(Value::as_str))
            .unwrap_or("未知错误");
        Self { code: error.get("code").and_then(Value::as_i64), message: message.to_string() }
    }

    fn io(error: impl std::fmt::Display) -> Self {
        Self { code: None, message: error.to_string() }
    }

    pub fn cancelled() -> Self {
        Self { code: Some(Self::CANCELLED_CODE), message: "已取消生成提交信息".to_string() }
    }

    pub fn is_cancelled(&self) -> bool {
        self.code == Some(Self::CANCELLED_CODE)
    }
}

impl std::fmt::Display for RpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for RpcError {}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ReadyState {
    Starting,
    Ready,
    Failed,
}

#[derive(Default)]
struct AntigravityPrompts {
    next: u64,
    pending: usize,
    cancelling: bool,
    completed: Option<(u64, Result<Value, RpcError>)>,
}

struct UsageProbeGuard<'a> {
    shared: &'a Shared,
}

impl<'a> UsageProbeGuard<'a> {
    fn start(shared: &'a Shared) -> Self {
        *shared.usage_probe.lock().unwrap() = Some(String::new());
        Self { shared }
    }

    fn take_output(&self) -> String {
        self.shared.usage_probe.lock().unwrap().take().unwrap_or_default()
    }
}

impl Drop for UsageProbeGuard<'_> {
    fn drop(&mut self) {
        *self.shared.usage_probe.lock().unwrap() = None;
    }
}

pub(crate) struct Shared {
    harness_id: String,
    auth_generation: u64,
    external: bool,
    plugin_plan: AtomicBool,
    plugin_usage: AtomicBool,
    plugin_subagents: AtomicBool,
    accept_updates: AtomicBool,
    router: Option<Arc<RouterSession>>,
    subagent: Option<crate::external_subagent::Bridge>,
    is_antigravity: AtomicBool,
    agy_auto_compact_override: Option<crate::protocol::AutoCompactOverride>,
    close_before_exit: AtomicBool,
    has_usage_command: AtomicBool,
    usage_probe: Mutex<Option<String>>,
    agy_prompts: tokio::sync::Mutex<AntigravityPrompts>,
    forms_enabled: bool,
    forms: Mutex<HashMap<String, elicitation::Pending>>,
    agy_steering: AtomicBool,
    extension_steering: AtomicBool,
    suppress_replay: AtomicBool,
    tps: Mutex<crate::tps::AcpTpsTracker>,
    codex: Option<codex::State>,
    stdin: tokio::sync::Mutex<ChildStdin>,
    alive: AtomicBool,
    exited: Arc<AtomicBool>,
    stopped: AtomicBool,
    in_flight: AtomicBool,
    next_id: AtomicU64,
    next_permission: AtomicU64,
    pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value, RpcError>>>>,
    permissions: Mutex<HashMap<String, Value>>,
    session_id: Mutex<Option<String>>,
    config: Mutex<(Vec<Value>, bool)>,
    ready: watch::Sender<ReadyState>,
    sink: EventSink,
    tab_id: String,
    pid: Option<u32>,
}

impl Shared {
    fn emit(&self, event: SessionEvent) {
        if !self.stopped.load(Ordering::SeqCst) {
            (self.sink)(&self.tab_id, event);
        }
    }

    fn emit_error(&self, during: &str, error: RpcError) {
        self.emit(SessionEvent::AcpError {
            during: during.to_string(),
            code: error.code,
            message: error.message,
            auth_required: error.code == Some(-32000),
        });
    }

    async fn write(&self, value: &Value) -> Result<(), SessionError> {
        let mut bytes = serde_json::to_vec(value).map_err(|e| SessionError::Io(e.to_string()))?;
        bytes.push(b'\n');
        let write = async {
            let mut stdin = self.stdin.lock().await;
            stdin.write_all(&bytes).await.map_err(|e| SessionError::Io(e.to_string()))?;
            stdin.flush().await.map_err(|e| SessionError::Io(e.to_string()))
        };
        if !self.external {
            return write.await;
        }
        tokio::time::timeout(PLUGIN_CALL_TIMEOUT, write).await.unwrap_or_else(|_| {
            if let Some(pid) = self.pid { kill_plugin_group(pid); }
            Err(SessionError::Io("插件未读取 ACP 请求".into()))
        })
    }

    async fn begin_request(&self, method: &str, params: Value) -> Result<oneshot::Receiver<Result<Value, RpcError>>, RpcError> {
        self.send_request(method, params).await.map(|(_, response)| response)
    }

    async fn send_request(&self, method: &str, params: Value) -> Result<(u64, oneshot::Receiver<Result<Value, RpcError>>), RpcError> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst) + 1;
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        if let Err(error) = self.write(&json!({"jsonrpc":"2.0","id":id,"method":method,"params":params})).await {
            self.pending.lock().unwrap().remove(&id);
            return Err(RpcError::io(error));
        }
        Ok((id, rx))
    }

    async fn metadata_request(&self, method: &str, params: Value) -> Result<Value, RpcError> {
        let (id, response) = self.send_request(method, params).await?;
        match tokio::time::timeout(Duration::from_secs(5), response).await {
            Ok(result) => result.map_err(|_| RpcError::io("ACP 进程已退出"))?,
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                Err(RpcError::io(format!("读取 {method} 超时")))
            }
        }
    }

    async fn request(&self, method: &str, params: Value) -> Result<Value, RpcError> {
        let response = self.begin_request(method, params).await?;
        let result = if self.external {
            tokio::time::timeout(PLUGIN_CALL_TIMEOUT, response).await.map_err(|_| {
                if let Some(pid) = self.pid { kill_plugin_group(pid); }
                RpcError::io(format!("插件未响应 {method}"))
            })?
        } else {
            response.await
        };
        result.map_err(|_| RpcError::io("ACP 进程已退出"))?
    }

    // Kimi 2.3 can acknowledge a turn before persisting its messages. Give
    // session/close a bounded chance to flush history before sending SIGTERM.
    fn close_session(self: &Arc<Self>) -> Option<oneshot::Receiver<()>> {
        if !self.close_before_exit.load(Ordering::SeqCst) { return None; }
        let id = self.session_id.lock().unwrap().clone()?;
        let shared = self.clone();
        let (tx, rx) = oneshot::channel();
        tauri::async_runtime::spawn(async move {
            let _ = tokio::time::timeout(Duration::from_secs(1),
                shared.request("session/close", json!({"sessionId":id}))).await;
            let _ = tx.send(());
        });
        Some(rx)
    }

    fn terminate_process(&self) {
        if let Some(pid) = self.pid {
            if self.external { kill_plugin_group(pid); } else { terminate_pid(pid); }
        }
    }

    fn session_id(&self) -> Result<String, SessionError> {
        if !self.alive.load(Ordering::SeqCst) || *self.ready.borrow() != ReadyState::Ready {
            return Err(SessionError::NotRunning);
        }
        self.session_id.lock().unwrap().clone().ok_or(SessionError::NotRunning)
    }

    async fn wait_ready(&self) -> Result<String, SessionError> {
        let mut ready = self.ready.subscribe();
        let wait = async {
            loop {
                match *ready.borrow_and_update() {
                    ReadyState::Ready => return self.session_id(),
                    ReadyState::Failed => return Err(SessionError::NotRunning),
                    ReadyState::Starting => {}
                }
                if ready.changed().await.is_err() {
                    return Err(SessionError::NotRunning);
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(90), wait)
            .await.map_err(|_| SessionError::Io("启动超时".to_string()))?
    }
}

pub struct AcpManager {
    tabs: Mutex<HashMap<String, Arc<Shared>>>,
    stopping: Mutex<HashMap<String, (u32, Arc<AtomicBool>)>>,
    commit_jobs: commit::CommitRegistry,
    sink: EventSink,
}

impl AcpManager {
    pub fn new(sink: EventSink) -> Self {
        Self {
            tabs: Mutex::new(HashMap::new()),
            stopping: Mutex::new(HashMap::new()),
            commit_jobs: commit::CommitRegistry::default(),
            sink,
        }
    }

    pub(crate) fn preview_antigravity(&self, root: PathBuf, tab_id: String, session_id: String) {
        let sink = self.sink.clone();
        tokio::task::spawn_blocking(move || {
            let messages = crate::antigravity_subagents::history_preview(&root, &session_id);
            if !messages.is_empty() {
                sink(&tab_id, SessionEvent::AcpPreview { session_id, messages });
            }
        });
    }

    pub async fn start(&self, args: AcpStartArgs, launch: &AcpLaunch) -> Result<(), SessionError> {
        self.start_with_router(args, launch, None).await
    }

    pub(crate) async fn start_with_router(
        &self, args: AcpStartArgs, launch: &AcpLaunch, router: Option<Arc<RouterSession>>,
    ) -> Result<(), SessionError> {
        self.start_with_subagent(args, launch, router, None, None).await
    }

    pub(crate) async fn start_with_subagent(
        &self, mut args: AcpStartArgs, launch: &AcpLaunch, router: Option<Arc<RouterSession>>,
        history: Option<crate::external_subagent::History>,
        auth: Option<(String, u64)>,
    ) -> Result<(), SessionError> {
        let external = external_plugin(launch);
        if external && (router.is_some() || args.dangerously_skip_permissions || router::reserved_tab(&args.tab_id)) {
            return Err(SessionError::Refused("外部插件不支持 Router 或全放行模式".into()));
        }
        if router.is_some() {
            args.initial_config.retain(|choice| router_config(&choice.config_id));
            args.dangerously_skip_permissions = false;
        }
        let mut tabs = self.tabs.lock().unwrap();
        {
            let mut stopping = self.stopping.lock().unwrap();
            if let Some((pid, exited)) = stopping.get(&args.tab_id) {
                if !exited.load(Ordering::SeqCst) && process_exists(*pid) { return Err(SessionError::AlreadyRunning); }
                stopping.remove(&args.tab_id);
            }
        }
        if tabs.get(&args.tab_id).is_some_and(|tab| tab.alive.load(Ordering::SeqCst)) {
            return Err(SessionError::AlreadyRunning);
        }
        let codex = !external && launch.args.first().is_some_and(|arg| arg == "app-server");
        let cli_args = if router.is_none() || codex {
            Vec::new()
        } else {
            vec!["--agent", router::workspace::AGENT, "--include-default-customizations=false"]
        };
        let subagent = history.filter(|_| router.is_none() && codex && !args.tab_id.starts_with("btw:"))
            .map(|history| crate::external_subagent::Bridge::bind(
                args.tab_id.clone(), self.sink.clone(), false, launch.env.get("PATH").map(String::as_str),
                Some((history, crate::external_subagent::Harness::Codex)),
            ));
        let mut child = spawn_with_args(launch, &args.cwd, !codex && args.dangerously_skip_permissions, &cli_args, subagent.as_ref())?;
        if let Some(router) = &router { router.bind_pid(child.id()); }
        let stdin = child.stdin.take().ok_or_else(|| SessionError::Io("stdin unavailable".into()))?;
        let stdout = child.stdout.take().ok_or_else(|| SessionError::Io("stdout unavailable".into()))?;
        let stderr = child.stderr.take().ok_or_else(|| SessionError::Io("stderr unavailable".into()))?;
        let (harness_id, auth_generation) = auth.unwrap_or_else(|| {
            (if codex { "codex".to_string() } else { String::new() }, 0)
        });
        let (ready, _) = watch::channel(ReadyState::Starting);
        let shared = Arc::new(Shared {
            harness_id,
            auth_generation,
            external,
            plugin_plan: AtomicBool::new(external && plugin_declares(launch, "chat.plan")),
            plugin_usage: AtomicBool::new(external && plugin_declares(launch, "chat.usage")),
            plugin_subagents: AtomicBool::new(external && plugin_declares(launch, "chat.subagents")),
            accept_updates: AtomicBool::new(false),
            forms_enabled: !codex && router.is_none() && (!external || plugin_declares(launch, "chat.questions")),
            forms: Default::default(),
            router,
            subagent: subagent.and_then(Result::ok),
            is_antigravity: AtomicBool::new(false),
            agy_auto_compact_override: (!external && !codex)
                .then(|| launch.env.get("AGY_CLI_AUTO_COMPACT_OVERRIDE").and_then(|v| parse_agy_auto_compact_override(v)))
                .flatten(),
            close_before_exit: AtomicBool::new(false),
            has_usage_command: AtomicBool::new(false),
            usage_probe: Mutex::new(None),
            agy_prompts: Default::default(),
            agy_steering: AtomicBool::new(false),
            extension_steering: AtomicBool::new(false),
            suppress_replay: AtomicBool::new(false),
            tps: Mutex::new(crate::tps::AcpTpsTracker::default()),
            codex: codex.then(|| codex::State::new(args.cwd.clone())),
            stdin: tokio::sync::Mutex::new(stdin), alive: AtomicBool::new(true), exited: Arc::new(AtomicBool::new(false)),
            stopped: AtomicBool::new(false), in_flight: AtomicBool::new(false),
            next_id: AtomicU64::new(0), next_permission: AtomicU64::new(0),
            pending: Mutex::new(HashMap::new()), permissions: Mutex::new(HashMap::new()),
            session_id: Mutex::new(None), config: Mutex::new((Vec::new(), false)),
            ready, sink: self.sink.clone(), tab_id: args.tab_id.clone(), pid: child.id(),
        });
        tabs.insert(args.tab_id.clone(), shared.clone());
        let stderr_shared = shared.clone();
        tokio::spawn(read_capped_lines(BufReader::new(stderr), move |line| {
            if !codex && !external && stderr_shared.harness_id != "kimi" { stderr_shared.emit(SessionEvent::Stderr { line }); }
        }));
        tokio::spawn(read_stdout(child, stdout, shared.clone()));
        tokio::spawn(startup(shared, args));
        Ok(())
    }

    fn live(&self, tab_id: &str) -> Result<Arc<Shared>, SessionError> {
        let shared = self.tabs.lock().unwrap().get(tab_id).cloned().ok_or(SessionError::NotRunning)?;
        if !shared.alive.load(Ordering::SeqCst) { return Err(SessionError::NotRunning); }
        Ok(shared)
    }

    pub(crate) fn live_shared(&self, tab_id: &str) -> Option<Arc<Shared>> {
        self.live(tab_id)
            .ok()
            .filter(|shared| shared.session_id().is_ok())
    }

    fn live_codex(&self, tab_id: &str) -> Option<Arc<Shared>> {
        let shared = self.tabs.lock().unwrap().get(tab_id).cloned()?;
        (shared.codex.is_some()
            && shared.router.is_none()
            && shared.alive.load(Ordering::SeqCst)
            && !shared.stopped.load(Ordering::SeqCst)
            && *shared.ready.borrow() == ReadyState::Ready
            && shared.session_id().is_ok())
        .then_some(shared)
    }

    pub async fn cancel_commit_message(&self, request_id: &str) {
        self.commit_jobs.cancel(request_id).await;
    }

    pub async fn wait_commit_cleanups(&self) {
        self.commit_jobs.wait_cleanups().await;
    }

    pub(crate) fn tab_harness(&self, tab_id: &str) -> Option<String> {
        let tabs = self.tabs.lock().unwrap();
        let shared = tabs.get(tab_id)?;
        if !shared.alive.load(Ordering::SeqCst) {
            return None;
        }
        if !shared.harness_id.is_empty() {
            return Some(shared.harness_id.clone());
        }
        if shared.codex.is_some() {
            Some("codex".to_string())
        } else if shared.is_antigravity.load(Ordering::SeqCst) {
            Some("antigravity".to_string())
        } else {
            None
        }
    }

    pub(crate) fn is_auth_stale(&self, tab_id: &str, current_generation: u64) -> bool {
        self.tabs
            .lock()
            .unwrap()
            .get(tab_id)
            .is_some_and(|shared| {
                shared.alive.load(Ordering::SeqCst)
                    && !shared.stopped.load(Ordering::SeqCst)
                    && shared.auth_generation < current_generation
            })
    }

    pub(crate) fn has_live_antigravity(&self) -> bool {
        self.tabs.lock().unwrap().values().any(|shared| {
            !shared.external
                && shared.codex.is_none()
                && shared.router.is_none()
                && shared.is_antigravity.load(Ordering::SeqCst)
                && shared.alive.load(Ordering::SeqCst)
                && !shared.stopped.load(Ordering::SeqCst)
                && *shared.ready.borrow() == ReadyState::Ready
        })
    }

    pub async fn prompt(&self, tab_id: &str, text: &str, images: &[ImageInput]) -> Result<(), SessionError> {
        self.prompt_with_router(tab_id, text, images, None).await
    }

    pub(crate) async fn prompt_with_router(
        &self, tab_id: &str, text: &str, images: &[ImageInput], mode: Option<TurnMode>,
    ) -> Result<(), SessionError> {
        let shared = self.live(tab_id)?;
        let session_id = shared.wait_ready().await?;
        if shared.codex.is_none() {
            return Self::agy_prompt(shared, session_id, text, images, mode, false).await;
        }
        if shared.in_flight.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_err() {
            return Err(SessionError::Refused("上一轮还在进行，请等待结束或先停止".into()));
        }
        if let Some(router) = &shared.router {
            if let Err(error) = router.begin_turn(mode.unwrap_or(TurnMode::Dispatch)) {
                shared.in_flight.store(false, Ordering::SeqCst);
                return Err(error);
            }
        }
        let result = codex::prompt(shared.clone(), session_id, text, images).await;
        if result.is_err() {
            if let Some(router) = &shared.router { router.end_turn(); }
        }
        result
    }

    pub async fn steer(&self, tab_id: &str, text: &str, images: &[ImageInput]) -> Result<(), SessionError> {
        let shared = self.live(tab_id)?;
        let session_id = shared.session_id()?;
        if shared.router.is_some() {
            return Err(SessionError::Refused("Router 消息需要在独立轮次发送".into()));
        }
        if shared.codex.is_some() {
            return codex::steer(&shared, session_id, text, images).await;
        }
        if !shared.agy_steering.load(Ordering::SeqCst) && !shared.extension_steering.load(Ordering::SeqCst) {
            return Err(SessionError::Refused("当前运行环境或版本不支持插入消息".into()));
        }
        Self::agy_prompt(shared, session_id, text, images, None, true).await
    }

    async fn agy_prompt(
        shared: Arc<Shared>, session_id: String, text: &str, images: &[ImageInput],
        mode: Option<TurnMode>, steer: bool,
    ) -> Result<(), SessionError> {
        let mut requests = shared.agy_prompts.lock().await;
        if steer && requests.pending == 0 {
            return Err(SessionError::Refused("当前没有进行中的轮次".into()));
        }
        if steer && requests.cancelling {
            return Err(SessionError::Refused("当前轮次正在停止".into()));
        }
        if !steer && requests.pending > 0 {
            return Err(SessionError::Refused("上一轮还在进行，请等待结束或先停止".into()));
        }
        if !steer {
            if let Some(router) = &shared.router {
                router.begin_turn(mode.unwrap_or(TurnMode::Dispatch))?;
            }
            shared.tps.lock().unwrap().reset();
            shared.in_flight.store(true, Ordering::SeqCst);
        }
        let mut prompt = Vec::new();
        if !text.is_empty() {
            let text = if shared.router.is_some() {
                format!("Helm Router response guidance:\n{}\n\nUser request:\n{text}", router::RESPONSE_GUIDANCE)
            } else {
                text.to_owned()
            };
            prompt.push(json!({"type":"text","text":text}));
        }
        for image in images {
            if let Some(anchor) = crate::protocol::image_anchor_text(image) {
                prompt.push(json!({"type":"text","text":anchor}));
            }
            prompt.push(json!({"type":"image","mimeType":image.media_type,"data":image.data}));
        }
        if steer && shared.extension_steering.load(Ordering::SeqCst) {
            // The steering extension acknowledges an injection separately. Only the original
            // session/prompt owns the eventual turn completion.
            drop(requests);
            let response = shared.request("_session/steering", json!({
                "sessionId":session_id, "prompt":prompt,
                "_meta":{"steering":{"idleBehavior":"promptRequired"}}
            })).await.map_err(|error| SessionError::Refused(error.message))?;
            return if response["outcome"] == "injected" { Ok(()) }
                else { Err(SessionError::Refused("当前运行环境未接受插入消息".into())) };
        }
        let probe = if shared.harness_id == "antigravity" && shared.is_antigravity.load(Ordering::SeqCst) {
            let id = session_id.clone();
            tokio::time::timeout(Duration::from_millis(250), tokio::task::spawn_blocking(move || {
                crate::antigravity_subagents::RetryProbe::new(crate::antigravity_subagents::brain_root()?, id)
            })).await.ok().and_then(Result::ok).flatten()
        } else {
            None
        };
        let response = match shared.begin_request("session/prompt", json!({"sessionId":session_id,"prompt":prompt})).await {
            Ok(response) => response,
            Err(error) => {
                if !steer {
                    if let Some(router) = &shared.router { router.end_turn(); }
                    shared.in_flight.store(false, Ordering::SeqCst);
                }
                return Err(SessionError::Io(error.message));
            }
        };
        requests.next += 1;
        let sequence = requests.next;
        requests.pending += 1;
        drop(requests);

        let completion = tokio::spawn(async move {
            let result = await_prompt_response(&shared, response, probe).await;
            let mut requests = shared.agy_prompts.lock().await;
            // Agy may complete the previous RPC as soon as a steer takes over.
            // Use the newest accepted prompt's result once all outstanding RPCs settle.
            if (!steer || result.is_ok()) && requests.completed.as_ref().map_or(true, |(id, _)| sequence > *id) {
                requests.completed = Some((sequence, result.clone()));
            }
            requests.pending -= 1;
            if requests.pending == 0 {
                elicitation::drain(&shared).await;
                requests.cancelling = false;
                if shared.external { shared.permissions.lock().unwrap().clear(); }
                if let Some(router) = &shared.router { router.end_turn(); }
                shared.in_flight.store(false, Ordering::SeqCst);
                if let Some((_, result)) = requests.completed.take() {
                    match result {
                        Ok(result) => {
                            let usage = prompt_usage(&result, shared.external, shared.plugin_usage.load(Ordering::SeqCst));
                            if shared.router.is_none() {
                                if let Some(sample) = shared.tps.lock().unwrap().on_turn_end(usage.as_ref()) {
                                    shared.emit(SessionEvent::TokenSpeed {
                                        output_tokens: sample.output_tokens,
                                        duration_ms: sample.duration_ms,
                                    });
                                }
                            }
                            shared.emit(SessionEvent::AcpTurnEnd {
                                stop_reason: result.get("stopReason").and_then(Value::as_str).unwrap_or_default().to_string(),
                                usage,
                            });
                        }
                        Err(error) => {
                            shared.tps.lock().unwrap().reset();
                            shared.emit_error("prompt", error);
                        }
                    }
                }
            }
            result
        });
        if steer {
            completion.await.map_err(|error| SessionError::Io(error.to_string()))?
                .map_err(|error| SessionError::Refused(error.message))?;
        }
        Ok(())
    }

    pub async fn respond_permission(&self, tab_id: &str, request_id: &str, option_id: Option<&str>) -> Result<(), SessionError> {
        let shared = self.live(tab_id)?;
        let id = shared.permissions.lock().unwrap().remove(request_id)
            .ok_or_else(|| SessionError::UnknownRequest(request_id.to_string()))?;
        if shared.codex.is_some() {
            return codex::respond(&shared, &id, option_id).await;
        }
        let outcome = match option_id {
            Some(option) => json!({"outcome":"selected","optionId":option}),
            None => json!({"outcome":"cancelled"}),
        };
        shared.write(&json!({"jsonrpc":"2.0","id":id,"result":{"outcome":outcome}})).await
    }

    pub async fn answer_form(&self, tab_id: &str, request_id: &str, response: Value) -> Result<(), SessionError> {
        let shared = self.live(tab_id)?;
        elicitation::answer(&shared, request_id, response).await
    }

    pub async fn revert_codex(&self, tab_id: &str, thread: &str, before: &str) -> Result<(), SessionError> {
        let shared = self.live(tab_id)?;
        let state = shared.codex.as_ref().ok_or(SessionError::NotRunning)?;
        if shared.session_id()? != thread || shared.router.is_some() ||
            shared.in_flight.swap(true, Ordering::SeqCst) {
            return Err(SessionError::Refused("请等待当前会话就绪后撤回".into()));
        }
        let result = state.revert(&shared, thread, before).await;
        shared.in_flight.store(false, Ordering::SeqCst);
        result
    }

    pub async fn answer_codex(&self, tab_id: &str, request_id: &str, answers: Option<HashMap<String, String>>, follow_up: bool) -> Result<(), SessionError> {
        let shared = self.live(tab_id)?;
        codex::answer(shared, request_id, answers, follow_up).await
    }

    pub async fn set_config(&self, tab_id: &str, config_id: &str, value: &str) -> Result<(), SessionError> {
        let shared = self.live(tab_id)?;
        if shared.router.is_some() && !router_config(config_id) {
            return Err(SessionError::Refused("Router 使用固定权限和协作模式".into()));
        }
        let session_id = shared.session_id()?;
        if shared.codex.is_some() { return codex::set_config(&shared, config_id, value).await; }
        match apply_config(&shared, &session_id, config_id, value).await {
            Ok(()) => Ok(()),
            Err(error) => Err(SessionError::Io(error.message)),
        }
    }

    /// Reuses a running Codex process; `None` means the caller has to start one.
    pub async fn query_codex_usage(&self) -> Option<crate::harness::HarnessUsage> {
        self.query_codex_usage_for_gen(None).await.map(|(usage, _)| usage)
    }

    /// Reuses a running Codex process matching `expected_gen` (if given), returning both the
    /// parsed usage and an optional hashed account identifier from the server response.
    pub(crate) async fn query_codex_usage_for_gen(
        &self,
        expected_gen: Option<u64>,
    ) -> Option<(crate::harness::HarnessUsage, Option<String>)> {
        let shared = self.tabs.lock().unwrap().values().find(|shared| {
            shared.codex.is_some()
                && shared.alive.load(Ordering::SeqCst)
                && !shared.stopped.load(Ordering::SeqCst)
                && *shared.ready.borrow() == ReadyState::Ready
                && expected_gen.map_or(true, |gen| shared.auth_generation == gen)
        }).cloned()?;
        let request = shared.request("account/rateLimits/read", json!({}));
        let result = tokio::time::timeout(Duration::from_secs(8), request).await.ok()?.ok()?;
        codex::parse_usage_with_account(&result).ok()
    }

    /// Queries account quota through an already-idle Antigravity ACP session when
    /// the CLI advertises `/usage`, avoiding a cold CLI spawn. Returns `None` to
    /// signal fallback to the CLI JSON path.
    pub async fn query_antigravity_usage(&self) -> Option<Result<crate::harness::HarnessUsage, String>> {
        self.query_antigravity_usage_for_gen(None).await
    }

    pub(crate) async fn query_antigravity_usage_for_gen(
        &self,
        expected_gen: Option<u64>,
    ) -> Option<Result<crate::harness::HarnessUsage, String>> {
        let mut candidates: Vec<Arc<Shared>> = {
            let tabs = self.tabs.lock().unwrap();
            tabs.values().filter(|shared| {
                !shared.external
                    && shared.codex.is_none()
                    && shared.router.is_none()
                    && shared.is_antigravity.load(Ordering::SeqCst)
                    && shared.has_usage_command.load(Ordering::SeqCst)
                    && shared.alive.load(Ordering::SeqCst)
                    && !shared.stopped.load(Ordering::SeqCst)
                    && !shared.in_flight.load(Ordering::SeqCst)
                    && *shared.ready.borrow() == ReadyState::Ready
                    && expected_gen.map_or(true, |gen| shared.auth_generation == gen)
            }).cloned().collect()
        };
        candidates.sort_by_key(|shared| shared.tab_id.starts_with("btw:"));
        for shared in candidates {
            let Ok(requests) = shared.agy_prompts.try_lock() else { continue };
            if requests.pending > 0 || requests.cancelling || !shared.alive.load(Ordering::SeqCst)
                || shared.stopped.load(Ordering::SeqCst) || shared.in_flight.load(Ordering::SeqCst)
                || !shared.permissions.lock().unwrap().is_empty()
            {
                continue;
            }
            let Ok(session_id) = shared.session_id() else { continue };
            let probe = UsageProbeGuard::start(&shared);
            let response = match shared.begin_request(
                "session/prompt",
                json!({"sessionId": session_id, "prompt": [{"type": "text", "text": "/usage"}]}),
            ).await {
                Ok(response) => response,
                Err(_) => continue,
            };
            let reply = tokio::time::timeout(Duration::from_secs(8), response).await;
            let output = probe.take_output();
            match reply {
                Ok(Ok(Ok(result))) if result.get("stopReason").and_then(Value::as_str) != Some("cancelled") => {
                    drop(probe);
                    drop(requests);
                    match crate::harness::parse_acp_usage_report(&output) {
                        Ok(usage) => return Some(Ok(usage)),
                        Err(crate::harness::AcpUsageParseError::Reported(message)) => return Some(Err(message)),
                        Err(crate::harness::AcpUsageParseError::Unrecognized) => continue,
                    }
                }
                Err(_) => {
                    let _ = shared.write(&json!({
                        "jsonrpc": "2.0",
                        "method": "session/cancel",
                        "params": {"sessionId": session_id}
                    })).await;
                    continue;
                }
                Ok(_) => continue,
            }
        }
        None
    }

    pub async fn cancel(&self, tab_id: &str) -> Result<(), SessionError> {
        let shared = self.live(tab_id)?;
        if let Some(bridge) = &shared.subagent { bridge.interrupt(); }
        if let Some(router) = &shared.router { router.revoke_turn(); }
        if let Some(state) = &shared.codex {
            // Stop an outstanding startup before a waiting prompt can be forwarded.
            if !shared.in_flight.load(Ordering::SeqCst) {
                self.stop(tab_id);
                (self.sink)(tab_id, SessionEvent::Exit { code: None });
                return Ok(());
            }
            return state.cancel(&shared, shared.session_id()?).await;
        }
        if shared.external && *shared.ready.borrow() == ReadyState::Starting {
            self.stop(tab_id);
            (self.sink)(tab_id, SessionEvent::Exit { code: None });
            return Ok(());
        }
        let session_id = shared.session_id()?;
        let cancellation = {
            let mut requests = shared.agy_prompts.lock().await;
            shared.write(&json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":session_id}})).await?;
            requests.cancelling = requests.pending > 0;
            elicitation::drain(&shared).await;
            (shared.external && requests.cancelling).then_some(requests.next)
        };
        if let Some(sequence) = cancellation {
            let shared = shared.clone();
            tokio::spawn(async move {
                tokio::time::sleep(PLUGIN_CALL_TIMEOUT).await;
                let requests = shared.agy_prompts.lock().await;
                if requests.cancelling && requests.next == sequence && shared.alive.load(Ordering::SeqCst) {
                    shared.terminate_process();
                }
            });
        }
        let permissions: Vec<_> = shared.permissions.lock().unwrap().drain().collect();
        for (request_id, id) in permissions {
            shared.write(&json!({"jsonrpc":"2.0","id":id,"result":{"outcome":{"outcome":"cancelled"}}})).await?;
            shared.emit(SessionEvent::PermissionCancelled { request_id });
        }
        Ok(())
    }

    pub fn stop(&self, tab_id: &str) {
        if let Some(shared) = self.tabs.lock().unwrap().remove(tab_id) {
            if let Some(router) = &shared.router { router.close(); }
            if let Some(bridge) = &shared.subagent { bridge.close(); }
            if let Some(state) = &shared.codex { state.commit.close_all(); }
            shared.stopped.store(true, Ordering::SeqCst);
            let was_alive = shared.alive.swap(false, Ordering::SeqCst);
            shared.ready.send_replace(ReadyState::Failed);
            if let Some(pid) = shared.pid {
                if was_alive || process_exists(pid) {
                    self.stopping.lock().unwrap().insert(tab_id.to_string(), (pid, shared.exited.clone()));
                    if let Some(closed) = shared.close_session() {
                        tauri::async_runtime::spawn(async move {
                            let _ = closed.await;
                            if !shared.exited.load(Ordering::SeqCst) { shared.terminate_process(); }
                        });
                    } else if !shared.exited.load(Ordering::SeqCst) {
                        shared.terminate_process();
                    }
                }
            }
        }
    }

    pub async fn stop_and_wait(&self, tab_id: &str, timeout: Duration) -> bool {
        self.stop(tab_id);
        let stopped = self.stopping.lock().unwrap().get(tab_id).cloned();
        let Some((pid, exited)) = stopped else { return true };
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            if exited.load(Ordering::SeqCst) || !process_exists(pid) {
                let mut stopping = self.stopping.lock().unwrap();
                if stopping.get(tab_id).is_some_and(|(current, flag)| *current == pid && Arc::ptr_eq(flag, &exited)) {
                    stopping.remove(tab_id);
                }
                return true;
            }
            let now = tokio::time::Instant::now();
            if now >= deadline { return false; }
            tokio::time::sleep((deadline - now).min(Duration::from_millis(50))).await;
        }
    }

    pub fn stop_all(&self) {
        let mut pids = self.commit_jobs.cancel_all();
        let tabs: Vec<_> = self.tabs.lock().unwrap().drain().map(|(_, v)| v).collect();
        let mut closing = Vec::new();
        for tab in tabs {
            if let Some(router) = &tab.router { router.close(); }
            if let Some(bridge) = &tab.subagent { bridge.close(); }
            if let Some(state) = &tab.codex { state.commit.close_all(); }
            tab.stopped.store(true, Ordering::SeqCst);
            let was_alive = tab.alive.swap(false, Ordering::SeqCst);
            tab.ready.send_replace(ReadyState::Failed);
            if was_alive {
                if tab.external {
                    tab.terminate_process();
                } else if let Some(pid) = tab.pid {
                    if let Some(closed) = tab.close_session() { closing.push(closed); }
                    pids.push(pid);
                }
            }
        }
        // The desktop exit callback is synchronous. Close all sessions in parallel.
        let deadline = std::time::Instant::now() + Duration::from_secs(1);
        while closing.iter_mut().any(|rx| matches!(rx.try_recv(), Err(oneshot::error::TryRecvError::Empty)))
            && std::time::Instant::now() < deadline
        {
            std::thread::sleep(Duration::from_millis(10));
        }
        pids.extend(self.stopping.lock().unwrap().drain().filter_map(|(_, (pid, exited))|
            (!exited.load(Ordering::SeqCst)).then_some(pid)));
        terminate_pids(&pids);
    }
}

fn agy_version_at_least(version: &str, min: (u32, u32, u32)) -> bool {
    let mut parts = version.trim_start_matches('v').split(|value: char| !value.is_ascii_digit());
    let parsed = (parts.next().and_then(|s| s.parse::<u32>().ok()),
        parts.next().and_then(|s| s.parse::<u32>().ok()), parts.next().and_then(|s| s.parse::<u32>().ok()));
    matches!(parsed, (Some(major), Some(minor), Some(patch)) if (major, minor, patch) >= min)
}

fn agy_router_version(version: &str) -> bool {
    agy_version_at_least(version, (1, 5, 22))
}

fn agy_turn_fork_version(version: &str) -> bool {
    agy_version_at_least(version, (1, 5, 28))
}

fn parse_agy_auto_compact_override(raw: &str) -> Option<crate::protocol::AutoCompactOverride> {
    const JS_SAFE_MAX: f64 = 9_007_199_254_740_991.0;
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with(['+', '-']) {
        return None;
    }
    if let Some(prefix) = trimmed.strip_suffix('%') {
        let pct: f64 = prefix.trim().parse().ok()?;
        return (pct.is_finite() && pct > 0.0 && pct <= 100.0)
            .then_some(crate::protocol::AutoCompactOverride::Percent(pct));
    }
    let last = trimmed.as_bytes().last().copied()?;
    if matches!(last, b'k' | b'K' | b'm' | b'M') {
        let mult = if matches!(last, b'k' | b'K') { 1_000.0 } else { 1_000_000.0 };
        let base: f64 = trimmed[..trimmed.len() - 1].trim().parse().ok()?;
        if !base.is_finite() || base <= 0.0 {
            return None;
        }
        let tokens = (base * mult).round();
        return (tokens.is_finite() && tokens >= 1.0 && tokens <= JS_SAFE_MAX)
            .then_some(crate::protocol::AutoCompactOverride::Tokens(tokens as u64));
    }
    if !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let tokens: u64 = trimmed.parse().ok()?;
    (tokens > 0 && (tokens as f64) <= JS_SAFE_MAX)
        .then_some(crate::protocol::AutoCompactOverride::Tokens(tokens))
}

fn fork_params(session_id: &str, cwd: &Path, message_id: Option<&str>) -> Value {
    let mut params = json!({"sessionId": session_id, "cwd": cwd, "mcpServers": []});
    if let Some(message_id) = message_id.filter(|id| !id.is_empty()) {
        params["_meta"] = json!({"jetbrains": {"air": {"fork": {"messageId": message_id}}}});
    }
    params
}

fn effort_config(id: &str) -> bool {
    matches!(id, "thought_level" | "reasoning_effort" | "effort")
}

fn router_config(id: &str) -> bool {
    // agy offers model/effort as ACP option IDs. Ignore any option capable
    // of changing the selected custom agent, permissions or execution mode.
    id == "model" || effort_config(id)
}

fn initial_config_option<'a>(options: &'a [Value], id: &str) -> Option<&'a Value> {
    let thought = |key: &str| key == "thinking" || effort_config(key);
    options.iter().find(|option| option["id"] == id).or_else(|| {
        if thought(id) {
            options.iter().find(|option| option["id"].as_str().is_some_and(thought))
        } else {
            None
        }
    })
}

#[cfg(unix)]
fn kill_plugin_group(pid: u32) {
    // Plugins may drive another CLI whose inherited pipes keep reading alive.
    // Each external plugin establishes its own group before entering user code.
    unsafe { libc::killpg(pid as libc::pid_t, libc::SIGKILL); }
}

#[cfg(not(unix))]
fn kill_plugin_group(pid: u32) {
    terminate_pid(pid);
}

fn spawn(launch: &AcpLaunch, cwd: &Path, dangerously_skip_permissions: bool) -> Result<Child, SessionError> {
    spawn_with_args(launch, cwd, dangerously_skip_permissions, &[], None)
}

fn spawn_with_args(launch: &AcpLaunch, cwd: &Path, dangerously_skip_permissions: bool, extra: &[&str], subagent: Option<&std::io::Result<crate::external_subagent::Bridge>>) -> Result<Child, SessionError> {
    let mut cmd = Command::new(&launch.bin);
    #[cfg(unix)]
    if external_plugin(launch) { cmd.process_group(0); }
    cmd.args(&launch.args).args(extra);
    if dangerously_skip_permissions {
        cmd.arg("--dangerously-skip-permissions");
    }
    cmd.current_dir(cwd).env_clear().envs(&launch.env)
        .env_remove(crate::external_subagent::SOCKET_ENV).env_remove(crate::external_subagent::TOKEN_ENV);
    crate::external_subagent::Bridge::apply_for_launch(subagent, &mut cmd);
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped())
        .kill_on_drop(true).spawn()
        .map_err(|e| SessionError::Io(format!("无法启动 {}：{e}", launch.bin.display())))
}

fn initialize_params(external: bool, forms: bool) -> Value {
    let mut params = json!({
        "protocolVersion":1,
        "clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false},
        "clientInfo":{"name":"helm","title":"Helm","version":env!("CARGO_PKG_VERSION")}
    });
    if forms { params["clientCapabilities"]["elicitation"] = json!({"form":{}}); }
    if external {
        params["_meta"] = json!({"helm":{"apiVersion":crate::plugins::API_VERSION.to_string()}});
    }
    params
}

fn plugin_initialize_error(error: RpcError) -> RpcError {
    if matches!(error.code, Some(-32600 | -32601 | -32602)) {
        return RpcError::io("ACP 协议不兼容，插件未接受协议版本 1 的初始化请求");
    }
    error
}

fn check_plugin_protocol(init: &Value) -> Result<(), String> {
    if init["protocolVersion"].as_u64() != Some(1) {
        return Err("ACP 协议不兼容，插件须支持协议版本 1".into());
    }
    Ok(())
}

pub(crate) fn plugin_session_capability(init: &Value, name: &str) -> bool {
    let value = &init["agentCapabilities"]["sessionCapabilities"][name];
    value.is_object() || value.as_bool() == Some(true)
}

async fn await_prompt_response(
    shared: &Shared,
    mut response: oneshot::Receiver<Result<Value, RpcError>>,
    mut probe: Option<crate::antigravity_subagents::RetryProbe>,
) -> Result<Value, RpcError> {
    // Poll once at completion too: a short outage can fit between two polls.
    // Slow or unavailable diagnostic files must not block the prompt.
    let reply = loop {
        let Some(mut active) = probe.take() else { break response.await };
        let ready = tokio::time::timeout(Duration::from_secs(2), &mut response).await.ok();
        if shared.alive.load(Ordering::SeqCst) && !shared.stopped.load(Ordering::SeqCst) {
            let read = tokio::task::spawn_blocking(move || {
                let update = active.poll();
                (active, update)
            });
            if let Ok(Ok((next, update))) = tokio::time::timeout(Duration::from_millis(250), read).await {
                probe = Some(next);
                if let Some(update) = update {
                    shared.emit(SessionEvent::AcpUpdate { update });
                }
            }
        }
        if let Some(reply) = ready { break reply }
    };
    reply.unwrap_or_else(|_| Err(RpcError::io("ACP 进程已退出")))
}

async fn startup(shared: Arc<Shared>, args: AcpStartArgs) {
    // Resolve readiness before wait_ready's 90 s deadline even if no prompt
    // has been submitted yet (e.g. a queued message during session/load).
    let (limit, message) = if shared.external {
        (PLUGIN_START_TIMEOUT, "插件启动会话超时")
    } else if shared.codex.is_some() {
        (Duration::from_secs(85), "Codex 启动超时")
    } else {
        (Duration::from_secs(85), "启动超时")
    };
    let result = tokio::time::timeout(limit, startup_inner(&shared, args))
        .await.unwrap_or_else(|_| Err(RpcError::io(message)));
    if let Err(error) = result {
        shared.emit_error("start", error);
        shared.ready.send_replace(ReadyState::Failed);
        if shared.alive.load(Ordering::SeqCst) && !shared.stopped.load(Ordering::SeqCst) {
            shared.terminate_process();
        }
    } else if shared.codex.is_some() && shared.router.is_none() {
        codex::advertise_skills(&shared).await;
    }
}

async fn startup_inner(shared: &Shared, args: AcpStartArgs) -> Result<(), RpcError> {
    if shared.codex.is_some() {
        return codex::start(shared, args).await;
    }
    let init = shared.request("initialize", initialize_params(shared.external, shared.forms_enabled)).await
        .map_err(|error| if shared.external { plugin_initialize_error(error) } else { error })?;
    if shared.external {
        check_plugin_protocol(&init).map_err(RpcError::io)?;
        let cap = &init["agentCapabilities"]["_meta"]["helm"]["subagents"];
        if init["agentCapabilities"]["_meta"]["helm"]["plan"] != true {
            shared.plugin_plan.store(false, Ordering::SeqCst);
        }
        if init["agentCapabilities"]["_meta"]["helm"]["turnUsage"] != true {
            shared.plugin_usage.store(false, Ordering::SeqCst);
        }
        let negotiated = cap.is_object() || cap.as_bool() == Some(true);
        if !negotiated {
            shared.plugin_subagents.store(false, Ordering::SeqCst);
        }
        *shared.session_id.lock().unwrap() = args.resume_session_id.clone();
    }
    if shared.router.is_some() && !init.pointer("/agentInfo/version").and_then(Value::as_str).is_some_and(agy_router_version) {
        return Err(RpcError::io("此 Antigravity 版本不支持 Router 的专用权限规则，需要 CLI 1.5.22 或更新版本"));
    }
    let loaded = args.resume_session_id.is_some() && !args.resume_without_replay;
    // pi-acp 0.0.36 supports load but not resume. Suppress the replay of
    // the inherited conversation in a side thread or on reconnect.
    let pi = !shared.external && init.pointer("/agentInfo/name").and_then(Value::as_str) == Some("pi-acp");
    let kimi = !shared.external && (shared.harness_id == "kimi" || init["agentInfo"]["name"] == "Kimi Code CLI");
    shared.close_before_exit.store(kimi && plugin_session_capability(&init, "close"), Ordering::SeqCst);
    let load_only = (pi || kimi || shared.external) && !plugin_session_capability(&init, "resume");
    let can_load = init["agentCapabilities"]["loadSession"].as_bool() == Some(true);
    if shared.external && args.resume_session_id.is_some()
        && !can_load && !plugin_session_capability(&init, "resume")
    {
        return Err(RpcError::io("插件未提供恢复会话的能力"));
    }
    shared.suppress_replay.store(load_only && args.resume_without_replay, Ordering::SeqCst);
    let (method, mut params) = if let Some(id) = &args.resume_session_id {
        (if (args.resume_without_replay && !load_only) || (shared.external && !can_load) {
            "session/resume"
        } else { "session/load" }, json!({"sessionId":id,"cwd":args.cwd,"mcpServers":[]}))
    } else {
        ("session/new", json!({"cwd":args.cwd,"mcpServers":[]}))
    };
    if shared.router.is_some() {
        // Workspace MCP discovery starts on the first prompt. Mount our server
        // in ACP instead, so agy preloads it on both creation and resume.
        let name = router::workspace::AGENT;
        let exe = router::workspace::helper_exe().map_err(RpcError::io)?;
        params["mcpServers"] = json!([{"name":name,"command":exe,"args":["--helm-router-acp-mcp"],"env":[]}]);
        params["_meta"] = json!({"antigravity":{"eagerMcpServers":[name]}});
    }
    shared.accept_updates.store(true, Ordering::SeqCst);
    let result = shared.request(method, params).await?;
    shared.suppress_replay.store(false, Ordering::SeqCst);
    let session_id = result.get("sessionId").and_then(Value::as_str)
        .or(args.resume_session_id.as_deref()).filter(|s| !s.is_empty() && (!shared.external || valid_plugin_session_id(s)))
        .ok_or_else(|| RpcError::io("ACP 未返回会话 ID"))?.to_string();
    if let Some(router) = &shared.router {
        router.wait_for_tools(Duration::from_secs(12)).await.map_err(RpcError::io)?;
        router.save_native_id(&session_id).map_err(RpcError::io)?;
    }
    if shared.external && args.resume_session_id.as_ref().is_some_and(|resume| *resume != session_id) {
        return Err(RpcError::io("插件恢复了其他会话，无法继续使用原会话"));
    }
    *shared.session_id.lock().unwrap() = Some(session_id.clone());
    let mut config = normalize_config(&result, shared.external);
    if shared.router.is_some() { config.0.retain(|value| value["id"].as_str().is_some_and(router_config)); }
    *shared.config.lock().unwrap() = config;
    // A cached menu can outlive the model or permission it advertised. Check
    // again after all changes: switching agents can also switch models.
    let required = |choice: &AcpConfigChoice| {
        !shared.external && (matches!(choice.config_id.as_str(), "model" | "mode" | "thinking")
            || effort_config(&choice.config_id))
    };
    let unsupported = || RpcError::io(if kimi {
        "Kimi Code 不支持所选设置，请检查模型、思考强度和权限模式"
    } else {
        "未能应用所选设置，请检查模型、思考强度和模式"
    });
    for choice in &args.initial_config {
        let (config_id, available, current) = {
            let config = shared.config.lock().unwrap();
            let option = initial_config_option(&config.0, &choice.config_id);
            (
                option.and_then(|option| option["id"].as_str()).unwrap_or(&choice.config_id).to_string(),
                option.is_some_and(|option| option["options"].as_array().is_some_and(|items|
                    items.iter().any(|item| item["value"] == choice.value))),
                option.is_some_and(|option| option["currentValue"] == choice.value),
            )
        };
        if shared.tab_id.starts_with("btw:") && choice.config_id == "model" && !available && !current {
            return Err(RpcError::io("此侧边会话不支持所选模型"));
        }
        if shared.router.is_some() && !available && !current {
            return Err(RpcError::io(format!("当前 Router 不支持所选设置：{}", choice.config_id)));
        }
        if required(choice) && !available && !current {
            return Err(unsupported());
        }
        if available && !current {
            if let Err(error) = apply_config(shared, &session_id, &config_id, &choice.value).await {
                if required(choice) || kimi || shared.router.is_some() || shared.tab_id.starts_with("btw:") { return Err(error); }
                shared.emit_error("config", error);
            }
        }
    }
    {
        let config = shared.config.lock().unwrap();
        for choice in &args.initial_config {
            if required(choice) && !initial_config_option(&config.0, &choice.config_id)
                .is_some_and(|option| option["currentValue"] == choice.value)
            {
                return Err(unsupported());
            }
        }
    }
    if !shared.alive.load(Ordering::SeqCst) {
        return Err(RpcError::io("ACP 进程已退出"));
    }
    let is_antigravity = !shared.external && (shared.harness_id == "antigravity"
        || (shared.harness_id.is_empty() && init["agentInfo"]["name"] == "Antigravity ACP Server"));
    shared.is_antigravity.store(is_antigravity, Ordering::SeqCst);
    shared.extension_steering.store((pi || kimi) && init["_meta"]["steering"]["supported"] == true, Ordering::SeqCst);
    shared.agy_steering.store(
        is_antigravity && init.pointer("/agentInfo/version").and_then(Value::as_str)
            .is_some_and(|version| agy_version_at_least(version, (1, 5, 0))),
        Ordering::SeqCst,
    );
    let config_options = Value::Array(shared.config.lock().unwrap().0.clone());
    shared.emit(SessionEvent::AcpReady {
        session_id, loaded: loaded && method == "session/load",
        agent_name: init.pointer("/agentInfo/name").and_then(Value::as_str).map(str::to_string),
        agent_version: init.pointer("/agentInfo/version").and_then(Value::as_str).map(str::to_string),
        config_options,
        supports_images: init.pointer("/agentCapabilities/promptCapabilities/image").and_then(Value::as_bool) == Some(true),
        auto_compact_override: is_antigravity.then_some(shared.agy_auto_compact_override).flatten(),
    });
    shared.ready.send_replace(ReadyState::Ready);
    Ok(())
}

fn normalize_config(result: &Value, external: bool) -> (Vec<Value>, bool) {
    if let Some(options) = result.get("configOptions").and_then(Value::as_array).filter(|v| !v.is_empty()) {
        let options = if external { sanitize_plugin_config(options) } else { options.clone() };
        if !options.is_empty() { return (options, false); }
    }
    let mut configs = Vec::new();
    for (id, key, current, available, value_key) in [
        ("mode", "modes", "currentModeId", "availableModes", "id"),
        ("model", "models", "currentModelId", "availableModels", "modelId"),
    ] {
        let Some(group) = result.get(key) else { continue };
        let Some(items) = group.get(available).and_then(Value::as_array) else { continue };
        let options: Vec<_> = items.iter().filter_map(|item| {
            let value = item.get(value_key)?.as_str()?;
            Some(json!({"value":value,"name":item.get("name").and_then(Value::as_str).unwrap_or(value),"description":item.get("description")}))
        }).collect();
        configs.push(json!({"id":id,"name":id,"category":id,"type":"select","currentValue":group.get(current).and_then(Value::as_str).unwrap_or_default(),"options":options}));
    }
    (if external { sanitize_plugin_config(&configs) } else { configs }, true)
}

fn sanitize_plugin_config(options: &[Value]) -> Vec<Value> {
    options.iter().filter_map(|option| {
        let id = option["id"].as_str().filter(|id| !id.is_empty())?;
        let current = option["currentValue"].as_str()?;
        let items = option["options"].as_array()?;
        let values: Vec<_> = items.iter()
            .flat_map(|item| item["options"].as_array().map(Vec::as_slice)
                .unwrap_or_else(|| std::slice::from_ref(item)))
            .filter_map(|item| {
                let value = item["value"].as_str()?;
                Some(json!({
                    "value":value, "name":item["name"].as_str().unwrap_or(value),
                    "description":item["description"].as_str(),
                }))
            }).collect();
        Some(json!({
            "id":id, "name":option["name"].as_str().unwrap_or(id),
            "type":"select", "category":option["category"].as_str(),
            "currentValue":current, "options":values,
        }))
    }).collect()
}

async fn apply_config(shared: &Shared, session_id: &str, config_id: &str, value: &str) -> Result<(), RpcError> {
    let synthesized = {
        let config = shared.config.lock().unwrap();
        if shared.external && !config.0.iter().any(|option| option["id"] == config_id
            && option["options"].as_array().is_some_and(|items| items.iter().any(|item| item["value"] == value)))
        {
            return Err(RpcError::io("此设置选项未由插件提供"));
        }
        config.1
    };
    let (method, params) = match (synthesized, config_id) {
        (true, "mode") => ("session/set_mode", json!({"sessionId":session_id,"modeId":value})),
        (true, "model") => ("session/set_model", json!({"sessionId":session_id,"modelId":value})),
        _ => ("session/set_config_option", json!({"sessionId":session_id,"configId":config_id,"value":value})),
    };
    let result = shared.request(method, params).await?;
    let options = {
        let mut config = shared.config.lock().unwrap();
        if synthesized {
            if let Some(option) = config.0.iter_mut().find(|v| v["id"] == config_id) {
                option["currentValue"] = json!(value);
            }
        } else if let Some(options) = result.get("configOptions").and_then(Value::as_array) {
            config.0 = if shared.external { sanitize_plugin_config(options) } else { options.clone() };
        }
        Value::Array(config.0.clone())
    };
    shared.emit(SessionEvent::AcpConfig { config_options: options });
    Ok(())
}

/// Reported when one stdout line exceeds `MAX_LINE_BYTES`. Every pending
/// request is failed with the reason — the same propagation a process death
/// uses, but with a precise message (startup surfaces it as a `start` error,
/// a running prompt settles as an error turn end) — or, when nothing is
/// pending, the error is emitted directly. The process is then terminated
/// without the host-stop flag, so the events stay visible; the single Exit
/// event still comes from `read_stdout`'s tail.
fn fail_on_oversized_line(shared: &Shared) {
    let message = format!(
        "进程输出单行超过 {} MiB 上限，已终止该进程",
        MAX_LINE_BYTES / (1024 * 1024)
    );
    let error = RpcError { code: None, message: message.clone() };
    let pending: Vec<_> = shared
        .pending
        .lock()
        .unwrap()
        .drain()
        .map(|(_, sender)| sender)
        .collect();
    let mut delivered = false;
    for sender in pending {
        delivered |= sender.send(Err(error.clone())).is_ok();
    }
    if !delivered {
        shared.emit_error("prompt", RpcError { code: None, message });
    }
    shared.terminate_process();
}

fn truncate_chars(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

fn sanitize_subagent_string_field(obj: &mut serde_json::Map<String, Value>, key: &str, max_len: usize) {
    let Some(val) = obj.get_mut(key) else { return };
    if val.is_null() {
        return;
    }
    let Some(s) = val.as_str() else {
        obj.remove(key);
        return;
    };
    let clean = truncate_chars(s.trim(), max_len);
    if clean.is_empty() {
        obj.remove(key);
    } else {
        *val = Value::String(clean);
    }
}

fn sanitize_subagent_update(update: &mut Value) -> bool {
    let Some(obj) = update.as_object_mut() else {
        return false;
    };
    let Some(subagent_id) = obj.get("subagentId").and_then(Value::as_str).filter(|id| valid_plugin_session_id(id) && id.len() <= 256) else {
        return false;
    };
    let _ = subagent_id;
    let Some(action) = obj.get("action").and_then(Value::as_str) else {
        return false;
    };
    if !matches!(
        action,
        "started" | "interacted" | "interrupted" | "completed" | "failed" | "status" | "metadata"
    ) {
        return false;
    }
    if let Some(status) = obj.get("status") {
        if !status.is_null()
            && !matches!(
                status.as_str(),
                Some("running" | "completed" | "interrupted" | "failed")
            )
        {
            obj.remove("status");
        }
    }
    for id_key in ["eventId", "sessionId", "parentSubagentId"] {
        if let Some(val) = obj.get(id_key) {
            if !val.is_null() && !val.as_str().is_some_and(|s| valid_plugin_session_id(s) && s.len() <= 256) {
                obj.remove(id_key);
            }
        }
    }
    for (key, max_len) in [
        ("name", 256),
        ("path", 256),
        ("role", 256),
        ("model", 256),
        ("effort", 64),
        ("detail", 16384),
        ("prompt", 16384),
        ("summary", 16384),
    ] {
        sanitize_subagent_string_field(obj, key, max_len);
    }
    if let Some(ts) = obj.get("timestampMs") {
        if !ts.is_null() && !ts.is_u64() && !ts.is_f64() {
            obj.remove("timestampMs");
        }
    }
    if let Some(inspectable) = obj.get("inspectable") {
        if !inspectable.is_null() && !inspectable.is_boolean() {
            obj.remove("inspectable");
        }
    }
    true
}

fn sanitize_plugin_inner_update(update: &mut Value, allow_subagents: bool, allow_plan: bool) -> bool {
    match update["sessionUpdate"].as_str() {
        Some("agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk") => {
            if let Some(fields) = update.as_object_mut() {
                fields.remove("codexInlineReply");
                fields.remove("inlineReply");
            }
            update["content"]["type"] == "text" && update["content"]["text"].is_string()
        }
        Some("plan") => sanitize_plugin_plan(update, allow_plan),
        Some("tool_call" | "tool_call_update") => update["toolCallId"].is_string(),
        Some("config_option_update") if allow_subagents => {
            let Some(options) = update["configOptions"].as_array() else { return false };
            update["configOptions"] = Value::Array(sanitize_plugin_config(options));
            true
        }
        Some("session_info_update" | "usage_update" | "available_commands_update" |
            "current_mode_update" | "context_compacted") if allow_subagents => true,
        Some("subagent_update") if allow_subagents => sanitize_subagent_update(update),
        Some("subagent_session_update") if allow_subagents => {
            let valid_id = update["subagentId"]
                .as_str()
                .is_some_and(|id| valid_plugin_session_id(id) && id.len() <= 256);
            if !valid_id {
                return false;
            }
            let Some(inner) = update.get_mut("innerUpdate") else {
                return false;
            };
            sanitize_plugin_inner_update(inner, false, allow_plan)
        }
        _ => false,
    }
}

// Only forward the checklist fields consumed by the UI. A malformed snapshot
// must not overwrite the last valid one. An empty list explicitly clears it.
fn sanitize_plugin_plan(update: &mut Value, enabled: bool) -> bool {
    if !enabled {
        return false;
    }
    let Some(entries) = update["entries"].as_array().filter(|list| list.len() <= 200) else {
        return false;
    };
    let mut cleaned = Vec::with_capacity(entries.len());
    for entry in entries {
        let Some(content) = entry["content"].as_str().map(str::trim)
            .filter(|s| !s.is_empty() && s.chars().count() <= 2048) else {
            return false;
        };
        if !matches!(entry["status"].as_str(), Some("pending" | "in_progress" | "completed")) {
            return false;
        }
        cleaned.push(json!({"content":content, "status":entry["status"]}));
    }
    *update = json!({"sessionUpdate":"plan", "entries":cleaned});
    true
}

fn plugin_update(shared: &Shared, params: &Value, update: &mut Value) -> bool {
    if !shared.accept_updates.load(Ordering::SeqCst) {
        return false;
    }
    let Some(id) = params["sessionId"].as_str().filter(|id| !id.is_empty()) else { return false };
    if shared.session_id.lock().unwrap().as_deref().is_some_and(|own| own != id) {
        return false;
    }
    let allow_subagents = shared.plugin_subagents.load(Ordering::SeqCst);
    if matches!(
        update["sessionUpdate"].as_str(),
        Some("subagent_update" | "subagent_session_update")
    ) && !allow_subagents
    {
        return false;
    }
    sanitize_plugin_inner_update(update, true, shared.plugin_plan.load(Ordering::SeqCst))
}

fn valid_plugin_permission(shared: &Shared, params: &Value) -> bool {
    shared.in_flight.load(Ordering::SeqCst)
        && shared.session_id.lock().unwrap().as_deref().is_some_and(|id| params["sessionId"] == id)
        && params["toolCall"]["toolCallId"].is_string()
        && params["options"].as_array().is_some_and(|options| !options.is_empty() && options.len() <= 32
            && options.iter().all(|option| option["optionId"].is_string()
                && option["name"].is_string() && option["kind"].is_string()))
}

async fn read_messages(stdout: ChildStdout, shared: &Arc<Shared>) {
    let mut reader = BufReader::with_capacity(1024 * 1024, stdout);
    let mut buf: Vec<u8> = Vec::new();
    loop {
        buf.clear();
        match read_capped_line(&mut reader, &mut buf).await {
            Ok(LineRead::Line) => {}
            Ok(LineRead::Eof) | Err(_) => break,
            Ok(LineRead::Oversized) => {
                fail_on_oversized_line(shared);
                break;
            }
        }
        // `lines()` gave up on invalid UTF-8; keep that behaviour.
        let Ok(line) = std::str::from_utf8(&buf) else {
            break;
        };
        let Ok(message) = serde_json::from_str::<Value>(line) else { continue };
        if shared.external && message["jsonrpc"] != "2.0" { continue; }
        if let Some(method) = message.get("method").and_then(Value::as_str) {
            if let Some(state) = &shared.codex {
                state.receive(shared, method, &message).await;
                continue;
            }
            if let Some(id) = message.get("id") {
                if method == "elicitation/create" {
                    if shared.router.is_none() {
                        shared.tps.lock().unwrap().on_pause();
                    }
                    elicitation::receive(shared, id, &message["params"]).await;
                } else if method == "session/request_permission" {
                    if shared.router.is_none() {
                        shared.tps.lock().unwrap().on_pause();
                    }
                    let params = &message["params"];
                    if shared.external && (!valid_plugin_permission(shared, params) ||
                        shared.permissions.lock().unwrap().len() >= 32)
                    {
                        let _ = shared.write(&json!({"jsonrpc":"2.0","id":id,"result":{"outcome":{"outcome":"cancelled"}}})).await;
                        continue;
                    }
                    if let Some(router) = &shared.router {
                        let own = shared.session_id.lock().unwrap().as_deref().is_some_and(|id| params["sessionId"] == id);
                        let allow = own && router.permits_tools() && router::agy_tool(&params["toolCall"]);
                        let option = allow.then(|| params["options"].as_array()).flatten().and_then(|options| {
                            options.iter().find(|option| option["kind"] == "allow_once")
                                .and_then(|option| option["optionId"].as_str())
                        });
                        let outcome = match option {
                            Some(option) => json!({"outcome":"selected","optionId":option}),
                            None => json!({"outcome":"cancelled"}),
                        };
                        let _ = shared.write(&json!({"jsonrpc":"2.0","id":id,"result":{"outcome":outcome}})).await;
                        continue;
                    }
                    let request_id = format!("acp-perm-{}", shared.next_permission.fetch_add(1, Ordering::SeqCst) + 1);
                    shared.permissions.lock().unwrap().insert(request_id.clone(), id.clone());
                    shared.emit(SessionEvent::AcpPermission { request_id, tool_call: params["toolCall"].clone(), options: params["options"].clone() });
                } else {
                    let _ = shared.write(&json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not found"}})).await;
                }
            } else if method == "$/cancel_request" {
                elicitation::cancel_request(shared, &message["params"]["requestId"]).await;
            } else if method == "session/update" {
                let params = &message["params"];
                let mut update = params["update"].clone();
                if shared.external && !plugin_update(shared, params, &mut update) { continue; }
                if update["sessionUpdate"] == "available_commands_update" {
                    let has_usage = update.get("availableCommands").and_then(Value::as_array)
                        .is_some_and(|commands| commands.iter().any(|cmd| {
                            cmd["name"].as_str().is_some_and(|name| {
                                name.trim_start_matches('/').eq_ignore_ascii_case("usage")
                            })
                        }));
                    shared.has_usage_command.store(has_usage, Ordering::SeqCst);
                }
                if shared.suppress_replay.load(Ordering::SeqCst) && !matches!(update["sessionUpdate"].as_str(),
                    Some("available_commands_update" | "config_option_update" | "usage_update")) {
                    continue;
                }
                if matches!(update["sessionUpdate"].as_str(),
                    Some("agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk"))
                {
                    let mut probe = shared.usage_probe.lock().unwrap();
                    if let Some(buffer) = probe.as_mut() {
                        if update["sessionUpdate"] == "agent_message_chunk" {
                            if let Some(text) = update.pointer("/content/text").and_then(Value::as_str) {
                                buffer.push_str(text);
                            }
                        }
                        continue;
                    }
                }
                if shared.router.is_some() {
                    if let Some(options) = update["configOptions"].as_array_mut() {
                        options.retain(|value| value["id"].as_str().is_some_and(router_config));
                    }
                }
                if update["sessionUpdate"] == "config_option_update" {
                    if let Some(options) = update.get("configOptions").and_then(Value::as_array) {
                        *shared.config.lock().unwrap() = (options.clone(), false);
                    }
                }
                let speed = if shared.router.is_none() && shared.in_flight.load(Ordering::SeqCst) {
                    shared.tps.lock().unwrap().on_update(&update, std::time::Instant::now())
                } else {
                    None
                };
                shared.emit(SessionEvent::AcpUpdate { update });
                if let Some(sample) = speed {
                    shared.emit(SessionEvent::TokenSpeed {
                        output_tokens: sample.output_tokens,
                        duration_ms: sample.duration_ms,
                    });
                }
            }
        } else if let Some(id) = message.get("id").and_then(Value::as_u64) {
            let sender = shared.pending.lock().unwrap().remove(&id);
            if let Some(sender) = sender {
                let result = match message.get("error") {
                    Some(error) => Err(RpcError::from_value(error)),
                    None => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
                };
                let _ = sender.send(result);
            }
        }
    }
}

async fn read_stdout(mut child: Child, stdout: ChildStdout, shared: Arc<Shared>) {
    let status = if shared.external {
        // A crash may leave subprocesses holding stdout open. Observe both
        // process exit and the protocol stream, then clean up the group.
        tokio::select! {
            biased;
            _ = read_messages(stdout, &shared) => {
                shared.terminate_process();
                let _ = child.start_kill();
                child.wait().await
            }
            status = child.wait() => {
                shared.terminate_process();
                status
            }
        }
    } else {
        read_messages(stdout, &shared).await;
        close_shared(&shared);
        child.wait().await
    };
    if shared.external { close_shared(&shared); }
    if status.is_ok() { shared.exited.store(true, Ordering::SeqCst); }
    let code = status.ok().and_then(|status| status.code());
    shared.emit(SessionEvent::Exit { code });
}

fn close_shared(shared: &Shared) {
    if let Some(router) = &shared.router { router.close(); }
    if let Some(bridge) = &shared.subagent { bridge.close(); }
    if let Some(state) = &shared.codex { state.commit.close_all(); }
    shared.alive.store(false, Ordering::SeqCst);
    shared.ready.send_replace(ReadyState::Failed);
    shared.pending.lock().unwrap().clear();
    let forms: Vec<_> = shared.forms.lock().unwrap().drain().map(|(id, _)| id).collect();
    for request_id in forms { shared.emit(SessionEvent::PermissionCancelled { request_id }); }
}

fn slash_commands_update(message: &Value) -> Option<(&str, Vec<CommandInfo>)> {
    let params = &message["params"];
    let update = &params["update"];
    if message["method"] != "session/update" || update["sessionUpdate"] != "available_commands_update" {
        return None;
    }
    let session_id = params["sessionId"].as_str()?;
    let commands = update["availableCommands"].as_array()?.iter().filter_map(|command| {
        CommandInfo::from_value(command, command.pointer("/input/hint").and_then(Value::as_str))
    }).collect();
    Some((session_id, commands))
}

pub(crate) async fn list_slash_commands(launch: &AcpLaunch, cwd: &Path) -> Result<Vec<CommandInfo>, SessionError> {
    let mut rpc = UtilityAcp::spawn(launch, cwd)?;
    let result = tokio::time::timeout(Duration::from_secs(10), async {
        rpc.initialize().await?;
        let mut early = HashMap::new();
        let result = rpc.request_raw(2, "session/new", json!({"cwd":cwd,"mcpServers":[]}), |message| {
            if let Some((id, commands)) = slash_commands_update(message) {
                early.insert(id.to_owned(), commands);
            }
        }).await.map_err(|error| SessionError::Io(error.message))?;
        let session_id = result["sessionId"].as_str().filter(|id| !id.is_empty())
            .ok_or_else(|| SessionError::Io("ACP 未返回会话 ID".into()))?;
        let commands = match early.remove(session_id) {
            Some(commands) => Ok(commands),
            None => tokio::time::timeout(Duration::from_secs(3), async {
                let mut buf = Vec::new();
                loop {
                    let message = rpc.read_message(&mut buf).await.map_err(|error| SessionError::Io(error.message))?;
                    if let Some((_, commands)) = slash_commands_update(&message).filter(|(id, _)| *id == session_id) {
                        return Ok(commands);
                    }
                }
            }).await.unwrap_or_else(|_| Ok(Vec::new())),
        };
        let _ = tokio::time::timeout(Duration::from_millis(500),
            rpc.request(3, "session/close", json!({"sessionId":session_id}))).await;
        commands
    }).await;
    rpc.stop().await;
    result.map_err(|_| SessionError::Io("读取 Antigravity 命令超时".into()))?
}

pub async fn list_sessions(launch: &AcpLaunch, cwd: &Path) -> Result<Vec<AcpSessionInfo>, SessionError> {
    tokio::time::timeout(Duration::from_secs(20), list_sessions_inner(launch, cwd))
        .await.map_err(|_| SessionError::Io("读取会话列表超时".into()))?
}

/// pi-acp does not expose session/fork. Let Pi copy its own history, then
/// read the new native id over RPC without issuing a prompt.
pub async fn fork_pi(launch: &AcpLaunch, cwd: &Path, id: &str) -> Result<String, SessionError> {
    if !crate::harness::valid_session_id(id) {
        return Err(SessionError::Refused("无效的 Pi 会话 ID".into()));
    }
    let bin = crate::harness::find_in_path("pi", launch.env.get("PATH").map(String::as_str).unwrap_or(""))
        .ok_or_else(|| SessionError::Io("未找到 Pi CLI".into()))?;
    let mut child = Command::new(bin)
        .args(["--mode", "rpc", "--offline", "--no-extensions", "--fork", id])
        .current_dir(cwd).env_clear().envs(&launch.env)
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
        .kill_on_drop(true).spawn().map_err(|e| SessionError::Io(e.to_string()))?;
    let mut stdin = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let result = tokio::time::timeout(Duration::from_secs(30), async {
        stdin.write_all(b"{\"id\":\"helm-fork\",\"type\":\"get_state\"}\n").await
            .map_err(|e| SessionError::Io(e.to_string()))?;
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(response) = serde_json::from_str::<Value>(&line) else { continue };
            if response["id"] != "helm-fork" { continue; }
            if response["success"] == true && response["data"]["messageCount"].as_u64().unwrap_or(0) > 0 {
                if let Some(next) = response["data"]["sessionId"].as_str()
                    .filter(|next| *next != id && crate::harness::valid_session_id(next)) {
                    return Ok(next.to_owned());
                }
            }
            break;
        }
        Err(SessionError::Io("Pi 分叉失败，请检查版本是否支持 --fork，且原会话已保存".into()))
    }).await;
    let _ = child.kill().await;
    result.map_err(|_| SessionError::Io("Pi 分叉超时".into()))?
}

fn valid_plugin_session_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 1024 && !id.chars().any(char::is_control)
}

fn prompt_usage(result: &Value, external: bool, enabled: bool) -> Option<Value> {
    let mut usage = result.get("usage").filter(|v| !v.is_null()).cloned();
    if !external {
        return usage;
    }
    if let Some(obj) = usage.as_mut().and_then(Value::as_object_mut) {
        obj.remove("helmTurnTokens");
    }
    if enabled {
        if let Some(total) = result
            .pointer("/_meta/helm/turnUsage/totalTokens")
            .and_then(Value::as_u64)
            .filter(|n| (1..=9_007_199_254_740_991).contains(n))
        {
            let mut obj = usage.and_then(|u| u.as_object().cloned()).unwrap_or_default();
            obj.insert("helmTurnTokens".into(), json!(total));
            return Some(Value::Object(obj));
        }
    }
    usage
}

fn plugin_declares(launch: &AcpLaunch, capability: &str) -> bool {
    launch.env.get("HELM_PLUGIN_CAPABILITIES")
        .and_then(|value| serde_json::from_str::<Vec<String>>(value).ok())
        .is_some_and(|items| items.iter().any(|item| item == capability))
}

pub async fn fork_session(
    launch: &AcpLaunch,
    cwd: &Path,
    session_id: &str,
    message_id: Option<&str>,
) -> Result<String, SessionError> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    let external = external_plugin(launch);
    let message_id = message_id.filter(|id| !id.is_empty());
    if external && (!plugin_declares(launch, "session.fork") ||
        (message_id.is_some() && !plugin_declares(launch, "session.forkAt")))
    {
        return Err(SessionError::Refused("插件未声明此分叉能力".into()));
    }
    tokio::time::timeout_at(deadline, async {
        let mut rpc = UtilityAcp::spawn(launch, cwd)?;
        let init = rpc.initialize().await?;
        if external && !plugin_session_capability(&init, "fork") {
            return Err(SessionError::Refused("插件未提供分叉会话的能力".into()));
        }
        if !external && message_id.is_some()
            && init.pointer("/agentInfo/name").and_then(Value::as_str) == Some("Antigravity ACP Server")
            && !init.pointer("/agentInfo/version").and_then(Value::as_str).is_some_and(agy_turn_fork_version)
        {
            return Err(SessionError::Io("此 Antigravity 版本不支持按轮次分叉，需要 CLI 1.5.28 或更新版本".into()));
        }
        let params = if external {
            let mut params = fork_params(session_id, cwd, None);
            if let Some(message_id) = message_id {
                params["_meta"] = json!({"helm":{"fork":{"messageId":message_id}}});
            }
            params
        } else {
            fork_params(session_id, cwd, message_id)
        };
        let fork = rpc.request(2, "session/fork", params).await?;
        let id = fork["sessionId"].as_str().filter(|id| !id.is_empty() && (!external || valid_plugin_session_id(id)))
            .ok_or_else(|| SessionError::Io("ACP 未返回会话 ID".into()))?.to_string();
        if id == session_id {
            return Err(SessionError::Io("分叉未创建新会话".into()));
        }
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let _ = tokio::time::timeout((remaining / 2).min(Duration::from_secs(1)),
            rpc.request(3, "session/close", json!({"sessionId":id}))).await;
        rpc.stop().await;
        Ok(id)
    }).await.map_err(|_| SessionError::Io("分叉会话超时".into()))?
}

async fn list_sessions_inner(launch: &AcpLaunch, cwd: &Path) -> Result<Vec<AcpSessionInfo>, SessionError> {
    let external = external_plugin(launch);
    if external && !plugin_declares(launch, "session.list") {
        return Err(SessionError::Refused("插件未声明列出历史会话的能力".into()));
    }
    let mut rpc = UtilityAcp::spawn(launch, cwd)?;
    let init = rpc.initialize().await?;
    if external && !plugin_session_capability(&init, "list") {
        return Err(SessionError::Refused("插件未提供列出历史会话的能力".into()));
    }
    let mut cursor: Option<String> = None;
    let mut sessions = Vec::new();
    for page in 0..20 {
        let params = match &cursor { Some(cursor) => json!({"cursor":cursor}), None => json!({}) };
        let result = rpc.request(page + 2, "session/list", params).await?;
        if let Some(items) = result["sessions"].as_array() {
            for item in items {
                let session_id = item["sessionId"].as_str().unwrap_or_default();
                let cwd = item["cwd"].as_str().unwrap_or_default();
                let title = item["title"].as_str().unwrap_or_default();
                let updated_at = item["updatedAt"].as_str();
                if external && (!valid_plugin_session_id(session_id)
                    || !Path::new(cwd).is_absolute() || cwd.len() > 4096 || title.len() > 4096)
                {
                    continue;
                }
                sessions.push(AcpSessionInfo {
                    session_id: session_id.to_string(), cwd: cwd.to_string(),
                    title: title.to_string(), updated_at: updated_at.map(str::to_string),
                });
            }
        }
        let next = result["nextCursor"].as_str().filter(|s| !s.is_empty());
        if next.is_none() || next == cursor.as_deref() { break; }
        cursor = next.map(str::to_string);
    }
    rpc.stop().await;
    Ok(sessions)
}

/// The health check only initializes the plugin; it opens no session and
/// passes no workspace or tools to it.
pub async fn probe(launch: AcpLaunch) -> Result<Value, String> {
    let root = launch.env.get("HELM_PLUGIN_ROOT").ok_or("插件目录不可用")?;
    tokio::time::timeout(PLUGIN_CALL_TIMEOUT, async {
        let mut rpc = UtilityAcp::spawn(&launch, Path::new(root))?;
        let result = rpc.initialize().await;
        rpc.stop().await;
        result
    }).await.map_err(|_| "插件 ACP 初始化超时".to_string())?
        .map_err(|error| match error {
            SessionError::Io(message) => message,
            other => other.to_string(),
        })
}

pub async fn plugin_usage_history(launch: &AcpLaunch, from: i64, to: i64) -> Result<Value, String> {
    if !external_plugin(launch) || !plugin_declares(launch, "usage.history") {
        return Err("插件未启用用量历史".into());
    }
    let root = launch.env.get("HELM_PLUGIN_ROOT").ok_or("插件目录不可用")?;
    tokio::time::timeout(PLUGIN_CALL_TIMEOUT, async {
        let mut rpc = UtilityAcp::spawn(launch, Path::new(root)).map_err(|_| "无法启动插件")?;
        let init = rpc.initialize().await.map_err(|_| "插件握手失败")?;
        if init["agentCapabilities"]["_meta"]["helm"]["usageHistory"] != true {
            rpc.stop().await;
            return Err("插件未提供用量历史".to_string());
        }
        let response = rpc
            .request(2, "_helm/usage/history", json!({"fromMs": from, "toMs": to, "bucketMs": 900000}))
            .await;
        rpc.stop().await;
        response.map_err(|_| "插件用量查询失败".to_string())
    })
    .await
    .map_err(|_| "插件用量查询超时".to_string())?
}

/// Account quota from a plugin's `_helm/usage/quota`. Runs in its own process, so it never
/// touches an open conversation.
pub async fn plugin_quota(launch: &AcpLaunch) -> Result<Value, String> {
    if !external_plugin(launch) || !plugin_declares(launch, "quota") {
        return Err("插件未启用额度查询".into());
    }
    let root = launch.env.get("HELM_PLUGIN_ROOT").ok_or("插件目录不可用")?;
    tokio::time::timeout(PLUGIN_START_TIMEOUT, async {
        let mut rpc = UtilityAcp::spawn(launch, Path::new(root)).map_err(|_| "无法启动插件")?;
        let init = rpc.initialize().await.map_err(|_| "插件握手失败")?;
        if init["agentCapabilities"]["_meta"]["helm"]["quota"] != true {
            rpc.stop().await;
            return Err("插件未提供额度查询".to_string());
        }
        let response = rpc.request(2, "_helm/usage/quota", json!({})).await;
        rpc.stop().await;
        response.map_err(|_| "插件额度查询失败".to_string())
    })
    .await
    .map_err(|_| "插件额度查询超时".to_string())?
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PluginUpdateCaps {
    pub supported: bool,
    pub can_run: bool,
    pub can_changelog: bool,
}

pub fn parse_plugin_update_caps(init: &Value) -> PluginUpdateCaps {
    let cap = &init["agentCapabilities"]["_meta"]["helm"]["updates"];
    if cap.as_bool() == Some(true) {
        return PluginUpdateCaps {
            supported: true,
            can_run: false,
            can_changelog: false,
        };
    }
    if cap.is_object() && cap["check"].as_bool() != Some(false) {
        return PluginUpdateCaps {
            supported: true,
            can_run: cap["run"].as_bool().unwrap_or(false),
            can_changelog: cap["changelog"].as_bool().unwrap_or(false),
        };
    }
    PluginUpdateCaps {
        supported: false,
        can_run: false,
        can_changelog: false,
    }
}

#[derive(Debug)]
pub enum PluginUpdateRunError {
    TimedOut(Duration),
    Failed(String),
}

/// Checks for updates via a plugin's `_helm/updates/check` in an isolated utility process.
pub async fn plugin_check_updates(launch: &AcpLaunch) -> Result<(PluginUpdateCaps, Value), String> {
    if !external_plugin(launch) || !plugin_declares(launch, "updates") {
        return Err("插件未启用更新检测".into());
    }
    let root = launch.env.get("HELM_PLUGIN_ROOT").ok_or("插件目录不可用")?;
    tokio::time::timeout(PLUGIN_START_TIMEOUT, async {
        let mut rpc = UtilityAcp::spawn(launch, Path::new(root)).map_err(|_| "无法启动插件")?;
        let init = rpc.initialize().await.map_err(|_| "插件握手失败")?;
        let caps = parse_plugin_update_caps(&init);
        if !caps.supported {
            rpc.stop().await;
            return Err("插件未提供更新检测".to_string());
        }
        let response = rpc
            .request_raw(2, "_helm/updates/check", json!({}), |_| {})
            .await;
        rpc.stop().await;
        match response {
            Ok(value) => Ok((caps, value)),
            Err(err) if err.code == Some(-32601) => Err("插件未实现更新检测接口".to_string()),
            Err(err) => Err(if err.message.trim().is_empty() {
                "插件更新检测失败".to_string()
            } else {
                err.message
            }),
        }
    })
    .await
    .map_err(|_| "插件更新检测超时".to_string())?
}

/// Runs an update via a plugin's `_helm/updates/run` in an isolated utility process, forwarding
/// `_helm/updates/progress` notifications to `on_progress`.
pub async fn plugin_run_update(
    launch: &AcpLaunch,
    target_version: Option<&str>,
    timeout: Option<Duration>,
    mut on_progress: impl FnMut(&str),
) -> Result<Value, PluginUpdateRunError> {
    if !external_plugin(launch) || !plugin_declares(launch, "updates") {
        return Err(PluginUpdateRunError::Failed("插件未启用更新能力".into()));
    }
    let root = launch
        .env
        .get("HELM_PLUGIN_ROOT")
        .ok_or_else(|| PluginUpdateRunError::Failed("插件目录不可用".into()))?;
    let mut rpc = UtilityAcp::spawn(launch, Path::new(root))
        .map_err(|_| PluginUpdateRunError::Failed("无法启动插件".into()))?;
    let init = match tokio::time::timeout(PLUGIN_START_TIMEOUT, rpc.initialize()).await {
        Ok(Ok(init)) => init,
        Ok(Err(_)) => {
            rpc.stop().await;
            return Err(PluginUpdateRunError::Failed("插件握手失败".into()));
        }
        Err(_) => {
            rpc.stop().await;
            return Err(PluginUpdateRunError::Failed("插件握手超时".into()));
        }
    };
    let caps = parse_plugin_update_caps(&init);
    if !caps.supported || !caps.can_run {
        rpc.stop().await;
        return Err(PluginUpdateRunError::Failed(
            "该插件仅支持更新检测，请前往发布页手动更新".into(),
        ));
    }

    let mut params = serde_json::Map::new();
    if let Some(target) = target_version {
        params.insert("targetVersion".into(), json!(target));
    }
    params.insert("noTimeout".into(), json!(timeout.is_none()));

    let call = rpc.request_raw(2, "_helm/updates/run", Value::Object(params), |message| {
        if message["method"].as_str() == Some("_helm/updates/progress") {
            if let Some(detail) = message["params"]["detail"].as_str() {
                on_progress(detail);
            }
        }
    });

    let outcome = match timeout {
        Some(limit) => match tokio::time::timeout(limit, call).await {
            Ok(res) => Ok(res),
            Err(_) => Err(limit),
        },
        None => Ok(call.await),
    };
    rpc.stop().await;

    match outcome {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(err)) if err.code == Some(-32601) => Err(PluginUpdateRunError::Failed(
            "该插件未实现自动更新接口，请前往发布页手动更新".into(),
        )),
        Ok(Err(err)) => Err(PluginUpdateRunError::Failed(if err.message.trim().is_empty() {
            "插件更新失败".into()
        } else {
            err.message
        })),
        Err(limit) => Err(PluginUpdateRunError::TimedOut(limit)),
    }
}

/// Fetches changelog notes via a plugin's optional `_helm/updates/changelog`.
pub async fn plugin_changelog(
    launch: &AcpLaunch,
    target_version: Option<&str>,
) -> Result<Option<Value>, String> {
    if !external_plugin(launch) || !plugin_declares(launch, "updates") {
        return Err("插件未启用更新检测".into());
    }
    let root = launch.env.get("HELM_PLUGIN_ROOT").ok_or("插件目录不可用")?;
    tokio::time::timeout(PLUGIN_START_TIMEOUT, async {
        let mut rpc = UtilityAcp::spawn(launch, Path::new(root)).map_err(|_| "无法启动插件")?;
        let init = rpc.initialize().await.map_err(|_| "插件握手失败")?;
        let caps = parse_plugin_update_caps(&init);
        if !caps.supported || !caps.can_changelog {
            rpc.stop().await;
            return Ok(None);
        }
        let mut params = serde_json::Map::new();
        if let Some(target) = target_version {
            params.insert("targetVersion".into(), json!(target));
        }
        let response = rpc
            .request_raw(2, "_helm/updates/changelog", Value::Object(params), |_| {})
            .await;
        rpc.stop().await;
        match response {
            Ok(value) => Ok(Some(value)),
            Err(err) if err.code == Some(-32601) => Ok(None),
            Err(err) => Err(if err.message.trim().is_empty() {
                "获取插件更新说明失败".to_string()
            } else {
                err.message
            }),
        }
    })
    .await
    .map_err(|_| "获取插件更新说明超时".to_string())?
}

pub(crate) async fn list_plugin_subagents(
    launch: &AcpLaunch,
    cwd: &Path,
    session_id: &str,
) -> Result<Vec<SubagentSummary>, SessionError> {
    if !external_plugin(launch) || !plugin_declares(launch, "chat.subagents") {
        return Ok(Vec::new());
    }
    if !valid_plugin_session_id(session_id) {
        return Err(SessionError::Refused("无效的插件会话 ID".into()));
    }
    let deadline = tokio::time::Instant::now() + PLUGIN_START_TIMEOUT;
    tokio::time::timeout_at(deadline, async {
        let mut rpc = UtilityAcp::spawn(launch, cwd)?;
        let init = rpc.initialize().await?;
        let cap = &init["agentCapabilities"]["_meta"]["helm"]["subagents"];
        if !cap.is_object() && cap.as_bool() != Some(true) {
            rpc.stop().await;
            return Ok(Vec::new());
        }
        let res = rpc
            .request_raw(2, "_helm/subagents/list", json!({"sessionId": session_id, "cwd": cwd}), |_| {})
            .await;
        rpc.stop().await;
        let value = match res {
            Ok(v) => v,
            Err(err) if err.code == Some(-32601) => return Ok(Vec::new()),
            Err(err) => return Err(SessionError::Io(err.message)),
        };
        let mut out = Vec::new();
        if let Some(items) = value["subagents"].as_array() {
            for item in items.iter().take(200) {
                let Some(id) = item["id"].as_str().filter(|s| valid_plugin_session_id(s) && s.len() <= 256) else {
                    continue;
                };
                let sid = item["sessionId"]
                    .as_str()
                    .filter(|s| valid_plugin_session_id(s) && s.len() <= 256)
                    .unwrap_or(id);
                let name = item["name"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| truncate_chars(s, 256))
                    .unwrap_or_else(|| "子智能体".to_owned());
                let status = match item["status"].as_str() {
                    Some("running" | "completed" | "interrupted" | "failed") => item["status"].as_str().unwrap(),
                    _ => "completed",
                };
                out.push(SubagentSummary {
                    id: id.to_owned(),
                    session_id: sid.to_owned(),
                    parent_subagent_id: item["parentSubagentId"]
                        .as_str()
                        .filter(|s| valid_plugin_session_id(s) && s.len() <= 256)
                        .map(str::to_owned),
                    tool_use_id: None,
                    name,
                    path: item["path"].as_str().map(|s| truncate_chars(s.trim(), 256)).filter(|s| !s.is_empty()),
                    role: item["role"].as_str().map(|s| truncate_chars(s.trim(), 256)).filter(|s| !s.is_empty()),
                    model: item["model"].as_str().map(|s| truncate_chars(s.trim(), 256)).filter(|s| !s.is_empty()),
                    effort: item["effort"].as_str().map(|s| truncate_chars(s.trim(), 64)).filter(|s| !s.is_empty()),
                    status: status.to_owned(),
                    created_at_ms: item["createdAtMs"].as_u64(),
                    updated_at_ms: item["updatedAtMs"].as_u64(),
                    prompt: item["prompt"].as_str().map(|s| truncate_chars(s.trim(), 4096)).filter(|s| !s.is_empty()),
                    latest_activity: None,
                    inspectable: item["inspectable"].as_bool().unwrap_or(true),
                });
            }
        }
        Ok(out)
    })
    .await
    .map_err(|_| SessionError::Io("读取插件子代理列表超时".into()))?
}

/// Read-only ACP subagent session replay (`initialize` -> `session/load` -> `session/close`).
/// Never issues `session/prompt`.
pub(crate) async fn load_subagent_replay(
    launch: &AcpLaunch,
    cwd: &Path,
    subagent_session_id: &str,
) -> Result<LoadedSubagentSession, SessionError> {
    let external = external_plugin(launch);
    if external && !plugin_declares(launch, "chat.subagents") {
        return Err(SessionError::Refused("插件未声明子代理能力".into()));
    }
    if subagent_session_id.is_empty()
        || (external && !valid_plugin_session_id(subagent_session_id))
        || (!external && !crate::harness::valid_session_id(subagent_session_id))
    {
        return Err(SessionError::Refused("无效的子代理会话 ID".into()));
    }

    let timeout = if external {
        PLUGIN_START_TIMEOUT
    } else {
        Duration::from_secs(20)
    };
    tokio::time::timeout(timeout, async {
        let mut rpc = UtilityAcp::spawn(launch, cwd)?;
        let init = rpc.initialize().await?;
        let allow_plan = plugin_declares(launch, "chat.plan")
            && init["agentCapabilities"]["_meta"]["helm"]["plan"] == true;
        let can_load = init["agentCapabilities"]["loadSession"].as_bool() == Some(true);
        if !can_load {
            rpc.stop().await;
            return Err(SessionError::Refused("当前运行环境不支持只读加载子会话".into()));
        }
        let mut params = json!({
            "sessionId": subagent_session_id,
            "cwd": cwd,
            "mcpServers": [],
        });
        if external {
            params["_meta"] = json!({"helm": {"subagentReadOnly": true}});
        }

        let mut updates = Vec::new();
        let load_res = rpc
            .request_raw(2, "session/load", params, |message| {
                if message["method"] != "session/update" {
                    return;
                }
                let p = &message["params"];
                if p["sessionId"].as_str() != Some(subagent_session_id) {
                    return;
                }
                let mut update = p["update"].clone();
                if external && !sanitize_plugin_inner_update(&mut update, false, allow_plan) {
                    return;
                }
                updates.push(update);
            })
            .await;

        let _ = tokio::time::timeout(
            Duration::from_millis(600),
            rpc.request(3, "session/close", json!({"sessionId": subagent_session_id})),
        )
        .await;
        rpc.stop().await;

        let result = load_res.map_err(|err| SessionError::Io(err.message))?;
        let model = result
            .pointer("/models/currentModelId")
            .and_then(Value::as_str)
            .or_else(|| {
                result
                    .get("configOptions")
                    .and_then(Value::as_array)
                    .and_then(|opts| {
                        opts.iter()
                            .find(|o| o["category"] == "model" || o["id"] == "model")
                            .and_then(|o| o["currentValue"].as_str())
                    })
            })
            .map(str::to_owned);

        Ok(LoadedSubagentSession {
            protocol: "acp".to_owned(),
            subagent_id: subagent_session_id.to_owned(),
            session_id: subagent_session_id.to_owned(),
            name: None,
            path: None,
            role: None,
            model,
            effort: None,
            status: None,
            duration_ms: None,
            active_started_at_ms: None,
            revision: None,
            unchanged: None,
            updates,
            claude_lines: Vec::new(),
        })
    })
    .await
    .map_err(|_| SessionError::Io("加载子代理会话超时".into()))?
}

struct UtilityAcp {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
    external: bool,
}

impl UtilityAcp {
    fn spawn(launch: &AcpLaunch, cwd: &Path) -> Result<Self, SessionError> {
        let mut child = spawn(launch, cwd, false)?;
        let stdin = child.stdin.take().ok_or_else(|| SessionError::Io("stdin unavailable".into()))?;
        let stdout = child.stdout.take().ok_or_else(|| SessionError::Io("stdout unavailable".into()))?;
        let stderr = child.stderr.take().ok_or_else(|| SessionError::Io("stderr unavailable".into()))?;
        tokio::spawn(async move { let _ = tokio::io::copy(&mut BufReader::new(stderr), &mut tokio::io::sink()).await; });
        Ok(Self { child, stdin: Some(stdin), stdout: BufReader::new(stdout), external: external_plugin(launch) })
    }

    async fn initialize(&mut self) -> Result<Value, SessionError> {
        let init = self.request(1, "initialize", initialize_params(self.external, false)).await?;
        if self.external { check_plugin_protocol(&init).map_err(SessionError::Io)?; }
        Ok(init)
    }

    async fn request(&mut self, id: u64, method: &str, params: Value) -> Result<Value, SessionError> {
        self.request_raw(id, method, params, |_| {})
            .await
            .map_err(|err| SessionError::Io(err.message))
    }

    async fn request_raw(
        &mut self,
        id: u64,
        method: &str,
        params: Value,
        mut on_notification: impl FnMut(&Value),
    ) -> Result<Value, RpcError> {
        self.write(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))
            .await
            .map_err(|e| RpcError::io(e))?;
        let mut buf = Vec::new();
        loop {
            let message = self.read_message(&mut buf).await?;
            if message.get("method").is_some() {
                if let Some(request_id) = message.get("id") {
                    let response = if message["method"] == "session/request_permission" {
                        let outcome = if method == "session/prompt" && !self.external {
                            commit::permission_outcome(&params["sessionId"], &message["params"])
                        } else {
                            json!({"outcome":"cancelled"})
                        };
                        json!({"jsonrpc":"2.0","id":request_id,"result":{"outcome":outcome}})
                    } else if message["method"] == "elicitation/create" {
                        json!({"jsonrpc":"2.0","id":request_id,"error":{"code":-32602,"message":"Invalid form request"}})
                    } else {
                        json!({"jsonrpc":"2.0","id":request_id,"error":{"code":-32601,"message":"Method not found"}})
                    };
                    self.write(response).await.map_err(RpcError::io)?;
                } else {
                    on_notification(&message);
                }
            } else if message["id"].as_u64() == Some(id) {
                if let Some(error) = message.get("error") {
                    let error = RpcError::from_value(error);
                    let error = if self.external && method == "initialize" {
                        plugin_initialize_error(error)
                    } else { error };
                    return Err(error);
                }
                return Ok(message["result"].clone());
            }
        }
    }

    async fn read_message(&mut self, buf: &mut Vec<u8>) -> Result<Value, RpcError> {
        loop {
            buf.clear();
            match read_capped_line(&mut self.stdout, buf).await.map_err(RpcError::io)? {
                LineRead::Line => {},
                LineRead::Eof => return Err(RpcError::io("ACP 进程已退出")),
                LineRead::Oversized => return Err(RpcError::io("ACP 响应超过单行长度限制")),
            }
            let Ok(message) = serde_json::from_slice::<Value>(buf) else { continue };
            if !self.external || message["jsonrpc"] == "2.0" { return Ok(message); }
        }
    }

    async fn write(&mut self, value: Value) -> Result<(), SessionError> {
        let stdin = self.stdin.as_mut().ok_or_else(|| SessionError::Io("stdin closed".into()))?;
        let mut bytes = serde_json::to_vec(&value).map_err(|e| SessionError::Io(e.to_string()))?;
        bytes.push(b'\n');
        stdin.write_all(&bytes).await.map_err(|e| SessionError::Io(e.to_string()))
    }

    fn pid(&self) -> Option<u32> {
        self.child.id()
    }

    async fn stop(&mut self) {
        self.stdin.take();
        self.kill_group();
        let _ = self.child.kill().await;
    }

    async fn stop_gracefully(&mut self, timeout: Duration) {
        // Closing stdin signals EOF to stdio ACP servers before sending SIGTERM so
        // they can flush conversation state and release SQLite/presence locks.
        self.stdin.take();
        if self.external {
            self.stop().await;
            return;
        }
        if matches!(self.child.try_wait(), Ok(Some(_))) {
            return;
        }
        #[cfg(unix)]
        if let Some(pid) = self.child.id() {
            unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM); }
        }
        if tokio::time::timeout(timeout, self.child.wait()).await.is_err() {
            self.stop().await;
        }
    }

    fn kill_group(&self) {
        if self.external {
            if let Some(pid) = self.child.id() { kill_plugin_group(pid); }
        }
    }
}

impl Drop for UtilityAcp {
    fn drop(&mut self) {
        self.kill_group();
    }
}

async fn list_request(
    stdin: &mut ChildStdin,
    lines: &mut tokio::io::Lines<BufReader<ChildStdout>>,
    id: u64,
    method: &str,
    params: Value,
) -> Result<Value, SessionError> {
    let mut bytes = serde_json::to_vec(&json!({"jsonrpc":"2.0","id":id,"method":method,"params":params})).map_err(|e| SessionError::Io(e.to_string()))?;
    bytes.push(b'\n');
    stdin.write_all(&bytes).await.map_err(|e| SessionError::Io(e.to_string()))?;
    while let Some(line) = lines.next_line().await.map_err(|e| SessionError::Io(e.to_string()))? {
        let Ok(message) = serde_json::from_str::<Value>(&line) else { continue };
        if message.get("method").is_some() {
            if let Some(request_id) = message.get("id") {
                let response = if message["method"] == "session/request_permission" {
                    json!({"jsonrpc":"2.0","id":request_id,"result":{"outcome":{"outcome":"cancelled"}}})
                } else {
                    json!({"jsonrpc":"2.0","id":request_id,"error":{"code":-32601,"message":"Method not found"}})
                };
                let mut reply = serde_json::to_vec(&response).unwrap();
                reply.push(b'\n');
                stdin.write_all(&reply).await.map_err(|e| SessionError::Io(e.to_string()))?;
            }
        } else if message.get("id").and_then(Value::as_u64) == Some(id) {
            if let Some(error) = message.get("error") {
                return Err(SessionError::Io(RpcError::from_value(error).message));
            }
            return Ok(message.get("result").cloned().unwrap_or(Value::Null));
        }
    }
    Err(SessionError::Io("ACP 进程已退出".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn slash_commands_accept_acp_notifications_before_and_after_session_creation() {
        let cwd = std::env::temp_dir();
        let mut launch = AcpLaunch {
            bin: Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/mock-acp-agent.mjs"),
            args: Vec::new(),
            env: HashMap::from([("PATH".into(), std::env::var("PATH").unwrap_or_default())]),
        };
        for order in ["before", "after"] {
            launch.env.insert("MOCK_ACP_COMMANDS_ONLY".into(), order.into());
            let commands = list_slash_commands(&launch, &cwd).await.unwrap();
            assert_eq!(commands.len(), 1);
            assert_eq!(commands[0].name, "test-skill");
            assert_eq!(commands[0].argument_hint.as_deref(), Some("what to check"));
        }
    }

    #[tokio::test]
    async fn slash_commands_list_and_invoke_enabled_codex_skills() {
        let cwd = std::env::temp_dir().canonicalize().unwrap();
        let mut launch = AcpLaunch {
            bin: Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/mock-codex.mjs"),
            args: vec!["app-server".into()],
            env: HashMap::from([
                ("PATH".into(), std::env::var("PATH").unwrap_or_default()),
                ("MOCK_CODEX_SKILLS_ONLY".into(), "1".into()),
                ("MOCK_CODEX_SKILL_CWD".into(), cwd.to_string_lossy().into_owned()),
            ]),
        };
        let commands = codex::list_slash_commands(&launch, &cwd).await.unwrap();
        assert_eq!(serde_json::to_value(commands).unwrap(), json!([
            {"name":"test-skill", "description":"Run the test skill", "kind":"skill"}
        ]));

        launch.env.remove("MOCK_CODEX_SKILLS_ONLY");
        launch.env.insert("MOCK_CODEX_SKILLS".into(), "1".into());
        let (send, mut events) = tokio::sync::mpsc::unbounded_channel();
        let manager = AcpManager::new(Arc::new(move |_, event| { let _ = send.send(event); }));
        let tab_id = "tab";
        manager.start(AcpStartArgs {
            tab_id: tab_id.into(), cwd, resume_session_id: None, resume_without_replay: false,
            dangerously_skip_permissions: false, initial_config: Vec::new(),
        }, &launch).await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                match events.recv().await.unwrap() {
                    SessionEvent::AcpUpdate { update } if update["sessionUpdate"] == "available_commands_update" => {
                        assert_eq!(update["availableCommands"][0]["name"], "test-skill");
                        break;
                    }
                    SessionEvent::AcpError { message, .. } => panic!("{message}"),
                    _ => {}
                }
            }
            manager.prompt(tab_id, "/test-skill check the project", &[]).await.unwrap();
            loop {
                match events.recv().await.unwrap() {
                    SessionEvent::AcpTurnEnd { .. } => break,
                    SessionEvent::AcpError { message, .. } => panic!("{message}"),
                    _ => {}
                }
            }
        }).await.unwrap();
        assert!(manager.stop_and_wait(tab_id, Duration::from_secs(3)).await);
    }

    #[test]
    fn initial_config_matches_effort_aliases_to_the_agent_option() {
        let options = vec![
            json!({"id":"model","options":[{"value":"gemini"}],"currentValue":"gemini"}),
            json!({"id":"reasoning_effort","options":[{"value":"high"}],"currentValue":"low"}),
        ];
        let effort = initial_config_option(&options, "thought_level").unwrap();
        assert_eq!(effort["id"], "reasoning_effort");
        let exact = initial_config_option(&options, "reasoning_effort").unwrap();
        assert!(std::ptr::eq(exact, effort));
        let kimi = [json!({"id":"thinking"})];
        assert_eq!(initial_config_option(&kimi, "thought_level").unwrap()["id"], "thinking");
        assert!(initial_config_option(&options, "mode").is_none());
    }

    #[test]
    fn fork_params_includes_jetbrains_air_fork_meta_only_when_message_id_present() {
        let cwd = Path::new("/tmp/project");
        let tail = fork_params("s1", cwd, None);
        assert_eq!(tail, json!({"sessionId": "s1", "cwd": "/tmp/project", "mcpServers": []}));
        let empty = fork_params("s1", cwd, Some(""));
        assert!(empty.get("_meta").is_none());
        let turn = fork_params("s1", cwd, Some("step-12"));
        assert_eq!(
            turn,
            json!({
                "sessionId": "s1",
                "cwd": "/tmp/project",
                "mcpServers": [],
                "_meta": {"jetbrains": {"air": {"fork": {"messageId": "step-12"}}}}
            })
        );
    }

    #[test]
    fn agy_turn_fork_version_requires_1_5_28() {
        assert!(!agy_turn_fork_version("1.5.27"));
        assert!(agy_turn_fork_version("1.5.28"));
        assert!(agy_turn_fork_version("1.5.30"));
        assert!(agy_turn_fork_version("v1.6.0"));
        assert!(!agy_turn_fork_version("unknown"));
    }

    #[test]
    fn parses_agy_auto_compact_override_formats_and_rejects_invalid_values() {
        use crate::protocol::AutoCompactOverride;
        assert_eq!(parse_agy_auto_compact_override("700000"), Some(AutoCompactOverride::Tokens(700_000)));
        assert_eq!(parse_agy_auto_compact_override(" 800K "), Some(AutoCompactOverride::Tokens(800_000)));
        assert_eq!(parse_agy_auto_compact_override("0.5m"), Some(AutoCompactOverride::Tokens(500_000)));
        assert_eq!(parse_agy_auto_compact_override("80%"), Some(AutoCompactOverride::Percent(80.0)));
        assert_eq!(parse_agy_auto_compact_override("100%"), Some(AutoCompactOverride::Percent(100.0)));
        for invalid in ["", "0", "-500", "+500", "0%", "-10%", "101%", "0K", "NaN%", "infM", "abc", "12.34"] {
            assert_eq!(parse_agy_auto_compact_override(invalid), None, "should reject {invalid:?}");
        }
    }

    #[test]
    fn plugin_plan_requires_negotiation_and_valid_snapshots() {
        let mut plan = json!({"sessionUpdate":"plan","entries":[
            {"content":" Test ","status":"in_progress","ignored":"data"}
        ]});
        assert!(!sanitize_plugin_inner_update(&mut plan, true, false));
        assert!(sanitize_plugin_inner_update(&mut plan, true, true));
        assert_eq!(plan["entries"], json!([{"content":"Test","status":"in_progress"}]));
        let mut nested = json!({"sessionUpdate":"subagent_session_update","subagentId":"worker","innerUpdate":plan});
        assert!(!sanitize_plugin_inner_update(&mut nested, true, false));
        assert!(sanitize_plugin_inner_update(&mut nested, true, true));
        plan["entries"][0]["status"] = json!("unknown");
        assert!(!sanitize_plugin_plan(&mut plan, true));
        plan["entries"] = json!([]);
        assert!(sanitize_plugin_plan(&mut plan, true));
    }

    #[test]
    fn sanitizes_plugin_subagent_updates_and_nested_inner_updates() {
        let mut valid = json!({
            "sessionUpdate": "subagent_update",
            "subagentId": "sub-1",
            "action": "started",
            "status": "running",
            "name": "Reviewer",
            "inspectable": true,
        });
        assert!(sanitize_plugin_inner_update(&mut valid, true, false));
        assert!(!sanitize_plugin_inner_update(&mut valid, false, false));

        let mut bad_id = json!({
            "sessionUpdate": "subagent_update",
            "subagentId": "bad\nid",
            "action": "started",
        });
        assert!(!sanitize_plugin_inner_update(&mut bad_id, true, false));

        let mut nested = json!({
            "sessionUpdate": "subagent_session_update",
            "subagentId": "sub-1",
            "innerUpdate": {
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "hello" },
                "inlineReply": true,
            }
        });
        assert!(sanitize_plugin_inner_update(&mut nested, true, false));
        assert!(nested["innerUpdate"].get("inlineReply").is_none());

        let mut nested_subagent = json!({
            "sessionUpdate": "subagent_session_update",
            "subagentId": "sub-1",
            "innerUpdate": {
                "sessionUpdate": "subagent_update",
                "subagentId": "sub-2",
                "action": "started",
            }
        });
        assert!(!sanitize_plugin_inner_update(&mut nested_subagent, true, false));
    }

    #[tokio::test]
    async fn stale_auth_generation_skips_live_usage_reuse_and_marks_tab_stale() {
        let script = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../scripts/mock-acp-agent.mjs");
        let node = crate::harness::find_in_path("node", &std::env::var("PATH").unwrap_or_default())
            .unwrap_or_else(|| PathBuf::from("node"));
        let mut env: HashMap<String, String> = std::env::vars().collect();
        env.insert("MOCK_ACP_ADVERTISE_USAGE".into(), "1".into());
        let launch = AcpLaunch {
            bin: node,
            args: vec![script.to_string_lossy().into_owned()],
            env,
        };
        let (send, mut events) = tokio::sync::mpsc::unbounded_channel();
        let manager = AcpManager::new(Arc::new(move |_, event| {
            let _ = send.send(event);
        }));
        let cwd = std::env::temp_dir();
        manager
            .start_with_subagent(
                AcpStartArgs {
                    tab_id: "tab".into(),
                    cwd,
                    resume_session_id: None,
                    resume_without_replay: false,
                    dangerously_skip_permissions: false,
                    initial_config: vec![],
                },
                &launch,
                None,
                None,
                Some(("antigravity".into(), 2)),
            )
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Some(SessionEvent::AcpUpdate { update }) = events.recv().await {
                    if update["sessionUpdate"] == "available_commands_update" {
                        break;
                    }
                }
            }
        })
        .await
        .unwrap();

        assert_eq!(manager.tab_harness("tab").as_deref(), Some("antigravity"));
        assert!(!manager.is_auth_stale("tab", 2));
        assert!(manager.is_auth_stale("tab", 3));
        assert!(manager.query_antigravity_usage_for_gen(Some(2)).await.is_some());
        assert!(manager.query_antigravity_usage_for_gen(Some(3)).await.is_none());
        assert!(manager.stop_and_wait("tab", Duration::from_secs(3)).await);
    }
}
