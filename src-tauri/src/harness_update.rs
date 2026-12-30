use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::{Output, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;
use tokio::task::JoinSet;

use crate::commands::{
    acp_launch, claude_mode, cli_working_dir, local_claude_launch, prepare_claude,
    version_in_output, AppState, ClaudeLaunch, CommandError,
};
use crate::harness::{self, AcpLaunch};

const BUILTIN_HARNESSES: [&str; 6] = ["claude", "codex", "antigravity", "pi", "opencode", "kimi"];

const CLI_VERSION_TIMEOUT: Duration = Duration::from_secs(10);
const POST_UPDATE_VERSION_TIMEOUT: Duration = Duration::from_secs(20);
const POST_UPDATE_VERSION_TOTAL_BUDGET: Duration = Duration::from_secs(35);
const POST_UPDATE_VERSION_RETRY_DELAYS: [Duration; 3] = [
    Duration::from_millis(300),
    Duration::from_millis(700),
    Duration::from_millis(1500),
];
const CHECK_CURL_TIMEOUT_SECS: u64 = 10;
const CLAUDE_CHANGELOG_TIMEOUT_SECS: u64 = 12;
const GITHUB_CHANGELOG_TIMEOUT_SECS: u64 = 12;
const ANTIGRAVITY_CHANGELOG_TIMEOUT_SECS: u64 = 15;
const UPDATE_TIMEOUT: Duration = Duration::from_secs(600);
const NETWORK_PROBE_TIMEOUT_SECS: u64 = 8;
const PROGRESS_THROTTLE: Duration = Duration::from_millis(150);
const MAX_CAPTURE_BYTES: usize = 256 * 1024;
const MAX_PROGRESS_CHARS: usize = 120;
const ANTIGRAVITY_LOCK_POLL_INTERVAL: Duration = Duration::from_secs(2);
const MAX_ERROR_CHARS: usize = 300;
const MAX_CHANGELOG_CHARS: usize = 3500;

const CLAUDE_OFFICIAL_BASE_URL: &str = "https://downloads.claude.ai/claude-code-releases";
const CLAUDE_GCS_BASE_URL: &str =
    "https://storage.googleapis.com/claude-code-dist-86c565f3-f756-42ad-8dfa-d59b1c096819/claude-code-releases";
const CLAUDE_NPM_LATEST_URL: &str = "https://registry.npmjs.org/@anthropic-ai/claude-code/latest";
const CLAUDE_CHANGELOG_RAW_URL: &str =
    "https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md";
const CLAUDE_RELEASE_URL: &str = "https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md";

const CODEX_NPM_LATEST_URL: &str = "https://registry.npmjs.org/@openai/codex/latest";
const CODEX_RELEASES_API_URL: &str =
    "https://api.github.com/repos/openai/codex/releases?per_page=8";
const CODEX_RELEASE_URL: &str = "https://github.com/openai/codex/releases";

const ANTIGRAVITY_CHANGELOG_RAW_URL: &str = "https://antigravity.google/docs/changelog.md";
const ANTIGRAVITY_RELEASE_URL: &str = "https://antigravity.google/docs/changelog/?tab=cli";

const PI_NPM_LATEST_URL: &str = "https://registry.npmjs.org/@mariozechner/pi-coding-agent/latest";
const PI_RELEASES_API_URL: &str = "https://api.github.com/repos/badlogic/pi-mono/releases/latest";
const PI_RELEASE_URL: &str = "https://github.com/badlogic/pi-mono/releases";

const OPENCODE_NPM_LATEST_URL: &str = "https://registry.npmjs.org/opencode-ai/latest";
const OPENCODE_RELEASES_API_URL: &str =
    "https://api.github.com/repos/anomalyco/opencode/releases/latest";
const OPENCODE_RELEASE_URL: &str = "https://github.com/anomalyco/opencode/releases";

const KIMI_TAG_PREFIX: &str = "@moonshot-ai/kimi-code@";
const KIMI_NPM_LATEST_URL: &str = "https://registry.npmjs.org/@moonshot-ai/kimi-code/latest";
const KIMI_RELEASES_API_URL: &str =
    "https://api.github.com/repos/MoonshotAI/kimi-code/releases?per_page=100";
const KIMI_RELEASE_URL: &str = "https://github.com/MoonshotAI/kimi-code/releases";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessUpdateCheck {
    pub id: String,
    pub name: String,
    pub installed: bool,
    pub current_version: Option<String>,
    pub latest_version: Option<String>,
    pub update_available: bool,
    pub can_update: bool,
    pub release_url: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessUpdateResult {
    pub id: String,
    pub success: bool,
    pub previous_version: Option<String>,
    pub new_version: Option<String>,
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub can_fallback_direct: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub can_retry_without_timeout: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessUpdateProgress {
    pub id: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessChangelog {
    pub id: String,
    pub version: Option<String>,
    pub notes: Option<String>,
    pub release_url: String,
    pub error: Option<String>,
}

#[derive(Clone, Copy)]
struct HarnessMeta {
    id: &'static str,
    name: &'static str,
    release_url: &'static str,
}

fn harness_meta(id: &str) -> Option<HarnessMeta> {
    match id {
        "claude" => Some(HarnessMeta {
            id: "claude",
            name: "Claude Code",
            release_url: CLAUDE_RELEASE_URL,
        }),
        "codex" => Some(HarnessMeta {
            id: "codex",
            name: "Codex",
            release_url: CODEX_RELEASE_URL,
        }),
        "antigravity" => Some(HarnessMeta {
            id: "antigravity",
            name: "Google Antigravity",
            release_url: ANTIGRAVITY_RELEASE_URL,
        }),
        "pi" => Some(HarnessMeta {
            id: "pi",
            name: "Pi",
            release_url: PI_RELEASE_URL,
        }),
        "opencode" => Some(HarnessMeta {
            id: "opencode",
            name: "OpenCode",
            release_url: OPENCODE_RELEASE_URL,
        }),
        "kimi" => Some(HarnessMeta {
            id: "kimi",
            name: "Kimi Code",
            release_url: KIMI_RELEASE_URL,
        }),
        _ => None,
    }
}

/// RAII lock guard preventing concurrent updates for the same harness ID.
struct UpdateGuard<'a> {
    set: &'a Mutex<HashSet<String>>,
    id: String,
}

impl<'a> UpdateGuard<'a> {
    fn acquire(set: &'a Mutex<HashSet<String>>, id: &str) -> Result<Self, CommandError> {
        let mut guard = set.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if !guard.insert(id.to_string()) {
            return Err(CommandError::new(
                "already_updating",
                "该运行环境正在更新中，请稍候",
            ));
        }
        Ok(Self {
            set,
            id: id.to_string(),
        })
    }
}

impl Drop for UpdateGuard<'_> {
    fn drop(&mut self) {
        let mut guard = self.set.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.remove(&self.id);
    }
}

#[derive(Clone)]
enum TargetHarness {
    Builtin(HarnessMeta),
    Plugin { id: String, name: String },
}

#[tauri::command]
pub async fn harness_check_updates(
    state: State<'_, AppState>,
    harnesses: Option<Vec<String>>,
) -> Result<Vec<HarnessUpdateCheck>, CommandError> {
    let targets = resolve_target_harnesses(&state, harnesses)?;
    if targets.is_empty() {
        return Ok(Vec::new());
    }

    let mut claude_index = None;
    let mut other_targets = Vec::new();
    for (idx, target) in targets.iter().enumerate() {
        match target {
            TargetHarness::Builtin(meta) if meta.id == "claude" => {
                claude_index = Some(idx);
            }
            other => other_targets.push((idx, other.clone())),
        }
    }

    let claude_fut = async {
        match claude_index {
            Some(idx) => Some((idx, check_claude(&state).await)),
            None => None,
        }
    };

    let others_fut = async {
        let mut immediate = Vec::new();
        let mut join_set = JoinSet::new();

        for (idx, target) in other_targets {
            match target {
                TargetHarness::Builtin(meta) => match acp_launch(&state, meta.id).await {
                    Ok(launch) => {
                        let version_bin = resolve_acp_version_bin(meta.id, &launch);
                        join_set.spawn(async move {
                            let check = check_acp_harness(meta, &version_bin, &launch.env).await;
                            (idx, check)
                        });
                    }
                    Err(err) if err.code == "harness_missing" => {
                        immediate.push((idx, uninstalled_check(meta)));
                    }
                    Err(err) => {
                        immediate.push((idx, error_check(meta, false, &err.message)));
                    }
                },
                TargetHarness::Plugin { id, name } => {
                    let plugin_info = crate::plugins::update_plugin(&state, &id);
                    let Some(plugin_info) = plugin_info else {
                        immediate.push((idx, plugin_error_check(&id, &name, false, "未找到该运行环境插件")));
                        continue;
                    };
                    if !plugin_info.ready {
                        immediate.push((idx, plugin_uninstalled_check(&id, &plugin_info.name)));
                        continue;
                    }
                    if !plugin_info.supports_updates {
                        immediate.push((
                            idx,
                            plugin_error_check(&id, &plugin_info.name, true, "该插件未声明更新检测能力"),
                        ));
                        continue;
                    }
                    match acp_launch(&state, &id).await {
                        Ok(launch) => {
                            let display_name = plugin_info.name;
                            join_set.spawn(async move {
                                let check = check_plugin_harness(&id, &display_name, &launch).await;
                                (idx, check)
                            });
                        }
                        Err(err) => {
                            immediate.push((
                                idx,
                                plugin_error_check(&id, &plugin_info.name, false, &err.message),
                            ));
                        }
                    }
                }
            }
        }

        while let Some(joined) = join_set.join_next().await {
            if let Ok(item) = joined {
                immediate.push(item);
            }
        }
        immediate
    };

    let (claude_result, other_results) = tokio::join!(claude_fut, others_fut);

    let mut ordered: Vec<Option<HarnessUpdateCheck>> = vec![None; targets.len()];
    if let Some((idx, check)) = claude_result {
        ordered[idx] = Some(check);
    }
    for (idx, check) in other_results {
        ordered[idx] = Some(check);
    }

    Ok(ordered.into_iter().flatten().collect())
}

#[tauri::command]
pub async fn harness_run_update(
    app: AppHandle,
    state: State<'_, AppState>,
    harness: String,
    target_version: Option<String>,
    bypass_guard: Option<bool>,
    no_timeout: Option<bool>,
) -> Result<HarnessUpdateResult, CommandError> {
    let target = target_version
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    let disable_timeout = no_timeout.unwrap_or(false);

    if let Some(meta) = harness_meta(&harness) {
        let _guard = UpdateGuard::acquire(&state.updating_harnesses, meta.id)?;
        let result = match meta.id {
            "claude" => {
                update_claude_with_options(
                    &state,
                    target.as_deref(),
                    bypass_guard.unwrap_or(false),
                    disable_timeout,
                    Some(&app),
                )
                .await
            }
            "codex" => update_codex(&state, target.as_deref(), disable_timeout, Some(&app)).await,
            "antigravity" => {
                update_antigravity(&state, target.as_deref(), disable_timeout, Some(&app)).await
            }
            "pi" => update_pi(&state, target.as_deref(), disable_timeout, Some(&app)).await,
            "opencode" => {
                update_opencode(&state, target.as_deref(), disable_timeout, Some(&app)).await
            }
            "kimi" => update_kimi(&state, target.as_deref(), disable_timeout, Some(&app)).await,
            _ => unreachable!(),
        };
        return Ok(result);
    }

    if crate::plugins::is_plugin(&harness) {
        let _guard = UpdateGuard::acquire(&state.updating_harnesses, &harness)?;
        let result = update_plugin(
            &state,
            &harness,
            target.as_deref(),
            disable_timeout,
            Some(&app),
        )
        .await;
        return Ok(result);
    }

    Err(CommandError::new("bad_request", "未知的运行环境"))
}

#[tauri::command]
pub async fn harness_changelog(
    state: State<'_, AppState>,
    harness: String,
    target_version: Option<String>,
) -> Result<HarnessChangelog, CommandError> {
    let target = target_version
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());

    if let Some(meta) = harness_meta(&harness) {
        let result = match meta.id {
            "claude" => changelog_claude(&state, target).await,
            "codex" => changelog_codex(&state, target).await,
            "antigravity" => changelog_antigravity(&state, target).await,
            "pi" => changelog_github_latest(&state, meta, PI_RELEASES_API_URL, target).await,
            "opencode" => {
                changelog_github_latest(&state, meta, OPENCODE_RELEASES_API_URL, target).await
            }
            "kimi" => changelog_github_latest(&state, meta, KIMI_RELEASES_API_URL, target).await,
            _ => unreachable!(),
        };
        return Ok(result);
    }

    if crate::plugins::is_plugin(&harness) {
        let result = changelog_plugin(&state, &harness, target).await;
        return Ok(result);
    }

    Err(CommandError::new("bad_request", "未知的运行环境"))
}

fn resolve_target_harnesses(
    state: &AppState,
    harnesses: Option<Vec<String>>,
) -> Result<Vec<TargetHarness>, CommandError> {
    match harnesses {
        None => {
            let mut resolved: Vec<TargetHarness> = BUILTIN_HARNESSES
                .iter()
                .filter_map(|id| harness_meta(id).map(TargetHarness::Builtin))
                .collect();
            for plugin in crate::plugins::update_plugins(state) {
                resolved.push(TargetHarness::Plugin {
                    id: plugin.id,
                    name: plugin.name,
                });
            }
            Ok(resolved)
        }
        Some(list) => {
            let mut seen = HashSet::new();
            let mut resolved = Vec::with_capacity(list.len());
            for id in list {
                if let Some(meta) = harness_meta(&id) {
                    if seen.insert(meta.id.to_string()) {
                        resolved.push(TargetHarness::Builtin(meta));
                    }
                } else if crate::plugins::is_plugin(&id) {
                    if seen.insert(id.clone()) {
                        let name = crate::plugins::update_plugin(state, &id)
                            .map(|info| info.name)
                            .unwrap_or_else(|| id.clone());
                        resolved.push(TargetHarness::Plugin { id, name });
                    }
                } else {
                    return Err(CommandError::new("bad_request", "未知的运行环境"));
                }
            }
            Ok(resolved)
        }
    }
}

fn uninstalled_check(meta: HarnessMeta) -> HarnessUpdateCheck {
    HarnessUpdateCheck {
        id: meta.id.to_string(),
        name: meta.name.to_string(),
        installed: false,
        current_version: None,
        latest_version: None,
        update_available: false,
        can_update: true,
        release_url: meta.release_url.to_string(),
        error: None,
    }
}

fn error_check(meta: HarnessMeta, installed: bool, message: &str) -> HarnessUpdateCheck {
    HarnessUpdateCheck {
        id: meta.id.to_string(),
        name: meta.name.to_string(),
        installed,
        current_version: None,
        latest_version: None,
        update_available: false,
        can_update: true,
        release_url: meta.release_url.to_string(),
        error: Some(sanitize_error(message)),
    }
}

fn plugin_uninstalled_check(id: &str, name: &str) -> HarnessUpdateCheck {
    HarnessUpdateCheck {
        id: id.to_string(),
        name: name.to_string(),
        installed: false,
        current_version: None,
        latest_version: None,
        update_available: false,
        can_update: false,
        release_url: String::new(),
        error: None,
    }
}

fn plugin_error_check(
    id: &str,
    name: &str,
    installed: bool,
    message: &str,
) -> HarnessUpdateCheck {
    HarnessUpdateCheck {
        id: id.to_string(),
        name: name.to_string(),
        installed,
        current_version: None,
        latest_version: None,
        update_available: false,
        can_update: false,
        release_url: String::new(),
        error: Some(sanitize_error(message)),
    }
}

fn resolve_acp_version_bin(id: &str, launch: &AcpLaunch) -> PathBuf {
    let path_var = launch.env.get("PATH").map(String::as_str).unwrap_or("");
    harness::acp_harness(id)
        .and_then(|spec| spec.runtime.cli)
        .and_then(|cli| harness::find_in_path(cli, path_var))
        .unwrap_or_else(|| launch.bin.clone())
}

async fn prepare_claude_launch(state: &AppState) -> Result<ClaudeLaunch, CommandError> {
    let guarded = {
        let mode = claude_mode(state).await?;
        *mode == Some(true)
    };
    prepare_claude(state, guarded, None).await
}

async fn acp_user_env(state: &AppState, id: &str) -> Result<HashMap<String, String>, CommandError> {
    match acp_launch(state, id).await {
        Ok(launch) => Ok(launch.env),
        Err(err) if err.code == "harness_missing" => {
            let shell = state
                .base_env
                .get("SHELL")
                .map(String::as_str)
                .unwrap_or("/bin/zsh");
            let login = state
                .login_env
                .get_or_init(|| harness::read_login_env(shell))
                .await;
            Ok(harness::user_env(&state.base_env, login.as_ref()))
        }
        Err(err) => Err(err),
    }
}

async fn check_claude(state: &AppState) -> HarnessUpdateCheck {
    let meta = harness_meta("claude").unwrap();
    let launch = match prepare_claude_launch(state).await {
        Ok(launch) => launch,
        Err(err) if err.code == "claude_not_found" => return uninstalled_check(meta),
        Err(err) if err.code == "claude_initializing" => {
            return error_check(meta, false, &err.message)
        }
        Err(_) => {
            return error_check(meta, true, "ClaudeGuard 未放行，暂无法检查 Claude 更新");
        }
    };

    let current_version = read_claude_version(&launch).await;
    let latest_result = fetch_claude_latest(&launch.env).await;
    build_check_result(meta, current_version, latest_result)
}

async fn check_acp_harness(
    meta: HarnessMeta,
    version_bin: &Path,
    env: &HashMap<String, String>,
) -> HarnessUpdateCheck {
    let current_version = read_acp_version(version_bin, env).await;
    let latest_result = match meta.id {
        "codex" => fetch_npm_latest(CODEX_NPM_LATEST_URL, env).await,
        "antigravity" => fetch_antigravity_latest(env).await,
        "pi" => fetch_npm_latest(PI_NPM_LATEST_URL, env).await,
        "opencode" => fetch_npm_latest(OPENCODE_NPM_LATEST_URL, env).await,
        "kimi" => fetch_kimi_latest(env).await,
        _ => Err("未知的运行环境".to_string()),
    };
    build_check_result(meta, current_version, latest_result)
}

fn build_check_result(
    meta: HarnessMeta,
    current_version: Option<String>,
    latest_result: Result<String, String>,
) -> HarnessUpdateCheck {
    match latest_result {
        Ok(latest) => {
            let update_available = current_version
                .as_deref()
                .is_some_and(|cur| is_newer_version(cur, &latest));
            HarnessUpdateCheck {
                id: meta.id.to_string(),
                name: meta.name.to_string(),
                installed: true,
                current_version,
                latest_version: Some(latest),
                update_available,
                can_update: true,
                release_url: meta.release_url.to_string(),
                error: None,
            }
        }
        Err(err) => HarnessUpdateCheck {
            id: meta.id.to_string(),
            name: meta.name.to_string(),
            installed: true,
            current_version,
            latest_version: None,
            update_available: false,
            can_update: true,
            release_url: meta.release_url.to_string(),
            error: Some(sanitize_error(&err)),
        },
    }
}

fn sanitize_http_url(raw: Option<&str>) -> String {
    let Some(trimmed) = raw
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 2048)
    else {
        return String::new();
    };
    match reqwest::Url::parse(trimmed) {
        Ok(url) if matches!(url.scheme(), "http" | "https") && url.host_str().is_some() => {
            url.into()
        }
        _ => String::new(),
    }
}

fn normalize_plugin_version(raw: Option<&str>) -> Option<String> {
    let text = raw?.trim();
    if text.is_empty() || text.len() > 128 {
        return None;
    }
    normalize_version_display(text)
}

fn parse_plugin_update_check(
    id: &str,
    name: &str,
    caps: crate::acp::PluginUpdateCaps,
    value: &Value,
) -> HarnessUpdateCheck {
    let Some(obj) = value.as_object() else {
        return plugin_error_check(id, name, true, "插件返回的更新检测结果格式无效");
    };
    let installed = obj
        .get("installed")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let current_version = normalize_plugin_version(
        obj.get("currentVersion").and_then(Value::as_str),
    );
    let latest_version = normalize_plugin_version(
        obj.get("latestVersion").and_then(Value::as_str),
    );
    let release_url = sanitize_http_url(obj.get("releaseUrl").and_then(Value::as_str));
    let can_update = caps.can_run
        && obj
            .get("canUpdate")
            .and_then(Value::as_bool)
            .unwrap_or(true);
    let error = obj
        .get("error")
        .and_then(Value::as_str)
        .map(sanitize_error)
        .filter(|s| !s.is_empty());
    let update_available = installed
        && error.is_none()
        && current_version
            .as_deref()
            .zip(latest_version.as_deref())
            .is_some_and(|(cur, lat)| is_newer_version(cur, lat));

    HarnessUpdateCheck {
        id: id.to_string(),
        name: name.to_string(),
        installed,
        current_version,
        latest_version,
        update_available,
        can_update,
        release_url,
        error,
    }
}

async fn check_plugin_harness(
    id: &str,
    name: &str,
    launch: &AcpLaunch,
) -> HarnessUpdateCheck {
    match crate::acp::plugin_check_updates(launch).await {
        Ok((caps, value)) => parse_plugin_update_check(id, name, caps, &value),
        Err(err) => plugin_error_check(id, name, true, &err),
    }
}

fn parse_cli_version_text(text: &str) -> Option<String> {
    let cleaned = strip_ansi(text);
    version_in_output(&cleaned)
        .and_then(|ver| {
            let trimmed = ver.trim_end_matches(['.', ',', ';', ':', ')', ']', '}']);
            parse_version(trimmed).map(|_| trimmed.to_string())
        })
        .or_else(|| normalize_version_display(&cleaned))
}

fn extract_cli_version(output: &Output) -> Option<String> {
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    if let Some(ver) = parse_cli_version_text(&stdout) {
        return Some(ver);
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    parse_cli_version_text(&stderr)
}

async fn read_claude_version_with_timeout(
    launch: &ClaudeLaunch,
    timeout: Duration,
) -> Option<String> {
    let cwd = cli_working_dir("");
    let args = ["--version".to_string()];
    let mut cmd = launch.command(&args, &cwd).ok()?;
    cmd.stdin(Stdio::null()).kill_on_drop(true);
    let output = tokio::time::timeout(timeout, cmd.output())
        .await
        .ok()?
        .ok()?;
    extract_cli_version(&output)
}

async fn read_claude_version(launch: &ClaudeLaunch) -> Option<String> {
    read_claude_version_with_timeout(launch, CLI_VERSION_TIMEOUT).await
}

async fn read_acp_version_with_timeout(
    bin: &Path,
    env: &HashMap<String, String>,
    timeout: Duration,
) -> Option<String> {
    let mut cmd = Command::new(bin);
    cmd.arg("--version")
        .env_clear()
        .envs(env.iter().filter(|(k, _)| k.as_str() != "CLAUDE_HELM_CLI"))
        .stdin(Stdio::null())
        .kill_on_drop(true);
    let output = tokio::time::timeout(timeout, cmd.output())
        .await
        .ok()?
        .ok()?;
    extract_cli_version(&output)
}

pub(crate) async fn read_acp_version(bin: &Path, env: &HashMap<String, String>) -> Option<String> {
    read_acp_version_with_timeout(bin, env, CLI_VERSION_TIMEOUT).await
}

fn should_retry_post_update_version(
    previous_version: Option<&str>,
    candidate: Option<&str>,
    target_version: Option<&str>,
) -> bool {
    let Some(current) = candidate else {
        return true;
    };
    let Some(prev) = previous_version else {
        return false;
    };
    let normalized_target = target_version.and_then(normalize_version_display);
    normalized_target
        .as_deref()
        .is_some_and(|target| is_newer_version(prev, target))
        && !version_advanced(Some(prev), Some(current))
}

async fn read_post_update_version_with_retries<F, Fut>(
    previous_version: Option<&str>,
    target_version: Option<&str>,
    per_attempt_timeout: Duration,
    total_budget: Duration,
    retry_delays: &[Duration],
    mut read_once: F,
) -> Option<String>
where
    F: FnMut(Duration) -> Fut,
    Fut: std::future::Future<Output = Option<String>>,
{
    let deadline = Instant::now() + total_budget;
    let first_timeout = per_attempt_timeout.min(total_budget).max(Duration::from_millis(1));
    let mut last = read_once(first_timeout).await;
    if !should_retry_post_update_version(previous_version, last.as_deref(), target_version) {
        return last;
    }
    for &delay in retry_delays {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        if !delay.is_zero() {
            let sleep_for = delay.min(remaining);
            tokio::time::sleep(sleep_for).await;
        }
        let attempt_remaining = deadline.saturating_duration_since(Instant::now());
        if attempt_remaining.is_zero() {
            break;
        }
        let next = read_once(per_attempt_timeout.min(attempt_remaining)).await;
        if next.is_some() {
            last = next;
        }
        if !should_retry_post_update_version(previous_version, last.as_deref(), target_version) {
            return last;
        }
    }
    last
}

async fn read_post_update_acp_version(
    state: Option<&AppState>,
    id: &str,
    fallback_bin: &Path,
    fallback_env: &HashMap<String, String>,
    previous_version: Option<&str>,
    target_version: Option<&str>,
    per_attempt_timeout: Duration,
    total_budget: Duration,
    retry_delays: &[Duration],
) -> Option<String> {
    read_post_update_version_with_retries(
        previous_version,
        target_version,
        per_attempt_timeout,
        total_budget,
        retry_delays,
        |timeout| async move {
            if let Some(state) = state {
                if let Ok(fresh) = acp_launch(state, id).await {
                    let fresh_bin = resolve_acp_version_bin(id, &fresh);
                    if let Some(ver) =
                        read_acp_version_with_timeout(&fresh_bin, &fresh.env, timeout).await
                    {
                        return Some(ver);
                    }
                    if fresh_bin == fallback_bin {
                        return None;
                    }
                }
            }
            read_acp_version_with_timeout(fallback_bin, fallback_env, timeout).await
        },
    )
    .await
}

async fn read_post_update_claude_version(
    state: &AppState,
    bypass_guard: bool,
    fallback_launch: &ClaudeLaunch,
    previous_version: Option<&str>,
    target_version: Option<&str>,
) -> Option<String> {
    read_post_update_version_with_retries(
        previous_version,
        target_version,
        POST_UPDATE_VERSION_TIMEOUT,
        POST_UPDATE_VERSION_TOTAL_BUDGET,
        &POST_UPDATE_VERSION_RETRY_DELAYS,
        |timeout| async move {
            let fresh = if bypass_guard {
                local_claude_launch(state).await.ok()
            } else {
                prepare_claude_launch(state).await.ok()
            };
            if let Some(ref fresh_launch) = fresh {
                if let Some(ver) = read_claude_version_with_timeout(fresh_launch, timeout).await {
                    return Some(ver);
                }
                if fresh_launch.bin == fallback_launch.bin {
                    return None;
                }
            }
            read_claude_version_with_timeout(fallback_launch, timeout).await
        },
    )
    .await
}

fn read_claude_update_channel_from(settings_path: &Path) -> &'static str {
    let Ok(bytes) = std::fs::read(settings_path) else {
        return "latest";
    };
    let Ok(val) = serde_json::from_slice::<Value>(&bytes) else {
        return "latest";
    };
    match val.get("autoUpdatesChannel").and_then(Value::as_str) {
        Some("stable") => "stable",
        _ => "latest",
    }
}

fn claude_update_channel() -> &'static str {
    read_claude_update_channel_from(&crate::claude_root().join("settings.json"))
}

async fn fetch_claude_latest(env: &HashMap<String, String>) -> Result<String, String> {
    let channel = claude_update_channel();
    let official_url = format!("{CLAUDE_OFFICIAL_BASE_URL}/{channel}");
    let gcs_url = format!("{CLAUDE_GCS_BASE_URL}/{channel}");

    let mut first_err: Option<String> = None;
    for url in [&official_url, &gcs_url] {
        match curl_get(url, env, CHECK_CURL_TIMEOUT_SECS, &[]).await {
            Ok(body) => {
                if let Some(ver) = normalize_version_display(&body) {
                    return Ok(ver);
                }
            }
            Err(err) => {
                if first_err.is_none() {
                    first_err = Some(err);
                }
            }
        }
    }
    fetch_npm_latest(CLAUDE_NPM_LATEST_URL, env)
        .await
        .map_err(|npm_err| first_err.unwrap_or(npm_err))
}

async fn fetch_npm_latest(url: &str, env: &HashMap<String, String>) -> Result<String, String> {
    let body = curl_get(url, env, CHECK_CURL_TIMEOUT_SECS, &[]).await?;
    let json: Value = serde_json::from_str(&body).map_err(|_| "无法解析版本信息".to_string())?;
    let raw = json
        .get("version")
        .and_then(Value::as_str)
        .ok_or_else(|| "响应中缺少版本号".to_string())?;
    normalize_version_display(raw).ok_or_else(|| "版本号格式无效".to_string())
}

fn antigravity_manifest_url() -> Result<&'static str, String> {
    #[cfg(target_arch = "aarch64")]
    {
        Ok("https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/darwin_arm64.json")
    }
    #[cfg(target_arch = "x86_64")]
    {
        Ok("https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/darwin_amd64.json")
    }
    #[cfg(not(any(target_arch = "aarch64", target_arch = "x86_64")))]
    {
        Err("暂不支持当前系统架构的更新检查".to_string())
    }
}

async fn fetch_antigravity_latest(env: &HashMap<String, String>) -> Result<String, String> {
    let url = antigravity_manifest_url()?;
    fetch_npm_latest(url, env).await
}

// Desktop and CLI builds share the release feed. The npm dist-tag identifies
// the current CLI without downloading the entire multi-product changelog.
async fn fetch_kimi_latest(env: &HashMap<String, String>) -> Result<String, String> {
    if let Ok(version) = fetch_npm_latest(KIMI_NPM_LATEST_URL, env).await {
        if semver::Version::parse(&version).is_ok_and(|v| v.pre.is_empty()) {
            return Ok(version);
        }
    }
    let body = curl_get(KIMI_RELEASES_API_URL, env, CHECK_CURL_TIMEOUT_SECS, &[]).await?;
    let (version, _, _) = parse_kimi_releases(&body, None)?;
    version.ok_or_else(|| "未找到 Kimi Code 发布说明".to_string())
}

async fn curl_get(
    url: &str,
    env: &HashMap<String, String>,
    timeout_secs: u64,
    extra_headers: &[(&str, &str)],
) -> Result<String, String> {
    let mut cmd = Command::new("/usr/bin/curl");
    cmd.args([
        "-fsSL",
        "--compressed",
        "--max-time",
        &timeout_secs.to_string(),
        "-H",
        "User-Agent: Helm",
    ]);
    for (name, value) in extra_headers {
        cmd.args(["-H", &format!("{name}: {value}")]);
    }
    cmd.args(["--", url])
        .env_clear()
        .envs(env.iter().filter(|(k, _)| k.as_str() != "CLAUDE_HELM_CLI"))
        .stdin(Stdio::null())
        .kill_on_drop(true);

    let output = tokio::time::timeout(Duration::from_secs(timeout_secs + 3), cmd.output())
        .await
        .map_err(|_| "网络请求超时".to_string())?
        .map_err(|err| format!("网络请求失败：{err}"))?;

    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    } else {
        let stderr = sanitize_error(&String::from_utf8_lossy(&output.stderr));
        if stderr.is_empty() {
            Err(format!(
                "请求失败（退出码 {}）",
                output.status.code().unwrap_or(-1)
            ))
        } else {
            Err(stderr)
        }
    }
}

fn emit_progress(app: Option<&AppHandle>, id: &str, detail: &str) {
    let Some(app) = app else { return };
    let cleaned = sanitize_progress_line(detail);
    if cleaned.is_empty() {
        return;
    }
    let _ = app.emit(
        "harness-update-progress",
        HarnessUpdateProgress {
            id: id.to_string(),
            detail: cleaned,
        },
    );
}

fn sanitize_progress_line(raw: &str) -> String {
    let stripped = strip_ansi(raw);
    let trimmed = stripped
        .trim()
        .trim_start_matches(|ch: char| {
            matches!(
                ch,
                '⠋' | '⠙' | '⠹' | '⠸' | '⠼' | '⠴' | '⠦' | '⠧' | '⠇' | '⠏' | '◐' | '◓' | '◑' | '◒' | '·' | '•' | '✔' | '✓'
            ) || ch.is_whitespace()
        })
        .trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let single_line: String = trimmed
        .chars()
        .filter(|ch| !ch.is_control() || *ch == ' ' || *ch == '\t')
        .collect();
    truncate_chars(single_line.trim(), MAX_PROGRESS_CHARS)
}

fn is_native_claude_bin(bin: &Path) -> bool {
    let resolved = std::fs::canonicalize(bin).unwrap_or_else(|_| bin.to_path_buf());
    let resolved_str = resolved.to_string_lossy();
    if resolved_str.contains("node_modules") {
        return false;
    }
    if resolved_str.contains("/claude/versions/") || resolved_str.contains("\\claude\\versions\\") {
        return true;
    }
    let bin_str = bin.to_string_lossy();
    bin_str.ends_with("/.local/bin/claude") || bin_str.ends_with("\\.local\\bin\\claude")
}

fn build_claude_update_args(
    bin: &Path,
    previous_version: Option<&str>,
    target_version: Option<&str>,
) -> Vec<String> {
    if is_native_claude_bin(bin) {
        if let Some(target) = target_version.and_then(normalize_version_display) {
            let should_pin = previous_version
                .map(|prev| is_newer_version(prev, &target))
                .unwrap_or(true);
            if should_pin {
                return vec!["install".to_string(), target];
            }
        }
    }
    vec!["update".to_string()]
}

fn claude_guard_failure_hint(base_msg: &str) -> String {
    let lower = base_msg.to_ascii_lowercase();
    let looks_network = lower.contains("超时")
        || lower.contains("timeout")
        || lower.contains("timed out")
        || lower.contains("connection")
        || lower.contains("econn")
        || lower.contains("enotfound")
        || lower.contains("proxy")
        || lower.contains("403")
        || lower.contains("blocked")
        || lower.contains("ssl")
        || lower.contains("tls")
        || lower.contains("certificate")
        || lower.contains("fetch failed")
        || lower.contains("network")
        || lower.contains("downloads.claude.ai");
    if looks_network && !base_msg.contains("downloads.claude.ai") {
        format!("{base_msg}（可能受 ClaudeGuard 代理拦截 downloads.claude.ai 影响，可改用本机网络安装）")
    } else {
        base_msg.to_string()
    }
}

#[derive(Debug)]
enum CommandRunError {
    TimedOut(Duration),
    Failed(String),
}

fn format_slow_network_timeout_error(timeout: Duration) -> String {
    format!(
        "{}，检测到网络连通正常，可能是下载较慢导致，可选择不限超时下载",
        format_timeout_error(timeout)
    )
}

fn build_timeout_result(
    id: &str,
    previous_version: Option<String>,
    new_version: Option<String>,
    elapsed: Duration,
    network_reachable: bool,
    via_guard: bool,
) -> HarnessUpdateResult {
    let can_fallback_direct = via_guard.then_some(true);
    if network_reachable {
        HarnessUpdateResult {
            id: id.to_string(),
            success: false,
            previous_version,
            new_version,
            message: Some(format_slow_network_timeout_error(elapsed)),
            can_fallback_direct,
            can_retry_without_timeout: Some(true),
        }
    } else {
        let base = format_timeout_error(elapsed);
        let msg = if via_guard {
            claude_guard_failure_hint(&base)
        } else {
            base
        };
        HarnessUpdateResult {
            id: id.to_string(),
            success: false,
            previous_version,
            new_version,
            message: Some(sanitize_error(&msg)),
            can_fallback_direct,
            can_retry_without_timeout: None,
        }
    }
}

async fn probe_urls_reachable(urls: &[&str], env: &HashMap<String, String>) -> bool {
    for url in urls {
        if curl_get(url, env, NETWORK_PROBE_TIMEOUT_SECS, &[])
            .await
            .is_ok()
        {
            return true;
        }
    }
    false
}

async fn probe_claude_update_reachable(
    bin: &Path,
    via_guard: bool,
    env: &HashMap<String, String>,
) -> bool {
    if is_native_claude_bin(bin) {
        let channel = claude_update_channel();
        let official_url = format!("{CLAUDE_OFFICIAL_BASE_URL}/{channel}");
        if via_guard {
            probe_urls_reachable(&[official_url.as_str()], env).await
        } else {
            let gcs_url = format!("{CLAUDE_GCS_BASE_URL}/{channel}");
            probe_urls_reachable(&[official_url.as_str(), gcs_url.as_str()], env).await
        }
    } else {
        probe_urls_reachable(&[CLAUDE_NPM_LATEST_URL], env).await
    }
}

async fn probe_codex_update_reachable(bin: &Path, env: &HashMap<String, String>) -> bool {
    if is_npm_package_bin(bin, "node_modules/@openai/codex") {
        probe_urls_reachable(&[CODEX_NPM_LATEST_URL], env).await
    } else {
        probe_urls_reachable(&[CODEX_NPM_LATEST_URL, CODEX_RELEASES_API_URL], env).await
    }
}

async fn probe_antigravity_update_reachable(env: &HashMap<String, String>) -> bool {
    let Ok(url) = antigravity_manifest_url() else {
        return false;
    };
    probe_urls_reachable(&[url], env).await
}

async fn probe_pi_update_reachable(env: &HashMap<String, String>) -> bool {
    probe_urls_reachable(&[PI_NPM_LATEST_URL], env).await
}

async fn probe_opencode_update_reachable(env: &HashMap<String, String>) -> bool {
    probe_urls_reachable(&[OPENCODE_NPM_LATEST_URL, OPENCODE_RELEASES_API_URL], env).await
}

async fn probe_kimi_update_reachable(env: &HashMap<String, String>) -> bool {
    probe_urls_reachable(&[KIMI_RELEASES_API_URL, KIMI_NPM_LATEST_URL], env).await
}

#[cfg(test)]
async fn update_claude(state: &AppState) -> HarnessUpdateResult {
    update_claude_with_options(state, None, false, false, None).await
}

async fn update_claude_with_options(
    state: &AppState,
    target_version: Option<&str>,
    bypass_guard: bool,
    no_timeout: bool,
    app: Option<&AppHandle>,
) -> HarnessUpdateResult {
    let guarded_mode = match claude_mode(state).await {
        Ok(mode) => *mode == Some(true),
        Err(err) => return failed_update_result("claude", None, &err.message),
    };
    let via_guard = guarded_mode && !bypass_guard;
    let can_fallback_direct = via_guard.then_some(true);

    emit_progress(
        app,
        "claude",
        if via_guard {
            "正在通过 ClaudeGuard 准备更新环境…"
        } else {
            "正在通过本机网络准备更新环境…"
        },
    );

    let launch = if via_guard {
        match prepare_claude(state, true, None).await {
            Ok(launch) => launch,
            Err(err) if err.code == "claude_not_found" || err.code == "claude_initializing" => {
                return failed_update_result("claude", None, &err.message);
            }
            Err(err) => {
                let reason = if err.message.contains("未放行") {
                    err.message
                } else {
                    format!("ClaudeGuard 未放行，暂无法更新 Claude：{}", err.message)
                };
                return HarnessUpdateResult {
                    id: "claude".to_string(),
                    success: false,
                    previous_version: None,
                    new_version: None,
                    message: Some(sanitize_error(&reason)),
                    can_fallback_direct,
                    can_retry_without_timeout: None,
                };
            }
        }
    } else {
        match local_claude_launch(state).await {
            Ok(launch) => launch,
            Err(err) => return failed_update_result("claude", None, &err.message),
        }
    };

    let previous_version = read_claude_version(&launch).await;
    let mut resolved_target = target_version.and_then(normalize_version_display);
    if resolved_target.is_none() && is_native_claude_bin(&launch.bin) {
        if let Ok(latest) = fetch_claude_latest(&launch.env).await {
            resolved_target = Some(latest);
        }
    }

    let args = build_claude_update_args(
        &launch.bin,
        previous_version.as_deref(),
        resolved_target.as_deref(),
    );
    let timeout_hint = if no_timeout { "不限超时" } else { "" };
    let stage_hint = match (&args[..], via_guard) {
        ([cmd, ver], true) if cmd == "install" => {
            format!("正在通过 ClaudeGuard {timeout_hint}安装 Claude Code {ver}…")
        }
        ([cmd, ver], false) if cmd == "install" => {
            format!("正在通过本机网络{timeout_hint}安装 Claude Code {ver}…")
        }
        (_, true) => format!("正在通过 ClaudeGuard {timeout_hint}检查并更新 Claude Code…"),
        (_, false) => format!("正在通过本机网络{timeout_hint}检查并更新 Claude Code…"),
    };
    emit_progress(app, "claude", &stage_hint);

    let cwd = cli_working_dir("");
    let mut cmd = match launch.command(&args, &cwd) {
        Ok(cmd) => cmd,
        Err(err) => {
            return HarnessUpdateResult {
                id: "claude".to_string(),
                success: false,
                previous_version,
                new_version: None,
                message: Some(sanitize_error(&err.message)),
                can_fallback_direct,
                can_retry_without_timeout: None,
            };
        }
    };
    cmd.stdin(Stdio::null());

    let timeout = (!no_timeout).then_some(UPDATE_TIMEOUT);
    let output = run_command_with_progress(cmd, timeout, app, "claude").await;
    emit_progress(app, "claude", "正在校验安装版本…");
    let new_version = read_post_update_claude_version(
        state,
        bypass_guard,
        &launch,
        previous_version.as_deref(),
        resolved_target.as_deref(),
    )
    .await;
    let advanced = version_advanced(previous_version.as_deref(), new_version.as_deref());
    let expected_advance = previous_version
        .as_deref()
        .zip(resolved_target.as_deref())
        .is_some_and(|(prev, target)| is_newer_version(prev, target));

    match output {
        Ok(out) if out.status.success() => {
            if output_indicates_failure(&out) && !advanced {
                let raw_err = extract_process_error(&out);
                let msg = if via_guard {
                    claude_guard_failure_hint(&raw_err)
                } else {
                    raw_err
                };
                return HarnessUpdateResult {
                    id: "claude".to_string(),
                    success: false,
                    previous_version,
                    new_version,
                    message: Some(sanitize_error(&msg)),
                    can_fallback_direct,
                    can_retry_without_timeout: None,
                };
            }
            if version_regressed(previous_version.as_deref(), new_version.as_deref()) {
                let prev = previous_version.as_deref().unwrap_or("原版本");
                let next = new_version.as_deref().unwrap_or("未知版本");
                let msg = format!(
                    "更新后 Claude Code 版本异常回退（{prev} → {next}），可能是依赖包未完整安装，请重试或手动重新安装"
                );
                return HarnessUpdateResult {
                    id: "claude".to_string(),
                    success: false,
                    previous_version,
                    new_version,
                    message: Some(msg),
                    can_fallback_direct,
                    can_retry_without_timeout: None,
                };
            }
            if previous_version.is_some() && new_version.is_none() {
                let prev = previous_version.as_deref().unwrap_or("原版本");
                let msg = format!(
                    "更新命令已结束，但无法读取 Claude Code 当前版本（原版本 {prev}），可能安装不完整，请重试或手动重新安装"
                );
                return HarnessUpdateResult {
                    id: "claude".to_string(),
                    success: false,
                    previous_version,
                    new_version,
                    message: Some(msg),
                    can_fallback_direct,
                    can_retry_without_timeout: None,
                };
            }
            if expected_advance && !advanced {
                let cur = new_version
                    .as_deref()
                    .or(previous_version.as_deref())
                    .unwrap_or("当前版本");
                let target = resolved_target.as_deref().unwrap_or("最新版本");
                let msg = if via_guard {
                    format!(
                        "更新命令已结束，但版本仍为 {cur}（目标 {target}），可能受 ClaudeGuard 代理拦截 downloads.claude.ai 影响"
                    )
                } else {
                    format!("更新命令已结束，但版本仍为 {cur}（目标 {target}），请检查网络或手动执行 claude install {target}")
                };
                return HarnessUpdateResult {
                    id: "claude".to_string(),
                    success: false,
                    previous_version,
                    new_version,
                    message: Some(msg),
                    can_fallback_direct,
                    can_retry_without_timeout: None,
                };
            }
            HarnessUpdateResult {
                id: "claude".to_string(),
                success: true,
                previous_version,
                new_version,
                message: None,
                can_fallback_direct: None,
                can_retry_without_timeout: None,
            }
        }
        Ok(out) => {
            let raw_err = extract_process_error(&out);
            let msg = if via_guard {
                claude_guard_failure_hint(&raw_err)
            } else {
                raw_err
            };
            HarnessUpdateResult {
                id: "claude".to_string(),
                success: false,
                previous_version,
                new_version,
                message: Some(sanitize_error(&msg)),
                can_fallback_direct,
                can_retry_without_timeout: None,
            }
        }
        Err(CommandRunError::TimedOut(elapsed)) => {
            if advanced {
                return HarnessUpdateResult {
                    id: "claude".to_string(),
                    success: true,
                    previous_version,
                    new_version,
                    message: None,
                    can_fallback_direct: None,
                    can_retry_without_timeout: None,
                };
            }
            emit_progress(app, "claude", "更新超时，正在检测更新源网络连通性…");
            let reachable = probe_claude_update_reachable(&launch.bin, via_guard, &launch.env).await;
            build_timeout_result(
                "claude",
                previous_version,
                new_version,
                elapsed,
                reachable,
                via_guard,
            )
        }
        Err(CommandRunError::Failed(err)) => {
            if advanced {
                return HarnessUpdateResult {
                    id: "claude".to_string(),
                    success: true,
                    previous_version,
                    new_version,
                    message: None,
                    can_fallback_direct: None,
                    can_retry_without_timeout: None,
                };
            }
            let msg = if via_guard {
                claude_guard_failure_hint(&err)
            } else {
                err
            };
            HarnessUpdateResult {
                id: "claude".to_string(),
                success: false,
                previous_version,
                new_version,
                message: Some(sanitize_error(&msg)),
                can_fallback_direct,
                can_retry_without_timeout: None,
            }
        }
    }
}

async fn update_codex(
    state: &AppState,
    target_version: Option<&str>,
    no_timeout: bool,
    app: Option<&AppHandle>,
) -> HarnessUpdateResult {
    let launch = match acp_launch(state, "codex").await {
        Ok(launch) => launch,
        Err(err) => return failed_update_result("codex", None, &err.message),
    };

    let previous_version = read_acp_version(&launch.bin, &launch.env).await;
    emit_progress(
        app,
        "codex",
        if no_timeout {
            "正在不限超时更新 Codex…"
        } else {
            "正在更新 Codex…"
        },
    );
    let cwd = cli_working_dir("");
    let timeout = (!no_timeout).then_some(UPDATE_TIMEOUT);
    let first = run_bin_command_with_timeout_and_progress(
        &launch.bin,
        &["update"],
        &launch.env,
        &cwd,
        timeout,
        app,
        "codex",
    )
    .await;

    let final_outcome = match first {
        Ok(out) if out.status.success() => Ok(out),
        Ok(out) => {
            let npm_bin = find_npm(&launch.env);
            if is_npm_package_bin(&launch.bin, "node_modules/@openai/codex") {
                if let Some(npm) = npm_bin {
                    emit_progress(
                        app,
                        "codex",
                        if no_timeout {
                            "正在通过 npm 不限超时安装最新 Codex…"
                        } else {
                            "正在通过 npm 安装最新 Codex…"
                        },
                    );
                    run_npm_install_global_with_progress(
                        &npm,
                        "@openai/codex@latest",
                        &launch.env,
                        &cwd,
                        timeout,
                        app,
                        "codex",
                    )
                    .await
                } else {
                    Ok(out)
                }
            } else {
                Ok(out)
            }
        }
        Err(err) => Err(err),
    };

    emit_progress(app, "codex", "正在校验安装版本…");
    let new_version = read_post_update_acp_version(
        Some(state),
        "codex",
        &launch.bin,
        &launch.env,
        previous_version.as_deref(),
        target_version,
        POST_UPDATE_VERSION_TIMEOUT,
        POST_UPDATE_VERSION_TOTAL_BUDGET,
        &POST_UPDATE_VERSION_RETRY_DELAYS,
    )
    .await;
    match final_outcome {
        Err(CommandRunError::TimedOut(elapsed)) => {
            if version_advanced(previous_version.as_deref(), new_version.as_deref()) {
                return HarnessUpdateResult {
                    id: "codex".to_string(),
                    success: true,
                    previous_version,
                    new_version,
                    message: None,
                    can_fallback_direct: None,
                    can_retry_without_timeout: None,
                };
            }
            emit_progress(app, "codex", "更新超时，正在检测更新源网络连通性…");
            let reachable = probe_codex_update_reachable(&launch.bin, &launch.env).await;
            build_timeout_result("codex", previous_version, new_version, elapsed, reachable, false)
        }
        other => finish_update_result(
            "codex",
            "Codex",
            previous_version,
            new_version,
            target_version,
            other,
        ),
    }
}

async fn update_antigravity(
    state: &AppState,
    target_version: Option<&str>,
    no_timeout: bool,
    app: Option<&AppHandle>,
) -> HarnessUpdateResult {
    let launch = match acp_launch(state, "antigravity").await {
        Ok(launch) => launch,
        Err(err) => return failed_update_result("antigravity", None, &err.message),
    };

    emit_progress(
        app,
        "antigravity",
        if no_timeout {
            "正在不限超时更新 Google Antigravity…"
        } else {
            "正在更新 Google Antigravity…"
        },
    );
    let cwd = cli_working_dir("");
    let lock_path = antigravity_updater_lock_path(&launch.env);
    run_antigravity_update_with_timing_and_progress(
        Some(state),
        &launch.bin,
        &launch.env,
        &cwd,
        lock_path.as_deref(),
        target_version,
        (!no_timeout).then_some(UPDATE_TIMEOUT),
        ANTIGRAVITY_LOCK_POLL_INTERVAL,
        POST_UPDATE_VERSION_TIMEOUT,
        POST_UPDATE_VERSION_TOTAL_BUDGET,
        &POST_UPDATE_VERSION_RETRY_DELAYS,
        app,
    )
    .await
}

fn antigravity_updater_lock_path(env: &HashMap<String, String>) -> Option<PathBuf> {
    env.get("HOME")
        .filter(|home| !home.trim().is_empty())
        .map(PathBuf::from)
        .or_else(dirs::home_dir)
        .map(|home| home.join(".gemini/antigravity-cli/updater/update.lock"))
}

fn version_advanced(previous: Option<&str>, current: Option<&str>) -> bool {
    match (previous, current) {
        (Some(prev), Some(next)) => is_newer_version(prev, next),
        _ => false,
    }
}

fn version_regressed(previous: Option<&str>, current: Option<&str>) -> bool {
    match (previous, current) {
        (Some(prev), Some(next)) => is_newer_version(next, prev),
        _ => false,
    }
}

fn verify_post_update_version(
    name: &str,
    previous_version: Option<&str>,
    new_version: Option<&str>,
    target_version: Option<&str>,
) -> Result<(), String> {
    let normalized_target = target_version.and_then(normalize_version_display);
    if version_regressed(previous_version, new_version) {
        let prev = previous_version.unwrap_or("原版本");
        let next = new_version.unwrap_or("未知版本");
        return Err(format!(
            "更新后 {name} 版本异常回退（{prev} → {next}），可能是依赖包未完整安装，请重试或手动重新安装"
        ));
    }
    if previous_version.is_some() && new_version.is_none() {
        let prev = previous_version.unwrap_or("原版本");
        return Err(format!(
            "更新命令已结束，但无法读取 {name} 当前版本（原版本 {prev}），可能安装不完整，请重试或手动重新安装"
        ));
    }
    if let Some(target) = normalized_target.as_deref() {
        if let Some(prev) = previous_version {
            if is_newer_version(prev, target) && !version_advanced(Some(prev), new_version) {
                let cur = new_version.unwrap_or(prev);
                return Err(format!(
                    "更新命令已结束，但 {name} 版本仍为 {cur}（目标 {target}），请检查网络后重试"
                ));
            }
        } else if new_version.is_none() {
            return Err(format!(
                "更新命令已结束，但无法确认 {name} 已安装版本（目标 {target}），请重试"
            ));
        }
    }
    Ok(())
}

fn output_indicates_update_in_progress(out: &Output) -> bool {
    let stdout = strip_ansi(&String::from_utf8_lossy(&out.stdout));
    let stderr = strip_ansi(&String::from_utf8_lossy(&out.stderr));
    let combined = format!("{stdout}\n{stderr}").to_ascii_lowercase();
    combined.contains("update already in progress")
}

#[cfg(unix)]
fn is_file_locked(path: &Path) -> bool {
    use std::os::unix::io::AsRawFd;

    let Ok(file) = std::fs::OpenOptions::new().read(true).open(path) else {
        return false;
    };
    let fd = file.as_raw_fd();

    // Check BSD flock lock first (used by Go's syscall.Flock on macOS/Linux).
    let flock_rc = unsafe { libc::flock(fd, libc::LOCK_EX | libc::LOCK_NB) };
    if flock_rc == 0 {
        unsafe {
            libc::flock(fd, libc::LOCK_UN);
        }
    } else {
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::EWOULDBLOCK)
            || err.raw_os_error() == Some(libc::EAGAIN)
        {
            return true;
        }
    }

    // Also probe POSIX fcntl advisory lock in case the updater uses fcntl.
    let mut fl: libc::flock = unsafe { std::mem::zeroed() };
    fl.l_type = libc::F_WRLCK as _;
    fl.l_whence = libc::SEEK_SET as _;
    fl.l_start = 0;
    fl.l_len = 0;
    if unsafe { libc::fcntl(fd, libc::F_GETLK, &mut fl) } == 0
        && fl.l_type != (libc::F_UNLCK as libc::c_short)
    {
        return true;
    }

    false
}

#[cfg(not(unix))]
fn is_file_locked(_path: &Path) -> bool {
    false
}

#[cfg(test)]
async fn run_antigravity_update_with_timing(
    bin: &Path,
    env: &HashMap<String, String>,
    cwd: &Path,
    lock_path: Option<&Path>,
    total_timeout: Option<Duration>,
    poll_interval: Duration,
) -> HarnessUpdateResult {
    run_antigravity_update_with_timing_and_progress(
        None,
        bin,
        env,
        cwd,
        lock_path,
        None,
        total_timeout,
        poll_interval,
        POST_UPDATE_VERSION_TIMEOUT,
        POST_UPDATE_VERSION_TOTAL_BUDGET,
        &[Duration::from_millis(20), Duration::from_millis(40)],
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn run_antigravity_update_with_timing_and_progress(
    state: Option<&AppState>,
    bin: &Path,
    env: &HashMap<String, String>,
    cwd: &Path,
    lock_path: Option<&Path>,
    target_version: Option<&str>,
    total_timeout: Option<Duration>,
    poll_interval: Duration,
    post_version_timeout: Duration,
    post_version_budget: Duration,
    post_version_retry_delays: &[Duration],
    app: Option<&AppHandle>,
) -> HarnessUpdateResult {
    let previous_version = read_acp_version(bin, env).await;
    let deadline = total_timeout.map(|timeout| Instant::now() + timeout);
    let mut saw_in_progress = false;

    loop {
        let remaining = deadline.map(|d| d.saturating_duration_since(Instant::now()));
        if let Some(left) = remaining {
            if left.is_zero() {
                let new_version = read_post_update_acp_version(
                    state,
                    "antigravity",
                    bin,
                    env,
                    previous_version.as_deref(),
                    target_version,
                    post_version_timeout,
                    post_version_budget,
                    post_version_retry_delays,
                )
                .await;
                if version_advanced(previous_version.as_deref(), new_version.as_deref()) {
                    return HarnessUpdateResult {
                        id: "antigravity".to_string(),
                        success: true,
                        previous_version,
                        new_version,
                        message: None,
                        can_fallback_direct: None,
                        can_retry_without_timeout: None,
                    };
                }
                if saw_in_progress {
                    return HarnessUpdateResult {
                        id: "antigravity".to_string(),
                        success: false,
                        previous_version,
                        new_version,
                        message: Some(
                            "Antigravity 正在后台自动更新，等待超时，请稍后重试".to_string(),
                        ),
                        can_fallback_direct: None,
                        can_retry_without_timeout: None,
                    };
                }
                emit_progress(app, "antigravity", "更新超时，正在检测更新源网络连通性…");
                let reachable = probe_antigravity_update_reachable(env).await;
                return build_timeout_result(
                    "antigravity",
                    previous_version,
                    new_version,
                    total_timeout.unwrap_or(UPDATE_TIMEOUT),
                    reachable,
                    false,
                );
            }
        }

        let outcome = run_bin_command_with_timeout_and_progress(
            bin,
            &["update"],
            env,
            cwd,
            remaining,
            app,
            "antigravity",
        )
        .await;
        let in_progress = matches!(&outcome, Ok(out) if output_indicates_update_in_progress(out));
        let new_version = if in_progress {
            read_acp_version(bin, env).await
        } else {
            emit_progress(app, "antigravity", "正在校验安装版本…");
            read_post_update_acp_version(
                state,
                "antigravity",
                bin,
                env,
                previous_version.as_deref(),
                target_version,
                post_version_timeout,
                post_version_budget,
                post_version_retry_delays,
            )
            .await
        };
        let advanced = version_advanced(previous_version.as_deref(), new_version.as_deref());

        match outcome {
            Ok(out) if advanced && output_indicates_update_in_progress(&out) => {
                return HarnessUpdateResult {
                    id: "antigravity".to_string(),
                    success: true,
                    previous_version,
                    new_version,
                    message: None,
                    can_fallback_direct: None,
                    can_retry_without_timeout: None,
                };
            }
            Ok(out) if !advanced && output_indicates_update_in_progress(&out) => {
                saw_in_progress = true;
                emit_progress(app, "antigravity", "等待 Antigravity 后台自动更新完成…");
                // Wait for agy's background auto-updater to release update.lock before re-checking
                // version or taking over the update.
                let mut waited_on_lock = false;
                if let Some(lock) = lock_path {
                    while is_file_locked(lock) {
                        let sleep_dur = match deadline {
                            Some(d) => {
                                let left = d.saturating_duration_since(Instant::now());
                                if left.is_zero() {
                                    break;
                                }
                                poll_interval.min(left)
                            }
                            None => poll_interval,
                        };
                        waited_on_lock = true;
                        tokio::time::sleep(sleep_dur).await;
                    }
                }
                if !waited_on_lock {
                    match deadline {
                        Some(d) => {
                            let left = d.saturating_duration_since(Instant::now());
                            if !left.is_zero() {
                                tokio::time::sleep(poll_interval.min(left)).await;
                            }
                        }
                        None => {
                            tokio::time::sleep(poll_interval).await;
                        }
                    }
                }
                let post_wait_version = if deadline.is_some_and(|d| d <= Instant::now()) {
                    read_acp_version(bin, env).await
                } else {
                    emit_progress(app, "antigravity", "正在校验安装版本…");
                    read_post_update_acp_version(
                        state,
                        "antigravity",
                        bin,
                        env,
                        previous_version.as_deref(),
                        target_version,
                        post_version_timeout,
                        post_version_budget,
                        post_version_retry_delays,
                    )
                    .await
                };
                if version_advanced(previous_version.as_deref(), post_wait_version.as_deref()) {
                    return HarnessUpdateResult {
                        id: "antigravity".to_string(),
                        success: true,
                        previous_version,
                        new_version: post_wait_version,
                        message: None,
                        can_fallback_direct: None,
                        can_retry_without_timeout: None,
                    };
                }
                continue;
            }
            Ok(out) if out.status.success() => {
                if output_indicates_failure(&out) && !advanced {
                    return HarnessUpdateResult {
                        id: "antigravity".to_string(),
                        success: false,
                        previous_version,
                        new_version,
                        message: Some(extract_process_error(&out)),
                        can_fallback_direct: None,
                        can_retry_without_timeout: None,
                    };
                }
                if let Err(msg) = verify_post_update_version(
                    "Google Antigravity",
                    previous_version.as_deref(),
                    new_version.as_deref(),
                    target_version,
                ) {
                    return HarnessUpdateResult {
                        id: "antigravity".to_string(),
                        success: false,
                        previous_version,
                        new_version,
                        message: Some(msg),
                        can_fallback_direct: None,
                        can_retry_without_timeout: None,
                    };
                }
                return HarnessUpdateResult {
                    id: "antigravity".to_string(),
                    success: true,
                    previous_version,
                    new_version,
                    message: None,
                    can_fallback_direct: None,
                    can_retry_without_timeout: None,
                };
            }
            Ok(out) => {
                return HarnessUpdateResult {
                    id: "antigravity".to_string(),
                    success: false,
                    previous_version,
                    new_version,
                    message: Some(extract_process_error(&out)),
                    can_fallback_direct: None,
                    can_retry_without_timeout: None,
                };
            }
            Err(CommandRunError::TimedOut(elapsed)) => {
                if advanced {
                    return HarnessUpdateResult {
                        id: "antigravity".to_string(),
                        success: true,
                        previous_version,
                        new_version,
                        message: None,
                        can_fallback_direct: None,
                        can_retry_without_timeout: None,
                    };
                }
                if saw_in_progress {
                    return HarnessUpdateResult {
                        id: "antigravity".to_string(),
                        success: false,
                        previous_version,
                        new_version,
                        message: Some(
                            "Antigravity 正在后台自动更新，等待超时，请稍后重试".to_string(),
                        ),
                        can_fallback_direct: None,
                        can_retry_without_timeout: None,
                    };
                }
                emit_progress(app, "antigravity", "更新超时，正在检测更新源网络连通性…");
                let reachable = probe_antigravity_update_reachable(env).await;
                return build_timeout_result(
                    "antigravity",
                    previous_version,
                    new_version,
                    total_timeout.unwrap_or(elapsed),
                    reachable,
                    false,
                );
            }
            Err(CommandRunError::Failed(err)) => {
                if advanced {
                    return HarnessUpdateResult {
                        id: "antigravity".to_string(),
                        success: true,
                        previous_version,
                        new_version,
                        message: None,
                        can_fallback_direct: None,
                        can_retry_without_timeout: None,
                    };
                }
                return HarnessUpdateResult {
                    id: "antigravity".to_string(),
                    success: false,
                    previous_version,
                    new_version,
                    message: Some(sanitize_error(&err)),
                    can_fallback_direct: None,
                    can_retry_without_timeout: None,
                };
            }
        }
    }
}

async fn update_pi(
    state: &AppState,
    target_version: Option<&str>,
    no_timeout: bool,
    app: Option<&AppHandle>,
) -> HarnessUpdateResult {
    let launch = match acp_launch(state, "pi").await {
        Ok(launch) => launch,
        Err(err) => return failed_update_result("pi", None, &err.message),
    };

    let version_bin = resolve_acp_version_bin("pi", &launch);
    let previous_version = read_acp_version(&version_bin, &launch.env).await;
    let Some(npm) = find_npm(&launch.env) else {
        return failed_update_result(
            "pi",
            previous_version,
            "未找到 npm，请先安装 Node.js 或手动执行 npm install -g @mariozechner/pi-coding-agent@latest",
        );
    };

    emit_progress(
        app,
        "pi",
        if no_timeout {
            "正在通过 npm 不限超时安装最新 Pi…"
        } else {
            "正在通过 npm 安装最新 Pi…"
        },
    );
    let cwd = cli_working_dir("");
    let timeout = (!no_timeout).then_some(UPDATE_TIMEOUT);
    let outcome = run_npm_install_global_with_progress(
        &npm,
        "@mariozechner/pi-coding-agent@latest",
        &launch.env,
        &cwd,
        timeout,
        app,
        "pi",
    )
    .await;
    emit_progress(app, "pi", "正在校验安装版本…");
    let new_version = read_post_update_acp_version(
        Some(state),
        "pi",
        &version_bin,
        &launch.env,
        previous_version.as_deref(),
        target_version,
        POST_UPDATE_VERSION_TIMEOUT,
        POST_UPDATE_VERSION_TOTAL_BUDGET,
        &POST_UPDATE_VERSION_RETRY_DELAYS,
    )
    .await;
    match outcome {
        Err(CommandRunError::TimedOut(elapsed)) => {
            if version_advanced(previous_version.as_deref(), new_version.as_deref()) {
                return HarnessUpdateResult {
                    id: "pi".to_string(),
                    success: true,
                    previous_version,
                    new_version,
                    message: None,
                    can_fallback_direct: None,
                    can_retry_without_timeout: None,
                };
            }
            emit_progress(app, "pi", "更新超时，正在检测更新源网络连通性…");
            let reachable = probe_pi_update_reachable(&launch.env).await;
            build_timeout_result("pi", previous_version, new_version, elapsed, reachable, false)
        }
        other => finish_update_result(
            "pi",
            "Pi",
            previous_version,
            new_version,
            target_version,
            other,
        ),
    }
}

async fn update_opencode(
    state: &AppState,
    target_version: Option<&str>,
    no_timeout: bool,
    app: Option<&AppHandle>,
) -> HarnessUpdateResult {
    let launch = match acp_launch(state, "opencode").await {
        Ok(launch) => launch,
        Err(err) => return failed_update_result("opencode", None, &err.message),
    };

    let previous_version = read_acp_version(&launch.bin, &launch.env).await;
    emit_progress(
        app,
        "opencode",
        if no_timeout {
            "正在不限超时更新 OpenCode…"
        } else {
            "正在更新 OpenCode…"
        },
    );
    let cwd = cli_working_dir("");
    let npm_bin = find_npm(&launch.env);
    let timeout = (!no_timeout).then_some(UPDATE_TIMEOUT);

    let outcome = if is_npm_package_bin(&launch.bin, "node_modules/opencode-ai") {
        if let Some(npm) = npm_bin.as_deref() {
            run_npm_install_global_with_progress(
                npm,
                "opencode-ai@latest",
                &launch.env,
                &cwd,
                timeout,
                app,
                "opencode",
            )
            .await
        } else {
            run_opencode_upgrade_with_fallback(&launch.bin, None, &launch.env, &cwd, timeout, app)
                .await
        }
    } else {
        run_opencode_upgrade_with_fallback(
            &launch.bin,
            npm_bin.as_deref(),
            &launch.env,
            &cwd,
            timeout,
            app,
        )
        .await
    };

    emit_progress(app, "opencode", "正在校验安装版本…");
    let new_version = read_post_update_acp_version(
        Some(state),
        "opencode",
        &launch.bin,
        &launch.env,
        previous_version.as_deref(),
        target_version,
        POST_UPDATE_VERSION_TIMEOUT,
        POST_UPDATE_VERSION_TOTAL_BUDGET,
        &POST_UPDATE_VERSION_RETRY_DELAYS,
    )
    .await;
    match outcome {
        Err(CommandRunError::TimedOut(elapsed)) => {
            if version_advanced(previous_version.as_deref(), new_version.as_deref()) {
                return HarnessUpdateResult {
                    id: "opencode".to_string(),
                    success: true,
                    previous_version,
                    new_version,
                    message: None,
                    can_fallback_direct: None,
                    can_retry_without_timeout: None,
                };
            }
            emit_progress(app, "opencode", "更新超时，正在检测更新源网络连通性…");
            let reachable = probe_opencode_update_reachable(&launch.env).await;
            build_timeout_result(
                "opencode",
                previous_version,
                new_version,
                elapsed,
                reachable,
                false,
            )
        }
        other => finish_update_result(
            "opencode",
            "OpenCode",
            previous_version,
            new_version,
            target_version,
            other,
        ),
    }
}

async fn update_kimi(
    state: &AppState,
    target_version: Option<&str>,
    no_timeout: bool,
    app: Option<&AppHandle>,
) -> HarnessUpdateResult {
    let launch = match acp_launch(state, "kimi").await {
        Ok(launch) => launch,
        Err(err) => return failed_update_result("kimi", None, &err.message),
    };
    let version_bin = resolve_acp_version_bin("kimi", &launch);
    let cwd = cli_working_dir("");
    run_kimi_update_with_timing(
        Some(state),
        &launch.bin,
        &version_bin,
        &launch.env,
        &cwd,
        target_version,
        (!no_timeout).then_some(UPDATE_TIMEOUT),
        POST_UPDATE_VERSION_TIMEOUT,
        POST_UPDATE_VERSION_TOTAL_BUDGET,
        &POST_UPDATE_VERSION_RETRY_DELAYS,
        app,
    )
    .await
}

#[cfg(test)]
async fn run_kimi_update(
    bin: &Path,
    version_bin: &Path,
    env: &HashMap<String, String>,
    cwd: &Path,
    target_version: Option<&str>,
    timeout: Option<Duration>,
    app: Option<&AppHandle>,
) -> HarnessUpdateResult {
    run_kimi_update_with_timing(
        None,
        bin,
        version_bin,
        env,
        cwd,
        target_version,
        timeout,
        POST_UPDATE_VERSION_TIMEOUT,
        POST_UPDATE_VERSION_TOTAL_BUDGET,
        &[Duration::from_millis(20), Duration::from_millis(40)],
        app,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn run_kimi_update_with_timing(
    state: Option<&AppState>,
    bin: &Path,
    version_bin: &Path,
    env: &HashMap<String, String>,
    cwd: &Path,
    target_version: Option<&str>,
    timeout: Option<Duration>,
    post_version_timeout: Duration,
    post_version_budget: Duration,
    post_version_retry_delays: &[Duration],
    app: Option<&AppHandle>,
) -> HarnessUpdateResult {
    let previous_version = read_acp_version(version_bin, env).await;
    emit_progress(
        app,
        "kimi",
        if timeout.is_none() {
            "正在不限超时更新 Kimi Code…"
        } else {
            "正在更新 Kimi Code…"
        },
    );
    let outcome = run_bin_command_with_timeout_and_progress(
        bin,
        &["upgrade", "--yes"],
        env,
        cwd,
        timeout,
        app,
        "kimi",
    )
    .await;

    emit_progress(app, "kimi", "正在校验安装版本…");
    let new_version = read_post_update_acp_version(
        state,
        "kimi",
        version_bin,
        env,
        previous_version.as_deref(),
        target_version,
        post_version_timeout,
        post_version_budget,
        post_version_retry_delays,
    )
    .await;
    match outcome {
        Err(CommandRunError::TimedOut(elapsed)) => {
            if version_advanced(previous_version.as_deref(), new_version.as_deref()) {
                return HarnessUpdateResult {
                    id: "kimi".to_string(),
                    success: true,
                    previous_version,
                    new_version,
                    message: None,
                    can_fallback_direct: None,
                    can_retry_without_timeout: None,
                };
            }
            emit_progress(app, "kimi", "更新超时，正在检测更新源网络连通性…");
            let reachable = probe_kimi_update_reachable(env).await;
            build_timeout_result(
                "kimi",
                previous_version,
                new_version,
                elapsed,
                reachable,
                false,
            )
        }
        other => finish_update_result(
            "kimi",
            "Kimi Code",
            previous_version,
            new_version,
            target_version,
            other,
        ),
    }
}

async fn update_plugin(
    state: &AppState,
    id: &str,
    target_version: Option<&str>,
    no_timeout: bool,
    app: Option<&AppHandle>,
) -> HarnessUpdateResult {
    let Some(plugin_info) = crate::plugins::update_plugin(state, id) else {
        return failed_update_result(id, None, "未找到该运行环境插件");
    };
    if !plugin_info.ready {
        return failed_update_result(id, None, "请先在设置中启用该运行环境插件");
    }
    if !plugin_info.supports_updates {
        return failed_update_result(id, None, "该插件未声明更新能力");
    }
    let launch = match acp_launch(state, id).await {
        Ok(launch) => launch,
        Err(err) => return failed_update_result(id, None, &err.message),
    };
    update_plugin_with_launch(
        id,
        &plugin_info.name,
        &launch,
        target_version,
        (!no_timeout).then_some(UPDATE_TIMEOUT),
        app,
    )
    .await
}

async fn update_plugin_with_launch(
    id: &str,
    name: &str,
    launch: &AcpLaunch,
    target_version: Option<&str>,
    timeout: Option<Duration>,
    app: Option<&AppHandle>,
) -> HarnessUpdateResult {
    let pre_check = check_plugin_harness(id, name, launch).await;
    let previous_version = pre_check.current_version.clone();
    let resolved_target = target_version
        .and_then(normalize_version_display)
        .or_else(|| pre_check.latest_version.clone());

    if !pre_check.can_update && pre_check.error.is_none() {
        return failed_update_result(
            id,
            previous_version,
            "该插件仅支持更新检测，请前往发布页手动更新",
        );
    }

    emit_progress(
        app,
        id,
        if timeout.is_none() {
            format!("正在不限超时更新 {name}…")
        } else {
            format!("正在更新 {name}…")
        }
        .as_str(),
    );

    let last_emit = Mutex::new(
        Instant::now()
            .checked_sub(PROGRESS_THROTTLE)
            .unwrap_or_else(Instant::now),
    );
    let outcome = crate::acp::plugin_run_update(
        launch,
        resolved_target.as_deref(),
        timeout,
        |detail| maybe_emit_throttled(app, id, detail, &last_emit),
    )
    .await;

    emit_progress(app, id, "正在校验安装版本…");
    let new_version = read_post_update_version_with_retries(
        previous_version.as_deref(),
        resolved_target.as_deref(),
        POST_UPDATE_VERSION_TIMEOUT,
        POST_UPDATE_VERSION_TOTAL_BUDGET,
        &[Duration::from_millis(300), Duration::from_millis(700)],
        |_| async { check_plugin_harness(id, name, launch).await.current_version },
    )
    .await;

    match outcome {
        Ok(response) => {
            if response.get("success").and_then(Value::as_bool) == Some(false) {
                let message = response
                    .get("message")
                    .and_then(Value::as_str)
                    .map(sanitize_error)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| format!("{name} 更新失败"));
                return HarnessUpdateResult {
                    id: id.to_string(),
                    success: false,
                    previous_version,
                    new_version,
                    message: Some(message),
                    can_fallback_direct: None,
                    can_retry_without_timeout: None,
                };
            }
            if let Err(msg) = verify_post_update_version(
                name,
                previous_version.as_deref(),
                new_version.as_deref(),
                resolved_target.as_deref(),
            ) {
                return HarnessUpdateResult {
                    id: id.to_string(),
                    success: false,
                    previous_version,
                    new_version,
                    message: Some(msg),
                    can_fallback_direct: None,
                    can_retry_without_timeout: None,
                };
            }
            HarnessUpdateResult {
                id: id.to_string(),
                success: true,
                previous_version,
                new_version,
                message: None,
                can_fallback_direct: None,
                can_retry_without_timeout: None,
            }
        }
        Err(crate::acp::PluginUpdateRunError::TimedOut(elapsed)) => {
            if version_advanced(previous_version.as_deref(), new_version.as_deref()) {
                return HarnessUpdateResult {
                    id: id.to_string(),
                    success: true,
                    previous_version,
                    new_version,
                    message: None,
                    can_fallback_direct: None,
                    can_retry_without_timeout: None,
                };
            }
            HarnessUpdateResult {
                id: id.to_string(),
                success: false,
                previous_version,
                new_version,
                message: Some(format!("{}，可选择不限超时下载", format_timeout_error(elapsed))),
                can_fallback_direct: None,
                can_retry_without_timeout: Some(true),
            }
        }
        Err(crate::acp::PluginUpdateRunError::Failed(err)) => {
            if version_advanced(previous_version.as_deref(), new_version.as_deref()) {
                return HarnessUpdateResult {
                    id: id.to_string(),
                    success: true,
                    previous_version,
                    new_version,
                    message: None,
                    can_fallback_direct: None,
                    can_retry_without_timeout: None,
                };
            }
            HarnessUpdateResult {
                id: id.to_string(),
                success: false,
                previous_version,
                new_version,
                message: Some(sanitize_error(&err)),
                can_fallback_direct: None,
                can_retry_without_timeout: None,
            }
        }
    }
}

async fn run_opencode_upgrade_with_fallback(
    bin: &Path,
    npm_bin: Option<&Path>,
    env: &HashMap<String, String>,
    cwd: &Path,
    timeout: Option<Duration>,
    app: Option<&AppHandle>,
) -> Result<Output, CommandRunError> {
    let first =
        run_bin_command_with_timeout_and_progress(bin, &["upgrade"], env, cwd, timeout, app, "opencode")
            .await;
    match first {
        Ok(out) if out.status.success() => Ok(out),
        Ok(out) => {
            if let Some(npm) = npm_bin {
                emit_progress(
                    app,
                    "opencode",
                    if timeout.is_none() {
                        "正在通过 npm 不限超时安装最新 OpenCode…"
                    } else {
                        "正在通过 npm 安装最新 OpenCode…"
                    },
                );
                run_npm_install_global_with_progress(
                    npm,
                    "opencode-ai@latest",
                    env,
                    cwd,
                    timeout,
                    app,
                    "opencode",
                )
                .await
            } else {
                Ok(out)
            }
        }
        Err(CommandRunError::TimedOut(elapsed)) => Err(CommandRunError::TimedOut(elapsed)),
        Err(CommandRunError::Failed(err)) => {
            if let Some(npm) = npm_bin {
                emit_progress(
                    app,
                    "opencode",
                    if timeout.is_none() {
                        "正在通过 npm 不限超时安装最新 OpenCode…"
                    } else {
                        "正在通过 npm 安装最新 OpenCode…"
                    },
                );
                run_npm_install_global_with_progress(
                    npm,
                    "opencode-ai@latest",
                    env,
                    cwd,
                    timeout,
                    app,
                    "opencode",
                )
                .await
            } else {
                Err(CommandRunError::Failed(err))
            }
        }
    }
}

fn finish_update_result(
    id: &str,
    name: &str,
    previous_version: Option<String>,
    new_version: Option<String>,
    target_version: Option<&str>,
    outcome: Result<Output, CommandRunError>,
) -> HarnessUpdateResult {
    let advanced = version_advanced(previous_version.as_deref(), new_version.as_deref());
    match outcome {
        Ok(out) if out.status.success() => {
            if output_indicates_failure(&out) && !advanced {
                return HarnessUpdateResult {
                    id: id.to_string(),
                    success: false,
                    previous_version,
                    new_version,
                    message: Some(extract_process_error(&out)),
                    can_fallback_direct: None,
                    can_retry_without_timeout: None,
                };
            }
            if let Err(msg) = verify_post_update_version(
                name,
                previous_version.as_deref(),
                new_version.as_deref(),
                target_version,
            ) {
                return HarnessUpdateResult {
                    id: id.to_string(),
                    success: false,
                    previous_version,
                    new_version,
                    message: Some(msg),
                    can_fallback_direct: None,
                    can_retry_without_timeout: None,
                };
            }
            HarnessUpdateResult {
                id: id.to_string(),
                success: true,
                previous_version,
                new_version,
                message: None,
                can_fallback_direct: None,
                can_retry_without_timeout: None,
            }
        }
        Ok(out) => HarnessUpdateResult {
            id: id.to_string(),
            success: false,
            previous_version,
            new_version,
            message: Some(extract_process_error(&out)),
            can_fallback_direct: None,
            can_retry_without_timeout: None,
        },
        Err(CommandRunError::TimedOut(elapsed)) => HarnessUpdateResult {
            id: id.to_string(),
            success: false,
            previous_version,
            new_version,
            message: Some(format_timeout_error(elapsed)),
            can_fallback_direct: None,
            can_retry_without_timeout: None,
        },
        Err(CommandRunError::Failed(err)) => {
            if advanced {
                return HarnessUpdateResult {
                    id: id.to_string(),
                    success: true,
                    previous_version,
                    new_version,
                    message: None,
                    can_fallback_direct: None,
                    can_retry_without_timeout: None,
                };
            }
            HarnessUpdateResult {
                id: id.to_string(),
                success: false,
                previous_version,
                new_version,
                message: Some(sanitize_error(&err)),
                can_fallback_direct: None,
                can_retry_without_timeout: None,
            }
        }
    }
}

fn failed_update_result(
    id: &str,
    previous_version: Option<String>,
    message: &str,
) -> HarnessUpdateResult {
    HarnessUpdateResult {
        id: id.to_string(),
        success: false,
        previous_version,
        new_version: None,
        message: Some(sanitize_error(message)),
        can_fallback_direct: None,
        can_retry_without_timeout: None,
    }
}

async fn run_npm_install_global_with_progress(
    npm: &Path,
    package_spec: &str,
    env: &HashMap<String, String>,
    cwd: &Path,
    timeout: Option<Duration>,
    app: Option<&AppHandle>,
    id: &str,
) -> Result<Output, CommandRunError> {
    run_bin_command_with_timeout_and_progress(
        npm,
        &["install", "-g", package_spec],
        env,
        cwd,
        timeout,
        app,
        id,
    )
    .await
}

async fn run_bin_command_with_timeout_and_progress(
    bin: &Path,
    args: &[&str],
    env: &HashMap<String, String>,
    cwd: &Path,
    timeout: Option<Duration>,
    app: Option<&AppHandle>,
    id: &str,
) -> Result<Output, CommandRunError> {
    let mut cmd = Command::new(bin);
    cmd.args(args)
        .current_dir(cwd)
        .env_clear()
        .envs(env.iter().filter(|(k, _)| k.as_str() != "CLAUDE_HELM_CLI"))
        .stdin(Stdio::null())
        .kill_on_drop(true);
    run_command_with_progress(cmd, timeout, app, id).await
}

fn format_timeout_error(timeout: Duration) -> String {
    let secs = timeout.as_secs().max(1);
    if secs >= 60 && secs % 60 == 0 {
        format!("更新超时（超过 {} 分钟）", secs / 60)
    } else {
        format!("更新超时（超过 {} 秒）", secs)
    }
}

async fn read_stream_with_progress<R: AsyncRead + Unpin>(
    mut reader: R,
    app: Option<AppHandle>,
    id: String,
    last_emit: Arc<Mutex<Instant>>,
) -> Vec<u8> {
    let mut captured = Vec::new();
    let mut line_buf = Vec::new();
    let mut chunk = [0u8; 4096];

    loop {
        match reader.read(&mut chunk).await {
            Ok(0) => break,
            Ok(n) => {
                let slice = &chunk[..n];
                if captured.len() < MAX_CAPTURE_BYTES {
                    let take = (MAX_CAPTURE_BYTES - captured.len()).min(n);
                    captured.extend_from_slice(&slice[..take]);
                }
                for &b in slice {
                    if b == b'\n' || b == b'\r' {
                        if !line_buf.is_empty() {
                            let text = String::from_utf8_lossy(&line_buf);
                            maybe_emit_throttled(app.as_ref(), &id, &text, &last_emit);
                            line_buf.clear();
                        }
                    } else if line_buf.len() < 1024 {
                        line_buf.push(b);
                    }
                }
            }
            Err(_) => break,
        }
    }
    if !line_buf.is_empty() {
        let text = String::from_utf8_lossy(&line_buf);
        emit_progress(app.as_ref(), &id, &text);
    }
    captured
}

fn maybe_emit_throttled(
    app: Option<&AppHandle>,
    id: &str,
    raw_line: &str,
    last_emit: &Mutex<Instant>,
) {
    let Some(app) = app else { return };
    let cleaned = sanitize_progress_line(raw_line);
    if cleaned.is_empty() {
        return;
    }
    let now = Instant::now();
    if let Ok(mut last) = last_emit.lock() {
        if now.duration_since(*last) < PROGRESS_THROTTLE {
            return;
        }
        *last = now;
    }
    let _ = app.emit(
        "harness-update-progress",
        HarnessUpdateProgress {
            id: id.to_string(),
            detail: cleaned,
        },
    );
}

async fn run_command_with_progress(
    mut cmd: Command,
    timeout: Option<Duration>,
    app: Option<&AppHandle>,
    id: &str,
) -> Result<Output, CommandRunError> {
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|err| CommandRunError::Failed(format!("执行更新命令失败：{err}")))?;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let last_emit = Arc::new(Mutex::new(
        Instant::now()
            .checked_sub(PROGRESS_THROTTLE)
            .unwrap_or_else(Instant::now),
    ));

    let out_task = tokio::spawn({
        let app = app.cloned();
        let id = id.to_string();
        let last_emit = Arc::clone(&last_emit);
        async move {
            match stdout_pipe {
                Some(pipe) => read_stream_with_progress(pipe, app, id, last_emit).await,
                None => Vec::new(),
            }
        }
    });
    let err_task = tokio::spawn({
        let app = app.cloned();
        let id = id.to_string();
        let last_emit = Arc::clone(&last_emit);
        async move {
            match stderr_pipe {
                Some(pipe) => read_stream_with_progress(pipe, app, id, last_emit).await,
                None => Vec::new(),
            }
        }
    });

    let wait_res = match timeout {
        Some(limit) => match tokio::time::timeout(limit, child.wait()).await {
            Ok(res) => Ok(res),
            Err(_) => Err(limit),
        },
        None => Ok(child.wait().await),
    };
    match wait_res {
        Ok(Ok(status)) => {
            let stdout = out_task.await.unwrap_or_default();
            let stderr = err_task.await.unwrap_or_default();
            Ok(Output {
                status,
                stdout,
                stderr,
            })
        }
        Ok(Err(err)) => {
            out_task.abort();
            err_task.abort();
            Err(CommandRunError::Failed(format!("执行更新命令失败：{err}")))
        }
        Err(limit) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            out_task.abort();
            err_task.abort();
            Err(CommandRunError::TimedOut(limit))
        }
    }
}

fn find_npm(env: &HashMap<String, String>) -> Option<PathBuf> {
    let path_var = env.get("PATH").map(String::as_str).unwrap_or("");
    harness::find_in_path("npm", path_var)
}

fn is_npm_package_bin(bin: &Path, package_subpath: &str) -> bool {
    std::fs::canonicalize(bin)
        .map(|resolved| resolved.to_string_lossy().contains(package_subpath))
        .unwrap_or(false)
}

fn output_indicates_failure(out: &Output) -> bool {
    let stdout = strip_ansi(&String::from_utf8_lossy(&out.stdout));
    let stderr = strip_ansi(&String::from_utf8_lossy(&out.stderr));
    let combined = format!("{stdout}\n{stderr}").to_ascii_lowercase();
    combined.lines().any(|line| {
        let trimmed = line.trim();
        trimmed.starts_with("error:")
            || trimmed.starts_with("error ")
            || trimmed.starts_with("failed")
            || trimmed.contains("update failed")
            || trimmed.contains("failed to ")
            || trimmed.contains("unable to ")
            || trimmed.contains("permission denied")
            || trimmed.contains("eacces")
            || trimmed.contains("eperm")
    })
}

fn extract_process_error(out: &Output) -> String {
    let stderr = sanitize_error(&String::from_utf8_lossy(&out.stderr));
    if !stderr.is_empty() {
        return stderr;
    }
    let stdout = sanitize_error(&String::from_utf8_lossy(&out.stdout));
    if !stdout.is_empty() {
        return stdout;
    }
    format!("更新失败（退出码 {}）", out.status.code().unwrap_or(-1))
}

async fn changelog_claude(state: &AppState, target: Option<String>) -> HarnessChangelog {
    let launch = match prepare_claude_launch(state).await {
        Ok(launch) => launch,
        Err(err) if err.code == "claude_not_found" || err.code == "claude_initializing" => {
            return HarnessChangelog {
                id: "claude".to_string(),
                version: target,
                notes: None,
                release_url: CLAUDE_RELEASE_URL.to_string(),
                error: Some(sanitize_error(&err.message)),
            };
        }
        Err(_) => {
            return HarnessChangelog {
                id: "claude".to_string(),
                version: target,
                notes: None,
                release_url: CLAUDE_RELEASE_URL.to_string(),
                error: Some("ClaudeGuard 未放行，暂无法获取 Claude 更新说明".to_string()),
            };
        }
    };

    match curl_get(
        CLAUDE_CHANGELOG_RAW_URL,
        &launch.env,
        CLAUDE_CHANGELOG_TIMEOUT_SECS,
        &[],
    )
    .await
    {
        Ok(markdown) => {
            let (version, notes) = parse_claude_changelog(&markdown, target.as_deref());
            HarnessChangelog {
                id: "claude".to_string(),
                version: version.or(target),
                notes,
                release_url: CLAUDE_RELEASE_URL.to_string(),
                error: None,
            }
        }
        Err(err) => HarnessChangelog {
            id: "claude".to_string(),
            version: target,
            notes: None,
            release_url: CLAUDE_RELEASE_URL.to_string(),
            error: Some(sanitize_error(&err)),
        },
    }
}

async fn changelog_codex(state: &AppState, target: Option<String>) -> HarnessChangelog {
    let env = match acp_user_env(state, "codex").await {
        Ok(env) => env,
        Err(err) => {
            return HarnessChangelog {
                id: "codex".to_string(),
                version: target,
                notes: None,
                release_url: CODEX_RELEASE_URL.to_string(),
                error: Some(sanitize_error(&err.message)),
            };
        }
    };

    match curl_get(
        CODEX_RELEASES_API_URL,
        &env,
        GITHUB_CHANGELOG_TIMEOUT_SECS,
        &[("Accept", "application/vnd.github+json")],
    )
    .await
    {
        Ok(body) => match parse_codex_releases(&body, target.as_deref()) {
            Ok((version, notes, release_url)) => HarnessChangelog {
                id: "codex".to_string(),
                version: version.or(target),
                notes,
                release_url,
                error: None,
            },
            Err(err) => HarnessChangelog {
                id: "codex".to_string(),
                version: target,
                notes: None,
                release_url: CODEX_RELEASE_URL.to_string(),
                error: Some(sanitize_error(&err)),
            },
        },
        Err(err) => HarnessChangelog {
            id: "codex".to_string(),
            version: target,
            notes: None,
            release_url: CODEX_RELEASE_URL.to_string(),
            error: Some(sanitize_error(&err)),
        },
    }
}

async fn changelog_antigravity(state: &AppState, target: Option<String>) -> HarnessChangelog {
    let env = match acp_user_env(state, "antigravity").await {
        Ok(env) => env,
        Err(err) => {
            return HarnessChangelog {
                id: "antigravity".to_string(),
                version: target,
                notes: None,
                release_url: ANTIGRAVITY_RELEASE_URL.to_string(),
                error: Some(sanitize_error(&err.message)),
            };
        }
    };

    match curl_get(
        ANTIGRAVITY_CHANGELOG_RAW_URL,
        &env,
        ANTIGRAVITY_CHANGELOG_TIMEOUT_SECS,
        &[],
    )
    .await
    {
        Ok(markdown) => {
            let (version, notes) = parse_antigravity_changelog(&markdown, target.as_deref());
            HarnessChangelog {
                id: "antigravity".to_string(),
                version: version.or(target),
                notes,
                release_url: ANTIGRAVITY_RELEASE_URL.to_string(),
                error: None,
            }
        }
        Err(err) => HarnessChangelog {
            id: "antigravity".to_string(),
            version: target,
            notes: None,
            release_url: ANTIGRAVITY_RELEASE_URL.to_string(),
            error: Some(sanitize_error(&err)),
        },
    }
}

async fn changelog_github_latest(
    state: &AppState,
    meta: HarnessMeta,
    api_url: &str,
    target: Option<String>,
) -> HarnessChangelog {
    let env = match acp_user_env(state, meta.id).await {
        Ok(env) => env,
        Err(err) => {
            return HarnessChangelog {
                id: meta.id.to_string(),
                version: target,
                notes: None,
                release_url: meta.release_url.to_string(),
                error: Some(sanitize_error(&err.message)),
            };
        }
    };

    let release = curl_get(
        api_url,
        &env,
        GITHUB_CHANGELOG_TIMEOUT_SECS,
        &[("Accept", "application/vnd.github+json")],
    ).await.and_then(|body| {
        if meta.id == "kimi" {
            parse_kimi_releases(&body, target.as_deref())
        } else {
            parse_github_latest_release(&body, meta.release_url)
        }
    });
    match release {
        Ok((version, notes, release_url)) => HarnessChangelog {
            id: meta.id.to_string(),
            version: version.or(target),
            notes,
            release_url,
            error: None,
        },
        Err(err) => HarnessChangelog {
            id: meta.id.to_string(),
            version: target,
            notes: None,
            release_url: meta.release_url.to_string(),
            error: Some(sanitize_error(&err)),
        },
    }
}

fn parse_plugin_changelog(
    id: &str,
    target: Option<String>,
    value: Option<Value>,
) -> HarnessChangelog {
    let Some(val) = value else {
        return HarnessChangelog {
            id: id.to_string(),
            version: target,
            notes: None,
            release_url: String::new(),
            error: None,
        };
    };
    let Some(obj) = val.as_object() else {
        return HarnessChangelog {
            id: id.to_string(),
            version: target,
            notes: None,
            release_url: String::new(),
            error: Some("插件返回的更新说明格式无效".to_string()),
        };
    };
    let version = normalize_plugin_version(obj.get("version").and_then(Value::as_str)).or(target);
    let notes = obj
        .get("notes")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| truncate_markdown(s, MAX_CHANGELOG_CHARS));
    let release_url = sanitize_http_url(obj.get("releaseUrl").and_then(Value::as_str));
    let error = obj
        .get("error")
        .and_then(Value::as_str)
        .map(sanitize_error)
        .filter(|s| !s.is_empty());

    HarnessChangelog {
        id: id.to_string(),
        version,
        notes,
        release_url,
        error,
    }
}

async fn changelog_plugin(
    state: &AppState,
    id: &str,
    target: Option<String>,
) -> HarnessChangelog {
    let Some(plugin_info) = crate::plugins::update_plugin(state, id) else {
        return HarnessChangelog {
            id: id.to_string(),
            version: target,
            notes: None,
            release_url: String::new(),
            error: Some("未找到该运行环境插件".to_string()),
        };
    };
    if !plugin_info.ready || !plugin_info.supports_updates {
        return HarnessChangelog {
            id: id.to_string(),
            version: target,
            notes: None,
            release_url: String::new(),
            error: Some("该插件未启用更新检测能力".to_string()),
        };
    }
    let launch = match acp_launch(state, id).await {
        Ok(launch) => launch,
        Err(err) => {
            return HarnessChangelog {
                id: id.to_string(),
                version: target,
                notes: None,
                release_url: String::new(),
                error: Some(sanitize_error(&err.message)),
            };
        }
    };
    match crate::acp::plugin_changelog(&launch, target.as_deref()).await {
        Ok(val) => parse_plugin_changelog(id, target, val),
        Err(err) => HarnessChangelog {
            id: id.to_string(),
            version: target,
            notes: None,
            release_url: String::new(),
            error: Some(sanitize_error(&err)),
        },
    }
}

/// Parses Claude's `CHANGELOG.md` and extracts the section matching `target_version`,
/// or up to 2 newest `## ` sections capped at `MAX_CHANGELOG_CHARS`.
fn parse_claude_changelog(
    markdown: &str,
    target_version: Option<&str>,
) -> (Option<String>, Option<String>) {
    struct Section {
        heading: String,
        version: Option<String>,
        body: String,
    }

    let mut sections: Vec<Section> = Vec::new();
    let mut current_heading: Option<String> = None;
    let mut current_lines: Vec<&str> = Vec::new();

    for line in markdown.lines() {
        if let Some(heading) = line.strip_prefix("## ") {
            if let Some(prev_heading) = current_heading.take() {
                let body = current_lines.join("\n").trim().to_string();
                let version = extract_heading_version(&prev_heading);
                sections.push(Section {
                    heading: prev_heading,
                    version,
                    body,
                });
            }
            current_heading = Some(heading.trim().to_string());
            current_lines.clear();
        } else if current_heading.is_some() {
            current_lines.push(line);
        }
    }

    if let Some(prev_heading) = current_heading {
        let body = current_lines.join("\n").trim().to_string();
        let version = extract_heading_version(&prev_heading);
        sections.push(Section {
            heading: prev_heading,
            version,
            body,
        });
    }

    if sections.is_empty() {
        return (None, None);
    }

    if let Some(target) = target_version.and_then(normalize_version_display) {
        if let Some(matched) = sections
            .iter()
            .find(|sec| sec.version.as_deref() == Some(target.as_str()))
        {
            let notes = if matched.body.is_empty() {
                None
            } else {
                Some(truncate_markdown(&matched.body, MAX_CHANGELOG_CHARS))
            };
            return (matched.version.clone().or(Some(target)), notes);
        }
    }

    let first = &sections[0];
    let version = first.version.clone();
    let mut combined = String::new();
    for (idx, sec) in sections.iter().take(2).enumerate() {
        if sec.body.is_empty() {
            continue;
        }
        let chunk = format!("## {}\n{}", sec.heading, sec.body);
        if idx == 0 {
            combined = truncate_markdown(&chunk, MAX_CHANGELOG_CHARS);
        } else {
            let candidate = format!("{combined}\n\n{chunk}");
            if candidate.chars().count() <= MAX_CHANGELOG_CHARS {
                combined = candidate;
            }
        }
    }

    let notes = (!combined.trim().is_empty()).then_some(combined);
    (version, notes)
}

fn parse_codex_releases(
    json_body: &str,
    target_version: Option<&str>,
) -> Result<(Option<String>, Option<String>, String), String> {
    let releases: Vec<Value> =
        serde_json::from_str(json_body).map_err(|_| "无法解析 Codex 发布说明".to_string())?;
    let non_drafts: Vec<&Value> = releases
        .iter()
        .filter(|rel| rel.get("draft").and_then(Value::as_bool) != Some(true))
        .collect();
    if non_drafts.is_empty() {
        return Err("未找到 Codex 发布说明".to_string());
    }

    let normalized_target = target_version.and_then(normalize_tag_version);
    let chosen = normalized_target
        .as_deref()
        .and_then(|tv| {
            let rust_tag = format!("rust-v{tv}");
            let v_tag = format!("v{tv}");
            non_drafts.iter().copied().find(|rel| {
                rel.get("tag_name")
                    .and_then(Value::as_str)
                    .is_some_and(|tag| tag == rust_tag || tag == v_tag || tag == tv)
            })
        })
        .or_else(|| {
            non_drafts
                .iter()
                .copied()
                .find(|rel| rel.get("prerelease").and_then(Value::as_bool) != Some(true))
        })
        .unwrap_or(non_drafts[0]);

    let version = chosen
        .get("tag_name")
        .and_then(Value::as_str)
        .and_then(normalize_tag_version);
    let notes = chosen
        .get("body")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| truncate_markdown(s, MAX_CHANGELOG_CHARS));
    let release_url = chosen
        .get("html_url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(CODEX_RELEASE_URL)
        .to_string();

    Ok((version, notes, release_url))
}

fn parse_github_latest_release(
    json_body: &str,
    default_url: &str,
) -> Result<(Option<String>, Option<String>, String), String> {
    let release: Value =
        serde_json::from_str(json_body).map_err(|_| "无法解析 GitHub 发布说明".to_string())?;
    if !release.is_object() {
        return Err("GitHub 发布说明格式无效".to_string());
    }
    let version = release
        .get("tag_name")
        .and_then(Value::as_str)
        .and_then(normalize_tag_version);
    let notes = release
        .get("body")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| truncate_markdown(s, MAX_CHANGELOG_CHARS));
    let release_url = release
        .get("html_url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(default_url)
        .to_string();

    Ok((version, notes, release_url))
}

fn parse_kimi_releases(
    json_body: &str,
    target_version: Option<&str>,
) -> Result<(Option<String>, Option<String>, String), String> {
    let releases: Vec<Value> =
        serde_json::from_str(json_body).map_err(|_| "无法解析 GitHub 发布说明".to_string())?;
    let target = target_version.and_then(normalize_version_display);
    let (version, release) = releases.iter().filter_map(|release| {
        if release["draft"] == true || release["prerelease"] == true { return None; }
        let tag = release["tag_name"].as_str()?.strip_prefix(KIMI_TAG_PREFIX)?;
        let version = semver::Version::parse(tag).ok()?;
        if !version.pre.is_empty() || target.as_deref().is_some_and(|t| t != tag) {
            return None;
        }
        Some((version, release))
    }).max_by(|a, b| a.0.cmp(&b.0))
        .ok_or_else(|| "未找到 Kimi Code 发布说明".to_string())?;
    let notes = release["body"].as_str().map(str::trim).filter(|s| !s.is_empty())
        .map(|s| truncate_markdown(s, MAX_CHANGELOG_CHARS));
    let url = sanitize_http_url(release["html_url"].as_str());
    Ok((Some(version.to_string()), notes, if url.is_empty() { KIMI_RELEASE_URL.into() } else { url }))
}

/// Locates `## Antigravity CLI` in `changelog.md` and extracts the entry matching
/// `target_version` (or the newest `### [v...]` entry under that section).
fn parse_antigravity_changelog(
    markdown: &str,
    target_version: Option<&str>,
) -> (Option<String>, Option<String>) {
    struct Entry {
        version: Option<String>,
        body: String,
    }

    let mut in_cli_section = false;
    let mut entries: Vec<Entry> = Vec::new();
    let mut current_version: Option<Option<String>> = None;
    let mut current_lines: Vec<&str> = Vec::new();

    for line in markdown.lines() {
        let trimmed = line.trim();
        if let Some(section_title) = trimmed.strip_prefix("## ") {
            if in_cli_section {
                if let Some(ver) = current_version.take() {
                    entries.push(Entry {
                        version: ver,
                        body: current_lines.join("\n").trim().to_string(),
                    });
                }
                break;
            }
            if section_title
                .trim()
                .eq_ignore_ascii_case("Antigravity CLI")
            {
                in_cli_section = true;
            }
            continue;
        }

        if !in_cli_section {
            continue;
        }

        if let Some(sub_heading) = trimmed.strip_prefix("### ") {
            let entry_version = extract_heading_version(sub_heading);
            if trimmed.starts_with("### [v") || entry_version.is_some() {
                if let Some(ver) = current_version.take() {
                    entries.push(Entry {
                        version: ver,
                        body: current_lines.join("\n").trim().to_string(),
                    });
                }
                current_version = Some(entry_version);
                current_lines.clear();
            } else if current_version.is_some() {
                current_lines.push(line);
            }
        } else if current_version.is_some() {
            current_lines.push(line);
        }
    }

    if in_cli_section {
        if let Some(ver) = current_version {
            entries.push(Entry {
                version: ver,
                body: current_lines.join("\n").trim().to_string(),
            });
        }
    }

    if entries.is_empty() {
        return (None, None);
    }

    let target_norm = target_version.and_then(normalize_version_display);
    let chosen = target_norm
        .as_deref()
        .and_then(|tv| {
            entries
                .iter()
                .find(|entry| entry.version.as_deref() == Some(tv))
        })
        .unwrap_or(&entries[0]);

    let notes = (!chosen.body.is_empty())
        .then(|| truncate_markdown(&chosen.body, MAX_CHANGELOG_CHARS));
    (chosen.version.clone(), notes)
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ParsedVersion {
    Semver(semver::Version),
    Tuple(Vec<u64>),
}

impl ParsedVersion {
    fn as_tuple_and_pre(&self) -> (Vec<u64>, bool) {
        match self {
            Self::Semver(v) => (vec![v.major, v.minor, v.patch], !v.pre.is_empty()),
            Self::Tuple(parts) => (parts.clone(), false),
        }
    }
}

impl Ord for ParsedVersion {
    fn cmp(&self, other: &Self) -> Ordering {
        match (self, other) {
            (Self::Semver(a), Self::Semver(b)) => a.cmp(b),
            _ => {
                let (parts_a, pre_a) = self.as_tuple_and_pre();
                let (parts_b, pre_b) = other.as_tuple_and_pre();
                let len = parts_a.len().max(parts_b.len());
                for idx in 0..len {
                    let a = parts_a.get(idx).copied().unwrap_or(0);
                    let b = parts_b.get(idx).copied().unwrap_or(0);
                    match a.cmp(&b) {
                        Ordering::Equal => continue,
                        ord => return ord,
                    }
                }
                // Release (> pre-release) when numeric parts are identical.
                (!pre_a).cmp(&(!pre_b))
            }
        }
    }
}

impl PartialOrd for ParsedVersion {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

fn extract_version_token(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    let bytes = trimmed.as_bytes();
    for start in 0..bytes.len() {
        if !bytes[start].is_ascii_digit() {
            continue;
        }
        // Only start on token boundary or right after 'v'/'V' or '['.
        if start > 0 {
            let prev = bytes[start - 1];
            if prev.is_ascii_alphanumeric() && !matches!(prev, b'v' | b'V') {
                continue;
            }
        }

        let mut pos = start;
        let mut dot_count = 0;
        let mut valid_segment = true;
        while pos < bytes.len() {
            let seg_start = pos;
            while pos < bytes.len() && bytes[pos].is_ascii_digit() {
                pos += 1;
            }
            if pos == seg_start {
                valid_segment = false;
                break;
            }
            if pos < bytes.len() && bytes[pos] == b'.' {
                dot_count += 1;
                pos += 1;
            } else {
                break;
            }
        }
        if !valid_segment || dot_count == 0 {
            continue;
        }

        // Consume optional semver prerelease (-...) and build metadata (+...).
        while pos < bytes.len() {
            let ch = bytes[pos];
            if ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'+' | b'.') {
                pos += 1;
            } else {
                break;
            }
        }

        let token = trimmed[start..pos].trim_end_matches(['.', '-', '+']);
        if !token.is_empty() {
            return Some(token.to_string());
        }
    }
    None
}

fn parse_version(raw: &str) -> Option<ParsedVersion> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix("rust-v")
        .or_else(|| trimmed.strip_prefix('v'))
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);

    if let Ok(v) = semver::Version::parse(stripped) {
        return Some(ParsedVersion::Semver(v));
    }

    let token = extract_version_token(stripped)?;
    if let Ok(v) = semver::Version::parse(&token) {
        return Some(ParsedVersion::Semver(v));
    }

    // Numeric tuple fallback for non-strict versions (e.g. `1.2`, `1.2.3.4`, `02.1.3`).
    let numeric_head = token.split(['-', '+']).next().unwrap_or(&token);
    let parts: Option<Vec<u64>> = numeric_head
        .split('.')
        .map(|part| part.parse::<u64>().ok())
        .collect();
    let parts = parts.filter(|p| p.len() >= 2)?;
    Some(ParsedVersion::Tuple(parts))
}

fn normalize_version_display(raw: &str) -> Option<String> {
    let token = extract_version_token(raw)?;
    parse_version(&token).map(|_| token)
}

fn normalize_tag_version(tag: &str) -> Option<String> {
    let trimmed = tag.trim();
    let stripped = trimmed.strip_prefix("rust-v").unwrap_or(trimmed);
    normalize_version_display(stripped)
}

fn extract_heading_version(heading: &str) -> Option<String> {
    normalize_version_display(heading)
}

fn is_newer_version(current: &str, latest: &str) -> bool {
    match (parse_version(current), parse_version(latest)) {
        (Some(cur), Some(lat)) => lat > cur,
        _ => false,
    }
}

fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();

    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    for c in chars.by_ref() {
                        if ('@'..='~').contains(&c) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    while let Some(c) = chars.next() {
                        if c == '\x07' {
                            break;
                        }
                        if c == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                Some(next) if (' '..='~').contains(&next) => {
                    chars.next();
                }
                _ => {}
            }
            continue;
        }
        out.push(ch);
    }
    out
}

fn sanitize_error(raw: &str) -> String {
    let no_ansi = strip_ansi(raw);
    let mut segments = Vec::new();

    for line in no_ansi.lines() {
        let cleaned_line = line.trim_end_matches('\r');
        let last_frame = cleaned_line
            .rsplit('\r')
            .map(str::trim)
            .find(|seg| !seg.is_empty());
        if let Some(frame) = last_frame {
            let filtered: String = frame
                .chars()
                .map(|c| if c.is_control() { ' ' } else { c })
                .collect();
            let collapsed = filtered.split_whitespace().collect::<Vec<_>>().join(" ");
            if !collapsed.is_empty() {
                segments.push(collapsed);
            }
        }
    }

    let joined = segments.join(" ");
    truncate_chars(&joined, MAX_ERROR_CHARS)
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_string();
    }
    if max_chars <= 3 {
        return text.chars().take(max_chars).collect();
    }
    let mut truncated: String = text.chars().take(max_chars - 3).collect();
    truncated.push_str("...");
    truncated
}

fn truncate_markdown(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let mut out = String::new();
    for line in trimmed.lines() {
        let next_len = if out.is_empty() {
            line.chars().count()
        } else {
            out.chars().count() + 1 + line.chars().count()
        };
        if next_len > max_chars.saturating_sub(4) {
            break;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(line);
    }
    if out.is_empty() {
        return truncate_chars(trimmed, max_chars);
    }
    out.push_str("\n...");
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_parsing_and_comparison_handles_standard_prerelease_and_non_strict() {
        assert!(is_newer_version("2.1.337", "2.1.348"));
        assert!(is_newer_version("v1.5.21", "1.5.31"));
        assert!(!is_newer_version("0.174.0", "0.174.0"));
        assert!(!is_newer_version("2.1.350", "2.1.348"));

        assert!(is_newer_version("1.5.0-beta.1", "1.5.0"));
        assert!(!is_newer_version("1.5.0", "1.5.0-beta.1"));
        assert!(is_newer_version("1.5.0-alpha.1", "1.5.0-beta.1"));

        // Non-strict tuple fallbacks
        assert!(is_newer_version("1.2", "1.2.1"));
        assert!(!is_newer_version("1.2", "1.2.0"));
        assert!(is_newer_version("1.2.3.4", "1.2.3.5"));
        assert!(!is_newer_version("1.2.3.5", "1.2.3.4"));
        assert!(is_newer_version("02.01.03", "2.1.4"));

        // Invalid versions never falsely report an update
        assert!(!is_newer_version("unknown", "1.0.0"));
        assert!(!is_newer_version("1.0.0", "unknown"));
        assert_eq!(normalize_version_display("  v2.1.348\n").as_deref(), Some("2.1.348"));
    }

    #[test]
    fn sanitize_error_strips_ansi_control_chars_spinner_and_truncates() {
        let raw = "\r⠋ Checking...\r\x1b[31mError:\x1b[0m request\x07 failed\n\x1b]0;title\x07details\x00here\tline2";
        assert_eq!(sanitize_error(raw), "Error: request failed details here line2");

        let long = format!("\x1b[33m{}\x1b[0m", "a".repeat(350));
        let sanitized = sanitize_error(&long);
        assert_eq!(sanitized.chars().count(), 300);
        assert!(sanitized.ends_with("..."));
    }

    #[test]
    fn parses_claude_changelog_target_and_newest_sections() {
        let md = r#"# Changelog

## 2.1.348

### Features
- Added update check

## 2.1.347

- Fixed crash

## 2.1.346

- Older item
"#;
        let (ver, notes) = parse_claude_changelog(md, Some("v2.1.347"));
        assert_eq!(ver.as_deref(), Some("2.1.347"));
        assert_eq!(notes.as_deref(), Some("- Fixed crash"));

        let (ver, notes) = parse_claude_changelog(md, None);
        assert_eq!(ver.as_deref(), Some("2.1.348"));
        let notes = notes.unwrap();
        assert!(notes.contains("## 2.1.348"));
        assert!(notes.contains("## 2.1.347"));
        assert!(!notes.contains("2.1.346"));

        let (ver, notes) = parse_claude_changelog(md, Some("9.9.9"));
        assert_eq!(ver.as_deref(), Some("2.1.348"));
        assert!(notes.unwrap().contains("Added update check"));
    }

    #[test]
    fn parses_codex_github_releases_preferring_non_draft_matching_tag() {
        let json = r#"[
            {
                "tag_name": "rust-v0.179.0-alpha.1",
                "draft": false,
                "prerelease": true,
                "body": "Alpha notes",
                "html_url": "https://github.com/openai/codex/releases/tag/rust-v0.179.0-alpha.1"
            },
            {
                "tag_name": "rust-v0.178.0",
                "draft": true,
                "prerelease": false,
                "body": "Draft notes",
                "html_url": "https://github.com/openai/codex/releases/tag/draft"
            },
            {
                "tag_name": "rust-v0.178.0",
                "draft": false,
                "prerelease": false,
                "body": "Stable release notes",
                "html_url": "https://github.com/openai/codex/releases/tag/rust-v0.178.0"
            },
            {
                "tag_name": "v0.177.0",
                "draft": false,
                "prerelease": false,
                "body": "Previous notes",
                "html_url": "https://github.com/openai/codex/releases/tag/v0.177.0"
            }
        ]"#;

        let (ver, notes, url) = parse_codex_releases(json, Some("0.178.0")).unwrap();
        assert_eq!(ver.as_deref(), Some("0.178.0"));
        assert_eq!(notes.as_deref(), Some("Stable release notes"));
        assert_eq!(
            url,
            "https://github.com/openai/codex/releases/tag/rust-v0.178.0"
        );

        let (ver, notes, url) = parse_codex_releases(json, Some("0.177.0")).unwrap();
        assert_eq!(ver.as_deref(), Some("0.177.0"));
        assert_eq!(notes.as_deref(), Some("Previous notes"));
        assert_eq!(url, "https://github.com/openai/codex/releases/tag/v0.177.0");

        // Fallback picks latest non-draft non-prerelease
        let (ver, notes, _) = parse_codex_releases(json, None).unwrap();
        assert_eq!(ver.as_deref(), Some("0.178.0"));
        assert_eq!(notes.as_deref(), Some("Stable release notes"));
    }

    #[test]
    fn parses_antigravity_changelog_under_cli_section() {
        let md = r#"# Changelog

## Antigravity IDE

### [v9.9.9] - 2026-12-15
- Should be ignored

## Antigravity CLI

### [v1.5.31] - 2026-12-12
#### Highlights
- Faster startup
- Improved reliability

### [v1.5.21] - 2026-12-01
- Older CLI entry

## Other Section

### [v1.0.0]
- Ignored trailing section
"#;

        let (ver, notes) = parse_antigravity_changelog(md, None);
        assert_eq!(ver.as_deref(), Some("1.5.31"));
        let notes = notes.unwrap();
        assert!(notes.contains("Faster startup"));
        assert!(!notes.contains("Older CLI entry"));
        assert!(!notes.contains("Should be ignored"));

        let md_with_subheadings = r#"## Antigravity CLI
### [v1.6.0] - 2026-12-14
### Bug Fixes
- Keep subheading inside version entry
### [v1.5.31] - 2026-12-12
- Previous
"#;
        let (ver, notes) = parse_antigravity_changelog(md_with_subheadings, None);
        assert_eq!(ver.as_deref(), Some("1.6.0"));
        let notes = notes.unwrap();
        assert!(notes.contains("### Bug Fixes"));
        assert!(notes.contains("Keep subheading inside version entry"));
        assert!(!notes.contains("Previous"));

        let (ver, notes) = parse_antigravity_changelog(md, Some("1.5.21"));
        assert_eq!(ver.as_deref(), Some("1.5.21"));
        assert_eq!(notes.as_deref(), Some("- Older CLI entry"));
    }

    #[test]
    fn json_serialization_matches_camel_case_contract() {
        let check = HarnessUpdateCheck {
            id: "claude".into(),
            name: "Claude Code".into(),
            installed: true,
            current_version: Some("2.1.346".into()),
            latest_version: Some("2.1.348".into()),
            update_available: true,
            can_update: true,
            release_url: CLAUDE_RELEASE_URL.into(),
            error: None,
        };
        let v = serde_json::to_value(&check).unwrap();
        assert_eq!(v["currentVersion"], "2.1.346");
        assert_eq!(v["latestVersion"], "2.1.348");
        assert_eq!(v["updateAvailable"], true);
        assert_eq!(v["canUpdate"], true);
        assert_eq!(v["releaseUrl"], CLAUDE_RELEASE_URL);

        let res = HarnessUpdateResult {
            id: "codex".into(),
            success: true,
            previous_version: Some("0.174.0".into()),
            new_version: Some("0.178.0".into()),
            message: None,
            can_fallback_direct: None,
            can_retry_without_timeout: Some(true),
        };
        let v = serde_json::to_value(&res).unwrap();
        assert_eq!(v["previousVersion"], "0.174.0");
        assert_eq!(v["newVersion"], "0.178.0");
        assert_eq!(v["canRetryWithoutTimeout"], true);

        let log = HarnessChangelog {
            id: "antigravity".into(),
            version: Some("1.5.31".into()),
            notes: Some("- Fix".into()),
            release_url: ANTIGRAVITY_RELEASE_URL.into(),
            error: None,
        };
        let v = serde_json::to_value(&log).unwrap();
        assert_eq!(v["releaseUrl"], ANTIGRAVITY_RELEASE_URL);
        assert_eq!(v["releaseUrl"], "https://antigravity.google/docs/changelog/?tab=cli");
    }

    #[tokio::test]
    async fn claude_operations_fail_closed_when_guard_is_unreachable() {
        let dir = std::env::temp_dir().join(format!(
            "helm-update-guard-test-{}",
            crate::history::new_uuid_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let state_dir = dir.join("state");
        let login_env = tokio::sync::OnceCell::new();
        login_env.set(Some(HashMap::new())).unwrap();
        let login_path = tokio::sync::OnceCell::new();
        login_path.set(None).unwrap();

        let state = AppState {
            claude_mode_path: state_dir.join("claude-mode.json"),
            claude_mode: tokio::sync::RwLock::new(Some(true)),
            claude_mode_changed: tokio::sync::Notify::new(),
            guard: crate::guard::GuardClient::with_endpoint(
                dir.join("missing.token"),
                "http://127.0.0.1:1".into(),
            ),
            sessions: crate::session::SessionManager::new(std::sync::Arc::new(|_, _| {})),
            acp: crate::acp::AcpManager::new(std::sync::Arc::new(|_, _| {})),
            router: crate::router::Hub::new(
                state_dir.join("router-workspaces.json"),
                std::sync::Arc::new(|_| Ok(())),
            ),
            status: Mutex::new(None),
            login_path,
            login_env,
            base_env: HashMap::new(),
            projects_root: dir.join("projects"),
            external_subagent_history: crate::external_subagent::History::new(state_dir.join("external-subagents")),
            provider: crate::provider::ProviderStore::new(
                dir.join("settings.json"),
                state_dir.join("provider"),
            ),
            provider_lock: tokio::sync::Mutex::new(()),
            updating_harnesses: Mutex::new(HashSet::new()),
            auth_tracker: std::sync::Arc::new(crate::auth_watch::AuthTracker::default()),
            media: Mutex::new(crate::media::MediaRegistry::default()),
            preview: Mutex::new(crate::preview::PreviewRegistry::default()),
        };

        let check = check_claude(&state).await;
        assert!(check.installed);
        assert!(!check.update_available);
        assert_eq!(
            check.error.as_deref(),
            Some("ClaudeGuard 未放行，暂无法检查 Claude 更新")
        );

        let update = update_claude(&state).await;
        assert!(!update.success);
        assert_eq!(update.can_fallback_direct, Some(true));
        assert!(update
            .message
            .as_deref()
            .unwrap()
            .contains("ClaudeGuard 未放行"));

        let log = changelog_claude(&state, Some("2.1.348".into())).await;
        assert_eq!(log.release_url, CLAUDE_RELEASE_URL);
        assert!(log
            .error
            .as_deref()
            .unwrap()
            .contains("ClaudeGuard 未放行"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn raii_update_guard_prevents_same_harness_concurrency_but_allows_others() {
        let set = Mutex::new(HashSet::new());

        let codex_guard = UpdateGuard::acquire(&set, "codex").unwrap();
        assert_eq!(
            UpdateGuard::acquire(&set, "codex").err().unwrap().code,
            "already_updating"
        );

        let claude_guard = UpdateGuard::acquire(&set, "claude").unwrap();
        drop(codex_guard);

        let codex_reacquired = UpdateGuard::acquire(&set, "codex");
        assert!(codex_reacquired.is_ok());

        drop(codex_reacquired);
        drop(claude_guard);
        assert!(set.lock().unwrap().is_empty());
    }

    #[test]
    fn resolves_and_validates_target_harnesses_preserving_order() {
        let dir = std::env::temp_dir().join(format!(
            "helm-update-targets-test-{}",
            crate::history::new_uuid_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let state_dir = dir.join("state");
        let state = AppState {
            claude_mode_path: state_dir.join("claude-mode.json"),
            claude_mode: tokio::sync::RwLock::new(Some(false)),
            claude_mode_changed: tokio::sync::Notify::new(),
            guard: crate::guard::GuardClient::with_endpoint(
                dir.join("missing.token"),
                "http://127.0.0.1:1".into(),
            ),
            sessions: crate::session::SessionManager::new(std::sync::Arc::new(|_, _| {})),
            acp: crate::acp::AcpManager::new(std::sync::Arc::new(|_, _| {})),
            router: crate::router::Hub::new(
                state_dir.join("router-workspaces.json"),
                std::sync::Arc::new(|_| Ok(())),
            ),
            status: Mutex::new(None),
            login_path: tokio::sync::OnceCell::new(),
            login_env: tokio::sync::OnceCell::new(),
            base_env: HashMap::new(),
            projects_root: dir.join("projects"),
            external_subagent_history: crate::external_subagent::History::new(state_dir.join("external-subagents")),
            provider: crate::provider::ProviderStore::new(
                dir.join("settings.json"),
                state_dir.join("provider"),
            ),
            provider_lock: tokio::sync::Mutex::new(()),
            updating_harnesses: Mutex::new(HashSet::new()),
            auth_tracker: std::sync::Arc::new(crate::auth_watch::AuthTracker::default()),
            media: Mutex::new(crate::media::MediaRegistry::default()),
            preview: Mutex::new(crate::preview::PreviewRegistry::default()),
        };

        let target_id = |target: &TargetHarness| match target {
            TargetHarness::Builtin(meta) => meta.id.to_string(),
            TargetHarness::Plugin { id, .. } => id.clone(),
        };

        let default_list = resolve_target_harnesses(&state, None).unwrap();
        let default_ids: Vec<String> = default_list.iter().map(target_id).collect();
        assert_eq!(
            default_ids,
            vec!["claude", "codex", "antigravity", "pi", "opencode", "kimi"]
        );

        let custom = resolve_target_harnesses(
            &state,
            Some(vec![
                "opencode".into(),
                "plugin.demo".into(),
                "claude".into(),
                "opencode".into(),
                "plugin.demo".into(),
            ]),
        )
        .unwrap();
        let custom_ids: Vec<String> = custom.iter().map(target_id).collect();
        assert_eq!(custom_ids, vec!["opencode", "plugin.demo", "claude"]);

        let unknown = resolve_target_harnesses(&state, Some(vec!["unknown".into()]));
        assert_eq!(unknown.err().unwrap().code, "bad_request");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn finish_update_result_rejects_regression_unadvanced_target_missing_version_and_output_error() {
        #[cfg(unix)]
        fn ok_output(stdout: &str, stderr: &str) -> Output {
            use std::os::unix::process::ExitStatusExt;
            Output {
                status: std::process::ExitStatus::from_raw(0),
                stdout: stdout.as_bytes().to_vec(),
                stderr: stderr.as_bytes().to_vec(),
            }
        }

        #[cfg(unix)]
        {
            // Regression (0.178.0 -> 0.159.2) MUST fail even on exit code 0!
            let regressed = finish_update_result(
                "codex",
                "Codex",
                Some("0.178.0".into()),
                Some("0.159.2".into()),
                Some("0.179.0"),
                Ok(ok_output("updated", "")),
            );
            assert!(!regressed.success);
            assert!(regressed.message.as_deref().unwrap().contains("版本异常回退"));
            assert!(regressed.message.as_deref().unwrap().contains("0.178.0 → 0.159.2"));

            // Unchanged when a newer target was expected MUST fail!
            let unchanged = finish_update_result(
                "codex",
                "Codex",
                Some("0.178.0".into()),
                Some("0.178.0".into()),
                Some("0.179.0"),
                Ok(ok_output("up to date", "")),
            );
            assert!(!unchanged.success);
            assert!(unchanged.message.as_deref().unwrap().contains("版本仍为 0.178.0"));
            assert!(unchanged.message.as_deref().unwrap().contains("0.179.0"));

            // Binary broken / unreadable version after update MUST fail!
            let missing_new = finish_update_result(
                "codex",
                "Codex",
                Some("0.178.0".into()),
                None,
                Some("0.179.0"),
                Ok(ok_output("", "")),
            );
            assert!(!missing_new.success);
            assert!(missing_new.message.as_deref().unwrap().contains("无法读取 Codex 当前版本"));

            // Error text in output without advancing MUST fail!
            let err_output = finish_update_result(
                "pi",
                "Pi",
                Some("1.0.0".into()),
                Some("1.0.0".into()),
                None,
                Ok(ok_output("", "Error: permission denied")),
            );
            assert!(!err_output.success);

            // Real upgrade succeeds!
            let upgraded = finish_update_result(
                "codex",
                "Codex",
                Some("0.178.0".into()),
                Some("0.179.0".into()),
                Some("0.179.0"),
                Ok(ok_output("changed 1 package", "")),
            );
            assert!(upgraded.success);
            assert_eq!(upgraded.new_version.as_deref(), Some("0.179.0"));
        }
    }

    #[test]
    fn parse_plugin_update_check_sanitizes_urls_and_computes_update_available() {
        let caps_check_only = crate::acp::PluginUpdateCaps {
            supported: true,
            can_run: false,
            can_changelog: false,
        };
        let check = parse_plugin_update_check(
            "plugin.demo",
            "Demo CLI",
            caps_check_only,
            &serde_json::json!({
                "currentVersion": "v1.2.0",
                "latestVersion": "1.3.0",
                "releaseUrl": "javascript:alert(1)",
                "canUpdate": true
            }),
        );
        assert!(check.installed);
        assert_eq!(check.current_version.as_deref(), Some("1.2.0"));
        assert_eq!(check.latest_version.as_deref(), Some("1.3.0"));
        assert!(check.update_available);
        // Handshake did not advertise `run: true`, so `canUpdate` stays false.
        assert!(!check.can_update);
        // Non-http(s) URL must be stripped.
        assert_eq!(check.release_url, "");

        let caps_full = crate::acp::PluginUpdateCaps {
            supported: true,
            can_run: true,
            can_changelog: true,
        };
        let check_full = parse_plugin_update_check(
            "plugin.demo",
            "Demo CLI",
            caps_full,
            &serde_json::json!({
                "currentVersion": "1.3.0",
                "latestVersion": "1.2.0",
                "releaseUrl": "https://example.com/releases/v1.3.0"
            }),
        );
        assert!(!check_full.update_available);
        assert!(check_full.can_update);
        assert_eq!(check_full.release_url, "https://example.com/releases/v1.3.0");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn plugin_updates_rpc_handles_check_run_regression_and_changelog() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "helm-plugin-updates-test-{}",
            crate::history::new_uuid_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let version_file = dir.join("version.txt");
        let mode_file = dir.join("mode.txt");
        let adapter = dir.join("adapter.sh");

        let script = format!(
            r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":1,"agentCapabilities":{{"_meta":{{"helm":{{"updates":{{"check":true,"run":true,"changelog":true}}}}}}}}}}}}'
      ;;
    *'"method":"_helm/updates/check"'*)
      ver=$(cat "{}")
      printf '%s\n' "{{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{{\"installed\":true,\"currentVersion\":\"$ver\",\"latestVersion\":\"2.0.0\",\"releaseUrl\":\"https://example.com/releases\"}}}}"
      ;;
    *'"method":"_helm/updates/run"'*)
      printf '%s\n' '{{"jsonrpc":"2.0","method":"_helm/updates/progress","params":{{"detail":"Downloading 2.0.0..."}}}}'
      mode=$(cat "{}")
      if [ "$mode" = "upgrade" ]; then
        printf '2.0.0' > "{}"
      elif [ "$mode" = "regress" ]; then
        printf '0.9.0' > "{}"
      fi
      printf '%s\n' '{{"jsonrpc":"2.0","id":2,"result":{{"success":true}}}}'
      ;;
    *'"method":"_helm/updates/changelog"'*)
      printf '%s\n' '{{"jsonrpc":"2.0","id":2,"result":{{"version":"2.0.0","notes":"- Added plugin updates","releaseUrl":"https://example.com/releases/v2.0.0"}}}}'
      ;;
  esac
done
"#,
            version_file.display(),
            mode_file.display(),
            version_file.display(),
            version_file.display()
        );
        std::fs::write(&adapter, script).unwrap();
        let mut perms = std::fs::metadata(&adapter).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&adapter, perms).unwrap();

        let launch = AcpLaunch {
            bin: adapter,
            args: Vec::new(),
            env: HashMap::from([
                ("PATH".into(), "/usr/bin:/bin".into()),
                ("HELM_HARNESS_PLUGIN_ID".into(), "plugin.demo".into()),
                ("HELM_PLUGIN_ROOT".into(), dir.to_string_lossy().into_owned()),
                ("HELM_PLUGIN_CAPABILITIES".into(), r#"["updates"]"#.into()),
            ]),
        };

        std::fs::write(&version_file, "1.0.0").unwrap();
        let check = check_plugin_harness("plugin.demo", "Demo CLI", &launch).await;
        assert!(check.installed);
        assert!(check.update_available);
        assert!(check.can_update);
        assert_eq!(check.current_version.as_deref(), Some("1.0.0"));
        assert_eq!(check.latest_version.as_deref(), Some("2.0.0"));

        // Regression must fail even when plugin reports success: true!
        std::fs::write(&mode_file, "regress").unwrap();
        let regressed = update_plugin_with_launch(
            "plugin.demo",
            "Demo CLI",
            &launch,
            Some("2.0.0"),
            Some(Duration::from_secs(10)),
            None,
        )
        .await;
        assert!(!regressed.success);
        assert_eq!(regressed.previous_version.as_deref(), Some("1.0.0"));
        assert_eq!(regressed.new_version.as_deref(), Some("0.9.0"));
        assert!(regressed.message.as_deref().unwrap().contains("版本异常回退"));

        // Real upgrade succeeds and updates version!
        std::fs::write(&version_file, "1.0.0").unwrap();
        std::fs::write(&mode_file, "upgrade").unwrap();
        let upgraded = update_plugin_with_launch(
            "plugin.demo",
            "Demo CLI",
            &launch,
            Some("2.0.0"),
            Some(Duration::from_secs(10)),
            None,
        )
        .await;
        assert!(upgraded.success, "expected upgrade success: {:?}", upgraded);
        assert_eq!(upgraded.previous_version.as_deref(), Some("1.0.0"));
        assert_eq!(upgraded.new_version.as_deref(), Some("2.0.0"));

        let changelog = crate::acp::plugin_changelog(&launch, Some("2.0.0"))
            .await
            .unwrap();
        let parsed = parse_plugin_changelog("plugin.demo", Some("2.0.0".into()), changelog);
        assert_eq!(parsed.version.as_deref(), Some("2.0.0"));
        assert_eq!(parsed.notes.as_deref(), Some("- Added plugin updates"));
        assert_eq!(parsed.release_url, "https://example.com/releases/v2.0.0");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn formats_timeout_errors_for_minutes_and_seconds() {
        assert_eq!(format_timeout_error(Duration::from_secs(600)), "更新超时（超过 10 分钟）");
        assert_eq!(format_timeout_error(Duration::from_secs(180)), "更新超时（超过 3 分钟）");
        assert_eq!(format_timeout_error(Duration::from_secs(45)), "更新超时（超过 45 秒）");
    }

    #[test]
    fn claude_native_args_pin_newer_version_and_channel_reader_respects_stable() {
        let dir = std::env::temp_dir().join(format!(
            "helm-claude-chan-test-{}",
            crate::history::new_uuid_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let settings = dir.join("settings.json");
        assert_eq!(read_claude_update_channel_from(&settings), "latest");
        std::fs::write(&settings, r#"{"autoUpdatesChannel":"stable"}"#).unwrap();
        assert_eq!(read_claude_update_channel_from(&settings), "stable");
        std::fs::write(&settings, r#"{"autoUpdatesChannel":"latest"}"#).unwrap();
        assert_eq!(read_claude_update_channel_from(&settings), "latest");
        let _ = std::fs::remove_dir_all(&dir);

        let native_bin = Path::new("/Users/dev/.local/bin/claude");
        assert_eq!(
            build_claude_update_args(native_bin, Some("2.1.346"), Some("2.1.348")),
            vec!["install".to_string(), "2.1.348".to_string()]
        );
        assert_eq!(
            build_claude_update_args(native_bin, Some("2.1.348"), Some("2.1.346")),
            vec!["update".to_string()]
        );
        let npm_bin = Path::new("/opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js");
        assert_eq!(
            build_claude_update_args(npm_bin, Some("2.1.346"), Some("2.1.348")),
            vec!["update".to_string()]
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn antigravity_update_waits_for_background_updater_and_handles_completion_takeover_and_timeout() {
        use std::os::unix::fs::PermissionsExt;
        use std::os::unix::io::AsRawFd;

        let dir = std::env::temp_dir().join(format!(
            "helm-agy-lock-test-{}",
            crate::history::new_uuid_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let lock_file = dir.join("update.lock");
        std::fs::write(&lock_file, b"").unwrap();
        let version_file = dir.join("version.txt");
        let mode_file = dir.join("mode.txt");
        let update_called_file = dir.join("update-called.flag");
        let bin = dir.join("fake-agy");

        let script = format!(
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then\n  cat \"{}\"\n  exit 0\nfi\ntouch \"{}\"\nmode=$(cat \"{}\")\nif [ \"$mode\" = \"busy\" ]; then\n  echo \"Error: update already in progress\" >&2\n  exit 1\nfi\nif [ \"$mode\" = \"takeover\" ]; then\n  echo \"1.5.31\" > \"{}\"\n  echo \"Updated to 1.5.31\"\n  exit 0\nfi\necho \"unexpected\" >&2\nexit 1\n",
            version_file.display(),
            update_called_file.display(),
            mode_file.display(),
            version_file.display()
        );
        std::fs::write(&bin, script).unwrap();
        let mut perms = std::fs::metadata(&bin).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&bin, perms).unwrap();

        let mut env = HashMap::new();
        env.insert("PATH".to_string(), "/usr/bin:/bin".to_string());

        // Case 1: background updater holds flock, finishes upgrade, and releases lock.
        let _ = std::fs::remove_file(&update_called_file);
        std::fs::write(&version_file, "1.5.30\n").unwrap();
        std::fs::write(&mode_file, "busy").unwrap();
        let held = std::fs::OpenOptions::new().read(true).open(&lock_file).unwrap();
        assert_eq!(unsafe { libc::flock(held.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) }, 0);
        assert!(is_file_locked(&lock_file));

        let ver_clone = version_file.clone();
        let flag_clone = update_called_file.clone();
        let releaser = tokio::spawn(async move {
            while !flag_clone.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
            std::fs::write(&ver_clone, "1.5.31\n").unwrap();
            drop(held);
        });

        let res1 = run_antigravity_update_with_timing(
            &bin,
            &env,
            &dir,
            Some(&lock_file),
            Some(Duration::from_secs(5)),
            Duration::from_millis(20),
        )
        .await;
        releaser.await.unwrap();
        assert!(!is_file_locked(&lock_file));
        assert!(res1.success, "expected success when bg updater finished: {:?}", res1);
        assert_eq!(res1.previous_version.as_deref(), Some("1.5.30"));
        assert_eq!(res1.new_version.as_deref(), Some("1.5.31"));

        // Case 2: background updater holds flock then fails without upgrading -> Helm takes over.
        let _ = std::fs::remove_file(&update_called_file);
        std::fs::write(&version_file, "1.5.30\n").unwrap();
        std::fs::write(&mode_file, "busy").unwrap();
        let held2 = std::fs::OpenOptions::new().read(true).open(&lock_file).unwrap();
        assert_eq!(unsafe { libc::flock(held2.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) }, 0);

        let mode_clone = mode_file.clone();
        let flag_clone2 = update_called_file.clone();
        let releaser2 = tokio::spawn(async move {
            while !flag_clone2.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
            std::fs::write(&mode_clone, "takeover").unwrap();
            drop(held2);
        });

        let res2 = run_antigravity_update_with_timing(
            &bin,
            &env,
            &dir,
            Some(&lock_file),
            Some(Duration::from_secs(5)),
            Duration::from_millis(20),
        )
        .await;
        releaser2.await.unwrap();
        assert!(res2.success, "expected takeover success: {:?}", res2);
        assert_eq!(res2.new_version.as_deref(), Some("1.5.31"));

        // Case 3: background updater stays locked past timeout -> friendly Chinese message.
        let _ = std::fs::remove_file(&update_called_file);
        std::fs::write(&version_file, "1.5.30\n").unwrap();
        std::fs::write(&mode_file, "busy").unwrap();
        let held3 = std::fs::OpenOptions::new().read(true).open(&lock_file).unwrap();
        assert_eq!(unsafe { libc::flock(held3.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) }, 0);

        let res3 = run_antigravity_update_with_timing(
            &bin,
            &env,
            &dir,
            Some(&lock_file),
            Some(Duration::from_millis(200)),
            Duration::from_millis(25),
        )
        .await;
        drop(held3);
        assert!(!res3.success);
        assert!(
            res3.message.as_deref().unwrap_or("").contains("Antigravity 正在后台自动更新"),
            "unexpected message: {:?}",
            res3.message
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn timeout_result_offers_no_timeout_retry_only_when_network_is_reachable() {
        let slow_guarded = build_timeout_result(
            "claude",
            Some("2.1.348".into()),
            Some("2.1.348".into()),
            Duration::from_secs(600),
            true,
            true,
        );
        assert!(!slow_guarded.success);
        assert_eq!(slow_guarded.can_retry_without_timeout, Some(true));
        assert_eq!(slow_guarded.can_fallback_direct, Some(true));
        let slow_msg = slow_guarded.message.as_deref().unwrap();
        assert!(slow_msg.contains("更新超时（超过 10 分钟）"));
        assert!(slow_msg.contains("网络连通正常"));
        assert!(slow_msg.contains("不限超时下载"));

        let blocked_guarded = build_timeout_result(
            "claude",
            Some("2.1.348".into()),
            Some("2.1.348".into()),
            Duration::from_secs(600),
            false,
            true,
        );
        assert!(!blocked_guarded.success);
        assert_eq!(blocked_guarded.can_retry_without_timeout, None);
        assert_eq!(blocked_guarded.can_fallback_direct, Some(true));
        assert!(blocked_guarded
            .message
            .as_deref()
            .unwrap()
            .contains("ClaudeGuard"));

        let slow_direct = build_timeout_result(
            "codex",
            Some("0.174.0".into()),
            None,
            Duration::from_secs(600),
            true,
            false,
        );
        assert_eq!(slow_direct.can_retry_without_timeout, Some(true));
        assert_eq!(slow_direct.can_fallback_direct, None);

        let unreachable_direct = build_timeout_result(
            "codex",
            Some("0.174.0".into()),
            None,
            Duration::from_secs(600),
            false,
            false,
        );
        assert_eq!(unreachable_direct.can_retry_without_timeout, None);
        assert_eq!(
            unreachable_direct.message.as_deref(),
            Some("更新超时（超过 10 分钟）")
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn run_command_with_progress_supports_timeout_and_unlimited_mode() {
        let mut timed_cmd = Command::new("/bin/sleep");
        timed_cmd.arg("2").kill_on_drop(true);
        let timed = run_command_with_progress(
            timed_cmd,
            Some(Duration::from_millis(80)),
            None,
            "claude",
        )
        .await;
        assert!(matches!(timed, Err(CommandRunError::TimedOut(d)) if d == Duration::from_millis(80)));

        let mut unlimited_cmd = Command::new("/bin/sh");
        unlimited_cmd
            .args(["-c", "sleep 0.1; echo ok"])
            .kill_on_drop(true);
        let unlimited = run_command_with_progress(unlimited_cmd, None, None, "claude").await;
        let out = unlimited.expect("unlimited command should complete");
        assert!(out.status.success());
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "ok");
    }

    #[test]
    fn parses_kimi_github_releases_filtering_desktop_draft_and_canary_tags() {
        let body = r#"[
            {"tag_name":"kimi-code-desktop@9.0.0"},
            {"tag_name":"@moonshot-ai/kimi-code@3.0.0","draft":true},
            {"tag_name":"@moonshot-ai/kimi-code@2.13.0","prerelease":true},
            {"tag_name":"@moonshot-ai/kimi-code@2.12.0-canary.1"},
            {"tag_name":"@moonshot-ai/kimi-code@2.9.0","body":"Older notes"},
            {"tag_name":"@moonshot-ai/kimi-code@2.11.0","body":"New notes","html_url":"javascript:alert(1)"}
        ]"#;
        let (version, notes, url) = parse_kimi_releases(body, None).unwrap();
        assert_eq!(version.as_deref(), Some("2.11.0"));
        assert_eq!(notes.as_deref(), Some("New notes"));
        assert_eq!(url, KIMI_RELEASE_URL);
        let (_, notes, _) = parse_kimi_releases(body, Some("2.9.0")).unwrap();
        assert_eq!(notes.as_deref(), Some("Older notes"));
        assert!(parse_kimi_releases(body, Some("9.0.0")).is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn kimi_update_runs_upgrade_yes_and_verifies_version_changes() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "helm-kimi-update-test-{}",
            crate::history::new_uuid_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let version_file = dir.join("version.txt");
        let args_file = dir.join("args.txt");
        let mode_file = dir.join("mode.txt");
        let bin = dir.join("fake-kimi");

        let script = format!(
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then\n  cat \"{}\"\n  exit 0\nfi\nprintf '%s\\n' \"$*\" > \"{}\"\nmode=$(cat \"{}\")\nif [ \"$mode\" = \"upgrade\" ]; then\n  printf '2.11.0\\n' > \"{}\"\n  echo \"Upgraded to 2.11.0\"\n  exit 0\nfi\nif [ \"$mode\" = \"regress\" ]; then\n  printf '2.9.0\\n' > \"{}\"\n  echo \"Done\"\n  exit 0\nfi\necho \"Error: upgrade failed\" >&2\nexit 1\n",
            version_file.display(),
            args_file.display(),
            mode_file.display(),
            version_file.display(),
            version_file.display()
        );
        std::fs::write(&bin, script).unwrap();
        let mut perms = std::fs::metadata(&bin).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&bin, perms).unwrap();

        let env = HashMap::from([("PATH".to_string(), "/usr/bin:/bin".to_string())]);

        // Upgrade succeeds and invokes `upgrade --yes`.
        std::fs::write(&version_file, "2.10.2\n").unwrap();
        std::fs::write(&mode_file, "upgrade").unwrap();
        let ok = run_kimi_update(
            &bin,
            &bin,
            &env,
            &dir,
            Some("2.11.0"),
            Some(Duration::from_secs(5)),
            None,
        )
        .await;
        assert!(ok.success, "expected upgrade success: {:?}", ok);
        assert_eq!(ok.id, "kimi");
        assert_eq!(ok.previous_version.as_deref(), Some("2.10.2"));
        assert_eq!(ok.new_version.as_deref(), Some("2.11.0"));
        assert_eq!(std::fs::read_to_string(&args_file).unwrap().trim(), "upgrade --yes");

        // Regression fails even on exit code 0.
        std::fs::write(&version_file, "2.10.2\n").unwrap();
        std::fs::write(&mode_file, "regress").unwrap();
        let regressed = run_kimi_update(
            &bin,
            &bin,
            &env,
            &dir,
            Some("2.11.0"),
            Some(Duration::from_secs(5)),
            None,
        )
        .await;
        assert!(!regressed.success);
        assert!(regressed
            .message
            .as_deref()
            .unwrap()
            .contains("版本异常回退"));

        // Non-zero exit fails with sanitized stderr.
        std::fs::write(&version_file, "2.10.2\n").unwrap();
        std::fs::write(&mode_file, "fail").unwrap();
        let failed = run_kimi_update(
            &bin,
            &bin,
            &env,
            &dir,
            Some("2.11.0"),
            Some(Duration::from_secs(5)),
            None,
        )
        .await;
        assert!(!failed.success);
        assert!(failed
            .message
            .as_deref()
            .unwrap()
            .contains("Error: upgrade failed"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn extract_cli_version_strips_ansi_and_falls_back_to_stderr() {
        #[cfg(unix)]
        {
            use std::os::unix::process::ExitStatusExt;
            let ansi_stdout = Output {
                status: std::process::ExitStatus::from_raw(0),
                stdout: b"\x1b[32m2.11.0\x1b[0m\n".to_vec(),
                stderr: Vec::new(),
            };
            assert_eq!(extract_cli_version(&ansi_stdout).as_deref(), Some("2.11.0"));

            let stderr_only = Output {
                status: std::process::ExitStatus::from_raw(0),
                stdout: Vec::new(),
                stderr: b"codex-cli 0.180.0\n".to_vec(),
            };
            assert_eq!(extract_cli_version(&stderr_only).as_deref(), Some("0.180.0"));

            let non_zero = Output {
                status: std::process::ExitStatus::from_raw(1 << 8),
                stdout: b"2.11.0\n".to_vec(),
                stderr: Vec::new(),
            };
            assert_eq!(extract_cli_version(&non_zero), None);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn post_update_version_retries_transient_failures_and_slow_cold_start() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "helm-post-update-ver-test-{}",
            crate::history::new_uuid_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let state_file = dir.join("probe-count.txt");
        let bin = dir.join("fake-kimi-cold");

        // Probe 1 (before update) -> 2.3.1
        // Upgrade command -> marks upgraded
        // Probe 2 (first post-update call) -> transient failure (simulating cold-start timeout / swap)
        // Probe 3 (second post-update call) -> brief stale version 2.3.1
        // Probe 4 (third post-update call) -> ANSI-colored 2.11.0
        let script = format!(
            r#"#!/bin/sh
if [ "$1" = "--version" ]; then
  count=0
  if [ -f "{0}" ]; then
    count=$(cat "{0}")
  fi
  count=$((count + 1))
  printf '%s' "$count" > "{0}"
  if [ "$count" -eq 1 ]; then
    printf '2.3.1\n'
    exit 0
  elif [ "$count" -eq 2 ]; then
    exit 1
  elif [ "$count" -eq 3 ]; then
    printf '2.3.1\n'
    exit 0
  else
    printf '\033[32m2.11.0\033[0m\n'
    exit 0
  fi
fi
echo "Updated to 2.11.0"
exit 0
"#,
            state_file.display()
        );
        std::fs::write(&bin, script).unwrap();
        let mut perms = std::fs::metadata(&bin).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&bin, perms).unwrap();

        let env = HashMap::from([("PATH".to_string(), "/usr/bin:/bin".to_string())]);
        let res = run_kimi_update_with_timing(
            None,
            &bin,
            &bin,
            &env,
            &dir,
            Some("2.11.0"),
            Some(Duration::from_secs(5)),
            Duration::from_secs(5),
            Duration::from_secs(10),
            &[
                Duration::from_millis(20),
                Duration::from_millis(20),
                Duration::from_millis(20),
            ],
            None,
        )
        .await;
        assert!(res.success, "expected post-update retry to succeed: {:?}", res);
        assert_eq!(res.previous_version.as_deref(), Some("2.3.1"));
        assert_eq!(res.new_version.as_deref(), Some("2.11.0"));

        // Verify the same retry recovery works for Antigravity too.
        let _ = std::fs::remove_file(&state_file);
        let agy_res = run_antigravity_update_with_timing_and_progress(
            None,
            &bin,
            &env,
            &dir,
            None,
            Some("2.11.0"),
            Some(Duration::from_secs(5)),
            Duration::from_millis(20),
            Duration::from_secs(5),
            Duration::from_secs(10),
            &[
                Duration::from_millis(20),
                Duration::from_millis(20),
                Duration::from_millis(20),
            ],
            None,
        )
        .await;
        assert!(agy_res.success, "expected agy post-update retry to succeed: {:?}", agy_res);
        assert_eq!(agy_res.previous_version.as_deref(), Some("2.3.1"));
        assert_eq!(agy_res.new_version.as_deref(), Some("2.11.0"));

        // Slow first probe that exceeds per-attempt timeout recovers on the next probe.
        let attempts = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let attempts_ref = Arc::clone(&attempts);
        let recovered = read_post_update_version_with_retries(
            Some("0.179.0"),
            Some("0.180.0"),
            Duration::from_millis(50),
            Duration::from_secs(2),
            &[Duration::from_millis(10)],
            move |timeout| {
                let n = attempts_ref.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                async move {
                    if n == 0 {
                        let _ = tokio::time::timeout(
                            timeout,
                            tokio::time::sleep(Duration::from_secs(5)),
                        )
                        .await;
                        None
                    } else {
                        Some("0.180.0".to_string())
                    }
                }
            },
        )
        .await;
        assert_eq!(recovered.as_deref(), Some("0.180.0"));
        assert_eq!(attempts.load(std::sync::atomic::Ordering::SeqCst), 2);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
