use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::cli_env::GuardCliEnv;

pub const GUARD_BASE_URL: &str = "http://127.0.0.1:17900";
const TOKEN_HEADER: &str = "X-ClaudeGuard-Token";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardGate {
    pub open: bool,
    pub code: String,
    pub reason: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardExit {
    pub country: Option<String>,
    pub lease_remaining_sec: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliEnvPayload {
    pub version: String,
    pub gate: GuardGate,
    pub strict_mode: bool,
    pub manual_paused: bool,
    pub harden_cli_env: bool,
    pub timezone: String,
    pub exit: GuardExit,
    pub lease_duration_sec: u64,
    pub claude_bin: Option<String>,
    #[serde(flatten)]
    pub cli: GuardCliEnv,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GuardStatus {
    pub reachable: bool,
    pub gate_open: bool,
    pub gate_code: Option<String>,
    pub reason: Option<String>,
    pub paused: bool,
    pub exit_country: Option<String>,
    pub timezone: Option<String>,
    pub lease_remaining_sec: u64,
    pub lease_duration_sec: u64,
    pub guard_version: Option<String>,
    pub claude_bin: Option<String>,
    pub can_launch: bool,
}

impl GuardStatus {
    pub fn from_payload(payload: &CliEnvPayload) -> Self {
        Self {
            reachable: true,
            gate_open: payload.gate.open,
            gate_code: Some(payload.gate.code.clone()),
            reason: Some(payload.gate.reason.clone()),
            paused: payload.manual_paused,
            exit_country: payload.exit.country.clone(),
            timezone: Some(payload.timezone.clone()),
            lease_remaining_sec: payload.exit.lease_remaining_sec,
            lease_duration_sec: payload.lease_duration_sec,
            guard_version: Some(payload.version.clone()),
            claude_bin: payload.claude_bin.clone(),
            can_launch: payload.gate.open,
        }
    }

    pub fn unreachable(reason: &str) -> Self {
        Self {
            reachable: false,
            gate_open: false,
            gate_code: None,
            reason: Some(reason.to_string()),
            paused: false,
            exit_country: None,
            timezone: None,
            lease_remaining_sec: 0,
            lease_duration_sec: 0,
            guard_version: None,
            claude_bin: None,
            can_launch: false,
        }
    }
}

#[derive(Debug, Clone)]
pub enum GuardError {
    Unreachable(String),
    GateClosed(String),
    Rejected(String),
}

#[derive(Clone)]
pub struct GuardClient {
    token_path: PathBuf,
    http: reqwest::Client,
}

impl GuardClient {
    pub fn new() -> Self {
        let home = dirs::home_dir().unwrap_or_default();
        Self {
            token_path: home.join("Library/Application Support/ClaudeGuard/session.token"),
            http: reqwest::Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(5))
                .build()
                .expect("loopback HTTP client"),
        }
    }

    fn token(&self) -> Result<String, GuardError> {
        fs::read_to_string(&self.token_path)
            .map(|token| token.trim().to_string())
            .map_err(|_| GuardError::Unreachable("未找到 ClaudeGuard 会话令牌，请先打开 ClaudeGuard".into()))
    }

    pub async fn cli_env(&self) -> Result<CliEnvPayload, GuardError> {
        let response = self
            .http
            .get(format!("{GUARD_BASE_URL}/api/cli-env"))
            .header(TOKEN_HEADER, self.token()?)
            .send()
            .await
            .map_err(|e| GuardError::Unreachable(format!("无法连接 ClaudeGuard：{e}")))?;
        if !response.status().is_success() {
            return Err(GuardError::Rejected(format!("ClaudeGuard 返回 {}", response.status())));
        }
        response
            .json::<CliEnvPayload>()
            .await
            .map_err(|e| GuardError::Rejected(format!("无法解析 ClaudeGuard 响应：{e}")))
    }

    pub async fn register_session(
        &self,
        client: &str,
        work_dir: &str,
        resume: Option<&str>,
    ) -> Result<CliEnvPayload, GuardError> {
        let response = self
            .http
            .post(format!("{GUARD_BASE_URL}/api/cli-session"))
            .header(TOKEN_HEADER, self.token()?)
            .json(&json!({ "client": client, "workDir": work_dir, "resume": resume }))
            .send()
            .await
            .map_err(|e| GuardError::Unreachable(format!("无法连接 ClaudeGuard：{e}")))?;
        let status = response.status();
        if status.as_u16() == 409 {
            let body: Value = response.json().await.unwrap_or(Value::Null);
            let reason = body
                .pointer("/gate/reason")
                .and_then(Value::as_str)
                .unwrap_or("未知原因")
                .to_string();
            return Err(GuardError::GateClosed(reason));
        }
        if !status.is_success() {
            return Err(GuardError::Rejected(format!("ClaudeGuard 拒绝启动会话（{status}）")));
        }
        response
            .json::<CliEnvPayload>()
            .await
            .map_err(|e| GuardError::Rejected(format!("无法解析 ClaudeGuard 响应：{e}")))
    }

    pub async fn domain_lists(&self) -> Result<(Vec<String>, Option<Vec<String>>), GuardError> {
        let response = self
            .http
            .get(format!("{GUARD_BASE_URL}/api/state"))
            .header(TOKEN_HEADER, self.token()?)
            .send()
            .await
            .map_err(|e| GuardError::Unreachable(format!("无法连接 ClaudeGuard：{e}")))?;
        if !response.status().is_success() {
            return Err(GuardError::Rejected(format!("ClaudeGuard 返回 {}", response.status())));
        }
        let body: Value = response
            .json()
            .await
            .map_err(|e| GuardError::Rejected(format!("无法解析 ClaudeGuard 响应：{e}")))?;
        Ok(domain_lists_from_state(&body))
    }

    pub async fn set_domain_list(&self, key: &str, list: &[String]) -> Result<(), GuardError> {
        let response = self
            .http
            .post(format!("{GUARD_BASE_URL}/api/config"))
            .header(TOKEN_HEADER, self.token()?)
            .json(&json!({ key: list }))
            .send()
            .await
            .map_err(|e| GuardError::Unreachable(format!("无法连接 ClaudeGuard：{e}")))?;
        if response.status().is_success() {
            return Ok(());
        }
        let status = response.status();
        let body: Value = response.json().await.unwrap_or(Value::Null);
        let message = body
            .get("error")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("ClaudeGuard 拒绝配置（{status}）"));
        Err(GuardError::Rejected(message))
    }

    pub async fn launch_terminal(&self, work_dir: &str) -> Result<(), GuardError> {
        let response = self
            .http
            .post(format!("{GUARD_BASE_URL}/api/launch-claude-code"))
            .header(TOKEN_HEADER, self.token()?)
            .json(&json!({ "workDir": work_dir }))
            .send()
            .await
            .map_err(|e| GuardError::Unreachable(format!("无法连接 ClaudeGuard：{e}")))?;
        if response.status().is_success() {
            return Ok(());
        }
        let body: Value = response.json().await.unwrap_or(Value::Null);
        let message = body
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("ClaudeGuard 无法打开终端")
            .to_string();
        Err(GuardError::Rejected(message))
    }
}

// Reads config.chainDomains / config.directDomains out of an /api/state body;
// directDomains is absent on older Guard builds, hence the Option.
pub fn domain_lists_from_state(body: &Value) -> (Vec<String>, Option<Vec<String>>) {
    let list = |key: &str| {
        body.pointer(&format!("/config/{key}")).and_then(Value::as_array).map(|items| {
            items.iter().filter_map(Value::as_str).map(str::to_string).collect::<Vec<_>>()
        })
    };
    (list("chainDomains").unwrap_or_default(), list("directDomains"))
}

pub async fn fetch_status(client: &GuardClient) -> GuardStatus {
    match client.cli_env().await {
        Ok(payload) => GuardStatus::from_payload(&payload),
        Err(GuardError::Unreachable(reason)) => GuardStatus::unreachable(&reason),
        Err(GuardError::GateClosed(reason)) | Err(GuardError::Rejected(reason)) => {
            GuardStatus::unreachable(&reason)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn can_launch_requires_an_open_gate() {
        let payload: CliEnvPayload = serde_json::from_value(json!({
            "version": "2.1.0",
            "gate": { "open": false, "code": "lease_expired", "reason": "租约已到期" },
            "strictMode": true, "manualPaused": false, "hardenCliEnv": true,
            "timezone": "America/Chicago",
            "exit": { "country": "US", "leaseRemainingSec": 0 },
            "leaseDurationSec": 120, "claudeBin": "/Users/demo/.local/bin/claude",
            "env": {}, "unset": [], "unsetPrefixes": []
        }))
        .unwrap();
        let status = GuardStatus::from_payload(&payload);
        assert!(status.reachable);
        assert!(!status.can_launch);
        assert_eq!(status.gate_code.as_deref(), Some("lease_expired"));
    }

    #[test]
    fn domain_lists_parse_from_state_body() {
        let body = json!({
            "config": {
                "chainDomains": ["anthropic.com", "api.deepseek.com"],
                "directDomains": ["open.bigmodel.cn"],
            }
        });
        let (chain, direct) = domain_lists_from_state(&body);
        assert_eq!(chain, vec!["anthropic.com", "api.deepseek.com"]);
        assert_eq!(direct, Some(vec!["open.bigmodel.cn".to_string()]));
        // older Guard builds have no directDomains key
        let (_, direct) = domain_lists_from_state(&json!({"config": {"chainDomains": []}}));
        assert_eq!(direct, None);
        let (chain, _) = domain_lists_from_state(&json!({}));
        assert!(chain.is_empty());
    }
}
