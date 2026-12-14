use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use serde::Deserialize;
use tokio::process::{Child, Command};

pub const LOGIN_PATH_START: &str = "__CLAUDE_HELM_PATH_START__";
pub const LOGIN_PATH_END: &str = "__CLAUDE_HELM_PATH_END__";

const KEPT_BASE_VARS: [&str; 6] = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "SSH_AUTH_SOCK"];
const FALLBACK_PATH_DIRS: [&str; 6] = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
];

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardCliEnv {
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub unset: Vec<String>,
    #[serde(default)]
    pub unset_prefixes: Vec<String>,
}

pub fn build_child_env(
    base: &HashMap<String, String>,
    login_path: Option<&str>,
    guard: &GuardCliEnv,
) -> HashMap<String, String> {
    let mut env: HashMap<String, String> = KEPT_BASE_VARS
        .iter()
        .filter_map(|key| base.get(*key).map(|value| (key.to_string(), value.clone())))
        .collect();
    env.retain(|key, _| !is_unset(key, guard));
    env.insert(
        "PATH".to_string(),
        build_path(base.get("HOME").map(String::as_str), login_path),
    );
    env.extend(guard.env.clone());
    env
}

fn is_unset(key: &str, guard: &GuardCliEnv) -> bool {
    guard.unset.iter().any(|name| name == key)
        || guard.unset_prefixes.iter().any(|prefix| key.starts_with(prefix))
}

pub(crate) fn build_path(home: Option<&str>, login_path: Option<&str>) -> String {
    let mut entries: Vec<String> = Vec::new();
    if let Some(home) = home {
        entries.push(format!("{home}/.local/bin"));
    }
    if let Some(login_path) = login_path {
        entries.extend(login_path.split(':').filter(|e| !e.is_empty()).map(String::from));
    }
    entries.extend(FALLBACK_PATH_DIRS.iter().map(|dir| dir.to_string()));
    let mut seen = HashSet::new();
    entries.retain(|entry| seen.insert(entry.clone()));
    entries.join(":")
}

pub fn parse_login_path(shell_output: &str) -> Option<String> {
    let start = shell_output.find(LOGIN_PATH_START)? + LOGIN_PATH_START.len();
    let end = shell_output[start..].find(LOGIN_PATH_END)? + start;
    Some(shell_output[start..end].to_string())
}

pub async fn read_login_path(shell: &str) -> Option<String> {
    let script = format!(
        "printf '%s' '{LOGIN_PATH_START}'; printf '%s' \"$PATH\"; printf '%s' '{LOGIN_PATH_END}'"
    );
    let output = Command::new(shell)
        .args(["-ilc", &script])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .output();
    let output = tokio::time::timeout(Duration::from_secs(5), output)
        .await
        .ok()?
        .ok()?;
    parse_login_path(&String::from_utf8_lossy(&output.stdout))
}

pub fn effective_claude_bin(guard_reported: &str) -> String {
    #[cfg(debug_assertions)]
    {
        if let Ok(path) = std::env::var("CLAUDE_HELM_CLI") {
            return path;
        }
    }
    guard_reported.to_string()
}

fn require_guard_proxy(env: &HashMap<String, String>) -> std::io::Result<()> {
    let set = |key: &str| env.get(key).is_some_and(|value| !value.trim().is_empty());
    if set("HTTPS_PROXY") && set("HTTP_PROXY") {
        Ok(())
    } else {
        Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "Guard 未提供代理环境，已阻止启动",
        ))
    }
}

pub fn cli_command(
    claude_bin: &Path,
    args: &[String],
    cwd: &Path,
    env: &HashMap<String, String>,
) -> std::io::Result<Command> {
    require_guard_proxy(env)?;
    let mut command = Command::new(claude_bin);
    command
        .args(args)
        .current_dir(cwd)
        .env_clear()
        .envs(env)
        .kill_on_drop(true);
    Ok(command)
}

pub fn spawn_cli(
    claude_bin: &Path,
    args: &[String],
    cwd: &Path,
    env: &HashMap<String, String>,
) -> std::io::Result<Child> {
    cli_command(claude_bin, args, cwd, env)?
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> HashMap<String, String> {
        [
            ("HOME", "/Users/tester"),
            ("USER", "tester"),
            ("SHELL", "/bin/zsh"),
            ("ANTHROPIC_API_KEY", "sk-leak"),
            ("ANTHROPIC_BASE_URL", "https://third-party.example"),
            ("CLAUDE_CODE_OAUTH_TOKEN", "oauth-leak"),
            ("AWS_ACCESS_KEY_ID", "aws-leak"),
            ("OPENAI_API_KEY", "other-leak"),
            ("CLAUDE_CODE_SESSION_ACCESS_TOKEN", "session-leak"),
            ("PATH", "/tmp/shell-path-leak"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
    }

    fn guard() -> GuardCliEnv {
        GuardCliEnv {
            env: [
                ("HTTP_PROXY", "http://127.0.0.1:17899"),
                ("HTTPS_PROXY", "http://127.0.0.1:17899"),
                ("TZ", "America/Chicago"),
                ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1"),
            ]
            .into_iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect(),
            unset: vec!["ANTHROPIC_BASE_URL".to_string(), "AWS_ACCESS_KEY_ID".to_string()],
            unset_prefixes: vec!["CLAUDE_CODE_".to_string(), "OTEL_".to_string()],
        }
    }

    #[test]
    fn only_allowlisted_base_vars_survive() {
        let env = build_child_env(&base(), None, &guard());
        assert_eq!(env.get("HOME").map(String::as_str), Some("/Users/tester"));
        assert!(!env.contains_key("ANTHROPIC_API_KEY"));
        assert!(!env.contains_key("OPENAI_API_KEY"));
        assert!(!env.contains_key("AWS_ACCESS_KEY_ID"));
        assert!(!env.contains_key("CLAUDE_CODE_OAUTH_TOKEN"));
    }

    #[test]
    fn guard_env_applies_after_prefix_rule() {
        let env = build_child_env(&base(), None, &guard());
        assert_eq!(env.get("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC").map(String::as_str), Some("1"));
        assert_eq!(env.get("HTTP_PROXY").map(String::as_str), Some("http://127.0.0.1:17899"));
        assert_eq!(env.get("TZ").map(String::as_str), Some("America/Chicago"));
    }

    #[test]
    fn path_is_built_from_login_path_and_never_from_base() {
        let env = build_child_env(&base(), Some("/custom/bin:/opt/homebrew/bin"), &guard());
        assert!(!env.values().any(|v| v == "sk-leak" || v == "/tmp/shell-path-leak"));
        assert_eq!(
            env.get("PATH").map(String::as_str),
            Some("/Users/tester/.local/bin:/custom/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin")
        );
    }

    #[test]
    fn spawn_is_refused_without_a_guard_proxy() {
        let mut env = build_child_env(&base(), None, &guard());
        env.remove("HTTPS_PROXY");
        let error = cli_command(Path::new("/bin/true"), &[], Path::new("/tmp"), &env).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
    }

    #[test]
    fn spawn_is_refused_with_an_empty_proxy_value() {
        let mut env = build_child_env(&base(), None, &guard());
        env.insert("HTTP_PROXY".to_string(), "  ".to_string());
        assert!(cli_command(Path::new("/bin/true"), &[], Path::new("/tmp"), &env).is_err());
    }

    #[test]
    fn spawn_is_allowed_with_both_proxies_set() {
        let env = build_child_env(&base(), None, &guard());
        assert!(cli_command(Path::new("/bin/true"), &[], Path::new("/tmp"), &env).is_ok());
    }

    #[test]
    fn parses_login_path_between_markers_only() {
        let output = format!("motd noise\n{LOGIN_PATH_START}/a:/b{LOGIN_PATH_END}trailing");
        assert_eq!(parse_login_path(&output).as_deref(), Some("/a:/b"));
        assert_eq!(parse_login_path("no markers"), None);
    }
}
