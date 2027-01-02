use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, State};
use tokio::io::AsyncReadExt;
use tokio::sync::{Notify, OnceCell, RwLock, RwLockReadGuard};

use crate::acp::{self, AcpConfigChoice, AcpManager, AcpSessionInfo, AcpStartArgs};
use crate::antigravity_subagents::brain_root as antigravity_brain_root;
use crate::cli_env::{build_child_env, effective_claude_bin, pin_claude_root, read_login_path, require_guard_proxy, CliEnvironment};
use crate::harness::{self, AcpLaunch};
use crate::extensions::{self, ExtensionsSnapshot};
use crate::external_links::{is_web_url, needs_guarded_browser};
use crate::git_ops::{
    self, GitActionResult, GitCommitResult, GitDiffContextLines, GitDiffContextSource, GitError,
    GitFileDiff, GitSyncResult, WorkspaceGitFileStatuses, WorkspaceGitSnapshot,
};
use crate::guard::{fetch_status, GuardClient, GuardError, GuardStatus};
use crate::history::{self, LoadedSession, RewoundSession, SessionSummary};
use crate::media::{self, MediaRegistry, RegisteredMedia};
use crate::preview::{self, PreviewRegistry};
use crate::project_files::{
    self, FileMeta, ImageFile, ProjectFileError, SearchSymbolOptions, WorkspaceFileContent,
    WorkspaceFileEntry, WorkspaceFileWriteResult, WorkspaceSymbolMatch,
};
use crate::protocol::{CommandInfo, ImageInput, LoadedSubagentSession, SubagentSummary, UiMode};
use crate::provider::{
    decide_grant, guard_change, now_ms, parse_base_url, plan_apply, plan_restore, settings_change,
    validate_input, AppliedRecord, GrantDecision, GuardGrant, ParsedBaseUrl, ProfileInput,
    ProviderError, ProviderPreview, ProviderResult, ProviderRoute, ProviderState, ProviderStore,
    StoredProfile, LIST_CHAIN, LIST_DIRECT,
};
use crate::review_ledger::{
    self, TreeDiffFiles, TreeFileDiff, TreeRestoreResult,
    WorkspaceTreeCapture,
};
use crate::session::{Decision, SessionError, SessionManager, StartArgs};
use crate::router::{self, TurnMode};
use crate::worktree::{
    self, WorktreeCandidates, WorktreeCreateArgs, WorktreeCreateResult, WorktreeRemoveArgs,
    WorktreeRemoveResult, WorktreeRepoStatus,
};

const AUTH_STATUS_TIMEOUT: Duration = Duration::from_secs(15);
const CLI_VERSION_TIMEOUT: Duration = Duration::from_secs(5);
const CLIENT_NAME: &str = "claude-helm";

pub struct AppState {
    pub claude_mode_path: PathBuf,
    pub claude_mode: RwLock<Option<bool>>,
    pub claude_mode_changed: Notify,
    pub guard: GuardClient,
    pub sessions: SessionManager,
    pub acp: AcpManager,
    pub router: router::Hub,
    pub status: Mutex<Option<GuardStatus>>,
    pub login_path: OnceCell<Option<String>>,
    pub login_env: OnceCell<Option<HashMap<String, String>>>,
    pub base_env: HashMap<String, String>,
    pub projects_root: PathBuf,
    pub(crate) external_subagent_history: crate::external_subagent::History,
    pub provider: ProviderStore,
    pub provider_lock: tokio::sync::Mutex<()>,
    pub(crate) updating_harnesses: Mutex<HashSet<String>>,
    pub(crate) auth_tracker: Arc<crate::auth_watch::AuthTracker>,
    pub(crate) media: Mutex<MediaRegistry>,
    pub(crate) preview: Mutex<PreviewRegistry>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandError {
    pub code: String,
    pub message: String,
}

impl CommandError {
    pub(crate) fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
        }
    }
}

impl From<GuardError> for CommandError {
    fn from(error: GuardError) -> Self {
        match error {
            GuardError::Unreachable(message) => CommandError::new("guard_unreachable", message),
            GuardError::GateClosed(reason) => CommandError::new(
                "gate_closed",
                format!("守卫闸门未开放（{reason}），已阻止启动。"),
            ),
            GuardError::Rejected(message) => CommandError::new("guard_rejected", message),
        }
    }
}

impl From<SessionError> for CommandError {
    fn from(error: SessionError) -> Self {
        let code = match error {
            SessionError::AlreadyRunning => "already_running",
            SessionError::NotRunning => "not_running",
            SessionError::UnknownRequest(_) => "unknown_request",
            SessionError::Refused(_) => "guard_rejected",
            SessionError::Io(_) => "io",
        };
        CommandError::new(code, error.to_string())
    }
}

impl From<ProviderError> for CommandError {
    fn from(error: ProviderError) -> Self {
        CommandError::new(error.code, error.message)
    }
}

impl From<GitError> for CommandError {
    fn from(error: GitError) -> Self {
        CommandError::new(error.code, error.message)
    }
}

impl From<ProjectFileError> for CommandError {
    fn from(error: ProjectFileError) -> Self {
        CommandError::new(error.code, error.message)
    }
}

fn io_error(error: impl std::fmt::Display) -> CommandError {
    CommandError::new("io", error.to_string())
}

fn ensure_launchable(state: &AppState) -> Result<(), CommandError> {
    let status = state.status.lock().unwrap().clone();
    match status {
        Some(status) if status.can_launch => Ok(()),
        Some(status) if status.reachable => {
            let reason = status.reason.unwrap_or_default();
            Err(match status.gate_code.as_deref() {
                Some("cli_missing") => CommandError::new("claude_not_found", reason),
                Some("proxy_incomplete") => CommandError::new("guard_rejected", reason),
                Some("manual_paused") => CommandError::new("gate_closed", reason),
                _ => CommandError::new("gate_closed", format!("Guard 闸门关闭，消息不会发出 · {reason}")),
            })
        }
        Some(status) => Err(CommandError::new(
            "guard_unreachable",
            status.reason.unwrap_or_else(|| "ClaudeGuard 未运行".into()),
        )),
        None => Err(CommandError::new("guard_unreachable", "正在检查 ClaudeGuard 状态，请稍后再试")),
    }
}

async fn cached_login_env(state: &AppState) -> Option<&HashMap<String, String>> {
    let shell = harness::login_shell(&state.base_env);
    state.login_env.get_or_init(|| harness::read_login_env(shell)).await.as_ref()
}

pub(crate) async fn prewarm_login_env(state: &AppState) {
    let shell = harness::login_shell(&state.base_env);
    // Leave the cell uninitialized on transient failure so a real launch can retry.
    let _ = state.login_env.get_or_try_init(|| async {
        harness::read_login_env(shell).await.map(Some).ok_or(())
    }).await;
}

async fn cached_login_path(state: &AppState) -> Option<String> {
    state.login_path.get_or_init(|| async {
        if let Some(path) = harness::login_path(cached_login_env(state).await) {
            return Some(path.to_owned());
        }
        read_login_path(harness::login_shell(&state.base_env)).await
    }).await.clone()
}

async fn child_env(state: &AppState, payload_env: &crate::cli_env::GuardCliEnv) -> HashMap<String, String> {
    let login_path = cached_login_path(state).await;
    let mut env = build_child_env(&state.base_env, login_path.as_deref(), payload_env);
    pin_claude_root(&mut env, &crate::claude_root(), &default_claude_root(), Some(payload_env));
    env
}

fn default_claude_root() -> PathBuf {
    dirs::home_dir().unwrap_or_default().join(".claude")
}

fn claude_root_from_state(state: &AppState) -> PathBuf {
    state
        .projects_root
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(crate::claude_root)
}

fn emit_auth_changed(app: &AppHandle, harness: &str, generation: u64) {
    let _ = app.emit(
        "harness-auth-changed",
        serde_json::json!({ "harness": harness, "generation": generation }),
    );
}

pub(crate) fn poll_disk_auth_for(state: &AppState, app: &AppHandle, harness: &str) -> bool {
    let claude_root = claude_root_from_state(state);
    if let Some(generation) = state
        .auth_tracker
        .poll_disk_for(harness, &state.base_env, &claude_root)
    {
        emit_auth_changed(app, harness, generation);
        return true;
    }
    false
}

pub(crate) fn poll_all_disk_auth(state: &AppState, app: &AppHandle) {
    let claude_root = claude_root_from_state(state);
    for (harness, generation) in state
        .auth_tracker
        .poll_all_disk(&state.base_env, &claude_root)
    {
        emit_auth_changed(app, harness, generation);
    }
}

async fn verify_antigravity_account_hash(launch: &AcpLaunch) -> Option<String> {
    let cwd = dirs::home_dir()
        .filter(|path| path.is_dir())
        .unwrap_or_else(|| PathBuf::from("/tmp"));
    let output = tokio::time::timeout(
        Duration::from_secs(6),
        tokio::process::Command::new(&launch.bin)
            .args(["login", "--status"])
            .current_dir(cwd)
            .env_clear()
            .envs(&launch.env)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let trimmed = stdout.trim();
    if output.status.success() && !trimmed.is_empty() {
        return Some(crate::auth_watch::hash_identity("agy:login_status", trimmed));
    }
    let combined = format!("{stdout}\n{stderr}").to_ascii_lowercase();
    if !output.status.success()
        && !combined.contains("unknown flag")
        && !combined.contains("flag provided but not defined")
        && (combined.contains("not signed in")
            || combined.contains("not logged in")
            || combined.contains("unauthenticated")
            || combined.contains("no credentials"))
    {
        return Some(crate::auth_watch::hash_identity(
            "agy:login_status",
            "signed_out",
        ));
    }
    None
}

async fn verify_claude_account_hash(state: &AppState) -> Option<String> {
    let mode = claude_mode(state).await.ok()?;
    let guarded = *mode == Some(true);
    if guarded && ensure_launchable(state).is_err() {
        return None;
    }
    let launch = prepare_claude(state, guarded, None).await.ok()?;
    let args = vec!["auth".to_string(), "status".to_string()];
    let mut command = launch.command(&args, &cli_working_dir("")).ok()?;
    let output = tokio::time::timeout(
        Duration::from_secs(8),
        command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    let parsed: Value = serde_json::from_slice(&output.stdout).ok()?;
    let mut parts = Vec::new();
    if let Some(logged_in) = parsed["loggedIn"].as_bool() {
        parts.push(format!("in={logged_in}"));
    }
    for key in ["authMethod", "apiProvider", "email", "orgId", "accountUuid"] {
        if let Some(val) = parsed[key].as_str() {
            parts.push(format!("{key}={val}"));
        }
    }
    if parts.is_empty() {
        return None;
    }
    Some(crate::auth_watch::hash_identity(
        "claude:auth_status",
        &parts.join("|"),
    ))
}

// An absent preference waits for the webview's one-time upgrade check. An
// unreadable or malformed preference keeps the previous protected behavior.
pub(crate) fn read_claude_mode(path: &Path) -> Option<bool> {
    match std::fs::read(path) {
        Ok(bytes) => Some(serde_json::from_slice(&bytes).unwrap_or(true)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => Some(true),
    }
}

fn persist_claude_mode(path: &Path, enabled: bool) -> Result<(), CommandError> {
    crate::atomic_file::write_file_atomic(path, if enabled { b"true" } else { b"false" }, None)
        .map_err(io_error)
}

#[tauri::command]
pub async fn init_claude_mode(state: State<'_, AppState>, existing_install: bool) -> Result<bool, CommandError> {
    initialize_claude_mode(&state, existing_install).await
}

async fn initialize_claude_mode(state: &AppState, existing_install: bool) -> Result<bool, CommandError> {
    let mut mode = state.claude_mode.write().await;
    if let Some(enabled) = *mode {
        return Ok(enabled);
    }
    let enabled = existing_install || state.provider.data_dir.exists()
        || state.claude_mode_path.with_file_name("router-workspaces.json").exists();
    persist_claude_mode(&state.claude_mode_path, enabled)?;
    *mode = Some(enabled);
    state.claude_mode_changed.notify_one();
    Ok(enabled)
}

#[tauri::command]
pub async fn set_claude_guard_enabled(state: State<'_, AppState>, enabled: bool) -> Result<(), CommandError> {
    change_claude_mode(&state, enabled).await
}

async fn change_claude_mode(state: &AppState, enabled: bool) -> Result<(), CommandError> {
    let mut mode = state.claude_mode.write().await;
    if *mode == Some(enabled) {
        return Ok(());
    }
    if state.sessions.has_running_children() {
        return Err(CommandError::new("claude_busy", "请关闭仍在运行的 Claude 会话，再切换接入方式"));
    }
    persist_claude_mode(&state.claude_mode_path, enabled)?;
    *state.status.lock().unwrap() = None;
    *mode = Some(enabled);
    state.claude_mode_changed.notify_one();
    Ok(())
}

pub(crate) async fn claude_mode(state: &AppState) -> Result<RwLockReadGuard<'_, Option<bool>>, CommandError> {
    let mode = state.claude_mode.read().await;
    if mode.is_none() {
        return Err(CommandError::new("claude_initializing", "正在初始化 Claude 运行环境"));
    }
    Ok(mode)
}

fn require_guard(mode: &Option<bool>) -> Result<(), CommandError> {
    if *mode == Some(true) {
        Ok(())
    } else {
        Err(CommandError::new("guard_disabled", "ClaudeGuard 接入已关闭"))
    }
}

async fn update_guard_status(state: &AppState) -> GuardStatus {
    let status = fetch_status(&state.guard).await;
    *state.status.lock().unwrap() = Some(status.clone());
    status
}

pub(crate) async fn poll_guard(state: &AppState, app: &AppHandle, last: &Option<GuardStatus>) -> Option<GuardStatus> {
    let mode = state.claude_mode.read().await;
    require_guard(&mode).ok()?;
    let status = update_guard_status(state).await;
    if last.as_ref() != Some(&status) {
        let _ = app.emit("guard-status", &status);
    }
    Some(status)
}

#[tauri::command]
pub async fn guard_status(state: State<'_, AppState>) -> Result<GuardStatus, CommandError> {
    let mode = claude_mode(&state).await?;
    require_guard(&mode)?;
    Ok(update_guard_status(&state).await)
}

#[tauri::command]
pub async fn open_guard_app(state: State<'_, AppState>) -> Result<(), CommandError> {
    let mode = claude_mode(&state).await?;
    require_guard(&mode)?;
    let status = std::process::Command::new("/usr/bin/open")
        .args(["-b", "local.claudeguard.desktop"])
        .status()
        .map_err(io_error)?;
    if status.success() {
        Ok(())
    } else {
        Err(CommandError::new("io", "无法打开 ClaudeGuard，请确认已安装"))
    }
}

pub(crate) struct ClaudeLaunch {
    pub(crate) bin: PathBuf,
    pub(crate) env: HashMap<String, String>,
    guarded: bool,
    supports_login_config_dir: bool,
}

impl ClaudeLaunch {
    fn environment(&self) -> CliEnvironment<'_> {
        if self.guarded { CliEnvironment::Guarded(&self.env) } else { CliEnvironment::Local(&self.env) }
    }

    pub(crate) fn command(&self, args: &[String], cwd: &Path) -> Result<tokio::process::Command, CommandError> {
        self.environment().command(&self.bin, args, cwd).map_err(|error| {
            if self.guarded { CommandError::new("guard_rejected", error.to_string()) } else { io_error(error) }
        })
    }
}

pub(crate) async fn local_claude_launch(state: &AppState) -> Result<ClaudeLaunch, CommandError> {
    let login = cached_login_env(state).await;
    let mut env = harness::user_env(&state.base_env, login);
    pin_claude_root(&mut env, &crate::claude_root(), &default_claude_root(), None);
    let configured = effective_claude_bin("");
    let bin = if configured.is_empty() {
        std::env::split_paths(env.get("PATH").map(String::as_str).unwrap_or_default())
            .filter(|dir| dir.is_absolute())
            .map(|dir| dir.join("claude"))
            .find(|path| is_executable(path))
    } else {
        let path = PathBuf::from(configured);
        (path.is_absolute() && is_executable(&path)).then_some(path)
    }.ok_or_else(|| CommandError::new("claude_not_found", "未检测到 Claude Code CLI，请先安装 claude"))?;
    Ok(ClaudeLaunch { bin, env, guarded: false, supports_login_config_dir: false })
}

fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    path.metadata().is_ok_and(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
}

pub(crate) async fn prepare_claude(
    state: &AppState,
    guarded: bool,
    session: Option<(&str, Option<&str>)>,
) -> Result<ClaudeLaunch, CommandError> {
    if !guarded {
        return local_claude_launch(state).await;
    }
    let payload = match session {
        Some((cwd, resume)) => state.guard.register_session(CLIENT_NAME, cwd, resume).await?,
        None => state.guard.cli_env().await?,
    };
    *state.status.lock().unwrap() = Some(GuardStatus::from_payload(&payload));
    if !payload.gate.open {
        return Err(GuardError::GateClosed(payload.gate.reason).into());
    }
    if payload.manual_paused {
        return Err(GuardError::GateClosed("ClaudeGuard 已手动暂停外网".into()).into());
    }
    let reported = payload.claude_bin.filter(|bin| !bin.trim().is_empty()).ok_or_else(|| {
        CommandError::new("claude_not_found", "未检测到 Claude Code CLI，请先安装 claude")
    })?;
    let env = child_env(state, &payload.cli).await;
    if crate::claude_root() != default_claude_root() && !env.contains_key("CLAUDE_CONFIG_DIR") {
        return Err(CommandError::new("guard_rejected", "ClaudeGuard 不允许自定义配置目录，请检查两端配置"));
    }
    require_guard_proxy(&env).map_err(|error| CommandError::new("guard_rejected", error.to_string()))?;
    if session.is_some() {
        reconcile_provider_guard(state).await?;
    }
    Ok(ClaudeLaunch {
        bin: PathBuf::from(effective_claude_bin(&reported)),
        env,
        guarded: true,
        supports_login_config_dir: payload.supports_login_config_dir,
    })
}

#[tauri::command]
pub async fn local_claude_bin(state: State<'_, AppState>) -> Result<Option<String>, CommandError> {
    let mode = claude_mode(&state).await?;
    if *mode == Some(true) {
        return Ok(None);
    }
    match local_claude_launch(&state).await {
        Ok(launch) => Ok(Some(launch.bin.to_string_lossy().into_owned())),
        Err(error) if error.code == "claude_not_found" => Ok(None),
        Err(error) => Err(error),
    }
}

#[tauri::command]
pub async fn claude_login_terminal(state: State<'_, AppState>, cwd: String) -> Result<(), CommandError> {
    let mode = claude_mode(&state).await?;
    let launch = prepare_claude(&state, *mode == Some(true), None).await?;
    if launch.guarded {
        let config_dir = launch.env.get("CLAUDE_CONFIG_DIR").map(String::as_str);
        return state
            .guard
            .launch_terminal(&cwd, config_dir, launch.supports_login_config_dir)
            .await
            .map_err(CommandError::from);
    }
    let cwd = cli_working_dir(&cwd);
    // Terminal opens a one-shot command in the user's shell environment.
    let path = std::env::temp_dir().join(format!("helm-claude-login-{}.command", history::new_uuid_v4()));
    let quote = |value: &Path| quote_shell_word(&value.to_string_lossy());
    let root = crate::claude_root();
    let root_line = if root == default_claude_root() {
        "unset CLAUDE_CONFIG_DIR".to_string()
    } else {
        format!("export CLAUDE_CONFIG_DIR={}", quote(&root))
    };
    let script = format!(
        "#!/bin/sh\n/bin/rm -f -- \"$0\"\n{}\ncd {} && exec {} auth login\n",
        root_line, quote(&cwd), quote(&launch.bin),
    );
    crate::atomic_file::write_file_atomic(&path, script.as_bytes(), Some(0o700)).map_err(io_error)?;
    let result = tokio::process::Command::new("/usr/bin/open")
        .args(["-a", "Terminal"])
        .arg(&path)
        .status()
        .await;
    if result.is_ok_and(|status| status.success()) {
        Ok(())
    } else {
        let _ = std::fs::remove_file(path);
        Err(CommandError::new("io", "无法在终端中启动 Claude 登录"))
    }
}

fn quote_shell_word(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

pub(crate) fn cli_working_dir(cwd: &str) -> PathBuf {
    std::fs::canonicalize(cwd).ok().filter(|path| path.is_dir())
        .or_else(|| dirs::home_dir().filter(|path| path.is_dir()))
        .unwrap_or_else(|| PathBuf::from("/tmp"))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthStatus {
    pub logged_in: bool,
    pub auth_method: Option<String>,
}

#[tauri::command]
pub async fn cli_auth_status(state: State<'_, AppState>, cwd: String) -> Result<AuthStatus, CommandError> {
    let mode = claude_mode(&state).await?;
    let launch = prepare_claude(&state, *mode == Some(true), None).await?;
    let args = ["auth".to_string(), "status".to_string()];
    let mut command = launch.command(&args, &cli_working_dir(&cwd))?;
    let output = tokio::time::timeout(AUTH_STATUS_TIMEOUT, command.stdin(Stdio::null()).output())
        .await
        .map_err(|_| CommandError::new("io", "claude auth status 超时"))?
        .map_err(io_error)?;
    let value: Value = serde_json::from_slice(&output.stdout)
        .map_err(|_| CommandError::new("io", "无法解析 claude auth status 的输出"))?;
    Ok(AuthStatus {
        logged_in: value.get("loggedIn").and_then(Value::as_bool).unwrap_or(false),
        auth_method: value.get("authMethod").and_then(Value::as_str).map(String::from),
    })
}

#[tauri::command]
pub async fn cli_version(
    state: State<'_, AppState>,
    cwd: String,
) -> Result<Option<String>, CommandError> {
    let mode = claude_mode(&state).await?;
    let Ok(launch) = prepare_claude(&state, *mode == Some(true), None).await else {
        return Ok(None);
    };
    let args = ["--version".to_string()];
    let Ok(mut command) = launch.command(&args, &cli_working_dir(&cwd)) else {
        return Ok(None);
    };
    let Ok(Ok(output)) = tokio::time::timeout(CLI_VERSION_TIMEOUT, command.stdin(Stdio::null()).output()).await else {
        return Ok(None);
    };
    if !output.status.success() {
        return Ok(None);
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    Ok((!text.is_empty()).then_some(text))
}

fn router_error(error: String) -> CommandError {
    CommandError::new("router_unavailable", error)
}

#[tauri::command]
pub fn router_workspace_default() -> Result<String, CommandError> {
    dirs::home_dir().map(|directory| directory.to_string_lossy().into_owned())
        .ok_or_else(|| CommandError::new("router_workspace", "无法确定个人主目录"))
}

#[tauri::command]
pub async fn router_workspace_setup(
    state: State<'_, AppState>, parent: String, name: Option<String>, existing: bool, protected_paths: Vec<PathBuf>,
) -> Result<String, CommandError> {
    let workspaces = state.router.workspaces.clone();
    tokio::task::spawn_blocking(move || workspaces.setup(Path::new(&parent), name.as_deref(), existing, protected_paths))
        .await.map_err(io_error)?
        .map(|directory| directory.to_string_lossy().into_owned())
        .map_err(|error| CommandError::new("router_workspace", error))
}

#[tauri::command]
pub async fn router_workspace_validate(
    state: State<'_, AppState>, path: String, protected_paths: Vec<PathBuf>, apply: bool,
) -> Result<router::workspace::WorkspaceCheck, CommandError> {
    let workspaces = state.router.workspaces.clone();
    tokio::task::spawn_blocking(move || workspaces.check_config(Path::new(&path), &protected_paths, apply))
        .await.map_err(io_error)?
        .map_err(|error| CommandError::new("router_workspace", error))
}

#[tauri::command]
pub async fn router_memory(
    state: State<'_, AppState>, path: String, protected_paths: Vec<PathBuf>,
    file: Option<String>, text: Option<String>, expected: Option<String>,
) -> Result<Value, CommandError> {
    let workspaces = state.router.workspaces.clone();
    tokio::task::spawn_blocking(move || {
        let root = workspaces.validate(Path::new(&path), &protected_paths)?;
        router::memory::run(&root, file.as_deref(), text.as_deref(), expected.as_deref())
    })
        .await.map_err(io_error)?
        .map_err(|error| CommandError::new("router_memory", error))
}

#[tauri::command]
pub fn router_reply(
    state: State<'_, AppState>, tab_id: String, request_id: String, result: Value, is_error: bool,
) -> Result<(), CommandError> {
    state.router.reply(&tab_id, &request_id, router::Reply { result, is_error }).map_err(router_error)
}

#[tauri::command]
pub async fn router_search_history(
    state: State<'_, AppState>, query: String, sessions: Vec<router::search::Target>, recent: Option<bool>, full_text: Option<bool>, request_id: Option<String>,
) -> Result<router::search::ResultSet, CommandError> {
    let full_text = full_text.unwrap_or(false);
    let mut job = if full_text {
        request_id.map(router::search::SearchJob::begin).transpose()
            .map_err(|error| CommandError::new("session_search", error))?
    } else { None };
    let cancel_token = job.as_ref().map(router::search::SearchJob::cancel_token);
    let search = async {
        let recent = recent.unwrap_or(false) && query.trim().is_empty();
        let limit = if recent { router::search::MAX_RECENT_SESSIONS } else { router::search::MAX_SESSIONS };
        let mut claude = Vec::new();
        let mut codex = Vec::new();
        let mut antigravity = Vec::new();
        let mut result = if full_text { router::search::ResultSet::full_text() } else { router::search::ResultSet::default() };
        let mut seen = std::collections::HashSet::new();
        for session in sessions {
            if !seen.insert(session.session_id.clone()) { continue; }
            let cwd = session.path.as_deref().map(Path::new).unwrap_or(Path::new(""));
            if seen.len() > limit || query.len() > 2_048
                || (recent && session.native_id.as_deref().unwrap_or_default().is_empty())
                || state.router.workspaces.is_router(cwd, &session.harness, session.native_id.as_deref()) {
                result.unavailable.push(session.session_id);
            } else {
                match session.harness.as_str() {
                    "claude" => claude.push(session),
                    "codex" => codex.push(session),
                    "antigravity" if full_text && !recent => antigravity.push(session),
                    _ => result.unavailable.push(session.session_id),
                }
            }
        }
        let root = state.projects_root.clone();
        let brain = antigravity_brain_root();
        let claude_query = query.clone();
        let local_cancel = cancel_token.clone();
        let claude_results = tokio::task::spawn_blocking(move || {
            let mut local = if recent {
                router::search::recent_claude(&root, claude)
            } else if full_text {
                router::search::claude_full_text(&root, &claude_query, claude, local_cancel.as_ref())
            } else {
                router::search::claude(&root, &claude_query, claude)
            };
            for target in antigravity {
                if local_cancel.as_ref().is_some_and(|flag| *flag.borrow()) {
                    break;
                }
                let mut matcher = router::search::Matcher::new(&claude_query, &target.session_id);
                let covered = brain.as_ref().is_some_and(|root| {
                    crate::antigravity_subagents::search_history_with_cancel(
                        root,
                        target.native_id.as_deref().unwrap_or_default(),
                        &mut matcher,
                        local_cancel.as_ref(),
                    )
                });
                if local_cancel.as_ref().is_some_and(|flag| *flag.borrow()) {
                    break;
                }
                local.collect(target.session_id, covered, matcher.finish());
            }
            local
        });
        if !codex.is_empty() {
            if let Ok(launch) = acp_launch(&state, "codex").await {
                result.merge(if recent {
                    acp::codex::recent_history(&launch, codex).await
                } else if full_text {
                    acp::codex::search_history_full_text(&launch, &query, codex).await
                } else {
                    acp::codex::search_history(&launch, &query, codex).await
                });
            } else {
                result.unavailable.extend(codex.into_iter().map(|target| target.session_id));
            }
        }
        result.merge(claude_results.await.map_err(io_error)?);
        Ok(result)
    };
    if let Some(job) = job.as_mut() {
        job.run(search).await.unwrap_or_else(|| Ok(router::search::ResultSet::default()))
    } else { search.await }
}

#[tauri::command]
pub async fn cancel_session_history_search(request_id: String) -> Result<(), CommandError> {
    router::search::cancel_search(request_id).map_err(|error| CommandError::new("session_search", error))
}

async fn reserve_router(
    state: &AppState, tab_id: &str, harness: &'static str, cwd: &Path, resume: Option<&str>, router: bool,
) -> Result<Option<std::sync::Arc<router::RouterSession>>, CommandError> {
    if router {
        state.router.reserve(tab_id, harness, cwd, resume).await.map(Some).map_err(router_error)
    } else {
        if router::reserved_tab(tab_id) {
            return Err(router_error("Router 标签必须通过专用会话启动".into()));
        }
        state.router.workspaces.check_worker(cwd, harness, resume).map_err(router_error)?;
        Ok(None)
    }
}

#[tauri::command]
pub async fn list_slash_commands(state: State<'_, AppState>, harness: String, cwd: String) -> Result<Vec<CommandInfo>, CommandError> {
    let cwd = Path::new(&cwd);
    if !cwd.is_dir() {
        return Err(CommandError::new("bad_request", "工作目录不存在"));
    }
    let commands = match harness.as_str() {
        "claude" => {
            let mode = claude_mode(&state).await?;
            let launch = prepare_claude(&state, *mode == Some(true), None).await?;
            crate::session::list_slash_commands(launch.environment(), &launch.bin, cwd).await
        }
        "codex" => {
            let launch = acp_launch(&state, &harness).await?;
            acp::codex::list_slash_commands(&launch, cwd).await
        }
        "antigravity" => {
            let launch = acp_launch(&state, &harness).await?;
            acp::list_slash_commands(&launch, cwd).await
        }
        _ => return Err(CommandError::new("bad_request", "此运行环境不支持预加载命令")),
    };
    commands.map_err(CommandError::from)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn start_session(
    app: AppHandle,
    state: State<'_, AppState>,
    tab_id: String,
    cwd: String,
    model: Option<String>,
    effort: Option<String>,
    mode: UiMode,
    resume_session_id: Option<String>,
    fork_session: Option<bool>,
    no_session_persistence: Option<bool>,
    disable_tools: Option<bool>,
    allow_questions: Option<bool>,
    forward_subagent_text: Option<bool>,
    prompt_suggestions: Option<bool>,
    disable_slash_commands: Option<bool>,
    strict_mcp_config: Option<bool>,
    session_name: Option<String>,
    pin_effort: Option<bool>,
    fast_mode: Option<bool>,
    router: Option<bool>,
) -> Result<(), CommandError> {
    if !Path::new(&cwd).is_dir() {
        return Err(CommandError::new("bad_request", format!("工作目录不存在：{cwd}")));
    }
    let integration = claude_mode(&state).await?;
    let routing = reserve_router(&state, &tab_id, "claude", Path::new(&cwd), resume_session_id.as_deref(), router.unwrap_or(false)).await?;
    let want_runner = routing.is_none()
        && !disable_tools.unwrap_or(false)
        && !tab_id.starts_with("btw:");
    let (launch, enable_runner) = tokio::join!(
        prepare_claude(&state, *integration == Some(true), Some((&cwd, resume_session_id.as_deref()))),
        async {
            want_runner
                && crate::antigravity_skill::managed(crate::external_subagent::Harness::Claude).await
        }
    );
    let launch = launch?;
    poll_disk_auth_for(&state, &app, "claude");
    let auth_gen = state.auth_tracker.generation("claude");
    let user_path = if launch.guarded {
        state.login_path.get().and_then(|path| path.clone()).or_else(|| state.base_env.get("PATH").cloned())
    } else {
        launch.env.get("PATH").cloned()
    };
    state
        .sessions
        .start_with_subagent(
            StartArgs {
                tab_id,
                cwd: PathBuf::from(cwd),
                model,
                effort,
                mode,
                resume_session_id,
                fork_session: fork_session.unwrap_or(false),
                no_session_persistence: no_session_persistence.unwrap_or(false),
                disable_tools: disable_tools.unwrap_or(false),
                allow_questions: allow_questions.unwrap_or(false),
                forward_subagent_text: forward_subagent_text.unwrap_or(false),
                prompt_suggestions: prompt_suggestions.unwrap_or(false),
                disable_slash_commands: disable_slash_commands.unwrap_or(false),
                strict_mcp_config: strict_mcp_config.unwrap_or(false),
                session_name,
                pin_effort: pin_effort.unwrap_or(false),
                fast_mode,
            },
            launch.environment(),
            &launch.bin,
            routing,
            enable_runner.then(|| (state.external_subagent_history.clone(), user_path)),
            auth_gen,
        )
        .await
        .map_err(CommandError::from)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImagePayload {
    pub media_type: String,
    pub data: String,
    #[serde(default)]
    pub label: Option<String>,
}

#[tauri::command]
pub async fn send_user_message(
    app: AppHandle,
    state: State<'_, AppState>,
    tab_id: String,
    text: String,
    images: Vec<ImagePayload>,
    router_mode: Option<TurnMode>,
) -> Result<(), CommandError> {
    let mode = claude_mode(&state).await?;
    if *mode == Some(true) {
        ensure_launchable(&state)?;
    }
    poll_disk_auth_for(&state, &app, "claude");
    if state
        .sessions
        .is_auth_stale(&tab_id, state.auth_tracker.generation("claude"))
    {
        return Err(CommandError::new(
            "auth_stale",
            "检测到账号已切换，正在重新连接会话",
        ));
    }
    let images: Vec<ImageInput> = images
        .into_iter()
        .map(|image| ImageInput {
            media_type: image.media_type,
            data: image.data,
            label: image.label,
        })
        .collect();
    state.sessions.send_user_with_router(&tab_id, &text, &images, router_mode).await.map_err(CommandError::from)
}

#[tauri::command]
pub async fn respond_permission(
    state: State<'_, AppState>,
    tab_id: String,
    request_id: String,
    decision: Decision,
    remember_tool: bool,
) -> Result<(), CommandError> {
    state
        .sessions
        .respond_permission(&tab_id, &request_id, decision, remember_tool)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn set_permission_mode(state: State<'_, AppState>, tab_id: String, mode: UiMode) -> Result<(), CommandError> {
    state.sessions.set_mode(&tab_id, mode).await.map_err(CommandError::from)
}

#[tauri::command]
pub async fn set_model(state: State<'_, AppState>, tab_id: String, model: Option<String>) -> Result<(), CommandError> {
    state
        .sessions
        .set_model(&tab_id, model.as_deref())
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn set_fast_mode(state: State<'_, AppState>, tab_id: String, enabled: bool) -> Result<bool, CommandError> {
    state
        .sessions
        .set_fast_mode(&tab_id, enabled)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn read_task_output(path: String, task_id: String) -> Result<Value, CommandError> {
    tokio::task::spawn_blocking(move || crate::task_output::read(std::path::Path::new(&path), &task_id))
        .await
        .map_err(|error| CommandError::new("task_output", error.to_string()))?
        .map_err(|error| CommandError::new("task_output", error))
}

#[tauri::command]
pub async fn shell_task(
    state: State<'_, AppState>, tab_id: String, task_id: String, stop: bool,
) -> Result<Value, CommandError> {
    state.sessions.shell_task(&tab_id, &task_id, stop).await.map_err(CommandError::from)
}

#[tauri::command]
pub async fn interrupt(state: State<'_, AppState>, tab_id: String) -> Result<String, CommandError> {
    state.sessions.interrupt(&tab_id).await.map_err(CommandError::from)
}

#[tauri::command]
pub fn stop_session(state: State<'_, AppState>, tab_id: String) {
    state.sessions.stop(&tab_id);
    state.acp.stop(&tab_id);
}

#[tauri::command]
pub async fn acp_stop_wait(state: State<'_, AppState>, tab_id: String) -> Result<bool, CommandError> {
    state.sessions.stop(&tab_id);
    Ok(state.acp.stop_and_wait(&tab_id, Duration::from_secs(3)).await)
}

pub(crate) async fn acp_launch(state: &AppState, id: &str) -> Result<AcpLaunch, CommandError> {
    let plugin = crate::plugins::is_plugin(id);
    let spec = harness::acp_harness(id);
    if !plugin && spec.is_none() {
        return Err(CommandError::new("bad_request", "未知的运行环境"));
    }
    let login = cached_login_env(state).await;
    let mut env = harness::user_env(&state.base_env, login);
    if plugin {
        return crate::plugins::launch(state, id, env)
            .map_err(|message| CommandError::new("plugin_unavailable", message));
    }
    env.remove(acp::PLUGIN_ID_ENV);
    let spec = spec.ok_or_else(|| CommandError::new("bad_request", "未知的运行环境"))?;
    #[cfg(debug_assertions)]
    let override_bin = std::env::var_os(match id {
        "codex" => "HELM_CODEX_BIN",
        "kimi" => "HELM_ACP_BIN_KIMI",
        "pi" => "HELM_ACP_BIN_PI",
        "opencode" => "HELM_ACP_BIN_OPENCODE",
        _ => "HELM_ACP_BIN_ANTIGRAVITY",
    }).map(PathBuf::from);
    #[cfg(not(debug_assertions))]
    let override_bin: Option<PathBuf> = None;
    if override_bin.is_none() && spec.runtime.cli.is_some_and(|cli|
        harness::find_in_path(cli, env.get("PATH").map(String::as_str).unwrap_or("")).is_none()) {
        return Err(CommandError::new("harness_missing", spec.install_hint));
    }
    let bin = match override_bin {
        Some(path) if path.is_file() => Some(path),
        Some(_) => None,
        None => harness::find_in_path(spec.runtime.command, env.get("PATH").map(String::as_str).unwrap_or(""))
            .or_else(|| {
                if id != "kimi" { return None; }
                let bin = Path::new(env.get("HOME")?).join(".kimi-code/bin/kimi");
                bin.is_file().then_some(bin)
            }),
    }.ok_or_else(|| CommandError::new("harness_missing", spec.install_hint))?;
    Ok(AcpLaunch { bin, args: spec.runtime.args.iter().map(|s| s.to_string()).collect(), env })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessStatus {
    id: String,
    label: String,
    installed: bool,
    bin_path: Option<String>,
    version: Option<String>,
}

pub(crate) fn version_in_output(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    for start in 0..bytes.len() {
        if !bytes[start].is_ascii_digit() { continue; }
        let mut pos = start;
        let mut valid = true;
        for part in 0..3 {
            let first = pos;
            while pos < bytes.len() && bytes[pos].is_ascii_digit() { pos += 1; }
            if pos == first { valid = false; break; }
            if part < 2 {
                if bytes.get(pos) != Some(&b'.') { valid = false; break; }
                pos += 1;
            }
        }
        if valid {
            while pos < bytes.len() && !bytes[pos].is_ascii_whitespace() { pos += 1; }
            return Some(String::from_utf8_lossy(&bytes[start..pos]).into_owned());
        }
    }
    text.lines().next().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

#[tauri::command]
pub async fn harness_status(state: State<'_, AppState>, harness: String) -> Result<HarnessStatus, CommandError> {
    let spec = harness::acp_harness(&harness).ok_or_else(|| CommandError::new("bad_request", "未知的运行环境"))?;
    let launch = match acp_launch(&state, &harness).await {
        Ok(launch) => launch,
        Err(error) if error.code == "harness_missing" => {
            return Ok(HarnessStatus { id: spec.id.into(), label: spec.name.into(), installed: false, bin_path: None, version: None });
        }
        Err(error) => return Err(error),
    };
    let version_bin = spec.runtime.cli.and_then(|cli|
        harness::find_in_path(cli, launch.env.get("PATH").map(String::as_str).unwrap_or("")));
    let version = crate::harness_update::read_acp_version(
        version_bin.as_deref().unwrap_or(&launch.bin),
        &launch.env,
    ).await;
    Ok(HarnessStatus {
        id: spec.id.into(), label: spec.name.into(), installed: true,
        bin_path: Some(launch.bin.to_string_lossy().into_owned()), version,
    })
}

#[tauri::command]
pub async fn acp_start(app: AppHandle, state: State<'_, AppState>, tab_id: String, harness: String, cwd: String, resume_session_id: Option<String>, resume_without_replay: Option<bool>, dangerously_skip_permissions: Option<bool>, initial_config: Vec<AcpConfigChoice>, router: Option<bool>) -> Result<(), CommandError> {
    if !Path::new(&cwd).is_dir() {
        return Err(CommandError::new("bad_request", format!("工作目录不存在：{cwd}")));
    }
    let cwd_path = Path::new(&cwd);
    let routing = if crate::plugins::is_plugin(&harness) {
        if router == Some(true) || dangerously_skip_permissions == Some(true) || router::reserved_tab(&tab_id) {
            return Err(CommandError::new("bad_request", "外部插件不支持 Router 或全放行模式"));
        }
        state.router.workspaces.check_worker(cwd_path, &harness, resume_session_id.as_deref()).map_err(router_error)?;
        None
    } else {
        let spec = harness::acp_harness(&harness).ok_or_else(|| CommandError::new("bad_request", "未知的运行环境"))?;
        if (!spec.capabilities.contains(&"router") && router == Some(true)) ||
            (!spec.capabilities.contains(&"turbo") && dangerously_skip_permissions == Some(true)) {
            return Err(CommandError::new("bad_request", "此环境不支持 Router 或全放行模式"));
        }
        reserve_router(&state, &tab_id, spec.id, cwd_path, resume_session_id.as_deref(), router.unwrap_or(false)).await?
    };
    if harness == "antigravity" && routing.is_none() && !tab_id.starts_with("btw:")
        && !resume_without_replay.unwrap_or(false)
    {
        if let (Some(id), Some(root)) = (resume_session_id.as_ref(), antigravity_brain_root()) {
            if session_visible(&harness, id, &state.external_subagent_history) {
                state.acp.preview_antigravity(root, tab_id.clone(), id.clone());
            }
        }
    }
    let want_runner = harness == "codex" && routing.is_none() && !tab_id.starts_with("btw:");
    let (launch, enable_runner) = tokio::join!(
        acp_launch(&state, &harness),
        async {
            want_runner
                && crate::antigravity_skill::managed(crate::external_subagent::Harness::Codex).await
        }
    );
    let launch = launch?;
    poll_disk_auth_for(&state, &app, &harness);
    let auth_gen = state.auth_tracker.generation(&harness);
    let started = state.acp.start_with_subagent(
        AcpStartArgs {
            tab_id, cwd: cwd.into(), resume_session_id,
            resume_without_replay: resume_without_replay.unwrap_or(false),
            dangerously_skip_permissions: dangerously_skip_permissions.unwrap_or(false),
            initial_config,
        },
        &launch,
        routing,
        enable_runner.then(|| state.external_subagent_history.clone()),
        Some((harness.clone(), auth_gen)),
    ).await.map_err(CommandError::from);
    if started.is_ok()
        && harness == "antigravity"
        && state
            .auth_tracker
            .verified_account_hash("antigravity", "agy_login_status")
            .is_none()
    {
        let tracker = state.auth_tracker.clone();
        let launch_clone = AcpLaunch {
            bin: launch.bin.clone(),
            args: launch.args.clone(),
            env: launch.env.clone(),
        };
        tokio::spawn(async move {
            if let Some(hash) = verify_antigravity_account_hash(&launch_clone).await {
                tracker.seed_verified_account_if_gen(
                    "antigravity",
                    "agy_login_status",
                    auth_gen,
                    hash,
                );
            }
        });
    }
    started
}

#[tauri::command]
pub async fn acp_prompt(app: AppHandle, state: State<'_, AppState>, tab_id: String, text: String, images: Vec<ImagePayload>, router_mode: Option<TurnMode>) -> Result<(), CommandError> {
    if let Some(harness) = state.acp.tab_harness(&tab_id) {
        poll_disk_auth_for(&state, &app, &harness);
        if state
            .acp
            .is_auth_stale(&tab_id, state.auth_tracker.generation(&harness))
        {
            return Err(CommandError::new(
                "auth_stale",
                "检测到账号已切换，正在重新连接会话",
            ));
        }
    }
    let images: Vec<_> = images.into_iter().map(|image| ImageInput { media_type: image.media_type, data: image.data, label: image.label }).collect();
    state.acp.prompt_with_router(&tab_id, &text, &images, router_mode).await.map_err(CommandError::from)
}

#[tauri::command]
pub async fn acp_steer(state: State<'_, AppState>, tab_id: String, text: String, images: Vec<ImagePayload>) -> Result<(), CommandError> {
    let images: Vec<_> = images.into_iter().map(|image| ImageInput { media_type: image.media_type, data: image.data, label: image.label }).collect();
    state.acp.steer(&tab_id, &text, &images).await.map_err(CommandError::from)
}

#[tauri::command]
pub async fn acp_respond_permission(state: State<'_, AppState>, tab_id: String, request_id: String, option_id: Option<String>) -> Result<(), CommandError> {
    state.acp.respond_permission(&tab_id, &request_id, option_id.as_deref()).await.map_err(CommandError::from)
}

#[tauri::command]
pub async fn acp_answer_form(state: State<'_, AppState>, tab_id: String, request_id: String, response: serde_json::Value) -> Result<(), CommandError> {
    state.acp.answer_form(&tab_id, &request_id, response).await.map_err(CommandError::from)
}

#[tauri::command]
pub async fn codex_answer(state: State<'_, AppState>, tab_id: String, request_id: String, answers: Option<std::collections::HashMap<String, String>>, follow_up: bool) -> Result<(), CommandError> {
    state.acp.answer_codex(&tab_id, &request_id, answers, follow_up).await.map_err(CommandError::from)
}

#[tauri::command]
pub async fn acp_set_config(state: State<'_, AppState>, tab_id: String, config_id: String, value: String) -> Result<(), CommandError> {
    state.acp.set_config(&tab_id, &config_id, &value).await.map_err(CommandError::from)
}

#[tauri::command]
pub async fn acp_cancel(state: State<'_, AppState>, tab_id: String) -> Result<(), CommandError> {
    state.acp.cancel(&tab_id).await.map_err(CommandError::from)
}

#[tauri::command]
pub async fn codex_history(state: State<'_, AppState>, ids: Option<Vec<String>>, cursor: Option<String>, search: Option<String>, recent: bool) -> Result<Value, CommandError> {
    let launch = acp_launch(&state, "codex").await?;
    let mut result = acp::codex::history(&launch, ids, cursor, search, recent).await?;
    if let Some(threads) = result["data"].as_array_mut() {
        threads.retain(|thread| {
            !state.router.workspaces.is_router(Path::new(thread["cwd"].as_str().unwrap_or_default()), "codex", thread["id"].as_str())
        });
    }
    Ok(result)
}

// Skill-delegated Antigravity children are Helm-managed work, not resume
// targets, so they stay out of the session list.
fn session_visible(harness: &str, session_id: &str, history: &crate::external_subagent::History) -> bool {
    harness != "antigravity" || !history.is_hidden(session_id)
}

#[tauri::command]
pub async fn acp_list_sessions(state: State<'_, AppState>, harness: String) -> Result<Vec<AcpSessionInfo>, CommandError> {
    let launch = acp_launch(&state, &harness).await?;
    let cwd = dirs::home_dir().filter(|p| p.is_dir()).unwrap_or_else(|| PathBuf::from("/tmp"));
    if harness == "codex" { return Err(CommandError::new("bad_request", "请使用 Codex 历史列表")); }
    let mut sessions = acp::list_sessions(&launch, &cwd).await?;
    sessions.retain(|session| {
        session_visible(&harness, &session.session_id, &state.external_subagent_history)
            && !(harness == "antigravity" && state.acp.is_commit_session(&session.session_id))
            && !state.router.workspaces.is_router(Path::new(&session.cwd), &harness, Some(&session.session_id))
    });
    Ok(sessions)
}

#[tauri::command]
pub async fn codex_revert(state: State<'_, AppState>, tab_id: String, session_id: String, turn_id: String) -> Result<(), CommandError> {
    state.acp.revert_codex(&tab_id, &session_id, &turn_id).await.map_err(CommandError::from)
}

#[tauri::command]
pub async fn acp_generate_commit_message(
    app: AppHandle,
    state: State<'_, AppState>,
    request_id: String,
    harness: String,
    tab_id: Option<String>,
    cwd: String,
    prompt: String,
    model: Option<String>,
    effort: Option<String>,
) -> Result<String, CommandError> {
    if prompt.trim().is_empty() {
        return Err(CommandError::new("bad_request", "提交信息提示词为空"));
    }
    if !Path::new(&cwd).is_dir() {
        return Err(CommandError::new("bad_request", format!("工作目录不存在：{cwd}")));
    }
    let job = state.acp.commit_job(request_id)
        .map_err(|err| CommandError::new("bad_request", err.message))?;
    let result = match harness.as_str() {
        "codex" => {
            let launch = match acp_launch(&state, "codex").await {
                Ok(launch) => Some(launch),
                Err(_) if tab_id.as_deref().is_some_and(|tid| state.acp.tab_harness(tid).as_deref() == Some("codex")) => None,
                Err(err) => return Err(err),
            };
            job.generate_codex(tab_id, cwd, prompt, model, effort, launch.as_ref()).await
        }
        "antigravity" => {
            let launch = acp_launch(&state, "antigravity").await?;
            let warning_app = app.clone();
            job.generate_antigravity(
                &launch,
                Path::new(&cwd),
                &prompt,
                model.as_deref(),
                effort.as_deref(),
                Some(std::sync::Arc::new(move |message| {
                    let _ = warning_app.emit(
                        "commit-cleanup-warning",
                        serde_json::json!({ "harness": "antigravity", "message": message }),
                    );
                })),
            )
            .await
        }
        _ => return Err(CommandError::new("bad_request", "未知的运行环境")),
    };
    result
        .map_err(|err| {
            if err.is_cancelled() {
                CommandError::new("cancelled", err.message)
            } else {
                CommandError::new("commit_error", err.message)
            }
        })
}

#[tauri::command]
pub async fn acp_cancel_commit_message(
    state: State<'_, AppState>,
    request_id: String,
) -> Result<(), CommandError> {
    state.acp.cancel_commit_message(&request_id).await;
    Ok(())
}

#[tauri::command]
pub async fn acp_fork_session(
    state: State<'_, AppState>,
    harness: String,
    session_id: String,
    cwd: String,
    message_id: Option<String>,
) -> Result<String, CommandError> {
    if !Path::new(&cwd).is_dir() {
        return Err(CommandError::new("bad_request", format!("工作目录不存在：{cwd}")));
    }
    let message_id = message_id.as_deref().filter(|id| !id.is_empty());
    let plugin = crate::plugins::is_plugin(&harness);
    if plugin {
        state.router.workspaces.check_worker(Path::new(&cwd), &harness, Some(&session_id)).map_err(router_error)?;
    }
    let launch = acp_launch(&state, &harness).await?;
    if harness == "codex" {
        return acp::codex::fork(&launch, Path::new(&cwd), &session_id, message_id).await.map_err(CommandError::from);
    }
    if message_id.is_some() && harness != "antigravity" && !plugin {
        return Err(CommandError::new("bad_request", "此环境不支持按轮次分叉"));
    }
    if harness == "pi" {
        return acp::fork_pi(&launch, Path::new(&cwd), &session_id).await.map_err(CommandError::from);
    }
    acp::fork_session(&launch, Path::new(&cwd), &session_id, message_id).await.map_err(CommandError::from)
}

fn first_output_line(stdout: &str, stderr: &str) -> String {
    stdout.lines().chain(stderr.lines()).map(str::trim).find(|line| !line.is_empty())
        .unwrap_or("无法读取额度").to_string()
}

pub(crate) async fn run_harness_command(launch: &AcpLaunch, args: &[&str]) -> (bool, String, String) {
    let cwd = dirs::home_dir().filter(|path| path.is_dir()).unwrap_or_else(|| PathBuf::from("/tmp"));
    let Ok(mut child) = tokio::process::Command::new(&launch.bin)
        .args(args).current_dir(cwd).env_clear().envs(&launch.env)
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped())
        .kill_on_drop(true).spawn() else { return (false, String::new(), String::new()) };
    let (Some(mut stdout), Some(mut stderr)) = (child.stdout.take(), child.stderr.take())
        else { return (false, String::new(), String::new()) };
    let mut out = Vec::new();
    let mut err = Vec::new();
    let result = tokio::time::timeout(Duration::from_secs(30), async {
        tokio::try_join!(child.wait(), stdout.read_to_end(&mut out), stderr.read_to_end(&mut err))
    }).await;
    let success = matches!(&result, Ok(Ok((status, _, _))) if status.success());
    if !success { let _ = child.kill().await; }
    (success, String::from_utf8_lossy(&out).into_owned(), String::from_utf8_lossy(&err).into_owned())
}

#[tauri::command]
pub async fn harness_models(state: State<'_, AppState>, harness: String) -> Result<Vec<harness::HarnessModelCapability>, CommandError> {
    let spec = harness::acp_harness(&harness).ok_or_else(|| CommandError::new("bad_request", "未知的运行环境"))?;
    let launch = acp_launch(&state, &harness).await?;
    if harness == "codex" { return acp::codex::models(&launch).await.map_err(CommandError::from); }
    if spec.models_args.is_empty() { return Ok(Vec::new()); }
    let (ok, stdout, stderr) = run_harness_command(&launch, &spec.models_args).await;
    let parsed = harness::parse_models_output(&stdout);
    if !ok && parsed.is_empty() {
        return Err(CommandError::new("models_failed", first_output_line(&stdout, &stderr)));
    }
    Ok(parsed)
}

#[tauri::command]
pub async fn harness_catalog(
    app: AppHandle,
    state: State<'_, AppState>,
    watch: State<'_, crate::harness_catalog::CatalogWatch>,
    harness: String,
    cwd: Option<String>,
) -> Result<crate::harness_catalog::HarnessCatalog, CommandError> {
    use crate::harness_catalog::{self, CatalogHarness, HarnessCatalog};

    if matches!(harness.as_str(), "antigravity" | "codex") {
        return harness_models(state, harness).await.map(HarnessCatalog::with_models);
    }
    let selected = CatalogHarness::from_id(&harness)
        .ok_or_else(|| CommandError::new("bad_request", "未知的运行环境"))?;
    let (bin, env) = if selected == CatalogHarness::Pi {
        let env = harness::user_env(&state.base_env, cached_login_env(&state).await);
        let bin = harness::find_in_path("pi", env.get("PATH").map(String::as_str).unwrap_or(""))
            .ok_or_else(|| CommandError::new("harness_missing", "未找到 Pi CLI"))?;
        (bin, env)
    } else {
        let launch = acp_launch(&state, &harness).await?;
        (launch.bin, launch.env)
    };
    let (scope, directory, paths) = harness_catalog_paths(selected, cwd, &env)?;
    watch.track(&app, selected, scope, &paths);
    harness_catalog::discover(selected, &bin, &directory, &env, paths.kimi_config(selected)).await
        .ok_or_else(|| CommandError::new("models_failed", "无法读取模型列表"))
}

#[tauri::command]
pub async fn watch_harness_catalog(
    app: AppHandle,
    state: State<'_, AppState>,
    watch: State<'_, crate::harness_catalog::CatalogWatch>,
    harness: String,
    cwd: Option<String>,
) -> Result<(), CommandError> {
    if matches!(harness.as_str(), "antigravity" | "codex") {
        return Ok(());
    }
    let selected = crate::harness_catalog::CatalogHarness::from_id(&harness)
        .ok_or_else(|| CommandError::new("bad_request", "未知的运行环境"))?;
    let env = harness::user_env(&state.base_env, cached_login_env(&state).await);
    let (scope, _, paths) = harness_catalog_paths(selected, cwd, &env)?;
    watch.track(&app, selected, scope, &paths);
    Ok(())
}

fn harness_catalog_paths(
    harness: crate::harness_catalog::CatalogHarness,
    cwd: Option<String>,
    env: &HashMap<String, String>,
) -> Result<(Option<String>, PathBuf, crate::harness_catalog::ConfigPaths), CommandError> {
    let scope = cwd.filter(|cwd| harness.project_scoped() && !cwd.is_empty());
    if scope.as_deref().is_some_and(|cwd| !Path::new(cwd).is_absolute() || !Path::new(cwd).is_dir()) {
        return Err(CommandError::new("bad_request", "工作目录不存在"));
    }
    let home = env.get("HOME").map(PathBuf::from).filter(|path| path.is_absolute() && path.is_dir())
        .or_else(dirs::home_dir).unwrap_or_else(std::env::temp_dir);
    let directory = scope.as_deref().map(PathBuf::from).unwrap_or_else(|| home.clone());
    let paths = crate::harness_catalog::ConfigPaths::new(harness, env, &home, &directory);
    Ok((scope, directory, paths))
}

/// Claude quota goes out through ClaudeGuard or not at all; local mode never asks.
async fn claude_quota(state: &AppState) -> Result<harness::HarnessUsage, CommandError> {
    let mode = claude_mode(state).await?;
    if *mode != Some(true) {
        return Err(CommandError::new("usage_unavailable", "未接入 ClaudeGuard，不查询 Claude 额度"));
    }
    let launch = prepare_claude(state, true, None).await?;
    let command = launch.command(&crate::quota::claude_args(), &cli_working_dir(""))?;
    crate::quota::claude(command).await.map_err(|message| CommandError::new("usage_unavailable", message))
}

#[tauri::command]
pub async fn check_harness_auth(
    app: AppHandle,
    state: State<'_, AppState>,
    harness: String,
    verify: Option<bool>,
) -> Result<bool, CommandError> {
    let mut changed = poll_disk_auth_for(&state, &app, &harness);
    if !changed && verify.unwrap_or(false) {
        match harness.as_str() {
            "antigravity" => {
                if let Ok(launch) = acp_launch(&state, "antigravity").await {
                    if let Some(hash) = verify_antigravity_account_hash(&launch).await {
                        if let Some(new_gen) = state.auth_tracker.observe_verified_account(
                            "antigravity",
                            "agy_login_status",
                            hash,
                        ) {
                            emit_auth_changed(&app, "antigravity", new_gen);
                            changed = true;
                        }
                    }
                }
            }
            "codex" => {
                if let Ok(launch) = acp_launch(&state, "codex").await {
                    if let Some(hash) = acp::codex::account_hash(&launch).await {
                        if let Some(new_gen) = state.auth_tracker.observe_verified_account(
                            "codex",
                            "codex_account_read",
                            hash,
                        ) {
                            emit_auth_changed(&app, "codex", new_gen);
                            changed = true;
                        }
                    }
                }
            }
            "claude" => {
                if let Some(hash) = verify_claude_account_hash(&state).await {
                    if let Some(new_gen) = state.auth_tracker.observe_verified_account(
                        "claude",
                        "claude_auth_status",
                        hash,
                    ) {
                        emit_auth_changed(&app, "claude", new_gen);
                        changed = true;
                    }
                }
            }
            _ => {}
        }
    }
    Ok(changed)
}

#[tauri::command]
pub async fn harness_usage(
    app: AppHandle,
    state: State<'_, AppState>,
    harness: String,
    force: Option<bool>,
) -> Result<harness::HarnessUsage, CommandError> {
    let unavailable = |message: String| CommandError::new("usage_unavailable", message);
    let force = force.unwrap_or(false);
    poll_disk_auth_for(&state, &app, &harness);
    if harness == "claude" { return claude_quota(&state).await; }
    if crate::plugins::is_plugin(&harness) {
        let launch = acp_launch(&state, &harness).await?;
        let value = acp::plugin_quota(&launch).await.map_err(unavailable)?;
        return crate::quota::parse_plugin(value).map_err(unavailable);
    }
    let spec = harness::acp_harness(&harness).ok_or_else(|| CommandError::new("bad_request", "未知的运行环境"))?;
    if harness == "codex" {
        let current_gen = state.auth_tracker.generation("codex");
        if !force {
            if let Some((usage, account_hash)) = state.acp.query_codex_usage_for_gen(Some(current_gen)).await {
                if let Some(hash) = account_hash {
                    if let Some(new_gen) = state.auth_tracker.observe_verified_account(
                        "codex",
                        "codex_rate_limits",
                        hash,
                    ) {
                        emit_auth_changed(&app, "codex", new_gen);
                    } else {
                        return Ok(usage);
                    }
                } else {
                    return Ok(usage);
                }
            }
        }
        let launch = acp_launch(&state, &harness).await?;
        let (usage, account_hash) = acp::codex::usage_with_account(&launch)
            .await
            .map_err(CommandError::from)?;
        if let Some(hash) = account_hash {
            if let Some(new_gen) = state.auth_tracker.observe_verified_account(
                "codex",
                "codex_rate_limits",
                hash,
            ) {
                emit_auth_changed(&app, "codex", new_gen);
            }
        }
        return Ok(usage);
    }
    let mut cached_launch: Option<AcpLaunch> = None;
    if harness == "antigravity" {
        let mut current_gen = state.auth_tracker.generation("antigravity");
        let mut allow_live_reuse = true;
        if force && state.acp.has_live_antigravity() {
            let launch = acp_launch(&state, &harness).await?;
            match verify_antigravity_account_hash(&launch).await {
                Some(hash) => {
                    if let Some(new_gen) = state.auth_tracker.observe_verified_account(
                        "antigravity",
                        "agy_login_status",
                        hash,
                    ) {
                        emit_auth_changed(&app, "antigravity", new_gen);
                        current_gen = new_gen;
                    }
                }
                None => {
                    // Could not verify live session identity; manual refresh queries fresh CLI.
                    allow_live_reuse = false;
                }
            }
            cached_launch = Some(launch);
        }
        if allow_live_reuse {
            if let Some(result) = state.acp.query_antigravity_usage_for_gen(Some(current_gen)).await {
                return result.map_err(|message| CommandError::new("usage_unavailable", message));
            }
        }
    }
    let launch = match cached_launch {
        Some(launch) => launch,
        None => acp_launch(&state, &harness).await?,
    };
    if spec.usage_args.is_empty() { return Err(CommandError::new("usage_unavailable", "此环境未提供账户额度")); }
    let (success, stdout, stderr) = run_harness_command(&launch, &spec.usage_args).await;
    if !success {
        return Err(CommandError::new("usage_unavailable", first_output_line(&stdout, &stderr)));
    }
    harness::parse_usage_output(&stdout).map_err(|_| CommandError::new("usage_unavailable", first_output_line(&stdout, &stderr)))
}

#[tauri::command]
pub async fn acp_delete_sessions(state: State<'_, AppState>, harness: String, session_ids: Vec<String>) -> Result<usize, CommandError> {
    if harness != "antigravity" && harness != "codex" {
        return Err(CommandError::new("bad_request", "仅支持在 Helm 中移除此会话"));
    }
    if session_ids.iter().any(|id| !harness::valid_session_id(id)) {
        return Err(CommandError::new("bad_request", "无效的会话 ID"));
    }
    if session_ids.is_empty() { return Ok(0); }
    let launch = acp_launch(&state, &harness).await?;
    if harness == "codex" {
        return acp::codex::delete_sessions(&launch, &session_ids)
            .await
            .map_err(|err| CommandError::new("delete_failed", err.to_string()));
    }
    let spec = harness::acp_harness(&harness).ok_or_else(|| CommandError::new("bad_request", "未知的运行环境"))?;
    let args: Vec<&str> = spec.delete_args.iter().copied().chain(session_ids.iter().map(String::as_str)).collect();
    let (_, stdout, stderr) = run_harness_command(&launch, &args).await;
    let combined = format!("{stdout}\n{stderr}");
    if let Some(count) = harness::parse_deleted_count(&combined) { return Ok(count); }
    let message = combined.lines().map(str::trim).find(|line| line.starts_with("Error:"))
        .or_else(|| combined.lines().map(str::trim).find(|line| !line.is_empty()))
        .unwrap_or("无法删除会话");
    Err(CommandError::new("delete_failed", message))
}

#[tauri::command]
pub async fn list_subagents(
    state: State<'_, AppState>,
    harness: String,
    session_id: String,
    cwd: String,
    tab_id: Option<String>,
) -> Result<Vec<SubagentSummary>, CommandError> {
    if session_id.trim().is_empty() || session_id.chars().any(char::is_control) {
        return Err(CommandError::new("bad_request", "无效的会话 ID"));
    }
    if harness == "claude" {
        let root = state.projects_root.clone();
        let sid = session_id.clone();
        return tokio::task::spawn_blocking(move || history::list_claude_subagents(&root, &sid))
            .await
            .map_err(io_error)?
            .map_err(|message| CommandError::new("bad_request", message));
    }
    if harness == "codex" {
        if state
            .router
            .workspaces
            .is_router(Path::new(&cwd), "codex", Some(&session_id))
        {
            return Ok(Vec::new());
        }
        let live = tab_id.as_deref().and_then(|id| state.acp.live_shared(id));
        let launch = if live.is_some() {
            None
        } else {
            Some(acp_launch(&state, "codex").await?)
        };
        return acp::codex::list_subagents(live.as_deref(), launch.as_ref(), &session_id)
            .await
            .map_err(CommandError::from);
    }
    if harness == "antigravity" {
        let Some(root) = antigravity_brain_root() else {
            return Ok(Vec::new());
        };
        let parent = session_id.clone();
        let (known_swarm, summaries) = tokio::task::spawn_blocking(move || {
            let known_swarm = crate::antigravity_subagents::is_swarm(&root, &parent);
            let summaries = crate::antigravity_subagents::list(&root, &parent);
            (known_swarm, summaries)
        })
        .await
        .map_err(io_error)?;
        if known_swarm || !summaries.is_empty() {
            return Ok(summaries);
        }
    }
    if crate::plugins::is_plugin(&harness) {
        let launch = acp_launch(&state, &harness).await?;
        let dir = if Path::new(&cwd).is_dir() {
            PathBuf::from(&cwd)
        } else {
            dirs::home_dir()
                .filter(|p| p.is_dir())
                .unwrap_or_else(std::env::temp_dir)
        };
        return acp::list_plugin_subagents(&launch, &dir, &session_id)
            .await
            .map_err(CommandError::from);
    }
    Ok(Vec::new())
}

#[tauri::command]
pub async fn load_subagent_session(
    state: State<'_, AppState>,
    harness: String,
    parent_session_id: String,
    subagent_session_id: String,
    cwd: String,
    tab_id: Option<String>,
    if_none_match: Option<String>,
) -> Result<LoadedSubagentSession, CommandError> {
    if subagent_session_id.trim().is_empty() || subagent_session_id.chars().any(char::is_control) {
        return Err(CommandError::new("bad_request", "无效的子代理会话 ID"));
    }
    if harness == "claude" {
        let root = state.projects_root.clone();
        return tokio::task::spawn_blocking(move || {
            history::load_claude_subagent(&root, &parent_session_id, &subagent_session_id)
        })
        .await
        .map_err(io_error)?
        .map_err(|message| CommandError::new("bad_request", message));
    }
    if harness == "codex" {
        let live = tab_id.as_deref().and_then(|id| state.acp.live_shared(id));
        let launch = if live.is_some() {
            None
        } else {
            Some(acp_launch(&state, "codex").await?)
        };
        return acp::codex::load_subagent_session(
            live.as_deref(),
            launch.as_ref(),
            &subagent_session_id,
        )
        .await
        .map_err(CommandError::from);
    }
    if harness == "antigravity" {
        if let Some(root) = antigravity_brain_root() {
            let parent = parent_session_id.clone();
            let child = subagent_session_id.clone();
            let etag = if_none_match.clone();
            let (known_swarm, local_session) = tokio::task::spawn_blocking(move || {
                let known_swarm = crate::antigravity_subagents::is_swarm(&root, &parent);
                let local_session = crate::antigravity_subagents::load_with_revision(
                    &root,
                    &parent,
                    &child,
                    etag.as_deref(),
                );
                (known_swarm, local_session)
            })
            .await
            .map_err(io_error)?;
            if let Some(session) = local_session {
                return Ok(session);
            }
            if known_swarm {
                return Err(CommandError::new("bad_request", "无法读取该成员的 Swarm 会话"));
            }
        }
    }
    if harness == "antigravity" || harness == "opencode" || crate::plugins::is_plugin(&harness) {
        let launch = acp_launch(&state, &harness).await?;
        let dir = if Path::new(&cwd).is_dir() {
            PathBuf::from(&cwd)
        } else {
            dirs::home_dir()
                .filter(|p| p.is_dir())
                .unwrap_or_else(std::env::temp_dir)
        };
        return acp::load_subagent_replay(&launch, &dir, &subagent_session_id)
            .await
            .map_err(CommandError::from);
    }
    Err(CommandError::new(
        "unsupported",
        "当前运行环境不支持查看子代理独立会话",
    ))
}

#[tauri::command]
pub async fn get_swarm_board(session_id: String) -> Result<Option<Value>, CommandError> {
    let Some(root) = antigravity_brain_root() else {
        return Ok(None);
    };
    tokio::task::spawn_blocking(move || crate::antigravity_subagents::board(&root, &session_id))
        .await
        .map_err(io_error)
}

#[tauri::command]
pub async fn list_sessions(state: State<'_, AppState>) -> Result<Vec<SessionSummary>, CommandError> {
    let root = state.projects_root.clone();
    let workspaces = state.router.workspaces.clone();
    tokio::task::spawn_blocking(move || {
        let mut sessions = history::list_sessions(&root);
        sessions.retain(|session| !workspaces.is_router(Path::new(&session.cwd), "claude", Some(&session.id)));
        sessions
    })
        .await
        .map_err(io_error)
}

#[tauri::command]
pub async fn load_session(state: State<'_, AppState>, path: String) -> Result<LoadedSession, CommandError> {
    let root = state.projects_root.clone();
    tokio::task::spawn_blocking(move || history::load_session(&root, Path::new(&path)))
        .await
        .map_err(io_error)?
        .map_err(|message| CommandError::new("bad_request", message))
}

#[tauri::command]
pub async fn resolve_session_path(
    state: State<'_, AppState>,
    harness: String,
    session_id: String,
    hint_path: Option<String>,
) -> Result<Option<String>, CommandError> {
    let projects_root = state.projects_root.clone();
    let login = cached_login_env(&state).await;
    let env = harness::user_env(&state.base_env, login);
    let home = env.get("HOME").map(PathBuf::from).or_else(dirs::home_dir);
    tokio::task::spawn_blocking(move || {
        crate::session_path::resolve_session_path(
            &harness,
            &session_id,
            hint_path.as_deref(),
            &projects_root,
            home.as_deref(),
            &env,
        )
        .map(|path| path.to_string_lossy().into_owned())
    })
    .await
    .map_err(io_error)
}

#[tauri::command]
pub async fn list_project_files(cwd: String, query: String) -> Result<Vec<String>, CommandError> {
    tokio::task::spawn_blocking(move || project_files::list_project_files(Path::new(&cwd), &query))
        .await
        .map_err(io_error)
}

#[tauri::command]
pub async fn read_image_file(path: String) -> Result<ImageFile, CommandError> {
    tokio::task::spawn_blocking(move || project_files::read_image_file(Path::new(&path)))
        .await
        .map_err(io_error)?
        .map_err(|message| CommandError::new("bad_request", message))
}

#[tauri::command]
pub async fn register_media_file(
    state: State<'_, AppState>,
    path: String,
) -> Result<RegisteredMedia, CommandError> {
    let validated = tokio::task::spawn_blocking(move || media::validate_media_path(Path::new(&path)))
        .await
        .map_err(io_error)?
        .map_err(|message| CommandError::new("bad_request", message))?;
    let mut registry = state.media.lock().unwrap();
    Ok(registry.register_validated(validated))
}

#[tauri::command]
pub async fn open_media_file(path: String) -> Result<(), CommandError> {
    tokio::task::spawn_blocking(move || media::open_media_file(Path::new(&path)))
        .await
        .map_err(io_error)?
        .map_err(|message| CommandError::new("bad_request", message))
}

#[tauri::command]
pub async fn copy_image_to_clipboard(
    path: Option<String>,
    data: Option<String>,
    media_type: Option<String>,
) -> Result<(), CommandError> {
    tokio::task::spawn_blocking(move || {
        media::copy_image_to_clipboard(
            path.as_deref().map(Path::new),
            data.as_deref(),
            media_type.as_deref(),
        )
    })
    .await
    .map_err(io_error)?
    .map_err(|message| CommandError::new("bad_request", message))
}

#[tauri::command]
pub async fn fork_session(
    state: State<'_, AppState>,
    session_id: String,
    target_uuid: Option<String>,
) -> Result<LoadedSession, CommandError> {
    let root = state.projects_root.clone();
    tokio::task::spawn_blocking(move || {
        history::fork_session(&root, &session_id, target_uuid.as_deref())
    })
    .await
    .map_err(io_error)?
    .map_err(|message| CommandError::new("bad_request", message))
}

#[tauri::command]
pub async fn rewind_session(
    state: State<'_, AppState>,
    session_id: String,
    target_uuid: Option<String>,
    user_turn_index: Option<usize>,
    user_turns_from_end: Option<usize>,
) -> Result<RewoundSession, CommandError> {
    let root = state.projects_root.clone();
    tokio::task::spawn_blocking(move || {
        history::rewind_session(&root, &session_id, target_uuid.as_deref(), user_turn_index, user_turns_from_end)
    })
    .await
    .map_err(io_error)?
    .map_err(|message| CommandError::new("bad_request", message))
}

#[tauri::command]
pub async fn rename_session(
    state: State<'_, AppState>,
    session_id: String,
    title: String,
) -> Result<(), CommandError> {
    let root = state.projects_root.clone();
    tokio::task::spawn_blocking(move || history::rename_session(&root, &session_id, &title))
        .await
        .map_err(io_error)?
        .map_err(|message| CommandError::new("bad_request", message))
}

#[tauri::command]
pub async fn delete_session(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<bool, CommandError> {
    let root = state.projects_root.clone();
    let subagents = state.external_subagent_history.clone();
    tokio::task::spawn_blocking(move || -> Result<bool, String> {
        let removed = history::delete_session(&root, &session_id)?;
        if removed {
            subagents.delete(crate::external_subagent::Harness::Claude, &session_id)
                .map_err(|error| error.to_string())?;
        }
        Ok(removed)
    })
        .await
        .map_err(io_error)?
        .map_err(|message| CommandError::new("bad_request", message))
}

#[tauri::command]
pub(crate) async fn antigravity_subagent_history(
    state: State<'_, AppState>,
    harness: crate::external_subagent::Harness,
    session_id: String,
) -> Result<Vec<Value>, CommandError> {
    let history = state.external_subagent_history.clone();
    tokio::task::spawn_blocking(move || history.load(harness, &session_id))
        .await.map_err(io_error)?.map_err(io_error)
}

#[tauri::command]
pub async fn list_extensions(cwd: Option<String>) -> Result<ExtensionsSnapshot, CommandError> {
    let claude_root = crate::claude_root();
    let cwd_path = cwd.map(PathBuf::from);
    tokio::task::spawn_blocking(move || extensions::list_extensions(&claude_root, cwd_path.as_deref()))
        .await
        .map_err(io_error)
}

#[tauri::command]
pub async fn inspect_file(path: String) -> Result<FileMeta, CommandError> {
    tokio::task::spawn_blocking(move || project_files::inspect_file(Path::new(&path)))
        .await
        .map_err(io_error)?
        .map_err(|message| CommandError::new("bad_request", message))
}

#[tauri::command]
pub async fn list_workspace_dir(
    cwd: String,
    rel_dir: String,
    show_hidden: bool,
) -> Result<Vec<WorkspaceFileEntry>, CommandError> {
    tokio::task::spawn_blocking(move || {
        project_files::list_workspace_dir(Path::new(&cwd), &rel_dir, show_hidden)
    })
    .await
    .map_err(io_error)?
    .map_err(CommandError::from)
}

#[tauri::command]
pub fn cancel_file_search(request_id: String) {
    crate::file_search::Search::cancel(&request_id);
}

#[tauri::command]
pub async fn search_workspace_files(
    request_id: Option<String>,
    recent: Option<Vec<String>>,
    changed: Option<Vec<String>>,
    cwd: String,
    query: String,
    show_hidden: bool,
    exact_type: Option<bool>,
) -> Result<Vec<WorkspaceFileEntry>, CommandError> {
    let search = crate::file_search::Search::new(request_id);
    tokio::task::spawn_blocking(move || {
        if exact_type == Some(true) {
            project_files::search_java_types(Path::new(&cwd), &query, show_hidden)
        } else {
            project_files::search_workspace_files(
                Path::new(&cwd), &query, show_hidden, &search, recent.as_deref(), changed.as_deref().unwrap_or_default(),
            )
        }
    })
    .await
    .map_err(io_error)?
    .map_err(CommandError::from)
}

#[tauri::command]
pub async fn search_workspace_text(
    request_id: Option<String>,
    cwd: String,
    query: String,
    case_sensitive: Option<bool>,
    whole_word: Option<bool>,
    show_hidden: Option<bool>,
) -> Result<project_files::WorkspaceTextSearchResult, CommandError> {
    let search = crate::file_search::Search::new(request_id);
    tokio::task::spawn_blocking(move || {
        project_files::search_workspace_text(
            &search,
            Path::new(&cwd),
            &query,
            case_sensitive.unwrap_or(false),
            whole_word.unwrap_or(false),
            show_hidden.unwrap_or(false),
        )
    })
    .await
    .map_err(io_error)?
    .map_err(CommandError::from)
}

#[tauri::command]
pub async fn search_external_dependencies(
    request_id: Option<String>,
    cwd: String,
    query: String,
) -> Result<Vec<crate::external_deps::ExternalDependencyEntry>, CommandError> {
    let search = crate::file_search::Search::new(request_id);
    tokio::task::spawn_blocking(move || {
        crate::external_deps::search_external_dependencies(&search, Path::new(&cwd), &query)
    })
    .await
    .map_err(io_error)?
    .map_err(CommandError::from)
}

#[tauri::command]
pub async fn search_workspace_symbol(
    cwd: String,
    symbol: String,
    mode: String,
    exts: Option<Vec<String>>,
    source_path: Option<String>,
    source_line: Option<usize>,
    owner_type: Option<String>,
    owner_package: Option<String>,
    arity: Option<usize>,
    receiver_expr: Option<String>,
    call_kind: Option<String>,
) -> Result<Vec<WorkspaceSymbolMatch>, CommandError> {
    tokio::task::spawn_blocking(move || {
        let exts_vec = exts.unwrap_or_default();
        project_files::search_workspace_symbol_with_options(
            Path::new(&cwd),
            &SearchSymbolOptions {
                symbol: &symbol,
                mode: &mode,
                exts: &exts_vec,
                source_path: source_path.as_deref(),
                source_line,
                owner_type: owner_type.as_deref(),
                owner_package: owner_package.as_deref(),
                arity,
                receiver_expr: receiver_expr.as_deref(),
                call_kind: call_kind.as_deref(),
            },
        )
    })
    .await
    .map_err(io_error)?
    .map_err(CommandError::from)
}

#[tauri::command]
pub async fn write_workspace_file(
    cwd: String,
    rel_path: String,
    content: String,
    expected_stamp: Option<String>,
) -> Result<WorkspaceFileWriteResult, CommandError> {
    tokio::task::spawn_blocking(move || {
        project_files::write_workspace_file(
            Path::new(&cwd),
            &rel_path,
            &content,
            expected_stamp.as_deref(),
        )
    })
    .await
    .map_err(io_error)?
    .map_err(CommandError::from)
}

#[tauri::command]
pub async fn read_workspace_file(
    state: State<'_, AppState>,
    cwd: String,
    rel_path: String,
) -> Result<WorkspaceFileContent, CommandError> {
    let (mut content, validated_media, validated_preview) = tokio::task::spawn_blocking(move || {
        let is_external = rel_path.starts_with("external:");
        let content = project_files::read_workspace_file(Path::new(&cwd), &rel_path)
            .map_err(CommandError::from)?;
        let needs_media = content.is_image
            || content.media_type.as_deref().is_some_and(|mime| {
                mime.starts_with("video/")
                    || mime.starts_with("audio/")
                    || mime == "application/pdf"
                    || mime == "image/svg+xml"
            });
        let exceeds_full_media_cap = content.media_type.as_deref() == Some("application/pdf")
            && content.size > media::MAX_FULL_IMAGE_BODY_BYTES;
        let has_inline_fallback =
            content.content.is_some() || content.image_data.is_some();
        let validated_media = if needs_media && !exceeds_full_media_cap {
            match content.abs_path.as_deref() {
                Some(abs) => match media::validate_media_path(Path::new(abs)) {
                    Ok(validated) => Some(validated),
                    Err(message) => {
                        if !is_external && has_inline_fallback {
                            None
                        } else {
                            return Err(CommandError::new("external_preview_unavailable", message));
                        }
                    }
                },
                None => None,
            }
        } else {
            None
        };
        let is_html = content.language.as_deref() == Some("html")
            || content.abs_path.as_deref().is_some_and(|abs| {
                let ext = Path::new(abs)
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(str::to_ascii_lowercase);
                preview::is_html_extension(ext.as_deref())
            });
        let validated_preview =
            if is_html && !content.is_binary && content.size <= preview::MAX_PREVIEW_FILE_BYTES {
                match content.abs_path.as_deref() {
                    Some(abs) => {
                        let abs_path = Path::new(abs);
                        let (scope_root, entry_only) = if is_external {
                            let parent = abs_path.parent().unwrap_or(abs_path);
                            (parent.to_path_buf(), preview::is_broad_external_scope(parent))
                        } else {
                            (
                                preview::workspace_preview_scope_root(Path::new(&cwd), abs_path),
                                false,
                            )
                        };
                        match preview::validate_html_preview(&scope_root, abs_path) {
                            Ok((canon_root, canon_file, encoded_rel)) => {
                                let final_entry_only =
                                    entry_only || (is_external && preview::is_broad_external_scope(&canon_root));
                                Some((canon_root, canon_file, encoded_rel, final_entry_only))
                            }
                            Err(message) => {
                                if !is_external && content.content.is_some() {
                                    None
                                } else {
                                    return Err(CommandError::new(
                                        "external_preview_unavailable",
                                        message,
                                    ));
                                }
                            }
                        }
                    }
                    None => None,
                }
            } else {
                None
            };
        Ok::<_, CommandError>((content, validated_media, validated_preview))
    })
    .await
    .map_err(io_error)??;
    if let Some(validated) = validated_media {
        let mut registry = state.media.lock().unwrap();
        let registered = registry.register_validated(validated);
        content.media_url = Some(registered.url);
    }
    if let Some((scope_root, entry_file, encoded_rel, entry_only)) = validated_preview {
        let mut registry = state.preview.lock().unwrap();
        let url = registry.register_validated(scope_root, entry_file, &encoded_rel, entry_only);
        content.preview_url = Some(url);
    }
    Ok(content)
}

#[tauri::command]
pub async fn workspace_file_stamps(
    cwd: String,
    rel_paths: Vec<String>,
) -> Result<Vec<Option<String>>, CommandError> {
    tokio::task::spawn_blocking(move || {
        project_files::workspace_file_stamps(Path::new(&cwd), &rel_paths)
    })
    .await
    .map_err(io_error)?
    .map_err(CommandError::from)
}

#[tauri::command]
pub async fn resolve_external_dependency(
    cwd: String,
    query: crate::external_deps::ExternalDependencyQuery,
) -> Result<Option<crate::external_deps::ResolvedExternalDependency>, CommandError> {
    tokio::task::spawn_blocking(move || {
        crate::external_deps::resolve_external_dependency(Path::new(&cwd), &query)
    })
    .await
    .map_err(io_error)?
    .map_err(CommandError::from)
}

#[tauri::command]
pub async fn reveal_in_finder(
    cwd: String,
    rel_path: String,
) -> Result<(), CommandError> {
    tokio::task::spawn_blocking(move || {
        project_files::reveal_workspace_path(Path::new(&cwd), &rel_path)
    })
    .await
    .map_err(io_error)?
    .map_err(CommandError::from)
}

// Adds the profile's host to the matching Guard domain list when decide_grant
// says it must be appended; a grant identical to the previous profile's is
// carried over.
async fn ensure_grant(
    guard: &GuardClient,
    profile: &StoredProfile,
    parsed: &ParsedBaseUrl,
    prev: Option<&GuardGrant>,
) -> Result<GrantDecision, CommandError> {
    if parsed.loopback {
        return Ok(GrantDecision { grant: None, add: false });
    }
    let (chain, direct) = guard.domain_lists().await.map_err(CommandError::from)?;
    let decision = decide_grant(
        profile.route,
        &parsed.host,
        parsed.loopback,
        &chain,
        direct.as_deref(),
        prev,
    )
    .map_err(CommandError::from)?;
    let mut decision = decision;
    if let Some(grant) = &decision.grant {
        let mut list = match grant.list.as_str() {
            LIST_CHAIN => chain,
            _ => direct.unwrap_or_default(),
        };
        let missing = !list.iter().any(|entry| entry.trim().eq_ignore_ascii_case(&grant.host));
        if decision.add || missing {
            list.push(grant.host.clone());
            guard.set_domain_list(&grant.list, &list).await.map_err(CommandError::from)?;
            decision.add = true;
        }
    }
    Ok(decision)
}

async fn remove_grant(guard: &GuardClient, grant: &GuardGrant) -> Result<(), GuardError> {
    let (chain, direct) = guard.domain_lists().await?;
    let current = match grant.list.as_str() {
        LIST_CHAIN => chain,
        LIST_DIRECT => direct.unwrap_or_default(),
        _ => return Ok(()),
    };
    let host = grant.host.to_lowercase();
    let kept: Vec<String> =
        current.into_iter().filter(|d| d.trim().to_lowercase() != host).collect();
    guard.set_domain_list(&grant.list, &kept).await
}

// What applying would add to Guard, without mutating it; failures become warnings.
async fn intended_grant(
    guard: &GuardClient,
    profile: &StoredProfile,
    parsed: &ParsedBaseUrl,
    prev: Option<&GuardGrant>,
    warnings: &mut Vec<String>,
) -> Option<GuardGrant> {
    if parsed.loopback {
        return None;
    }
    let (chain, direct) = match guard.domain_lists().await {
        Ok(lists) => lists,
        Err(_) => {
            warnings.push("ClaudeGuard 未运行，应用前需先启动".to_string());
            let list = if profile.route == ProviderRoute::Direct { LIST_DIRECT } else { LIST_CHAIN };
            let wanted = GuardGrant { list: list.to_string(), host: parsed.host.clone() };
            return if prev == Some(&wanted) { prev.cloned() } else { Some(wanted) };
        }
    };
    match decide_grant(
        profile.route,
        &parsed.host,
        parsed.loopback,
        &chain,
        direct.as_deref(),
        prev,
    ) {
        Ok(decision) => decision.grant,
        Err(error) => {
            warnings.push(error.message);
            None
        }
    }
}

// Rolls back a failed apply: the previous record goes back on disk (or the file
// is removed when there was none) and a grant this call newly added is dropped
// again, best-effort.
async fn undo_apply(
    store: &ProviderStore,
    guard: &GuardClient,
    prev: Option<&AppliedRecord>,
    decision: &GrantDecision,
) {
    match prev {
        Some(prev) => {
            let _ = store.save_record(prev);
        }
        None => {
            let _ = store.delete_record();
        }
    }
    if decision.add {
        if let Some(grant) = &decision.grant {
            let _ = remove_grant(guard, grant).await;
        }
    }
}

async fn reconcile_provider_guard(state: &AppState) -> Result<(), CommandError> {
    let _lock = state.provider_lock.lock().await;
    sync_pending_provider_guard(state).await
}

// Called with the provider lock and an active Guard mode read lock.
async fn sync_pending_provider_guard(state: &AppState) -> Result<(), CommandError> {
    let store = &state.provider;
    let Some(previous) = store.pending_guard()? else { return Ok(()) };
    let mut record = store.load_record()?;
    let mut active = None;
    if let Some(record) = &mut record {
        let profile = store.load_profiles()?.into_iter().find(|profile| profile.id == record.profile_id)
            .ok_or_else(|| CommandError::new("not_found", "找不到当前使用中的模型配置"))?;
        let parsed = parse_base_url(&profile.base_url)?;
        let owned = record.guard.as_ref().or(previous.as_ref());
        let decision = ensure_grant(&state.guard, &profile, &parsed, owned).await?;
        record.guard = decision.grant.clone();
        if let Err(error) = store.save_record(record) {
            if let Some(grant) = decision.grant.as_ref().filter(|_| decision.add) {
                let _ = remove_grant(&state.guard, grant).await;
            }
            return Err(error.into());
        }
        active = decision.grant;
    }
    if let Some(previous) = previous.as_ref().filter(|grant| active.as_ref() != Some(grant)) {
        remove_grant(&state.guard, previous).await?;
    }
    store.clear_pending_guard().map_err(CommandError::from)
}

#[tauri::command]
pub async fn provider_state(state: State<'_, AppState>) -> Result<ProviderState, CommandError> {
    let mode = claude_mode(&state).await?;
    let guarded = *mode == Some(true);
    let _lock = state.provider_lock.lock().await;
    state.provider.state_for_mode(guarded).map_err(CommandError::from)
}

#[tauri::command]
pub async fn provider_save_profile(
    state: State<'_, AppState>,
    input: ProfileInput,
) -> Result<ProviderState, CommandError> {
    let mode = claude_mode(&state).await?;
    let guarded = *mode == Some(true);
    let _lock = state.provider_lock.lock().await;
    let store = &state.provider;
    let mut profiles = store.load_profiles().map_err(CommandError::from)?;
    let existing = match &input.id {
        Some(id) => match profiles.iter().find(|p| &p.id == id) {
            Some(p) => Some(p.clone()),
            None => return Err(CommandError::new("not_found", "配置不存在")),
        },
        None => None,
    };
    let profile = validate_input(&input, existing.as_ref()).map_err(CommandError::from)?;
    match profiles.iter_mut().find(|p| p.id == profile.id) {
        Some(slot) => *slot = profile,
        None => profiles.push(profile),
    }
    store.save_profiles(&profiles).map_err(CommandError::from)?;
    store.state_for_mode(guarded).map_err(CommandError::from)
}

#[tauri::command]
pub async fn provider_delete_profile(
    state: State<'_, AppState>,
    id: String,
) -> Result<ProviderState, CommandError> {
    let mode = claude_mode(&state).await?;
    let guarded = *mode == Some(true);
    let _lock = state.provider_lock.lock().await;
    let store = &state.provider;
    let mut profiles = store.load_profiles().map_err(CommandError::from)?;
    if !profiles.iter().any(|p| p.id == id) {
        return Err(CommandError::new("not_found", "配置不存在"));
    }
    if store
        .load_record()
        .map_err(CommandError::from)?
        .is_some_and(|record| record.profile_id == id)
    {
        return Err(CommandError::new("profile_active", "该配置正在使用中，请先恢复官方登录"));
    }
    profiles.retain(|p| p.id != id);
    store.save_profiles(&profiles).map_err(CommandError::from)?;
    store.state_for_mode(guarded).map_err(CommandError::from)
}

#[tauri::command]
pub async fn provider_preview(
    state: State<'_, AppState>,
    profile_id: Option<String>,
) -> Result<ProviderPreview, CommandError> {
    provider_preview_inner(&state, profile_id).await
}

async fn provider_preview_inner(
    state: &AppState,
    profile_id: Option<String>,
) -> Result<ProviderPreview, CommandError> {
    let mode = claude_mode(state).await?;
    let guarded = *mode == Some(true);
    let _lock = state.provider_lock.lock().await;
    let store = &state.provider;
    match profile_id {
        Some(id) => {
            let profiles = store.load_profiles().map_err(CommandError::from)?;
            let profile = profiles
                .iter()
                .find(|p| p.id == id)
                .cloned()
                .ok_or_else(|| CommandError::new("not_found", "配置不存在"))?;
            let record = store.load_record().map_err(CommandError::from)?;
            let current = store.read_settings().map_err(CommandError::from)?;
            let plan = plan_apply(
                current.as_deref(),
                record.as_ref().map(|r| r.before_text.as_deref()),
                &profile,
            )
            .map_err(CommandError::from)?;
            let mut changes = vec![];
            if let Some(change) = settings_change(current.as_deref(), Some(&plan.after)) {
                changes.push(change);
            }
            let mut warnings = vec![];
            let parsed = parse_base_url(&profile.base_url).map_err(CommandError::from)?;
            if parsed.scheme == "http" && !parsed.loopback {
                warnings.push("明文 HTTP，API Key 可能被窃听".to_string());
            }
            if !guarded {
                return Ok(ProviderPreview { changes, warnings });
            }
            let prev_grant = record.as_ref().and_then(|r| r.guard.clone());
            let grant =
                intended_grant(&state.guard, &profile, &parsed, prev_grant.as_ref(), &mut warnings).await;
            if let Some(grant) = &grant {
                if prev_grant.as_ref() != Some(grant) {
                    changes.push(guard_change(grant, "+"));
                }
            }
            if let Some(prev) = &prev_grant {
                if grant.as_ref() != Some(prev) {
                    changes.push(guard_change(prev, "-"));
                }
            }
            Ok(ProviderPreview { changes, warnings })
        }
        None => {
            let record = store
                .load_record()
                .map_err(CommandError::from)?
                .ok_or_else(|| CommandError::new("bad_request", "当前没有应用中的自配置"))?;
            let current = store.read_settings().map_err(CommandError::from)?;
            let restored = plan_restore(current.as_deref(), record.before_text.as_deref())
                .map_err(CommandError::from)?;
            let mut changes = vec![];
            if let Some(change) = settings_change(restored.as_deref(), current.as_deref()) {
                changes.push(change);
            }
            if let Some(grant) = record.guard.as_ref().filter(|_| guarded) {
                changes.push(guard_change(grant, "+"));
            }
            Ok(ProviderPreview { changes, warnings: vec![] })
        }
    }
}

#[tauri::command]
pub async fn provider_apply(
    state: State<'_, AppState>,
    profile_id: String,
) -> Result<ProviderResult, CommandError> {
    provider_apply_inner(&state, profile_id).await
}

async fn provider_apply_inner(
    state: &AppState,
    profile_id: String,
) -> Result<ProviderResult, CommandError> {
    let mode = claude_mode(state).await?;
    let guarded = *mode == Some(true);
    let _lock = state.provider_lock.lock().await;
    if guarded {
        sync_pending_provider_guard(state).await?;
    }
    let store = &state.provider;
    let profiles = store.load_profiles().map_err(CommandError::from)?;
    let profile = profiles
        .iter()
        .find(|p| p.id == profile_id)
        .cloned()
        .ok_or_else(|| CommandError::new("not_found", "配置不存在"))?;
    let record = store.load_record().map_err(CommandError::from)?;
    let current = store.read_settings().map_err(CommandError::from)?;
    let plan = plan_apply(
        current.as_deref(),
        record.as_ref().map(|r| r.before_text.as_deref()),
        &profile,
    )
    .map_err(CommandError::from)?;
    let parsed = parse_base_url(&profile.base_url).map_err(CommandError::from)?;
    let prev_grant = record.as_ref().and_then(|r| r.guard.clone());
    let decision = if guarded {
        ensure_grant(&state.guard, &profile, &parsed, prev_grant.as_ref()).await?
    } else {
        store.mark_guard_pending(prev_grant.as_ref())?;
        GrantDecision { grant: None, add: false }
    };
    let grant = decision.grant.clone();
    let new_record = AppliedRecord {
        profile_id: profile.id.clone(),
        applied_at_ms: now_ms(),
        before_text: plan.base.clone(),
        guard: grant.clone(),
    };
    if let Err(e) = store.save_record(&new_record) {
        undo_apply(store, &state.guard, record.as_ref(), &decision).await;
        return Err(CommandError::from(e));
    }
    if let Err(e) = store.write_settings(Some(&plan.after)) {
        undo_apply(store, &state.guard, record.as_ref(), &decision).await;
        return Err(CommandError::from(e));
    }
    let mut warnings = vec![];
    if let Some(prev) = prev_grant.filter(|_| guarded) {
        if grant.as_ref() != Some(&prev) && remove_grant(&state.guard, &prev).await.is_err() {
            warnings.push(format!("未能从 ClaudeGuard 移除 {}，请在 ClaudeGuard 中手动移除", prev.host));
        }
    }
    Ok(ProviderResult { state: store.state_for_mode(guarded).map_err(CommandError::from)?, warnings })
}

#[tauri::command]
pub async fn provider_restore(state: State<'_, AppState>) -> Result<ProviderResult, CommandError> {
    provider_restore_inner(&state).await
}

async fn provider_restore_inner(state: &AppState) -> Result<ProviderResult, CommandError> {
    let mode = claude_mode(state).await?;
    let guarded = *mode == Some(true);
    let _lock = state.provider_lock.lock().await;
    if guarded {
        sync_pending_provider_guard(state).await?;
    }
    let store = &state.provider;
    let record = store
        .load_record()
        .map_err(CommandError::from)?
        .ok_or_else(|| CommandError::new("bad_request", "当前没有应用中的自配置"))?;
    let current = store.read_settings().map_err(CommandError::from)?;
    let restored =
        plan_restore(current.as_deref(), record.before_text.as_deref()).map_err(CommandError::from)?;
    if !guarded {
        store.mark_guard_pending(record.guard.as_ref())?;
    }
    store.write_settings(restored.as_deref()).map_err(CommandError::from)?;
    let mut warnings = vec![];
    if let Some(grant) = record.guard.as_ref().filter(|_| guarded) {
        if remove_grant(&state.guard, grant).await.is_err() {
            warnings.push(format!("未能从 ClaudeGuard 移除 {}，请在 ClaudeGuard 中手动移除", grant.host));
        }
    }
    store.delete_record().map_err(CommandError::from)?;
    Ok(ProviderResult { state: store.state_for_mode(guarded).map_err(CommandError::from)?, warnings })
}

#[tauri::command]
pub async fn open_external(state: State<'_, AppState>, url: String) -> Result<(), CommandError> {
    if !is_web_url(&url) {
        return Err(CommandError::new("bad_request", "只能打开 http 或 https 链接"));
    }
    let mode = state.claude_mode.read().await;
    if needs_guarded_browser(&url) && *mode != Some(false) {
        return Err(CommandError::new(
            "guard_required",
            "Claude 相关链接需在 ClaudeGuard 的隔离浏览器中打开",
        ));
    }
    std::process::Command::new("/usr/bin/open")
        .arg(&url)
        .status()
        .map_err(io_error)
        .and_then(|status| {
            if status.success() {
                Ok(())
            } else {
                Err(CommandError::new("io", "无法打开链接"))
            }
        })
}

async fn cached_git_bin(state: &AppState) -> PathBuf {
    let login_path = cached_login_path(state).await;
    if let Some(ref lp) = login_path {
        git_ops::cache_login_path(lp);
    }
    git_ops::resolve_git_bin(login_path.as_deref())
}

#[tauri::command]
pub async fn git_workspace_snapshot(
    state: State<'_, AppState>,
    cwd: String,
    max_depth: Option<u32>,
) -> Result<WorkspaceGitSnapshot, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    git_ops::read_workspace_git_snapshot(&git_bin, Path::new(&cwd), max_depth)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn git_workspace_file_statuses(
    state: State<'_, AppState>,
    cwd: String,
    max_depth: Option<u32>,
) -> Result<WorkspaceGitFileStatuses, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    git_ops::read_workspace_git_file_statuses(&git_bin, Path::new(&cwd), max_depth)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn git_commit_context(
    state: State<'_, AppState>,
    cwd: String,
    repo_rel_path: String,
) -> Result<crate::commit_context::CommitContext, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    crate::commit_context::collect(&git_bin, Path::new(&cwd), &repo_rel_path)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn git_file_diff(
    state: State<'_, AppState>,
    cwd: String,
    repo_rel_path: String,
    file_path: String,
    staged: bool,
    untracked: bool,
    commit_context: Option<bool>,
) -> Result<GitFileDiff, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    git_ops::read_file_diff_with_context(
        &git_bin,
        Path::new(&cwd),
        &repo_rel_path,
        &file_path,
        staged,
        untracked,
        commit_context.unwrap_or(false),
    )
    .await
    .map_err(CommandError::from)
}

#[tauri::command]
pub async fn git_diff_blame(
    state: State<'_, AppState>, cwd: String, repo_rel_path: String, file_path: String,
    source: Option<GitDiffContextSource>, expected_old_blob_oid: Option<String>,
    hunks: Vec<git_ops::GitDiffHunk>,
) -> Result<crate::git_blame::GitDiffBlame, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    crate::git_blame::read_diff_blame(&git_bin, Path::new(&cwd), &repo_rel_path, &file_path,
        source, expected_old_blob_oid.as_deref(), &hunks).await.map_err(CommandError::from)
}

#[tauri::command]
pub async fn git_file_blame(
    state: State<'_, AppState>,
    cwd: String,
    rel_path: String,
) -> Result<Vec<crate::git_blame::GitBlameRange>, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    crate::git_blame::read_file_blame(&git_bin, Path::new(&cwd), &rel_path)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn git_diff_context_lines(
    state: State<'_, AppState>,
    cwd: String,
    repo_rel_path: String,
    file_path: String,
    source: GitDiffContextSource,
    start_line: u32,
    end_line: u32,
    expected_old_blob_oid: Option<String>,
) -> Result<GitDiffContextLines, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    git_ops::read_diff_context_lines(
        &git_bin,
        Path::new(&cwd),
        &repo_rel_path,
        &file_path,
        source,
        start_line,
        end_line,
        expected_old_blob_oid.as_deref(),
    )
    .await
    .map_err(CommandError::from)
}

#[tauri::command]
pub async fn git_file_action(
    state: State<'_, AppState>,
    cwd: String,
    repo_rel_path: String,
    action: String,
    file_path: Option<String>,
    untracked: Option<bool>,
    expected_worktree_hash: Option<String>,
) -> Result<GitActionResult, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    git_ops::perform_git_file_action_with_options(
        &git_bin,
        Path::new(&cwd),
        &repo_rel_path,
        &action,
        file_path.as_deref(),
        untracked,
        expected_worktree_hash.as_deref(),
    )
    .await
    .map_err(CommandError::from)
}

#[tauri::command]
pub async fn git_commit(
    state: State<'_, AppState>,
    cwd: String,
    repo_rel_path: String,
    message: String,
    stage_all_if_empty: Option<bool>,
    files: Option<Vec<String>>,
    expected_branch: Option<String>,
) -> Result<GitCommitResult, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    git_ops::perform_git_commit(
        &git_bin,
        Path::new(&cwd),
        &repo_rel_path,
        &message,
        stage_all_if_empty,
        files,
        expected_branch.as_deref(),
    )
    .await
    .map_err(CommandError::from)
}

#[tauri::command]
pub async fn git_stash_list(
    state: State<'_, AppState>,
    cwd: String,
    repo_rel_path: String,
) -> Result<Vec<crate::git_stash::Entry>, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    crate::git_stash::list(&git_bin, Path::new(&cwd), &repo_rel_path)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn git_stash(
    state: State<'_, AppState>,
    cwd: String,
    repo_rel_path: String,
    request: crate::git_stash::Request,
) -> Result<GitActionResult, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    crate::git_stash::execute(&git_bin, Path::new(&cwd), &repo_rel_path, request)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn git_index_stamps(
    state: State<'_, AppState>,
    cwd: String,
    repos: Vec<String>,
) -> Result<Vec<String>, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    let cwd_path = Path::new(&cwd);
    let mut paths = Vec::with_capacity(repos.len());
    for rel in &repos {
        paths.push(git_ops::resolve_repo_path(cwd_path, rel)?);
    }
    let mut set = tokio::task::JoinSet::new();
    for (idx, path) in paths.into_iter().enumerate() {
        let bin = git_bin.clone();
        set.spawn(async move { (idx, git_ops::compute_repo_state_stamp(&bin, &path).await) });
    }
    let mut out = vec![String::new(); repos.len()];
    while let Some(joined) = set.join_next().await {
        let (idx, stamp) = joined.map_err(io_error)?;
        if let Some(slot) = out.get_mut(idx) {
            *slot = stamp;
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn git_merge(
    state: State<'_, AppState>,
    cwd: String,
    repo_rel_path: String,
    request: crate::git_merge::Request,
) -> Result<Option<crate::git_merge::Conflict>, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    crate::git_merge::execute(&git_bin, Path::new(&cwd), &repo_rel_path, request)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn git_sync(
    state: State<'_, AppState>,
    cwd: String,
    repo_rel_path: String,
    action: String,
) -> Result<GitSyncResult, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    git_ops::perform_git_sync(&git_bin, Path::new(&cwd), &repo_rel_path, &action)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn review_capture_trees(
    state: State<'_, AppState>,
    cwd: String,
) -> Result<WorkspaceTreeCapture, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    review_ledger::capture_workspace_trees(&git_bin, Path::new(&cwd))
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn review_tree_diff_files(
    state: State<'_, AppState>,
    cwd: String,
    repo_rel_path: String,
    base_tree: String,
    target_tree: Option<String>,
) -> Result<TreeDiffFiles, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    review_ledger::diff_tree_files(
        &git_bin,
        Path::new(&cwd),
        &repo_rel_path,
        &base_tree,
        target_tree.as_deref(),
    )
    .await
    .map_err(CommandError::from)
}

#[tauri::command]
pub async fn review_tree_file_diff(
    state: State<'_, AppState>,
    cwd: String,
    repo_rel_path: String,
    base_tree: String,
    target_tree: Option<String>,
    file_path: String,
    old_path: Option<String>,
) -> Result<TreeFileDiff, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    review_ledger::diff_tree_file(
        &git_bin,
        Path::new(&cwd),
        &repo_rel_path,
        &base_tree,
        target_tree.as_deref(),
        &file_path,
        old_path.as_deref(),
    )
    .await
    .map_err(CommandError::from)
}

#[tauri::command]
pub async fn review_restore_tree(
    state: State<'_, AppState>,
    cwd: String,
    repo_rel_path: String,
    target_tree: String,
    files: Option<Vec<String>>,
    excluded_paths: Option<Vec<String>>,
) -> Result<TreeRestoreResult, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    review_ledger::restore_tree(
        &git_bin,
        Path::new(&cwd),
        &repo_rel_path,
        &target_tree,
        files,
        excluded_paths,
    )
    .await
    .map_err(CommandError::from)
}

#[tauri::command]
pub async fn worktree_candidates(
    state: State<'_, AppState>,
    cwd: String,
) -> Result<WorktreeCandidates, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    worktree::list_candidates(&git_bin, Path::new(&cwd))
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn worktree_create(
    state: State<'_, AppState>,
    args: WorktreeCreateArgs,
) -> Result<WorktreeCreateResult, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    worktree::create(&git_bin, args)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn worktree_status(
    state: State<'_, AppState>,
    cwd: String,
    name: String,
    branch: String,
    repos: Vec<String>,
) -> Result<Vec<WorktreeRepoStatus>, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    worktree::status(&git_bin, Path::new(&cwd), &name, &branch, &repos)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn worktree_remove(
    state: State<'_, AppState>,
    args: WorktreeRemoveArgs,
) -> Result<WorktreeRemoveResult, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    worktree::remove(&git_bin, args)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn git_branches(
    state: State<'_, AppState>,
    cwd: String,
    repo_rel_path: String,
) -> Result<crate::git_branches::GitBranchInfo, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    crate::git_branches::info(&git_bin, Path::new(&cwd), &repo_rel_path)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn git_prepare_branch(
    state: State<'_, AppState>,
    cwd: String,
    repo_rel_path: String,
    plan: crate::git_branches::GitCreatePlan,
) -> Result<String, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    crate::git_branches::prepare(&git_bin, Path::new(&cwd), &repo_rel_path, plan)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn git_create_branch(
    state: State<'_, AppState>,
    cwd: String,
    repo_rel_path: String,
    plan: crate::git_branches::GitCreatePlan,
    oid: String,
) -> Result<(), CommandError> {
    let git_bin = cached_git_bin(&state).await;
    crate::git_branches::create(&git_bin, Path::new(&cwd), &repo_rel_path, plan, &oid)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn git_switch_branch(
    state: State<'_, AppState>,
    cwd: String,
    repo_rel_path: String,
    ref_name: String,
) -> Result<(), CommandError> {
    let git_bin = cached_git_bin(&state).await;
    crate::git_branches::switch(&git_bin, Path::new(&cwd), &repo_rel_path, &ref_name)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn git_merge_preview(
    state: State<'_, AppState>,
    cwd: String,
    repo_rel_path: String,
    branch: String,
    source: String,
) -> Result<crate::git_branches::merge::Preview, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    crate::git_branches::merge::preview(&git_bin, Path::new(&cwd), &repo_rel_path, &branch, &source)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn git_merge_branch(
    state: State<'_, AppState>,
    cwd: String,
    repo_rel_path: String,
    plan: crate::git_branches::merge::Plan,
) -> Result<GitSyncResult, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    crate::git_branches::merge::execute(&git_bin, Path::new(&cwd), &repo_rel_path, plan)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn git_push_preview(
    state: State<'_, AppState>,
    cwd: String,
    repo_rel_path: String,
    target: crate::git_branches::GitPushTarget,
) -> Result<crate::git_branches::GitPushPreview, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    crate::git_branches::push_preview(&git_bin, Path::new(&cwd), &repo_rel_path, target)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn git_push_target(
    state: State<'_, AppState>,
    cwd: String,
    repo_rel_path: String,
    target: crate::git_branches::GitPushTarget,
    expected_head: String,
) -> Result<GitSyncResult, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    crate::git_branches::push_target(
        &git_bin,
        Path::new(&cwd),
        &repo_rel_path,
        target,
        &expected_head,
    )
    .await
    .map_err(CommandError::from)
}

#[tauri::command]
pub async fn git_changed_count(
    state: State<'_, AppState>,
    cwd: String,
) -> Result<usize, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    crate::git_branches::changed_count(&git_bin, Path::new(&cwd))
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn git_commit_log(
    state: State<'_, AppState>,
    cwd: String,
    repo_rel_path: String,
    limit: Option<u32>,
    skip: Option<u32>,
    target_ref: Option<String>,
    exclude_refs: Option<Vec<String>>,
    first_parent: Option<bool>,
) -> Result<crate::git_commits::GitCommitLogPage, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    crate::git_commits::log_page(
        &git_bin,
        Path::new(&cwd),
        &repo_rel_path,
        limit,
        skip,
        target_ref.as_deref(),
        exclude_refs.as_deref(),
        first_parent.unwrap_or(false),
    )
    .await
    .map_err(CommandError::from)
}

#[tauri::command]
pub async fn git_compare_branch(
    state: State<'_, AppState>,
    cwd: String,
    repo_rel_path: String,
    base_ref: String,
    target_ref: String,
) -> Result<crate::git_commits::BranchComparison, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    crate::git_commits::compare_branch(&git_bin, Path::new(&cwd), &repo_rel_path, &base_ref, &target_ref)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn git_commit_detail(
    state: State<'_, AppState>,
    cwd: String,
    repo_rel_path: String,
    hash: String,
) -> Result<crate::git_commits::GitCommitDetail, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    crate::git_commits::commit_detail(&git_bin, Path::new(&cwd), &repo_rel_path, &hash)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn git_reset_commit(
    state: State<'_, AppState>,
    cwd: String,
    repo_rel_path: String,
    target_hash: String,
    mode: crate::git_commits::GitResetMode,
    expected_head: String,
    expected_branch: Option<String>,
) -> Result<GitActionResult, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    crate::git_commits::reset_commit(
        &git_bin,
        Path::new(&cwd),
        &repo_rel_path,
        &target_hash,
        mode,
        &expected_head,
        expected_branch.as_deref(),
    )
    .await
    .map_err(CommandError::from)
}

#[tauri::command]
pub async fn git_revert_commit(
    state: State<'_, AppState>,
    cwd: String,
    repo_rel_path: String,
    target_hash: String,
    expected_head: String,
    expected_branch: Option<String>,
) -> Result<GitCommitResult, CommandError> {
    let git_bin = cached_git_bin(&state).await;
    crate::git_commits::revert_commit(
        &git_bin,
        Path::new(&cwd),
        &repo_rel_path,
        &target_hash,
        &expected_head,
        expected_branch.as_deref(),
    )
    .await
    .map_err(CommandError::from)
}

#[cfg(target_os = "macos")]
fn macos_glass_effects(dark: bool) -> &'static [tauri::window::Effect] {
    use tauri::window::Effect;
    // Both palettes use behind-window NSVisualEffectView vibrancy so windowed
    // behind-window blur (CABackdropLayer) and native fullscreen wallpaper
    // vibrancy (CAChameleonLayer) stay visually consistent across macOS 13–26+.
    // - Dark uses Titlebar (80% neutral #3c3c3c over r=30 blur, zero saturation
    //   boost): avoids NSGlassEffectView collapsing to solid black in fullscreen
    //   Spaces and avoids Dark Sidebar's 2.4x saturation blue cast.
    // - Light uses Sidebar (84% soft white + 0.915 darken clamp over r=30 blur):
    //   avoids HeaderView washing out to flat white over light windows in
    //   windowed mode so windowed and fullscreen share the same frosted contrast
    //   under the pearlescent --glass-window-bg veil.
    if dark {
        &[Effect::Titlebar]
    } else {
        &[Effect::Sidebar]
    }
}

#[tauri::command]
pub fn set_window_material(
    window: tauri::WebviewWindow,
    glass: bool,
    dark: bool,
) -> Result<bool, CommandError> {
    let _ = window.set_theme(Some(if dark {
        tauri::Theme::Dark
    } else {
        tauri::Theme::Light
    }));
    #[cfg(target_os = "macos")]
    {
        use tauri::window::{EffectState, EffectsBuilder};
        if glass {
            let config = EffectsBuilder::new()
                .effects(macos_glass_effects(dark).iter().copied())
                .state(EffectState::Active)
                .build();
            window.set_effects(Some(config)).map_err(|error| CommandError {
                code: "window_material_error".to_string(),
                message: error.to_string(),
            })?;
            return Ok(true);
        }
        window.set_effects(None).map_err(|error| CommandError {
            code: "window_material_error".to_string(),
            message: error.to_string(),
        })?;
        Ok(false)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = glass;
        Ok(false)
    }
}

#[cfg(test)]
#[path = "claude_mode_tests.rs"]
mod claude_mode_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn antigravity_sessions_hide_delegated_children_only() {
        struct TestRoot(std::path::PathBuf);
        impl Drop for TestRoot {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let root = TestRoot(std::env::temp_dir().join(crate::history::new_uuid_v4()));
        let history = crate::external_subagent::History::new(root.0.clone());
        history.hide("delegated-child");
        assert!(session_visible("antigravity", "user-session", &history));
        assert!(!session_visible("antigravity", "delegated-child", &history));
        assert!(!session_visible("antigravity", "DELEGATED-CHILD", &history));
        assert!(session_visible("claude", "delegated-child", &history));
        assert!(session_visible("codex", "delegated-child", &history));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_glass_keeps_windowed_and_fullscreen_vibrancy_consistent() {
        use tauri::window::Effect;
        assert!(matches!(
            macos_glass_effects(false),
            [Effect::Sidebar]
        ));
        assert!(matches!(
            macos_glass_effects(true),
            [Effect::Titlebar]
        ));
    }
}
