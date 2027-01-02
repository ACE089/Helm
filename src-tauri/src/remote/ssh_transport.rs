//! System OpenSSH stdio NDJSON transport to `helm-host bridge`.
//!
//! Spawns system OpenSSH (`ssh -T -o BatchMode=yes -o ServerAliveInterval=15 ...`)
//! invoking `helm-host bridge [--state-dir ...]` so `~/.ssh/config`, `ProxyJump`,
//! `ssh-agent`, and Tailscale SSH work natively without any third-party SSH crate.
//!
//! Disconnecting or exiting Helm desktop ONLY closes/terminates the local SSH
//! child process; the remote `helm-host daemon` keeps running uninterrupted.

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::oneshot;

use helm_core::protocol::{
    BridgeFrame, CoreError, HostId, HostSshConfig, RequestId, SequencedCloudEvent,
    CLOUD_PROTOCOL_VERSION,
};

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(20);
const DEFAULT_RPC_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_FRAME_BYTES: usize = 32 * 1024 * 1024; // allows chunked/base64 sync transfers

/// Transport override used by integration tests (e.g. invoking a mock SSH wrapper
/// script or a local `helm-host` binary directly for fault injection).
#[derive(Debug, Clone, Default)]
pub struct TransportConfig {
    /// Overrides the `ssh` binary path (defaults to `"ssh"` on PATH).
    pub ssh_binary_override: Option<PathBuf>,
    /// Extra environment variables injected into the spawned transport process.
    pub extra_env: HashMap<String, String>,
    /// RPC timeout override (defaults to 60s).
    pub rpc_timeout: Option<Duration>,
    /// Handshake timeout override (defaults to 20s).
    pub handshake_timeout: Option<Duration>,
}

pub type HostEventCallback = Arc<dyn Fn(SequencedCloudEvent) + Send + Sync>;
pub type HostDisconnectCallback = Arc<dyn Fn(HostId, Option<String>) + Send + Sync>;

pub struct SshBridgeConnection {
    host_id: HostId,
    remote_host_id: HostId,
    host_version: String,
    latest_seq: u64,
    stdin: tokio::sync::Mutex<ChildStdin>,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<Result<Value, CoreError>>>>>,
    alive: Arc<AtomicBool>,
    next_req: AtomicU64,
    rpc_timeout: Duration,
    child_pid: Mutex<Option<u32>>,
    shutdown_tx: Mutex<Option<oneshot::Sender<()>>>,
}

fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Quotes a remote path for POSIX sh while preserving leading `~/` expansion
/// (`"~/.local/bin/helm-host"` -> `"$HOME"/'/.local/bin/helm-host'` -> `"$HOME"/'.local/bin/helm-host'`).
fn shell_quote_remote_path(s: &str) -> String {
    if s == "~" {
        "\"$HOME\"".to_owned()
    } else if let Some(rest) = s.strip_prefix("~/") {
        format!("\"$HOME\"/{}", shell_quote(rest))
    } else {
        shell_quote(s)
    }
}

/// Validates SSH fields so option-injection flags cannot slip through.
fn validate_ssh_value(label: &str, value: &str) -> Result<(), CoreError> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.chars().any(|c| c.is_control())
    {
        return Err(CoreError::bad_request(format!("无效的 SSH {label} 参数")));
    }
    Ok(())
}

/// Builds the remote command line passed to OpenSSH (`helm-host bridge [--state-dir ...]`).
pub fn build_remote_bridge_command(ssh: &HostSshConfig) -> String {
    let bin = ssh
        .remote_bin_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("helm-host");
    let mut parts = vec![shell_quote_remote_path(bin), "bridge".to_owned()];
    if let Some(dir) = ssh
        .state_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        parts.push("--state-dir".to_owned());
        parts.push(shell_quote_remote_path(dir));
    }
    parts.join(" ")
}

/// Builds the `ssh` argv array honoring `~/.ssh/config`, `ProxyJump`, port, user,
/// identity file, and keepalives.
pub fn build_ssh_args(ssh: &HostSshConfig) -> Result<Vec<String>, CoreError> {
    validate_ssh_value("目标主机", &ssh.ssh_target)?;
    let mut args = vec![
        "-T".to_owned(),
        "-o".to_owned(),
        "BatchMode=yes".to_owned(),
        "-o".to_owned(),
        "ServerAliveInterval=15".to_owned(),
        "-o".to_owned(),
        "ServerAliveCountMax=3".to_owned(),
        "-o".to_owned(),
        "ConnectTimeout=15".to_owned(),
    ];
    if let Some(port) = ssh.port {
        if port == 0 {
            return Err(CoreError::bad_request("SSH 端口无效"));
        }
        args.push("-p".to_owned());
        args.push(port.to_string());
    }
    if let Some(user) = ssh.user.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        validate_ssh_value("用户名", user)?;
        args.push("-l".to_owned());
        args.push(user.to_owned());
    }
    if let Some(id_file) = ssh
        .identity_file
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        validate_ssh_value("密钥路径", id_file)?;
        args.push("-i".to_owned());
        args.push(id_file.to_owned());
    }
    if let Some(jump) = ssh
        .jump_host
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        validate_ssh_value("跳板机", jump)?;
        args.push("-J".to_owned());
        args.push(jump.to_owned());
    }
    args.push("--".to_owned());
    args.push(ssh.ssh_target.trim().to_owned());
    args.push(build_remote_bridge_command(ssh));
    Ok(args)
}

impl SshBridgeConnection {
    pub async fn connect(
        host_id: HostId,
        ssh: &HostSshConfig,
        since_seq: Option<u64>,
        config: &TransportConfig,
        on_event: HostEventCallback,
        on_disconnect: HostDisconnectCallback,
    ) -> Result<Arc<Self>, CoreError> {
        let ssh_bin = config
            .ssh_binary_override
            .clone()
            .unwrap_or_else(|| PathBuf::from("ssh"));
        let args = build_ssh_args(ssh)?;

        let mut cmd = Command::new(&ssh_bin);
        cmd.args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        for (k, v) in &config.extra_env {
            cmd.env(k, v);
        }

        let mut child: Child = cmd.spawn().map_err(|e| {
            CoreError::new("ssh_spawn_failed", format!("无法启动 SSH 进程：{e}"))
        })?;
        let pid = child.id();
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| CoreError::io("SSH stdin 不可用"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| CoreError::io("SSH stdout 不可用"))?;
        let stderr = child.stderr.take();

        // Drain stderr so the child can never block on pipe backpressure and we capture error details.
        let stderr_tail = Arc::new(Mutex::new(Vec::<String>::new()));
        if let Some(stderr) = stderr {
            let tail = Arc::clone(&stderr_tail);
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let trimmed = line.trim();
                    if !trimmed.is_empty() {
                        let mut guard = tail.lock().unwrap();
                        if guard.len() >= 12 {
                            guard.remove(0);
                        }
                        guard.push(trimmed.to_owned());
                    }
                }
            });
        }

        // Send Hello handshake immediately.
        let hello = BridgeFrame::Hello {
            protocol_version: CLOUD_PROTOCOL_VERSION,
            client_version: env!("CARGO_PKG_VERSION").to_owned(),
            since_seq,
        };
        let mut hello_line = serde_json::to_vec(&hello)
            .map_err(|e| CoreError::io(format!("序列化握手消息失败：{e}")))?;
        hello_line.push(b'\n');
        stdin
            .write_all(&hello_line)
            .await
            .and_then(|_| Ok(()))
            .map_err(|e| CoreError::new("ssh_handshake_failed", format!("发送握手失败：{e}")))?;
        let _ = stdin.flush().await;

        let mut reader = BufReader::with_capacity(64 * 1024, stdout);
        let handshake_timeout = config.handshake_timeout.unwrap_or(HANDSHAKE_TIMEOUT);

        // Wait for Welcome (forwarding any early events if emitted).
        let (remote_host_id, host_version, latest_seq, early_events) = tokio::time::timeout(
            handshake_timeout,
            async {
                let mut early = Vec::new();
                let mut buf = Vec::new();
                loop {
                    buf.clear();
                    let read_len = read_bounded_line(&mut reader, &mut buf, MAX_FRAME_BYTES).await?;
                    if read_len == 0 {
                        let err_lines = stderr_tail.lock().unwrap().join(" | ");
                        let detail = if err_lines.is_empty() {
                            "远端 SSH 通道提前关闭，请确认目标主机已安装并启动 helm-host".to_owned()
                        } else {
                            format!("SSH 连接失败：{err_lines}")
                        };
                        return Err(CoreError::new("ssh_closed", detail));
                    }
                    let line = std::str::from_utf8(&buf)
                        .map_err(|_| CoreError::new("protocol_error", "远端输出包含非法 UTF-8"))?
                        .trim();
                    if line.is_empty() {
                        continue;
                    }
                    let frame: BridgeFrame = serde_json::from_str(line).map_err(|e| {
                        CoreError::new(
                            "protocol_error",
                            format!("无法解析远端 helm-host 握手响应：{e}"),
                        )
                    })?;
                    match frame {
                        BridgeFrame::Welcome {
                            protocol_version,
                            host_id: remote_id,
                            host_version,
                            latest_seq,
                        } => {
                            if protocol_version != CLOUD_PROTOCOL_VERSION {
                                return Err(CoreError::new(
                                    "protocol_mismatch",
                                    format!(
                                        "helm-host 协议版本不兼容（远端 v{protocol_version}，本机 v{CLOUD_PROTOCOL_VERSION}）"
                                    ),
                                ));
                            }
                            return Ok((remote_id, host_version, latest_seq, early));
                        }
                        BridgeFrame::Event { event } => early.push(event),
                        BridgeFrame::Pong { .. } | BridgeFrame::Ping { .. } => {}
                        other => {
                            return Err(CoreError::new(
                                "protocol_error",
                                format!("握手期间收到意外消息：{other:?}"),
                            ));
                        }
                    }
                }
            },
        )
        .await
        .map_err(|_| CoreError::new("ssh_timeout", "连接远端 helm-host 超时"))??;

        let pending: Arc<Mutex<HashMap<String, oneshot::Sender<Result<Value, CoreError>>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let alive = Arc::new(AtomicBool::new(true));
        let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();

        let conn = Arc::new(Self {
            host_id: host_id.clone(),
            remote_host_id,
            host_version,
            latest_seq,
            stdin: tokio::sync::Mutex::new(stdin),
            pending: Arc::clone(&pending),
            alive: Arc::clone(&alive),
            next_req: AtomicU64::new(0),
            rpc_timeout: config.rpc_timeout.unwrap_or(DEFAULT_RPC_TIMEOUT),
            child_pid: Mutex::new(pid),
            shutdown_tx: Mutex::new(Some(shutdown_tx)),
        });

        // Deliver any events that arrived during handshake.
        for mut ev in early_events {
            ev.host_id = host_id.clone();
            on_event(ev);
        }

        // Background reader loop for responses and live/replayed events.
        let reader_host_id = host_id.clone();
        let reader_pending = Arc::clone(&pending);
        let reader_alive = Arc::clone(&alive);
        let reader_stderr = Arc::clone(&stderr_tail);
        tokio::spawn(async move {
            let mut buf = Vec::new();
            let disconnect_reason: Option<String> = loop {
                buf.clear();
                tokio::select! {
                    biased;
                    _ = &mut shutdown_rx => {
                        let _ = child.start_kill();
                        let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
                        break None;
                    }
                    res = read_bounded_line(&mut reader, &mut buf, MAX_FRAME_BYTES) => {
                        match res {
                            Ok(0) => {
                                let _ = child.wait().await;
                                let tail = reader_stderr.lock().unwrap().join(" | ");
                                break Some(if tail.is_empty() {
                                    "SSH 连接已断开".to_owned()
                                } else {
                                    format!("SSH 连接已断开：{tail}")
                                });
                            }
                            Ok(_) => {
                                let Ok(line) = std::str::from_utf8(&buf) else {
                                    continue;
                                };
                                let trimmed = line.trim();
                                if trimmed.is_empty() {
                                    continue;
                                }
                                let Ok(frame) = serde_json::from_str::<BridgeFrame>(trimmed) else {
                                    continue;
                                };
                                match frame {
                                    BridgeFrame::Response { id, result, error } => {
                                        if let Some(tx) = reader_pending.lock().unwrap().remove(id.as_str()) {
                                            let outcome = match error {
                                                Some(err) => Err(err),
                                                None => Ok(result.unwrap_or(Value::Null)),
                                            };
                                            let _ = tx.send(outcome);
                                        }
                                    }
                                    BridgeFrame::Event { mut event } => {
                                        // Map event host_id onto the Mac registry's stable hostId.
                                        event.host_id = reader_host_id.clone();
                                        on_event(event);
                                    }
                                    BridgeFrame::Pong { .. } | BridgeFrame::Ping { .. } | BridgeFrame::Welcome { .. } | BridgeFrame::Hello { .. } | BridgeFrame::Request { .. } => {}
                                }
                            }
                            Err(err) => {
                                let _ = child.start_kill();
                                let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
                                break Some(err.message);
                            }
                        }
                    }
                }
            };

            let was_alive = reader_alive.swap(false, Ordering::SeqCst);
            // Fail all in-flight RPCs with transport_disconnected so callers can mark receipts pendingVerification.
            let drained: Vec<_> = reader_pending.lock().unwrap().drain().collect();
            for (_, tx) in drained {
                let _ = tx.send(Err(CoreError::new(
                    "transport_disconnected",
                    disconnect_reason
                        .clone()
                        .unwrap_or_else(|| "SSH 通道已断开".to_owned()),
                )));
            }
            if was_alive {
                on_disconnect(reader_host_id, disconnect_reason);
            }
        });

        Ok(conn)
    }

    pub fn host_id(&self) -> &HostId {
        &self.host_id
    }

    pub fn remote_host_id(&self) -> &HostId {
        &self.remote_host_id
    }

    pub fn host_version(&self) -> &str {
        &self.host_version
    }

    pub fn latest_seq(&self) -> u64 {
        self.latest_seq
    }

    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    pub async fn request(&self, method: &str, params: Value) -> Result<Value, CoreError> {
        self.request_with_id(None, method, params).await
    }

    pub async fn request_with_id(
        &self,
        explicit_id: Option<RequestId>,
        method: &str,
        params: Value,
    ) -> Result<Value, CoreError> {
        if !self.is_alive() {
            return Err(CoreError::new("transport_disconnected", "主机未连接"));
        }
        let req_id = explicit_id.unwrap_or_else(|| {
            let n = self.next_req.fetch_add(1, Ordering::SeqCst) + 1;
            RequestId::from(format!("rpc-{n}"))
        });
        let (tx, rx) = oneshot::channel();
        self.pending
            .lock()
            .unwrap()
            .insert(req_id.0.clone(), tx);

        let frame = BridgeFrame::Request {
            id: req_id.clone(),
            method: method.to_owned(),
            params,
        };
        let mut bytes = match serde_json::to_vec(&frame) {
            Ok(b) => b,
            Err(e) => {
                self.pending.lock().unwrap().remove(req_id.as_str());
                return Err(CoreError::io(format!("序列化请求失败：{e}")));
            }
        };
        bytes.push(b'\n');

        let write_res = {
            let mut stdin = self.stdin.lock().await;
            let res = stdin.write_all(&bytes).await;
            if res.is_ok() {
                let _ = stdin.flush().await;
            }
            res
        };
        if let Err(err) = write_res {
            self.pending.lock().unwrap().remove(req_id.as_str());
            return Err(CoreError::new(
                "transport_disconnected",
                format!("写入 SSH 通道失败：{err}"),
            ));
        }

        match tokio::time::timeout(self.rpc_timeout, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(CoreError::new(
                "transport_disconnected",
                "等待远端响应时 SSH 连接中断",
            )),
            Err(_) => {
                self.pending.lock().unwrap().remove(req_id.as_str());
                Err(CoreError::new(
                    "rpc_timeout",
                    format!("远端调用 {method} 超时，请核实执行状态"),
                ))
            }
        }
    }

    /// Cleanly terminates ONLY the local SSH client / bridge process.
    /// Never stops remote `helm-host daemon` sessions, schedules, or runs.
    pub fn close_local_bridge(&self) {
        self.alive.store(false, Ordering::SeqCst);
        if let Some(tx) = self.shutdown_tx.lock().unwrap().take() {
            let _ = tx.send(());
        } else if let Some(pid) = self.child_pid.lock().unwrap().take() {
            helm_core::headless_ops::signal_pid(pid, libc::SIGTERM);
        }
        let drained: Vec<_> = self.pending.lock().unwrap().drain().collect();
        for (_, tx) in drained {
            let _ = tx.send(Err(CoreError::new("transport_disconnected", "连接已手动关闭")));
        }
    }
}

async fn read_bounded_line<R: tokio::io::AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
    buf: &mut Vec<u8>,
    max_bytes: usize,
) -> Result<usize, CoreError> {
    let mut total = 0usize;
    loop {
        let chunk = reader
            .fill_buf()
            .await
            .map_err(|e| CoreError::new("transport_disconnected", format!("读取 SSH 输出失败：{e}")))?;
        if chunk.is_empty() {
            return Ok(total);
        }
        if let Some(pos) = chunk.iter().position(|&b| b == b'\n') {
            let take = pos + 1;
            if total + take > max_bytes {
                return Err(CoreError::new("frame_too_large", "远端单帧数据超过大小上限"));
            }
            buf.extend_from_slice(&chunk[..take]);
            reader.consume(take);
            return Ok(total + take);
        }
        let len = chunk.len();
        if total + len > max_bytes {
            return Err(CoreError::new("frame_too_large", "远端单帧数据超过大小上限"));
        }
        buf.extend_from_slice(chunk);
        reader.consume(len);
        total += len;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_bridge_command_preserves_tilde_home_expansion() {
        let cmd = build_remote_bridge_command(&HostSshConfig {
            ssh_target: "dev-a.example.com".to_owned(),
            remote_bin_path: Some("~/.local/bin/helm-host".to_owned()),
            state_dir: Some("~/.local/state/helm-host".to_owned()),
            ..Default::default()
        });
        assert_eq!(
            cmd,
            "\"$HOME\"/'.local/bin/helm-host' bridge --state-dir \"$HOME\"/'.local/state/helm-host'"
        );
    }

    #[test]
    fn ssh_args_omit_port_when_unset_so_ssh_config_wins() {
        let args = build_ssh_args(&HostSshConfig {
            ssh_target: "dev-alias".to_owned(),
            port: None,
            ..Default::default()
        })
        .unwrap();
        assert!(!args.iter().any(|a| a == "-p"));

        let explicit = build_ssh_args(&HostSshConfig {
            ssh_target: "dev-alias".to_owned(),
            port: Some(2222),
            ..Default::default()
        })
        .unwrap();
        let pos = explicit.iter().position(|a| a == "-p").expect("explicit -p");
        assert_eq!(explicit[pos + 1], "2222");
    }
}
