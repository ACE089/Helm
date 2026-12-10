use std::collections::{HashMap, HashSet};
use std::fmt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStderr, ChildStdin, ChildStdout};

use crate::cli_env::spawn_cli;
use crate::protocol::{
    allow_response, classify, deny_response, error_response, initialize_request, interrupt,
    set_model, set_permission_mode, spawn_args, success_response, user_message, ImageInput,
    PermissionRequest, Routed, SessionEvent, SpawnOptions, UiMode, TOOLS_NEEDING_HUMAN,
};

const STDOUT_BUFFER_BYTES: usize = 1024 * 1024;
const TERMINATE_GRACE: Duration = Duration::from_secs(2);

pub type EventSink = Arc<dyn Fn(&str, SessionEvent) + Send + Sync>;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Decision {
    pub behavior: String,
    #[serde(default)]
    pub updated_input: Option<Value>,
    #[serde(default)]
    pub updated_permissions: Option<Value>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub interrupt: bool,
}

#[derive(Debug, Clone)]
pub struct StartArgs {
    pub tab_id: String,
    pub cwd: PathBuf,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub mode: UiMode,
    pub resume_session_id: Option<String>,
    pub fork_session: bool,
    pub no_session_persistence: bool,
    pub disable_tools: bool,
    pub forward_subagent_text: bool,
    pub prompt_suggestions: bool,
    pub disable_slash_commands: bool,
    pub strict_mcp_config: bool,
    pub session_name: Option<String>,
    /// Keep `effort` even when settings.json sets `CLAUDE_CODE_EFFORT_LEVEL`.
    pub pin_effort: bool,
}

#[derive(Debug)]
pub enum SessionError {
    AlreadyRunning,
    NotRunning,
    UnknownRequest(String),
    Refused(String),
    Io(String),
}

impl fmt::Display for SessionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SessionError::AlreadyRunning => write!(f, "session already running"),
            SessionError::NotRunning => write!(f, "session is not running"),
            SessionError::UnknownRequest(id) => write!(f, "no pending permission request {id}"),
            SessionError::Refused(message) => write!(f, "{message}"),
            SessionError::Io(message) => write!(f, "{message}"),
        }
    }
}

struct TabShared {
    stdin: tokio::sync::Mutex<ChildStdin>,
    alive: AtomicBool,
    stopped_by_host: AtomicBool,
    next_request: AtomicU64,
    ui_mode: Mutex<UiMode>,
    remembered: Mutex<HashSet<String>>,
    pending: Mutex<HashMap<String, PermissionRequest>>,
}

impl TabShared {
    fn next_request_id(&self) -> String {
        format!("ctl-{}", self.next_request.fetch_add(1, Ordering::SeqCst) + 1)
    }
}

struct Tab {
    shared: Arc<TabShared>,
    pid: Option<u32>,
}

pub struct SessionManager {
    tabs: Mutex<HashMap<String, Tab>>,
    sink: EventSink,
}

impl SessionManager {
    pub fn new(sink: EventSink) -> Self {
        Self {
            tabs: Mutex::new(HashMap::new()),
            sink,
        }
    }

    pub async fn start(
        &self,
        args: StartArgs,
        env: &HashMap<String, String>,
        claude_bin: &Path,
    ) -> Result<(), SessionError> {
        let argv = spawn_args(&SpawnOptions {
            mode: Some(args.mode),
            model: args.model.as_deref(),
            effort: args.effort.as_deref(),
            resume_session_id: args.resume_session_id.as_deref(),
            fork_session: args.fork_session,
            no_session_persistence: args.no_session_persistence,
            disable_tools: args.disable_tools,
            forward_subagent_text: args.forward_subagent_text,
            prompt_suggestions: args.prompt_suggestions,
            disable_slash_commands: args.disable_slash_commands,
            strict_mcp_config: args.strict_mcp_config,
            session_name: args.session_name.as_deref(),
            pinned_effort: if args.pin_effort { args.effort.as_deref() } else { None },
        });
        let shared = {
            let mut tabs = self.tabs.lock().unwrap();
            if tabs.get(&args.tab_id).is_some_and(|tab| tab.shared.alive.load(Ordering::SeqCst)) {
                return Err(SessionError::AlreadyRunning);
            }
            tabs.remove(&args.tab_id);
            let mut child = spawn_cli(claude_bin, &argv, &args.cwd, env).map_err(|e| {
                if e.kind() == std::io::ErrorKind::PermissionDenied {
                    SessionError::Refused(e.to_string())
                } else {
                    SessionError::Io(format!("无法启动 Claude CLI：{e}"))
                }
            })?;
            let stdin = child.stdin.take().ok_or_else(|| SessionError::Io("stdin unavailable".into()))?;
            let stdout = child.stdout.take().ok_or_else(|| SessionError::Io("stdout unavailable".into()))?;
            let stderr = child.stderr.take().ok_or_else(|| SessionError::Io("stderr unavailable".into()))?;
            let shared = Arc::new(TabShared {
                stdin: tokio::sync::Mutex::new(stdin),
                alive: AtomicBool::new(true),
                stopped_by_host: AtomicBool::new(false),
                next_request: AtomicU64::new(0),
                ui_mode: Mutex::new(args.mode),
                remembered: Mutex::new(HashSet::new()),
                pending: Mutex::new(HashMap::new()),
            });
            let pid = child.id();
            let sink = guarded_sink(self.sink.clone(), shared.clone());
            tokio::spawn(read_stderr(stderr, args.tab_id.clone(), sink.clone()));
            tokio::spawn(read_stdout(child, stdout, shared.clone(), sink, args.tab_id.clone()));
            tabs.insert(args.tab_id.clone(), Tab { shared: shared.clone(), pid });
            shared
        };
        write_line(&shared, &initialize_request()).await
    }

    pub async fn send_user(
        &self,
        tab_id: &str,
        text: &str,
        images: &[ImageInput],
    ) -> Result<(), SessionError> {
        let shared = self.live(tab_id)?;
        write_line(&shared, &user_message(text, images)).await
    }

    pub async fn respond_permission(
        &self,
        tab_id: &str,
        request_id: &str,
        decision: Decision,
        remember_tool: bool,
    ) -> Result<(), SessionError> {
        let shared = self.live(tab_id)?;
        let request = shared
            .pending
            .lock()
            .unwrap()
            .remove(request_id)
            .ok_or_else(|| SessionError::UnknownRequest(request_id.to_string()))?;
        let line = if decision.behavior == "allow" {
            if remember_tool && !TOOLS_NEEDING_HUMAN.contains(&request.tool_name.as_str()) {
                shared.remembered.lock().unwrap().insert(request.tool_name.clone());
            }
            let updated = decision.updated_input.unwrap_or(request.input);
            allow_response(
                request_id,
                &updated,
                &request.tool_use_id,
                decision.updated_permissions.as_ref(),
            )
        } else {
            deny_response(
                request_id,
                decision.message.as_deref().unwrap_or("The user denied this tool use."),
                decision.interrupt,
            )
        };
        write_line(&shared, &line).await
    }

    pub async fn set_mode(&self, tab_id: &str, mode: UiMode) -> Result<(), SessionError> {
        let shared = self.live(tab_id)?;
        *shared.ui_mode.lock().unwrap() = mode;
        let id = shared.next_request_id();
        write_line(&shared, &set_permission_mode(&id, mode)).await
    }

    pub async fn set_model(&self, tab_id: &str, model: Option<&str>) -> Result<(), SessionError> {
        let shared = self.live(tab_id)?;
        let id = shared.next_request_id();
        write_line(&shared, &set_model(&id, model)).await
    }

    pub async fn interrupt(&self, tab_id: &str) -> Result<String, SessionError> {
        let shared = self.live(tab_id)?;
        let id = shared.next_request_id();
        write_line(&shared, &interrupt(&id)).await?;
        Ok(id)
    }

    pub fn stop(&self, tab_id: &str) {
        let tab = self.tabs.lock().unwrap().remove(tab_id);
        if let Some(tab) = tab {
            terminate(&tab);
        }
    }

    pub fn stop_all(&self) {
        let tabs: Vec<Tab> = self.tabs.lock().unwrap().drain().map(|(_, tab)| tab).collect();
        let pids: Vec<u32> = tabs.iter().filter_map(|tab| tab.pid).collect();
        for tab in &tabs {
            tab.shared.stopped_by_host.store(true, Ordering::SeqCst);
        }
        terminate_pids(&pids);
    }

    fn live(&self, tab_id: &str) -> Result<Arc<TabShared>, SessionError> {
        let tabs = self.tabs.lock().unwrap();
        let tab = tabs.get(tab_id).ok_or(SessionError::NotRunning)?;
        if !tab.shared.alive.load(Ordering::SeqCst) {
            return Err(SessionError::NotRunning);
        }
        Ok(tab.shared.clone())
    }
}

fn terminate(tab: &Tab) {
    tab.shared.stopped_by_host.store(true, Ordering::SeqCst);
    let Some(pid) = tab.pid else {
        return;
    };
    terminate_pid(pid);
}

pub(crate) fn terminate_pid(pid: u32) {
    signal(pid, "TERM");
    std::thread::spawn(move || {
        std::thread::sleep(TERMINATE_GRACE);
        if process_exists(pid) {
            signal(pid, "KILL");
        }
    });
}

pub(crate) fn terminate_pids(pids: &[u32]) {
    for pid in pids {
        signal(*pid, "TERM");
    }
    let deadline = Instant::now() + TERMINATE_GRACE;
    while Instant::now() < deadline && pids.iter().any(|pid| process_exists(*pid)) {
        std::thread::sleep(Duration::from_millis(50));
    }
    for pid in pids.iter().filter(|pid| process_exists(**pid)) {
        signal(*pid, "KILL");
    }
}

fn guarded_sink(sink: EventSink, shared: Arc<TabShared>) -> EventSink {
    Arc::new(move |tab_id: &str, event: SessionEvent| {
        if !shared.stopped_by_host.load(Ordering::SeqCst) {
            sink(tab_id, event);
        }
    })
}

async fn write_line(shared: &TabShared, value: &Value) -> Result<(), SessionError> {
    let mut bytes = serde_json::to_vec(value).map_err(|e| SessionError::Io(e.to_string()))?;
    bytes.push(b'\n');
    let mut stdin = shared.stdin.lock().await;
    stdin
        .write_all(&bytes)
        .await
        .map_err(|e| SessionError::Io(e.to_string()))?;
    stdin.flush().await.map_err(|e| SessionError::Io(e.to_string()))
}

async fn read_stdout(
    mut child: Child,
    stdout: ChildStdout,
    shared: Arc<TabShared>,
    sink: EventSink,
    tab_id: String,
) {
    let mut reader = BufReader::with_capacity(STDOUT_BUFFER_BYTES, stdout);
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line).await {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let text = line.trim_end();
        if text.is_empty() {
            continue;
        }
        match serde_json::from_str::<Value>(text) {
            Ok(message) => handle_message(&message, &shared, &sink, &tab_id).await,
            Err(_) => sink(&tab_id, SessionEvent::Cli { value: Value::String(text.to_string()) }),
        }
    }
    shared.alive.store(false, Ordering::SeqCst);
    let code = child.wait().await.ok().and_then(|status| status.code());
    sink(&tab_id, SessionEvent::Exit { code });
}

async fn handle_message(message: &Value, shared: &Arc<TabShared>, sink: &EventSink, tab_id: &str) {
    match classify(message) {
        Routed::ToolPermission(request) => {
            if auto_allowed(shared, &request.tool_name) {
                let line = allow_response(&request.request_id, &request.input, &request.tool_use_id, None);
                let _ = write_line(shared, &line).await;
            } else {
                shared
                    .pending
                    .lock()
                    .unwrap()
                    .insert(request.request_id.clone(), request.clone());
                sink(tab_id, SessionEvent::PermissionRequest(request));
            }
        }
        Routed::HookCallback { request_id } => {
            let _ = write_line(shared, &success_response(&request_id, json!({}))).await;
        }
        Routed::UnsupportedControl { request_id, subtype } => {
            let error = format!("Unsupported control request subtype: {subtype}");
            let _ = write_line(shared, &error_response(&request_id, &error)).await;
        }
        Routed::Cancel { request_id } => {
            shared.pending.lock().unwrap().remove(&request_id);
            sink(tab_id, SessionEvent::PermissionCancelled { request_id });
        }
        Routed::InitResponse(response) => sink(tab_id, SessionEvent::Init { response }),
        Routed::ControlError { request_id, error } => {
            sink(tab_id, SessionEvent::ControlError { request_id, error })
        }
        Routed::Cli => sink(tab_id, SessionEvent::Cli { value: message.clone() }),
    }
}

fn auto_allowed(shared: &TabShared, tool_name: &str) -> bool {
    if TOOLS_NEEDING_HUMAN.contains(&tool_name) {
        return false;
    }
    *shared.ui_mode.lock().unwrap() == UiMode::Bypass
        || shared.remembered.lock().unwrap().contains(tool_name)
}

async fn read_stderr(stderr: ChildStderr, tab_id: String, sink: EventSink) {
    let mut lines = BufReader::new(stderr).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        sink(&tab_id, SessionEvent::Stderr { line });
    }
}

pub(crate) fn signal(pid: u32, name: &str) -> bool {
    std::process::Command::new("/bin/kill")
        .arg(format!("-{name}"))
        .arg(pid.to_string())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

pub(crate) fn process_exists(pid: u32) -> bool {
    signal(pid, "0")
}
