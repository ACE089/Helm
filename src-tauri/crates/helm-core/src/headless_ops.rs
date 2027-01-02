//! Headless cross-platform operational helpers (Linux + macOS, zero `tauri` or
//! OpenSSL dependencies) enforcing AGENTS.md §4.7 boundaries.
//!
//! Includes:
//! - Process-group signaling via `libc::kill` (no `/bin/kill` path assumption)
//! - Linux + macOS login shell resolution (`SHELL` -> `getpwuid` -> `/bin/bash` -> `/bin/zsh` -> `/bin/sh`)
//! - Zero-OpenSSL loopback-only ClaudeGuard HTTP/1.1 client over `tokio::net::TcpStream`
//! - Strict `HeadlessCliEnv` (`CliEnvironment`) forbidding `--dangerously-skip-permissions`
//! - Trusted automation script SHA-256 verification + scrubbed process-group runner
//! - Headless Git helpers (single/multi-repo discovery, strict fetch, exact OID,
//!   custom-path task worktrees, Git bundle export/import, isolated `review_ledger` tree capture)
//! - Scoped `~/.claude/settings.json` managed provider helper (`0600` atomic write, redacted tail)

use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::CStr;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::process::{Child, Command};

use crate::protocol::{CoreError, RedactedProviderSummary};
use crate::publish::scrub_untrusted_child_env;

const KEPT_BASE_VARS: [&str; 6] = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "SSH_AUTH_SOCK"];
const FALLBACK_PATH_DIRS: [&str; 6] = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
];
const IGNORED_DISCOVERY_DIRS: &[&str] = &[
    "node_modules",
    "target",
    "dist",
    "build",
    "vendor",
    "__pycache__",
];

const DEFAULT_GUARD_UI_PORT: u16 = 17900;
const GUARD_TOKEN_HEADER: &str = "X-ClaudeGuard-Token";
const GUARD_HTTP_TIMEOUT: Duration = Duration::from_secs(5);
const GIT_TIMEOUT: Duration = Duration::from_secs(30);
const GIT_NETWORK_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_SCRIPT_OUTPUT_BYTES: usize = 2 * 1024 * 1024;
const STOP_GRACE: Duration = Duration::from_secs(5);

static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

// ---------------------------------------------------------------------------
// 1. Cross-platform Unix process control (`libc::kill`, no `/bin/kill`)
// ---------------------------------------------------------------------------

pub fn signal_pid(pid: u32, sig: i32) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else {
        return false;
    };
    pid > 0 && unsafe { libc::kill(pid, sig) == 0 }
}

pub fn signal_process_group(pgid: u32, sig: i32) -> bool {
    let Ok(pgid) = libc::pid_t::try_from(pgid) else {
        return false;
    };
    pgid > 0 && unsafe { libc::kill(-pgid, sig) == 0 }
}

pub fn process_exists(pid: u32) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else {
        return false;
    };
    if pid <= 0 {
        return false;
    }
    let rc = unsafe { libc::kill(pid, 0) };
    if rc == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

pub async fn terminate_process_group(pgid: u32, grace: Duration) {
    if pgid == 0 {
        return;
    }
    signal_process_group(pgid, libc::SIGTERM);
    let deadline = tokio::time::Instant::now() + grace;
    while tokio::time::Instant::now() < deadline {
        if !signal_process_group(pgid, 0) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    signal_process_group(pgid, libc::SIGKILL);
}

// ---------------------------------------------------------------------------
// 2. Linux + macOS login shell & PATH resolution
// ---------------------------------------------------------------------------

pub fn is_executable_file(path: &Path) -> bool {
    fs::metadata(path)
        .map(|m| m.is_file() && (m.permissions().mode() & 0o111 != 0))
        .unwrap_or(false)
}

fn passwd_login_shell() -> Option<String> {
    unsafe {
        let uid = libc::geteuid();
        let pw = libc::getpwuid(uid);
        if pw.is_null() || (*pw).pw_shell.is_null() {
            return None;
        }
        let s = CStr::from_ptr((*pw).pw_shell).to_str().ok()?.trim();
        (!s.is_empty() && Path::new(s).is_absolute() && is_executable_file(Path::new(s)))
            .then(|| s.to_owned())
    }
}

/// Resolves a usable POSIX shell on Linux and macOS (even under `systemd --user`
/// where `SHELL` may be unset).
pub fn resolve_login_shell(env: &HashMap<String, String>) -> String {
    if let Some(shell) = env
        .get("SHELL")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty() && Path::new(s).is_absolute() && is_executable_file(Path::new(s)))
    {
        return shell.to_owned();
    }
    if let Some(shell) = passwd_login_shell() {
        return shell;
    }
    for candidate in ["/bin/bash", "/usr/bin/bash", "/bin/zsh", "/usr/bin/zsh", "/bin/sh"] {
        if is_executable_file(Path::new(candidate)) {
            return candidate.to_owned();
        }
    }
    "/bin/sh".to_owned()
}

pub fn build_clean_path(home: Option<&str>, login_path: Option<&str>) -> String {
    let mut entries: Vec<String> = Vec::new();
    if let Some(home) = home.filter(|h| !h.is_empty()) {
        entries.push(format!("{home}/.local/bin"));
    }
    if let Some(lp) = login_path {
        entries.extend(lp.split(':').filter(|e| !e.is_empty()).map(str::to_owned));
    }
    entries.extend(FALLBACK_PATH_DIRS.iter().map(|&d| d.to_owned()));
    let mut seen = HashSet::new();
    entries.retain(|e| seen.insert(e.clone()));
    entries.join(":")
}

// ---------------------------------------------------------------------------
// 3. Zero-OpenSSL Loopback ClaudeGuard HTTP/1.1 Client & Strict CliEnvironment
// ---------------------------------------------------------------------------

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

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardGate {
    pub open: bool,
    pub code: String,
    pub reason: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardCliEnvPayload {
    pub version: String,
    pub gate: GuardGate,
    pub manual_paused: bool,
    pub claude_bin: Option<String>,
    #[serde(default)]
    pub supports_login_config_dir: bool,
    #[serde(flatten)]
    pub cli: GuardCliEnv,
}

/// Fails closed: invalid `CLAUDE_GUARD_UI_PORT` never falls back to default.
pub fn parse_guard_ui_port(port: Option<&str>) -> Result<u16, CoreError> {
    match port {
        None => Ok(DEFAULT_GUARD_UI_PORT),
        Some(raw) => raw
            .parse::<u16>()
            .ok()
            .filter(|p| *p >= 1 && raw.len() <= 5 && raw.bytes().all(|b| b.is_ascii_digit()))
            .ok_or_else(|| {
                CoreError::bad_request("CLAUDE_GUARD_UI_PORT 必须是 1 到 65535 之间的十进制端口")
            }),
    }
}

pub fn default_guard_token_path(home: &Path) -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        home.join("Library/Application Support/ClaudeGuard/session.token")
    }
    #[cfg(not(target_os = "macos"))]
    {
        if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
            let trimmed = xdg.trim();
            if !trimmed.is_empty() && Path::new(trimmed).is_absolute() {
                return PathBuf::from(trimmed).join("claude-guard/session.token");
            }
        }
        home.join(".local/share/claude-guard/session.token")
    }
}

/// Strictly loopback-only (`127.0.0.1`) HTTP/1.1 client for ClaudeGuard.
/// Uses raw `tokio::net::TcpStream` so `helm-host` builds on Linux/musl with zero OpenSSL dep
/// and can never follow redirects or contact non-loopback hosts.
#[derive(Debug, Clone)]
pub struct LoopbackGuardClient {
    token_path: PathBuf,
    port: Result<u16, CoreError>,
}

impl LoopbackGuardClient {
    pub fn from_env() -> Self {
        let home = dirs::home_dir().unwrap_or_default();
        Self {
            token_path: default_guard_token_path(&home),
            port: parse_guard_ui_port(std::env::var("CLAUDE_GUARD_UI_PORT").ok().as_deref()),
        }
    }

    pub fn with_port_and_token(port: u16, token_path: PathBuf) -> Self {
        let validated = if port >= 1 {
            Ok(port)
        } else {
            Err(CoreError::bad_request("无效的 ClaudeGuard 端口"))
        };
        Self {
            token_path,
            port: validated,
        }
    }

    fn read_token(&self) -> Result<String, CoreError> {
        let raw = fs::read_to_string(&self.token_path).map_err(|_| {
            CoreError::new(
                "guard_unreachable",
                "未找到执行主机的 ClaudeGuard 会话令牌，受保护模式已阻止启动",
            )
        })?;
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.contains('\r') || trimmed.contains('\n') {
            return Err(CoreError::new("guard_rejected", "ClaudeGuard 会话令牌格式无效"));
        }
        Ok(trimmed.to_owned())
    }

    async fn request_json(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
    ) -> Result<(u16, Vec<u8>), CoreError> {
        let port = self.port.clone()?;
        let token = self.read_token()?;
        let body_bytes = match body {
            Some(v) => serde_json::to_vec(v).map_err(|e| CoreError::io(e.to_string()))?,
            None => Vec::new(),
        };

        let mut req = format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{GUARD_TOKEN_HEADER}: {token}\r\nConnection: close\r\n"
        );
        if !body_bytes.is_empty() {
            req.push_str(&format!(
                "Content-Type: application/json\r\nContent-Length: {}\r\n",
                body_bytes.len()
            ));
        }
        req.push_str("\r\n");

        let fut = async {
            let mut stream = TcpStream::connect(("127.0.0.1", port))
                .await
                .map_err(|e| CoreError::new("guard_unreachable", format!("无法连接 ClaudeGuard：{e}")))?;
            stream
                .write_all(req.as_bytes())
                .await
                .map_err(|e| CoreError::new("guard_unreachable", format!("写入 Guard 请求失败：{e}")))?;
            if !body_bytes.is_empty() {
                stream.write_all(&body_bytes).await.map_err(|e| {
                    CoreError::new("guard_unreachable", format!("写入 Guard 请求体失败：{e}"))
                })?;
            }
            stream.flush().await.ok();

            let mut raw = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                let n = stream.read(&mut buf).await.map_err(|e| {
                    CoreError::new("guard_unreachable", format!("读取 Guard 响应失败：{e}"))
                })?;
                if n == 0 {
                    break;
                }
                if raw.len() + n > 1024 * 1024 {
                    return Err(CoreError::new("guard_rejected", "ClaudeGuard 响应过大"));
                }
                raw.extend_from_slice(&buf[..n]);
            }
            parse_http_response(&raw)
        };

        tokio::time::timeout(GUARD_HTTP_TIMEOUT, fut)
            .await
            .map_err(|_| CoreError::new("guard_unreachable", "连接 ClaudeGuard 超时"))?
    }

    pub async fn cli_env(&self) -> Result<GuardCliEnvPayload, CoreError> {
        let (status, body) = self.request_json("GET", "/api/cli-env", None).await?;
        if !(200..300).contains(&status) {
            return Err(CoreError::new(
                "guard_rejected",
                format!("ClaudeGuard 返回 HTTP {status}"),
            ));
        }
        serde_json::from_slice(&body)
            .map_err(|e| CoreError::new("guard_rejected", format!("无法解析 Guard 响应：{e}")))
    }

    pub async fn register_session(
        &self,
        client: &str,
        work_dir: &str,
        resume: Option<&str>,
    ) -> Result<GuardCliEnvPayload, CoreError> {
        let payload = json!({ "client": client, "workDir": work_dir, "resume": resume });
        let (status, body) = self
            .request_json("POST", "/api/cli-session", Some(&payload))
            .await?;
        if status == 409 {
            let parsed: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
            let reason = parsed
                .pointer("/gate/reason")
                .and_then(Value::as_str)
                .unwrap_or("闸门未开放");
            return Err(CoreError::new("gate_closed", format!("Guard 闸门关闭：{reason}")));
        }
        if !(200..300).contains(&status) {
            return Err(CoreError::new(
                "guard_rejected",
                format!("ClaudeGuard 拒绝启动会话（HTTP {status}）"),
            ));
        }
        serde_json::from_slice(&body)
            .map_err(|e| CoreError::new("guard_rejected", format!("无法解析 Guard 响应：{e}")))
    }
}

fn parse_http_response(raw: &[u8]) -> Result<(u16, Vec<u8>), CoreError> {
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| CoreError::new("guard_rejected", "无效的 Guard HTTP 响应"))?;
    let header_text = String::from_utf8_lossy(&raw[..split]);
    let mut lines = header_text.lines();
    let status_line = lines
        .next()
        .ok_or_else(|| CoreError::new("guard_rejected", "缺少 HTTP 状态行"))?;
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| CoreError::new("guard_rejected", "无效的 HTTP 状态码"))?;
    let chunked = lines.any(|l| {
        let lower = l.to_ascii_lowercase();
        lower.starts_with("transfer-encoding:") && lower.contains("chunked")
    });
    let raw_body = &raw[split + 4..];
    let body = if chunked {
        decode_chunked_body(raw_body)?
    } else {
        raw_body.to_vec()
    };
    Ok((status, body))
}

fn decode_chunked_body(mut input: &[u8]) -> Result<Vec<u8>, CoreError> {
    let mut out = Vec::new();
    loop {
        let crlf = input
            .windows(2)
            .position(|w| w == b"\r\n")
            .ok_or_else(|| CoreError::new("guard_rejected", "无效的 chunked 响应"))?;
        let size_str = std::str::from_utf8(&input[..crlf])
            .map_err(|_| CoreError::new("guard_rejected", "无效的 chunk 长度"))?
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
        let size = usize::from_str_radix(size_str, 16)
            .map_err(|_| CoreError::new("guard_rejected", "无法解析 chunk 长度"))?;
        input = &input[crlf + 2..];
        if size == 0 {
            break;
        }
        if input.len() < size + 2 {
            return Err(CoreError::new("guard_rejected", "截断的 chunked 响应"));
        }
        out.extend_from_slice(&input[..size]);
        input = &input[size + 2..];
    }
    Ok(out)
}

pub fn build_guarded_claude_env(
    base: &HashMap<String, String>,
    login_path: Option<&str>,
    guard: &GuardCliEnv,
) -> HashMap<String, String> {
    let is_unset = |key: &str| {
        guard.unset.iter().any(|u| u == key)
            || guard.unset_prefixes.iter().any(|p| key.starts_with(p))
    };
    let mut env: HashMap<String, String> = KEPT_BASE_VARS
        .iter()
        .filter_map(|k| base.get(*k).map(|v| ((*k).to_owned(), v.clone())))
        .collect();
    env.retain(|k, _| !is_unset(k));
    env.insert(
        "PATH".to_owned(),
        build_clean_path(base.get("HOME").map(String::as_str), login_path),
    );
    env.extend(guard.env.clone());
    env
}

pub fn require_guard_proxy(env: &HashMap<String, String>) -> Result<(), CoreError> {
    let set = |key: &str| env.get(key).is_some_and(|v| !v.trim().is_empty());
    if set("HTTP_PROXY") && set("HTTPS_PROXY") {
        Ok(())
    } else {
        Err(CoreError::new(
            "guard_rejected",
            "Guard 未提供完整的 HTTP_PROXY/HTTPS_PROXY 代理环境，已阻止启动",
        ))
    }
}

/// AGENTS.md §4.7 compliant Claude launcher for headless hosts.
pub enum HeadlessCliEnv<'a> {
    Guarded(&'a HashMap<String, String>),
    Local(&'a HashMap<String, String>),
}

impl HeadlessCliEnv<'_> {
    pub fn command(
        &self,
        claude_bin: &Path,
        args: &[String],
        cwd: &Path,
    ) -> Result<Command, CoreError> {
        if args
            .iter()
            .any(|arg| arg.contains("dangerously-skip-permissions"))
        {
            return Err(CoreError::forbidden(
                "安全策略禁止向 Claude CLI 传递 --dangerously-skip-permissions",
            ));
        }
        let env = match self {
            Self::Guarded(env) => {
                require_guard_proxy(env)?;
                env
            }
            Self::Local(env) => env,
        };
        let mut cmd = Command::new(claude_bin);
        cmd.args(args)
            .current_dir(cwd)
            .env_clear()
            .envs(env.iter().filter(|(k, _)| {
                !matches!(
                    k.as_str(),
                    "CLAUDE_HELM_CLI" | "HELM_ANTIGRAVITY_SOCKET" | "HELM_ANTIGRAVITY_CAPABILITY"
                )
            }))
            .kill_on_drop(true);
        Ok(cmd)
    }

    pub fn spawn(
        &self,
        claude_bin: &Path,
        args: &[String],
        cwd: &Path,
    ) -> Result<Child, CoreError> {
        self.command(claude_bin, args, cwd)?
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| CoreError::io(format!("无法启动 Claude CLI：{e}")))
    }
}

// ---------------------------------------------------------------------------
// 4. Trusted Automation Script SHA-256 Verification & Scrubbed Runner
// ---------------------------------------------------------------------------

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

/// Computes the exact same SHA-256 content trust fingerprint used by
/// `src-tauri/src/automations.rs::trust_fingerprint`.
pub fn compute_script_trust_fingerprint(
    location: &str,
    project_path: Option<&str>,
    command: &str,
    cwd: &str,
    params: &Value,
    env: &BTreeMap<String, String>,
) -> String {
    let payload = json!({
        "location": location,
        "project": project_path.unwrap_or(""),
        "command": command,
        "cwd": cwd,
        "params": params,
        "env": env,
    });
    let bytes = serde_json::to_vec(&payload).unwrap_or_default();
    sha256_hex(&bytes)
}

#[derive(Debug, Clone)]
pub struct TrustedScriptRunRequest {
    pub command: String,
    pub exec_cwd: PathBuf,
    pub actual_fingerprint: String,
    pub expected_fingerprint: String,
    pub env: HashMap<String, String>,
    pub params: BTreeMap<String, String>,
    pub timeout: Duration,
    /// Scrub push credentials (`SSH_AUTH_SOCK`, `GIT_SSH_COMMAND=/bin/false`, etc.).
    pub scrub_push_credentials: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustedScriptRunOutput {
    pub succeeded: bool,
    pub timed_out: bool,
    pub exit_code: Option<i32>,
    pub output: String,
    pub truncated: bool,
}

pub async fn run_trusted_script(
    req: &TrustedScriptRunRequest,
) -> Result<TrustedScriptRunOutput, CoreError> {
    if req.expected_fingerprint.trim().is_empty()
        || req.actual_fingerprint != req.expected_fingerprint
    {
        return Err(CoreError::forbidden(
            "自动化脚本内容指纹与已信任版本不匹配，已阻止执行",
        ));
    }
    if !req.exec_cwd.is_dir() {
        return Err(CoreError::bad_request(format!(
            "脚本工作目录不存在：{}",
            req.exec_cwd.display()
        )));
    }

    let mut child_env = req.env.clone();
    child_env.remove("CLAUDE_HELM_CLI");
    child_env.remove("HELM_ANTIGRAVITY_SOCKET");
    child_env.remove("HELM_ANTIGRAVITY_CAPABILITY");
    child_env.retain(|k, _| !k.to_ascii_uppercase().starts_with("HELM_PARAM_"));
    if req.scrub_push_credentials {
        scrub_untrusted_child_env(&mut child_env);
    }
    for (k, v) in &req.params {
        child_env.insert(format!("HELM_PARAM_{k}"), v.clone());
    }

    let shell = resolve_login_shell(&child_env);
    let mut cmd = Command::new(&shell);
    cmd.args(["-c", &req.command])
        .current_dir(&req.exec_cwd)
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
        .map_err(|e| CoreError::io(format!("无法启动已信任测试脚本：{e}")))?;
    let pgid = child.id().unwrap_or(0);
    let mut stdout = child.stdout.take();
    let mut stderr = child.stderr.take();

    let (tx, mut rx) = tokio::sync::mpsc::channel::<Vec<u8>>(128);
    let out_task = tokio::spawn({
        let tx = tx.clone();
        async move {
            if let Some(ref mut r) = stdout {
                let mut buf = [0u8; 8192];
                while let Ok(n) = r.read(&mut buf).await {
                    if n == 0 || tx.send(buf[..n].to_vec()).await.is_err() {
                        break;
                    }
                }
            }
        }
    });
    let err_task = tokio::spawn(async move {
        if let Some(ref mut r) = stderr {
            let mut buf = [0u8; 8192];
            while let Ok(n) = r.read(&mut buf).await {
                if n == 0 || tx.send(buf[..n].to_vec()).await.is_err() {
                    break;
                }
            }
        }
    });

    let collect_task = tokio::spawn(async move {
        let mut ring = Vec::new();
        let mut truncated = false;
        while let Some(chunk) = rx.recv().await {
            if chunk.len() >= MAX_SCRIPT_OUTPUT_BYTES {
                ring.clear();
                ring.extend_from_slice(&chunk[chunk.len() - MAX_SCRIPT_OUTPUT_BYTES..]);
                truncated = true;
            } else {
                let overflow = (ring.len() + chunk.len()).saturating_sub(MAX_SCRIPT_OUTPUT_BYTES);
                if overflow > 0 {
                    ring.drain(0..overflow);
                    truncated = true;
                }
                ring.extend_from_slice(&chunk);
            }
        }
        (ring, truncated)
    });

    let (timed_out, status) = match tokio::time::timeout(req.timeout, child.wait()).await {
        Ok(res) => (false, res.ok()),
        Err(_) => {
            terminate_process_group(pgid, STOP_GRACE).await;
            let st = tokio::time::timeout(Duration::from_secs(2), child.wait())
                .await
                .ok()
                .and_then(Result::ok);
            (true, st)
        }
    };

    let _ = tokio::time::timeout(Duration::from_millis(500), async {
        let _ = out_task.await;
        let _ = err_task.await;
    })
    .await;
    let (bytes, truncated) = tokio::time::timeout(Duration::from_millis(500), collect_task)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default();

    let exit_code = status.and_then(|s| s.code());
    let succeeded = !timed_out && status.is_some_and(|s| s.success());
    Ok(TrustedScriptRunOutput {
        succeeded,
        timed_out,
        exit_code,
        output: String::from_utf8_lossy(&bytes).into_owned(),
        truncated,
    })
}

// ---------------------------------------------------------------------------
// 5. Headless Git Helpers (Discovery, Strict Fetch, Task Worktree, Bundle, Ledger)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeadlessDiscoveredRepo {
    pub rel_path: String,
    pub name: String,
    pub abs_path: PathBuf,
}

pub fn resolve_git_bin(login_path: Option<&str>) -> PathBuf {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(lp) = login_path {
        dirs.extend(std::env::split_paths(lp));
    }
    if let Some(ep) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&ep));
    }
    for fallback in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"] {
        dirs.push(PathBuf::from(fallback));
    }
    for dir in dirs {
        let candidate = dir.join("git");
        if is_executable_file(&candidate) {
            return candidate;
        }
    }
    PathBuf::from("git")
}

/// Discovers Git repositories (single-repo `.` or non-Git parent up to `max_depth`,
/// default 2, clamped 1..=4). Stops descent inside `.git` repos and prevents symlink loops.
pub fn discover_repositories(
    workspace_cwd: &Path,
    max_depth: Option<u32>,
) -> Result<Vec<HeadlessDiscoveredRepo>, CoreError> {
    if !workspace_cwd.is_dir() {
        return Err(CoreError::bad_request("工作区目录不存在"));
    }
    let root_name = workspace_cwd
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| workspace_cwd.to_string_lossy().into_owned());

    if workspace_cwd.join(".git").exists() {
        return Ok(vec![HeadlessDiscoveredRepo {
            rel_path: ".".to_owned(),
            name: root_name,
            abs_path: workspace_cwd.to_path_buf(),
        }]);
    }

    let max_depth = max_depth.unwrap_or(2).clamp(1, 4);
    let mut results = Vec::new();
    let mut visited_dirs = HashSet::new();
    let mut seen_repos = HashSet::new();

    fn walk(
        dir: &Path,
        rel_prefix: &str,
        depth: u32,
        max_depth: u32,
        visited_dirs: &mut HashSet<PathBuf>,
        seen_repos: &mut HashSet<PathBuf>,
        results: &mut Vec<HeadlessDiscoveredRepo>,
    ) {
        if depth > max_depth {
            return;
        }
        let Ok(canon) = fs::canonicalize(dir) else {
            return;
        };
        if !visited_dirs.insert(canon) {
            return;
        }
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        let mut children: Vec<(String, PathBuf)> = entries
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().to_string_lossy().into_owned();
                if name.starts_with('.') || IGNORED_DISCOVERY_DIRS.contains(&name.as_str()) {
                    return None;
                }
                let p = e.path();
                p.is_dir().then_some((name, p))
            })
            .collect();
        children.sort_by(|a, b| a.0.cmp(&b.0));

        for (name, path) in children {
            let rel = if rel_prefix.is_empty() {
                name.clone()
            } else {
                format!("{rel_prefix}/{name}")
            };
            if path.join(".git").exists() {
                if let Ok(canon_repo) = fs::canonicalize(&path) {
                    if !seen_repos.insert(canon_repo) {
                        continue;
                    }
                }
                results.push(HeadlessDiscoveredRepo {
                    rel_path: rel,
                    name,
                    abs_path: path,
                });
                continue;
            }
            if depth < max_depth {
                walk(
                    &path,
                    &rel,
                    depth + 1,
                    max_depth,
                    visited_dirs,
                    seen_repos,
                    results,
                );
            }
        }
    }

    walk(
        workspace_cwd,
        "",
        1,
        max_depth,
        &mut visited_dirs,
        &mut seen_repos,
        &mut results,
    );
    Ok(results)
}

async fn run_git_cmd(
    git_bin: &Path,
    cwd: &Path,
    args: &[&str],
    extra_env: &[(&str, &Path)],
    timeout: Duration,
) -> Result<(i32, Vec<u8>, String), CoreError> {
    let mut cmd = Command::new(git_bin);
    cmd.args(args)
        .current_dir(cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (k, v) in extra_env {
        cmd.env(k, v);
    }
    let out = tokio::time::timeout(timeout, cmd.output())
        .await
        .map_err(|_| CoreError::io(format!("git 命令超时（{}s）", timeout.as_secs())))?
        .map_err(|e| CoreError::io(format!("执行 git 失败：{e}")))?;
    Ok((
        out.status.code().unwrap_or(if out.status.success() { 0 } else { 1 }),
        out.stdout,
        String::from_utf8_lossy(&out.stderr).into_owned(),
    ))
}

/// Strictly fetches from `remote`. Fails closed on any error (never silently
/// reuses stale local refs for scheduled/unattended runs per §2.1).
pub async fn strict_fetch(git_bin: &Path, repo_dir: &Path, remote: &str) -> Result<(), CoreError> {
    if remote.trim().is_empty() || remote.starts_with('-') {
        return Err(CoreError::bad_request(format!("无效的远端名称：{remote}")));
    }
    let (code, _, stderr) =
        run_git_cmd(git_bin, repo_dir, &["fetch", "--prune", remote], &[], GIT_NETWORK_TIMEOUT)
            .await?;
    if code != 0 {
        return Err(CoreError::io(format!(
            "拉取远端 {remote} 失败（未回退到旧缓存）：{}",
            stderr.trim()
        )));
    }
    Ok(())
}

/// Resolves and verifies an exact commit OID (`<ref_spec>^{commit}`).
pub async fn verify_exact_oid(
    git_bin: &Path,
    repo_dir: &Path,
    ref_spec: &str,
) -> Result<String, CoreError> {
    let spec = format!("{}^{{commit}}", ref_spec.trim());
    let (code, stdout, stderr) = run_git_cmd(
        git_bin,
        repo_dir,
        &["rev-parse", "--verify", "--quiet", &spec],
        &[],
        GIT_TIMEOUT,
    )
    .await?;
    if code != 0 {
        return Err(CoreError::bad_request(format!(
            "无法解析提交 {ref_spec}：{}",
            stderr.trim()
        )));
    }
    let oid = String::from_utf8_lossy(&stdout).trim().to_owned();
    if oid.len() < 40 || !oid.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(CoreError::io(format!("无效的提交 OID：{oid}")));
    }
    Ok(oid)
}

/// Creates a linked Git worktree at an arbitrary task path (e.g. `/srv/tasks/refund-042/orders`)
/// anchored to an exact commit OID on a brand-new branch.
pub async fn create_task_worktree(
    git_bin: &Path,
    repo_abs: &Path,
    task_target_dir: &Path,
    branch_name: &str,
    base_oid: &str,
) -> Result<String, CoreError> {
    if task_target_dir.exists() {
        return Err(CoreError::bad_request(format!(
            "任务目录已存在：{}",
            task_target_dir.display()
        )));
    }
    if let Some(parent) = task_target_dir.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| CoreError::io(format!("无法创建任务父目录：{e}")))?;
    }
    let verified_oid = verify_exact_oid(git_bin, repo_abs, base_oid).await?;
    let target_str = task_target_dir.to_string_lossy().into_owned();
    let (code, _, stderr) = run_git_cmd(
        git_bin,
        repo_abs,
        &[
            "worktree",
            "add",
            "--no-track",
            "-b",
            branch_name,
            &target_str,
            &verified_oid,
        ],
        &[],
        GIT_NETWORK_TIMEOUT,
    )
    .await?;
    if code != 0 {
        let _ = fs::remove_dir(task_target_dir);
        return Err(CoreError::io(format!(
            "创建任务 Worktree 失败：{}",
            stderr.trim()
        )));
    }
    Ok(verified_oid)
}

/// Exports unpushed commits (`rev_range`, e.g. `origin/main..HEAD` or `HEAD`) to a Git bundle.
pub async fn export_git_bundle(
    git_bin: &Path,
    repo_dir: &Path,
    rev_range: &str,
    bundle_path: &Path,
) -> Result<u64, CoreError> {
    if let Some(parent) = bundle_path.parent() {
        fs::create_dir_all(parent).map_err(|e| CoreError::io(e.to_string()))?;
    }
    let bundle_str = bundle_path.to_string_lossy().into_owned();
    let (code, _, stderr) = run_git_cmd(
        git_bin,
        repo_dir,
        &["bundle", "create", &bundle_str, rev_range],
        &[],
        GIT_NETWORK_TIMEOUT,
    )
    .await?;
    if code != 0 {
        return Err(CoreError::io(format!("生成 Git bundle 失败：{}", stderr.trim())));
    }
    let size = fs::metadata(bundle_path).map(|m| m.len()).unwrap_or(0);
    Ok(size)
}

/// Verifies a Git bundle and imports its tip into `refs/helm/tasks/<task_id>/base`.
pub async fn import_git_bundle_to_task_ref(
    git_bin: &Path,
    repo_dir: &Path,
    bundle_path: &Path,
    src_ref: &str,
    task_id: &str,
) -> Result<String, CoreError> {
    if task_id.trim().is_empty()
        || !task_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return Err(CoreError::bad_request("无效的 task_id"));
    }
    let bundle_str = bundle_path.to_string_lossy().into_owned();
    let (verify_code, _, verify_err) = run_git_cmd(
        git_bin,
        repo_dir,
        &["bundle", "verify", &bundle_str],
        &[],
        GIT_TIMEOUT,
    )
    .await?;
    if verify_code != 0 {
        return Err(CoreError::bad_request(format!(
            "Git bundle 校验失败：{}",
            verify_err.trim()
        )));
    }

    let task_ref = format!("refs/helm/tasks/{task_id}/base");
    let refspec = format!("+{src_ref}:{task_ref}");
    let (fetch_code, _, fetch_err) = run_git_cmd(
        git_bin,
        repo_dir,
        &["fetch", "--no-tags", &bundle_str, &refspec],
        &[],
        GIT_NETWORK_TIMEOUT,
    )
    .await?;
    if fetch_code != 0 {
        return Err(CoreError::io(format!(
            "导入 Git bundle 到任务引用失败：{}",
            fetch_err.trim()
        )));
    }
    verify_exact_oid(git_bin, repo_dir, &task_ref).await
}

/// Captures a repository's current working tree into a Git tree OID using a
/// temporary `GIT_INDEX_FILE` without mutating `.git/index`, `HEAD`, or stash
/// (headless counterpart to `review_ledger::capture_workspace_trees`).
pub async fn capture_repo_tree_oid(git_bin: &Path, repo_abs: &Path) -> Result<String, CoreError> {
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let temp_dir = std::env::temp_dir().join(format!(
        "helm-core-tree-{}-{seq}-{nanos}",
        std::process::id()
    ));
    fs::create_dir_all(&temp_dir).map_err(|e| CoreError::io(e.to_string()))?;
    let temp_index = temp_dir.join("index");

    struct Cleanup(PathBuf);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    let _guard = Cleanup(temp_dir);

    let env = [("GIT_INDEX_FILE", temp_index.as_path())];
    // Seed temp index from HEAD if it exists, then stage all tracked + untracked files.
    let _ = run_git_cmd(git_bin, repo_abs, &["read-tree", "HEAD"], &env, GIT_TIMEOUT).await;
    let (add_code, _, add_err) =
        run_git_cmd(git_bin, repo_abs, &["add", "-A"], &env, GIT_TIMEOUT).await?;
    if add_code != 0 {
        return Err(CoreError::io(format!("采集工作树快照失败：{}", add_err.trim())));
    }
    let (wt_code, wt_out, wt_err) =
        run_git_cmd(git_bin, repo_abs, &["write-tree"], &env, GIT_TIMEOUT).await?;
    if wt_code != 0 {
        return Err(CoreError::io(format!("写入快照树失败：{}", wt_err.trim())));
    }
    let oid = String::from_utf8_lossy(&wt_out).trim().to_owned();
    if oid.is_empty() {
        return Err(CoreError::io("git write-tree 未返回有效的树对象 ID"));
    }
    Ok(oid)
}

// ---------------------------------------------------------------------------
// 6. Scoped `~/.claude/settings.json` Managed Provider Helper (AGENTS.md §4.7)
// ---------------------------------------------------------------------------

const CLAUDE_ENV_SET_KEYS: &[&str] = &[
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_MODEL",
    "CLAUDE_CODE_EFFORT_LEVEL",
];

const CLAUDE_ENV_DROP_KEYS: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_SMALL_FAST_MODEL",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
];

pub fn redact_key_tail(secret: &str) -> String {
    let trimmed = secret.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 4 {
        "****".to_owned()
    } else {
        let tail: String = chars[chars.len() - 4..].iter().collect();
        format!("****{tail}")
    }
}

/// Strictly scoped `~/.claude/settings.json` reader/writer for headless hosts,
/// mirroring `src-tauri/src/provider.rs` invariants (managed env keys + `apiKeyHelper` only,
/// `0600` atomic write preserving symlinks, never returning raw API keys).
#[derive(Debug, Clone)]
pub struct HeadlessClaudeSettingsStore {
    pub settings_path: PathBuf,
}

impl HeadlessClaudeSettingsStore {
    pub fn for_claude_root(claude_root: &Path) -> Self {
        Self {
            settings_path: claude_root.join("settings.json"),
        }
    }

    pub fn read_redacted_summary(&self) -> Result<RedactedProviderSummary, CoreError> {
        let raw = match fs::read_to_string(&self.settings_path) {
            Ok(text) => text,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(RedactedProviderSummary {
                    configured: false,
                    profile_name: None,
                    base_url: None,
                    key_tail: None,
                    route: None,
                });
            }
            Err(e) => return Err(CoreError::io(format!("无法读取 settings.json：{e}"))),
        };
        let parsed: Value = serde_json::from_str(&raw)
            .map_err(|e| CoreError::io(format!("无法解析 settings.json：{e}")))?;
        let env = parsed.get("env").and_then(Value::as_object);
        let base_url = env
            .and_then(|m| m.get("ANTHROPIC_BASE_URL"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let key_tail = env
            .and_then(|m| m.get("ANTHROPIC_AUTH_TOKEN"))
            .and_then(Value::as_str)
            .map(redact_key_tail)
            .filter(|s| !s.is_empty());
        let configured = base_url.is_some() || key_tail.is_some();
        Ok(RedactedProviderSummary {
            configured,
            profile_name: None,
            base_url,
            key_tail,
            route: None,
        })
    }

    pub fn apply_managed_env(
        &self,
        base_url: Option<&str>,
        api_key: Option<&str>,
        remove_api_key: bool,
        model: Option<&str>,
        effort: Option<&str>,
    ) -> Result<RedactedProviderSummary, CoreError> {
        let mut root: Map<String, Value> = match fs::read_to_string(&self.settings_path) {
            Ok(text) if !text.trim().is_empty() => match serde_json::from_str::<Value>(&text) {
                Ok(Value::Object(map)) => map,
                _ => {
                    return Err(CoreError::bad_request(
                        "现有 settings.json 不是有效的 JSON 对象，已中止写入",
                    ))
                }
            },
            Ok(_) => Map::new(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Map::new(),
            Err(e) => return Err(CoreError::io(format!("无法读取 settings.json：{e}"))),
        };

        // Drop top-level apiKeyHelper only when configuring a managed key.
        if api_key.is_some() {
            root.remove("apiKeyHelper");
        }

        let env_val = root
            .entry("env".to_owned())
            .or_insert_with(|| Value::Object(Map::new()));
        let env_map = env_val
            .as_object_mut()
            .ok_or_else(|| CoreError::bad_request("settings.json 的 env 字段不是对象"))?;

        for drop_key in CLAUDE_ENV_DROP_KEYS {
            env_map.remove(*drop_key);
        }

        if let Some(url) = base_url.map(str::trim).filter(|s| !s.is_empty()) {
            env_map.insert("ANTHROPIC_BASE_URL".to_owned(), Value::String(url.to_owned()));
        }
        if remove_api_key {
            env_map.remove("ANTHROPIC_AUTH_TOKEN");
        } else if let Some(key) = api_key.map(str::trim).filter(|s| !s.is_empty()) {
            env_map.insert("ANTHROPIC_AUTH_TOKEN".to_owned(), Value::String(key.to_owned()));
        }
        if let Some(m) = model.map(str::trim).filter(|s| !s.is_empty()) {
            env_map.insert("ANTHROPIC_MODEL".to_owned(), Value::String(m.to_owned()));
        }
        if let Some(e) = effort.map(str::trim).filter(|s| !s.is_empty()) {
            env_map.insert(
                "CLAUDE_CODE_EFFORT_LEVEL".to_owned(),
                Value::String(e.to_owned()),
            );
        }

        // Preserve any unrelated keys and write atomically with 0600 permissions.
        let _ = CLAUDE_ENV_SET_KEYS;
        let target = match fs::symlink_metadata(&self.settings_path) {
            Ok(meta) if meta.file_type().is_symlink() => {
                fs::canonicalize(&self.settings_path).unwrap_or_else(|_| self.settings_path.clone())
            }
            _ => self.settings_path.clone(),
        };
        let mode = fs::metadata(&target)
            .ok()
            .map(|m| m.permissions().mode() & 0o777)
            .unwrap_or(0o600);
        let mut text = serde_json::to_string_pretty(&Value::Object(root))
            .map_err(|e| CoreError::io(e.to_string()))?;
        text.push('\n');
        write_file_atomic_mode(&target, text.as_bytes(), mode)?;
        self.read_redacted_summary()
    }
}

pub fn write_file_atomic_mode(path: &Path, bytes: &[u8], mode: u32) -> Result<(), CoreError> {
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(CoreError::bad_request("路径不能包含 .."));
    }
    let parent = path
        .parent()
        .ok_or_else(|| CoreError::bad_request("目标文件缺少父目录"))?;
    fs::create_dir_all(parent).map_err(|e| CoreError::io(e.to_string()))?;
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = parent.join(format!(".helm-tmp-{}-{seq}", std::process::id()));
    let mut f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(mode)
        .open(&tmp)
        .map_err(|e| CoreError::io(e.to_string()))?;
    if let Err(err) = f.write_all(bytes).and_then(|_| f.sync_all()) {
        let _ = fs::remove_file(&tmp);
        return Err(CoreError::io(err.to_string()));
    }
    drop(f);
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        CoreError::io(e.to_string())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(tag: &str) -> Self {
            let n = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "helm-headless-{tag}-{}-{n}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn cli_env_forbids_dangerously_skip_permissions_and_requires_guard_proxy() {
        let env = HashMap::from([("PATH".into(), "/usr/bin:/bin".into())]);
        let bad_args = vec!["--dangerously-skip-permissions".into()];
        assert!(HeadlessCliEnv::Local(&env)
            .command(Path::new("/bin/true"), &bad_args, Path::new("/tmp"))
            .is_err());

        // Guarded mode fails closed without HTTP_PROXY & HTTPS_PROXY.
        assert!(HeadlessCliEnv::Guarded(&env)
            .command(Path::new("/bin/true"), &[], Path::new("/tmp"))
            .is_err());

        let mut guarded = env.clone();
        guarded.insert("HTTP_PROXY".into(), "http://127.0.0.1:17899".into());
        guarded.insert("HTTPS_PROXY".into(), "http://127.0.0.1:17899".into());
        assert!(HeadlessCliEnv::Guarded(&guarded)
            .command(Path::new("/bin/true"), &[], Path::new("/tmp"))
            .is_ok());
    }

    #[test]
    fn parse_guard_ui_port_fails_closed() {
        assert_eq!(parse_guard_ui_port(None).unwrap(), 17900);
        assert_eq!(parse_guard_ui_port(Some("28000")).unwrap(), 28000);
        for bad in ["", "0", "65536", "abc", " 80"] {
            assert!(parse_guard_ui_port(Some(bad)).is_err());
        }
    }

    #[tokio::test]
    async fn loopback_guard_client_fetches_cli_env_without_openssl() {
        let tmp = TempDir::new("guard-http");
        let token_path = tmp.0.join("session.token");
        fs::write(&token_path, "test-token-123\n").unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let n = sock.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]);
            assert!(req.contains("X-ClaudeGuard-Token: test-token-123"));
            let body = r#"{"version":"2.1.0","gate":{"open":true,"code":"open","reason":"ok"},"manualPaused":false,"claudeBin":"/usr/bin/claude","env":{"HTTP_PROXY":"http://127.0.0.1:17899","HTTPS_PROXY":"http://127.0.0.1:17899"},"unset":[],"unsetPrefixes":[]}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
        });

        let client = LoopbackGuardClient::with_port_and_token(port, token_path);
        let payload = client.cli_env().await.unwrap();
        assert!(payload.gate.open);
        assert_eq!(payload.claude_bin.as_deref(), Some("/usr/bin/claude"));
        assert!(require_guard_proxy(&payload.cli.env).is_ok());
    }

    #[tokio::test]
    async fn trusted_script_runner_verifies_fingerprint_and_scrubs_push_env() {
        let tmp = TempDir::new("script-run");
        let fp = compute_script_trust_fingerprint(
            "project-local",
            Some("/srv/projects/demo"),
            "printf '%s|%s' \"$SSH_AUTH_SOCK\" \"$GIT_SSH_COMMAND\"",
            ".",
            &json!([]),
            &BTreeMap::new(),
        );

        // Wrong fingerprint -> refused before execution.
        let bad = run_trusted_script(&TrustedScriptRunRequest {
            command: "echo should-not-run".into(),
            exec_cwd: tmp.0.clone(),
            actual_fingerprint: fp.clone(),
            expected_fingerprint: "mismatch".into(),
            env: HashMap::new(),
            params: BTreeMap::new(),
            timeout: Duration::from_secs(5),
            scrub_push_credentials: true,
        })
        .await;
        assert!(bad.is_err());

        // Matching fingerprint -> executes in override cwd with scrubbed SSH_AUTH_SOCK & GIT_SSH_COMMAND.
        let mut env = HashMap::new();
        env.insert("PATH".into(), "/usr/bin:/bin".into());
        env.insert("SSH_AUTH_SOCK".into(), "/tmp/leaked.sock".into());
        let ok = run_trusted_script(&TrustedScriptRunRequest {
            command: "printf '%s|%s' \"$SSH_AUTH_SOCK\" \"$GIT_SSH_COMMAND\"".into(),
            exec_cwd: tmp.0.clone(),
            actual_fingerprint: fp.clone(),
            expected_fingerprint: fp,
            env,
            params: BTreeMap::new(),
            timeout: Duration::from_secs(5),
            scrub_push_credentials: true,
        })
        .await
        .unwrap();
        assert!(ok.succeeded);
        assert_eq!(ok.output, "|/bin/false");
    }

    #[tokio::test]
    async fn git_discovery_worktree_bundle_and_tree_capture_work_end_to_end() {
        let tmp = TempDir::new("git-ops");
        let ws = tmp.0.join("workspace");
        let repo_a = ws.join("orders");
        fs::create_dir_all(&repo_a).unwrap();

        let run = |dir: &Path, args: &[&str]| {
            let out = std::process::Command::new("git")
                .args(args)
                .current_dir(dir)
                .env("GIT_AUTHOR_NAME", "Test")
                .env("GIT_AUTHOR_EMAIL", "test@example.com")
                .env("GIT_COMMITTER_NAME", "Test")
                .env("GIT_COMMITTER_EMAIL", "test@example.com")
                .output()
                .unwrap();
            assert!(out.status.success(), "{:?}", String::from_utf8_lossy(&out.stderr));
            String::from_utf8_lossy(&out.stdout).trim().to_owned()
        };

        run(&repo_a, &["init", "-b", "main"]);
        fs::write(repo_a.join("index.txt"), "hello\n").unwrap();
        run(&repo_a, &["add", "index.txt"]);
        run(&repo_a, &["commit", "-m", "init"]);
        let base_oid = run(&repo_a, &["rev-parse", "HEAD"]);

        let discovered = discover_repositories(&ws, Some(2)).unwrap();
        assert_eq!(discovered.len(), 1);
        assert_eq!(discovered[0].rel_path, "orders");

        // Task worktree at external custom path `/tmp/.../tasks/run-1/orders`
        let task_dir = tmp.0.join("tasks/run-1/orders");
        let git_bin = resolve_git_bin(None);
        let oid = create_task_worktree(&git_bin, &repo_a, &task_dir, "helm/run-1", &base_oid)
            .await
            .unwrap();
        assert_eq!(oid, base_oid);
        assert!(task_dir.join("index.txt").is_file());

        // Capture working tree including untracked draft without modifying .git/index.
        fs::write(task_dir.join("draft.txt"), "untracked\n").unwrap();
        let tree_oid = capture_repo_tree_oid(&git_bin, &task_dir).await.unwrap();
        assert_eq!(tree_oid.len(), 40);
        // Real git index must still have zero staged files.
        let staged = run(&task_dir, &["diff", "--cached", "--name-only"]);
        assert!(staged.is_empty());

        // Git bundle export + import to task ref on a fresh clone.
        let bundle = tmp.0.join("changes.bundle");
        let bytes = export_git_bundle(&git_bin, &repo_a, "HEAD", &bundle)
            .await
            .unwrap();
        assert!(bytes > 0);
        let clone = tmp.0.join("clone");
        fs::create_dir_all(&clone).unwrap();
        run(&clone, &["init", "-b", "main"]);
        let imported = import_git_bundle_to_task_ref(&git_bin, &clone, &bundle, "HEAD", "task_42")
            .await
            .unwrap();
        assert_eq!(imported, base_oid);
    }

    #[test]
    fn managed_claude_settings_store_redacts_secrets_and_preserves_other_keys() {
        let tmp = TempDir::new("claude-settings");
        let store = HeadlessClaudeSettingsStore::for_claude_root(&tmp.0);
        fs::write(
            &store.settings_path,
            r#"{"theme":"dark","apiKeyHelper":"old-helper","env":{"CUSTOM_FLAG":"1","ANTHROPIC_API_KEY":"legacy"}}"#,
        )
        .unwrap();

        let summary = store
            .apply_managed_env(
                Some("https://api.example.com/anthropic"),
                Some("sk-ant-secret-9876"),
                false,
                Some("claude-sonnet-4"),
                Some("high"),
            )
            .unwrap();
        assert!(summary.configured);
        assert_eq!(summary.key_tail.as_deref(), Some("****9876"));

        let saved: Value =
            serde_json::from_str(&fs::read_to_string(&store.settings_path).unwrap()).unwrap();
        assert_eq!(saved["theme"], "dark");
        assert_eq!(saved["env"]["CUSTOM_FLAG"], "1");
        assert!(saved.get("apiKeyHelper").is_none());
        assert!(saved["env"].get("ANTHROPIC_API_KEY").is_none());
        assert_eq!(saved["env"]["ANTHROPIC_AUTH_TOKEN"], "sk-ant-secret-9876");
    }
}
