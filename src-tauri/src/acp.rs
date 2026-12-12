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
use crate::protocol::{ImageInput, SessionEvent};
use crate::session::{
    process_exists, read_capped_line, read_capped_lines, terminate_pid, terminate_pids, EventSink,
    LineRead, MAX_LINE_BYTES, SessionError,
};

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
struct RpcError {
    code: Option<i64>,
    message: String,
}

impl RpcError {
    fn from_value(error: &Value) -> Self {
        let message = error.get("data").and_then(Value::as_str).filter(|s| !s.is_empty())
            .or_else(|| error.get("message").and_then(Value::as_str))
            .unwrap_or("未知错误");
        Self { code: error.get("code").and_then(Value::as_i64), message: message.to_string() }
    }

    fn io(error: impl std::fmt::Display) -> Self {
        Self { code: None, message: error.to_string() }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ReadyState {
    Starting,
    Ready,
    Failed,
}

struct Shared {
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
        let mut stdin = self.stdin.lock().await;
        stdin.write_all(&bytes).await.map_err(|e| SessionError::Io(e.to_string()))?;
        stdin.flush().await.map_err(|e| SessionError::Io(e.to_string()))
    }

    async fn begin_request(&self, method: &str, params: Value) -> Result<oneshot::Receiver<Result<Value, RpcError>>, RpcError> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst) + 1;
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        if let Err(error) = self.write(&json!({"jsonrpc":"2.0","id":id,"method":method,"params":params})).await {
            self.pending.lock().unwrap().remove(&id);
            return Err(RpcError::io(error));
        }
        Ok(rx)
    }

    async fn request(&self, method: &str, params: Value) -> Result<Value, RpcError> {
        self.begin_request(method, params).await?
            .await.map_err(|_| RpcError::io("ACP 进程已退出"))?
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
    sink: EventSink,
}

impl AcpManager {
    pub fn new(sink: EventSink) -> Self {
        Self { tabs: Mutex::new(HashMap::new()), stopping: Mutex::new(HashMap::new()), sink }
    }

    pub async fn start(&self, args: AcpStartArgs, launch: &AcpLaunch) -> Result<(), SessionError> {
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
        let mut child = spawn(launch, &args.cwd, args.dangerously_skip_permissions)?;
        let stdin = child.stdin.take().ok_or_else(|| SessionError::Io("stdin unavailable".into()))?;
        let stdout = child.stdout.take().ok_or_else(|| SessionError::Io("stdout unavailable".into()))?;
        let stderr = child.stderr.take().ok_or_else(|| SessionError::Io("stderr unavailable".into()))?;
        let (ready, _) = watch::channel(ReadyState::Starting);
        let shared = Arc::new(Shared {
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
            stderr_shared.emit(SessionEvent::Stderr { line });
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

    pub async fn prompt(&self, tab_id: &str, text: &str, images: &[ImageInput]) -> Result<(), SessionError> {
        let shared = self.live(tab_id)?;
        let session_id = shared.wait_ready().await?;
        if shared.in_flight.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_err() {
            return Err(SessionError::Refused("上一轮还在进行，请等待结束或先停止".into()));
        }
        let mut prompt = Vec::new();
        if !text.is_empty() { prompt.push(json!({"type":"text","text":text})); }
        prompt.extend(images.iter().map(|image| json!({"type":"image","mimeType":image.media_type,"data":image.data})));
        let response = match shared.begin_request("session/prompt", json!({"sessionId":session_id,"prompt":prompt})).await {
            Ok(response) => response,
            Err(error) => {
                shared.in_flight.store(false, Ordering::SeqCst);
                return Err(SessionError::Io(error.message));
            }
        };
        tokio::spawn(async move {
            let result = response.await.unwrap_or_else(|_| Err(RpcError::io("ACP 进程已退出")));
            shared.in_flight.store(false, Ordering::SeqCst);
            match result {
                Ok(result) => shared.emit(SessionEvent::AcpTurnEnd {
                    stop_reason: result.get("stopReason").and_then(Value::as_str).unwrap_or_default().to_string(),
                    usage: result.get("usage").filter(|v| !v.is_null()).cloned(),
                }),
                Err(error) => shared.emit_error("prompt", error),
            }
        });
        Ok(())
    }

    pub async fn respond_permission(&self, tab_id: &str, request_id: &str, option_id: Option<&str>) -> Result<(), SessionError> {
        let shared = self.live(tab_id)?;
        let id = shared.permissions.lock().unwrap().remove(request_id)
            .ok_or_else(|| SessionError::UnknownRequest(request_id.to_string()))?;
        let outcome = match option_id {
            Some(option) => json!({"outcome":"selected","optionId":option}),
            None => json!({"outcome":"cancelled"}),
        };
        shared.write(&json!({"jsonrpc":"2.0","id":id,"result":{"outcome":outcome}})).await
    }

    pub async fn set_config(&self, tab_id: &str, config_id: &str, value: &str) -> Result<(), SessionError> {
        let shared = self.live(tab_id)?;
        let session_id = shared.session_id()?;
        match apply_config(&shared, &session_id, config_id, value).await {
            Ok(()) => Ok(()),
            Err(error) => Err(SessionError::Io(error.message)),
        }
    }

    pub async fn cancel(&self, tab_id: &str) -> Result<(), SessionError> {
        let shared = self.live(tab_id)?;
        let session_id = shared.session_id()?;
        shared.write(&json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":session_id}})).await?;
        let permissions: Vec<_> = shared.permissions.lock().unwrap().drain().collect();
        for (request_id, id) in permissions {
            shared.write(&json!({"jsonrpc":"2.0","id":id,"result":{"outcome":{"outcome":"cancelled"}}})).await?;
            shared.emit(SessionEvent::PermissionCancelled { request_id });
        }
        Ok(())
    }

    pub fn stop(&self, tab_id: &str) {
        if let Some(shared) = self.tabs.lock().unwrap().remove(tab_id) {
            shared.stopped.store(true, Ordering::SeqCst);
            let was_alive = shared.alive.swap(false, Ordering::SeqCst);
            shared.ready.send_replace(ReadyState::Failed);
            if let Some(pid) = shared.pid {
                if was_alive || process_exists(pid) {
                    self.stopping.lock().unwrap().insert(tab_id.to_string(), (pid, shared.exited.clone()));
                    if !shared.exited.load(Ordering::SeqCst) { terminate_pid(pid); }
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
        let tabs: Vec<_> = self.tabs.lock().unwrap().drain().map(|(_, v)| v).collect();
        let mut pids = Vec::new();
        for tab in tabs {
            tab.stopped.store(true, Ordering::SeqCst);
            let was_alive = tab.alive.swap(false, Ordering::SeqCst);
            tab.ready.send_replace(ReadyState::Failed);
            if was_alive {
                if let Some(pid) = tab.pid { pids.push(pid); }
            }
        }
        pids.extend(self.stopping.lock().unwrap().drain().filter_map(|(_, (pid, exited))|
            (!exited.load(Ordering::SeqCst)).then_some(pid)));
        terminate_pids(&pids);
    }
}

fn spawn(launch: &AcpLaunch, cwd: &Path, dangerously_skip_permissions: bool) -> Result<Child, SessionError> {
    let mut cmd = Command::new(&launch.bin);
    cmd.args(&launch.args);
    if dangerously_skip_permissions {
        cmd.arg("--dangerously-skip-permissions");
    }
    cmd.current_dir(cwd)
        .env_clear().envs(&launch.env).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped())
        .kill_on_drop(true).spawn()
        .map_err(|e| SessionError::Io(format!("无法启动 {}：{e}", launch.bin.display())))
}

fn initialize_params() -> Value {
    json!({
        "protocolVersion":1,
        "clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false},
        "clientInfo":{"name":"helm","title":"Helm","version":env!("CARGO_PKG_VERSION")}
    })
}

async fn startup(shared: Arc<Shared>, args: AcpStartArgs) {
    if let Err(error) = startup_inner(&shared, args).await {
        shared.emit_error("start", error);
        shared.ready.send_replace(ReadyState::Failed);
        if shared.alive.load(Ordering::SeqCst) && !shared.stopped.load(Ordering::SeqCst) {
            if let Some(pid) = shared.pid { terminate_pid(pid); }
        }
    }
}

async fn startup_inner(shared: &Shared, args: AcpStartArgs) -> Result<(), RpcError> {
    let init = shared.request("initialize", initialize_params()).await?;
    let loaded = args.resume_session_id.is_some() && !args.resume_without_replay;
    let (method, params) = if let Some(id) = &args.resume_session_id {
        (if args.resume_without_replay { "session/resume" } else { "session/load" },
         json!({"sessionId":id,"cwd":args.cwd,"mcpServers":[]}))
    } else {
        ("session/new", json!({"cwd":args.cwd,"mcpServers":[]}))
    };
    let result = shared.request(method, params).await?;
    let session_id = result.get("sessionId").and_then(Value::as_str)
        .or(args.resume_session_id.as_deref()).filter(|s| !s.is_empty())
        .ok_or_else(|| RpcError::io("ACP 未返回会话 ID"))?.to_string();
    *shared.session_id.lock().unwrap() = Some(session_id.clone());
    *shared.config.lock().unwrap() = normalize_config(&result);
    for choice in args.initial_config {
        let should_apply = shared.config.lock().unwrap().0.iter().any(|option| {
            option["id"] == choice.config_id
                && option["currentValue"] != choice.value
                && option["options"].as_array().is_some_and(|items| items.iter().any(|item| item["value"] == choice.value))
        });
        if should_apply {
            if let Err(error) = apply_config(shared, &session_id, &choice.config_id, &choice.value).await {
                shared.emit_error("config", error);
            }
        }
    }
    if !shared.alive.load(Ordering::SeqCst) {
        return Err(RpcError::io("ACP 进程已退出"));
    }
    let config_options = Value::Array(shared.config.lock().unwrap().0.clone());
    shared.emit(SessionEvent::AcpReady {
        session_id, loaded,
        agent_name: init.pointer("/agentInfo/name").and_then(Value::as_str).map(str::to_string),
        agent_version: init.pointer("/agentInfo/version").and_then(Value::as_str).map(str::to_string),
        config_options,
        supports_images: init.pointer("/agentCapabilities/promptCapabilities/image").and_then(Value::as_bool) == Some(true),
    });
    shared.ready.send_replace(ReadyState::Ready);
    Ok(())
}

fn normalize_config(result: &Value) -> (Vec<Value>, bool) {
    if let Some(options) = result.get("configOptions").and_then(Value::as_array).filter(|v| !v.is_empty()) {
        return (options.clone(), false);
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
    (configs, true)
}

async fn apply_config(shared: &Shared, session_id: &str, config_id: &str, value: &str) -> Result<(), RpcError> {
    let synthesized = shared.config.lock().unwrap().1;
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
            config.0 = options.clone();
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
fn fail_on_oversized_line(child: &Child, shared: &Shared) {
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
    if let Some(pid) = child.id() {
        terminate_pid(pid);
    }
}

async fn read_stdout(mut child: Child, stdout: ChildStdout, shared: Arc<Shared>) {
    let mut reader = BufReader::with_capacity(1024 * 1024, stdout);
    let mut buf: Vec<u8> = Vec::new();
    loop {
        buf.clear();
        match read_capped_line(&mut reader, &mut buf).await {
            Ok(LineRead::Line) => {}
            Ok(LineRead::Eof) | Err(_) => break,
            Ok(LineRead::Oversized) => {
                fail_on_oversized_line(&child, &shared);
                break;
            }
        }
        // `lines()` gave up on invalid UTF-8; keep that behaviour.
        let Ok(line) = std::str::from_utf8(&buf) else {
            break;
        };
        let Ok(message) = serde_json::from_str::<Value>(line) else { continue };
        if let Some(method) = message.get("method").and_then(Value::as_str) {
            if let Some(id) = message.get("id") {
                if method == "session/request_permission" {
                    let request_id = format!("acp-perm-{}", shared.next_permission.fetch_add(1, Ordering::SeqCst) + 1);
                    shared.permissions.lock().unwrap().insert(request_id.clone(), id.clone());
                    let params = &message["params"];
                    shared.emit(SessionEvent::AcpPermission { request_id, tool_call: params["toolCall"].clone(), options: params["options"].clone() });
                } else {
                    let _ = shared.write(&json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not found"}})).await;
                }
            } else if method == "session/update" {
                let update = message["params"]["update"].clone();
                if update["sessionUpdate"] == "config_option_update" {
                    if let Some(options) = update.get("configOptions").and_then(Value::as_array) {
                        *shared.config.lock().unwrap() = (options.clone(), false);
                    }
                }
                shared.emit(SessionEvent::AcpUpdate { update });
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
    shared.alive.store(false, Ordering::SeqCst);
    shared.ready.send_replace(ReadyState::Failed);
    shared.pending.lock().unwrap().clear();
    let status = child.wait().await;
    if status.is_ok() { shared.exited.store(true, Ordering::SeqCst); }
    let code = status.ok().and_then(|status| status.code());
    shared.emit(SessionEvent::Exit { code });
}

pub async fn list_sessions(launch: &AcpLaunch, cwd: &Path) -> Result<Vec<AcpSessionInfo>, SessionError> {
    tokio::time::timeout(Duration::from_secs(20), list_sessions_inner(launch, cwd))
        .await.map_err(|_| SessionError::Io("读取会话列表超时".into()))?
}

pub async fn fork_session(launch: &AcpLaunch, cwd: &Path, session_id: &str) -> Result<String, SessionError> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    tokio::time::timeout_at(deadline, async {
        let mut child = spawn(launch, cwd, false)?;
        let mut stdin = child.stdin.take().ok_or_else(|| SessionError::Io("stdin unavailable".into()))?;
        let stdout = child.stdout.take().ok_or_else(|| SessionError::Io("stdout unavailable".into()))?;
        let stderr = child.stderr.take().ok_or_else(|| SessionError::Io("stderr unavailable".into()))?;
        tokio::spawn(async move { let _ = tokio::io::copy(&mut BufReader::new(stderr), &mut tokio::io::sink()).await; });
        let mut lines = BufReader::new(stdout).lines();
        list_request(&mut stdin, &mut lines, 1, "initialize", initialize_params()).await?;
        let fork = list_request(&mut stdin, &mut lines, 2, "session/fork", json!({"sessionId":session_id,"cwd":cwd,"mcpServers":[]})).await?;
        let id = fork.get("sessionId").and_then(Value::as_str).filter(|id| !id.is_empty())
            .ok_or_else(|| SessionError::Io("ACP 未返回会话 ID".into()))?.to_string();
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let _ = tokio::time::timeout((remaining / 2).min(Duration::from_secs(1)),
            list_request(&mut stdin, &mut lines, 3, "session/close", json!({"sessionId":id}))).await;
        if child.kill().await.is_err() {
            child.wait().await.map_err(|error| SessionError::Io(error.to_string()))?;
        }
        Ok(id)
    }).await.map_err(|_| SessionError::Io("分叉会话超时".into()))?
}

async fn list_sessions_inner(launch: &AcpLaunch, cwd: &Path) -> Result<Vec<AcpSessionInfo>, SessionError> {
    let mut child = spawn(launch, cwd, false)?;
    let mut stdin = child.stdin.take().ok_or_else(|| SessionError::Io("stdin unavailable".into()))?;
    let stdout = child.stdout.take().ok_or_else(|| SessionError::Io("stdout unavailable".into()))?;
    let stderr = child.stderr.take().ok_or_else(|| SessionError::Io("stderr unavailable".into()))?;
    tokio::spawn(async move { let _ = tokio::io::copy(&mut BufReader::new(stderr), &mut tokio::io::sink()).await; });
    let mut lines = BufReader::new(stdout).lines();
    list_request(&mut stdin, &mut lines, 1, "initialize", initialize_params()).await?;
    let mut cursor: Option<String> = None;
    let mut sessions = Vec::new();
    for page in 0..20 {
        let params = match &cursor { Some(cursor) => json!({"cursor":cursor}), None => json!({}) };
        let result = list_request(&mut stdin, &mut lines, page + 2, "session/list", params).await?;
        if let Some(items) = result.get("sessions").and_then(Value::as_array) {
            for item in items {
                sessions.push(AcpSessionInfo {
                    session_id: item["sessionId"].as_str().unwrap_or_default().to_string(),
                    cwd: item["cwd"].as_str().unwrap_or_default().to_string(),
                    title: item["title"].as_str().unwrap_or_default().to_string(),
                    updated_at: item["updatedAt"].as_str().map(str::to_string),
                });
            }
        }
        cursor = result.get("nextCursor").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
        if cursor.is_none() { break; }
    }
    let _ = child.kill().await;
    Ok(sessions)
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
