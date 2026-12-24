use std::fs;
use std::io::{self, BufRead, BufReader as StdReader, Write};
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};

use crate::session::{read_capped_line, LineRead};

use super::{tool_specs, Reply, RouterSession};

const REQUEST_LIMIT: u64 = 128 * 1024;
const REPLY_LIMIT: u64 = 320 * 1024;
const MAX_ANCESTORS: usize = 16;

#[derive(Clone, Copy)]
pub(super) struct Process {
    pid: u32,
    parent: u32,
    started: u64,
}

#[cfg(target_os = "macos")]
pub(super) fn process(pid: u32) -> Option<Process> {
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::uninit();
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    // proc_pidinfo initializes exactly this structure on success.
    let returned = unsafe {
        libc::proc_pidinfo(
            pid.try_into().ok()?,
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            size,
        )
    };
    if returned != size {
        return None;
    }
    let info = unsafe { info.assume_init() };
    Some(Process {
        pid: info.pbi_pid,
        parent: info.pbi_ppid,
        started: info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec,
    })
}

#[cfg(target_os = "linux")]
pub(super) fn process(pid: u32) -> Option<Process> {
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let (_, stat) = stat.rsplit_once(')')?;
    let fields: Vec<_> = stat.split_whitespace().collect();
    Some(Process {
        pid,
        parent: fields.get(1)?.parse().ok()?,
        started: fields.get(19)?.parse().ok()?,
    })
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub(super) fn process(_pid: u32) -> Option<Process> {
    None
}

fn is_descendant(mut pid: u32, ancestor: Process) -> bool {
    for _ in 0..MAX_ANCESTORS {
        let Some(info) = process(pid) else {
            return false;
        };
        if info.pid == ancestor.pid {
            return info.started == ancestor.started;
        }
        if info.parent <= 1 || info.parent == pid {
            return false;
        }
        pid = info.parent;
    }
    false
}

fn socket_folder(pid: u32) -> Option<PathBuf> {
    let process = process(pid)?;
    let uid = unsafe { libc::geteuid() };
    // Keep the name short for Unix socket path limits. The start time separates
    // this process from crashed instances whose PID has since been reused.
    Some(std::env::temp_dir().join(format!("hr-{uid:x}-{pid:x}-{:x}", process.started)))
}

fn prepare_socket_directory(directory: &Path) -> io::Result<()> {
    match fs::DirBuilder::new().mode(0o700).create(directory) {
        Ok(()) => return Ok(()),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error),
    }
    let meta = directory.symlink_metadata()?;
    if !meta.is_dir()
        || meta.uid() != unsafe { libc::geteuid() }
        || meta.permissions().mode() & 0o777 != 0o700
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Unsafe Router socket directory",
        ));
    }
    let socket = directory.join("mcp.sock");
    match socket.symlink_metadata() {
        Ok(meta) => {
            if !meta.file_type().is_socket() {
                return Err(io::Error::new(
                    io::ErrorKind::AlreadyExists,
                    "Unexpected Router socket entry",
                ));
            }
            match std::os::unix::net::UnixStream::connect(&socket) {
                Ok(_) => {
                    return Err(io::Error::new(
                        io::ErrorKind::AddrInUse,
                        "Router socket is active",
                    ))
                }
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::ConnectionRefused | io::ErrorKind::NotFound
                    ) => {}
                Err(error) => return Err(error),
            }
            fs::remove_file(socket)?;
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    // Never recursively remove an existing directory or follow its symlinks.
    fs::remove_dir(directory)?;
    fs::DirBuilder::new().mode(0o700).create(directory)
}

#[cfg(test)]
mod socket_tests {
    use super::*;
    use crate::git_ops::tests::TempDir;

    #[test]
    fn socket_uses_user_temp_directory_and_process_start_time() {
        let pid = std::process::id();
        let directory = socket_folder(pid).unwrap();
        assert_eq!(directory.parent().unwrap(), std::env::temp_dir());
        let started = process(pid).unwrap().started;
        assert!(directory
            .file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .ends_with(&format!("-{started:x}")));
    }

    #[test]
    fn socket_directory_recovers_stale_socket_and_preserves_live_socket() {
        let temp = TempDir::new("socket");
        fs::remove_dir(&temp.path).unwrap();
        prepare_socket_directory(&temp.path).unwrap();
        let path = temp.path.join("mcp.sock");
        let listener = std::os::unix::net::UnixListener::bind(&path).unwrap();
        assert_eq!(
            prepare_socket_directory(&temp.path).unwrap_err().kind(),
            io::ErrorKind::AddrInUse
        );
        assert!(std::os::unix::net::UnixStream::connect(&path).is_ok());
        drop(listener);
        // On macOS, a concurrent test's fork/exec can briefly inherit the
        // listener fd during Rust's non-atomic socket()+FD_CLOEXEC window.
        for _ in 0..500 {
            if std::os::unix::net::UnixStream::connect(&path).is_err() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        prepare_socket_directory(&temp.path).unwrap();
        assert!(!path.exists());
        assert_eq!(
            temp.path.metadata().unwrap().permissions().mode() & 0o777,
            0o700
        );
        // An empty directory left by a failed bind is reusable too.
        prepare_socket_directory(&temp.path).unwrap();
    }

    #[test]
    fn socket_cleanup_refuses_symlinks_and_unexpected_files() {
        let temp = TempDir::new("socket");
        fs::set_permissions(&temp.path, fs::Permissions::from_mode(0o700)).unwrap();
        let marker = temp.path.join("keep.txt");
        fs::write(&marker, "keep").unwrap();
        assert!(prepare_socket_directory(&temp.path).is_err());
        assert_eq!(fs::read_to_string(&marker).unwrap(), "keep");
        std::os::unix::fs::symlink(&marker, temp.path.join("mcp.sock")).unwrap();
        assert!(prepare_socket_directory(&temp.path).is_err());
        assert_eq!(fs::read_to_string(&marker).unwrap(), "keep");
        let link = temp.path.with_extension("link");
        std::os::unix::fs::symlink(&temp.path, &link).unwrap();
        let result = prepare_socket_directory(&link);
        fs::remove_file(link).unwrap();
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::PermissionDenied);
        assert!(marker.exists());
    }
}

pub(super) struct Socket {
    directory: PathBuf,
    listener_task: tokio::task::JoinHandle<()>,
}

impl Socket {
    pub(super) fn bind(active: Arc<Mutex<Weak<RouterSession>>>) -> Result<Self, String> {
        let directory = socket_folder(std::process::id())
            .ok_or_else(|| "无法读取 Router 进程标识".to_string())?;
        prepare_socket_directory(&directory)
            .map_err(|e| format!("无法建立 Router 本地通道：{e}"))?;
        let path = directory.join("mcp.sock");
        let listener = match UnixListener::bind(&path) {
            Ok(listener) => listener,
            Err(error) => {
                let _ = fs::remove_dir(&directory);
                return Err(format!("无法建立 Router 本地通道：{error}"));
            }
        };
        let listener_task = tokio::spawn(async move {
            let slots = Arc::new(tokio::sync::Semaphore::new(16));
            while let Ok((stream, _)) = listener.accept().await {
                let Some(router) = active.lock().unwrap().upgrade() else {
                    continue;
                };
                let Ok(peer) = stream.peer_cred() else {
                    continue;
                };
                if peer.uid() != unsafe { libc::geteuid() } {
                    continue;
                }
                let Some(peer_pid) = peer.pid().and_then(|pid| u32::try_from(pid).ok()) else {
                    continue;
                };
                if !authorized_peer(&router, peer_pid) {
                    continue;
                }
                let Ok(slot) = slots.clone().try_acquire_owned() else {
                    continue;
                };
                let token = router.turn_token();
                tokio::spawn(async move {
                    let _slot = slot;
                    let _ = serve(stream, router, peer_pid, token).await;
                });
            }
        });
        Ok(Self {
            directory,
            listener_task,
        })
    }
}

impl Socket {
    pub(super) fn close(&self) {
        self.listener_task.abort();
        let _ = fs::remove_file(self.directory.join("mcp.sock"));
        let _ = fs::remove_dir(&self.directory);
    }
}

impl Drop for Socket {
    fn drop(&mut self) {
        self.close();
    }
}

fn authorized_peer(router: &RouterSession, peer: u32) -> bool {
    let active = router.active.lock().unwrap();
    !active.closed
        && active
            .pid
            .is_some_and(|pid| pid.pid != peer && is_descendant(peer, pid))
}

async fn serve(
    stream: UnixStream,
    router: Arc<RouterSession>,
    peer: u32,
    token: Option<u64>,
) -> io::Result<()> {
    let (read, mut write) = stream.into_split();
    let mut reader = BufReader::new(read);
    let mut buf = Vec::new();
    let line = tokio::time::timeout(
        Duration::from_secs(2),
        read_capped_line(&mut reader, &mut buf),
    )
    .await;
    if !matches!(line, Ok(Ok(LineRead::Line)))
        || buf.len() as u64 > REQUEST_LIMIT
        || !authorized_peer(&router, peer)
    {
        return Ok(());
    }
    let call: Value = serde_json::from_slice(&buf).map_err(io::Error::other)?;
    let result = match call["method"].as_str() {
        Some("check") => Reply {
            result: Value::Null,
            is_error: false,
        },
        Some("tools_listed") if router.harness == "antigravity" => {
            router.tools_listed.notify_one();
            Reply {
                result: Value::Null,
                is_error: false,
            }
        }
        Some("turn_check") => Reply {
            result: Value::Null,
            is_error: router.harness != "antigravity"
                || token.is_none()
                || router.turn_token() != token
                || !router.native_id_matches(call["conversationId"].as_str()),
        },
        _ => {
            router
                .call(
                    token,
                    call["name"].as_str().unwrap_or_default().to_owned(),
                    call["arguments"].clone(),
                )
                .await
        }
    };
    write
        .write_all(&serde_json::to_vec(&result).map_err(io::Error::other)?)
        .await?;
    write.write_all(b"\n").await?;
    Ok(())
}

fn send(call: &Value) -> io::Result<Reply> {
    let mut pid = unsafe { libc::getppid() } as u32;
    for _ in 0..MAX_ANCESTORS {
        if let Some(directory) = socket_folder(pid) {
            if let Ok(meta) = directory.symlink_metadata() {
                if meta.is_dir()
                    && meta.uid() == unsafe { libc::geteuid() }
                    && meta.permissions().mode() & 0o777 == 0o700
                {
                    let mut stream =
                        std::os::unix::net::UnixStream::connect(directory.join("mcp.sock"))?;
                    stream.set_read_timeout(Some(Duration::from_secs(95)))?;
                    stream.set_write_timeout(Some(Duration::from_secs(2)))?;
                    serde_json::to_writer(&mut stream, call).map_err(io::Error::other)?;
                    stream.write_all(b"\n")?;
                    let mut response = Vec::new();
                    capped_line(&mut StdReader::new(stream), REPLY_LIMIT, &mut response)?;
                    return serde_json::from_slice(&response).map_err(io::Error::other);
                }
            }
        }
        let Some(info) = process(pid) else {
            break;
        };
        if info.parent <= 1 || info.parent == pid {
            break;
        }
        pid = info.parent;
    }
    Err(io::Error::new(
        io::ErrorKind::PermissionDenied,
        "No active Helm Router connection",
    ))
}

fn capped_line(reader: &mut impl BufRead, limit: u64, line: &mut Vec<u8>) -> io::Result<usize> {
    let size = std::io::Read::take(reader, limit + 1).read_until(b'\n', line)?;
    if size as u64 > limit {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Router message is too large",
        ));
    }
    Ok(size)
}

pub(super) fn run_stdio(acp: bool) -> io::Result<()> {
    let mut stdin = io::stdin().lock();
    let mut stdout = io::stdout().lock();
    let mut line = Vec::new();
    let mut initialized = false;
    loop {
        line.clear();
        if capped_line(&mut stdin, REQUEST_LIMIT, &mut line)? == 0 {
            return Ok(());
        }
        let request: Value = serde_json::from_slice(&line).map_err(io::Error::other)?;
        let Some(id) = request.get("id").filter(|v| v.is_number() || v.is_string()) else {
            continue;
        };
        let params = &request["params"];
        let result = match request["method"].as_str() {
            Some("initialize") if !initialized => {
                // A harness may spawn the helper immediately before Helm has recorded its PID.
                let mut verified = false;
                for _ in 0..8 {
                    if send(&json!({"method":"check"})).is_ok_and(|result| !result.is_error) {
                        verified = true;
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(30));
                }
                if !verified {
                    Err(json!({"code":-32000,"message":"No active Helm Router connection"}))
                } else {
                    initialized = true;
                    let version = params["protocolVersion"]
                        .as_str()
                        .filter(|value| {
                            matches!(
                                *value,
                                "2024-11-05" | "2025-03-26" | "2025-06-18" | "2025-11-25"
                            )
                        })
                        .unwrap_or("2025-11-25");
                    Ok(
                        json!({"protocolVersion":version,"capabilities":{"tools":{}},
                        "serverInfo":{"name":"helm-router","version":env!("CARGO_PKG_VERSION")}}),
                    )
                }
            }
            Some("ping") => Ok(json!({})),
            Some("tools/list") if initialized => Ok(json!({"tools":tool_specs()})),
            Some("tools/call") if initialized => {
                let reply = send(&json!({"name":params["name"],"arguments":params.get("arguments").cloned().unwrap_or_else(|| json!({}))}))
                    .unwrap_or_else(|_| Reply::error("Helm Router connection is unavailable"));
                Ok(
                    json!({"isError":reply.is_error,"content":[{"type":"text","text":reply.result.to_string()}]}),
                )
            }
            _ => Err(json!({"code":-32601,"message":"Unsupported MCP method"})),
        };
        let response = match result {
            Ok(result) => json!({"jsonrpc":"2.0","id":id,"result":result}),
            Err(error) => json!({"jsonrpc":"2.0","id":id,"error":error}),
        };
        serde_json::to_writer(&mut stdout, &response).map_err(io::Error::other)?;
        stdout.write_all(b"\n")?;
        stdout.flush()?;
        if acp && initialized && request["method"] == "tools/list" {
            send(&json!({"method":"tools_listed"}))?;
        }
    }
}

pub(super) fn run_agy_policy() -> io::Result<()> {
    // Hooks receive a single JSON document on stdin. Close the policy for
    // unrelated tools, nested conversations, malformed payloads and prior turns.
    use std::io::Read;
    let mut input = Vec::new();
    let read = io::stdin()
        .lock()
        .take(REQUEST_LIMIT + 1)
        .read_to_end(&mut input);
    let permitted = read.is_ok_and(|size| size as u64 <= REQUEST_LIMIT)
        && serde_json::from_slice::<Value>(&input).is_ok_and(|value| {
            let conversation = value["conversationId"].as_str();
            value["hookEventName"] == "PreToolUse"
                && conversation.is_some()
                && value["rootConversationId"].as_str() == conversation
                && super::agy_tool(&value["toolCall"])
                && send(&json!({"method":"turn_check","conversationId":conversation}))
                    .is_ok_and(|reply| !reply.is_error)
        });
    let result = if permitted {
        json!({"decision":"auto_approve"})
    } else {
        json!({"decision":"deny","reason":"Helm Router permits only its tools during an active user dispatch."})
    };
    println!("{result}");
    Ok(())
}
