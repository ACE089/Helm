use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, State};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::watch;

use crate::atomic_file::write_file_atomic;
use crate::commands::{AppState, CommandError};
use crate::git_ops::discover_repositories;
use crate::harness;

const MAX_OUTPUT_BYTES: usize = 2 * 1024 * 1024;
const MAX_RUNS_PER_AUTOMATION: usize = 20;
const STOP_GRACE: Duration = Duration::from_secs(5);
const DEFAULT_TIMEOUT_MINUTES: u32 = 60;
const MAX_TIMEOUT_MINUTES: u32 = 1440;
const WATCH_DEBOUNCE: Duration = Duration::from_millis(200);
const EMIT_THROTTLE: Duration = Duration::from_millis(80);
const MAX_WATCHED_PROJECTS: usize = 48;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AutomationLocation {
    Global,
    ProjectLocal,
    ProjectShared,
}

impl AutomationLocation {
    fn as_str(self) -> &'static str {
        match self {
            Self::Global => "global",
            Self::ProjectLocal => "project-local",
            Self::ProjectShared => "project-shared",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AutomationOrigin {
    User,
    Agent,
}

impl Default for AutomationOrigin {
    fn default() -> Self {
        Self::User
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AutomationTrust {
    Trusted,
    Untrusted,
    Changed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RunStatus {
    Running,
    Succeeded,
    Failed,
    Stopped,
    Timeout,
    Interrupted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ParamType {
    Text,
    Select,
    Boolean,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationParam {
    pub key: String,
    pub label: String,
    #[serde(rename = "type")]
    pub param_type: ParamType,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub required: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedArtifact {
    pub raw: String,
    pub resolved_path: String,
    pub exists: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRun {
    pub run_id: String,
    pub automation_id: String,
    pub status: RunStatus,
    pub started_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    pub params: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_start_offset: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Automation {
    pub id: String,
    pub slug: String,
    pub name: String,
    pub description: String,
    pub command: String,
    pub cwd: String,
    pub location: AutomationLocation,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_path: Option<String>,
    pub file: String,
    pub params: Vec<AutomationParam>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    pub confirm: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_minutes: Option<u32>,
    pub artifacts: Vec<String>,
    pub resolved_artifacts: Vec<ResolvedArtifact>,
    pub origin: AutomationOrigin,
    pub trust: AutomationTrust,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_run: Option<AutomationRun>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationProjectTarget {
    pub path: String,
    pub name: String,
    pub rel_path: String,
    pub is_workspace_root: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationSaveInput {
    pub id: Option<String>,
    pub slug: Option<String>,
    pub location: AutomationLocation,
    pub project_path: Option<String>,
    pub definition: Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRunOutputChunk {
    pub data: String,
    pub next_offset: u64,
    pub truncated: bool,
    pub run: AutomationRun,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredDefinition {
    schema: u8,
    name: String,
    #[serde(default)]
    description: String,
    command: String,
    #[serde(default = "default_cwd")]
    cwd: String,
    #[serde(default)]
    params: Vec<AutomationParam>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    env: BTreeMap<String, String>,
    #[serde(default)]
    confirm: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    timeout_minutes: Option<u32>,
    #[serde(default)]
    artifacts: Vec<String>,
    #[serde(default)]
    origin: AutomationOrigin,
    #[serde(skip_serializing_if = "Option::is_none")]
    project: Option<String>,
}

fn default_cwd() -> String {
    ".".to_string()
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn project_hash(canonical_project: &str) -> String {
    sha256_hex(canonical_project.as_bytes())[..16].to_string()
}

pub fn automation_id(
    location: AutomationLocation,
    canonical_project: Option<&str>,
    slug: &str,
) -> String {
    let payload = format!(
        "{}\0{}\0{}",
        location.as_str(),
        canonical_project.unwrap_or(""),
        slug
    );
    sha256_hex(payload.as_bytes())[..24].to_string()
}

fn is_valid_slug(slug: &str) -> bool {
    let bytes = slug.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_'))
}

fn derive_slug(name: &str, target_dir: &Path) -> String {
    let mut ascii = String::new();
    let mut prev_dash = true;
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            ascii.push(ch.to_ascii_lowercase());
            prev_dash = false;
            if ascii.len() >= 48 {
                break;
            }
        } else if !prev_dash && !ascii.is_empty() {
            ascii.push('-');
            prev_dash = true;
        }
    }
    let ascii = ascii.trim_matches('-');
    let hash = &sha256_hex(name.as_bytes())[..8];
    let base = if ascii.len() >= 3 {
        ascii.to_string()
    } else if !ascii.is_empty() {
        format!("{ascii}-{hash}")
    } else {
        format!("auto-{hash}")
    };
    if !target_dir.join(format!("{base}.json")).exists() {
        return base;
    }
    let prefix: String = base.chars().take(58).collect();
    for idx in 2..=99 {
        let candidate = format!("{prefix}-{idx}");
        if !target_dir.join(format!("{candidate}.json")).exists() {
            return candidate;
        }
    }
    let short: String = base.chars().take(54).collect();
    let rand = &crate::history::new_uuid_v4()[..8];
    format!("{short}-{rand}")
}

fn has_control_chars(s: &str, allow_newlines: bool) -> bool {
    s.chars().any(|c| {
        if c == '\0' {
            return true;
        }
        if allow_newlines && matches!(c, '\t' | '\n' | '\r') {
            return false;
        }
        c.is_control()
    })
}

fn is_valid_param_key(key: &str) -> bool {
    let bytes = key.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && bytes[0].is_ascii_uppercase()
        && bytes
            .iter()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || *b == b'_')
}

fn is_valid_env_key(key: &str) -> bool {
    let bytes = key.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 128
        && (bytes[0].is_ascii_alphabetic() || bytes[0] == b'_')
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'_')
}

fn is_secret_env_key(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    upper.contains("KEY")
        || upper.contains("TOKEN")
        || upper.contains("SECRET")
        || upper.contains("PASSWORD")
}

fn validate_relative_cwd(raw: &str) -> Result<String, CommandError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "." {
        return Ok(".".to_string());
    }
    if has_control_chars(trimmed, false) {
        return Err(CommandError::new("invalid_cwd", "工作目录包含非法字符"));
    }
    if trimmed.starts_with('~') || Path::new(trimmed).is_absolute() {
        return Err(CommandError::new(
            "invalid_cwd",
            "项目级自动化的工作目录必须位于项目目录内",
        ));
    }
    let mut parts: Vec<&str> = Vec::new();
    for comp in Path::new(trimmed).components() {
        match comp {
            Component::CurDir => {}
            Component::Normal(seg) => {
                let s = seg
                    .to_str()
                    .ok_or_else(|| CommandError::new("invalid_cwd", "工作目录包含非法字符"))?;
                parts.push(s);
            }
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                if matches!(comp, Component::ParentDir) && !parts.is_empty() {
                    parts.pop();
                } else {
                    return Err(CommandError::new(
                        "invalid_cwd",
                        "项目级自动化的工作目录必须位于项目目录内",
                    ));
                }
            }
        }
    }
    if parts.is_empty() {
        Ok(".".to_string())
    } else {
        Ok(parts.join("/"))
    }
}

fn validate_global_cwd(raw: &str) -> Result<String, CommandError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "." {
        return Ok(".".to_string());
    }
    if has_control_chars(trimmed, false) {
        return Err(CommandError::new("invalid_cwd", "工作目录包含非法字符"));
    }
    if trimmed == "~" || trimmed.starts_with("~/") || Path::new(trimmed).is_absolute() {
        return Ok(trimmed.to_string());
    }
    validate_relative_cwd(trimmed)
}

fn expand_tilde(raw: &str, home_dir: &Path) -> PathBuf {
    if raw == "~" {
        home_dir.to_path_buf()
    } else if let Some(rest) = raw.strip_prefix("~/") {
        home_dir.join(rest)
    } else {
        PathBuf::from(raw)
    }
}

fn resolve_execution_cwd(
    location: AutomationLocation,
    project_path: Option<&str>,
    cwd: &str,
    home_dir: &Path,
) -> Result<PathBuf, CommandError> {
    match location {
        AutomationLocation::Global => {
            let trimmed = cwd.trim();
            if trimmed.is_empty() || trimmed == "." {
                Ok(home_dir.to_path_buf())
            } else if trimmed == "~" || trimmed.starts_with("~/") {
                Ok(expand_tilde(trimmed, home_dir))
            } else if Path::new(trimmed).is_absolute() {
                Ok(PathBuf::from(trimmed))
            } else {
                Ok(home_dir.join(trimmed))
            }
        }
        AutomationLocation::ProjectLocal | AutomationLocation::ProjectShared => {
            let project = project_path.ok_or_else(|| {
                CommandError::new("invalid_project", "未找到指定的自动化脚本")
            })?;
            let canonical_proj = fs::canonicalize(project).map_err(|_| {
                CommandError::new("invalid_project", format!("项目不存在或无法访问：{project}"))
            })?;
            let rel = validate_relative_cwd(cwd)?;
            let joined = if rel == "." {
                canonical_proj.clone()
            } else {
                canonical_proj.join(&rel)
            };
            let canonical_cwd = fs::canonicalize(&joined).map_err(|_| {
                CommandError::new(
                    "invalid_cwd",
                    format!("工作目录不存在：{}", joined.display()),
                )
            })?;
            if !canonical_cwd.starts_with(&canonical_proj) {
                return Err(CommandError::new(
                    "invalid_cwd",
                    "项目级自动化的工作目录必须位于项目目录内",
                ));
            }
            Ok(canonical_cwd)
        }
    }
}

fn resolve_artifacts(
    location: AutomationLocation,
    project_path: Option<&str>,
    cwd: &str,
    artifacts: &[String],
    home_dir: &Path,
) -> Vec<ResolvedArtifact> {
    let base_dir = match location {
        AutomationLocation::Global => {
            let trimmed = cwd.trim();
            if trimmed.is_empty() || trimmed == "." {
                home_dir.to_path_buf()
            } else if trimmed == "~" || trimmed.starts_with("~/") {
                expand_tilde(trimmed, home_dir)
            } else if Path::new(trimmed).is_absolute() {
                PathBuf::from(trimmed)
            } else {
                home_dir.join(trimmed)
            }
        }
        AutomationLocation::ProjectLocal | AutomationLocation::ProjectShared => {
            let Some(proj) = project_path else {
                return Vec::new();
            };
            let root = PathBuf::from(proj);
            let trimmed = cwd.trim();
            if trimmed.is_empty() || trimmed == "." {
                root
            } else {
                root.join(trimmed)
            }
        }
    };
    artifacts
        .iter()
        .map(|raw| {
            let trimmed = raw.trim();
            let resolved = if trimmed == "~" || trimmed.starts_with("~/") {
                expand_tilde(trimmed, home_dir)
            } else if Path::new(trimmed).is_absolute() {
                PathBuf::from(trimmed)
            } else {
                base_dir.join(trimmed)
            };
            let exists = resolved.exists();
            let canonical = if exists {
                fs::canonicalize(&resolved).unwrap_or_else(|_| resolved.clone())
            } else {
                resolved
            };
            ResolvedArtifact {
                raw: raw.clone(),
                resolved_path: canonical.to_string_lossy().into_owned(),
                exists,
            }
        })
        .collect()
}

fn validate_definition_value(
    raw: &Value,
    location: AutomationLocation,
    forced_origin: AutomationOrigin,
    canonical_project: Option<&str>,
) -> Result<StoredDefinition, CommandError> {
    let obj = raw
        .as_object()
        .ok_or_else(|| CommandError::new("invalid_definition", "自动化定义格式无效"))?;
    if let Some(schema) = obj.get("schema") {
        if schema.as_u64() != Some(1) {
            return Err(CommandError::new(
                "invalid_schema",
                "不支持的自动化定义版本",
            ));
        }
    }
    let name = obj
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if name.is_empty() || name.chars().count() > 120 || has_control_chars(name, false) {
        return Err(CommandError::new(
            "invalid_name",
            "自动化名称不能为空，且不能超过 120 个字符",
        ));
    }
    let description = obj
        .get("description")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if description.chars().count() > 1000 || has_control_chars(&description, true) {
        return Err(CommandError::new(
            "invalid_description",
            "自动化说明不能超过 1000 个字符",
        ));
    }
    let command = obj
        .get("command")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if command.trim().is_empty() || command.len() > 65536 || command.contains('\0') {
        return Err(CommandError::new(
            "invalid_command",
            "自动化命令不能为空，且不能超过 64 KB",
        ));
    }
    let raw_cwd = obj.get("cwd").and_then(Value::as_str).unwrap_or(".");
    let cwd = match location {
        AutomationLocation::Global => validate_global_cwd(raw_cwd)?,
        AutomationLocation::ProjectLocal | AutomationLocation::ProjectShared => {
            validate_relative_cwd(raw_cwd)?
        }
    };

    let mut params = Vec::new();
    let mut seen_keys = HashSet::new();
    if let Some(raw_params) = obj.get("params") {
        let arr = raw_params
            .as_array()
            .ok_or_else(|| CommandError::new("invalid_params", "自动化定义格式无效"))?;
        if arr.len() > 32 {
            return Err(CommandError::new(
                "invalid_params",
                "参数数量不能超过 32 个",
            ));
        }
        for item in arr {
            let p = item
                .as_object()
                .ok_or_else(|| CommandError::new("invalid_params", "自动化定义格式无效"))?;
            let key = p
                .get("key")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if !is_valid_param_key(key) {
                return Err(CommandError::new(
                    "invalid_param_key",
                    format!("参数键名无效：{key}"),
                ));
            }
            if !seen_keys.insert(key.to_string()) {
                return Err(CommandError::new(
                    "duplicate_param_key",
                    format!("参数键名重复：{key}"),
                ));
            }
            let label = p
                .get("label")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(key);
            if label.chars().count() > 80 || has_control_chars(label, false) {
                return Err(CommandError::new(
                    "invalid_param_label",
                    format!("参数名称无效：{key}"),
                ));
            }
            let param_type = match p.get("type").and_then(Value::as_str) {
                Some("text") => ParamType::Text,
                Some("select") => ParamType::Select,
                Some("boolean") => ParamType::Boolean,
                _ => {
                    return Err(CommandError::new(
                        "invalid_param_type",
                        format!("参数键名无效：{key}"),
                    ));
                }
            };
            let mut options = None;
            let mut default = None;
            match param_type {
                ParamType::Select => {
                    let raw_opts = p
                        .get("options")
                        .and_then(Value::as_array)
                        .ok_or_else(|| {
                            CommandError::new(
                                "invalid_param_options",
                                format!("下拉参数 {key} 至少需要一个选项"),
                            )
                        })?;
                    let mut clean_opts = Vec::new();
                    for opt in raw_opts {
                        let s = opt
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty() && !has_control_chars(s, false))
                            .ok_or_else(|| {
                                CommandError::new(
                                    "invalid_param_options",
                                    format!("下拉参数 {key} 至少需要一个选项"),
                                )
                            })?;
                        if !clean_opts.iter().any(|existing| existing == s) {
                            clean_opts.push(s.to_string());
                        }
                    }
                    if clean_opts.is_empty() || clean_opts.len() > 64 {
                        return Err(CommandError::new(
                            "invalid_param_options",
                            format!("下拉参数 {key} 至少需要一个选项"),
                        ));
                    }
                    if let Some(def_val) = p.get("default") {
                        if !def_val.is_null() {
                            let s = def_val.as_str().unwrap_or("");
                            if !s.is_empty() {
                                if !clean_opts.iter().any(|o| o == s) {
                                    return Err(CommandError::new(
                                        "invalid_param_default",
                                        format!("下拉参数 {key} 的默认值不在选项列表中"),
                                    ));
                                }
                                default = Some(Value::String(s.to_string()));
                            }
                        }
                    }
                    options = Some(clean_opts);
                }
                ParamType::Boolean => {
                    if let Some(def_val) = p.get("default") {
                        if let Some(b) = def_val.as_bool() {
                            default = Some(Value::Bool(b));
                        } else if !def_val.is_null() {
                            return Err(CommandError::new(
                                "invalid_param_default",
                                format!("参数名称无效：{key}"),
                            ));
                        }
                    }
                }
                ParamType::Text => {
                    if let Some(def_val) = p.get("default") {
                        if let Some(s) = def_val.as_str() {
                            if s.contains('\0') {
                                return Err(CommandError::new(
                                    "invalid_param_default",
                                    format!("参数名称无效：{key}"),
                                ));
                            }
                            if !s.is_empty() {
                                default = Some(Value::String(s.to_string()));
                            }
                        } else if !def_val.is_null() {
                            return Err(CommandError::new(
                                "invalid_param_default",
                                format!("参数名称无效：{key}"),
                            ));
                        }
                    }
                }
            }
            let required = if param_type != ParamType::Boolean
                && p.get("required").and_then(Value::as_bool) == Some(true)
            {
                Some(true)
            } else {
                None
            };
            params.push(AutomationParam {
                key: key.to_string(),
                label: label.to_string(),
                param_type,
                default,
                options,
                required,
            });
        }
    }

    let mut env = BTreeMap::new();
    if let Some(raw_env) = obj.get("env") {
        if !raw_env.is_null() {
            let map = raw_env
                .as_object()
                .ok_or_else(|| CommandError::new("invalid_env", "自动化定义格式无效"))?;
            if map.len() > 64 {
                return Err(CommandError::new(
                    "invalid_env",
                    "环境变量数量不能超过 64 个",
                ));
            }
            for (k, v) in map {
                if !is_valid_env_key(k) {
                    return Err(CommandError::new(
                        "invalid_env_key",
                        format!("环境变量键名无效：{k}"),
                    ));
                }
                if k.to_ascii_uppercase().starts_with("HELM_PARAM_") {
                    return Err(CommandError::new(
                        "reserved_env_key",
                        format!("环境变量键名不能使用保留前缀 HELM_PARAM_：{k}"),
                    ));
                }
                if is_secret_env_key(k) {
                    return Err(CommandError::new(
                        "secret_env_key",
                        format!("环境变量 {k} 疑似包含密钥，请移除并改用本机 shell 环境"),
                    ));
                }
                let val_str = v.as_str().ok_or_else(|| {
                    CommandError::new("invalid_env_value", format!("环境变量 {k} 的值包含非法字符"))
                })?;
                if val_str.contains('\0') {
                    return Err(CommandError::new(
                        "invalid_env_value",
                        format!("环境变量 {k} 的值包含非法字符"),
                    ));
                }
                env.insert(k.clone(), val_str.to_string());
            }
        }
    }

    let confirm = obj.get("confirm").and_then(Value::as_bool).unwrap_or(false);
    let timeout_minutes = match obj.get("timeoutMinutes") {
        None | Some(Value::Null) => Some(DEFAULT_TIMEOUT_MINUTES),
        Some(val) => {
            let n = val.as_u64().ok_or_else(|| {
                CommandError::new("invalid_timeout", "超时时间必须在 1 到 1440 分钟之间")
            })?;
            if n == 0 || n > MAX_TIMEOUT_MINUTES as u64 {
                return Err(CommandError::new(
                    "invalid_timeout",
                    "超时时间必须在 1 到 1440 分钟之间",
                ));
            }
            Some(n as u32)
        }
    };

    let mut artifacts = Vec::new();
    if let Some(raw_arts) = obj.get("artifacts") {
        if !raw_arts.is_null() {
            let arr = raw_arts
                .as_array()
                .ok_or_else(|| CommandError::new("invalid_artifacts", "自动化定义格式无效"))?;
            if arr.len() > 32 {
                return Err(CommandError::new(
                    "invalid_artifacts",
                    "产物路径数量不能超过 32 个",
                ));
            }
            for item in arr {
                let s = item.as_str().map(str::trim).unwrap_or("");
                if s.is_empty() || has_control_chars(s, false) {
                    return Err(CommandError::new(
                        "invalid_artifact",
                        "产物路径不能为空或包含控制字符",
                    ));
                }
                if location == AutomationLocation::ProjectShared
                    && (s.starts_with('~') || Path::new(s).is_absolute())
                {
                    return Err(CommandError::new(
                        "invalid_artifact",
                        "随仓库共享的自动化不能在产物中使用本机绝对路径",
                    ));
                }
                artifacts.push(s.to_string());
            }
        }
    }

    let project = if location == AutomationLocation::ProjectLocal {
        canonical_project.map(str::to_string)
    } else {
        // P0 privacy invariant: never persist machine-local project paths inside project-shared or global files.
        None
    };

    Ok(StoredDefinition {
        schema: 1,
        name: name.to_string(),
        description,
        command,
        cwd,
        params,
        env,
        confirm,
        timeout_minutes,
        artifacts,
        origin: forced_origin,
        project,
    })
}

fn trust_fingerprint(
    location: AutomationLocation,
    project_path: Option<&str>,
    def: &StoredDefinition,
) -> String {
    let payload = json!({
        "location": location.as_str(),
        "project": project_path.unwrap_or(""),
        "command": def.command,
        "cwd": def.cwd,
        "params": def.params,
        "env": def.env,
    });
    let bytes = serde_json::to_vec(&payload).unwrap_or_default();
    sha256_hex(&bytes)
}

struct LiveBuffer {
    bytes: Vec<u8>,
    total_written: u64,
}

impl LiveBuffer {
    fn new() -> Self {
        Self {
            bytes: Vec::new(),
            total_written: 0,
        }
    }

    fn append(&mut self, chunk: &[u8]) {
        if chunk.is_empty() {
            return;
        }
        self.total_written = self.total_written.saturating_add(chunk.len() as u64);
        if chunk.len() >= MAX_OUTPUT_BYTES {
            self.bytes.clear();
            self.bytes
                .extend_from_slice(&chunk[chunk.len() - MAX_OUTPUT_BYTES..]);
            return;
        }
        let overflow = (self.bytes.len() + chunk.len()).saturating_sub(MAX_OUTPUT_BYTES);
        if overflow > 0 {
            self.bytes.drain(0..overflow);
        }
        self.bytes.extend_from_slice(chunk);
    }

    fn start_offset(&self) -> u64 {
        self.total_written.saturating_sub(self.bytes.len() as u64)
    }

    fn slice_from(&self, offset: u64, finished: bool) -> (String, u64, bool) {
        let buf_start = self.start_offset();
        let mut truncated = false;
        let mut rel_start = if offset < buf_start {
            truncated = buf_start > 0;
            0usize
        } else {
            (offset - buf_start).min(self.bytes.len() as u64) as usize
        };

        if truncated && rel_start == 0 && !self.bytes.is_empty() {
            // When truncated at the head, skip partial UTF-8 continuation bytes (and snap to next newline if nearby).
            while rel_start < self.bytes.len() && (self.bytes[rel_start] & 0b1100_0000) == 0b1000_0000 {
                rel_start += 1;
            }
            if let Some(nl) = self.bytes[rel_start..]
                .iter()
                .take(256)
                .position(|&b| b == b'\n')
            {
                rel_start += nl + 1;
            }
        }

        let slice = &self.bytes[rel_start..];
        if slice.is_empty() {
            return (String::new(), buf_start + rel_start as u64, truncated);
        }

        let valid_len = if finished {
            slice.len()
        } else {
            utf8_complete_prefix_len(slice)
        };
        let text = String::from_utf8_lossy(&slice[..valid_len]).into_owned();
        let next = buf_start + (rel_start + valid_len) as u64;
        (text, next, truncated)
    }

    fn persisted_snapshot(&self) -> (Vec<u8>, u64) {
        let buf_start = self.start_offset();
        if buf_start == 0 {
            return (self.bytes.clone(), 0);
        }
        let mut start = 0usize;
        while start < self.bytes.len() && (self.bytes[start] & 0b1100_0000) == 0b1000_0000 {
            start += 1;
        }
        if let Some(nl) = self.bytes[start..].iter().take(256).position(|&b| b == b'\n') {
            start += nl + 1;
        }
        (self.bytes[start..].to_vec(), buf_start + start as u64)
    }
}

fn should_notify_watch_path(
    path: &Path,
    automations_roots: &[PathBuf],
    runs_dirs: &[PathBuf],
    trust_paths: &[PathBuf],
) -> bool {
    if trust_paths.iter().any(|t| path == t)
        || runs_dirs.iter().any(|r| path == r || path.starts_with(r))
    {
        return false;
    }
    let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    if automations_roots.iter().any(|root| path.starts_with(root)) {
        // Inside `<app-data>/automations`: ignore hidden/temp files such as `.project` and `.tmp-*`.
        return !file_name.starts_with('.');
    }
    // Inside watched project directories: react to `.helm` itself (for first-time creation)
    // and non-hidden definition files under `.helm/`.
    if file_name == ".helm" {
        return true;
    }
    let under_helm = path.components().any(|c| c.as_os_str() == ".helm");
    under_helm && !file_name.starts_with('.')
}

fn path_variants(path: PathBuf) -> Vec<PathBuf> {
    let mut out = vec![path.clone()];
    if let Ok(canon) = fs::canonicalize(&path) {
        if canon != path {
            out.push(canon);
        }
    }
    out
}

fn utf8_complete_prefix_len(bytes: &[u8]) -> usize {
    match std::str::from_utf8(bytes) {
        Ok(_) => bytes.len(),
        Err(err) => {
            if err.error_len().is_none() {
                // Incomplete multi-byte sequence right at the tail: wait for remaining bytes!
                err.valid_up_to()
            } else {
                // Invalid byte somewhere inside: avoid stalling; only hold back up to 3 trailing incomplete bytes.
                let tail_start = bytes.len().saturating_sub(3);
                for idx in (tail_start..bytes.len()).rev() {
                    let b = bytes[idx];
                    if (b & 0b1000_0000) == 0 {
                        return bytes.len();
                    }
                    if (b & 0b1100_0000) == 0b1100_0000 {
                        let expected = if b & 0b1111_1000 == 0b1111_0000 {
                            4
                        } else if b & 0b1111_0000 == 0b1110_0000 {
                            3
                        } else {
                            2
                        };
                        if bytes.len() - idx < expected {
                            return idx;
                        }
                        return bytes.len();
                    }
                }
                bytes.len()
            }
        }
    }
}

struct ActiveRun {
    automation_id: String,
    run: Mutex<AutomationRun>,
    buffer: Mutex<LiveBuffer>,
    pgid: i32,
    stop_tx: watch::Sender<bool>,
}

struct WatcherState {
    _watcher: RecommendedWatcher,
    watched_dirs: HashSet<PathBuf>,
}

pub struct Automations {
    app_data_dir: PathBuf,
    home_dir: PathBuf,
    trust_lock: Mutex<()>,
    runs_lock: Mutex<()>,
    active_runs: Mutex<HashMap<String, Arc<ActiveRun>>>,
    watcher: Mutex<Option<WatcherState>>,
    app_handle: Mutex<Option<AppHandle>>,
}

impl Automations {
    pub fn new(app_data_dir: PathBuf, home_dir: PathBuf) -> Self {
        let manager = Self {
            app_data_dir,
            home_dir,
            trust_lock: Mutex::new(()),
            runs_lock: Mutex::new(()),
            active_runs: Mutex::new(HashMap::new()),
            watcher: Mutex::new(None),
            app_handle: Mutex::new(None),
        };
        manager.recover_interrupted_runs();
        manager
    }

    pub fn attach_app(&self, app: AppHandle) {
        *self.app_handle.lock().unwrap() = Some(app.clone());
        let _ = fs::create_dir_all(self.automations_root().join("global"));
        let _ = fs::create_dir_all(self.automations_root().join("projects"));
        self.init_watcher(app);
    }

    fn automations_root(&self) -> PathBuf {
        self.app_data_dir.join("automations")
    }

    fn global_dir(&self) -> PathBuf {
        self.automations_root().join("global")
    }

    fn projects_dir(&self) -> PathBuf {
        self.automations_root().join("projects")
    }

    fn runs_dir(&self) -> PathBuf {
        self.automations_root().join("runs")
    }

    fn trust_path(&self) -> PathBuf {
        self.automations_root().join("trust.json")
    }

    fn init_watcher(&self, app: AppHandle) {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<()>();
        let automations_roots = path_variants(self.automations_root());
        let runs_dirs = path_variants(self.runs_dir());
        let trust_paths = path_variants(self.trust_path());
        let watcher_res = notify::recommended_watcher(move |res: notify::Result<Event>| {
            if let Ok(event) = res {
                if matches!(
                    event.kind,
                    EventKind::Create(_) | EventKind::Modify(_) | EventKind::Remove(_)
                ) {
                    let relevant = event.paths.iter().any(|p| {
                        should_notify_watch_path(p, &automations_roots, &runs_dirs, &trust_paths)
                    });
                    if relevant {
                        let _ = tx.send(());
                    }
                }
            }
        });
        let Ok(mut watcher) = watcher_res else {
            return;
        };
        let mut watched_dirs = HashSet::new();
        let root = self.automations_root();
        if watcher.watch(&root, RecursiveMode::Recursive).is_ok() {
            watched_dirs.insert(root);
        }
        *self.watcher.lock().unwrap() = Some(WatcherState {
            _watcher: watcher,
            watched_dirs,
        });

        tauri::async_runtime::spawn(async move {
            while rx.recv().await.is_some() {
                tokio::time::sleep(WATCH_DEBOUNCE).await;
                while rx.try_recv().is_ok() {}
                let _ = app.emit("automations-changed", ());
            }
        });
    }

    fn ensure_project_watched(&self, canonical_project: &Path) {
        let mut guard = self.watcher.lock().unwrap();
        let Some(state) = guard.as_mut() else {
            return;
        };
        if state.watched_dirs.len() >= MAX_WATCHED_PROJECTS * 2 {
            return;
        }
        let helm_dir = canonical_project.join(".helm");
        if helm_dir.is_dir() {
            if !state.watched_dirs.contains(&helm_dir)
                && state._watcher.watch(&helm_dir, RecursiveMode::Recursive).is_ok()
            {
                state.watched_dirs.insert(helm_dir);
            }
        } else {
            state.watched_dirs.remove(&helm_dir);
            if !state.watched_dirs.contains(canonical_project)
                && state
                    ._watcher
                    .watch(canonical_project, RecursiveMode::NonRecursive)
                    .is_ok()
            {
                state.watched_dirs.insert(canonical_project.to_path_buf());
            }
        }
    }

    fn emit_automations_changed(&self) {
        if let Some(app) = self.app_handle.lock().unwrap().as_ref() {
            let _ = app.emit("automations-changed", ());
        }
    }

    fn emit_run_updated(&self, run: &AutomationRun) {
        if let Some(app) = self.app_handle.lock().unwrap().as_ref() {
            let _ = app.emit("automation-run-updated", run);
        }
    }

    fn read_trust_map(&self) -> HashMap<String, String> {
        let _lock = self.trust_lock.lock().unwrap();
        fs::read(&self.trust_path())
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    fn record_trust(&self, canonical_file: &str, fingerprint: &str) -> Result<(), CommandError> {
        let _lock = self.trust_lock.lock().unwrap();
        let path = self.trust_path();
        let mut map: HashMap<String, String> = fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        map.insert(canonical_file.to_string(), fingerprint.to_string());
        let bytes = serde_json::to_vec_pretty(&map)
            .map_err(|e| CommandError::new("trust_io", e.to_string()))?;
        write_file_atomic(&path, &bytes, None)
            .map_err(|e| CommandError::new("trust_io", e.to_string()))
    }

    fn remove_trust(&self, canonical_file: &str) {
        let _lock = self.trust_lock.lock().unwrap();
        let path = self.trust_path();
        let Ok(bytes) = fs::read(&path) else {
            return;
        };
        let Ok(mut map) = serde_json::from_slice::<HashMap<String, String>>(&bytes) else {
            return;
        };
        if map.remove(canonical_file).is_some() {
            if let Ok(updated) = serde_json::to_vec_pretty(&map) {
                let _ = write_file_atomic(&path, &updated, None);
            }
        }
    }

    fn recover_interrupted_runs(&self) {
        let _lock = self.runs_lock.lock().unwrap();
        let Ok(entries) = fs::read_dir(self.runs_dir()) else {
            return;
        };
        let ended = now_ms();
        for entry in entries.flatten() {
            let index_path = entry.path().join("index.json");
            let Ok(bytes) = fs::read(&index_path) else {
                continue;
            };
            let Ok(mut runs) = serde_json::from_slice::<Vec<AutomationRun>>(&bytes) else {
                continue;
            };
            let mut dirty = false;
            for run in &mut runs {
                if run.status == RunStatus::Running {
                    run.status = RunStatus::Interrupted;
                    run.ended_at = Some(ended);
                    dirty = true;
                }
            }
            if dirty {
                if let Ok(out) = serde_json::to_vec_pretty(&runs) {
                    let _ = write_file_atomic(&index_path, &out, None);
                }
            }
        }
    }

    pub fn stop_all(&self) {
        let active: Vec<Arc<ActiveRun>> = self
            .active_runs
            .lock()
            .unwrap()
            .drain()
            .map(|(_, run)| run)
            .collect();
        if active.is_empty() {
            return;
        }
        let ended = now_ms();
        for item in active {
            let _ = item.stop_tx.send(true);
            if item.pgid > 0 {
                unsafe {
                    libc::killpg(item.pgid, libc::SIGTERM);
                    libc::killpg(item.pgid, libc::SIGKILL);
                }
            }
            let (output_bytes, base_offset) = item.buffer.lock().unwrap().persisted_snapshot();
            let mut run = item.run.lock().unwrap().clone();
            run.status = RunStatus::Interrupted;
            run.ended_at = Some(ended);
            run.output_start_offset = (base_offset > 0).then_some(base_offset);
            self.persist_finished_run(&run, &output_bytes);
        }
    }

    fn read_persisted_runs(&self, automation_id: &str) -> Vec<AutomationRun> {
        let _lock = self.runs_lock.lock().unwrap();
        let index_path = self.runs_dir().join(automation_id).join("index.json");
        fs::read(&index_path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    fn active_run_for_automation(&self, automation_id: &str) -> Option<AutomationRun> {
        let active = self.active_runs.lock().unwrap();
        active.values().find_map(|r| {
            if r.automation_id != automation_id {
                return None;
            }
            let snap = r.run.lock().unwrap().clone();
            (snap.status == RunStatus::Running).then_some(snap)
        })
    }

    fn last_run_for(&self, automation_id: &str) -> Option<AutomationRun> {
        if let Some(live) = self.active_run_for_automation(automation_id) {
            return Some(live);
        }
        self.read_persisted_runs(automation_id).into_iter().next()
    }

    fn record_started_run(&self, run: &AutomationRun) {
        let _lock = self.runs_lock.lock().unwrap();
        let dir = self.runs_dir().join(&run.automation_id);
        let _ = fs::create_dir_all(&dir);
        let index_path = dir.join("index.json");
        let mut runs: Vec<AutomationRun> = fs::read(&index_path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        runs.retain(|r| r.run_id != run.run_id);
        runs.insert(0, run.clone());
        while runs.len() > MAX_RUNS_PER_AUTOMATION {
            if let Some(evicted) = runs.pop() {
                let _ = fs::remove_file(dir.join(format!("{}.log", evicted.run_id)));
            }
        }
        if let Ok(bytes) = serde_json::to_vec_pretty(&runs) {
            let _ = write_file_atomic(&index_path, &bytes, None);
        }
    }

    fn persist_finished_run(&self, run: &AutomationRun, output_bytes: &[u8]) {
        let _lock = self.runs_lock.lock().unwrap();
        let dir = self.runs_dir().join(&run.automation_id);
        let _ = fs::create_dir_all(&dir);
        let log_path = dir.join(format!("{}.log", run.run_id));
        let _ = write_file_atomic(&log_path, output_bytes, None);

        let index_path = dir.join("index.json");
        let mut runs: Vec<AutomationRun> = fs::read(&index_path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        if let Some(slot) = runs.iter_mut().find(|r| r.run_id == run.run_id) {
            *slot = run.clone();
        } else {
            runs.insert(0, run.clone());
        }
        while runs.len() > MAX_RUNS_PER_AUTOMATION {
            if let Some(evicted) = runs.pop() {
                let _ = fs::remove_file(dir.join(format!("{}.log", evicted.run_id)));
            }
        }
        if let Ok(bytes) = serde_json::to_vec_pretty(&runs) {
            let _ = write_file_atomic(&index_path, &bytes, None);
        }
    }

    fn migrate_runs(&self, from_id: &str, to_id: &str) {
        if from_id == to_id {
            return;
        }
        let _lock = self.runs_lock.lock().unwrap();
        let from_dir = self.runs_dir().join(from_id);
        if !from_dir.is_dir() {
            return;
        }
        let to_dir = self.runs_dir().join(to_id);
        let _ = fs::create_dir_all(&to_dir);

        let from_index = from_dir.join("index.json");
        let mut migrated: Vec<AutomationRun> = fs::read(&from_index)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        for run in &mut migrated {
            run.automation_id = to_id.to_string();
            let src_log = from_dir.join(format!("{}.log", run.run_id));
            let dst_log = to_dir.join(format!("{}.log", run.run_id));
            if src_log.is_file() && !dst_log.exists() && fs::rename(&src_log, &dst_log).is_err() {
                let _ = fs::copy(&src_log, &dst_log);
            }
        }

        let to_index = to_dir.join("index.json");
        let mut existing: Vec<AutomationRun> = fs::read(&to_index)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        for run in migrated {
            if !existing.iter().any(|r| r.run_id == run.run_id) {
                existing.push(run);
            }
        }
        existing.sort_by(|a, b| b.started_at.cmp(&a.started_at));
        while existing.len() > MAX_RUNS_PER_AUTOMATION {
            if let Some(evicted) = existing.pop() {
                let _ = fs::remove_file(to_dir.join(format!("{}.log", evicted.run_id)));
            }
        }
        if let Ok(bytes) = serde_json::to_vec_pretty(&existing) {
            let _ = write_file_atomic(&to_index, &bytes, None);
        }
        let _ = fs::remove_dir_all(&from_dir);
    }

    pub fn discover_project_targets(&self, cwd: &str) -> Vec<AutomationProjectTarget> {
        let path = Path::new(cwd);
        let Ok(canonical) = fs::canonicalize(path) else {
            return Vec::new();
        };
        if !canonical.is_dir() {
            return Vec::new();
        }
        let root_str = canonical.to_string_lossy().into_owned();
        let root_name = canonical
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| root_str.clone());
        let mut targets = vec![AutomationProjectTarget {
            path: root_str.clone(),
            name: root_name,
            rel_path: ".".to_string(),
            is_workspace_root: true,
        }];
        let mut seen = HashSet::new();
        seen.insert(canonical.clone());

        if let Ok(repos) = discover_repositories(&canonical, Some(2)) {
            for repo in repos {
                let Ok(repo_canon) = fs::canonicalize(&repo.abs_path) else {
                    continue;
                };
                if seen.insert(repo_canon.clone()) {
                    targets.push(AutomationProjectTarget {
                        path: repo_canon.to_string_lossy().into_owned(),
                        name: repo.name,
                        rel_path: repo.rel_path,
                        is_workspace_root: false,
                    });
                }
            }
        }
        targets
    }

    fn expand_project_paths(&self, project_paths: &[String]) -> Vec<String> {
        let mut seen = HashSet::new();
        let mut ordered = Vec::new();
        for raw in project_paths {
            if raw.trim().is_empty() {
                continue;
            }
            for target in self.discover_project_targets(raw) {
                if seen.insert(target.path.clone()) {
                    self.ensure_project_watched(Path::new(&target.path));
                    ordered.push(target.path);
                }
            }
        }
        // Also discover any project-local folders already saved on disk whose project still exists,
        // if `project_paths` was empty or if a sub-project was saved directly by an agent.
        if let Ok(entries) = fs::read_dir(self.projects_dir()) {
            for entry in entries.flatten() {
                let marker = entry.path().join(".project");
                if let Ok(saved_proj) = fs::read_to_string(&marker) {
                    let trimmed = saved_proj.trim();
                    if !trimmed.is_empty() {
                        if let Ok(canon) = fs::canonicalize(trimmed) {
                            let s = canon.to_string_lossy().into_owned();
                            let belongs = project_paths.iter().any(|p| {
                                fs::canonicalize(p)
                                    .is_ok_and(|root| canon == root || canon.starts_with(&root))
                            });
                            if belongs && seen.insert(s.clone()) {
                                self.ensure_project_watched(&canon);
                                ordered.push(s);
                            }
                        }
                    }
                }
            }
        }
        ordered
    }

    fn parse_file(
        &self,
        file_path: &Path,
        slug: &str,
        location: AutomationLocation,
        project_path: Option<&str>,
        trust_map: &HashMap<String, String>,
    ) -> Automation {
        let canonical_file = fs::canonicalize(file_path)
            .unwrap_or_else(|_| file_path.to_path_buf())
            .to_string_lossy()
            .into_owned();
        let fallback_id = automation_id(location, project_path, slug);

        let raw_bytes = match fs::read(file_path) {
            Ok(b) => b,
            Err(err) => {
                return Automation {
                    id: fallback_id.clone(),
                    slug: slug.to_string(),
                    name: slug.to_string(),
                    description: String::new(),
                    command: String::new(),
                    cwd: ".".to_string(),
                    location,
                    project_path: project_path.map(str::to_string),
                    file: canonical_file,
                    params: Vec::new(),
                    env: BTreeMap::new(),
                    confirm: false,
                    timeout_minutes: None,
                    artifacts: Vec::new(),
                    resolved_artifacts: Vec::new(),
                    origin: AutomationOrigin::User,
                    trust: AutomationTrust::Untrusted,
                    error: Some(format!("无法读取文件：{err}")),
                    last_run: self.last_run_for(&fallback_id),
                };
            }
        };

        let raw_val: Value = match serde_json::from_slice(&raw_bytes) {
            Ok(v) => v,
            Err(err) => {
                return Automation {
                    id: fallback_id.clone(),
                    slug: slug.to_string(),
                    name: slug.to_string(),
                    description: String::new(),
                    command: String::new(),
                    cwd: ".".to_string(),
                    location,
                    project_path: project_path.map(str::to_string),
                    file: canonical_file,
                    params: Vec::new(),
                    env: BTreeMap::new(),
                    confirm: false,
                    timeout_minutes: None,
                    artifacts: Vec::new(),
                    resolved_artifacts: Vec::new(),
                    origin: AutomationOrigin::User,
                    trust: AutomationTrust::Untrusted,
                    error: Some(format!("JSON 解析失败：{err}")),
                    last_run: self.last_run_for(&fallback_id),
                };
            }
        };

        let file_origin = match raw_val.get("origin").and_then(Value::as_str) {
            Some("agent") => AutomationOrigin::Agent,
            _ => AutomationOrigin::User,
        };
        let effective_project = project_path.or_else(|| {
            if location == AutomationLocation::ProjectLocal {
                raw_val.get("project").and_then(Value::as_str)
            } else {
                None
            }
        });
        let id = automation_id(location, effective_project, slug);

        match validate_definition_value(&raw_val, location, file_origin, effective_project) {
            Ok(def) => {
                let fp = trust_fingerprint(location, effective_project, &def);
                let trust = match trust_map.get(&canonical_file) {
                    Some(recorded) if recorded == &fp => AutomationTrust::Trusted,
                    Some(_) => AutomationTrust::Changed,
                    None => AutomationTrust::Untrusted,
                };
                let resolved_artifacts = resolve_artifacts(
                    location,
                    effective_project,
                    &def.cwd,
                    &def.artifacts,
                    &self.home_dir,
                );
                Automation {
                    id: id.clone(),
                    slug: slug.to_string(),
                    name: def.name,
                    description: def.description,
                    command: def.command,
                    cwd: def.cwd,
                    location,
                    project_path: effective_project.map(str::to_string),
                    file: canonical_file,
                    params: def.params,
                    env: def.env,
                    confirm: def.confirm,
                    timeout_minutes: def.timeout_minutes,
                    artifacts: def.artifacts,
                    resolved_artifacts,
                    origin: def.origin,
                    trust,
                    error: None,
                    last_run: self.last_run_for(&id),
                }
            }
            Err(err) => Automation {
                id: id.clone(),
                slug: slug.to_string(),
                name: raw_val
                    .get("name")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or(slug)
                    .to_string(),
                description: raw_val
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                command: raw_val
                    .get("command")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                cwd: raw_val
                    .get("cwd")
                    .and_then(Value::as_str)
                    .unwrap_or(".")
                    .to_string(),
                location,
                project_path: effective_project.map(str::to_string),
                file: canonical_file,
                params: Vec::new(),
                env: BTreeMap::new(),
                confirm: false,
                timeout_minutes: None,
                artifacts: Vec::new(),
                resolved_artifacts: Vec::new(),
                origin: file_origin,
                trust: AutomationTrust::Untrusted,
                error: Some(err.message),
                last_run: self.last_run_for(&id),
            },
        }
    }

    fn scan_dir(
        &self,
        dir: &Path,
        location: AutomationLocation,
        project_path: Option<&str>,
        trust_map: &HashMap<String, String>,
        out: &mut Vec<Automation>,
    ) {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        let mut files: Vec<(String, PathBuf)> = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if file_name.starts_with('.') || !file_name.ends_with(".json") {
                continue;
            }
            if !path.is_file() {
                continue;
            }
            let slug = &file_name[..file_name.len() - 5];
            if !is_valid_slug(slug) {
                continue;
            }
            files.push((slug.to_string(), path));
        }
        files.sort_by(|a, b| a.0.cmp(&b.0));
        for (slug, path) in files {
            out.push(self.parse_file(&path, &slug, location, project_path, trust_map));
        }
    }

    pub fn list(&self, project_paths: &[String]) -> Vec<Automation> {
        let trust_map = self.read_trust_map();
        let expanded_projects = self.expand_project_paths(project_paths);
        let mut items = Vec::new();
        self.scan_dir(
            &self.global_dir(),
            AutomationLocation::Global,
            None,
            &trust_map,
            &mut items,
        );
        for proj in &expanded_projects {
            let hash = project_hash(proj);
            self.scan_dir(
                &self.projects_dir().join(hash),
                AutomationLocation::ProjectLocal,
                Some(proj),
                &trust_map,
                &mut items,
            );
            self.scan_dir(
                &Path::new(proj).join(".helm").join("automations"),
                AutomationLocation::ProjectShared,
                Some(proj),
                &trust_map,
                &mut items,
            );
        }
        items
    }

    /// Locates an automation by ID across global, all known `project-local` folders, and optional extra project roots.
    fn find_by_id(&self, id: &str, hint_projects: &[String]) -> Option<Automation> {
        let mut all_projects = hint_projects.to_vec();
        if let Ok(entries) = fs::read_dir(self.projects_dir()) {
            for entry in entries.flatten() {
                if let Ok(p) = fs::read_to_string(entry.path().join(".project")) {
                    let trimmed = p.trim();
                    if !trimmed.is_empty() {
                        all_projects.push(trimmed.to_string());
                    }
                }
                // Fallback: inspect `.json` files inside `projects/<hash>/` for `"project"` field
                if let Ok(files) = fs::read_dir(entry.path()) {
                    for f in files.flatten() {
                        if f.path().extension().and_then(|e| e.to_str()) == Some("json") {
                            if let Ok(bytes) = fs::read(f.path()) {
                                if let Ok(val) = serde_json::from_slice::<Value>(&bytes) {
                                    if let Some(proj) = val.get("project").and_then(Value::as_str) {
                                        all_projects.push(proj.to_string());
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        self.list(&all_projects).into_iter().find(|a| a.id == id)
    }

    pub fn save(
        &self,
        input: AutomationSaveInput,
        hint_projects: &[String],
    ) -> Result<Automation, CommandError> {
        let existing = input
            .id
            .as_deref()
            .and_then(|id| self.find_by_id(id, hint_projects));

        if let Some(ref prev) = existing {
            if self.active_run_for_automation(&prev.id).is_some() {
                return Err(CommandError::new(
                    "automation_running",
                    "该自动化脚本正在运行中",
                ));
            }
        }

        let canonical_project = match input.location {
            AutomationLocation::Global => None,
            AutomationLocation::ProjectLocal | AutomationLocation::ProjectShared => {
                let raw_proj = input
                    .project_path
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| existing.as_ref().and_then(|e| e.project_path.as_deref()))
                    .ok_or_else(|| {
                        CommandError::new("invalid_project", "项目不存在或无法访问：(未选择项目)")
                    })?;
                let canon = fs::canonicalize(raw_proj).map_err(|_| {
                    CommandError::new("invalid_project", format!("项目不存在或无法访问：{raw_proj}"))
                })?;
                if !canon.is_dir() {
                    return Err(CommandError::new(
                        "invalid_project",
                        format!("项目不存在或无法访问：{raw_proj}"),
                    ));
                }
                self.ensure_project_watched(&canon);
                Some(canon.to_string_lossy().into_owned())
            }
        };

        // Preserve `origin: agent` when editing an agent-created script, as specified in design 2.2.
        let origin = existing
            .as_ref()
            .map(|e| e.origin)
            .unwrap_or(AutomationOrigin::User);
        let def = validate_definition_value(
            &input.definition,
            input.location,
            origin,
            canonical_project.as_deref(),
        )?;

        let target_dir = match input.location {
            AutomationLocation::Global => self.global_dir(),
            AutomationLocation::ProjectLocal => self
                .projects_dir()
                .join(project_hash(canonical_project.as_deref().unwrap())),
            AutomationLocation::ProjectShared => Path::new(canonical_project.as_deref().unwrap())
                .join(".helm")
                .join("automations"),
        };

        let same_bucket = existing.as_ref().is_some_and(|e| {
            e.location == input.location && e.project_path == canonical_project
        });
        let slug = if let Some(explicit) = input.slug.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            if !is_valid_slug(explicit) {
                return Err(CommandError::new(
                    "invalid_slug",
                    format!("自动化标识无效：{explicit}"),
                ));
            }
            explicit.to_string()
        } else if same_bucket {
            existing.as_ref().unwrap().slug.clone()
        } else {
            derive_slug(&def.name, &target_dir)
        };

        let target_file = target_dir.join(format!("{slug}.json"));
        let mut json_bytes = serde_json::to_vec_pretty(&def)
            .map_err(|e| CommandError::new("save_io", e.to_string()))?;
        json_bytes.push(b'\n');
        let mode = if input.location == AutomationLocation::ProjectShared {
            Some(0o644)
        } else {
            Some(0o600)
        };
        write_file_atomic(&target_file, &json_bytes, mode)
            .map_err(|e| CommandError::new("save_io", e.to_string()))?;

        if input.location == AutomationLocation::ProjectLocal {
            if let Some(ref proj) = canonical_project {
                let _ = write_file_atomic(&target_dir.join(".project"), proj.as_bytes(), Some(0o600));
            }
        }
        if input.location == AutomationLocation::ProjectShared {
            if let Some(ref proj) = canonical_project {
                self.ensure_project_watched(Path::new(proj));
            }
        }

        // If the user moved the automation to another location/project/slug, remove the old file
        // and migrate its run history to the new automation ID so history is preserved without orphans.
        if let Some(prev) = existing {
            let new_id = automation_id(input.location, canonical_project.as_deref(), &slug);
            if prev.id != new_id {
                self.migrate_runs(&prev.id, &new_id);
            }
            let new_canon = fs::canonicalize(&target_file).unwrap_or_else(|_| target_file.clone());
            if Path::new(&prev.file) != new_canon {
                let _ = fs::remove_file(&prev.file);
                self.remove_trust(&prev.file);
            }
        }

        let canonical_file = fs::canonicalize(&target_file)
            .unwrap_or_else(|_| target_file.clone())
            .to_string_lossy()
            .into_owned();
        let fp = trust_fingerprint(input.location, canonical_project.as_deref(), &def);
        // Scripts manually saved inside Helm UI are automatically trusted (design Section 6).
        self.record_trust(&canonical_file, &fp)?;

        let trust_map = self.read_trust_map();
        let saved = self.parse_file(
            &target_file,
            &slug,
            input.location,
            canonical_project.as_deref(),
            &trust_map,
        );
        self.emit_automations_changed();
        Ok(saved)
    }

    pub fn delete(&self, id: &str, hint_projects: &[String]) -> Result<(), CommandError> {
        let item = self
            .find_by_id(id, hint_projects)
            .ok_or_else(|| CommandError::new("not_found", "未找到指定的自动化脚本"))?;
        if self.active_run_for_automation(&item.id).is_some() {
            return Err(CommandError::new(
                "automation_running",
                "该自动化脚本正在运行中",
            ));
        }
        if let Err(err) = fs::remove_file(&item.file) {
            if err.kind() != std::io::ErrorKind::NotFound {
                return Err(CommandError::new("delete_io", err.to_string()));
            }
        }
        self.remove_trust(&item.file);
        let _ = fs::remove_dir_all(self.runs_dir().join(&item.id));
        self.emit_automations_changed();
        Ok(())
    }

    pub fn trust(&self, id: &str, hint_projects: &[String]) -> Result<Automation, CommandError> {
        let item = self
            .find_by_id(id, hint_projects)
            .ok_or_else(|| CommandError::new("not_found", "未找到指定的自动化脚本"))?;
        if item.error.is_some() {
            return Err(CommandError::new(
                "invalid_definition",
                "自动化定义文件无法读取，请先修复后再运行",
            ));
        }
        let raw_bytes = fs::read(&item.file)
            .map_err(|e| CommandError::new("trust_io", e.to_string()))?;
        let raw_val: Value = serde_json::from_slice(&raw_bytes)
            .map_err(|_| CommandError::new("invalid_definition", "自动化定义文件无法读取，请先修复后再运行"))?;
        let def = validate_definition_value(
            &raw_val,
            item.location,
            item.origin,
            item.project_path.as_deref(),
        )?;
        let fp = trust_fingerprint(item.location, item.project_path.as_deref(), &def);
        self.record_trust(&item.file, &fp)?;
        let trust_map = self.read_trust_map();
        let updated = self.parse_file(
            Path::new(&item.file),
            &item.slug,
            item.location,
            item.project_path.as_deref(),
            &trust_map,
        );
        self.emit_automations_changed();
        Ok(updated)
    }

    pub fn runs(&self, id: &str) -> Vec<AutomationRun> {
        let mut list = self.read_persisted_runs(id);
        if let Some(live) = self.active_run_for_automation(id) {
            if let Some(slot) = list.iter_mut().find(|r| r.run_id == live.run_id) {
                *slot = live;
            } else {
                list.insert(0, live);
            }
        }
        list
    }

    pub fn run_output(
        &self,
        run_id: &str,
        offset: u64,
    ) -> Result<AutomationRunOutputChunk, CommandError> {
        if let Some(active) = self.active_runs.lock().unwrap().get(run_id).cloned() {
            let run = active.run.lock().unwrap().clone();
            let finished = run.status != RunStatus::Running;
            let (data, next_offset, truncated) =
                active.buffer.lock().unwrap().slice_from(offset, finished);
            return Ok(AutomationRunOutputChunk {
                data,
                next_offset,
                truncated,
                run,
            });
        }

        // Lookup persisted run across runs/<automation_id>/index.json
        let found = {
            let _lock = self.runs_lock.lock().unwrap();
            let mut hit: Option<(AutomationRun, PathBuf)> = None;
            if let Ok(entries) = fs::read_dir(self.runs_dir()) {
                for entry in entries.flatten() {
                    let dir = entry.path();
                    let Ok(bytes) = fs::read(dir.join("index.json")) else {
                        continue;
                    };
                    let Ok(runs) = serde_json::from_slice::<Vec<AutomationRun>>(&bytes) else {
                        continue;
                    };
                    if let Some(run) = runs.into_iter().find(|r| r.run_id == run_id) {
                        hit = Some((run, dir.join(format!("{run_id}.log"))));
                        break;
                    }
                }
            }
            hit
        };

        let Some((run, log_path)) = found else {
            return Err(CommandError::new("run_not_found", "未找到对应的运行记录"));
        };
        let bytes = fs::read(&log_path).unwrap_or_default();
        let base_offset = run.output_start_offset.unwrap_or(0);
        let end_offset = base_offset.saturating_add(bytes.len() as u64);
        let truncated = base_offset > 0 && offset < base_offset;
        if offset >= end_offset {
            return Ok(AutomationRunOutputChunk {
                data: String::new(),
                next_offset: end_offset,
                truncated: false,
                run,
            });
        }
        let rel_start = if offset < base_offset {
            0usize
        } else {
            (offset - base_offset) as usize
        };
        let data = String::from_utf8_lossy(&bytes[rel_start..]).into_owned();
        Ok(AutomationRunOutputChunk {
            data,
            next_offset: end_offset,
            truncated,
            run,
        })
    }

    pub async fn start_run(
        self: &Arc<Self>,
        id: &str,
        supplied_params: HashMap<String, String>,
        hint_projects: &[String],
        base_env: &HashMap<String, String>,
        login_env: Option<&HashMap<String, String>>,
    ) -> Result<AutomationRun, CommandError> {
        let item = self
            .find_by_id(id, hint_projects)
            .ok_or_else(|| CommandError::new("not_found", "未找到指定的自动化脚本"))?;
        if item.error.is_some() {
            return Err(CommandError::new(
                "invalid_definition",
                "自动化定义文件无法读取，请先修复后再运行",
            ));
        }
        if item.trust != AutomationTrust::Trusted {
            return Err(CommandError::new(
                "untrusted_automation",
                "请先审阅并信任该自动化脚本后再运行",
            ));
        }
        if self.active_run_for_automation(&item.id).is_some() {
            return Err(CommandError::new(
                "automation_running",
                "该自动化脚本正在运行中",
            ));
        }

        let exec_cwd = resolve_execution_cwd(
            item.location,
            item.project_path.as_deref(),
            &item.cwd,
            &self.home_dir,
        )?;
        if !exec_cwd.is_dir() {
            return Err(CommandError::new(
                "invalid_cwd",
                format!("工作目录不存在：{}", exec_cwd.display()),
            ));
        }

        // Build clean user login environment (never Guard proxy env).
        let mut child_env = harness::user_env(base_env, login_env);
        child_env.remove("CLAUDE_HELM_CLI");
        child_env.remove(crate::external_subagent::SOCKET_ENV);
        child_env.remove(crate::external_subagent::TOKEN_ENV);
        child_env.retain(|k, _| !k.to_ascii_uppercase().starts_with("HELM_PARAM_"));

        child_env
            .entry("TERM".to_string())
            .or_insert_with(|| "xterm-256color".to_string());
        child_env
            .entry("COLORTERM".to_string())
            .or_insert_with(|| "truecolor".to_string());
        child_env
            .entry("CLICOLOR_FORCE".to_string())
            .or_insert_with(|| "1".to_string());
        child_env
            .entry("FORCE_COLOR".to_string())
            .or_insert_with(|| "1".to_string());
        child_env
            .entry("CARGO_TERM_COLOR".to_string())
            .or_insert_with(|| "always".to_string());

        for (k, v) in &item.env {
            child_env.insert(k.clone(), v.clone());
        }

        let mut resolved_params = BTreeMap::new();
        for param in &item.params {
            let env_name = format!("HELM_PARAM_{}", param.key);
            let provided = supplied_params.get(&param.key).map(String::as_str);
            match param.param_type {
                ParamType::Boolean => {
                    let enabled = match provided {
                        Some(v) => matches!(v, "1" | "true" | "TRUE" | "yes"),
                        None => param.default.as_ref().and_then(Value::as_bool).unwrap_or(false),
                    };
                    if enabled {
                        child_env.insert(env_name, "1".to_string());
                        resolved_params.insert(param.key.clone(), "1".to_string());
                    } else {
                        child_env.remove(&env_name);
                        resolved_params.insert(param.key.clone(), String::new());
                    }
                }
                ParamType::Select => {
                    let default_str = param
                        .default
                        .as_ref()
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let val = provided.unwrap_or(default_str);
                    if param.required == Some(true) && val.trim().is_empty() {
                        return Err(CommandError::new(
                            "missing_param",
                            format!("必填参数 {} 不能为空", param.label),
                        ));
                    }
                    if !val.is_empty() {
                        if let Some(ref opts) = param.options {
                            if !opts.iter().any(|o| o == val) {
                                return Err(CommandError::new(
                                    "invalid_param_value",
                                    format!("参数 {} 的值不在可选范围内", param.label),
                                ));
                            }
                        }
                    }
                    if val.contains('\0') {
                        return Err(CommandError::new(
                            "invalid_param_value",
                            format!("参数名称无效：{}", param.key),
                        ));
                    }
                    child_env.insert(env_name, val.to_string());
                    resolved_params.insert(param.key.clone(), val.to_string());
                }
                ParamType::Text => {
                    let default_str = param
                        .default
                        .as_ref()
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let val = provided.unwrap_or(default_str);
                    if param.required == Some(true) && val.trim().is_empty() {
                        return Err(CommandError::new(
                            "missing_param",
                            format!("必填参数 {} 不能为空", param.label),
                        ));
                    }
                    if val.contains('\0') {
                        return Err(CommandError::new(
                            "invalid_param_value",
                            format!("参数名称无效：{}", param.key),
                        ));
                    }
                    child_env.insert(env_name, val.to_string());
                    resolved_params.insert(param.key.clone(), val.to_string());
                }
            }
        }

        let shell = child_env
            .get("SHELL")
            .cloned()
            .filter(|s| Path::new(s).is_absolute())
            .unwrap_or_else(|| "/bin/zsh".to_string());

        let mut cmd = Command::new(&shell);
        if login_env.is_some() {
            // `child_env` already holds the interactive login shell environment (including `~/.zshrc` PATH order).
            // Passing `-l` on macOS runs `/etc/zprofile` (`path_helper -s`) without `~/.zshrc`, pushing custom PATH entries behind `/usr/bin`.
            cmd.args(["-c", &item.command]);
        } else {
            cmd.args(["-l", "-c", &item.command]);
        }
        cmd.current_dir(&exec_cwd)
            .env_clear()
            .envs(&child_env)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        unsafe {
            cmd.pre_exec(|| {
                if libc::setpgid(0, 0) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| CommandError::new("spawn_failed", format!("无法启动自动化脚本：{e}")))?;
        let pid = child.id().unwrap_or(0) as i32;
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        let run_id = crate::history::new_uuid_v4();
        let run = AutomationRun {
            run_id: run_id.clone(),
            automation_id: item.id.clone(),
            status: RunStatus::Running,
            started_at: now_ms(),
            ended_at: None,
            exit_code: None,
            params: resolved_params,
            output_start_offset: None,
        };

        let (stop_tx, stop_rx) = watch::channel(false);
        let active = Arc::new(ActiveRun {
            automation_id: item.id.clone(),
            run: Mutex::new(run.clone()),
            buffer: Mutex::new(LiveBuffer::new()),
            pgid: pid,
            stop_tx,
        });

        {
            let mut map = self.active_runs.lock().unwrap();
            if map.values().any(|r| r.automation_id == item.id) {
                if pid > 0 {
                    unsafe {
                        libc::killpg(pid, libc::SIGKILL);
                    }
                }
                return Err(CommandError::new(
                    "automation_running",
                    "该自动化脚本正在运行中",
                ));
            }
            map.insert(run_id.clone(), active.clone());
        }

        self.record_started_run(&run);
        self.emit_run_updated(&run);

        let timeout_mins = item.timeout_minutes.unwrap_or(DEFAULT_TIMEOUT_MINUTES);
        let timeout_dur = Duration::from_secs(timeout_mins as u64 * 60);
        let manager = Arc::clone(self);

        tauri::async_runtime::spawn(async move {
            let (chunk_tx, mut chunk_rx) = tokio::sync::mpsc::channel::<Vec<u8>>(128);
            let out_task = tokio::spawn({
                let tx = chunk_tx.clone();
                async move {
                    if let Some(mut reader) = stdout {
                        let mut buf = [0u8; 8192];
                        while let Ok(n) = reader.read(&mut buf).await {
                            if n == 0 || tx.send(buf[..n].to_vec()).await.is_err() {
                                break;
                            }
                        }
                    }
                }
            });
            let err_task = tokio::spawn({
                let tx = chunk_tx;
                async move {
                    if let Some(mut reader) = stderr {
                        let mut buf = [0u8; 8192];
                        while let Ok(n) = reader.read(&mut buf).await {
                            if n == 0 || tx.send(buf[..n].to_vec()).await.is_err() {
                                break;
                            }
                        }
                    }
                }
            });

            let drain_active = active.clone();
            let drain_manager = manager.clone();
            let drain_task = tokio::spawn(async move {
                let mut last_emit = Instant::now() - EMIT_THROTTLE;
                while let Some(chunk) = chunk_rx.recv().await {
                    drain_active.buffer.lock().unwrap().append(&chunk);
                    if last_emit.elapsed() >= EMIT_THROTTLE {
                        last_emit = Instant::now();
                        let snapshot = drain_active.run.lock().unwrap().clone();
                        drain_manager.emit_run_updated(&snapshot);
                    }
                }
            });

            #[derive(Clone, Copy, PartialEq, Eq)]
            enum TermReason {
                Exited,
                Stopped,
                TimedOut,
            }

            let mut stop_watch = stop_rx;
            let sleep_timeout = tokio::time::sleep(timeout_dur);
            tokio::pin!(sleep_timeout);

            let (reason, mut exit_status) = tokio::select! {
                res = child.wait() => (TermReason::Exited, res.ok()),
                _ = stop_watch.changed() => (TermReason::Stopped, None),
                _ = &mut sleep_timeout => (TermReason::TimedOut, None),
            };

            if reason != TermReason::Exited {
                if pid > 0 {
                    unsafe {
                        libc::killpg(pid, libc::SIGTERM);
                    }
                }
                match tokio::time::timeout(STOP_GRACE, child.wait()).await {
                    Ok(res) => {
                        exit_status = res.ok();
                    }
                    Err(_) => {
                        if pid > 0 {
                            unsafe {
                                libc::killpg(pid, libc::SIGKILL);
                            }
                        }
                        exit_status = child.wait().await.ok();
                    }
                }
            }

            let out_abort = out_task.abort_handle();
            let err_abort = err_task.abort_handle();
            let drain_abort = drain_task.abort_handle();
            if tokio::time::timeout(Duration::from_millis(250), async {
                let _ = out_task.await;
                let _ = err_task.await;
            })
            .await
            .is_err()
            {
                out_abort.abort();
                err_abort.abort();
            }
            if tokio::time::timeout(Duration::from_millis(250), drain_task)
                .await
                .is_err()
            {
                drain_abort.abort();
            }

            let code = exit_status.and_then(|s| s.code());
            let final_status = match reason {
                TermReason::Stopped => RunStatus::Stopped,
                TermReason::TimedOut => RunStatus::Timeout,
                TermReason::Exited => {
                    if exit_status.is_some_and(|s| s.success()) {
                        RunStatus::Succeeded
                    } else {
                        RunStatus::Failed
                    }
                }
            };

            let (persisted_bytes, base_offset) =
                active.buffer.lock().unwrap().persisted_snapshot();
            let final_run = {
                let mut snap = active.run.lock().unwrap().clone();
                snap.status = final_status;
                snap.ended_at = Some(now_ms());
                snap.exit_code = code;
                snap.output_start_offset = (base_offset > 0).then_some(base_offset);
                snap
            };
            // Persist finished state and log BEFORE removing from active_runs or exposing terminal status
            // so callers observing completion can immediately read persisted logs, edit, delete, or re-run.
            manager.persist_finished_run(&final_run, &persisted_bytes);
            manager.active_runs.lock().unwrap().remove(&run_id);
            *active.run.lock().unwrap() = final_run.clone();
            manager.emit_run_updated(&final_run);
            manager.emit_automations_changed();
        });

        Ok(run)
    }

    pub fn stop_run(&self, run_id: &str) -> Result<(), CommandError> {
        let active = self
            .active_runs
            .lock()
            .unwrap()
            .get(run_id)
            .cloned()
            .ok_or_else(|| CommandError::new("run_not_found", "未找到对应的运行记录"))?;
        let _ = active.stop_tx.send(true);
        Ok(())
    }

    pub fn reveal_path(&self, raw_path: &str) -> Result<(), CommandError> {
        let trimmed = raw_path.trim();
        if trimmed.is_empty() || trimmed.contains('\0') {
            return Err(CommandError::new(
                "invalid_path",
                format!("路径不存在或无法访问：{raw_path}"),
            ));
        }
        let expanded = expand_tilde(trimmed, &self.home_dir);
        if !expanded.is_absolute() {
            return Err(CommandError::new(
                "invalid_path",
                format!("路径不存在或无法访问：{raw_path}"),
            ));
        }
        let canonical = fs::canonicalize(&expanded).map_err(|_| {
            CommandError::new("invalid_path", format!("路径不存在或无法访问：{raw_path}"))
        })?;
        #[cfg(target_os = "macos")]
        {
            let status = std::process::Command::new("open")
                .arg("-R")
                .arg(&canonical)
                .status()
                .map_err(|_| CommandError::new("reveal_failed", "无法在 Finder 中显示该路径"))?;
            if !status.success() {
                return Err(CommandError::new("reveal_failed", "无法在 Finder 中显示该路径"));
            }
            Ok(())
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = canonical;
            Err(CommandError::new("reveal_failed", "无法在 Finder 中显示该路径"))
        }
    }
}

async fn resolve_user_login_env(state: &AppState) -> Option<HashMap<String, String>> {
    let shell = state
        .base_env
        .get("SHELL")
        .map(String::as_str)
        .unwrap_or("/bin/zsh");
    state
        .login_env
        .get_or_init(|| harness::read_login_env(shell))
        .await
        .clone()
}

#[tauri::command]
pub async fn automations_list(
    automations: State<'_, Arc<Automations>>,
    project_paths: Vec<String>,
) -> Result<Vec<Automation>, CommandError> {
    let mgr = Arc::clone(&automations);
    tokio::task::spawn_blocking(move || mgr.list(&project_paths))
        .await
        .map_err(|e| CommandError::new("automations_io", e.to_string()))
}

#[tauri::command]
pub async fn automations_project_targets(
    automations: State<'_, Arc<Automations>>,
    cwd: String,
) -> Result<Vec<AutomationProjectTarget>, CommandError> {
    let mgr = Arc::clone(&automations);
    tokio::task::spawn_blocking(move || mgr.discover_project_targets(&cwd))
        .await
        .map_err(|e| CommandError::new("automations_io", e.to_string()))
}

#[tauri::command]
pub async fn automation_save(
    automations: State<'_, Arc<Automations>>,
    input: AutomationSaveInput,
    project_paths: Option<Vec<String>>,
) -> Result<Automation, CommandError> {
    let mgr = Arc::clone(&automations);
    let hints = project_paths.unwrap_or_default();
    tokio::task::spawn_blocking(move || mgr.save(input, &hints))
        .await
        .map_err(|e| CommandError::new("automations_io", e.to_string()))?
}

#[tauri::command]
pub async fn automation_delete(
    automations: State<'_, Arc<Automations>>,
    id: String,
    project_paths: Option<Vec<String>>,
) -> Result<(), CommandError> {
    let mgr = Arc::clone(&automations);
    let hints = project_paths.unwrap_or_default();
    tokio::task::spawn_blocking(move || mgr.delete(&id, &hints))
        .await
        .map_err(|e| CommandError::new("automations_io", e.to_string()))?
}

#[tauri::command]
pub async fn automation_trust(
    automations: State<'_, Arc<Automations>>,
    id: String,
    project_paths: Option<Vec<String>>,
) -> Result<Automation, CommandError> {
    let mgr = Arc::clone(&automations);
    let hints = project_paths.unwrap_or_default();
    tokio::task::spawn_blocking(move || mgr.trust(&id, &hints))
        .await
        .map_err(|e| CommandError::new("automations_io", e.to_string()))?
}

#[tauri::command]
pub async fn automation_run(
    automations: State<'_, Arc<Automations>>,
    app_state: State<'_, AppState>,
    id: String,
    params: HashMap<String, String>,
    project_paths: Option<Vec<String>>,
) -> Result<AutomationRun, CommandError> {
    let login_env = resolve_user_login_env(&app_state).await;
    let hints = project_paths.unwrap_or_default();
    automations
        .start_run(&id, params, &hints, &app_state.base_env, login_env.as_ref())
        .await
}

#[tauri::command]
pub async fn automation_stop(
    automations: State<'_, Arc<Automations>>,
    run_id: String,
) -> Result<(), CommandError> {
    automations.stop_run(&run_id)
}

#[tauri::command]
pub async fn automation_runs(
    automations: State<'_, Arc<Automations>>,
    id: String,
) -> Result<Vec<AutomationRun>, CommandError> {
    let mgr = Arc::clone(&automations);
    tokio::task::spawn_blocking(move || mgr.runs(&id))
        .await
        .map_err(|e| CommandError::new("automations_io", e.to_string()))
}

#[tauri::command]
pub async fn automation_run_output(
    automations: State<'_, Arc<Automations>>,
    run_id: String,
    offset: u64,
) -> Result<AutomationRunOutputChunk, CommandError> {
    let mgr = Arc::clone(&automations);
    tokio::task::spawn_blocking(move || mgr.run_output(&run_id, offset))
        .await
        .map_err(|e| CommandError::new("automations_io", e.to_string()))?
}

#[tauri::command]
pub async fn reveal_path(
    automations: State<'_, Arc<Automations>>,
    path: String,
) -> Result<(), CommandError> {
    let mgr = Arc::clone(&automations);
    tokio::task::spawn_blocking(move || mgr.reveal_path(&path))
        .await
        .map_err(|e| CommandError::new("reveal_io", e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git_ops::tests::{init_repo, TempDir};

    fn test_manager() -> (TempDir, Arc<Automations>) {
        let root = TempDir::new("helm-automations");
        let app_data = root.path.join("app-data");
        let home = root.path.join("home");
        fs::create_dir_all(&app_data).unwrap();
        fs::create_dir_all(&home).unwrap();
        let mgr = Arc::new(Automations::new(app_data, home));
        (root, mgr)
    }

    #[test]
    fn saves_validates_rejects_secret_env_and_tracks_trust_changes() {
        let (root, mgr) = test_manager();
        let project = root.path.join("repo");
        init_repo(&project);
        let proj_str = fs::canonicalize(&project).unwrap().to_string_lossy().into_owned();

        // Secret env keys must be rejected.
        let bad = mgr.save(
            AutomationSaveInput {
                id: None,
                slug: None,
                location: AutomationLocation::ProjectLocal,
                project_path: Some(proj_str.clone()),
                definition: json!({
                    "name": "Deploy",
                    "command": "echo hi",
                    "env": { "API_TOKEN": "secret-val" }
                }),
            },
            &[],
        );
        assert!(bad.is_err());
        assert!(bad.unwrap_err().message.contains("密钥"));

        // Path traversal in project cwd must be rejected.
        let escape = mgr.save(
            AutomationSaveInput {
                id: None,
                slug: None,
                location: AutomationLocation::ProjectLocal,
                project_path: Some(proj_str.clone()),
                definition: json!({
                    "name": "Escape",
                    "command": "pwd",
                    "cwd": "../outside"
                }),
            },
            &[],
        );
        assert!(escape.is_err());

        // Manual save in Helm UI is automatically trusted.
        let saved = mgr
            .save(
                AutomationSaveInput {
                    id: None,
                    slug: Some("build-app".into()),
                    location: AutomationLocation::ProjectShared,
                    project_path: Some(proj_str.clone()),
                    definition: json!({
                        "schema": 1,
                        "name": "打包应用",
                        "description": "Typecheck and build",
                        "command": "echo build",
                        "cwd": ".",
                        "params": [
                            { "key": "SKIP_TESTS", "label": "跳过测试", "type": "boolean", "default": false }
                        ],
                        "confirm": false,
                        "timeoutMinutes": 30,
                        "artifacts": ["dist/App.app"]
                    }),
                },
                &[],
            )
            .unwrap();
        assert_eq!(saved.trust, AutomationTrust::Trusted);
        assert_eq!(saved.origin, AutomationOrigin::User);
        // Project-shared JSON must NEVER leak machine-local project path.
        let shared_raw = fs::read_to_string(&saved.file).unwrap();
        assert!(!shared_raw.contains(&proj_str));

        // External edit flips trust from Trusted -> Changed.
        let modified = shared_raw.replace("echo build", "echo modified");
        fs::write(&saved.file, modified).unwrap();
        let reloaded = mgr.list(std::slice::from_ref(&proj_str));
        let item = reloaded.iter().find(|a| a.id == saved.id).unwrap();
        assert_eq!(item.trust, AutomationTrust::Changed);

        // Trusting again marks it Trusted.
        let trusted = mgr.trust(&saved.id, std::slice::from_ref(&proj_str)).unwrap();
        assert_eq!(trusted.trust, AutomationTrust::Trusted);
    }

    #[test]
    fn discovers_multi_repo_workspace_automations_and_broken_files() {
        let (root, mgr) = test_manager();
        let workspace = root.path.join("multi-ws");
        let sub_a = workspace.join("packages/alpha");
        let sub_b = workspace.join("packages/beta");
        init_repo(&sub_a);
        init_repo(&sub_b);

        let sub_a_canon = fs::canonicalize(&sub_a).unwrap().to_string_lossy().into_owned();
        let ws_canon = fs::canonicalize(&workspace).unwrap().to_string_lossy().into_owned();

        let targets = mgr.discover_project_targets(&ws_canon);
        assert_eq!(targets.len(), 3);

        // Agent creates a shared script in sub_a directly on disk -> Untrusted + Agent origin.
        let shared_dir = sub_a.join(".helm/automations");
        fs::create_dir_all(&shared_dir).unwrap();
        fs::write(
            shared_dir.join("check.json"),
            serde_json::to_vec_pretty(&json!({
                "schema": 1,
                "name": "Alpha Check",
                "command": "echo alpha",
                "origin": "agent"
            }))
            .unwrap(),
        )
        .unwrap();
        // Malformed file surfaces as error card rather than crashing list.
        fs::write(shared_dir.join("broken.json"), b"{ invalid json").unwrap();

        let listed = mgr.list(std::slice::from_ref(&ws_canon));
        assert_eq!(listed.len(), 2);
        let check = listed.iter().find(|a| a.slug == "check").unwrap();
        assert_eq!(check.project_path.as_deref(), Some(sub_a_canon.as_str()));
        assert_eq!(check.origin, AutomationOrigin::Agent);
        assert_eq!(check.trust, AutomationTrust::Untrusted);

        let broken = listed.iter().find(|a| a.slug == "broken").unwrap();
        assert!(broken.error.is_some());
    }

    #[tokio::test]
    async fn enforces_trust_passes_env_params_streams_utf8_and_stops_process_group() {
        let (root, mgr) = test_manager();
        let project = root.path.join("repo");
        init_repo(&project);
        let proj_str = fs::canonicalize(&project).unwrap().to_string_lossy().into_owned();

        // Untrusted agent script cannot be executed before trust.
        let shared_dir = project.join(".helm/automations");
        fs::create_dir_all(&shared_dir).unwrap();
        fs::write(
            shared_dir.join("agent-pack.json"),
            serde_json::to_vec_pretty(&json!({
                "schema": 1,
                "name": "打包测试",
                "command": "printf 'skip=%s target=%s 中文输出\\n' \"${HELM_PARAM_SKIP_TESTS:-0}\" \"${HELM_PARAM_TARGET:-none}\"",
                "params": [
                    { "key": "SKIP_TESTS", "label": "跳过测试", "type": "boolean", "default": false },
                    { "key": "TARGET", "label": "目标", "type": "select", "options": ["debug", "release"], "required": true }
                ],
                "origin": "agent"
            }))
            .unwrap(),
        )
        .unwrap();

        let item = mgr.list(std::slice::from_ref(&proj_str)).pop().unwrap();
        let base_env = HashMap::from([
            ("SHELL".to_string(), "/bin/zsh".to_string()),
            ("PATH".to_string(), "/usr/bin:/bin".to_string()),
        ]);
        let untrusted_err = mgr
            .start_run(
                &item.id,
                HashMap::from([("TARGET".into(), "release".into())]),
                std::slice::from_ref(&proj_str),
                &base_env,
                None,
            )
            .await;
        assert!(untrusted_err.is_err());

        mgr.trust(&item.id, std::slice::from_ref(&proj_str)).unwrap();

        // Missing required param is rejected.
        assert!(mgr
            .start_run(&item.id, HashMap::new(), std::slice::from_ref(&proj_str), &base_env, None)
            .await
            .is_err());

        let run = mgr
            .start_run(
                &item.id,
                HashMap::from([
                    ("SKIP_TESTS".into(), "1".into()),
                    ("TARGET".into(), "release".into()),
                ]),
                std::slice::from_ref(&proj_str),
                &base_env,
                None,
            )
            .await
            .unwrap();

        let final_chunk = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let chunk = mgr.run_output(&run.run_id, 0).unwrap();
                if chunk.run.status != RunStatus::Running {
                    return chunk;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();

        assert_eq!(final_chunk.run.status, RunStatus::Succeeded);
        assert_eq!(final_chunk.data, "skip=1 target=release 中文输出\n");

        // Verify stopping a long-running child process group terminates children cleanly.
        let sleeper = mgr
            .save(
                AutomationSaveInput {
                    id: None,
                    slug: Some("long-job".into()),
                    location: AutomationLocation::ProjectLocal,
                    project_path: Some(proj_str.clone()),
                    definition: json!({
                        "name": "Long Job",
                        "command": "/bin/sh -c 'echo started; sleep 30'"
                    }),
                },
                &[],
            )
            .unwrap();
        let live = mgr
            .start_run(&sleeper.id, HashMap::new(), std::slice::from_ref(&proj_str), &base_env, None)
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let chunk = mgr.run_output(&live.run_id, 0).unwrap();
                if chunk.data.contains("started") {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();

        mgr.stop_run(&live.run_id).unwrap();
        let stopped = tokio::time::timeout(Duration::from_secs(6), async {
            loop {
                let chunk = mgr.run_output(&live.run_id, 0).unwrap();
                if chunk.run.status != RunStatus::Running {
                    return chunk.run;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(stopped.status, RunStatus::Stopped);
    }

    #[test]
    fn skill_cli_script_matches_backend_id_and_schema() {
        let (root, mgr) = test_manager();
        let project = root.path.join("repo");
        init_repo(&project);
        let proj_str = fs::canonicalize(&project).unwrap().to_string_lossy().into_owned();
        let app_data_str = root.path.join("app-data").to_string_lossy().into_owned();

        let script = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../skills/helm-automation/scripts/helm-automation.mjs");
        let mut child = std::process::Command::new("node")
            .arg(&script)
            .args([
                "save",
                "--location",
                "project-local",
                "--project",
                &proj_str,
                "--slug",
                "pack-helm",
                "--app-data-dir",
                &app_data_str,
                "--stdin",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        {
            use std::io::Write;
            let stdin = child.stdin.as_mut().unwrap();
            stdin
                .write_all(
                    br#"{"schema":1,"name":"Pack App","description":"Build bundle","command":"pnpm build","artifacts":["dist/App.app"]}"#,
                )
                .unwrap();
        }
        let out = child.wait_with_output().unwrap();
        assert!(
            out.status.success(),
            "stderr: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let cli_res: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(cli_res["helmAutomation"], true);
        assert_eq!(cli_res["action"], "created");

        let listed = mgr.list(std::slice::from_ref(&proj_str));
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, cli_res["id"].as_str().unwrap());
        assert_eq!(listed[0].origin, AutomationOrigin::Agent);
        assert_eq!(listed[0].trust, AutomationTrust::Untrusted);
    }

    #[test]
    fn watch_filter_allows_first_helm_dir_and_projects_under_runs_ancestor() {
        let app_root = PathBuf::from("/tmp/app/automations");
        let runs_dir = app_root.join("runs");
        let trust_path = app_root.join("trust.json");
        let roots = vec![app_root.clone()];
        let runs = vec![runs_dir.clone()];
        let trusts = vec![trust_path.clone()];

        // First-time `.helm` creation in a repo (even under an ancestor named `runs`) must notify.
        assert!(should_notify_watch_path(
            Path::new("/tmp/runs/my-repo/.helm"),
            &roots,
            &runs,
            &trusts
        ));
        assert!(should_notify_watch_path(
            Path::new("/tmp/runs/my-repo/.helm/automations/build.json"),
            &roots,
            &runs,
            &trusts
        ));
        // Unrelated repo root edits and temp dotfiles are ignored.
        assert!(!should_notify_watch_path(
            Path::new("/tmp/runs/my-repo/README.md"),
            &roots,
            &runs,
            &trusts
        ));
        assert!(!should_notify_watch_path(
            Path::new("/tmp/runs/my-repo/.helm/automations/.build.json.tmp-1"),
            &roots,
            &runs,
            &trusts
        ));
        // Internal trust/runs/dotfile writes under app-data are ignored, definition JSON notifies.
        assert!(!should_notify_watch_path(&trust_path, &roots, &runs, &trusts));
        assert!(!should_notify_watch_path(
            &runs_dir.join("abc/index.json"),
            &roots,
            &runs,
            &trusts
        ));
        assert!(!should_notify_watch_path(
            &app_root.join("projects/0123/.project"),
            &roots,
            &runs,
            &trusts
        ));
        assert!(should_notify_watch_path(
            &app_root.join("projects/0123/pack.json"),
            &roots,
            &runs,
            &trusts
        ));
    }

    #[tokio::test]
    async fn preserves_login_env_path_order_and_migrates_runs_on_move() {
        let (root, mgr) = test_manager();
        let project = root.path.join("repo");
        init_repo(&project);
        let proj_str = fs::canonicalize(&project).unwrap().to_string_lossy().into_owned();
        let custom_bin = root.path.join("custom-nvm-bin");
        fs::create_dir_all(&custom_bin).unwrap();
        let custom_bin_str = custom_bin.to_string_lossy().into_owned();

        let saved = mgr
            .save(
                AutomationSaveInput {
                    id: None,
                    slug: Some("path-check".into()),
                    location: AutomationLocation::ProjectLocal,
                    project_path: Some(proj_str.clone()),
                    definition: json!({
                        "name": "Path Check",
                        "command": "printf '%s' \"$PATH\""
                    }),
                },
                &[],
            )
            .unwrap();

        let base_env = HashMap::from([
            ("SHELL".to_string(), "/bin/zsh".to_string()),
            ("PATH".to_string(), "/usr/bin:/bin".to_string()),
            ("HOME".to_string(), root.path.join("home").to_string_lossy().into_owned()),
        ]);
        let login_env = HashMap::from([
            ("SHELL".to_string(), "/bin/zsh".to_string()),
            ("PATH".to_string(), format!("{custom_bin_str}:/usr/bin:/bin")),
        ]);

        let run = mgr
            .start_run(
                &saved.id,
                HashMap::new(),
                std::slice::from_ref(&proj_str),
                &base_env,
                Some(&login_env),
            )
            .await
            .unwrap();

        let final_chunk = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let chunk = mgr.run_output(&run.run_id, 0).unwrap();
                if chunk.run.status != RunStatus::Running {
                    return chunk;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();

        assert_eq!(final_chunk.run.status, RunStatus::Succeeded);
        let path_entries: Vec<&str> = final_chunk.data.split(':').collect();
        let custom_pos = path_entries
            .iter()
            .position(|entry| *entry == custom_bin_str)
            .unwrap_or_else(|| panic!("custom bin missing from PATH={}", final_chunk.data));
        let usr_bin_pos = path_entries
            .iter()
            .position(|entry| *entry == "/usr/bin")
            .unwrap_or_else(|| panic!("/usr/bin missing from PATH={}", final_chunk.data));
        assert!(
            custom_pos < usr_bin_pos,
            "expected login_env custom PATH entry ahead of /usr/bin, got PATH={}",
            final_chunk.data
        );

        // Move automation from project-local -> project-shared and verify run history migrates cleanly.
        let moved = mgr
            .save(
                AutomationSaveInput {
                    id: Some(saved.id.clone()),
                    slug: None,
                    location: AutomationLocation::ProjectShared,
                    project_path: Some(proj_str.clone()),
                    definition: json!({
                        "name": "Path Check",
                        "command": "printf '%s' \"$PATH\""
                    }),
                },
                std::slice::from_ref(&proj_str),
            )
            .unwrap();
        assert_ne!(moved.id, saved.id);
        assert!(!mgr.runs_dir().join(&saved.id).exists());
        let migrated_runs = mgr.runs(&moved.id);
        assert_eq!(migrated_runs.len(), 1);
        assert_eq!(migrated_runs[0].run_id, run.run_id);
        assert_eq!(migrated_runs[0].automation_id, moved.id);
        let moved_output = mgr.run_output(&run.run_id, 0).unwrap();
        assert_eq!(moved_output.data, final_chunk.data);
    }

    #[test]
    fn preserves_output_offset_continuity_and_truncated_flag_over_2mb() {
        let (_root, mgr) = test_manager();
        let mut buf = LiveBuffer::new();
        let line = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcde\n"; // 64 bytes
        let repeat = (MAX_OUTPUT_BYTES / line.len()) + 2048;
        let bulk = line.repeat(repeat);
        buf.append(bulk.as_bytes());
        let offset_before_tail = buf.total_written;
        assert!(offset_before_tail > MAX_OUTPUT_BYTES as u64);

        let tail = "FINAL_TAIL_SUMMARY_OK\n";
        buf.append(tail.as_bytes());
        let (persisted_bytes, base_offset) = buf.persisted_snapshot();
        assert!(base_offset > 0);
        assert_eq!(
            base_offset + persisted_bytes.len() as u64,
            offset_before_tail + tail.len() as u64
        );

        let run = AutomationRun {
            run_id: "run-large-1".into(),
            automation_id: "auto-large".into(),
            status: RunStatus::Succeeded,
            started_at: 1000,
            ended_at: Some(2000),
            exit_code: Some(0),
            params: BTreeMap::new(),
            output_start_offset: Some(base_offset),
        };
        mgr.persist_finished_run(&run, &persisted_bytes);

        // Polling from the live offset right before the final tail must return the exact tail.
        let tail_chunk = mgr.run_output("run-large-1", offset_before_tail).unwrap();
        assert_eq!(tail_chunk.data, tail);
        assert!(!tail_chunk.truncated);
        assert_eq!(tail_chunk.next_offset, offset_before_tail + tail.len() as u64);

        // Re-opening historical run from offset 0 must report truncated = true and end with the tail.
        let hist_chunk = mgr.run_output("run-large-1", 0).unwrap();
        assert!(hist_chunk.truncated);
        assert!(hist_chunk.data.ends_with(tail));
        assert_eq!(hist_chunk.next_offset, offset_before_tail + tail.len() as u64);

        // Polling from a stale offset behind base_offset must signal truncated = true and resync.
        let stale_chunk = mgr.run_output("run-large-1", 1024).unwrap();
        assert!(stale_chunk.truncated);
        assert!(stale_chunk.data.ends_with(tail));
    }
}
