use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

const SETTINGS_DISPLAY_PATH: &str = "settings.json";
pub const LIST_CHAIN: &str = "chainDomains";
pub const LIST_DIRECT: &str = "directDomains";

const ENV_SET_KEYS: &[&str] = &[
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "CLAUDE_CODE_SUBAGENT_MODEL",
    "CLAUDE_CODE_EFFORT_LEVEL",
    "CLAUDE_CODE_MODEL_CAPABILITIES",
    "API_TIMEOUT_MS",
    "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
    "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
];

const VALID_EFFORT_LEVELS: &[&str] = &["low", "medium", "high", "xhigh", "max"];

const ENV_DROP_KEYS: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_SMALL_FAST_MODEL",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
];

const TOP_DROP_KEYS: &[&str] = &["apiKeyHelper"];

fn managed_env_keys() -> impl Iterator<Item = &'static str> {
    ENV_SET_KEYS.iter().chain(ENV_DROP_KEYS.iter()).copied()
}

#[derive(Debug)]
pub struct ProviderError {
    pub code: &'static str,
    pub message: String,
}

impl ProviderError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }

    fn io(context: &str, error: impl std::fmt::Display) -> Self {
        Self::new("io", format!("{context}：{error}"))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProviderRoute {
    Residential,
    Direct,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredProfile {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub opus_model: Option<String>,
    pub sonnet_model: Option<String>,
    pub haiku_model: Option<String>,
    pub subagent_model: Option<String>,
    #[serde(default)]
    pub effort_level: Option<String>,
    #[serde(default)]
    pub model_capabilities: Option<String>,
    #[serde(default)]
    pub api_timeout_ms: Option<u64>,
    #[serde(default)]
    pub context_window: Option<u64>,
    #[serde(default)]
    pub auto_compact_window: Option<u64>,
    pub route: ProviderRoute,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderProfile {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub host: String,
    pub loopback: bool,
    pub key_tail: String,
    pub model: String,
    pub opus_model: Option<String>,
    pub sonnet_model: Option<String>,
    pub haiku_model: Option<String>,
    pub subagent_model: Option<String>,
    pub effort_level: Option<String>,
    pub model_capabilities: Option<String>,
    pub api_timeout_ms: Option<u64>,
    pub context_window: Option<u64>,
    pub auto_compact_window: Option<u64>,
    pub route: ProviderRoute,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileInput {
    pub id: Option<String>,
    pub name: String,
    pub base_url: String,
    pub api_key: Option<String>,
    pub model: String,
    pub opus_model: Option<String>,
    pub sonnet_model: Option<String>,
    pub haiku_model: Option<String>,
    pub subagent_model: Option<String>,
    #[serde(default)]
    pub effort_level: Option<String>,
    #[serde(default)]
    pub model_capabilities: Option<String>,
    #[serde(default)]
    pub api_timeout_ms: Option<u64>,
    #[serde(default)]
    pub context_window: Option<u64>,
    #[serde(default)]
    pub auto_compact_window: Option<u64>,
    pub route: ProviderRoute,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardGrant {
    pub list: String,
    pub host: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppliedRecord {
    pub profile_id: String,
    pub applied_at_ms: u64,
    pub before_text: Option<String>,
    pub guard: Option<GuardGrant>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffLine {
    pub op: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub was: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    pub path: String,
    pub created: bool,
    pub removed: bool,
    pub lines: Vec<DiffLine>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderState {
    pub profiles: Vec<ProviderProfile>,
    pub active_profile_id: Option<String>,
    pub applied_at_ms: Option<u64>,
    pub changes: Vec<FileChange>,
    pub drift: Vec<String>,
    pub settings_fingerprint: String,
}

const FNV1A_128_OFFSET: u128 = 0x6c62272e07bb014262b821756295c58d;
const FNV1A_128_PRIME: u128 = 0x0000000001000000000000000000013b;

struct Fnv1a128(u128);

impl Fnv1a128 {
    fn new() -> Self {
        Self(FNV1A_128_OFFSET)
    }

    fn write_bytes(&mut self, bytes: &[u8]) {
        for &byte in bytes {
            self.0 ^= u128::from(byte);
            self.0 = self.0.wrapping_mul(FNV1A_128_PRIME);
        }
    }

    fn write_tagged(&mut self, tag: u8, bytes: &[u8]) {
        self.write_bytes(&[tag]);
        self.write_bytes(&(bytes.len() as u64).to_le_bytes());
        self.write_bytes(bytes);
    }

    fn finish_hex(self) -> String {
        format!("{:032x}", self.0)
    }
}

fn hash_canonical_json(hasher: &mut Fnv1a128, value: &Value) {
    match value {
        Value::Null => hasher.write_bytes(b"N"),
        Value::Bool(b) => hasher.write_bytes(if *b { b"T" } else { b"F" }),
        Value::Number(n) => hasher.write_tagged(b'D', n.to_string().as_bytes()),
        Value::String(s) => hasher.write_tagged(b'S', s.as_bytes()),
        Value::Array(items) => {
            hasher.write_bytes(b"[");
            hasher.write_bytes(&(items.len() as u64).to_le_bytes());
            for item in items {
                hash_canonical_json(hasher, item);
            }
            hasher.write_bytes(b"]");
        }
        Value::Object(map) => {
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by(|(a, _), (b, _)| a.cmp(b));
            hasher.write_bytes(b"{");
            hasher.write_bytes(&(entries.len() as u64).to_le_bytes());
            for (key, val) in entries {
                hasher.write_tagged(b'K', key.as_bytes());
                hash_canonical_json(hasher, val);
            }
            hasher.write_bytes(b"}");
        }
    }
}

fn is_non_empty_json_value(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::String(s) => !s.trim().is_empty(),
        _ => true,
    }
}

fn is_sensitive_env_key(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    ["KEY", "TOKEN", "SECRET", "PASS", "AUTH", "CREDENTIAL"]
        .iter()
        .any(|needle| upper.contains(needle))
}

/// Computes a deterministic, non-sensitive fingerprint of the model- and routing-relevant
/// fields in Claude's `settings.json`. Secret values are never hashed (only their presence).
pub fn settings_model_fingerprint(settings_text: Option<&str>) -> String {
    let mut hasher = Fnv1a128::new();
    let Some(raw) = settings_text.map(str::trim).filter(|s| !s.is_empty()) else {
        hasher.write_bytes(b"v1:empty");
        return hasher.finish_hex();
    };
    let Ok(Value::Object(root)) = serde_json::from_str::<Value>(raw) else {
        hasher.write_bytes(b"v1:invalid");
        return hasher.finish_hex();
    };
    hasher.write_bytes(b"v1:obj");

    const TOP_MODEL_KEYS: &[&str] = &[
        "availableModels",
        "customModels",
        "effortLevel",
        "extraModels",
        "model",
        "modelOverrides",
        "modelProviders",
    ];
    for key in TOP_MODEL_KEYS {
        if let Some(value) = root.get(*key).filter(|v| is_non_empty_json_value(v)) {
            hasher.write_tagged(b'M', key.as_bytes());
            hash_canonical_json(&mut hasher, value);
        }
    }
    if root.get("apiKeyHelper").is_some_and(is_non_empty_json_value) {
        hasher.write_bytes(b"H:apiKeyHelper=set");
    }
    if let Some(Value::Object(env)) = root.get("env") {
        let mut entries: Vec<(&String, &Value)> = env
            .iter()
            .filter(|(_, value)| is_non_empty_json_value(value))
            .collect();
        entries.sort_by(|(a, _), (b, _)| a.cmp(b));
        for (key, value) in entries {
            hasher.write_tagged(b'E', key.as_bytes());
            if is_sensitive_env_key(key) {
                hasher.write_bytes(b"P:set");
            } else {
                hash_canonical_json(&mut hasher, value);
            }
        }
    }
    hasher.finish_hex()
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderPreview {
    pub changes: Vec<FileChange>,
    pub warnings: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderResult {
    pub state: ProviderState,
    pub warnings: Vec<String>,
}

#[derive(Debug)]
pub struct ParsedBaseUrl {
    pub base_url: String,
    pub scheme: String,
    pub host: String,
    pub loopback: bool,
}

#[derive(Debug, PartialEq)]
pub struct GrantDecision {
    pub grant: Option<GuardGrant>,
    pub add: bool,
}

pub fn is_loopback_host(host: &str) -> bool {
    let h = host.trim().trim_end_matches('.');
    let h = h.strip_prefix('[').and_then(|s| s.strip_suffix(']')).unwrap_or(h);
    let h = h.to_lowercase();
    h == "localhost" || h == "::1" || h.starts_with("127.")
}

pub fn host_covered(host: &str, list: &[String]) -> bool {
    let h = host.trim().to_lowercase();
    let h = h.trim_end_matches('.');
    if h.is_empty() {
        return false;
    }
    list.iter().any(|pattern| {
        let p = pattern.trim().to_lowercase();
        !p.is_empty() && (h == p || h.ends_with(&format!(".{p}")))
    })
}

// Which Guard list the profile's host must land in, if any. `add` means the
// caller has to append the host itself. A previous grant on the same host is
// ignored when judging chain coverage, because that entry is dropped once the
// new grant replaces it.
pub fn decide_grant(
    route: ProviderRoute,
    host: &str,
    loopback: bool,
    chain: &[String],
    direct: Option<&[String]>,
    prev: Option<&GuardGrant>,
) -> Result<GrantDecision, ProviderError> {
    if loopback {
        return Ok(GrantDecision { grant: None, add: false });
    }
    let grant = |list: &str| GuardGrant { list: list.to_string(), host: host.to_string() };
    let chain_without_own: Vec<String> = match prev {
        Some(g) if g.list == LIST_CHAIN && g.host.eq_ignore_ascii_case(host) => {
            chain.iter().filter(|d| !d.trim().eq_ignore_ascii_case(host)).cloned().collect()
        }
        _ => chain.to_vec(),
    };
    match route {
        ProviderRoute::Residential => {
            let wanted = grant(LIST_CHAIN);
            if prev == Some(&wanted) {
                Ok(GrantDecision { grant: Some(wanted), add: false })
            } else if host_covered(host, &chain_without_own) {
                Ok(GrantDecision { grant: None, add: false })
            } else {
                Ok(GrantDecision { grant: Some(wanted), add: true })
            }
        }
        ProviderRoute::Direct => {
            let Some(direct) = direct else {
                return Err(ProviderError::new(
                    "guard_direct_unsupported",
                    "当前运行的 ClaudeGuard 不支持直连，请重新构建并重启 ClaudeGuard，或改用家宽出口",
                ));
            };
            if host_covered(host, &chain_without_own) {
                return Err(ProviderError::new("bad_request", "该域名已在家宽白名单中，只能走家宽出口"));
            }
            let wanted = grant(LIST_DIRECT);
            if prev == Some(&wanted) {
                Ok(GrantDecision { grant: Some(wanted), add: false })
            } else if host_covered(host, direct) {
                Ok(GrantDecision { grant: None, add: false })
            } else {
                Ok(GrantDecision { grant: Some(wanted), add: true })
            }
        }
    }
}

pub fn parse_base_url(raw: &str) -> Result<ParsedBaseUrl, ProviderError> {
    let trimmed = raw.trim().trim_end_matches('/');
    let (scheme_raw, rest) = trimmed
        .split_once("://")
        .ok_or_else(|| ProviderError::new("bad_request", "Base URL 需要以 http:// 或 https:// 开头"))?;
    let scheme = scheme_raw.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err(ProviderError::new("bad_request", "Base URL 只支持 http/https"));
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let authority = authority.rsplit('@').next().unwrap_or(authority);
    let host = if let Some(inner) = authority.strip_prefix('[') {
        inner.split(']').next().unwrap_or("")
    } else {
        authority.split(':').next().unwrap_or("")
    };
    if host.is_empty() {
        return Err(ProviderError::new("bad_request", "Base URL 缺少主机名"));
    }
    let host = host.to_lowercase();
    Ok(ParsedBaseUrl {
        base_url: trimmed.to_string(),
        scheme,
        loopback: is_loopback_host(&host),
        host,
    })
}

fn opt_trimmed(value: &Option<String>) -> Option<String> {
    value.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

fn new_profile_id() -> String {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    format!("p{nanos:x}")
}

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub fn validate_input(input: &ProfileInput, existing: Option<&StoredProfile>) -> Result<StoredProfile, ProviderError> {
    let name = input.name.trim();
    if name.is_empty() {
        return Err(ProviderError::new("bad_request", "名称不能为空"));
    }
    let url = parse_base_url(&input.base_url)?;
    let api_key = match existing {
        Some(profile) => opt_trimmed(&input.api_key).unwrap_or_else(|| profile.api_key.clone()),
        None => opt_trimmed(&input.api_key)
            .ok_or_else(|| ProviderError::new("bad_request", "API Key 不能为空"))?,
    };
    let model = input.model.trim();
    if model.is_empty() {
        return Err(ProviderError::new("bad_request", "主模型不能为空"));
    }
    let effort_level = match opt_trimmed(&input.effort_level) {
        Some(raw) => {
            let lower = raw.to_ascii_lowercase();
            if !VALID_EFFORT_LEVELS.contains(&lower.as_str()) {
                return Err(ProviderError::new(
                    "bad_request",
                    "思考强度仅支持 low / medium / high / xhigh / max",
                ));
            }
            Some(lower)
        }
        None => None,
    };
    let model_capabilities = match opt_trimmed(&input.model_capabilities) {
        Some(raw) => {
            if raw.chars().any(|c| c.is_control()) {
                return Err(ProviderError::new("bad_request", "能力声明不能包含换行或控制字符"));
            }
            Some(raw)
        }
        None => None,
    };
    if let Some(ms) = input.api_timeout_ms {
        if !(1_000..=36_000_000).contains(&ms) {
            return Err(ProviderError::new(
                "bad_request",
                "请求超时需在 1000 到 36000000 毫秒之间",
            ));
        }
    }
    if let Some(tokens) = input.context_window {
        if !(16_000..=10_000_000).contains(&tokens) {
            return Err(ProviderError::new(
                "bad_request",
                "上下文长度需在 16000 到 10000000 tokens 之间",
            ));
        }
    }
    if let Some(tokens) = input.auto_compact_window {
        if !(100_000..=10_000_000).contains(&tokens) {
            return Err(ProviderError::new("bad_request", "自动压缩长度需在 100000 到 10000000 tokens 之间"));
        }
        if input.context_window.is_some_and(|window| tokens > window) {
            return Err(ProviderError::new("bad_request", "自动压缩长度不能大于上下文长度"));
        }
    }
    Ok(StoredProfile {
        id: existing.map(|p| p.id.clone()).unwrap_or_else(new_profile_id),
        name: name.to_string(),
        base_url: url.base_url,
        api_key,
        model: model.to_string(),
        opus_model: opt_trimmed(&input.opus_model),
        sonnet_model: opt_trimmed(&input.sonnet_model),
        haiku_model: opt_trimmed(&input.haiku_model),
        subagent_model: opt_trimmed(&input.subagent_model),
        effort_level,
        model_capabilities,
        api_timeout_ms: input.api_timeout_ms,
        context_window: input.context_window,
        auto_compact_window: input.auto_compact_window,
        route: input.route,
    })
}

pub fn public_profile(profile: &StoredProfile) -> ProviderProfile {
    let parsed = parse_base_url(&profile.base_url).ok();
    ProviderProfile {
        id: profile.id.clone(),
        name: profile.name.clone(),
        base_url: profile.base_url.clone(),
        host: parsed.as_ref().map(|p| p.host.clone()).unwrap_or_default(),
        loopback: parsed.as_ref().map(|p| p.loopback).unwrap_or(false),
        key_tail: profile.api_key.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect(),
        model: profile.model.clone(),
        opus_model: profile.opus_model.clone(),
        sonnet_model: profile.sonnet_model.clone(),
        haiku_model: profile.haiku_model.clone(),
        subagent_model: profile.subagent_model.clone(),
        effort_level: profile.effort_level.clone(),
        model_capabilities: profile.model_capabilities.clone(),
        api_timeout_ms: profile.api_timeout_ms,
        context_window: profile.context_window,
        auto_compact_window: profile.auto_compact_window,
        route: profile.route,
    }
}

fn parse_object(text: Option<&str>) -> Result<Map<String, Value>, ProviderError> {
    let Some(text) = text else { return Ok(Map::new()) };
    let value: Value = serde_json::from_str(text)
        .map_err(|_| ProviderError::new("settings_unparseable", "settings.json 不是有效的 JSON，已取消以免破坏该文件"))?;
    let object = value
        .as_object()
        .cloned()
        .ok_or_else(|| ProviderError::new("settings_unparseable", "settings.json 顶层必须是 JSON 对象"))?;
    if let Some(env) = object.get("env") {
        if !env.is_object() {
            return Err(ProviderError::new("settings_unparseable", "settings.json 的 env 必须是对象"));
        }
    }
    Ok(object)
}

// Key-wise rollback: managed keys go back to what before_text held (absent there
// means removed); everything else in the file keeps its current value.
pub fn plan_restore(current: Option<&str>, before_text: Option<&str>) -> Result<Option<String>, ProviderError> {
    let mut result = parse_object(current)?;
    let before = parse_object(before_text)?;
    let before_env = before.get("env").and_then(Value::as_object);
    let mut env = result.get("env").and_then(Value::as_object).cloned().unwrap_or_default();
    for key in managed_env_keys() {
        match before_env.and_then(|e| e.get(key)) {
            Some(value) => {
                env.insert(key.to_string(), value.clone());
            }
            None => {
                env.remove(key);
            }
        }
    }
    if env.is_empty() && (before.get("env").is_none() || result.get("env").is_none()) {
        result.remove("env");
    } else {
        result.insert("env".to_string(), Value::Object(env));
    }
    for key in TOP_DROP_KEYS {
        match before.get(*key) {
            Some(value) => {
                result.insert((*key).to_string(), value.clone());
            }
            None => {
                result.remove(*key);
            }
        }
    }
    if Value::Object(result.clone()) == Value::Object(before) {
        return Ok(before_text.map(str::to_string));
    }
    if result.is_empty() && (before_text.is_none() || current.is_none()) {
        return Ok(None);
    }
    let mut out = serde_json::to_string_pretty(&Value::Object(result))
        .map_err(|e| ProviderError::io("无法序列化 settings.json", e))?;
    if current.is_some_and(|text| text.ends_with('\n')) {
        out.push('\n');
    }
    Ok(Some(out))
}

#[derive(Debug)]
pub struct ApplyPlan {
    pub base: Option<String>,
    pub after: String,
}

// Switching profiles restores in memory first, so a later restore always lands
// on the original settings; base is what goes into the record's beforeText.
pub fn plan_apply(
    current: Option<&str>,
    record_before: Option<Option<&str>>,
    profile: &StoredProfile,
) -> Result<ApplyPlan, ProviderError> {
    let base = match record_before {
        None => current.map(str::to_string),
        Some(before) => plan_restore(current, before)?,
    };
    let mut result = parse_object(base.as_deref())?;
    let mut env = result.get("env").and_then(Value::as_object).cloned().unwrap_or_default();
    let tier = |tier: &Option<String>| tier.clone().unwrap_or_else(|| profile.model.clone());
    env.insert("ANTHROPIC_BASE_URL".to_string(), Value::String(profile.base_url.clone()));
    env.insert("ANTHROPIC_AUTH_TOKEN".to_string(), Value::String(profile.api_key.clone()));
    env.insert("ANTHROPIC_MODEL".to_string(), Value::String(profile.model.clone()));
    env.insert("ANTHROPIC_DEFAULT_OPUS_MODEL".to_string(), Value::String(tier(&profile.opus_model)));
    env.insert("ANTHROPIC_DEFAULT_SONNET_MODEL".to_string(), Value::String(tier(&profile.sonnet_model)));
    env.insert("ANTHROPIC_DEFAULT_HAIKU_MODEL".to_string(), Value::String(tier(&profile.haiku_model)));
    let mut set_opt = |key: &str, value: Option<String>| match value {
        Some(v) => {
            env.insert(key.to_string(), Value::String(v));
        }
        None => {
            env.remove(key);
        }
    };
    set_opt("CLAUDE_CODE_SUBAGENT_MODEL", profile.subagent_model.clone());
    set_opt("CLAUDE_CODE_EFFORT_LEVEL", profile.effort_level.clone());
    set_opt("CLAUDE_CODE_MODEL_CAPABILITIES", profile.model_capabilities.clone());
    set_opt("API_TIMEOUT_MS", profile.api_timeout_ms.map(|ms| ms.to_string()));
    set_opt(
        "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
        profile.context_window.map(|tokens| tokens.to_string()),
    );
    set_opt(
        "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
        profile.auto_compact_window.map(|tokens| tokens.to_string()),
    );
    for key in ENV_DROP_KEYS {
        env.remove(*key);
    }
    result.insert("env".to_string(), Value::Object(env));
    for key in TOP_DROP_KEYS {
        result.remove(*key);
    }
    let mut after = serde_json::to_string_pretty(&Value::Object(result))
        .map_err(|e| ProviderError::io("无法序列化 settings.json", e))?;
    if base.as_deref().map_or(true, |text| text.ends_with('\n')) {
        after.push('\n');
    }
    Ok(ApplyPlan { base, after })
}

fn expected_env(profile: &StoredProfile, key: &str) -> Option<String> {
    match key {
        "ANTHROPIC_BASE_URL" => Some(profile.base_url.clone()),
        "ANTHROPIC_AUTH_TOKEN" => Some(profile.api_key.clone()),
        "ANTHROPIC_MODEL" => Some(profile.model.clone()),
        "ANTHROPIC_DEFAULT_OPUS_MODEL" => {
            Some(profile.opus_model.clone().unwrap_or_else(|| profile.model.clone()))
        }
        "ANTHROPIC_DEFAULT_SONNET_MODEL" => {
            Some(profile.sonnet_model.clone().unwrap_or_else(|| profile.model.clone()))
        }
        "ANTHROPIC_DEFAULT_HAIKU_MODEL" => {
            Some(profile.haiku_model.clone().unwrap_or_else(|| profile.model.clone()))
        }
        "CLAUDE_CODE_SUBAGENT_MODEL" => profile.subagent_model.clone(),
        "CLAUDE_CODE_EFFORT_LEVEL" => profile.effort_level.clone(),
        "CLAUDE_CODE_MODEL_CAPABILITIES" => profile.model_capabilities.clone(),
        "API_TIMEOUT_MS" => profile.api_timeout_ms.map(|ms| ms.to_string()),
        "CLAUDE_CODE_MAX_CONTEXT_TOKENS" => profile.context_window.map(|tokens| tokens.to_string()),
        "CLAUDE_CODE_AUTO_COMPACT_WINDOW" => profile.auto_compact_window.map(|tokens| tokens.to_string()),
        _ => None,
    }
}

// Managed env keys whose current value is not what the active profile wants,
// plus apiKeyHelper when it reappeared at the top level.
pub fn drift_keys(current: Option<&str>, profile: &StoredProfile) -> Vec<String> {
    let Ok(object) = parse_object(current) else {
        return vec![];
    };
    let env = object.get("env").and_then(Value::as_object);
    let mut drift = vec![];
    for key in managed_env_keys() {
        let actual = env.and_then(|e| e.get(key));
        let expected = expected_env(profile, key);
        let matches = match (actual, expected) {
            (None, None) => true,
            (Some(Value::String(actual)), Some(expected)) => *actual == expected,
            _ => false,
        };
        if !matches {
            drift.push(key.to_string());
        }
    }
    if object.contains_key("apiKeyHelper") {
        drift.push("apiKeyHelper".to_string());
    }
    drift
}

// ---------------- line diff (port of magpie's diffLines) ----------------

fn reserialize(text: &str) -> String {
    match serde_json::from_str::<Value>(text) {
        Ok(value) => serde_json::to_string_pretty(&value).unwrap_or_else(|_| text.to_string()),
        Err(_) => text.to_string(),
    }
}

fn split_lines(text: &str) -> Vec<String> {
    if text.is_empty() {
        return vec![];
    }
    text.replace("\r\n", "\n")
        .trim_end_matches('\n')
        .split('\n')
        .map(str::to_string)
        .collect()
}

// Comparison ignores one trailing comma so a key only gaining a comma
// (because keys were appended after it) does not show as a change.
fn cmp_key(line: &str) -> &str {
    let t = line.trim_end();
    t.strip_suffix(',').unwrap_or(t).trim_end()
}

fn lcs_keep(a: &[String], b: &[String]) -> (Vec<bool>, Vec<bool>) {
    let n = a.len();
    let m = b.len();
    let mut dp = vec![vec![0u32; m + 1]; n + 1];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            dp[i][j] = if cmp_key(&a[i]) == cmp_key(&b[j]) {
                dp[i + 1][j + 1] + 1
            } else {
                dp[i + 1][j].max(dp[i][j + 1])
            };
        }
    }
    let mut keep_a = vec![false; n];
    let mut keep_b = vec![false; m];
    let (mut i, mut j) = (0, 0);
    while i < n && j < m {
        if cmp_key(&a[i]) == cmp_key(&b[j]) {
            keep_a[i] = true;
            keep_b[j] = true;
            i += 1;
            j += 1;
        } else if dp[i + 1][j] >= dp[i][j + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }
    (keep_a, keep_b)
}

fn indent(line: &str) -> &str {
    let trimmed = line.trim_start_matches([' ', '\t']);
    &line[..line.len() - trimmed.len()]
}

// The key a line sets: `"KEY":`, `KEY =` etc; value index included for masking.
fn line_key(line: &str) -> Option<(String, usize)> {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() && (bytes[i] == b' ' || bytes[i] == b'\t') {
        i += 1;
    }
    if line[i..].starts_with("export ") {
        i += 7;
    }
    if i < bytes.len() && bytes[i] == b'"' {
        i += 1;
    }
    let start = i;
    while i < bytes.len()
        && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' || bytes[i] == b'.' || bytes[i] == b'-')
    {
        i += 1;
    }
    if i == start {
        let t = line.trim();
        if t.starts_with('[') && t.ends_with(']') && t.len() > 2 {
            return Some((t.to_string(), usize::MAX));
        }
        return None;
    }
    let key = line[start..i].to_string();
    if i < bytes.len() && bytes[i] == b'"' {
        i += 1;
    }
    while i < bytes.len() && (bytes[i] == b' ' || bytes[i] == b'\t') {
        i += 1;
    }
    if i < bytes.len() && (bytes[i] == b':' || bytes[i] == b'=') {
        Some((key, i + 1))
    } else {
        None
    }
}

fn secretish(key: &str) -> bool {
    let k = key.to_lowercase();
    (k.contains("key")
        || k.contains("token")
        || k.contains("secret")
        || k.contains("password")
        || k.contains("auth"))
        && !key.to_uppercase().ends_with("TOKENS")
}

fn mask_secret(line: &str) -> String {
    let Some((key, idx)) = line_key(line) else {
        return line.to_string();
    };
    if idx == usize::MAX || !secretish(&key) {
        return line.to_string();
    }
    let value = line[idx..].trim();
    let bare = value.trim_matches(|c| c == '"' || c == '\'' || c == ',' || c == ' ');
    if bare.is_empty() || bare.starts_with('{') || bare.starts_with('[') || bare.starts_with('$') {
        return line.to_string();
    }
    format!("{} \"••••\"", &line[..idx])
}

fn display_line(line: &str) -> String {
    let masked = mask_secret(line);
    let t = masked.trim_end();
    t.strip_suffix(',').unwrap_or(t).trim_end().to_string()
}

fn flush_diff(out: &mut Vec<DiffLine>, gone: &mut Vec<String>, came: &mut Vec<String>) {
    for c in came.drain(..) {
        let key = line_key(&c).map(|(k, _)| k).filter(|k| !k.is_empty());
        let paired = key.as_ref().and_then(|k| {
            gone.iter().position(|g| {
                line_key(g).map(|(gk, _)| gk == *k).unwrap_or(false) && indent(g) == indent(&c)
            })
        });
        match paired {
            Some(pos) => {
                let g = gone.remove(pos);
                out.push(DiffLine { op: "~".into(), text: display_line(&c), was: Some(display_line(&g)) });
            }
            None => out.push(DiffLine { op: "+".into(), text: display_line(&c), was: None }),
        }
    }
    for g in gone.drain(..) {
        out.push(DiffLine { op: "-".into(), text: display_line(&g), was: None });
    }
}

const MAX_DIFF_CELLS: usize = 4_000_000;

pub fn diff_lines(before: &str, after: &str) -> Vec<DiffLine> {
    let x = split_lines(&reserialize(before));
    let y = split_lines(&reserialize(after));
    let mut keep_x = vec![false; x.len()];
    let mut keep_y = vec![false; y.len()];
    let mut pre = 0;
    while pre < x.len() && pre < y.len() && cmp_key(&x[pre]) == cmp_key(&y[pre]) {
        pre += 1;
    }
    let mut suf = 0;
    while suf < x.len() - pre && suf < y.len() - pre && cmp_key(&x[x.len() - 1 - suf]) == cmp_key(&y[y.len() - 1 - suf]) {
        suf += 1;
    }
    for i in 0..pre {
        keep_x[i] = true;
        keep_y[i] = true;
    }
    for i in 0..suf {
        keep_x[x.len() - 1 - i] = true;
        keep_y[y.len() - 1 - i] = true;
    }
    let mx = &x[pre..x.len() - suf];
    let my = &y[pre..y.len() - suf];
    if mx.len() * my.len() <= MAX_DIFF_CELLS {
        let (kx, ky) = lcs_keep(mx, my);
        for (i, keep) in kx.iter().enumerate() {
            keep_x[pre + i] = *keep;
        }
        for (j, keep) in ky.iter().enumerate() {
            keep_y[pre + j] = *keep;
        }
    }
    let mut out = vec![];
    let mut gone = vec![];
    let mut came = vec![];
    let (mut i, mut j) = (0, 0);
    while i < x.len() || j < y.len() {
        if i < x.len() && j < y.len() && keep_x[i] && keep_y[j] {
            flush_diff(&mut out, &mut gone, &mut came);
            i += 1;
            j += 1;
        } else if i < x.len() && !keep_x[i] {
            if !x[i].trim().is_empty() {
                gone.push(x[i].clone());
            }
            i += 1;
        } else if j < y.len() {
            if !y[j].trim().is_empty() {
                came.push(y[j].clone());
            }
            j += 1;
        } else {
            break;
        }
    }
    flush_diff(&mut out, &mut gone, &mut came);
    out.retain(|line| !line.text.trim().trim_matches(|c| "{}[](),".contains(c)).is_empty());
    out
}

pub fn settings_change(before: Option<&str>, after: Option<&str>) -> Option<FileChange> {
    if before == after {
        return None;
    }
    let lines = diff_lines(before.unwrap_or(""), after.unwrap_or(""));
    let created = before.is_none() && after.is_some();
    let removed = before.is_some() && after.is_none();
    if lines.is_empty() && !created && !removed {
        return None;
    }
    Some(FileChange {
        path: SETTINGS_DISPLAY_PATH.to_string(),
        created,
        removed,
        lines,
    })
}

pub fn guard_change(grant: &GuardGrant, op: &str) -> FileChange {
    FileChange {
        path: if grant.list == LIST_DIRECT {
            "ClaudeGuard · 直连域名".to_string()
        } else {
            "ClaudeGuard · 家宽白名单".to_string()
        },
        created: false,
        removed: false,
        lines: vec![DiffLine { op: op.to_string(), text: grant.host.clone(), was: None }],
    }
}

// ---------------- storage ----------------

#[derive(Serialize, Deserialize)]
struct ProfilesFile {
    profiles: Vec<StoredProfile>,
}

#[cfg(unix)]
fn permissions_mode(permissions: &fs::Permissions) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    permissions.mode() & 0o777
}

#[cfg(not(unix))]
fn permissions_mode(_permissions: &fs::Permissions) -> u32 {
    0o600
}

fn atomic_write(path: &Path, bytes: &[u8], mode: u32) -> std::io::Result<()> {
    crate::atomic_file::write_file_atomic(path, bytes, Some(mode))
}

#[derive(Clone)]
pub struct ProviderStore {
    pub settings_path: PathBuf,
    pub data_dir: PathBuf,
}

impl ProviderStore {
    pub fn production() -> Self {
        let home = dirs::home_dir().unwrap_or_default();
        Self::for_root(&crate::claude_root(), &home)
    }

    pub(crate) fn for_root(root: &Path, home: &Path) -> Self {
        let data_dir = if root == home.join(".claude") {
            dirs::data_dir()
                .unwrap_or_else(|| home.join("Library").join("Application Support"))
                .join("local.claudehelm.desktop")
                .join("provider")
        } else {
            root.join(".helm-provider")
        };
        Self { settings_path: root.join("settings.json"), data_dir }
    }

    pub fn new(settings_path: PathBuf, data_dir: PathBuf) -> Self {
        Self { settings_path, data_dir }
    }

    fn profiles_path(&self) -> PathBuf {
        self.data_dir.join("profiles.json")
    }

    fn record_path(&self) -> PathBuf {
        self.data_dir.join("applied.json")
    }

    pub fn read_settings(&self) -> Result<Option<String>, ProviderError> {
        match fs::read_to_string(&self.settings_path) {
            Ok(text) => Ok(Some(text)),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
            Err(e) => Err(ProviderError::io("无法读取 settings.json", e)),
        }
    }

    fn resolved_settings_path(&self) -> PathBuf {
        match fs::symlink_metadata(&self.settings_path) {
            Ok(meta) if meta.file_type().is_symlink() => {
                fs::canonicalize(&self.settings_path).unwrap_or_else(|_| self.settings_path.clone())
            }
            _ => self.settings_path.clone(),
        }
    }

    pub fn write_settings(&self, text: Option<&str>) -> Result<(), ProviderError> {
        let target = self.resolved_settings_path();
        match text {
            None => match fs::remove_file(&target) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
                Err(e) => Err(ProviderError::io("无法删除 settings.json", e)),
            },
            Some(text) => {
                let mode = fs::metadata(&target)
                    .ok()
                    .map(|meta| permissions_mode(&meta.permissions()))
                    .unwrap_or(0o600);
                atomic_write(&target, text.as_bytes(), mode)
                    .map_err(|e| ProviderError::io("无法写入 settings.json", e))
            }
        }
    }

    pub fn load_profiles(&self) -> Result<Vec<StoredProfile>, ProviderError> {
        match fs::read_to_string(self.profiles_path()) {
            Ok(text) => {
                let file: ProfilesFile = serde_json::from_str(&text)
                    .map_err(|e| ProviderError::io("无法解析 profiles.json", e))?;
                Ok(file.profiles)
            }
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(vec![]),
            Err(e) => Err(ProviderError::io("无法读取 profiles.json", e)),
        }
    }

    pub fn save_profiles(&self, profiles: &[StoredProfile]) -> Result<(), ProviderError> {
        let mut text = serde_json::to_string_pretty(&ProfilesFile { profiles: profiles.to_vec() })
            .map_err(|e| ProviderError::io("无法序列化 profiles.json", e))?;
        text.push('\n');
        atomic_write(&self.profiles_path(), text.as_bytes(), 0o600)
            .map_err(|e| ProviderError::io("无法写入 profiles.json", e))
    }

    pub fn load_record(&self) -> Result<Option<AppliedRecord>, ProviderError> {
        match fs::read_to_string(self.record_path()) {
            Ok(text) => serde_json::from_str(&text)
                .map(Some)
                .map_err(|e| ProviderError::io("无法解析 applied.json", e)),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
            Err(e) => Err(ProviderError::io("无法读取 applied.json", e)),
        }
    }

    pub fn save_record(&self, record: &AppliedRecord) -> Result<(), ProviderError> {
        let mut text =
            serde_json::to_string_pretty(record).map_err(|e| ProviderError::io("无法序列化 applied.json", e))?;
        text.push('\n');
        atomic_write(&self.record_path(), text.as_bytes(), 0o600)
            .map_err(|e| ProviderError::io("无法写入 applied.json", e))
    }

    pub fn delete_record(&self) -> Result<(), ProviderError> {
        match fs::remove_file(self.record_path()) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
            Err(e) => Err(ProviderError::io("无法删除 applied.json", e)),
        }
    }

    // File existence distinguishes a pending change without an existing grant
    // (JSON null) from a provider that has already been reconciled.
    pub(crate) fn pending_guard(&self) -> Result<Option<Option<GuardGrant>>, ProviderError> {
        match fs::read(self.data_dir.join("pending-guard.json")) {
            Ok(bytes) => serde_json::from_slice(&bytes).map(Some)
                .map_err(|error| ProviderError::io("无法解析待同步的网关配置", error)),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
            Err(error) => Err(ProviderError::io("无法读取待同步的网关配置", error)),
        }
    }

    pub(crate) fn mark_guard_pending(&self, previous: Option<&GuardGrant>) -> Result<(), ProviderError> {
        if self.pending_guard()?.is_none() {
            let bytes = serde_json::to_vec(&previous)
                .map_err(|error| ProviderError::io("无法序列化待同步的网关配置", error))?;
            atomic_write(&self.data_dir.join("pending-guard.json"), &bytes, 0o600)
                .map_err(|error| ProviderError::io("无法保存待同步的网关配置", error))?;
        }
        Ok(())
    }

    pub(crate) fn clear_pending_guard(&self) -> Result<(), ProviderError> {
        fs::remove_file(self.data_dir.join("pending-guard.json"))
            .map_err(|error| ProviderError::io("无法清除待同步的网关配置", error))
    }

    pub fn state(&self) -> Result<ProviderState, ProviderError> {
        self.state_for_mode(true)
    }

    pub(crate) fn state_for_mode(&self, guarded: bool) -> Result<ProviderState, ProviderError> {
        let profiles = self.load_profiles()?;
        let record = self.load_record()?;
        let current = self.read_settings()?;
        let mut changes = vec![];
        let mut drift = vec![];
        if let Some(rec) = &record {
            if let Ok(restored) = plan_restore(current.as_deref(), rec.before_text.as_deref()) {
                if let Some(change) = settings_change(restored.as_deref(), current.as_deref()) {
                    changes.push(change);
                }
                if let Some(grant) = rec.guard.as_ref().filter(|_| guarded) {
                    changes.push(guard_change(grant, "+"));
                }
                if let Some(profile) = profiles.iter().find(|p| p.id == rec.profile_id) {
                    drift = drift_keys(current.as_deref(), profile);
                }
            }
        }
        Ok(ProviderState {
            profiles: profiles.iter().map(public_profile).collect(),
            active_profile_id: record.as_ref().map(|r| r.profile_id.clone()),
            applied_at_ms: record.as_ref().map(|r| r.applied_at_ms),
            changes,
            drift,
            settings_fingerprint: settings_model_fingerprint(current.as_deref()),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store(name: &str) -> ProviderStore {
        let dir = std::env::temp_dir().join(format!("claude-helm-provider-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        ProviderStore::new(dir.join(".claude").join("settings.json"), dir.join("provider"))
    }

    fn write_settings(store: &ProviderStore, text: &str) {
        fs::create_dir_all(store.settings_path.parent().unwrap()).unwrap();
        fs::write(&store.settings_path, text).unwrap();
    }

    fn read_settings(store: &ProviderStore) -> Option<String> {
        fs::read_to_string(&store.settings_path).ok()
    }

    fn profile(id: &str) -> StoredProfile {
        StoredProfile {
            id: id.to_string(),
            name: id.to_string(),
            base_url: "https://api.deepseek.com/anthropic".to_string(),
            api_key: "sk-live-0123456789abcdef".to_string(),
            model: "deepseek-chat".to_string(),
            opus_model: None,
            sonnet_model: None,
            haiku_model: None,
            subagent_model: None,
            effort_level: None,
            model_capabilities: None,
            api_timeout_ms: None,
            context_window: None,
            auto_compact_window: None,
            route: ProviderRoute::Direct,
        }
    }

    fn apply(store: &ProviderStore, profile: &StoredProfile) -> ApplyPlan {
        let record = store.load_record().unwrap();
        let current = store.read_settings().unwrap();
        let plan = plan_apply(
            current.as_deref(),
            record.as_ref().map(|r| r.before_text.as_deref()),
            profile,
        )
        .unwrap();
        store
            .save_record(&AppliedRecord {
                profile_id: profile.id.clone(),
                applied_at_ms: 1,
                before_text: plan.base.clone(),
                guard: None,
            })
            .unwrap();
        store.write_settings(Some(&plan.after)).unwrap();
        plan
    }

    fn restore(store: &ProviderStore) {
        let record = store.load_record().unwrap().unwrap();
        let current = store.read_settings().unwrap();
        let restored = plan_restore(current.as_deref(), record.before_text.as_deref()).unwrap();
        store.write_settings(restored.as_deref()).unwrap();
        store.delete_record().unwrap();
    }

    const FIXTURE: &str = r#"{
  "permissions": { "allow": [] },
  "model": "opus",
  "enabledPlugins": {},
  "extraKnownMarketplaces": [],
  "language": "zh",
  "skipWebFetchPreflight": true,
  "effortLevel": "high",
  "fastMode": false,
  "editorMode": "default",
  "locale": "zh-CN",
  "tui": "dark"
}
"#;

    const FIXTURE_ENV: &str = r#"{
  "permissions": { "allow": [] },
  "model": "opus",
  "env": {
    "FOO": "bar",
    "ANTHROPIC_BASE_URL": "https://old"
  },
  "effortLevel": "high",
  "tui": "dark"
}
"#;

    fn top_keys(text: &str) -> Vec<String> {
        serde_json::from_str::<Value>(text)
            .unwrap()
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect()
    }

    #[test]
    fn apply_appends_env_last_and_restores_byte_exact() {
        for fixture in [FIXTURE, FIXTURE.trim_end_matches('\n')] {
            let store = store("basic");
            write_settings(&store, fixture);
            apply(&store, &profile("deepseek"));
            let after = read_settings(&store).unwrap();
            let keys = top_keys(&after);
            let original_keys = top_keys(fixture);
            assert_eq!(&keys[..keys.len() - 1], &original_keys[..]);
            assert_eq!(keys.last().map(String::as_str), Some("env"));
            let env = serde_json::from_str::<Value>(&after).unwrap()["env"]
                .as_object()
                .unwrap()
                .keys()
                .cloned()
                .collect::<Vec<_>>();
            assert_eq!(
                env,
                vec![
                    "ANTHROPIC_BASE_URL",
                    "ANTHROPIC_AUTH_TOKEN",
                    "ANTHROPIC_MODEL",
                    "ANTHROPIC_DEFAULT_OPUS_MODEL",
                    "ANTHROPIC_DEFAULT_SONNET_MODEL",
                    "ANTHROPIC_DEFAULT_HAIKU_MODEL"
                ]
            );
            restore(&store);
            assert_eq!(read_settings(&store).as_deref(), Some(fixture));
            assert!(store.load_record().unwrap().is_none());
        }
    }

    #[test]
    fn restore_keeps_user_edits() {
        let store = store("keeps-edits");
        write_settings(&store, FIXTURE);
        apply(&store, &profile("deepseek"));
        let text = read_settings(&store)
            .unwrap()
            .replace("\"effortLevel\": \"high\"", "\"effortLevel\": \"max\"")
            .replace("\"tui\": \"dark\"", "\"tui\": \"dark\",\n  \"myCustomKey\": 1");
        fs::write(&store.settings_path, &text).unwrap();
        restore(&store);
        let restored = serde_json::from_str::<Value>(&read_settings(&store).unwrap()).unwrap();
        assert_eq!(restored["effortLevel"], "max");
        assert_eq!(restored["myCustomKey"], 1);
        assert!(restored.get("env").is_none());
    }

    #[test]
    fn restore_brings_back_old_env_values() {
        let store = store("old-env");
        write_settings(&store, FIXTURE_ENV);
        apply(&store, &profile("deepseek"));
        let applied = serde_json::from_str::<Value>(&read_settings(&store).unwrap()).unwrap();
        assert_eq!(applied["env"]["ANTHROPIC_BASE_URL"], "https://api.deepseek.com/anthropic");
        assert_eq!(applied["env"]["FOO"], "bar");
        restore(&store);
        assert_eq!(read_settings(&store).as_deref(), Some(FIXTURE_ENV));
    }

    #[test]
    fn restore_reverts_hand_edited_managed_keys() {
        let store = store("hand-edit");
        write_settings(&store, FIXTURE);
        apply(&store, &profile("deepseek"));
        let text = read_settings(&store)
            .unwrap()
            .replace("\"ANTHROPIC_MODEL\": \"deepseek-chat\"", "\"ANTHROPIC_MODEL\": \"hacked-model\"");
        fs::write(&store.settings_path, &text).unwrap();
        restore(&store);
        assert_eq!(read_settings(&store).as_deref(), Some(FIXTURE));
    }

    #[test]
    fn restore_does_not_recreate_empty_env() {
        let store = store("env-deleted");
        let fixture = r#"{
  "model": "opus",
  "env": {
    "FOO": "bar"
  }
}
"#;
        write_settings(&store, fixture);
        apply(&store, &profile("deepseek"));
        let mut value = serde_json::from_str::<Value>(&read_settings(&store).unwrap()).unwrap();
        value.as_object_mut().unwrap().remove("env");
        fs::write(&store.settings_path, serde_json::to_string_pretty(&value).unwrap()).unwrap();
        restore(&store);
        let restored = serde_json::from_str::<Value>(&read_settings(&store).unwrap()).unwrap();
        assert!(restored.get("env").is_none());
        assert_eq!(restored["model"], "opus");
    }

    #[test]
    fn restore_recreates_env_with_managed_before_values() {
        let store = store("env-recreated");
        write_settings(&store, FIXTURE_ENV);
        apply(&store, &profile("deepseek"));
        let mut value = serde_json::from_str::<Value>(&read_settings(&store).unwrap()).unwrap();
        value.as_object_mut().unwrap().remove("env");
        fs::write(&store.settings_path, serde_json::to_string_pretty(&value).unwrap()).unwrap();
        restore(&store);
        let restored = serde_json::from_str::<Value>(&read_settings(&store).unwrap()).unwrap();
        assert_eq!(restored["env"]["ANTHROPIC_BASE_URL"], "https://old");
    }

    #[test]
    fn switch_then_restore_returns_to_original() {
        let store = store("switch");
        write_settings(&store, FIXTURE_ENV);
        let mut a = profile("profile-a");
        a.subagent_model = Some("sub-agent-a".to_string());
        apply(&store, &a);
        let text = read_settings(&store)
            .unwrap()
            .replace("\"effortLevel\": \"high\"", "\"effortLevel\": \"low\"");
        fs::write(&store.settings_path, &text).unwrap();
        let mut b = profile("profile-b");
        b.model = "glm-4.6".to_string();
        apply(&store, &b);
        let switched = serde_json::from_str::<Value>(&read_settings(&store).unwrap()).unwrap();
        assert_eq!(switched["env"]["ANTHROPIC_MODEL"], "glm-4.6");
        assert!(switched["env"].get("CLAUDE_CODE_SUBAGENT_MODEL").is_none());
        restore(&store);
        let restored = serde_json::from_str::<Value>(&read_settings(&store).unwrap()).unwrap();
        assert_eq!(restored["effortLevel"], "low");
        assert_eq!(restored["env"]["ANTHROPIC_BASE_URL"], "https://old");
        assert_eq!(restored["env"]["FOO"], "bar");
        assert!(restored["env"].get("ANTHROPIC_MODEL").is_none());
    }

    #[test]
    fn missing_file_created_then_removed() {
        let store = store("missing");
        apply(&store, &profile("deepseek"));
        assert!(read_settings(&store).is_some());
        restore(&store);
        assert!(read_settings(&store).is_none());
        apply(&store, &profile("deepseek"));
        let edited = read_settings(&store)
            .unwrap()
            .replacen("{", "{\n  \"userKey\": true,", 1);
        fs::write(&store.settings_path, &edited).unwrap();
        restore(&store);
        let restored = serde_json::from_str::<Value>(&read_settings(&store).unwrap()).unwrap();
        assert_eq!(restored["userKey"], true);
        assert!(restored.get("env").is_none());
    }

    #[test]
    fn unparseable_settings_refused() {
        for (i, bad) in ["{ not json", "[1, 2]", "{ \"env\": 3 }"].iter().enumerate() {
            let bad: &str = bad;
            let store = store(&format!("bad-{i}"));
            write_settings(&store, bad);
            let err = plan_apply(Some(bad), None, &profile("deepseek")).unwrap_err();
            assert_eq!(err.code, "settings_unparseable");
            assert_eq!(read_settings(&store).as_deref(), Some(bad));
            assert!(store.load_record().unwrap().is_none());
        }
    }

    #[test]
    fn conflict_keys_removed_then_restored() {
        let store = store("conflict");
        let fixture = r#"{
  "apiKeyHelper": "/usr/local/bin/key.sh",
  "env": {
    "ANTHROPIC_API_KEY": "sk-ant-old",
    "ANTHROPIC_SMALL_FAST_MODEL": "haiku",
    "CLAUDE_CODE_USE_BEDROCK": "1"
  }
}
"#;
        write_settings(&store, fixture);
        apply(&store, &profile("deepseek"));
        let applied = serde_json::from_str::<Value>(&read_settings(&store).unwrap()).unwrap();
        assert!(applied.get("apiKeyHelper").is_none());
        for key in ["ANTHROPIC_API_KEY", "ANTHROPIC_SMALL_FAST_MODEL", "CLAUDE_CODE_USE_BEDROCK"] {
            assert!(applied["env"].get(key).is_none(), "{key} should be removed");
        }
        restore(&store);
        assert_eq!(read_settings(&store).as_deref(), Some(fixture));
    }

    #[test]
    fn validation_and_host_parsing() {
        let input = |api_key: Option<&str>, base_url: &str, model: &str| ProfileInput {
            id: None,
            name: "n".to_string(),
            base_url: base_url.to_string(),
            api_key: api_key.map(str::to_string),
            model: model.to_string(),
            opus_model: None,
            sonnet_model: None,
            haiku_model: None,
            subagent_model: None,
            effort_level: None,
            model_capabilities: None,
            api_timeout_ms: None,
            context_window: None,
            auto_compact_window: None,
            route: ProviderRoute::Direct,
        };
        assert!(validate_input(&input(None, "https://x.com", "m"), None).is_err());
        assert!(validate_input(&input(Some("  "), "https://x.com", "m"), None).is_err());
        for bad in ["api.x.com", "ftp://api.x.com", "https://", "https:///path", "https://u:p@"] {
            assert!(validate_input(&input(Some("k"), bad, "m"), None).is_err(), "{bad}");
        }
        assert!(validate_input(&input(Some("k"), "https://x.com", "  "), None).is_err());
        let stored = validate_input(&input(Some("k"), "https://x.com", "m"), None).unwrap();
        // blank key on update keeps the stored one
        let mut update = input(Some(""), "https://x.com", "m2");
        update.id = Some(stored.id.clone());
        assert_eq!(validate_input(&update, Some(&stored)).unwrap().api_key, "k");
        for (url, host, loopback) in [
            ("https://api.deepseek.com/v1/", "api.deepseek.com", false),
            ("http://127.0.0.1:8080", "127.0.0.1", true),
            ("http://localhost:3000/v1", "localhost", true),
            ("http://[::1]:8080/v1", "::1", true),
            ("https://api.x.com:8443", "api.x.com", false),
            ("http://10.0.0.1:8080", "10.0.0.1", false),
        ] {
            let parsed = parse_base_url(url).unwrap();
            assert_eq!(parsed.host, host, "{url}");
            assert_eq!(parsed.loopback, loopback, "{url}");
        }
        // tiers fall back to the main model; no subagent key when blank
        let plan = plan_apply(None, None, &profile("p")).unwrap();
        let env = serde_json::from_str::<Value>(&plan.after).unwrap()["env"].clone();
        assert_eq!(env["ANTHROPIC_DEFAULT_OPUS_MODEL"], "deepseek-chat");
        assert_eq!(env["ANTHROPIC_DEFAULT_SONNET_MODEL"], "deepseek-chat");
        assert_eq!(env["ANTHROPIC_DEFAULT_HAIKU_MODEL"], "deepseek-chat");
        assert!(env.get("CLAUDE_CODE_SUBAGENT_MODEL").is_none());
    }

    #[test]
    fn diff_masks_secrets_and_pairs_changes() {
        let before = r#"{
  "model": "opus",
  "tui": "dark"
}
"#;
        let after = r#"{
  "model": "sonnet",
  "tui": "dark",
  "env": {
    "ANTHROPIC_BASE_URL": "https://api.deepseek.com",
    "ANTHROPIC_AUTH_TOKEN": "sk-live-0123456789abcdef",
    "ANTHROPIC_MODEL": "deepseek-chat",
    "MY_TOKEN": "visible-secret",
    "MAX_OUTPUT_TOKENS": "4096"
  }
}
"#;
        let lines = diff_lines(before, after);
        // the previous last key only gained a comma -> no line for it
        assert!(!lines.iter().any(|l| l.text.contains("\"tui\"")));
        // changed value is a single ~ line
        let changed = lines.iter().find(|l| l.op == "~" && l.text.contains("sonnet")).unwrap();
        assert_eq!(changed.was.as_deref().map(|w| w.contains("opus")), Some(true));
        // secrets masked, non-secrets not
        let token = lines.iter().find(|l| l.text.contains("ANTHROPIC_AUTH_TOKEN")).unwrap();
        assert!(token.text.contains("••••"));
        assert!(!token.text.contains("sk-live"));
        let model = lines.iter().find(|l| l.text.contains("ANTHROPIC_MODEL")).unwrap();
        assert!(model.text.contains("deepseek-chat"));
        let my_token = lines.iter().find(|l| l.text.contains("MY_TOKEN")).unwrap();
        assert!(my_token.text.contains("••••"));
        let max_tokens = lines.iter().find(|l| l.text.contains("MAX_OUTPUT_TOKENS")).unwrap();
        assert!(max_tokens.text.contains("4096"));
        // bracket-only lines dropped
        assert!(!lines.iter().any(|l| l.text.trim() == "}"));
        assert!(lines.iter().all(|l| l.op == "+" || l.op == "~"));
    }

    #[test]
    fn diff_apply_on_user_fixture() {
        let plan = plan_apply(Some(FIXTURE), None, &profile("deepseek")).unwrap();
        let lines = diff_lines(FIXTURE, &plan.after);
        eprintln!("{lines:#?}");
        let plus = |text: &str| DiffLine { op: "+".to_string(), text: text.to_string(), was: None };
        assert_eq!(
            lines,
            vec![
                plus("  \"env\": {"),
                plus("    \"ANTHROPIC_BASE_URL\": \"https://api.deepseek.com/anthropic\""),
                plus("    \"ANTHROPIC_AUTH_TOKEN\": \"••••\""),
                plus("    \"ANTHROPIC_MODEL\": \"deepseek-chat\""),
                plus("    \"ANTHROPIC_DEFAULT_OPUS_MODEL\": \"deepseek-chat\""),
                plus("    \"ANTHROPIC_DEFAULT_SONNET_MODEL\": \"deepseek-chat\""),
                plus("    \"ANTHROPIC_DEFAULT_HAIKU_MODEL\": \"deepseek-chat\""),
            ]
        );
    }

    #[test]
    fn api_key_never_serialized() {
        let store = store("no-key");
        write_settings(&store, FIXTURE);
        apply(&store, &profile("deepseek"));
        let state = store.state().unwrap();
        let json_state = serde_json::to_string(&state).unwrap();
        assert!(!json_state.contains("sk-live-0123456789abcdef"));
        let preview = ProviderPreview { changes: state.changes.clone(), warnings: vec![] };
        assert!(!serde_json::to_string(&preview).unwrap().contains("sk-live-0123456789abcdef"));
        let result = ProviderResult { state, warnings: vec![] };
        assert!(!serde_json::to_string(&result).unwrap().contains("sk-live-0123456789abcdef"));
    }

    #[cfg(unix)]
    #[test]
    fn file_modes() {
        use std::os::unix::fs::PermissionsExt;
        let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
        let store = store("modes");
        write_settings(&store, FIXTURE);
        fs::set_permissions(&store.settings_path, fs::Permissions::from_mode(0o644)).unwrap();
        let profiles = vec![profile("deepseek")];
        store.save_profiles(&profiles).unwrap();
        apply(&store, &profiles[0]);
        assert_eq!(mode(&store.profiles_path()), 0o600);
        assert_eq!(mode(&store.record_path()), 0o600);
        assert_eq!(mode(&store.settings_path), 0o644);
        let store2 = ProviderStore::new(
            store.settings_path.with_file_name("other.json"),
            store.data_dir.with_file_name("provider2"),
        );
        apply(&store2, &profile("deepseek"));
        assert_eq!(mode(&store2.settings_path), 0o600);
    }

    #[cfg(unix)]
    #[test]
    fn atomic_write_keeps_mode_and_cleans_temp_on_failure() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("claude-helm-atomic-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let target = dir.join("secret.json");
        crate::atomic_file::write_file_atomic(&target, b"payload", Some(0o600)).unwrap();
        assert_eq!(fs::metadata(&target).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(fs::read(&target).unwrap(), b"payload");
        assert!(fs::read_dir(&dir)
            .unwrap()
            .all(|entry| !entry.unwrap().file_name().to_string_lossy().contains(".tmp-")));

        // A failed write (rename onto an existing directory) leaves no temp file behind.
        let blocked = dir.join("blocked.json");
        fs::create_dir_all(&blocked).unwrap();
        assert!(crate::atomic_file::write_file_atomic(&blocked, b"x", Some(0o600)).is_err());
        assert!(fs::read_dir(&dir)
            .unwrap()
            .all(|entry| !entry.unwrap().file_name().to_string_lossy().contains(".tmp-")));
        assert!(fs::read_dir(&blocked).unwrap().next().is_none());
    }

    #[test]
    fn host_covered_semantics() {
        let list = vec!["deepseek.com".to_string(), "API.moonshot.CN".to_string()];
        assert!(host_covered("deepseek.com", &list));
        assert!(host_covered("api.deepseek.com", &list));
        assert!(host_covered("DEEPSEEK.com.", &list));
        assert!(host_covered("x.api.moonshot.cn", &list));
        assert!(!host_covered("notdeepseek.com", &list));
        assert!(!host_covered("api.deepseek.com.evil.cn", &list));
        assert!(!host_covered("", &list));
        assert!(!host_covered("deepseek.com", &[]));
    }

    #[test]
    fn decide_grant_cases() {
        let host = "api.deepseek.com";
        let grant = |list: &str| GuardGrant { list: list.to_string(), host: host.to_string() };
        let chain_with_host: Vec<String> = vec![host.to_string()];
        let no_direct: Option<&[String]> = None;
        let empty_direct: Option<&[String]> = Some(&[]);
        let covered_direct: Option<&[String]> = Some(&["deepseek.com".to_string()]);

        assert_eq!(
            decide_grant(ProviderRoute::Direct, "127.0.0.1", true, &[], no_direct, None).unwrap(),
            GrantDecision { grant: None, add: false }
        );
        assert_eq!(
            decide_grant(ProviderRoute::Residential, host, false, &[], no_direct, None).unwrap(),
            GrantDecision { grant: Some(grant(LIST_CHAIN)), add: true }
        );
        assert_eq!(
            decide_grant(ProviderRoute::Residential, host, false, &["deepseek.com".to_string()], no_direct, None).unwrap(),
            GrantDecision { grant: None, add: false }
        );
        assert_eq!(
            decide_grant(ProviderRoute::Residential, host, false, &[], no_direct, Some(&grant(LIST_CHAIN))).unwrap(),
            GrantDecision { grant: Some(grant(LIST_CHAIN)), add: false }
        );
        assert_eq!(
            decide_grant(ProviderRoute::Direct, host, false, &[], no_direct, None).unwrap_err().code,
            "guard_direct_unsupported"
        );
        // chain covers through an entry that is not ours -> refused
        assert_eq!(
            decide_grant(ProviderRoute::Direct, host, false, &chain_with_host, empty_direct, None).unwrap_err().code,
            "bad_request"
        );
        // ...but our own previous chain grant on the same host is ignored
        assert_eq!(
            decide_grant(ProviderRoute::Direct, host, false, &chain_with_host, empty_direct, Some(&grant(LIST_CHAIN))).unwrap(),
            GrantDecision { grant: Some(grant(LIST_DIRECT)), add: true }
        );
        assert_eq!(
            decide_grant(ProviderRoute::Direct, host, false, &[], covered_direct, None).unwrap(),
            GrantDecision { grant: None, add: false }
        );
        assert_eq!(
            decide_grant(ProviderRoute::Direct, host, false, &[], empty_direct, Some(&grant(LIST_DIRECT))).unwrap(),
            GrantDecision { grant: Some(grant(LIST_DIRECT)), add: false }
        );
    }

    #[test]
    fn drift_reports_changed_managed_keys() {
        let store = store("drift");
        write_settings(&store, FIXTURE);
        apply(&store, &profile("deepseek"));
        assert!(drift_keys(store.read_settings().unwrap().as_deref(), &profile("deepseek")).is_empty());
        let text = read_settings(&store)
            .unwrap()
            .replace("\"ANTHROPIC_MODEL\": \"deepseek-chat\"", "\"ANTHROPIC_MODEL\": \"other\"")
            .replacen("{", "{\n  \"apiKeyHelper\": \"/x\",", 1);
        let drift = drift_keys(Some(&text), &profile("deepseek"));
        assert!(drift.contains(&"ANTHROPIC_MODEL".to_string()));
        assert!(drift.contains(&"apiKeyHelper".to_string()));
    }

    #[test]
    fn legacy_profiles_json_deserializes_with_defaults() {
        let store = store("legacy-profiles");
        let legacy = r#"{
  "profiles": [
    {
      "id": "p1",
      "name": "Legacy",
      "baseUrl": "https://api.deepseek.com/anthropic",
      "apiKey": "sk-legacy",
      "model": "deepseek-chat",
      "opusModel": null,
      "sonnetModel": null,
      "haikuModel": null,
      "subagentModel": null,
      "route": "direct"
    }
  ]
}"#;
        fs::create_dir_all(&store.data_dir).unwrap();
        fs::write(store.profiles_path(), legacy).unwrap();
        let loaded = store.load_profiles().unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].effort_level, None);
        assert_eq!(loaded[0].model_capabilities, None);
        assert_eq!(loaded[0].api_timeout_ms, None);
        assert_eq!(loaded[0].context_window, None);
        assert_eq!(loaded[0].auto_compact_window, None);
    }

    #[test]
    fn thinking_and_timeout_apply_switch_drift_and_restore() {
        let store = store("thinking-timeout");
        write_settings(&store, FIXTURE);
        let mut p1 = profile("glm");
        p1.effort_level = Some("high".to_string());
        p1.model_capabilities = Some("effort,xhigh_effort,max_effort".to_string());
        p1.api_timeout_ms = Some(3_000_000);
        apply(&store, &p1);

        let after = read_settings(&store).unwrap();
        let parsed = serde_json::from_str::<Value>(&after).unwrap();
        assert_eq!(parsed["env"]["CLAUDE_CODE_EFFORT_LEVEL"], "high");
        assert_eq!(parsed["env"]["CLAUDE_CODE_MODEL_CAPABILITIES"], "effort,xhigh_effort,max_effort");
        assert_eq!(parsed["env"]["API_TIMEOUT_MS"], "3000000");

        let diff = diff_lines(FIXTURE, &after);
        assert!(diff.iter().any(|l| l.op == "+" && l.text.contains("\"CLAUDE_CODE_EFFORT_LEVEL\": \"high\"")));
        assert!(diff.iter().any(|l| l.op == "+" && l.text.contains("\"CLAUDE_CODE_MODEL_CAPABILITIES\": \"effort,xhigh_effort,max_effort\"")));
        assert!(diff.iter().any(|l| l.op == "+" && l.text.contains("\"API_TIMEOUT_MS\": \"3000000\"")));
        assert!(drift_keys(Some(&after), &p1).is_empty());

        let mutated = after.replace("\"CLAUDE_CODE_EFFORT_LEVEL\": \"high\"", "\"CLAUDE_CODE_EFFORT_LEVEL\": \"low\"");
        let drift = drift_keys(Some(&mutated), &p1);
        assert_eq!(drift, vec!["CLAUDE_CODE_EFFORT_LEVEL".to_string()]);

        let p2 = profile("plain");
        apply(&store, &p2);
        let switched = serde_json::from_str::<Value>(&read_settings(&store).unwrap()).unwrap();
        assert!(switched["env"].get("CLAUDE_CODE_EFFORT_LEVEL").is_none());
        assert!(switched["env"].get("CLAUDE_CODE_MODEL_CAPABILITIES").is_none());
        assert!(switched["env"].get("API_TIMEOUT_MS").is_none());

        restore(&store);
        assert_eq!(read_settings(&store).as_deref(), Some(FIXTURE));

        let with_existing = r#"{
  "model": "opus",
  "env": {
    "CLAUDE_CODE_EFFORT_LEVEL": "medium",
    "API_TIMEOUT_MS": "120000",
    "FOO": "bar"
  }
}
"#;
        let store2 = tests::store("thinking-restore-existing");
        write_settings(&store2, with_existing);
        apply(&store2, &p1);
        restore(&store2);
        assert_eq!(read_settings(&store2).as_deref(), Some(with_existing));
    }

    #[test]
    fn context_window_apply_switch_and_restore() {
        let store = store("context-window");
        write_settings(&store, FIXTURE);
        let mut p1 = profile("ctx");
        p1.context_window = Some(1_000_000);
        apply(&store, &p1);

        let initial = serde_json::from_str::<Value>(&read_settings(&store).unwrap()).unwrap();
        assert!(initial["env"].get("CLAUDE_CODE_AUTO_COMPACT_WINDOW").is_none());
        let old = r#"{"env":{"CLAUDE_CODE_AUTO_COMPACT_WINDOW":"500000"}}"#;
        let plan = plan_apply(Some(old), None, &p1).unwrap();
        let cleared_old = serde_json::from_str::<Value>(&plan.after).unwrap();
        assert!(cleared_old["env"].get("CLAUDE_CODE_AUTO_COMPACT_WINDOW").is_none());
        p1.auto_compact_window = Some(600_000);
        apply(&store, &p1);
        let after = read_settings(&store).unwrap();
        let parsed = serde_json::from_str::<Value>(&after).unwrap();
        assert_eq!(parsed["env"]["CLAUDE_CODE_MAX_CONTEXT_TOKENS"], "1000000");
        assert_eq!(parsed["env"]["CLAUDE_CODE_AUTO_COMPACT_WINDOW"], "600000");

        let diff = diff_lines(FIXTURE, &after);
        assert!(diff.iter().any(|l| l.op == "+" && l.text.contains("\"CLAUDE_CODE_MAX_CONTEXT_TOKENS\": \"1000000\"")));
        assert!(diff.iter().any(|l| l.op == "+" && l.text.contains("\"CLAUDE_CODE_AUTO_COMPACT_WINDOW\": \"600000\"")));
        assert!(drift_keys(Some(&after), &p1).is_empty());

        // below the 100k auto-compact floor only the declared window is written
        let mut p2 = profile("ctx-small");
        p2.context_window = Some(64_000);
        apply(&store, &p2);
        let switched = serde_json::from_str::<Value>(&read_settings(&store).unwrap()).unwrap();
        assert_eq!(switched["env"]["CLAUDE_CODE_MAX_CONTEXT_TOKENS"], "64000");
        assert!(switched["env"].get("CLAUDE_CODE_AUTO_COMPACT_WINDOW").is_none());

        // a profile without the field removes both keys
        let p3 = profile("plain");
        apply(&store, &p3);
        let cleared = serde_json::from_str::<Value>(&read_settings(&store).unwrap()).unwrap();
        assert!(cleared["env"].get("CLAUDE_CODE_MAX_CONTEXT_TOKENS").is_none());
        assert!(cleared["env"].get("CLAUDE_CODE_AUTO_COMPACT_WINDOW").is_none());

        restore(&store);
        assert_eq!(read_settings(&store).as_deref(), Some(FIXTURE));
    }

    #[test]
    fn validate_context_window() {
        let make = |context_window: Option<u64>| ProfileInput {
            id: None,
            name: "Kimi".to_string(),
            base_url: "https://api.kimi.com/coding".to_string(),
            api_key: Some("sk-test".to_string()),
            model: "kimi-for-coding".to_string(),
            opus_model: None,
            sonnet_model: None,
            haiku_model: None,
            subagent_model: None,
            effort_level: None,
            model_capabilities: None,
            api_timeout_ms: None,
            context_window,
            auto_compact_window: None,
            route: ProviderRoute::Direct,
        };

        assert_eq!(validate_input(&make(Some(16_000)), None).unwrap().context_window, Some(16_000));
        assert_eq!(validate_input(&make(Some(10_000_000)), None).unwrap().context_window, Some(10_000_000));
        assert_eq!(validate_input(&make(None), None).unwrap().context_window, None);

        for bad in [15_999, 10_000_001] {
            let err = validate_input(&make(Some(bad)), None).unwrap_err();
            assert_eq!(err.code, "bad_request");
            assert_eq!(err.message, "上下文长度需在 16000 到 10000000 tokens 之间");
        }
        let mut input = make(Some(1_000_000));
        input.auto_compact_window = Some(99_999);
        assert_eq!(validate_input(&input, None).unwrap_err().message, "自动压缩长度需在 100000 到 10000000 tokens 之间");
        input.auto_compact_window = Some(10_000_001);
        assert_eq!(validate_input(&input, None).unwrap_err().message, "自动压缩长度需在 100000 到 10000000 tokens 之间");
        input.auto_compact_window = Some(1_000_001);
        assert_eq!(validate_input(&input, None).unwrap_err().message, "自动压缩长度不能大于上下文长度");
        input.context_window = None;
        input.auto_compact_window = Some(600_000);
        assert_eq!(validate_input(&input, None).unwrap().auto_compact_window, Some(600_000));
    }

    #[test]
    fn validate_thinking_and_timeout_fields() {
        let make = |effort: Option<&str>, caps: Option<&str>, timeout: Option<u64>| ProfileInput {
            id: None,
            name: "Kimi".to_string(),
            base_url: "https://api.kimi.com/coding".to_string(),
            api_key: Some("sk-test".to_string()),
            model: "kimi-for-coding".to_string(),
            opus_model: None,
            sonnet_model: None,
            haiku_model: None,
            subagent_model: None,
            effort_level: effort.map(str::to_string),
            model_capabilities: caps.map(str::to_string),
            api_timeout_ms: timeout,
            context_window: None,
            auto_compact_window: None,
            route: ProviderRoute::Direct,
        };

        let ok = validate_input(
            &make(Some("  HIGH "), Some(" effort,xhigh_effort "), Some(3_000_000)),
            None,
        )
        .unwrap();
        assert_eq!(ok.effort_level.as_deref(), Some("high"));
        assert_eq!(ok.model_capabilities.as_deref(), Some("effort,xhigh_effort"));
        assert_eq!(ok.api_timeout_ms, Some(3_000_000));

        assert_eq!(validate_input(&make(None, None, Some(1_000)), None).unwrap().api_timeout_ms, Some(1_000));
        assert_eq!(validate_input(&make(None, None, Some(36_000_000)), None).unwrap().api_timeout_ms, Some(36_000_000));

        let err_effort = validate_input(&make(Some("turbo"), None, None), None).unwrap_err();
        assert_eq!(err_effort.code, "bad_request");

        let err_caps = validate_input(&make(None, Some("effort\nmax"), None), None).unwrap_err();
        assert_eq!(err_caps.code, "bad_request");

        for bad_timeout in [0, 999, 36_000_001] {
            let err_timeout = validate_input(&make(None, None, Some(bad_timeout)), None).unwrap_err();
            assert_eq!(err_timeout.code, "bad_request");
        }
    }

    #[test]
    fn a_custom_config_root_gets_its_own_settings_and_provider_data() {
        let home = Path::new("/Users/tester");
        let default = ProviderStore::for_root(&home.join(".claude"), home);
        assert_eq!(default.settings_path, home.join(".claude/settings.json"));
        assert!(default.data_dir.ends_with("local.claudehelm.desktop/provider"));

        let custom_root = Path::new("/Volumes/work/claude config");
        let custom = ProviderStore::for_root(custom_root, home);
        assert_eq!(custom.settings_path, custom_root.join("settings.json"));
        assert_eq!(custom.data_dir, custom_root.join(".helm-provider"));
        assert_ne!(custom.data_dir, default.data_dir);
    }

    #[test]
    fn settings_model_fingerprint_tracks_external_router_changes_without_hashing_secrets() {
        let empty = settings_model_fingerprint(None);
        let blank_obj = settings_model_fingerprint(Some("{}"));
        assert_ne!(empty, blank_obj);
        assert_eq!(empty.len(), 32);

        let clean = settings_model_fingerprint(Some(r#"{"model":"opus","editorMode":"vim","env":{}}"#));
        let clean_reordered_ui = settings_model_fingerprint(Some(
            r#"{"env":{},"language":"zh","permissions":{"allow":["Bash"]},"model":"opus"}"#,
        ));
        assert_eq!(clean, clean_reordered_ui);

        let routed = settings_model_fingerprint(Some(
            r#"{
                "model": "opus",
                "env": {
                    "ANTHROPIC_BASE_URL": "https://router.example.com",
                    "ANTHROPIC_AUTH_TOKEN": "sk-secret-one",
                    "ANTHROPIC_DEFAULT_OPUS_MODEL": "custom/model-a[1m]",
                    "ANTHROPIC_DEFAULT_SONNET_MODEL": "custom/model-a[1m]"
                }
            }"#,
        ));
        let routed_rotated_token = settings_model_fingerprint(Some(
            r#"{
                "model": "opus",
                "env": {
                    "ANTHROPIC_DEFAULT_SONNET_MODEL": "custom/model-a[1m]",
                    "ANTHROPIC_DEFAULT_OPUS_MODEL": "custom/model-a[1m]",
                    "ANTHROPIC_AUTH_TOKEN": "sk-secret-two",
                    "ANTHROPIC_BASE_URL": "https://router.example.com"
                }
            }"#,
        ));
        assert_ne!(routed, clean);
        assert_eq!(routed, routed_rotated_token);

        let helper_a = settings_model_fingerprint(Some(r#"{"apiKeyHelper":"/bin/helper-a"}"#));
        let helper_b = settings_model_fingerprint(Some(r#"{"apiKeyHelper":"/bin/helper-b"}"#));
        assert_eq!(helper_a, helper_b);
        assert_ne!(helper_a, blank_obj);

        let store = store("fingerprint-external-change");
        write_settings(
            &store,
            r#"{"env":{"ANTHROPIC_BASE_URL":"https://router.example.com","ANTHROPIC_DEFAULT_OPUS_MODEL":"custom/model-a"}}"#,
        );
        let state_routed = store.state_for_mode(false).unwrap();
        assert!(state_routed.active_profile_id.is_none());

        write_settings(&store, r#"{"env":{}}"#);
        let state_clean = store.state_for_mode(false).unwrap();
        assert!(state_clean.active_profile_id.is_none());
        assert_ne!(state_routed.settings_fingerprint, state_clean.settings_fingerprint);

        let _ = fs::remove_dir_all(store.settings_path.parent().unwrap().parent().unwrap());
    }
}
