use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::State;
use tokio::io::AsyncReadExt;
use tokio::sync::OnceCell;

use crate::acp::{self, AcpConfigChoice, AcpManager, AcpSessionInfo, AcpStartArgs};
use crate::cli_env::{build_child_env, cli_command, effective_claude_bin, read_login_path};
use crate::harness::{self, AcpLaunch};
use crate::extensions::{self, ExtensionsSnapshot};
use crate::external_links::{is_web_url, needs_guarded_browser};
use crate::git_ops::{
    self, GitActionResult, GitCommitResult, GitError, GitFileDiff, GitSyncResult,
    WorkspaceGitSnapshot,
};
use crate::guard::{fetch_status, GuardClient, GuardError, GuardStatus};
use crate::history::{self, LoadedSession, RewoundSession, SessionSummary};
use crate::project_files::{
    self, FileMeta, ImageFile, ProjectFileError, WorkspaceFileContent, WorkspaceFileEntry,
};
use crate::protocol::{ImageInput, UiMode};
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
    pub guard: GuardClient,
    pub sessions: SessionManager,
    pub acp: AcpManager,
    pub router: router::Hub,
    pub status: Mutex<Option<GuardStatus>>,
    pub login_path: OnceCell<Option<String>>,
    pub login_env: OnceCell<Option<HashMap<String, String>>>,
    pub base_env: HashMap<String, String>,
    pub projects_root: PathBuf,
    pub provider: ProviderStore,
    pub provider_lock: tokio::sync::Mutex<()>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandError {
    pub code: String,
    pub message: String,
}

impl CommandError {
    fn new(code: &str, message: impl Into<String>) -> Self {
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
        Some(status) if status.reachable => Err(CommandError::new(
            "gate_closed",
            format!(
                "Guard 闸门关闭，消息不会发出 · {}",
                status.reason.unwrap_or_default()
            ),
        )),
        Some(status) => Err(CommandError::new(
            "guard_unreachable",
            status.reason.unwrap_or_else(|| "ClaudeGuard 未运行".into()),
        )),
        None => Err(CommandError::new("guard_unreachable", "正在检查 ClaudeGuard 状态，请稍后再试")),
    }
}

async fn child_env(state: &AppState, payload_env: &crate::cli_env::GuardCliEnv) -> HashMap<String, String> {
    let shell = state.base_env.get("SHELL").cloned().unwrap_or_else(|| "/bin/zsh".into());
    let login_path = state
        .login_path
        .get_or_init(|| async { read_login_path(&shell).await })
        .await
        .clone();
    build_child_env(&state.base_env, login_path.as_deref(), payload_env)
}

#[tauri::command]
pub async fn guard_status(state: State<'_, AppState>) -> Result<GuardStatus, CommandError> {
    let status = fetch_status(&state.guard).await;
    *state.status.lock().unwrap() = Some(status.clone());
    Ok(status)
}

#[tauri::command]
pub async fn open_guard_app() -> Result<(), CommandError> {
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

#[tauri::command]
pub async fn guard_login_terminal(state: State<'_, AppState>, cwd: String) -> Result<(), CommandError> {
    state.guard.launch_terminal(&cwd).await.map_err(CommandError::from)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthStatus {
    pub logged_in: bool,
    pub auth_method: Option<String>,
}

#[tauri::command]
pub async fn cli_auth_status(state: State<'_, AppState>, cwd: String) -> Result<AuthStatus, CommandError> {
    let payload = state.guard.cli_env().await.map_err(CommandError::from)?;
    if !payload.gate.open {
        return Err(CommandError::new(
            "gate_closed",
            format!("守卫闸门未开放（{}），已阻止启动。", payload.gate.reason),
        ));
    }
    let bin = claude_bin(&payload)?;
    let env = child_env(&state, &payload.cli).await;
    let args = ["auth".to_string(), "status".to_string()];
    let mut command = cli_command(Path::new(&bin), &args, Path::new(&cwd), &env)
        .map_err(|e| CommandError::new("guard_rejected", e.to_string()))?;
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
    let Ok(payload) = state.guard.cli_env().await else {
        return Ok(None);
    };
    if !payload.gate.open {
        return Ok(None);
    }
    let Ok(bin) = claude_bin(&payload) else {
        return Ok(None);
    };
    let env = child_env(&state, &payload.cli).await;
    let dir = if !cwd.is_empty() && Path::new(&cwd).is_dir() {
        PathBuf::from(&cwd)
    } else {
        dirs::home_dir()
            .filter(|p| p.is_dir())
            .unwrap_or_else(|| PathBuf::from("/tmp"))
    };
    let args = ["--version".to_string()];
    let Ok(mut command) = cli_command(Path::new(&bin), &args, &dir, &env) else {
        return Ok(None);
    };
    let Ok(Ok(output)) = tokio::time::timeout(
        CLI_VERSION_TIMEOUT,
        command.stdin(Stdio::null()).output(),
    )
    .await
    else {
        return Ok(None);
    };
    if !output.status.success() {
        return Ok(None);
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    Ok((!text.is_empty()).then_some(text))
}

fn claude_bin(payload: &crate::guard::CliEnvPayload) -> Result<String, CommandError> {
    let reported = payload
        .claude_bin
        .clone()
        .ok_or_else(|| CommandError::new("claude_not_found", "未检测到 Claude Code CLI，请先安装 claude"))?;
    Ok(effective_claude_bin(&reported))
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
    state: State<'_, AppState>, path: String, protected_paths: Vec<PathBuf>,
) -> Result<String, CommandError> {
    let workspaces = state.router.workspaces.clone();
    tokio::task::spawn_blocking(move || workspaces.validate(Path::new(&path), &protected_paths))
        .await.map_err(io_error)?
        .map(|directory| directory.to_string_lossy().into_owned())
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
    state: State<'_, AppState>, query: String, sessions: Vec<router::search::Target>,
) -> Result<router::search::ResultSet, CommandError> {
    let mut claude = Vec::new();
    let mut codex = Vec::new();
    let mut result = router::search::ResultSet::default();
    let mut seen = std::collections::HashSet::new();
    for session in sessions {
        if !seen.insert(session.session_id.clone()) { continue; }
        let cwd = session.path.as_deref().map(Path::new).unwrap_or(Path::new(""));
        if seen.len() > router::search::MAX_SESSIONS || query.len() > 2_048
            || state.router.workspaces.is_router(cwd, &session.harness, session.native_id.as_deref()) {
            result.unavailable.push(session.session_id);
        } else {
            match session.harness.as_str() {
                "claude" => claude.push(session),
                "codex" => codex.push(session),
                _ => result.unavailable.push(session.session_id),
            }
        }
    }
    let root = state.projects_root.clone();
    let claude_query = query.clone();
    let claude_results = tokio::task::spawn_blocking(move || router::search::claude(&root, &claude_query, claude));
    if !codex.is_empty() {
        if let Ok(launch) = acp_launch(&state, "codex").await {
            result.merge(acp::codex::search_history(&launch, &query, codex).await);
        } else {
            result.unavailable.extend(codex.into_iter().map(|target| target.session_id));
        }
    }
    result.merge(claude_results.await.map_err(io_error)?);
    Ok(result)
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
#[allow(clippy::too_many_arguments)]
pub async fn start_session(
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
    forward_subagent_text: Option<bool>,
    prompt_suggestions: Option<bool>,
    disable_slash_commands: Option<bool>,
    strict_mcp_config: Option<bool>,
    session_name: Option<String>,
    pin_effort: Option<bool>,
    router: Option<bool>,
) -> Result<(), CommandError> {
    if !Path::new(&cwd).is_dir() {
        return Err(CommandError::new("bad_request", format!("工作目录不存在：{cwd}")));
    }
    let routing = reserve_router(&state, &tab_id, "claude", Path::new(&cwd), resume_session_id.as_deref(), router.unwrap_or(false)).await?;
    let payload = state
        .guard
        .register_session(CLIENT_NAME, &cwd, resume_session_id.as_deref())
        .await
        .map_err(CommandError::from)?;
    *state.status.lock().unwrap() = Some(GuardStatus::from_payload(&payload));
    let bin = claude_bin(&payload)?;
    let env = child_env(&state, &payload.cli).await;
    state
        .sessions
        .start_with_router(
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
                forward_subagent_text: forward_subagent_text.unwrap_or(false),
                prompt_suggestions: prompt_suggestions.unwrap_or(false),
                disable_slash_commands: disable_slash_commands.unwrap_or(false),
                strict_mcp_config: strict_mcp_config.unwrap_or(false),
                session_name,
                pin_effort: pin_effort.unwrap_or(false),
            },
            &env,
            Path::new(&bin),
            routing,
        )
        .await
        .map_err(CommandError::from)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImagePayload {
    pub media_type: String,
    pub data: String,
}

#[tauri::command]
pub async fn send_user_message(
    state: State<'_, AppState>,
    tab_id: String,
    text: String,
    images: Vec<ImagePayload>,
    router_mode: Option<TurnMode>,
) -> Result<(), CommandError> {
    ensure_launchable(&state)?;
    let images: Vec<ImageInput> = images
        .into_iter()
        .map(|image| ImageInput {
            media_type: image.media_type,
            data: image.data,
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

async fn acp_launch(state: &AppState, id: &str) -> Result<AcpLaunch, CommandError> {
    let spec = harness::acp_harness(id).ok_or_else(|| CommandError::new("bad_request", "未知的运行环境"))?;
    let shell = state.base_env.get("SHELL").cloned().unwrap_or_else(|| "/bin/zsh".into());
    let login = state.login_env.get_or_init(|| async { harness::read_login_env(&shell).await }).await;
    let env = harness::user_env(&state.base_env, login.as_ref());
    #[cfg(debug_assertions)]
    let override_bin = std::env::var_os(if id == "codex" { "HELM_CODEX_BIN" } else { "HELM_ACP_BIN_ANTIGRAVITY" }).map(PathBuf::from);
    #[cfg(not(debug_assertions))]
    let override_bin: Option<PathBuf> = None;
    let bin = match override_bin {
        Some(path) if path.is_file() => Some(path),
        Some(_) => None,
        None => harness::find_in_path(spec.bin_name, env.get("PATH").map(String::as_str).unwrap_or("")),
    }.ok_or_else(|| CommandError::new("harness_missing", spec.install_hint))?;
    Ok(AcpLaunch { bin, args: spec.acp_args.iter().map(|s| s.to_string()).collect(), env })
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

fn version_in_output(text: &str) -> Option<String> {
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
            return Ok(HarnessStatus { id: spec.id.into(), label: spec.label.into(), installed: false, bin_path: None, version: None });
        }
        Err(error) => return Err(error),
    };
    let result = tokio::time::timeout(Duration::from_secs(5), tokio::process::Command::new(&launch.bin)
        .arg("--version").env_clear().envs(&launch.env).stdin(Stdio::null()).stderr(Stdio::null())
        .kill_on_drop(true).output()).await;
    let version = result.ok().and_then(Result::ok).filter(|o| o.status.success())
        .and_then(|o| version_in_output(&String::from_utf8_lossy(&o.stdout)));
    Ok(HarnessStatus {
        id: spec.id.into(), label: spec.label.into(), installed: true,
        bin_path: Some(launch.bin.to_string_lossy().into_owned()), version,
    })
}

#[tauri::command]
pub async fn acp_start(state: State<'_, AppState>, tab_id: String, harness: String, cwd: String, resume_session_id: Option<String>, resume_without_replay: Option<bool>, dangerously_skip_permissions: Option<bool>, initial_config: Vec<AcpConfigChoice>, router: Option<bool>) -> Result<(), CommandError> {
    if !Path::new(&cwd).is_dir() {
        return Err(CommandError::new("bad_request", format!("工作目录不存在：{cwd}")));
    }
    let spec = harness::acp_harness(&harness).ok_or_else(|| CommandError::new("bad_request", "未知的运行环境"))?;
    let routing = reserve_router(&state, &tab_id, spec.id, Path::new(&cwd), resume_session_id.as_deref(), router.unwrap_or(false)).await?;
    let launch = acp_launch(&state, &harness).await?;
    state.acp.start_with_router(AcpStartArgs { tab_id, cwd: cwd.into(), resume_session_id, resume_without_replay: resume_without_replay.unwrap_or(false), dangerously_skip_permissions: dangerously_skip_permissions.unwrap_or(false), initial_config }, &launch, routing).await.map_err(CommandError::from)
}

#[tauri::command]
pub async fn acp_prompt(state: State<'_, AppState>, tab_id: String, text: String, images: Vec<ImagePayload>, router_mode: Option<TurnMode>) -> Result<(), CommandError> {
    let images: Vec<_> = images.into_iter().map(|image| ImageInput { media_type: image.media_type, data: image.data }).collect();
    state.acp.prompt_with_router(&tab_id, &text, &images, router_mode).await.map_err(CommandError::from)
}

#[tauri::command]
pub async fn acp_respond_permission(state: State<'_, AppState>, tab_id: String, request_id: String, option_id: Option<String>) -> Result<(), CommandError> {
    state.acp.respond_permission(&tab_id, &request_id, option_id.as_deref()).await.map_err(CommandError::from)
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

#[tauri::command]
pub async fn acp_list_sessions(state: State<'_, AppState>, harness: String) -> Result<Vec<AcpSessionInfo>, CommandError> {
    let launch = acp_launch(&state, &harness).await?;
    let cwd = dirs::home_dir().filter(|p| p.is_dir()).unwrap_or_else(|| PathBuf::from("/tmp"));
    if harness == "codex" { return Err(CommandError::new("bad_request", "请使用 Codex 历史列表")); }
    let mut sessions = acp::list_sessions(&launch, &cwd).await?;
    sessions.retain(|session| !state.router.workspaces.is_router(Path::new(&session.cwd), &harness, Some(&session.session_id)));
    Ok(sessions)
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
    let launch = acp_launch(&state, &harness).await?;
    if harness == "codex" {
        if message_id.is_some() {
            return Err(CommandError::new("bad_request", "Codex 暂不支持按轮次分叉"));
        }
        return acp::codex::fork(&launch, Path::new(&cwd), &session_id).await.map_err(CommandError::from);
    }
    acp::fork_session(&launch, Path::new(&cwd), &session_id, message_id).await.map_err(CommandError::from)
}

fn first_output_line(stdout: &str, stderr: &str) -> String {
    stdout.lines().chain(stderr.lines()).map(str::trim).find(|line| !line.is_empty())
        .unwrap_or("无法读取额度").to_string()
}

async fn run_harness_command(launch: &AcpLaunch, args: &[&str]) -> (bool, String, String) {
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
    let (ok, stdout, stderr) = run_harness_command(&launch, spec.models_args).await;
    let parsed = harness::parse_models_output(&stdout);
    if !ok && parsed.is_empty() {
        return Err(CommandError::new("models_failed", first_output_line(&stdout, &stderr)));
    }
    Ok(parsed)
}

#[tauri::command]
pub async fn harness_usage(state: State<'_, AppState>, harness: String) -> Result<harness::HarnessUsage, CommandError> {
    let spec = harness::acp_harness(&harness).ok_or_else(|| CommandError::new("bad_request", "未知的运行环境"))?;
    let launch = acp_launch(&state, &harness).await?;
    if harness == "codex" { return acp::codex::usage(&launch).await.map_err(CommandError::from); }
    let (success, stdout, stderr) = run_harness_command(&launch, spec.usage_args).await;
    if !success {
        return Err(CommandError::new("usage_unavailable", first_output_line(&stdout, &stderr)));
    }
    harness::parse_usage_output(&stdout).map_err(|_| CommandError::new("usage_unavailable", first_output_line(&stdout, &stderr)))
}

#[tauri::command]
pub async fn acp_delete_sessions(state: State<'_, AppState>, harness: String, session_ids: Vec<String>) -> Result<usize, CommandError> {
    if harness == "codex" { return Err(CommandError::new("bad_request", "仅支持在 Helm 中移除 Codex 会话")); }
    if session_ids.iter().any(|id| !harness::valid_session_id(id)) {
        return Err(CommandError::new("bad_request", "无效的会话 ID"));
    }
    if session_ids.is_empty() { return Ok(0); }
    let spec = harness::acp_harness(&harness).ok_or_else(|| CommandError::new("bad_request", "未知的运行环境"))?;
    let launch = acp_launch(&state, &harness).await?;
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
) -> Result<RewoundSession, CommandError> {
    let root = state.projects_root.clone();
    tokio::task::spawn_blocking(move || {
        history::rewind_session(&root, &session_id, target_uuid.as_deref(), user_turn_index)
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
    tokio::task::spawn_blocking(move || history::delete_session(&root, &session_id))
        .await
        .map_err(io_error)?
        .map_err(|message| CommandError::new("bad_request", message))
}

#[tauri::command]
pub async fn list_extensions(cwd: Option<String>) -> Result<ExtensionsSnapshot, CommandError> {
    let claude_root = dirs::home_dir().unwrap_or_default().join(".claude");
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
pub async fn search_workspace_files(
    cwd: String,
    query: String,
    show_hidden: bool,
    exact_type: Option<bool>,
) -> Result<Vec<WorkspaceFileEntry>, CommandError> {
    tokio::task::spawn_blocking(move || {
        if exact_type == Some(true) {
            project_files::search_java_types(Path::new(&cwd), &query, show_hidden)
        } else {
            project_files::search_workspace_files(Path::new(&cwd), &query, show_hidden)
        }
    })
    .await
    .map_err(io_error)?
    .map_err(CommandError::from)
}

#[tauri::command]
pub async fn read_workspace_file(
    cwd: String,
    rel_path: String,
) -> Result<WorkspaceFileContent, CommandError> {
    tokio::task::spawn_blocking(move || {
        project_files::read_workspace_file(Path::new(&cwd), &rel_path)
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
    if decision.add {
        if let Some(grant) = &decision.grant {
            let mut list = match grant.list.as_str() {
                LIST_CHAIN => chain,
                _ => direct.unwrap_or_default(),
            };
            list.push(grant.host.clone());
            guard.set_domain_list(&grant.list, &list).await.map_err(CommandError::from)?;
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

#[tauri::command]
pub async fn provider_state(state: State<'_, AppState>) -> Result<ProviderState, CommandError> {
    let _lock = state.provider_lock.lock().await;
    state.provider.state().map_err(CommandError::from)
}

#[tauri::command]
pub async fn provider_save_profile(
    state: State<'_, AppState>,
    input: ProfileInput,
) -> Result<ProviderState, CommandError> {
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
    store.state().map_err(CommandError::from)
}

#[tauri::command]
pub async fn provider_delete_profile(
    state: State<'_, AppState>,
    id: String,
) -> Result<ProviderState, CommandError> {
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
    store.state().map_err(CommandError::from)
}

#[tauri::command]
pub async fn provider_preview(
    state: State<'_, AppState>,
    profile_id: Option<String>,
) -> Result<ProviderPreview, CommandError> {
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
            if let Some(grant) = &record.guard {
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
    let _lock = state.provider_lock.lock().await;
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
    let decision = ensure_grant(&state.guard, &profile, &parsed, prev_grant.as_ref()).await?;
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
    if let Some(prev) = prev_grant {
        if grant.as_ref() != Some(&prev) && remove_grant(&state.guard, &prev).await.is_err() {
            warnings.push(format!("未能从 ClaudeGuard 移除 {}，请在 ClaudeGuard 中手动移除", prev.host));
        }
    }
    Ok(ProviderResult { state: store.state().map_err(CommandError::from)?, warnings })
}

#[tauri::command]
pub async fn provider_restore(state: State<'_, AppState>) -> Result<ProviderResult, CommandError> {
    let _lock = state.provider_lock.lock().await;
    let store = &state.provider;
    let record = store
        .load_record()
        .map_err(CommandError::from)?
        .ok_or_else(|| CommandError::new("bad_request", "当前没有应用中的自配置"))?;
    let current = store.read_settings().map_err(CommandError::from)?;
    let restored =
        plan_restore(current.as_deref(), record.before_text.as_deref()).map_err(CommandError::from)?;
    store.write_settings(restored.as_deref()).map_err(CommandError::from)?;
    let mut warnings = vec![];
    if let Some(grant) = &record.guard {
        if remove_grant(&state.guard, grant).await.is_err() {
            warnings.push(format!("未能从 ClaudeGuard 移除 {}，请在 ClaudeGuard 中手动移除", grant.host));
        }
    }
    store.delete_record().map_err(CommandError::from)?;
    Ok(ProviderResult { state: store.state().map_err(CommandError::from)?, warnings })
}

#[tauri::command]
pub async fn open_external(url: String) -> Result<(), CommandError> {
    if !is_web_url(&url) {
        return Err(CommandError::new("bad_request", "只能打开 http 或 https 链接"));
    }
    if needs_guarded_browser(&url) {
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

fn cached_git_bin(state: &AppState) -> PathBuf {
    let login_path = state.login_path.get().and_then(|p| p.as_deref());
    git_ops::resolve_git_bin(login_path)
}

#[tauri::command]
pub async fn git_workspace_snapshot(
    state: State<'_, AppState>,
    cwd: String,
    max_depth: Option<u32>,
) -> Result<WorkspaceGitSnapshot, CommandError> {
    let git_bin = cached_git_bin(&state);
    git_ops::read_workspace_git_snapshot(&git_bin, Path::new(&cwd), max_depth)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn git_commit_context(
    state: State<'_, AppState>,
    cwd: String,
    repo_rel_path: String,
) -> Result<crate::commit_context::CommitContext, CommandError> {
    crate::commit_context::collect(&cached_git_bin(&state), Path::new(&cwd), &repo_rel_path)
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
    let git_bin = cached_git_bin(&state);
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
pub async fn git_file_action(
    state: State<'_, AppState>,
    cwd: String,
    repo_rel_path: String,
    action: String,
    file_path: Option<String>,
    untracked: Option<bool>,
) -> Result<GitActionResult, CommandError> {
    let git_bin = cached_git_bin(&state);
    git_ops::perform_git_file_action(
        &git_bin,
        Path::new(&cwd),
        &repo_rel_path,
        &action,
        file_path.as_deref(),
        untracked,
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
) -> Result<GitCommitResult, CommandError> {
    let git_bin = cached_git_bin(&state);
    git_ops::perform_git_commit(
        &git_bin,
        Path::new(&cwd),
        &repo_rel_path,
        &message,
        stage_all_if_empty,
        files,
    )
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
    let git_bin = cached_git_bin(&state);
    git_ops::perform_git_sync(&git_bin, Path::new(&cwd), &repo_rel_path, &action)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn review_capture_trees(
    state: State<'_, AppState>,
    cwd: String,
) -> Result<WorkspaceTreeCapture, CommandError> {
    let git_bin = cached_git_bin(&state);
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
    let git_bin = cached_git_bin(&state);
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
    let git_bin = cached_git_bin(&state);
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
    let git_bin = cached_git_bin(&state);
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
    let git_bin = cached_git_bin(&state);
    worktree::list_candidates(&git_bin, Path::new(&cwd))
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn worktree_create(
    state: State<'_, AppState>,
    args: WorktreeCreateArgs,
) -> Result<WorktreeCreateResult, CommandError> {
    let git_bin = cached_git_bin(&state);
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
    let git_bin = cached_git_bin(&state);
    worktree::status(&git_bin, Path::new(&cwd), &name, &branch, &repos)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn worktree_remove(
    state: State<'_, AppState>,
    args: WorktreeRemoveArgs,
) -> Result<WorktreeRemoveResult, CommandError> {
    let git_bin = cached_git_bin(&state);
    worktree::remove(&git_bin, args)
        .await
        .map_err(CommandError::from)
}
