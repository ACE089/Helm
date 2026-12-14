use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::cli_env::GuardCliEnv;

const DEFAULT_UI_PORT: u16 = 17900;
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
    #[serde(default)]
    pub supports_login_config_dir: bool,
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
        let cli_present = payload.claude_bin.as_deref().is_some_and(|bin| !bin.trim().is_empty());
        let proxy_ready = crate::cli_env::require_guard_proxy(&payload.cli.env).is_ok();
        let can_launch = payload.gate.open && !payload.manual_paused && cli_present && proxy_ready;
        let (gate_code, reason) = if payload.gate.open && !can_launch {
            let (code, reason) = if payload.manual_paused {
                ("manual_paused", "ClaudeGuard 已手动暂停外网")
            } else if !cli_present {
                ("cli_missing", "未检测到 Claude Code CLI，请先安装 claude")
            } else {
                ("proxy_incomplete", "Guard 未提供完整的代理环境，已阻止启动")
            };
            (code.to_string(), reason.to_string())
        } else {
            (payload.gate.code.clone(), payload.gate.reason.clone())
        };
        Self {
            reachable: true,
            gate_open: payload.gate.open,
            gate_code: Some(gate_code),
            reason: Some(reason),
            paused: payload.manual_paused,
            exit_country: payload.exit.country.clone(),
            timezone: Some(payload.timezone.clone()),
            lease_remaining_sec: payload.exit.lease_remaining_sec,
            lease_duration_sec: payload.lease_duration_sec,
            guard_version: Some(payload.version.clone()),
            claude_bin: payload.claude_bin.clone(),
            can_launch,
        }
    }

    pub fn unreachable(reason: &str) -> Self {
        Self::unreachable_with_code(None, reason)
    }

    fn unreachable_with_code(code: Option<&str>, reason: &str) -> Self {
        Self {
            reachable: false,
            gate_open: false,
            gate_code: code.map(str::to_string),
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
    base_url: Result<String, String>,
    http: reqwest::Client,
}

// Fails closed: an invalid CLAUDE_GUARD_UI_PORT never falls back to the default port.
pub(crate) fn guard_base_url(port: Option<&str>) -> Result<String, String> {
    let port = match port {
        None => DEFAULT_UI_PORT,
        Some(raw) => raw
            .parse::<u16>()
            .ok()
            .filter(|port| *port >= 1 && raw.len() <= 5 && raw.bytes().all(|byte| byte.is_ascii_digit()))
            .ok_or_else(|| "CLAUDE_GUARD_UI_PORT 必须是 1 到 65535 之间的十进制端口".to_string())?,
    };
    Ok(format!("http://127.0.0.1:{port}"))
}

#[cfg(test)]
fn loopback_base(url: &str) -> Result<String, String> {
    let parsed = reqwest::Url::parse(url).map_err(|_| "ClaudeGuard 地址无效".to_string())?;
    let loopback = parsed.scheme() == "http"
        && matches!(parsed.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    if loopback {
        Ok(url.trim_end_matches('/').to_string())
    } else {
        Err("ClaudeGuard 只能通过本机回环地址访问".to_string())
    }
}

impl GuardClient {
    pub fn new() -> Self {
        let home = dirs::home_dir().unwrap_or_default();
        Self::with_base(
            home.join("Library/Application Support/ClaudeGuard/session.token"),
            guard_base_url(std::env::var("CLAUDE_GUARD_UI_PORT").ok().as_deref()),
        )
    }

    #[cfg(test)]
    pub(crate) fn with_endpoint(token_path: PathBuf, base_url: String) -> Self {
        Self::with_base(token_path, loopback_base(&base_url))
    }

    fn with_base(token_path: PathBuf, base_url: Result<String, String>) -> Self {
        Self {
            token_path,
            base_url,
            http: reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(5))
                .build()
                .expect("loopback HTTP client"),
        }
    }

    fn url(&self, path: &str) -> Result<String, GuardError> {
        self.base_url
            .as_ref()
            .map(|base| format!("{base}{path}"))
            .map_err(|message| GuardError::Rejected(message.clone()))
    }

    pub(crate) fn port(&self) -> Option<u16> {
        reqwest::Url::parse(self.base_url.as_ref().ok()?).ok()?.port_or_known_default()
    }

    fn token(&self) -> Result<String, GuardError> {
        fs::read_to_string(&self.token_path)
            .map(|token| token.trim().to_string())
            .map_err(|_| GuardError::Unreachable("未找到 ClaudeGuard 会话令牌，请先打开 ClaudeGuard".into()))
    }

    pub async fn cli_env(&self) -> Result<CliEnvPayload, GuardError> {
        let response = self
            .http
            .get(self.url("/api/cli-env")?)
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
            .post(self.url("/api/cli-session")?)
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
            .get(self.url("/api/state")?)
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
            .post(self.url("/api/config")?)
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

    pub async fn launch_terminal(
        &self,
        work_dir: &str,
        config_dir: Option<&str>,
        supports_login_config_dir: bool,
    ) -> Result<(), GuardError> {
        let request = login_request(work_dir, config_dir, supports_login_config_dir)?;
        let response = self
            .http
            .post(self.url("/api/launch-claude-code")?)
            .header(TOKEN_HEADER, self.token()?)
            .json(&request)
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

pub(crate) fn login_request(
    work_dir: &str,
    config_dir: Option<&str>,
    supported: bool,
) -> Result<Value, GuardError> {
    if supported {
        return Ok(json!({ "workDir": work_dir, "loginOnly": true, "configDir": config_dir }));
    }
    if config_dir.is_some() {
        return Err(GuardError::Rejected(
            "当前 ClaudeGuard 版本不支持在自定义 Claude 配置目录下登录，请更新 ClaudeGuard".into(),
        ));
    }
    Ok(json!({ "workDir": work_dir }))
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

fn guard_app_candidates(apps_dir: Option<&str>, home: &std::path::Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(custom) = apps_dir.map(PathBuf::from).filter(|dir| dir.is_absolute()) {
        dirs.push(custom);
    }
    dirs.push(home.join("Applications"));
    dirs.push(PathBuf::from("/Applications"));
    dirs.into_iter().map(|dir| dir.join("ClaudeGuard.app")).collect()
}

fn guard_app_installed() -> bool {
    let home = dirs::home_dir().unwrap_or_default();
    guard_app_candidates(std::env::var("CLAUDE_GUARD_APPS_DIR").ok().as_deref(), &home)
        .iter()
        .any(|path| path.is_dir())
}

pub(crate) fn unreachable_status(app_installed: bool, port: Option<u16>) -> GuardStatus {
    let endpoint = port.map(|port| format!("（127.0.0.1:{port}）")).unwrap_or_default();
    if app_installed {
        GuardStatus::unreachable_with_code(
            Some("guard_not_running"),
            &format!("已安装但无法连接{endpoint}，请打开 ClaudeGuard"),
        )
    } else {
        GuardStatus::unreachable_with_code(
            Some("guard_not_installed"),
            &format!("未检测到 ClaudeGuard{endpoint}，请安装或检查自定义位置"),
        )
    }
}

pub async fn fetch_status(client: &GuardClient) -> GuardStatus {
    match client.cli_env().await {
        Ok(payload) => GuardStatus::from_payload(&payload),
        Err(GuardError::Unreachable(_)) => unreachable_status(guard_app_installed(), client.port()),
        Err(GuardError::GateClosed(reason)) | Err(GuardError::Rejected(reason)) => {
            GuardStatus::unreachable_with_code(Some("guard_rejected"), &reason)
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

    fn open_payload(claude_bin: Value, env: Value, paused: bool) -> CliEnvPayload {
        serde_json::from_value(json!({
            "version": "2.1.0",
            "gate": { "open": true, "code": "open", "reason": "独立链式出口与安全租约已验证" },
            "strictMode": true, "manualPaused": paused, "hardenCliEnv": true,
            "timezone": "America/Chicago",
            "exit": { "country": "US", "leaseRemainingSec": 90 },
            "leaseDurationSec": 120, "claudeBin": claude_bin,
            "env": env, "unset": [], "unsetPrefixes": []
        }))
        .unwrap()
    }

    fn proxy_env() -> Value {
        json!({ "HTTP_PROXY": "http://127.0.0.1:17899", "HTTPS_PROXY": "http://127.0.0.1:17899" })
    }

    #[test]
    fn an_open_gate_launches_only_with_a_cli_and_a_complete_proxy_environment() {
        let ready = GuardStatus::from_payload(&open_payload(json!("/usr/local/bin/claude"), proxy_env(), false));
        assert!(ready.can_launch && ready.gate_open);
        assert_eq!(ready.gate_code.as_deref(), Some("open"));

        for missing in [Value::Null, json!(""), json!("   ")] {
            let status = GuardStatus::from_payload(&open_payload(missing, proxy_env(), false));
            assert!(!status.can_launch);
            assert!(status.gate_open, "the real gate state is not rewritten");
            assert_eq!(status.gate_code.as_deref(), Some("cli_missing"));
            assert!(status.reason.unwrap().contains("claude"));
        }

        let partial = GuardStatus::from_payload(&open_payload(
            json!("/usr/local/bin/claude"),
            json!({ "HTTP_PROXY": "http://127.0.0.1:17899", "HTTPS_PROXY": " " }),
            false,
        ));
        assert!(!partial.can_launch && partial.gate_open);
        assert_eq!(partial.gate_code.as_deref(), Some("proxy_incomplete"));

        let paused = GuardStatus::from_payload(&open_payload(json!("/usr/local/bin/claude"), proxy_env(), true));
        assert!(!paused.can_launch && paused.gate_open && paused.paused);
        assert_eq!(paused.gate_code.as_deref(), Some("manual_paused"));
    }

    #[test]
    fn unreachable_status_separates_missing_from_installed() {
        let missing = unreachable_status(false, Some(17900));
        assert!(!missing.reachable && !missing.can_launch);
        assert_eq!(missing.gate_code.as_deref(), Some("guard_not_installed"));
        assert!(missing.reason.as_deref().unwrap().contains("未检测到 ClaudeGuard"));
        let installed = unreachable_status(true, Some(28000));
        assert_eq!(installed.gate_code.as_deref(), Some("guard_not_running"));
        assert!(installed.reason.as_deref().unwrap().contains("已安装但无法连接（127.0.0.1:28000）"));
        assert!(missing.reason.as_deref().unwrap().contains("127.0.0.1:17900"));
    }

    #[test]
    fn the_ui_port_is_validated_and_invalid_values_never_fall_back() {
        assert_eq!(guard_base_url(None).unwrap(), "http://127.0.0.1:17900");
        assert_eq!(guard_base_url(Some("28000")).unwrap(), "http://127.0.0.1:28000");
        assert_eq!(guard_base_url(Some("65535")).unwrap(), "http://127.0.0.1:65535");
        for bad in ["", "0", "65536", "-1", "+80", "80.5", "http://evil", " 80", "abc", "000001"] {
            assert!(guard_base_url(Some(bad)).is_err(), "{bad:?}");
        }
    }

    #[tokio::test]
    async fn an_invalid_port_or_non_loopback_endpoint_sends_no_request() {
        let invalid = GuardClient::with_base(PathBuf::from("/nonexistent/token"), guard_base_url(Some("0")));
        assert!(matches!(invalid.cli_env().await, Err(GuardError::Rejected(message)) if message.contains("CLAUDE_GUARD_UI_PORT")));
        assert!(invalid.port().is_none());
        let remote = GuardClient::with_endpoint(PathBuf::from("/nonexistent/token"), "http://example.com:17900".into());
        assert!(matches!(remote.cli_env().await, Err(GuardError::Rejected(_))));
        let rejected = fetch_status(&remote).await;
        assert_eq!(rejected.gate_code.as_deref(), Some("guard_rejected"));
        assert!(!rejected.reachable);
    }

    #[test]
    fn app_detection_checks_the_custom_directory_first() {
        let home = std::path::Path::new("/Users/demo");
        let candidates = guard_app_candidates(Some("/Volumes/Apps dir"), home);
        assert_eq!(candidates[0], PathBuf::from("/Volumes/Apps dir/ClaudeGuard.app"));
        assert_eq!(candidates[1], home.join("Applications/ClaudeGuard.app"));
        assert_eq!(candidates[2], PathBuf::from("/Applications/ClaudeGuard.app"));
        assert_eq!(guard_app_candidates(Some("relative"), home).len(), 2);
        assert_eq!(guard_app_candidates(None, home).len(), 2);
    }

    #[test]
    fn login_requests_carry_the_config_root_only_when_guard_supports_it() {
        let new = login_request("/work", Some("/Volumes/cfg dir"), true).unwrap();
        assert_eq!(new, json!({ "workDir": "/work", "loginOnly": true, "configDir": "/Volumes/cfg dir" }));
        let default = login_request("/work", None, true).unwrap();
        assert_eq!(default, json!({ "workDir": "/work", "loginOnly": true, "configDir": null }));
        assert_eq!(login_request("/work", None, false).unwrap(), json!({ "workDir": "/work" }));
        assert!(matches!(
            login_request("/work", Some("/Volumes/cfg"), false),
            Err(GuardError::Rejected(message)) if message.contains("更新 ClaudeGuard")
        ));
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
