use std::collections::{HashMap, HashSet};
use std::fmt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStderr, ChildStdin, ChildStdout};

use crate::cli_env::CliEnvironment;
use crate::external_subagent::{Bridge, Harness, History};
use crate::router::{self, RouterSession, TurnMode};
use crate::protocol::{
    allow_response, classify, deny_response, error_response, initialize_request, interrupt,
    set_fast_mode, set_model, set_permission_mode, spawn_args, success_response, user_message,
    ImageInput, CommandInfo, PermissionRequest, Routed, SessionEvent, SpawnOptions, UiMode,
    INIT_REQUEST_ID, TOOLS_NEEDING_HUMAN,
};

const STDOUT_BUFFER_BYTES: usize = 1024 * 1024;
const TERMINATE_GRACE: Duration = Duration::from_secs(2);
/// Upper bound for one stdout/stderr line. The buffer capacity above is not a
/// line cap: a harness emitting a single gigantic line (or bytes with no
/// newline) must not grow the read buffer until OOM. An oversized stdout line
/// fails the session; an oversized stderr line is reported as truncated.
pub(crate) const MAX_LINE_BYTES: usize = 8 * 1024 * 1024;

pub type EventSink = Arc<dyn Fn(&str, SessionEvent) + Send + Sync>;

pub(crate) async fn list_slash_commands(
    env: CliEnvironment<'_>, claude_bin: &Path, cwd: &Path,
) -> Result<Vec<CommandInfo>, SessionError> {
    let mut args = spawn_args(&SpawnOptions {
        no_session_persistence: true,
        ..Default::default()
    });
    args.extend(["--settings".into(), json!({"disableAllHooks":true}).to_string()]);
    let mut child = env.command(claude_bin, &args, cwd).map_err(|error| SessionError::Refused(error.to_string()))?
        .process_group(0).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn()
        .map_err(|error| SessionError::Io(format!("无法启动 Claude CLI：{error}")))?;
    let mut stdin = child.stdin.take().ok_or_else(|| SessionError::Io("stdin unavailable".into()))?;
    let stdout = child.stdout.take().ok_or_else(|| SessionError::Io("stdout unavailable".into()))?;
    let mut reader = BufReader::new(stdout);
    let result = tokio::time::timeout(Duration::from_secs(10), async {
        let request = format!("{}\n", initialize_request());
        stdin.write_all(request.as_bytes()).await.map_err(|error| SessionError::Io(error.to_string()))?;
        let mut line = Vec::new();
        loop {
            line.clear();
            match read_capped_line(&mut reader, &mut line).await {
                Ok(LineRead::Line) => {},
                Ok(LineRead::Eof) => return Err(SessionError::Io("Claude CLI 已退出".into())),
                Ok(LineRead::Oversized) => return Err(SessionError::Io("Claude 初始化响应超过单行长度限制".into())),
                Err(error) => return Err(SessionError::Io(error.to_string())),
            }
            let Ok(message) = serde_json::from_slice(&line) else { continue };
            match classify(&message) {
                Routed::InitResponse(response) => {
                    return Ok(response["commands"].as_array().into_iter().flatten()
                        .filter_map(|command| CommandInfo::from_value(command, command["argumentHint"].as_str()))
                        .collect());
                }
                Routed::ControlError { request_id, .. } if request_id.as_deref() == Some(INIT_REQUEST_ID) => {
                    return Err(SessionError::Io("Claude 初始化失败".into()));
                }
                _ => {}
            }
        }
    }).await;
    drop(stdin);
    if let Some(pid) = child.id() { terminate_group(pid); }
    let _ = child.kill().await;
    result.map_err(|_| SessionError::Io("读取 Claude 命令超时".into()))?
}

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
    pub allow_questions: bool,
    pub forward_subagent_text: bool,
    pub prompt_suggestions: bool,
    pub disable_slash_commands: bool,
    pub strict_mcp_config: bool,
    pub session_name: Option<String>,
    /// Keep `effort` even when settings.json sets `CLAUDE_CODE_EFFORT_LEVEL`.
    pub pin_effort: bool,
    /// Per-process fast mode override passed via `--settings`.
    pub fast_mode: Option<bool>,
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
    auth_generation: u64,
    router: Option<Arc<RouterSession>>,
    subagent: Option<Bridge>,
    stdin: tokio::sync::Mutex<ChildStdin>,
    alive: AtomicBool,
    stopped_by_host: AtomicBool,
    next_request: AtomicU64,
    ui_mode: Mutex<UiMode>,
    remembered: Mutex<HashSet<String>>,
    pending: Mutex<HashMap<String, PermissionRequest>>,
    task_replies: Mutex<HashMap<String, tokio::sync::oneshot::Sender<Value>>>,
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
    running_children: Arc<AtomicUsize>,
}

struct RunningClaude(Arc<AtomicUsize>);

impl Drop for RunningClaude {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

impl SessionManager {
    pub fn new(sink: EventSink) -> Self {
        Self {
            tabs: Mutex::new(HashMap::new()),
            sink,
            running_children: Arc::new(AtomicUsize::new(0)),
        }
    }

    pub async fn start(
        &self,
        args: StartArgs,
        env: &HashMap<String, String>,
        claude_bin: &Path,
    ) -> Result<(), SessionError> {
        self.start_with_router(args, CliEnvironment::Guarded(env), claude_bin, None).await
    }

    pub(crate) async fn start_with_router(
        &self,
        args: StartArgs,
        env: CliEnvironment<'_>,
        claude_bin: &Path,
        router: Option<Arc<RouterSession>>,
    ) -> Result<(), SessionError> {
        self.start_with_subagent(args, env, claude_bin, router, None, 0).await
    }

    pub(crate) async fn start_with_subagent(
        &self,
        mut args: StartArgs,
        env: CliEnvironment<'_>,
        claude_bin: &Path,
        router: Option<Arc<RouterSession>>,
        subagent: Option<(History, Option<String>)>,
        auth_generation: u64,
    ) -> Result<(), SessionError> {
        if router.is_some() {
            args.mode = UiMode::Default;
            args.disable_tools = true;
            args.allow_questions = false;
            args.fork_session = false;
            args.no_session_persistence = false;
            args.forward_subagent_text = false;
            args.prompt_suggestions = false;
            args.disable_slash_commands = true;
            args.strict_mcp_config = true;
        }
        let mut argv = spawn_args(&SpawnOptions {
            mode: Some(args.mode),
            model: args.model.as_deref(),
            effort: args.effort.as_deref(),
            resume_session_id: args.resume_session_id.as_deref(),
            fork_session: args.fork_session,
            no_session_persistence: args.no_session_persistence,
            disable_tools: args.disable_tools,
            allow_questions: args.allow_questions,
            forward_subagent_text: args.forward_subagent_text,
            prompt_suggestions: args.prompt_suggestions,
            disable_slash_commands: args.disable_slash_commands,
            strict_mcp_config: args.strict_mcp_config,
            session_name: args.session_name.as_deref(),
            pinned_effort: if args.pin_effort && router.is_none() { args.effort.as_deref() } else { None },
            fast_mode: if router.is_none() { args.fast_mode } else { None },
        });
        if let Some(router) = &router {
            // User settings supply the existing provider configuration. All project settings,
            // global MCP servers, hooks, slash commands and built-in execution tools are disabled.
            argv.extend([
                "--setting-sources".into(), "user".into(),
                "--mcp-config".into(), args.cwd.join(".mcp.json").to_string_lossy().into_owned(),
                "--system-prompt".into(), router::system_instructions(),
            ]);
            let mut settings = json!({"disableAllHooks": true, "autoMemoryEnabled": false, "env":{"ENABLE_TOOL_SEARCH":"false"}});
            if let Some(effort) = args.effort.as_ref().filter(|_| args.pin_effort) {
                settings["env"]["CLAUDE_CODE_EFFORT_LEVEL"] = json!(effort);
            }
            argv.extend(["--settings".into(), settings.to_string()]);
            if args.resume_session_id.is_none() {
                let id = crate::history::new_uuid_v4();
                router.save_native_id(&id)?;
                argv.extend(["--session-id".into(), id]);
            }
        }
        let shared = {
            let mut tabs = self.tabs.lock().unwrap();
            if tabs.get(&args.tab_id).is_some_and(|tab| tab.shared.alive.load(Ordering::SeqCst)) {
                return Err(SessionError::AlreadyRunning);
            }
            tabs.remove(&args.tab_id);
            let subagent = subagent.filter(|_| router.is_none() && !args.disable_tools
                && !args.tab_id.starts_with("btw:")).map(|(history, path)| {
                let persisted = (!args.no_session_persistence).then_some((history, Harness::Claude));
                Bridge::bind(args.tab_id.clone(), self.sink.clone(), args.mode == UiMode::Bypass, path.as_deref(), persisted)
            });
            let mut child = env.command(claude_bin, &argv, &args.cwd).and_then(|mut command| {
                Bridge::apply_for_launch(subagent.as_ref(), &mut command);
                command.process_group(0).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()
            }).map_err(|e| {
                if e.kind() == std::io::ErrorKind::PermissionDenied {
                    SessionError::Refused(e.to_string())
                } else {
                    SessionError::Io(format!("无法启动 Claude CLI：{e}"))
                }
            })?;
            let stdin = child.stdin.take().ok_or_else(|| SessionError::Io("stdin unavailable".into()))?;
            let stdout = child.stdout.take().ok_or_else(|| SessionError::Io("stdout unavailable".into()))?;
            let stderr = child.stderr.take().ok_or_else(|| SessionError::Io("stderr unavailable".into()))?;
            let pid = child.id();
            if let Some(router) = &router { router.bind_pid(pid); }
            let shared = Arc::new(TabShared {
                auth_generation,
                router,
                subagent: subagent.and_then(Result::ok),
                stdin: tokio::sync::Mutex::new(stdin),
                alive: AtomicBool::new(true),
                stopped_by_host: AtomicBool::new(false),
                next_request: AtomicU64::new(0),
                ui_mode: Mutex::new(args.mode),
                remembered: Mutex::new(HashSet::new()),
                pending: Mutex::new(HashMap::new()),
                task_replies: Mutex::new(HashMap::new()),
            });
            let sink = guarded_sink(self.sink.clone(), shared.clone());
            tokio::spawn(read_stderr(stderr, args.tab_id.clone(), sink.clone()));
            self.running_children.fetch_add(1, Ordering::SeqCst);
            let running = RunningClaude(self.running_children.clone());
            let reader = read_stdout(child, stdout, shared.clone(), sink, args.tab_id.clone());
            tokio::spawn(async move {
                let _running = running;
                reader.await;
            });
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
        self.send_user_with_router(tab_id, text, images, None).await
    }

    pub(crate) async fn send_user_with_router(
        &self, tab_id: &str, text: &str, images: &[ImageInput], mode: Option<TurnMode>,
    ) -> Result<(), SessionError> {
        let shared = self.live(tab_id)?;
        let steered = if let Some(router) = &shared.router {
            if mode.is_none() && router.has_active_turn() {
                router.steer_turn()?;
                true
            } else {
                router.begin_turn(mode.unwrap_or(TurnMode::Dispatch))?;
                false
            }
        } else {
            false
        };
        let result = write_line(&shared, &user_message(text, images)).await;
        if result.is_ok() {
            if let Some(bridge) = &shared.subagent { bridge.remember_images(images); }
        } else if let Some(router) = &shared.router {
            if steered {
                router.rollback_steer();
            } else {
                router.end_turn();
            }
        }
        result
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
        if shared.router.is_some() {
            return Err(SessionError::Refused("Router 使用固定权限".into()));
        }
        {
            let mut current = shared.ui_mode.lock().unwrap();
            *current = mode;
            if mode != UiMode::Bypass {
                if let Some(bridge) = &shared.subagent { bridge.set_bypass(false); }
            }
        }
        let id = shared.next_request_id();
        write_line(&shared, &set_permission_mode(&id, mode)).await?;
        let current = shared.ui_mode.lock().unwrap();
        if mode == UiMode::Bypass && *current == UiMode::Bypass {
            if let Some(bridge) = &shared.subagent { bridge.set_bypass(true); }
        }
        Ok(())
    }

    pub async fn set_model(&self, tab_id: &str, model: Option<&str>) -> Result<(), SessionError> {
        let shared = self.live(tab_id)?;
        let id = shared.next_request_id();
        write_line(&shared, &set_model(&id, model)).await
    }

    pub async fn set_fast_mode(&self, tab_id: &str, enabled: bool) -> Result<bool, SessionError> {
        let shared = self.live(tab_id)?;
        if shared.router.is_some() {
            return Err(SessionError::Refused("Router 不支持快速模式".into()));
        }
        let id = shared.next_request_id();
        let request = set_fast_mode(&id, enabled);
        let (tx, rx) = tokio::sync::oneshot::channel();
        shared.task_replies.lock().unwrap().insert(id.clone(), tx);
        let result = tokio::time::timeout(Duration::from_secs(5), async {
            write_line(&shared, &request).await?;
            let reply = rx.await.map_err(|_| SessionError::NotRunning)?;
            Ok(reply["subtype"] == "success")
        })
        .await;
        shared.task_replies.lock().unwrap().remove(&id);
        match result {
            Ok(inner) => inner,
            Err(_) => Ok(false),
        }
    }

    pub async fn shell_task(&self, tab_id: &str, task_id: &str, stop: bool) -> Result<Value, SessionError> {
        let shared = self.live(tab_id)?;
        if shared.router.is_some() {
            return Err(SessionError::Refused("Router 不运行后台命令".into()));
        }
        let id = shared.next_request_id();
        let subtype = if stop { "stop_task" } else { "get_task_output" };
        let request = crate::protocol::control_request(&id, json!({
            "subtype": subtype, "task_id": task_id,
        }));
        let (tx, rx) = tokio::sync::oneshot::channel();
        shared.task_replies.lock().unwrap().insert(id.clone(), tx);
        let result = tokio::time::timeout(Duration::from_secs(8), async {
            write_line(&shared, &request).await?;
            let reply = rx.await.map_err(|_| SessionError::NotRunning)?;
            if reply["subtype"] != "success" {
                return Err(SessionError::Refused(reply["error"].as_str().unwrap_or("后台命令操作失败").into()));
            }
            Ok(reply["response"].clone())
        }).await;
        shared.task_replies.lock().unwrap().remove(&id);
        result.map_err(|_| SessionError::Io("后台命令操作超时".into()))?
    }

    pub async fn interrupt(&self, tab_id: &str) -> Result<String, SessionError> {
        let shared = self.live(tab_id)?;
        if let Some(bridge) = &shared.subagent { bridge.interrupt(); }
        if let Some(router) = &shared.router { router.revoke_turn(); }
        let id = shared.next_request_id();
        write_line(&shared, &interrupt(&id)).await?;
        Ok(id)
    }

    pub fn has_running_children(&self) -> bool {
        self.running_children.load(Ordering::SeqCst) != 0
    }

    pub(crate) fn is_auth_stale(&self, tab_id: &str, current_generation: u64) -> bool {
        self.tabs
            .lock()
            .unwrap()
            .get(tab_id)
            .is_some_and(|tab| {
                tab.shared.alive.load(Ordering::SeqCst)
                    && !tab.shared.stopped_by_host.load(Ordering::SeqCst)
                    && tab.shared.auth_generation < current_generation
            })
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
            if let Some(router) = &tab.shared.router { router.close(); }
            if let Some(bridge) = &tab.shared.subagent { bridge.close(); }
            tab.shared.stopped_by_host.store(true, Ordering::SeqCst);
        }
        for pid in &pids { signal_group(*pid, libc::SIGTERM); }
        let deadline = Instant::now() + TERMINATE_GRACE;
        while Instant::now() < deadline && pids.iter().any(|pid| signal_group(*pid, 0)) {
            std::thread::sleep(Duration::from_millis(50));
        }
        for pid in pids { signal_group(pid, libc::SIGKILL); }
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
    if let Some(router) = &tab.shared.router { router.close(); }
    if let Some(bridge) = &tab.shared.subagent { bridge.close(); }
    tab.shared.stopped_by_host.store(true, Ordering::SeqCst);
    let Some(pid) = tab.pid else {
        return;
    };
    terminate_group(pid);
}

// Only Claude launches use these helpers: other harnesses may share Helm's group.
fn signal_group(pid: u32, signal: libc::c_int) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else { return false };
    pid > 0 && unsafe { libc::kill(-pid, signal) == 0 }
}

fn terminate_group(pid: u32) {
    signal_group(pid, libc::SIGTERM);
    std::thread::spawn(move || {
        std::thread::sleep(TERMINATE_GRACE);
        // Descendants can outlive the CLI, so check the group rather than its leader.
        if signal_group(pid, 0) { signal_group(pid, libc::SIGKILL); }
    });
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

/// Outcome of one capped line read.
#[derive(Debug)]
pub(crate) enum LineRead {
    /// A `\n`-terminated line (newline kept in `buf`), or a final unterminated
    /// line at EOF.
    Line,
    /// Clean EOF with an empty `buf`.
    Eof,
    /// More than `MAX_LINE_BYTES` line bytes arrived without a newline: the
    /// line is over the cap and must not be forwarded. At most
    /// `MAX_LINE_BYTES` bytes of it sit in `buf` (the growth is bounded) and
    /// the reader is left mid-line, so callers either stop reading or skip
    /// ahead with `skip_to_newline`.
    Oversized,
}

/// Reads one `\n`-terminated line into `buf` (newline included, like
/// `read_line`), buffering at most `MAX_LINE_BYTES` line bytes so a single
/// gigantic line can never grow `buf` unbounded.
pub(crate) async fn read_capped_line<R>(
    reader: &mut BufReader<R>,
    buf: &mut Vec<u8>,
) -> std::io::Result<LineRead>
where
    R: AsyncRead + Unpin,
{
    let mut total = 0;
    loop {
        let chunk = reader.fill_buf().await?;
        if chunk.is_empty() {
            return Ok(if buf.is_empty() { LineRead::Eof } else { LineRead::Line });
        }
        // Up to MAX_LINE_BYTES line bytes plus the newline itself.
        let window = (MAX_LINE_BYTES - total + 1).min(chunk.len());
        if let Some(pos) = chunk[..window].iter().position(|&b| b == b'\n') {
            let end = pos + 1;
            buf.extend_from_slice(&chunk[..end]);
            reader.consume(end);
            return Ok(LineRead::Line);
        }
        if window == MAX_LINE_BYTES - total + 1 {
            // `MAX_LINE_BYTES + 1` line bytes seen without a newline: over the cap.
            return Ok(LineRead::Oversized);
        }
        let len = chunk.len();
        buf.extend_from_slice(chunk);
        reader.consume(len);
        total += len;
    }
}

/// Discards bytes up to and including the next `\n` without buffering them.
pub(crate) async fn skip_to_newline<R>(reader: &mut BufReader<R>) -> std::io::Result<()>
where
    R: AsyncRead + Unpin,
{
    loop {
        let chunk = reader.fill_buf().await?;
        let len = chunk.len();
        if len == 0 {
            return Ok(());
        }
        match chunk.iter().position(|&b| b == b'\n') {
            Some(pos) => {
                reader.consume(pos + 1);
                return Ok(());
            }
            None => reader.consume(len),
        }
    }
}

/// Drains a stderr stream line by line with the shared byte cap. Every line is
/// handed to `emit` (newline stripped, like `lines()`); an oversized line is
/// reported once as a truncation marker and its remainder is skipped without
/// buffering — stderr never fails the session. Invalid UTF-8 or an IO error
/// ends the stream, as `lines()` did before.
pub(crate) async fn read_capped_lines<R>(mut reader: BufReader<R>, mut emit: impl FnMut(String))
where
    R: AsyncRead + Unpin,
{
    let mut buf = Vec::new();
    loop {
        buf.clear();
        match read_capped_line(&mut reader, &mut buf).await {
            Ok(LineRead::Line) => {}
            Ok(LineRead::Oversized) => {
                emit(format!(
                    "…[单行超过 {} MiB，已截断]",
                    MAX_LINE_BYTES / (1024 * 1024)
                ));
                if skip_to_newline(&mut reader).await.is_err() {
                    return;
                }
                continue;
            }
            Ok(LineRead::Eof) | Err(_) => return,
        }
        if buf.last() == Some(&b'\n') {
            buf.pop();
            if buf.last() == Some(&b'\r') {
                buf.pop();
            }
        }
        let Ok(line) = std::str::from_utf8(&buf) else {
            return;
        };
        emit(line.to_string());
    }
}

async fn read_stdout(
    mut child: Child,
    stdout: ChildStdout,
    shared: Arc<TabShared>,
    sink: EventSink,
    tab_id: String,
) {
    let mut reader = BufReader::with_capacity(STDOUT_BUFFER_BYTES, stdout);
    let mut buf: Vec<u8> = Vec::new();
    let mut tps = crate::tps::ClaudeTpsTracker::default();
    loop {
        buf.clear();
        match read_capped_line(&mut reader, &mut buf).await {
            Ok(LineRead::Line) => {}
            Ok(LineRead::Eof) | Err(_) => break,
            Ok(LineRead::Oversized) => {
                // One gigantic line means a broken CLI. This is not a host stop:
                // `stopped_by_host` stays false so both events below reach the
                // frontend, and the process is killed exactly like a host stop
                // would. The trailing Exit stays the single terminal event.
                sink(
                    &tab_id,
                    SessionEvent::ControlError {
                        request_id: None,
                        error: format!(
                            "CLI 输出单行超过 {} MiB 上限，已终止该会话进程",
                            MAX_LINE_BYTES / (1024 * 1024)
                        ),
                    },
                );
                if let Some(pid) = child.id() {
                    terminate_group(pid);
                }
                break;
            }
        }
        // `read_line` gave up on invalid UTF-8; keep that behaviour.
        let Ok(text) = std::str::from_utf8(&buf) else {
            break;
        };
        let text = text.trim_end();
        if text.is_empty() {
            continue;
        }
        match serde_json::from_str::<Value>(text) {
            Ok(message) => {
                let speed = if shared.router.is_none() {
                    tps.observe(&message, Instant::now())
                } else {
                    None
                };
                handle_message(&message, &shared, &sink, &tab_id).await;
                if let Some(sample) = speed {
                    sink(
                        &tab_id,
                        SessionEvent::TokenSpeed {
                            output_tokens: sample.output_tokens,
                            duration_ms: sample.duration_ms,
                        },
                    );
                }
            }
            Err(_) => sink(&tab_id, SessionEvent::Cli { value: Value::String(text.to_string()) }),
        }
        if shared.router.as_ref().is_some_and(|router| router.is_closed()) {
            if !shared.stopped_by_host.load(Ordering::SeqCst) {
                if let Some(pid) = child.id() { terminate_group(pid); }
            }
            break;
        }
    }
    if let Some(router) = &shared.router { router.close(); }
    if let Some(bridge) = &shared.subagent { bridge.close(); }
    shared.alive.store(false, Ordering::SeqCst);
    let code = child.wait().await.ok().and_then(|status| status.code());
    sink(&tab_id, SessionEvent::Exit { code });
}

async fn handle_message(message: &Value, shared: &Arc<TabShared>, sink: &EventSink, tab_id: &str) {
    if message["type"] == "system" && message["subtype"] == "init" {
        if let (Some(bridge), Some(id)) = (&shared.subagent, message["session_id"].as_str()) {
            bridge.bind_parent(id);
        }
    }
    if let Some(router) = &shared.router {
        if message["type"] == "user"
            && message["isReplay"] == true
            && message["parent_tool_use_id"].is_null()
            && message["isSidechain"] != true
            && message["isMeta"] != true
            && message["isCompactSummary"] != true
            && message["isVisibleInTranscriptOnly"] != true
            && message["isSynthetic"] != true
            && !matches!(
                message.pointer("/origin/kind").and_then(Value::as_str),
                Some("auto-continuation" | "task-notification")
            )
        {
            router.consume_user_message();
        }
        if message["type"] == "result" && (message["is_error"] == true
            || message["terminal_reason"].is_string() || message["num_turns"].as_u64().unwrap_or(0) > 0) {
            let force_end = message["is_error"] == true || message["terminal_reason"] == "interrupted";
            router.finish_claude_turn(force_end);
        }
        if message["type"] == "system" && message["subtype"] == "init" {
            let has_router_mcp = message["mcp_servers"].as_array().is_some_and(|servers| {
                servers.iter().any(|server| server["name"] == "helm-router"
                    && matches!(server["status"].as_str(), Some("connected" | "pending")))
                    && servers.iter().all(|server| server["name"] == "helm-router")
            });
            let only_router_tools = message["tools"].as_array().is_some_and(|tools| tools.iter().all(|tool| {
                tool.as_str().is_some_and(|name| router::claude_tool(name) || matches!(name, "EndConversation" | "WaitForMcpServers"))
            }));
            if !has_router_mcp || !only_router_tools {
                router.close();
                sink(tab_id, SessionEvent::ControlError { request_id: None,
                    error: "Claude 未应用 Router 的专用 MCP 工具配置".into() });
                return;
            }
            if let Some(id) = message["session_id"].as_str() {
                if let Err(error) = router.save_native_id(id) {
                    router.close();
                    sink(tab_id, SessionEvent::ControlError { request_id: None, error: error.to_string() });
                    return;
                }
            }
        }
    }
    if message["type"] == "control_response" {
        let reply = &message["response"];
        if let Some(id) = reply["request_id"].as_str() {
            if let Some(sender) = shared.task_replies.lock().unwrap().remove(id) {
                let _ = sender.send(reply.clone());
                return;
            }
        }
    }
    match classify(message) {
        Routed::ToolPermission(request) => {
            if let Some(router) = &shared.router {
                let line = if router.permits_tools() && router::claude_tool(&request.tool_name) {
                    allow_response(&request.request_id, &request.input, &request.tool_use_id, None)
                } else {
                    deny_response(&request.request_id, "Helm Router only permits its dispatch tools during a user request.", false)
                };
                let _ = write_line(shared, &line).await;
            } else if auto_allowed(shared, &request.tool_name) {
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
    read_capped_lines(BufReader::new(stderr), move |line| {
        sink(&tab_id, SessionEvent::Stderr { line });
    })
    .await;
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

#[cfg(test)]
mod tests {
    use super::*;
    // tokio implements AsyncRead/AsyncBufRead for the std cursor.
    use std::io::Cursor;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stopping_claude_cleans_children_even_after_the_cli_exits() {
        use std::os::unix::fs::PermissionsExt;
        for stop_all in [false, true] {
            let temp = crate::git_ops::tests::TempDir::new("process-tree");
            let script = temp.path.join("mock-cli.sh");
            std::fs::write(&script, r#"#!/bin/sh
trap 'exit 0' TERM
/bin/sh -c 'trap "" TERM; printf "{\"type\":\"child_ready\",\"pid\":%s}\n" "$$"; exec /bin/sleep 60' &
while IFS= read -r line; do :; done
wait
"#).unwrap();
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).unwrap();
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
            let manager = SessionManager::new(Arc::new(move |_, event| { let _ = tx.send(event); }));
            let env = HashMap::from([("PATH".into(), "/usr/bin:/bin".into())]);
            manager.start_with_router(StartArgs {
                tab_id: "tree".into(), cwd: temp.path.clone(), model: None, effort: None,
                mode: UiMode::Default, resume_session_id: None, fork_session: false,
                no_session_persistence: true, disable_tools: false, allow_questions: false,
                forward_subagent_text: false, prompt_suggestions: false, disable_slash_commands: false,
                strict_mcp_config: false, session_name: None, pin_effort: false, fast_mode: None,
            }, CliEnvironment::Local(&env), &script, None).await.unwrap();
            let pid = manager.tabs.lock().unwrap()["tree"].pid.unwrap();
            // Also clean up if an assertion fails, including against the old implementation.
            struct Cleanup(Option<u32>, Option<u32>);
            impl Drop for Cleanup {
                fn drop(&mut self) {
                    if let Some(pid) = self.0 {
                        signal_group(pid, libc::SIGKILL);
                        signal(pid, "KILL");
                    }
                    if let Some(pid) = self.1 { signal(pid, "KILL"); }
                }
            }
            let mut cleanup = Cleanup(Some(pid), None);
            let descendant = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    if let SessionEvent::Cli { value } = rx.recv().await.expect("mock event stream") {
                        if value["type"] == "child_ready" { break value["pid"].as_u64().unwrap() as u32; }
                    }
                }
            }).await.unwrap();
            cleanup.1 = Some(descendant);
            assert_eq!(unsafe { libc::getpgid(pid as libc::pid_t) }, pid as libc::pid_t);
            if stop_all { manager.stop_all(); } else { manager.stop("tree"); }
            tokio::time::timeout(Duration::from_secs(8), async {
                while process_exists(pid) || process_exists(descendant) || manager.has_running_children() {
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            }).await.expect("CLI and TERM-resistant descendant must both exit");
            cleanup.0 = None;
            cleanup.1 = None;
        }
    }

    #[tokio::test]
    async fn slash_commands_initialize_without_a_claude_prompt() {
        let mock = Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/mock-claude.mjs");
        let cwd = std::env::temp_dir();
        let env = HashMap::from([
            ("PATH".into(), std::env::var("PATH").unwrap_or_default()),
            ("MOCK_CLAUDE_COMMANDS_ONLY".into(), "1".into()),
        ]);
        assert!(matches!(list_slash_commands(CliEnvironment::Guarded(&env), &mock, &cwd).await, Err(SessionError::Refused(_))));
        let commands = list_slash_commands(CliEnvironment::Local(&env), &mock, &cwd).await.unwrap();
        assert_eq!(commands.iter().map(|command| command.name.as_str()).collect::<Vec<_>>(), ["clear", "compact"]);
        assert_eq!(commands[1].argument_hint.as_deref(), Some("[instructions]"));
    }

    #[tokio::test]
    async fn capped_reader_returns_lines_then_eof() {
        let mut reader = BufReader::new(Cursor::new(b"alpha\nbeta\n".to_vec()));
        let mut buf = Vec::new();
        assert!(matches!(read_capped_line(&mut reader, &mut buf).await, Ok(LineRead::Line)));
        assert_eq!(buf, b"alpha\n");
        buf.clear();
        assert!(matches!(read_capped_line(&mut reader, &mut buf).await, Ok(LineRead::Line)));
        assert_eq!(buf, b"beta\n");
        buf.clear();
        assert!(matches!(read_capped_line(&mut reader, &mut buf).await, Ok(LineRead::Eof)));
        assert!(buf.is_empty());
    }

    #[tokio::test]
    async fn capped_reader_delivers_unterminated_final_line() {
        let mut reader = BufReader::new(Cursor::new(b"tail".to_vec()));
        let mut buf = Vec::new();
        assert!(matches!(read_capped_line(&mut reader, &mut buf).await, Ok(LineRead::Line)));
        assert_eq!(buf, b"tail");
    }

    #[tokio::test]
    async fn capped_reader_allows_exactly_the_cap_but_no_more() {
        // MAX_LINE_BYTES content bytes plus the newline still pass.
        let mut data = vec![b'a'; MAX_LINE_BYTES];
        data.push(b'\n');
        let mut reader = BufReader::new(Cursor::new(data));
        let mut buf = Vec::new();
        assert!(matches!(read_capped_line(&mut reader, &mut buf).await, Ok(LineRead::Line)));
        assert_eq!(buf.len(), MAX_LINE_BYTES + 1);

        // One byte more and the line is rejected whole, nothing buffered.
        let mut data = vec![b'a'; MAX_LINE_BYTES + 1];
        data.push(b'\n');
        let mut reader = BufReader::new(Cursor::new(data));
        let mut buf = Vec::new();
        assert!(matches!(read_capped_line(&mut reader, &mut buf).await, Ok(LineRead::Oversized)));
        // Only the bounded prefix sits in the buffer; the rest was never read.
        assert_eq!(buf.len(), MAX_LINE_BYTES);
    }

    #[tokio::test]
    async fn oversized_line_can_be_skipped_and_reading_resumes() {
        let mut data = vec![b'a'; MAX_LINE_BYTES + 64];
        data.push(b'\n');
        data.extend_from_slice(b"ok\n");
        let mut reader = BufReader::new(Cursor::new(data));
        let mut buf = Vec::new();
        assert!(matches!(read_capped_line(&mut reader, &mut buf).await, Ok(LineRead::Oversized)));
        assert_eq!(buf.len(), MAX_LINE_BYTES);
        skip_to_newline(&mut reader).await.unwrap();
        buf.clear();
        assert!(matches!(read_capped_line(&mut reader, &mut buf).await, Ok(LineRead::Line)));
        assert_eq!(buf, b"ok\n");
    }

    #[tokio::test]
    async fn stderr_reader_reports_truncation_and_keeps_reading() {
        let mut data = vec![b'b'; MAX_LINE_BYTES + 16];
        data.push(b'\n');
        data.extend_from_slice(b"after\n\n");
        let lines: Arc<Mutex<Vec<String>>> = Arc::default();
        let collect = lines.clone();
        read_capped_lines(BufReader::new(Cursor::new(data)), move |line| {
            collect.lock().unwrap().push(line);
        })
        .await;
        let got = lines.lock().unwrap();
        // The trailing empty line matches what `lines()` used to emit.
        assert_eq!(got.len(), 3, "{got:?}");
        assert!(got[0].contains("已截断"), "{got:?}");
        assert_eq!(got[1], "after");
        assert_eq!(got[2], "");
    }

    #[tokio::test]
    async fn oversized_line_from_a_real_pipe_is_detected() {
        // Test-only pipe child (not a claude process): 9 MiB of 'a' without any
        // newline, streamed through a pipe so the child blocks once we stop reading.
        let mut child = tokio::process::Command::new("/bin/sh")
            .arg("-c")
            .arg("yes a | tr -d '\\n' | head -c 9437184")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let stdout = child.stdout.take().unwrap();
        let mut reader = BufReader::new(stdout);
        let mut buf = Vec::new();
        let outcome = tokio::time::timeout(
            Duration::from_secs(60),
            read_capped_line(&mut reader, &mut buf),
        )
        .await
        .expect("capped read did not finish")
        .unwrap();
        assert!(matches!(outcome, LineRead::Oversized), "{outcome:?}");
        assert!(buf.len() <= MAX_LINE_BYTES);
        drop(reader);
        let _ = child.kill().await;
    }
}
