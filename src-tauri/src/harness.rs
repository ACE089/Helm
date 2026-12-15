use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::process::Command;

use crate::cli_env::build_path;

// Both the desktop runtime and the UI read the same bundled plugin descriptors.
// Only the host can select a privileged native driver. External manifests run
// through the isolated ACP path and never extend this table.
#[derive(Deserialize)]
pub struct BuiltinRuntime<'a> {
    pub command: &'a str,
    #[serde(default)]
    pub args: Vec<&'a str>,
    #[serde(default)]
    pub cli: Option<&'a str>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessSpec<'a> {
    #[serde(skip)]
    pub id: &'a str,
    pub name: &'a str,
    pub protocol: &'a str,
    pub runtime: BuiltinRuntime<'a>,
    pub capabilities: Vec<&'a str>,
    #[serde(default)]
    pub models_args: Vec<&'a str>,
    #[serde(default)]
    pub usage_args: Vec<&'a str>,
    #[serde(default)]
    pub delete_args: Vec<&'a str>,
    pub install_hint: &'a str,
}

pub fn acp_harness(id: &str) -> Option<&'static HarnessSpec<'static>> {
    static BUILTINS: std::sync::OnceLock<HashMap<&str, HarnessSpec<'static>>> = std::sync::OnceLock::new();
    let specs = BUILTINS.get_or_init(|| {
        let mut specs: HashMap<&str, HarnessSpec<'_>> =
            serde_json::from_str(include_str!("../../src/harnesses.json"))
                .expect("invalid built-in harness descriptors");
        for (&id, spec) in &mut specs {
            spec.id = id;
        }
        specs
    });
    specs.get(id).filter(|spec| matches!(spec.protocol, "acp" | "app-server"))
}

#[test]
fn bundled_drivers_have_distinct_launch_and_privilege_rules() {
    assert!(acp_harness("claude").is_none());
    assert!(acp_harness("plugin.echo").is_none());
    assert_eq!(acp_harness("codex").unwrap().runtime.args, ["app-server", "--stdio"]);
    assert_eq!(acp_harness("pi").unwrap().runtime.cli, Some("pi"));
    assert!(!acp_harness("opencode").unwrap().capabilities.contains(&"router"));
    assert!(acp_harness("antigravity").unwrap().capabilities.contains(&"router"));
}

const ENV_START: &str = "__HELM_LOGIN_ENV_START__";
const ENV_END: &str = "__HELM_LOGIN_ENV_END__";

pub fn parse_login_env(output: &str) -> Option<HashMap<String, String>> {
    let start = output.find(ENV_START)? + ENV_START.len();
    let end = output[start..].find(ENV_END)? + start;
    Some(output[start..end].split('\0').filter_map(|entry| {
        let (key, value) = entry.split_once('=')?;
        (!key.is_empty()).then(|| (key.to_string(), value.to_string()))
    }).collect())
}

pub async fn read_login_env(shell: &str) -> Option<HashMap<String, String>> {
    let script = format!("printf '%s' '{ENV_START}'; env -0; printf '%s' '{ENV_END}'");
    let output = Command::new(shell)
        .args(["-ilc", &script])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .output();
    let output = tokio::time::timeout(Duration::from_secs(5), output).await.ok()?.ok()?;
    parse_login_env(&String::from_utf8_lossy(&output.stdout))
}

pub fn user_env(base: &HashMap<String, String>, login: Option<&HashMap<String, String>>) -> HashMap<String, String> {
    let mut env = base.clone();
    if let Some(login) = login {
        env.extend(login.clone());
    }
    let paths = [
        login.and_then(|env| env.get("PATH")).map(String::as_str).unwrap_or(""),
        base.get("PATH").map(String::as_str).unwrap_or(""),
    ].join(":");
    let path = build_path(env.get("HOME").map(String::as_str), Some(&paths));
    env.insert("PATH".to_string(), path);
    env
}

pub fn find_in_path(bin_name: &str, path_var: &str) -> Option<PathBuf> {
    std::env::split_paths(path_var)
        .map(|dir| dir.join(bin_name))
        .find(|path| path.is_file())
}

pub struct AcpLaunch {
    pub bin: PathBuf,
    pub args: Vec<String>,
    pub env: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessUsage {
    pub groups: Vec<UsageGroup>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageGroup {
    pub name: String,
    pub description: Option<String>,
    pub buckets: Vec<UsageBucket>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageBucket {
    pub id: String,
    pub name: String,
    pub window: Option<String>,
    #[serde(alias = "remaining_fraction")]
    pub remaining_fraction: f64,
    #[serde(alias = "reset_time")]
    pub reset_time: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HarnessModelCapability {
    pub id: String,
    pub name: String,
    pub thought_levels: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<String>,
}

const THOUGHT_LEVEL_ORDER: &[&str] = &["none", "low", "medium", "high", "xhigh", "max"];

fn split_thought_level_suffix(id: &str, name: &str) -> (String, String, Option<String>) {
    let lower_id = id.to_ascii_lowercase();
    for &level in THOUGHT_LEVEL_ORDER {
        let id_suffix = format!("-{level}");
        if lower_id.ends_with(&id_suffix) && id.len() > id_suffix.len() {
            let base_id = id[..id.len() - id_suffix.len()].to_string();
            let base_name = strip_trailing_paren_level(name, level).unwrap_or_else(|| name.to_string());
            return (base_id, base_name, Some(level.to_string()));
        }
    }
    (id.to_string(), name.to_string(), None)
}

fn strip_trailing_paren_level(name: &str, level: &str) -> Option<String> {
    let trimmed = name.trim_end();
    if !trimmed.ends_with(')') {
        return None;
    }
    let open = trimmed.rfind('(')?;
    let inner = trimmed[open + 1..trimmed.len() - 1].trim();
    if inner.eq_ignore_ascii_case(level) {
        Some(trimmed[..open].trim_end().to_string())
    } else {
        None
    }
}

pub fn parse_models_output(stdout: &str) -> Vec<HarnessModelCapability> {
    let mut order: Vec<String> = Vec::new();
    let mut map: HashMap<String, HarnessModelCapability> = HashMap::new();

    for raw_line in stdout.lines() {
        // Strip terminal spinner frames that overwrite the same line using '\r'.
        let segment = raw_line.rsplit('\r').next().unwrap_or(raw_line).trim();
        if segment.is_empty() {
            continue;
        }
        let Some((raw_id, raw_rest)) = segment.split_once(char::is_whitespace) else {
            continue;
        };
        let raw_id = raw_id.trim();
        let raw_name = raw_rest.trim();
        if raw_id.is_empty()
            || raw_name.is_empty()
            || !raw_id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'/' | b':'))
        {
            continue;
        }
        let (base_id, base_name, level) = split_thought_level_suffix(raw_id, raw_name);
        let entry = map.entry(base_id.clone()).or_insert_with(|| {
            order.push(base_id.clone());
            HarnessModelCapability {
                id: base_id,
                name: base_name,
                thought_levels: Vec::new(),
                default_effort: None,
            }
        });
        if let Some(level) = level {
            if !entry.thought_levels.contains(&level) {
                entry.thought_levels.push(level);
            }
        }
    }

    order
        .into_iter()
        .filter_map(|id| {
            let mut item = map.remove(&id)?;
            item.thought_levels.sort_by_key(|lvl| {
                THOUGHT_LEVEL_ORDER
                    .iter()
                    .position(|&candidate| candidate == lvl)
                    .unwrap_or(usize::MAX)
            });
            Some(item)
        })
        .collect()
}

pub fn parse_usage_output(stdout: &str) -> Result<HarnessUsage, String> {
    let data = stdout.lines().rev().filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .find(Value::is_object).ok_or_else(|| "无法读取额度".to_string())?;
    let groups = data.pointer("/command/data/groups").cloned().ok_or_else(|| "无法读取额度".to_string())?;
    let groups: Vec<UsageGroup> = serde_json::from_value(groups).map_err(|_| "无法读取额度".to_string())?;
    if groups.is_empty() { return Err("无法读取额度".into()); }
    Ok(HarnessUsage { groups })
}

pub fn parse_deleted_count(output: &str) -> Option<usize> {
    output.lines().find_map(|line| {
        let rest = line.trim().strip_prefix("Deleted ")?;
        let (count, rest) = rest.split_once(' ')?;
        rest.starts_with("conversation(s)").then(|| count.parse().ok()).flatten()
    })
}

pub fn valid_session_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    (8..=64).contains(&bytes.len()) && bytes[0].is_ascii_hexdigit() &&
        bytes.iter().all(|b| b.is_ascii_hexdigit() || *b == b'-')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_login_values_with_equals_and_newlines() {
        let output = format!("noise{ENV_START}A=one=two\0B=line1\nline2\0{ENV_END}tail");
        let env = parse_login_env(&output).unwrap();
        assert_eq!(env["A"], "one=two");
        assert_eq!(env["B"], "line1\nline2");
        assert!(parse_login_env("noise").is_none());
    }

    #[test]
    fn login_overrides_base_and_path_is_ordered_and_deduplicated() {
        let base = HashMap::from([("HOME".into(), "/home/test".into()), ("PATH".into(), "/base:/shared".into()), ("X".into(), "base".into())]);
        let login = HashMap::from([("PATH".into(), "/login:/shared".into()), ("X".into(), "login".into())]);
        let env = user_env(&base, Some(&login));
        assert_eq!(env["X"], "login");
        assert_eq!(env["PATH"], "/home/test/.local/bin:/login:/shared:/base:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin");
    }

    #[test]
    fn find_first_regular_file() {
        let path = std::env::temp_dir().join(format!("helm-harness-find-{}", std::process::id()));
        std::fs::create_dir_all(&path).unwrap();
        std::fs::write(path.join("agent"), b"").unwrap();
        assert_eq!(find_in_path("agent", &format!("/nonexistent:{}", path.display())), Some(path.join("agent")));
        assert!(find_in_path("missing", path.to_str().unwrap()).is_none());
        std::fs::remove_file(path.join("agent")).unwrap();
        std::fs::remove_dir(path).unwrap();
    }

    #[test]
    fn parses_usage_groups_and_buckets() {
        let output = r#"noise
{"conversation_id":"","status":"SUCCESS","response":"…","duration_seconds":0,"num_turns":0,"usage":{},"command":{"name":"usage","data":{"description":"…","groups":[{"name":"Gemini Models","description":"Models within this group: Gemini 4 Neon, …","buckets":[{"id":"gemini-weekly","name":"Weekly Limit Remaining","description":"…","window":"weekly","remaining_fraction":0.2816830575466156,"reset_time":"2026-12-13T08:09:08Z"},{"id":"gemini-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":0.8173426389694214,"reset_time":"2026-12-08T12:08:19Z"}]},{"name":"Claude and GPT models","description":"…","buckets":[{"id":"3p-weekly","name":"Weekly Limit Remaining","window":"weekly","remaining_fraction":0.4667809009552002,"reset_time":"2026-12-10T04:21:51Z"},{"id":"3p-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":1,"reset_time":"1970-01-01T00:00:00Z"}]}]}}}"#;
        let parsed = parse_usage_output(output).unwrap();
        assert_eq!(parsed.groups.len(), 2);
        let buckets: Vec<_> = parsed.groups.iter().flat_map(|group| &group.buckets).collect();
        assert_eq!(buckets.len(), 4);
        assert_eq!(buckets[0].remaining_fraction, 0.2816830575466156);
        assert_eq!(buckets[1].remaining_fraction, 0.8173426389694214);
        assert_eq!(buckets[2].remaining_fraction, 0.4667809009552002);
        assert_eq!(buckets[3].remaining_fraction, 1.0);
        assert_eq!(buckets[0].reset_time.as_deref(), Some("2026-12-13T08:09:08Z"));
        assert_eq!(buckets[3].reset_time.as_deref(), Some("1970-01-01T00:00:00Z"));
        assert!(parse_usage_output(r#"{"command":{"data":{"groups":[]}}}"#).is_err());
        assert!(parse_usage_output(&format!("{output}\n{{\"other\":true}}\nnot json")).is_err());
    }

    #[test]
    fn parses_delete_confirmation_and_validates_ids() {
        let output = "Matched 2 conversation(s) to delete (…)\n| id |\nDeleted 2 conversation(s), reclaimed 960.0 KB.";
        assert_eq!(parse_deleted_count(output), Some(2));
        assert_eq!(parse_deleted_count("Error: conversation \"missing\" not found"), None);
        assert_eq!(parse_deleted_count("Matched 2 conversation(s) to delete (…)"), None);
        assert!(valid_session_id("a0123456-abcd"));
        assert!(!valid_session_id("-0123456"));
        assert!(!valid_session_id("1234567"));
        assert!(!valid_session_id("abcdefgh"));
        assert!(!valid_session_id(&"a".repeat(65)));
    }

    #[test]
    fn parses_agy_models_output_with_spinner_and_per_model_thought_levels() {
        let output = "\r⠋ Fetching available models...\r⠙ Fetching available models...\rgemini-4-neon-high             Gemini 4 Neon (High)\n\
gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)\n\
gemini-4-neon-medium           Gemini 4 Neon (Medium)\n\
gemini-4-neon-low              Gemini 4 Neon (Low)\n\
gemini-4-carbon-medium         Gemini 4 Carbon (Medium)\n\
gemini-4-carbon-high           Gemini 4 Carbon (High)\n\
gemini-4-carbon-low            Gemini 4 Carbon (Low)\n\
gemini-pro-orchestrator-neon   Orchestrator (Neon)\n\
claude-opus-5-5-low            Claude Opus 5.5 (Low)\n\
claude-opus-5-5-medium         Claude Opus 5.5 (Medium)\n\
claude-opus-5-5-high           Claude Opus 5.5 (High)\n";
        let parsed = parse_models_output(output);
        assert_eq!(parsed.len(), 4);
        assert_eq!(parsed[0], HarnessModelCapability {
            default_effort: None,
            id: "gemini-4-neon".into(),
            name: "Gemini 4 Neon".into(),
            thought_levels: vec!["low".into(), "medium".into(), "high".into(), "xhigh".into()],
        });
        assert_eq!(parsed[1], HarnessModelCapability {
            default_effort: None,
            id: "gemini-4-carbon".into(),
            name: "Gemini 4 Carbon".into(),
            thought_levels: vec!["low".into(), "medium".into(), "high".into()],
        });
        assert_eq!(parsed[2], HarnessModelCapability {
            default_effort: None,
            id: "gemini-pro-orchestrator-neon".into(),
            name: "Orchestrator (Neon)".into(),
            thought_levels: vec![],
        });
        assert_eq!(parsed[3], HarnessModelCapability {
            default_effort: None,
            id: "claude-opus-5-5".into(),
            name: "Claude Opus 5.5".into(),
            thought_levels: vec!["low".into(), "medium".into(), "high".into()],
        });
    }
}
