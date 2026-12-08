use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use tokio::process::Command;

use crate::cli_env::build_path;

pub struct HarnessSpec {
    pub id: &'static str,
    pub label: &'static str,
    pub bin_name: &'static str,
    pub acp_args: &'static [&'static str],
    pub install_hint: &'static str,
}

static ANTIGRAVITY: HarnessSpec = HarnessSpec {
    id: "antigravity",
    label: "Antigravity",
    bin_name: "agy",
    acp_args: &["acp"],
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
}
