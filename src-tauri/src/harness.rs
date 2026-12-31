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
    let kimi = acp_harness("kimi").unwrap();
    assert_eq!(kimi.runtime.command, "kimi");
    assert_eq!(kimi.runtime.args, ["acp"]);
    assert!(!kimi.capabilities.iter().any(|c| matches!(*c, "router" | "turbo" | "session.forkAt")));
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

pub fn login_shell(base: &HashMap<String, String>) -> &str {
    base.get("SHELL")
        .map(String::as_str)
        .map(str::trim)
        .filter(|shell| !shell.is_empty())
        .unwrap_or("/bin/zsh")
}

pub fn login_path(login: Option<&HashMap<String, String>>) -> Option<&str> {
    login
        .and_then(|env| env.get("PATH"))
        .map(String::as_str)
        .filter(|path| !path.is_empty())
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

#[derive(Clone)]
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

fn deserialize_usage_buckets<'de, D>(deserializer: D) -> Result<Vec<UsageBucket>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<Vec<UsageBucket>>::deserialize(deserializer)?.unwrap_or_default())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageGroup {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default, deserialize_with = "deserialize_usage_buckets")]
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
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub supports_fast: bool,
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
                supports_fast: false,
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
    let mut groups: Vec<UsageGroup> = serde_json::from_value(groups).map_err(|_| "无法读取额度".to_string())?;
    for group in &mut groups {
        group.name = group.name.trim().to_string();
        group.description = group
            .description
            .as_deref()
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_string);
    }
    groups.retain(|group| !group.name.is_empty());
    if groups.is_empty() { return Err("无法读取额度".into()); }
    Ok(HarnessUsage { groups })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AcpUsageParseError {
    Reported(String),
    Unrecognized,
}

fn slugify_usage_key(input: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in input.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    out.trim_end_matches('-').to_string()
}

fn infer_usage_window(bucket_name: &str) -> Option<String> {
    let lower = bucket_name.to_ascii_lowercase();
    if lower.contains("weekly") || lower.contains("7-day") || lower.contains("7 day") {
        Some("weekly".to_string())
    } else if lower.contains("five hour")
        || lower.contains("5-hour")
        || lower.contains("5 hour")
        || lower.contains("5h")
    {
        Some("5h".to_string())
    } else {
        None
    }
}

fn is_valid_date_parts(year: u32, month: u32, day: u32, hour: u32, minute: u32) -> bool {
    (1..=12).contains(&month) && (1..=31).contains(&day) && hour <= 23 && minute <= 59 && year >= 1970
}

fn normalize_acp_reset_time(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    // Already ISO-8601 (e.g. 2026-12-13T08:09:08Z)
    if s.len() >= 16 && s.as_bytes().get(10) == Some(&b'T') {
        let year = s.get(0..4)?.parse::<u32>().ok()?;
        return (year > 1970).then(|| s.to_string());
    }
    // Go FormatResetLocal: "2006-01-02 15:04 MST" (local timezone)
    let bytes = s.as_bytes();
    if bytes.len() < 16
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes[10] != b' '
        || bytes[13] != b':'
    {
        return None;
    }
    let year: u32 = s.get(0..4)?.parse().ok()?;
    let month: u32 = s.get(5..7)?.parse().ok()?;
    let day: u32 = s.get(8..10)?.parse().ok()?;
    let hour: u32 = s.get(11..13)?.parse().ok()?;
    let minute: u32 = s.get(14..16)?.parse().ok()?;
    if !is_valid_date_parts(year, month, day, hour, minute) || year <= 1970 {
        return None;
    }
    let date_part = &s[0..10];
    let time_part = &s[11..16];
    let tz = s.get(16..).map(str::trim).unwrap_or("");
    if tz.eq_ignore_ascii_case("UTC") || tz.eq_ignore_ascii_case("GMT") || tz.eq_ignore_ascii_case("Z") {
        return Some(format!("{date_part}T{time_part}:00Z"));
    }
    if (tz.starts_with('+') || tz.starts_with('-')) && tz.len() == 6 && tz.as_bytes()[3] == b':'
        && tz[1..3].bytes().all(|b| b.is_ascii_digit())
        && tz[4..6].bytes().all(|b| b.is_ascii_digit())
    {
        return Some(format!("{date_part}T{time_part}:00{tz}"));
    }
    if (tz.starts_with('+') || tz.starts_with('-')) && tz.len() == 5
        && tz[1..].bytes().all(|b| b.is_ascii_digit())
    {
        return Some(format!("{date_part}T{time_part}:00{}:{}", &tz[..3], &tz[3..]));
    }
    // Local ISO-8601 without timezone suffix: parsed in OS local time by JS Date.parse,
    // avoiding ambiguous abbreviations like "CST" (China vs US Central).
    Some(format!("{date_part}T{time_part}:00"))
}

fn is_reported_quota_error(line: &str) -> bool {
    line.starts_with("Unable to retrieve account quota:")
        || line == "No account quota summary is available for this account."
        || line == "Account quota is unavailable."
}

fn finalize_acp_usage_group(
    mut group: UsageGroup,
    notes: Vec<String>,
    groups: &mut Vec<UsageGroup>,
) {
    if !group.buckets.is_empty() {
        groups.push(group);
        return;
    }
    if !notes.is_empty() {
        let joined = notes.join("\n");
        group.description = match group.description.take() {
            Some(existing) if !existing.is_empty() => Some(format!("{existing}\n{joined}")),
            _ => Some(joined),
        };
    }
    if group
        .description
        .as_deref()
        .is_some_and(|text| !text.trim().is_empty())
    {
        groups.push(group);
    }
}

/// Parses the Markdown report emitted by `agy acp` >= 1.5.31 for `/usage`.
pub fn parse_acp_usage_report(report: &str) -> Result<HarnessUsage, AcpUsageParseError> {
    let mut groups: Vec<UsageGroup> = Vec::new();
    let mut current_group: Option<UsageGroup> = None;
    let mut current_notes: Vec<String> = Vec::new();
    let mut reported_error: Option<String> = None;

    for raw_line in report.lines() {
        let trimmed_end = raw_line.trim_end();
        let trimmed = trimmed_end.trim_start();
        if trimmed.is_empty() {
            continue;
        }
        let indent = trimmed_end.len() - trimmed.len();

        let plain = trimmed.strip_prefix("- ").unwrap_or(trimmed).trim();
        if indent < 2 && is_reported_quota_error(plain) {
            reported_error = Some(plain.to_string());
            continue;
        }

        if indent < 2 {
            if let Some(rest) = trimmed.strip_prefix("- **") {
                if let Some(end_bold) = rest.find("**") {
                    if let Some(group) = current_group.take() {
                        finalize_acp_usage_group(group, std::mem::take(&mut current_notes), &mut groups);
                    }
                    let name = rest[..end_bold].trim().to_string();
                    let after = rest[end_bold + 2..].trim();
                    let description = after
                        .strip_prefix(':')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string);
                    if !name.is_empty() {
                        current_group = Some(UsageGroup {
                            name,
                            description,
                            buckets: Vec::new(),
                        });
                    }
                    continue;
                }
            }
            continue;
        }

        let Some(group) = current_group.as_mut() else {
            continue;
        };
        let Some(rest) = trimmed.strip_prefix("- ") else {
            continue;
        };
        let Some((raw_name, raw_val)) = rest.split_once(':') else {
            let note = rest.trim();
            if !note.is_empty() {
                current_notes.push(note.to_string());
            }
            continue;
        };
        let bucket_name = raw_name.trim();
        let val = raw_val.trim();
        if bucket_name.is_empty() || val.is_empty() {
            let note = rest.trim();
            if !note.is_empty() {
                current_notes.push(note.to_string());
            }
            continue;
        }

        let (remaining_str, reset_str) = if val.ends_with(')') {
            if let Some(idx) = val.rfind(" (resets ") {
                (val[..idx].trim(), val[idx + " (resets ".len()..val.len() - 1].trim())
            } else {
                (val, "")
            }
        } else {
            (val, "")
        };

        let Some(pct_str) = remaining_str.strip_suffix('%') else {
            current_notes.push(rest.trim().to_string());
            continue;
        };
        let Ok(pct) = pct_str.trim().parse::<f64>() else {
            current_notes.push(rest.trim().to_string());
            continue;
        };
        if !pct.is_finite() {
            current_notes.push(rest.trim().to_string());
            continue;
        }

        let window = infer_usage_window(bucket_name);
        let group_slug = slugify_usage_key(&group.name);
        let bucket_slug = window
            .clone()
            .unwrap_or_else(|| slugify_usage_key(bucket_name));
        let base_id = match (group_slug.is_empty(), bucket_slug.is_empty()) {
            (false, false) => format!("{group_slug}-{bucket_slug}"),
            (false, true) => format!("{group_slug}-{}", group.buckets.len()),
            (true, false) => bucket_slug,
            (true, true) => format!("acp-{}-{}", groups.len(), group.buckets.len()),
        };
        let id = if group.buckets.iter().any(|b| b.id == base_id) {
            format!("{base_id}-{}", group.buckets.len())
        } else {
            base_id
        };

        group.buckets.push(UsageBucket {
            id,
            name: bucket_name.to_string(),
            window,
            remaining_fraction: (pct / 100.0).clamp(0.0, 1.0),
            reset_time: normalize_acp_reset_time(reset_str),
        });
    }

    if let Some(group) = current_group.take() {
        finalize_acp_usage_group(group, current_notes, &mut groups);
    }

    if !groups.is_empty() {
        return Ok(HarnessUsage { groups });
    }
    if let Some(msg) = reported_error {
        return Err(AcpUsageParseError::Reported(msg));
    }
    Err(AcpUsageParseError::Unrecognized)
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
    fn login_shell_and_login_path_handle_missing_or_blank_values() {
        let empty = HashMap::new();
        assert_eq!(login_shell(&empty), "/bin/zsh");
        assert_eq!(
            login_shell(&HashMap::from([("SHELL".into(), "   ".into())])),
            "/bin/zsh"
        );
        assert_eq!(
            login_shell(&HashMap::from([("SHELL".into(), " /bin/bash ".into())])),
            "/bin/bash"
        );
        assert_eq!(login_path(None), None);
        assert_eq!(login_path(Some(&empty)), None);
        assert_eq!(
            login_path(Some(&HashMap::from([("PATH".into(), String::new())]))),
            None
        );
        assert_eq!(
            login_path(Some(&HashMap::from([("PATH".into(), "/mock/bin".into())]))),
            Some("/mock/bin")
        );
    }

    #[tokio::test]
    async fn read_login_env_parses_mock_shell_output() {
        use std::os::unix::fs::PermissionsExt;

        struct TempDir(PathBuf);
        impl Drop for TempDir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        let dir = TempDir(std::env::temp_dir().join(format!(
            "helm-harness-shell-{}",
            crate::history::new_uuid_v4()
        )));
        std::fs::create_dir_all(&dir.0).unwrap();
        let shell = dir.0.join("mock-shell.sh");
        std::fs::write(
            &shell,
            format!(
                "#!/bin/sh\nif [ \"$1\" != \"-ilc\" ]; then exit 2; fi\nprintf 'banner\\n%sPATH=/mock/bin\\0MOCK_KEY=mock-val\\0%s\\n' '{ENV_START}' '{ENV_END}'\n"
            ),
        )
        .unwrap();
        std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o700)).unwrap();

        let env = read_login_env(shell.to_str().unwrap()).await.unwrap();
        assert_eq!(login_path(Some(&env)), Some("/mock/bin"));
        assert_eq!(env.get("MOCK_KEY").map(String::as_str), Some("mock-val"));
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

        // Informational-only quota groups (e.g. shared-pool Workspace plans) with empty, null, or omitted buckets.
        let info_only = r#"{"command":{"data":{"groups":[{"name":"Google Workspace","description":"Shared quota pool managed by your organization","buckets":[]},{"name":"Pay-as-you-go","description":"Billed via AI credits","buckets":null},{"name":"Enterprise Pool"}]}}}"#;
        let parsed_info = parse_usage_output(info_only).unwrap();
        assert_eq!(parsed_info.groups.len(), 3);
        assert_eq!(parsed_info.groups[0].name, "Google Workspace");
        assert_eq!(
            parsed_info.groups[0].description.as_deref(),
            Some("Shared quota pool managed by your organization")
        );
        assert!(parsed_info.groups[0].buckets.is_empty());
        assert!(parsed_info.groups[1].buckets.is_empty());
        assert_eq!(parsed_info.groups[2].name, "Enterprise Pool");
        assert!(parsed_info.groups[2].buckets.is_empty());
    }

    #[test]
    fn parses_acp_usage_markdown_report_and_normalizes_resets() {
        let report = "\
- Context: 12000 / 1000000 tokens (1%)
- Total tokens: 45000 (input: 30000, cached read: 10000, output: 5000, incl. 1200 thinking)
- **Gemini Models**: Models within this group: Gemini 4 Neon
  - Weekly Limit Remaining: 28% (resets 2026-12-13 16:09 CST)
  - Five Hour Limit Remaining: 82% (resets 2026-12-08 12:08 UTC)
- **Claude and GPT models**
  - Weekly Limit Remaining: 47% (resets 2026-12-10 04:21 +0800)
  - Five Hour Limit Remaining: 100% (resets 1970-01-01 08:00 CST)
  - Counted Bucket: 42
  - Missing Bucket: quota info unavailable
";
        let parsed = parse_acp_usage_report(report).unwrap();
        assert_eq!(parsed.groups.len(), 2);
        assert_eq!(parsed.groups[0].name, "Gemini Models");
        assert_eq!(
            parsed.groups[0].description.as_deref(),
            Some("Models within this group: Gemini 4 Neon")
        );
        assert_eq!(parsed.groups[0].buckets.len(), 2);
        assert_eq!(parsed.groups[0].buckets[0].window.as_deref(), Some("weekly"));
        assert!((parsed.groups[0].buckets[0].remaining_fraction - 0.28).abs() < 1e-6);
        assert_eq!(
            parsed.groups[0].buckets[0].reset_time.as_deref(),
            Some("2026-12-13T16:09:00")
        );
        assert_eq!(parsed.groups[0].buckets[1].window.as_deref(), Some("5h"));
        assert!((parsed.groups[0].buckets[1].remaining_fraction - 0.82).abs() < 1e-6);
        assert_eq!(
            parsed.groups[0].buckets[1].reset_time.as_deref(),
            Some("2026-12-08T12:08:00Z")
        );

        assert_eq!(parsed.groups[1].name, "Claude and GPT models");
        assert_eq!(parsed.groups[1].description, None);
        assert_eq!(parsed.groups[1].buckets.len(), 2);
        assert_eq!(
            parsed.groups[1].buckets[0].reset_time.as_deref(),
            Some("2026-12-10T04:21:00+08:00")
        );
        assert_eq!(parsed.groups[1].buckets[1].remaining_fraction, 1.0);
        assert_eq!(parsed.groups[1].buckets[1].reset_time, None);

        assert_eq!(
            parse_acp_usage_report("- Context: 0 / 100 tokens (0%)\n- No account quota summary is available for this account.").unwrap_err(),
            AcpUsageParseError::Reported(
                "No account quota summary is available for this account.".into()
            )
        );
        assert_eq!(
            parse_acp_usage_report("- Unable to retrieve account quota: offline").unwrap_err(),
            AcpUsageParseError::Reported(
                "Unable to retrieve account quota: offline".into()
            )
        );
        assert_eq!(
            parse_acp_usage_report("- Context: 0 / 100 tokens (0%)\n- Total tokens: 0").unwrap_err(),
            AcpUsageParseError::Unrecognized
        );

        let info_report = "\
- Context: 12000 / 1000000 tokens (1%)
- **Google Workspace**: Shared quota pool across your organization
- **Pay-as-you-go**
  - Billed to organization AI credits
";
        let parsed_info = parse_acp_usage_report(info_report).unwrap();
        assert_eq!(parsed_info.groups.len(), 2);
        assert_eq!(parsed_info.groups[0].name, "Google Workspace");
        assert_eq!(
            parsed_info.groups[0].description.as_deref(),
            Some("Shared quota pool across your organization")
        );
        assert!(parsed_info.groups[0].buckets.is_empty());
        assert_eq!(parsed_info.groups[1].name, "Pay-as-you-go");
        assert_eq!(
            parsed_info.groups[1].description.as_deref(),
            Some("Billed to organization AI credits")
        );
        assert!(parsed_info.groups[1].buckets.is_empty());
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
            supports_fast: false,
            id: "gemini-4-neon".into(),
            name: "Gemini 4 Neon".into(),
            thought_levels: vec!["low".into(), "medium".into(), "high".into(), "xhigh".into()],
        });
        assert_eq!(parsed[1], HarnessModelCapability {
            default_effort: None,
            supports_fast: false,
            id: "gemini-4-carbon".into(),
            name: "Gemini 4 Carbon".into(),
            thought_levels: vec!["low".into(), "medium".into(), "high".into()],
        });
        assert_eq!(parsed[2], HarnessModelCapability {
            default_effort: None,
            supports_fast: false,
            id: "gemini-pro-orchestrator-neon".into(),
            name: "Orchestrator (Neon)".into(),
            thought_levels: vec![],
        });
        assert_eq!(parsed[3], HarnessModelCapability {
            default_effort: None,
            supports_fast: false,
            id: "claude-opus-5-5".into(),
            name: "Claude Opus 5.5".into(),
            thought_levels: vec!["low".into(), "medium".into(), "high".into()],
        });
    }
}
