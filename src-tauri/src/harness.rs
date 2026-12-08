use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::process::Command;

use crate::cli_env::build_path;

pub struct HarnessSpec {
    pub id: &'static str,
    pub label: &'static str,
    pub bin_name: &'static str,
    pub acp_args: &'static [&'static str],
    pub usage_args: &'static [&'static str],
    pub delete_args: &'static [&'static str],
    pub install_hint: &'static str,
}

static ANTIGRAVITY: HarnessSpec = HarnessSpec {
    id: "antigravity",
    label: "Antigravity",
    bin_name: "agy",
    acp_args: &["acp"],
    usage_args: &["-p", "/usage", "--output-format", "json"],
    delete_args: &["conversations", "clean", "--yes"],
    install_hint: "未找到 agy，请先安装 Antigravity CLI 并完成登录",
};

pub fn acp_harness(id: &str) -> Option<&'static HarnessSpec> {
    (id == ANTIGRAVITY.id).then_some(&ANTIGRAVITY)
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
}
