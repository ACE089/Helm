//! Remote Agent detection, redacted configuration status/preview/apply/redetect,
//! and login start helpers (§3 + AGENTS.md §4.7).
//!
//! Security invariants:
//! - NEVER executes real model API calls to probe readiness or models.
//! - NEVER echoes raw API keys / secrets in responses, logs, or events (only `keyTail`).
//! - Updates `~/.claude/settings.json` ONLY via `HeadlessClaudeSettingsStore`.
//! - Enforces host-local `LoopbackGuardClient` for protected Claude (fail-closed;
//!   never downgrades to local or accepts Mac Guard tokens).
//! - Explicitly excludes Antigravity from remote background workflows and commit-msg.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tokio::process::Command;

use helm_core::headless_ops::{
    is_executable_file, redact_key_tail, sha256_hex, HeadlessClaudeSettingsStore,
    LoopbackGuardClient,
};
use helm_core::protocol::{
    AgentConfigApplyRequest, AgentConfigDiffLine, AgentConfigPreview, AgentConfigScope,
    AgentConfigStatus, AgentLoginStartResult, AgentReadiness, CoreError, ProjectId,
    RedactedProviderSummary, RemoteAgentId, RemoteAgentModel, RemotePermissionMode,
};

use crate::doctor::{current_system_user, effective_service_path, find_in_path};
use crate::store::{now_ms, HostStore, StoredAgentPreference};

const CLI_CHECK_TIMEOUT: Duration = Duration::from_secs(5);

const ALL_REMOTE_AGENTS: [RemoteAgentId; 5] = [
    RemoteAgentId::Codex,
    RemoteAgentId::Claude,
    RemoteAgentId::Opencode,
    RemoteAgentId::Pi,
    RemoteAgentId::Kimi,
];

fn scope_key(scope: AgentConfigScope, project_id: Option<&ProjectId>) -> String {
    match scope {
        AgentConfigScope::Host => "host".to_owned(),
        AgentConfigScope::Project => format!(
            "project:{}",
            project_id.map(ProjectId::as_str).unwrap_or("default")
        ),
        AgentConfigScope::Workflow => format!(
            "workflow:{}",
            project_id.map(ProjectId::as_str).unwrap_or("default")
        ),
    }
}

fn claude_root_dir() -> PathBuf {
    if let Ok(custom) = std::env::var("CLAUDE_CONFIG_DIR") {
        let p = PathBuf::from(custom.trim());
        if p.is_absolute() {
            return p;
        }
    }
    dirs::home_dir().unwrap_or_default().join(".claude")
}

pub fn resolve_agent_bin(
    agent: RemoteAgentId,
    pref_bin: Option<&str>,
    service_path: &str,
) -> Option<PathBuf> {
    if let Some(custom) = pref_bin.map(str::trim).filter(|s| !s.is_empty()) {
        let p = PathBuf::from(custom);
        if p.is_absolute() && is_executable_file(&p) {
            return Some(p);
        }
    }
    let env_key = match agent {
        RemoteAgentId::Codex => "HELM_HOST_CODEX_BIN",
        RemoteAgentId::Claude => "HELM_HOST_CLAUDE_BIN",
        RemoteAgentId::Opencode => "HELM_HOST_OPENCODE_BIN",
        RemoteAgentId::Pi => "HELM_HOST_PI_BIN",
        RemoteAgentId::Kimi => "HELM_HOST_KIMI_BIN",
    };
    if let Ok(override_bin) = std::env::var(env_key) {
        let p = PathBuf::from(override_bin.trim());
        if !override_bin.trim().is_empty() && is_executable_file(&p) {
            return Some(p);
        }
    }
    find_in_path(agent.as_str(), service_path)
}

async fn run_cli_metadata(bin: &Path, args: &[&str]) -> Option<(bool, String, String)> {
    let fut = Command::new(bin)
        .args(args)
        .current_dir(std::env::temp_dir())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .output();
    let out = tokio::time::timeout(CLI_CHECK_TIMEOUT, fut).await.ok()?.ok()?;
    Some((
        out.status.success(),
        String::from_utf8_lossy(&out.stdout).trim().to_owned(),
        String::from_utf8_lossy(&out.stderr).trim().to_owned(),
    ))
}

fn default_models_for(agent: RemoteAgentId) -> Vec<RemoteAgentModel> {
    match agent {
        RemoteAgentId::Codex => vec![
            RemoteAgentModel {
                id: "gpt-5.4".to_owned(),
                name: "GPT-5.4".to_owned(),
                description: Some("Codex default coding model".to_owned()),
                thought_levels: vec!["low".into(), "medium".into(), "high".into(), "xhigh".into()],
                default_effort: Some("high".to_owned()),
            },
            RemoteAgentModel {
                id: "gpt-5.4-mini".to_owned(),
                name: "GPT-5.4 Mini".to_owned(),
                description: Some("Fast commit & review tier".to_owned()),
                thought_levels: vec!["low".into(), "medium".into(), "high".into()],
                default_effort: Some("low".to_owned()),
            },
        ],
        RemoteAgentId::Claude => vec![
            RemoteAgentModel {
                id: "sonnet".to_owned(),
                name: "Claude Sonnet".to_owned(),
                description: Some("Balanced coding model".to_owned()),
                thought_levels: vec!["low".into(), "medium".into(), "high".into()],
                default_effort: Some("medium".to_owned()),
            },
            RemoteAgentModel {
                id: "opus".to_owned(),
                name: "Claude Opus".to_owned(),
                description: Some("Deep reasoning model".to_owned()),
                thought_levels: vec!["low".into(), "medium".into(), "high".into(), "max".into()],
                default_effort: Some("high".to_owned()),
            },
        ],
        RemoteAgentId::Opencode | RemoteAgentId::Pi | RemoteAgentId::Kimi => vec![],
    }
}

fn compute_config_revision(
    pref: Option<&StoredAgentPreference>,
    settings_summary: Option<&RedactedProviderSummary>,
    secret: Option<&str>,
) -> String {
    // Exclude mutable bookkeeping fields (`revision`, `updated_at_ms`) so saving a
    // preference and stamping its revision stays idempotent across subsequent reads.
    let pref_payload = pref.map(|p| {
        serde_json::json!({
            "scopeKey": p.scope_key,
            "agent": p.agent,
            "binPath": p.bin_path,
            "model": p.model,
            "effort": p.effort,
            "permissionMode": p.permission_mode,
            "commitGenModel": p.commit_gen_model,
            "commitGenEffort": p.commit_gen_effort,
            "guardRequired": p.guard_required,
        })
    });
    let secret_digest = secret.map(|s| sha256_hex(s.as_bytes()));
    let payload = serde_json::json!({
        "pref": pref_payload,
        "provider": settings_summary,
        "secretDigest": secret_digest,
    });
    let bytes = serde_json::to_vec(&payload).unwrap_or_default();
    sha256_hex(&bytes)[..16].to_owned()
}

fn resolve_optional_field(requested: Option<&String>, existing: Option<&String>) -> Option<String> {
    match requested {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_owned())
            }
        }
        None => existing.cloned(),
    }
}

pub async fn get_agent_config_status(
    store: &HostStore,
    scope: AgentConfigScope,
    project_id: Option<&ProjectId>,
) -> Result<Vec<AgentConfigStatus>, CoreError> {
    let meta = store.host_meta()?;
    let user = current_system_user();
    let service_path = effective_service_path();
    let skey = scope_key(scope, project_id);

    let guard_payload = LoopbackGuardClient::from_env().cli_env().await.ok();
    let guard_reachable = guard_payload.is_some();
    let guard_gate_open = guard_payload
        .as_ref()
        .is_some_and(|p| p.gate.open && !p.manual_paused);

    let claude_store = HeadlessClaudeSettingsStore::for_claude_root(&claude_root_dir());
    let claude_settings_summary = claude_store.read_redacted_summary().ok();

    let mut out = Vec::with_capacity(ALL_REMOTE_AGENTS.len());
    for agent in ALL_REMOTE_AGENTS {
        let pref = store
            .get_agent_pref(&skey, agent.as_str())?
            .or_else(|| store.get_agent_pref("host", agent.as_str()).ok().flatten());
        let secret = store
            .get_agent_secret(&skey, agent.as_str())?
            .or_else(|| store.get_agent_secret("host", agent.as_str()).ok().flatten());

        let bin = resolve_agent_bin(
            agent,
            pref.as_ref().and_then(|p| p.bin_path.as_deref()),
            &service_path,
        );

        let version = match &bin {
            Some(path) => run_cli_metadata(path, &["--version"])
                .await
                .and_then(|(ok, stdout, stderr)| {
                    let line = stdout
                        .lines()
                        .chain(stderr.lines())
                        .map(str::trim)
                        .find(|l| !l.is_empty())
                        .map(str::to_owned);
                    (ok || line.is_some()).then_some(line).flatten()
                }),
            None => None,
        };

        let guard_required = agent == RemoteAgentId::Claude
            && pref.as_ref().is_some_and(|p| p.guard_required);

        // Determine readiness WITHOUT sending real model prompts.
        let (readiness, login_summary, message) = match (&bin, agent) {
            (None, _) => (
                AgentReadiness::Unsupported,
                None,
                Some(format!("当前主机未安装 {} CLI", agent.as_str())),
            ),
            (Some(_), RemoteAgentId::Claude) if guard_required && !guard_gate_open => (
                AgentReadiness::Unsupported,
                Some("受保护模式需在执行主机运行 ClaudeGuard 并打开闸门".to_owned()),
                Some(if guard_reachable {
                    "执行主机的 ClaudeGuard 闸门未开放，已阻止受保护会话（不会自动降级）".to_owned()
                } else {
                    "执行主机未检测到 ClaudeGuard，已禁用受保护 Claude 会话（禁止转发本机令牌或静默降级）".to_owned()
                }),
            ),
            (Some(path), RemoteAgentId::Claude) => {
                // Check non-model local credential presence or `claude auth status`
                let has_provider_key = claude_settings_summary
                    .as_ref()
                    .is_some_and(|s| s.configured)
                    || secret.is_some();
                if has_provider_key {
                    (
                        AgentReadiness::Ready,
                        Some("已配置受管模型凭据".to_owned()),
                        None,
                    )
                } else if let Some((true, out, _)) =
                    run_cli_metadata(path, &["auth", "status"]).await
                {
                    let logged_in = serde_json::from_str::<serde_json::Value>(&out)
                        .ok()
                        .and_then(|v| v["loggedIn"].as_bool())
                        .unwrap_or(false);
                    if logged_in {
                        (AgentReadiness::Ready, Some("已登录 Claude".to_owned()), None)
                    } else {
                        (
                            AgentReadiness::NeedsLogin,
                            Some("未登录，需在远端完成登录或写入受管模型密钥".to_owned()),
                            None,
                        )
                    }
                } else {
                    (
                        AgentReadiness::Uncheckable,
                        Some("无法离线检测登录态".to_owned()),
                        None,
                    )
                }
            }
            (Some(_), RemoteAgentId::Codex) => {
                let codex_auth = dirs::home_dir()
                    .map(|h| h.join(".codex/auth.json").is_file())
                    .unwrap_or(false);
                let has_env_key = std::env::var("OPENAI_API_KEY")
                    .ok()
                    .is_some_and(|v| !v.trim().is_empty())
                    || secret.is_some();
                if codex_auth || has_env_key {
                    (
                        AgentReadiness::Ready,
                        Some("已检测到主机本地 Codex 凭据".to_owned()),
                        None,
                    )
                } else {
                    (
                        AgentReadiness::NeedsLogin,
                        Some("未检测到 Codex 登录态，可通过设备授权或远端终端登录".to_owned()),
                        None,
                    )
                }
            }
            (Some(_), _) => (
                AgentReadiness::Ready,
                Some("已检测到可执行文件".to_owned()),
                None,
            ),
        };

        let managed_provider = if agent == RemoteAgentId::Claude {
            claude_settings_summary.clone()
        } else {
            secret.as_deref().map(|s| RedactedProviderSummary {
                configured: true,
                profile_name: Some("host-secret".to_owned()),
                base_url: None,
                key_tail: Some(redact_key_tail(s)),
                route: None,
            })
        };

        let revision = compute_config_revision(
            pref.as_ref(),
            managed_provider.as_ref(),
            secret.as_deref(),
        );
        let externally_modified = pref
            .as_ref()
            .is_some_and(|p| !p.revision.is_empty() && p.revision != revision);

        // Enforce host ceiling (never exceeds host maxPermissionCeiling).
        let pref_mode = pref
            .as_ref()
            .map(|p| p.permission_mode)
            .unwrap_or(RemotePermissionMode::Default);
        let effective_perm = pref_mode.min(meta.max_permission_ceiling);

        out.push(AgentConfigStatus {
            host_id: meta.host_id.clone(),
            system_user: user.clone(),
            scope,
            project_id: project_id.cloned(),
            agent,
            readiness,
            version,
            bin_path: bin.map(|p| p.to_string_lossy().into_owned()),
            service_path: Some(service_path.clone()),
            login_summary,
            available_models: default_models_for(agent),
            selected_model: pref.as_ref().and_then(|p| p.model.clone()),
            selected_effort: pref.as_ref().and_then(|p| p.effort.clone()),
            permission_mode: effective_perm,
            commit_gen_model: pref.as_ref().and_then(|p| p.commit_gen_model.clone()),
            commit_gen_effort: pref.as_ref().and_then(|p| p.commit_gen_effort.clone()),
            managed_provider,
            background_workflow_allowed: matches!(
                agent,
                RemoteAgentId::Codex | RemoteAgentId::Claude | RemoteAgentId::Opencode | RemoteAgentId::Pi | RemoteAgentId::Kimi
            ),
            commit_gen_allowed: matches!(agent, RemoteAgentId::Codex | RemoteAgentId::Claude),
            guard_required,
            guard_reachable: (agent == RemoteAgentId::Claude).then_some(guard_reachable),
            guard_gate_open: (agent == RemoteAgentId::Claude).then_some(guard_gate_open),
            config_revision: revision,
            externally_modified,
            message,
        });
    }

    Ok(out)
}

pub async fn preview_agent_config(
    store: &HostStore,
    req: &AgentConfigApplyRequest,
) -> Result<AgentConfigPreview, CoreError> {
    let meta = store.host_meta()?;
    let statuses = get_agent_config_status(store, req.scope, req.project_id.as_ref()).await?;
    let current = statuses
        .into_iter()
        .find(|s| s.agent == req.agent)
        .ok_or_else(|| CoreError::bad_request("未找到目标智能体配置"))?;

    let mut changes = Vec::new();
    let mut warnings = Vec::new();

    let normalize_opt = |v: &str| {
        let t = v.trim();
        (!t.is_empty()).then(|| t.to_owned())
    };
    if let Some(ref bin) = req.bin_path {
        let next = normalize_opt(bin);
        if current.bin_path != next {
            changes.push(AgentConfigDiffLine {
                op: "~".to_owned(),
                field: "binPath".to_owned(),
                before: current.bin_path.clone(),
                after: next,
            });
        }
    }
    if let Some(ref model) = req.model {
        let next = normalize_opt(model);
        if current.selected_model != next {
            changes.push(AgentConfigDiffLine {
                op: "~".to_owned(),
                field: "model".to_owned(),
                before: current.selected_model.clone(),
                after: next,
            });
        }
    }
    if let Some(ref effort) = req.effort {
        let next = normalize_opt(effort);
        if current.selected_effort != next {
            changes.push(AgentConfigDiffLine {
                op: "~".to_owned(),
                field: "effort".to_owned(),
                before: current.selected_effort.clone(),
                after: next,
            });
        }
    }
    if let Some(ref commit_model) = req.commit_gen_model {
        let next = normalize_opt(commit_model);
        if current.commit_gen_model != next {
            changes.push(AgentConfigDiffLine {
                op: "~".to_owned(),
                field: "commitGenModel".to_owned(),
                before: current.commit_gen_model.clone(),
                after: next,
            });
        }
    }
    if let Some(ref commit_effort) = req.commit_gen_effort {
        let next = normalize_opt(commit_effort);
        if current.commit_gen_effort != next {
            changes.push(AgentConfigDiffLine {
                op: "~".to_owned(),
                field: "commitGenEffort".to_owned(),
                before: current.commit_gen_effort.clone(),
                after: next,
            });
        }
    }
    if let Some(perm) = req.permission_mode {
        if perm > meta.max_permission_ceiling {
            warnings.push("所选权限超出主机权限上限，将按主机上限裁剪".to_owned());
        }
        if perm != current.permission_mode {
            changes.push(AgentConfigDiffLine {
                op: "~".to_owned(),
                field: "permissionMode".to_owned(),
                before: Some(format!("{:?}", current.permission_mode)),
                after: Some(format!("{:?}", perm.min(meta.max_permission_ceiling))),
            });
        }
    }
    if req.remove_api_key == Some(true) {
        changes.push(AgentConfigDiffLine {
            op: "-".to_owned(),
            field: "apiKey".to_owned(),
            before: Some("<已配置密钥>".to_owned()),
            after: None,
        });
    } else if req.api_key.as_deref().is_some_and(|s| !s.trim().is_empty()) {
        changes.push(AgentConfigDiffLine {
            op: "+".to_owned(),
            field: "apiKey".to_owned(),
            before: None,
            after: Some("<只写密钥，不回显>".to_owned()),
        });
    }
    if let Some(mp) = &req.managed_provider {
        if let Some(ref url) = mp.base_url {
            changes.push(AgentConfigDiffLine {
                op: "~".to_owned(),
                field: "managedProvider.baseUrl".to_owned(),
                before: current.managed_provider.as_ref().and_then(|p| p.base_url.clone()),
                after: Some(url.clone()),
            });
        }
        if let Some(ref route) = mp.route {
            changes.push(AgentConfigDiffLine {
                op: "~".to_owned(),
                field: "managedProvider.route".to_owned(),
                before: current.managed_provider.as_ref().and_then(|p| p.route.clone()),
                after: Some(route.clone()),
            });
        }
        if mp.remove_api_key == Some(true) {
            changes.push(AgentConfigDiffLine {
                op: "-".to_owned(),
                field: "managedProvider.apiKey".to_owned(),
                before: current.managed_provider.as_ref().and_then(|p| p.key_tail.clone()),
                after: None,
            });
        } else if mp.api_key.as_deref().is_some_and(|s| !s.trim().is_empty()) {
            changes.push(AgentConfigDiffLine {
                op: "+".to_owned(),
                field: "managedProvider.apiKey".to_owned(),
                before: current.managed_provider.as_ref().and_then(|p| p.key_tail.clone()),
                after: Some("<只写密钥，将通过 provider.rs 规则写入 ~/.claude/settings.json>".to_owned()),
            });
        }
    }

    if !req.expected_revision.is_empty() && req.expected_revision != current.config_revision {
        warnings.push("远端配置已被外部修改，应用前需重新读取最新状态".to_owned());
    }

    Ok(AgentConfigPreview {
        host_id: meta.host_id,
        agent: req.agent,
        target_description: format!(
            "{} · {} ({:?})",
            meta.label,
            current.system_user,
            req.scope
        ),
        changes,
        warnings,
        requires_reauth: req.remove_api_key == Some(true),
        applies_to_new_sessions_only: true,
    })
}

pub async fn apply_agent_config(
    store: &HostStore,
    req: &AgentConfigApplyRequest,
) -> Result<AgentConfigStatus, CoreError> {
    let meta = store.host_meta()?;
    let statuses = get_agent_config_status(store, req.scope, req.project_id.as_ref()).await?;
    let current = statuses
        .into_iter()
        .find(|s| s.agent == req.agent)
        .ok_or_else(|| CoreError::bad_request("未找到目标智能体"))?;

    if !req.expected_revision.is_empty() && req.expected_revision != current.config_revision {
        return Err(CoreError::new(
            "config_conflict",
            "远端配置已被外部修改，请重新读取后再保存",
        ));
    }

    if let Some(perm) = req.permission_mode {
        if perm > meta.max_permission_ceiling {
            return Err(CoreError::forbidden(
                "不允许超出主机配置的权限上限（maxPermissionCeiling）",
            ));
        }
    }

    if let Some(ref bin) = req.bin_path {
        let trimmed = bin.trim();
        if !trimmed.is_empty() && !Path::new(trimmed).is_absolute() {
            return Err(CoreError::bad_request("自定义 CLI 路径必须是绝对路径"));
        }
    }

    let skey = scope_key(req.scope, req.project_id.as_ref());

    // Handle write-only secrets & Claude `~/.claude/settings.json` strictly through
    // `HeadlessClaudeSettingsStore` (AGENTS.md §4.7).
    let mut requested_guard_required: Option<bool> = None;
    if req.agent == RemoteAgentId::Claude {
        if let Some(mp) = &req.managed_provider {
            if matches!(mp.route.as_deref(), Some("guard") | Some("protected")) {
                let guard_ok = LoopbackGuardClient::from_env()
                    .cli_env()
                    .await
                    .is_ok_and(|g| g.gate.open && !g.manual_paused);
                if !guard_ok {
                    return Err(CoreError::new(
                        "guard_unavailable",
                        "执行主机未检测到可用 ClaudeGuard 或闸门关闭，已阻止开启受保护模式（禁止转发本机令牌或静默降级）",
                    ));
                }
                requested_guard_required = Some(true);
            } else if matches!(mp.route.as_deref(), Some("local") | Some("direct")) {
                requested_guard_required = Some(false);
            }
            let has_settings_mutation = mp.base_url.is_some()
                || mp.api_key.is_some()
                || mp.remove_api_key == Some(true)
                || mp.model.is_some()
                || req.model.is_some()
                || req.effort.is_some();
            if has_settings_mutation {
                let claude_store =
                    HeadlessClaudeSettingsStore::for_claude_root(&claude_root_dir());
                claude_store.apply_managed_env(
                    mp.base_url.as_deref(),
                    mp.api_key.as_deref(),
                    mp.remove_api_key == Some(true),
                    mp.model.as_deref().or(req.model.as_deref()),
                    req.effort.as_deref(),
                )?;
            }
        } else if req.remove_api_key == Some(true) || req.api_key.is_some() {
            let claude_store = HeadlessClaudeSettingsStore::for_claude_root(&claude_root_dir());
            claude_store.apply_managed_env(
                None,
                req.api_key.as_deref(),
                req.remove_api_key == Some(true),
                req.model.as_deref(),
                req.effort.as_deref(),
            )?;
        }
    } else if req.remove_api_key == Some(true) {
        store.set_agent_secret(&skey, req.agent.as_str(), None)?;
    } else if let Some(ref key) = req.api_key {
        store.set_agent_secret(&skey, req.agent.as_str(), Some(key))?;
    }

    let existing_pref = store.get_agent_pref(&skey, req.agent.as_str())?;
    let mut next_pref = StoredAgentPreference {
        scope_key: skey.clone(),
        agent: req.agent.as_str().to_owned(),
        bin_path: resolve_optional_field(
            req.bin_path.as_ref(),
            existing_pref.as_ref().and_then(|p| p.bin_path.as_ref()),
        ),
        model: resolve_optional_field(
            req.model.as_ref(),
            existing_pref.as_ref().and_then(|p| p.model.as_ref()),
        ),
        effort: resolve_optional_field(
            req.effort.as_ref(),
            existing_pref.as_ref().and_then(|p| p.effort.as_ref()),
        ),
        permission_mode: req
            .permission_mode
            .or_else(|| existing_pref.as_ref().map(|p| p.permission_mode))
            .unwrap_or(RemotePermissionMode::Default)
            .min(meta.max_permission_ceiling),
        commit_gen_model: resolve_optional_field(
            req.commit_gen_model.as_ref(),
            existing_pref.as_ref().and_then(|p| p.commit_gen_model.as_ref()),
        ),
        commit_gen_effort: resolve_optional_field(
            req.commit_gen_effort.as_ref(),
            existing_pref.as_ref().and_then(|p| p.commit_gen_effort.as_ref()),
        ),
        guard_required: requested_guard_required.unwrap_or_else(|| {
            existing_pref
                .as_ref()
                .map(|p| p.guard_required)
                .unwrap_or(false)
        }),
        revision: String::new(),
        updated_at_ms: now_ms(),
    };

    // Persist preference first, then re-read status to stamp the matching revision.
    store.save_agent_pref(&next_pref)?;
    let updated_statuses = get_agent_config_status(store, req.scope, req.project_id.as_ref()).await?;
    let mut updated = updated_statuses
        .into_iter()
        .find(|s| s.agent == req.agent)
        .ok_or_else(|| CoreError::io("保存后无法读取智能体配置状态"))?;
    next_pref.revision = updated.config_revision.clone();
    store.save_agent_pref(&next_pref)?;
    updated.externally_modified = false;
    Ok(updated)
}

pub async fn start_agent_login(
    store: &HostStore,
    agent: RemoteAgentId,
) -> Result<AgentLoginStartResult, CoreError> {
    let meta = store.host_meta()?;
    let service_path = effective_service_path();
    let bin = resolve_agent_bin(agent, None, &service_path);
    if bin.is_none() {
        return Ok(AgentLoginStartResult {
            host_id: meta.host_id,
            agent,
            mode: "manualRemote".to_owned(),
            verification_url: None,
            user_code: None,
            command_hint: Some(format!("请先在目标主机安装 {} CLI", agent.as_str())),
            expires_at_ms: None,
            message: format!("目标主机未检测到 {} CLI", agent.as_str()),
        });
    }

    let (mode, command_hint, message) = match agent {
        RemoteAgentId::Codex => (
            "interactiveTerminal",
            "codex login --device-auth",
            "请在目标主机终端运行设备登录命令（不复制 Mac 本机登录态）",
        ),
        RemoteAgentId::Claude => (
            "interactiveTerminal",
            "claude auth login",
            "请在目标主机终端完成 Claude 登录（受保护模式需由主机本地 ClaudeGuard 启动）",
        ),
        _ => (
            "manualRemote",
            "请在目标主机终端完成对应 CLI 登录",
            "该 CLI 暂不支持从本机发起设备授权，请在目标主机完成登录",
        ),
    };

    Ok(AgentLoginStartResult {
        host_id: meta.host_id,
        agent,
        mode: mode.to_owned(),
        verification_url: None,
        user_code: None,
        command_hint: Some(command_hint.to_owned()),
        expires_at_ms: Some(now_ms() + 10 * 60_000),
        message: message.to_owned(),
    })
}
