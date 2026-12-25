//! A login shell on a macOS pseudo-terminal, independent of the agent sessions.
use std::collections::HashMap;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::path::Path;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::{ipc::Response, State};
use tokio::io::{unix::AsyncFd, Interest};
use tokio::process::{Child, Command};
use tokio::sync::watch;

#[derive(Default)]
pub struct Terminals {
    next_id: AtomicU32,
    sessions: Mutex<HashMap<u32, Session>>,
}

struct Session {
    master: Arc<AsyncFd<File>>,
    child: Option<Child>,
    closed: watch::Sender<()>,
    digit_argument: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellEditingState {
    pub foreground: bool,
    pub digit_argument: bool,
}

fn supports_digit_argument(shell: &Path) -> bool {
    matches!(shell.file_name().and_then(|name| name.to_str()), Some("zsh" | "bash"))
}

fn size(cols: u16, rows: u16) -> libc::winsize {
    libc::winsize {
        ws_col: cols.max(2),
        ws_row: rows.max(1),
        ws_xpixel: 0,
        ws_ypixel: 0,
    }
}

fn checked(rc: libc::c_int) -> io::Result<()> {
    if rc < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

impl Session {
    fn spawn(cwd: &Path, shell: &Path, args: &[&str], mut size: libc::winsize) -> io::Result<Self> {
        let (mut master, mut slave) = (-1, -1);
        // SAFETY: openpty initializes both descriptors on success; each is owned once.
        let (master, slave) = unsafe {
            checked(libc::openpty(
                &mut master,
                &mut slave,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut size,
            ))?;
            (File::from_raw_fd(master), File::from_raw_fd(slave))
        };
        // SAFETY: both descriptors remain open throughout configuration.
        unsafe {
            for fd in [master.as_raw_fd(), slave.as_raw_fd()] {
                checked(libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC))?;
            }
            checked(libc::fcntl(master.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK))?;
        }
        // SAFETY: File owns this nonblocking descriptor and never changes it.
        let master = Arc::new(unsafe { AsyncFd::register(master)? });
        let mut cmd = Command::new(shell);
        cmd.args(args)
            .current_dir(cwd)
            .env_clear()
            .env("SHELL", shell)
            .env("PATH", crate::cli_env::build_path(std::env::var("HOME").ok().as_deref(), None))
            .env("LANG", "en_US.UTF-8")
            .env("TERM", "xterm-256color")
            .env("COLORTERM", "truecolor")
            .env("TERM_PROGRAM", "Helm")
            .stdin(slave.try_clone()?)
            .stdout(slave.try_clone()?)
            .stderr(slave)
            .kill_on_drop(true);
        for key in ["HOME", "USER", "LOGNAME", "TMPDIR", "SSH_AUTH_SOCK", "LANG", "LC_CTYPE"] {
            if let Some(value) = std::env::var_os(key) {
                cmd.env(key, value);
            }
        }
        // SAFETY: after fork use only syscalls, with the slave already on stdin.
        // A controlling tty lets the kernel deliver Ctrl+C to the foreground job.
        unsafe {
            cmd.pre_exec(|| {
                checked(libc::setsid())?;
                checked(libc::ioctl(0, libc::TIOCSCTTY as _, 0))
            });
        }
        let child = cmd.spawn()?;
        Ok(Self {
            master,
            child: Some(child),
            closed: watch::channel(()).0,
            digit_argument: supports_digit_argument(shell),
        })
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let Some(mut child) = self.child.take() else {
            return;
        };
        // SAFETY: signal only the tty's foreground group and our unreaped child.
        unsafe {
            let group = libc::tcgetpgrp(self.master.as_raw_fd());
            if group > 0 && group != libc::getpgrp() {
                libc::killpg(group, libc::SIGHUP);
            }
            if let Some(pid) = child.id() {
                libc::kill(pid as _, libc::SIGHUP);
            }
        }
        tauri::async_runtime::spawn(async move {
            if tokio::time::timeout(Duration::from_secs(1), child.wait())
                .await
                .is_err()
            {
                let _ = child.kill().await;
            }
        });
    }
}

impl Terminals {
    pub fn stop_all(&self) {
        self.sessions.lock().unwrap().clear();
    }

    pub(crate) fn shell_editing_state(&self, id: u32) -> ShellEditingState {
        let sessions = self.sessions.lock().unwrap();
        let Some(session) = sessions.get(&id) else {
            return ShellEditingState { foreground: false, digit_argument: false };
        };
        let Some(pid) = session.child.as_ref().and_then(|child| child.id()) else {
            return ShellEditingState { foreground: false, digit_argument: false };
        };
        // SAFETY: the master fd remains open while holding the sessions lock.
        let foreground = unsafe { libc::tcgetpgrp(session.master.as_raw_fd()) == pid as libc::pid_t };
        ShellEditingState {
            foreground,
            digit_argument: foreground && session.digit_argument,
        }
    }

    // Track cd without injecting shell hooks or parsing the user's prompt.
    // When another foreground job owns the tty, leave its input alone.
    pub(crate) fn shell_cwd(&self, id: u32) -> Option<std::path::PathBuf> {
        use std::os::unix::ffi::OsStringExt;

        let sessions = self.sessions.lock().unwrap();
        let session = sessions.get(&id)?;
        let pid = session.child.as_ref()?.id()? as libc::pid_t;
        // SAFETY: the master is open and proc_pidinfo writes into a correctly
        // sized struct. Check the returned length before accessing the path.
        let info = unsafe {
            if libc::tcgetpgrp(session.master.as_raw_fd()) != pid {
                return None;
            }
            let mut info = std::mem::MaybeUninit::<libc::proc_vnodepathinfo>::zeroed();
            let size = std::mem::size_of::<libc::proc_vnodepathinfo>() as i32;
            let read = libc::proc_pidinfo(
                pid, libc::PROC_PIDVNODEPATHINFO, 0, info.as_mut_ptr().cast(), size,
            );
            if read != size {
                return None;
            }
            info.assume_init()
        };
        let bytes = info.pvi_cdir.vip_path.into_iter().flatten()
            .take_while(|&c| c != 0).map(|c| c as u8).collect();
        let cwd = std::path::PathBuf::from(std::ffi::OsString::from_vec(bytes));
        cwd.is_absolute().then_some(cwd)
    }

    // Never hold the registry lock across I/O. Dropping the session wakes pending
    // reads/writes even when another process still has the tty open.
    fn io(&self, id: u32) -> Result<(Arc<AsyncFd<File>>, watch::Receiver<()>), String> {
        let sessions = self.sessions.lock().unwrap();
        let session = sessions.get(&id).ok_or("终端已关闭")?;
        Ok((session.master.clone(), session.closed.subscribe()))
    }

    async fn read(&self, id: u32) -> Result<Vec<u8>, String> {
        let (master, mut closed) = self.io(id)?;
        let mut buf = vec![0; 32768];
        let len = tokio::select! {
            _ = closed.changed() => 0,
            result = master.async_io(Interest::READABLE, |mut file| file.read(&mut buf)) => {
                match result {
                    Err(e) if e.raw_os_error() == Some(libc::EIO) => 0,
                    other => other.map_err(|e| e.to_string())?,
                }
            }
        };
        buf.truncate(len);
        Ok(buf)
    }

    async fn write(&self, id: u32, mut bytes: &[u8]) -> Result<(), String> {
        let (master, mut closed) = self.io(id)?;
        while !bytes.is_empty() {
            let n = tokio::select! {
                _ = closed.changed() => return Ok(()),
                result = master.async_io(Interest::WRITABLE, |mut file| file.write(bytes)) => {
                    result.map_err(|e| e.to_string())?
                }
            };
            if n == 0 {
                return Err("终端写入失败".into());
            }
            bytes = &bytes[n..];
        }
        Ok(())
    }

    fn resize(&self, id: u32, cols: u16, rows: u16) -> Result<(), String> {
        let (master, _) = self.io(id)?;
        // SAFETY: the master and size are valid for the duration of ioctl.
        checked(unsafe { libc::ioctl(master.as_raw_fd(), libc::TIOCSWINSZ, &size(cols, rows)) })
            .map_err(|e| e.to_string())
    }
}

#[tauri::command]
pub async fn terminal_open(
    state: State<'_, Terminals>,
    cwd: String,
    cols: u16,
    rows: u16,
) -> Result<u32, String> {
    let cwd = Path::new(&cwd);
    if !cwd.is_absolute() || !cwd.is_dir() {
        return Err("工作区目录不存在或无法访问".into());
    }
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let session = Session::spawn(cwd, Path::new(&shell), &["-l", "-i"], size(cols, rows))
        .map_err(|e| format!("无法启动终端：{e}"))?;
    let id = state.next_id.fetch_add(1, Ordering::Relaxed);
    state.sessions.lock().unwrap().insert(id, session);
    Ok(id)
}

#[tauri::command]
pub async fn terminal_read(state: State<'_, Terminals>, id: u32) -> Result<Response, String> {
    state.read(id).await.map(Response::new)
}

#[tauri::command]
pub async fn terminal_write(state: State<'_, Terminals>, id: u32, data: String) -> Result<(), String> {
    state.write(id, data.as_bytes()).await
}

#[tauri::command]
pub fn terminal_resize(
    state: State<'_, Terminals>,
    id: u32,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    state.resize(id, cols, rows)
}

#[tauri::command]
pub fn terminal_shell_editing_state(state: State<'_, Terminals>, id: u32) -> ShellEditingState {
    state.shell_editing_state(id)
}

#[tauri::command]
pub fn terminal_close(state: State<'_, Terminals>, id: u32) {
    state.sessions.lock().unwrap().remove(&id);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open(terminals: &Terminals, id: u32, cwd: &str) {
        let session = Session::spawn(
            Path::new(cwd), Path::new("/bin/zsh"), &["-f", "-i"], size(80, 24)
        ).unwrap();
        terminals.sessions.lock().unwrap().insert(id, session);
    }

    async fn until(terminals: &Terminals, id: u32, marker: &str) -> String {
        let mut bytes = Vec::new();
        let result = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let chunk = terminals.read(id).await.unwrap();
                assert!(!chunk.is_empty(), "unexpected EOF");
                bytes.extend(chunk);
                if String::from_utf8_lossy(&bytes).contains(marker) { break; }
            }
        }).await;
        assert!(result.is_ok(), "waiting for {marker:?}, got {:?}", String::from_utf8_lossy(&bytes));
        String::from_utf8_lossy(&bytes).into_owned()
    }

    #[tokio::test]
    async fn shell_has_tty_workspace_and_resize_without_crossing_sessions() {
        let terminals = Terminals::default();
        open(&terminals, 1, "/private/tmp");
        open(&terminals, 2, "/");
        terminals.resize(1, 103, 37).unwrap();
        terminals.write(1, "test -t 0 && echo 工作区=$PWD && stty size\n".as_bytes()).await.unwrap();
        until(&terminals, 1, "工作区=/private/tmp\r\n37 103").await;
        terminals.sessions.lock().unwrap().remove(&1);
        assert!(terminals.write(1, b"pwd\n").await.is_err());
        terminals.write(2, b"echo dir=$PWD && stty size\n").await.unwrap();
        until(&terminals, 2, "dir=/\r\n24 80").await;
        terminals.write(2, b"exit\n").await.unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            while !terminals.read(2).await.unwrap().is_empty() {}
        }).await.unwrap();
    }

    #[tokio::test]
    async fn git_context_follows_cd_across_workspace_repositories() {
        use crate::git_ops::tests::{git_sync_cmd, init_repo, TempDir};

        let root = TempDir::new("terminal-git");
        for name in ["first", "second"] {
            let repo = root.path.join(name);
            init_repo(&repo);
            git_sync_cmd(&repo, &["commit", "--allow-empty", "-m", name]);
            git_sync_cmd(&repo, &["branch", &format!("feature/{name}")]);
            git_sync_cmd(&repo, &["remote", "add", "origin", "../local"]);
        }
        let terminals = Terminals::default();
        open(&terminals, 1, root.path.to_str().unwrap());
        for name in ["first", "second"] {
            terminals.write(1, format!("cd {name} && echo cwd=$PWD\n").as_bytes()).await.unwrap();
            until(&terminals, 1, &format!("/{name}\r\n")).await;
            let cwd = terminals.shell_cwd(1).unwrap();
            let context = crate::terminal_git::read_context(&cwd).await;
            assert_eq!(context.remotes, ["origin"]);
            assert_eq!(context.branches, ["main".to_string(), format!("feature/{name}")]);
            assert_eq!(context.ancestors.len(), 1);
            terminals.write(1, b"cd ..\n").await.unwrap();
        }
    }

    #[tokio::test]
    async fn closing_a_busy_terminal_wakes_pending_read_and_reaps_shell() {
        let terminals = Terminals::default();
        open(&terminals, 1, "/");
        let pid = terminals.sessions.lock().unwrap()[&1].child.as_ref().unwrap().id().unwrap();
        terminals.write(1, b"exec /bin/sh -c 'echo ready-$$; exec sleep 15'\n").await.unwrap();
        until(&terminals, 1, &format!("ready-{pid}")).await;
        let read = terminals.read(1);
        tokio::pin!(read);
        assert!(tokio::time::timeout(Duration::from_millis(50), &mut read).await.is_err());
        terminals.stop_all();
        assert!(tokio::time::timeout(Duration::from_secs(1), read).await.unwrap().unwrap().is_empty());
        tokio::time::timeout(Duration::from_secs(3), async {
            // Signal zero checks existence without sending a signal.
            while unsafe { libc::kill(pid as _, 0) } == 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }).await.unwrap();
    }

    #[tokio::test]
    async fn ctrl_c_interrupts_foreground_job_and_keeps_shell_alive() {
        let terminals = Terminals::default();
        open(&terminals, 1, "/");
        until(&terminals, 1, "\x1b[?2004h").await;
        assert_eq!(
            terminals.shell_editing_state(1),
            ShellEditingState { foreground: true, digit_argument: true },
        );
        terminals.write(1, b"/bin/sh -c 'echo ready-$$; exec sleep 15'\n").await.unwrap();
        until(&terminals, 1, "\r\nready-").await;
        assert!(terminals.shell_cwd(1).is_none());
        assert_eq!(
            terminals.shell_editing_state(1),
            ShellEditingState { foreground: false, digit_argument: false },
        );
        terminals.write(1, b"\x03").await.unwrap();
        until(&terminals, 1, "\x1b[?2004h").await;
        terminals.write(1, b"echo interrupted-$?\n").await.unwrap();
        let out = until(&terminals, 1, "\x1b[?2004h").await;
        assert!(out.contains("interrupted-130"), "unexpected output: {out:?}");
        assert_eq!(
            terminals.shell_editing_state(1),
            ShellEditingState { foreground: true, digit_argument: true },
        );
        terminals.stop_all();
        assert_eq!(
            terminals.shell_editing_state(1),
            ShellEditingState { foreground: false, digit_argument: false },
        );
    }

    #[tokio::test]
    async fn shell_prompt_supports_atomic_bulk_delete_replace_and_single_step_undo() {
        let terminals = Terminals::default();
        open(&terminals, 1, "/");
        until(&terminals, 1, "\x1b[?2004h").await;
        // Edit "echo hello world": move left 6, atomically delete "hello" (ESC 5 DEL), insert "helm".
        terminals.write(1, b"echo hello world").await.unwrap();
        until(&terminals, 1, "hello world").await;
        terminals
            .write(1, b"\x1b[D\x1b[D\x1b[D\x1b[D\x1b[D\x1b[D\x1b5\x7fhelm\r")
            .await
            .unwrap();
        let edited = until(&terminals, 1, "\x1b[?2004h").await;
        assert!(edited.contains("\r\nhelm world\r\n"), "unexpected edited output: {edited:?}");
        // Type "echo keep_me", atomically delete 7 chars (ESC 7 DEL), then restore all 7 with one Ctrl+_ (\x1f).
        terminals.write(1, b"echo keep_me").await.unwrap();
        until(&terminals, 1, "keep_me").await;
        terminals.write(1, b"\x1b7\x7f").await.unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        terminals.write(1, b"\x1f\r").await.unwrap();
        let undone = until(&terminals, 1, "\x1b[?2004h").await;
        assert!(undone.contains("\r\nkeep_me\r\n"), "unexpected undo output: {undone:?}");
        terminals.stop_all();
    }

    #[test]
    fn digit_argument_support_matches_zsh_and_bash_only() {
        assert!(supports_digit_argument(Path::new("/bin/zsh")));
        assert!(supports_digit_argument(Path::new("/opt/homebrew/bin/bash")));
        assert!(!supports_digit_argument(Path::new("/opt/homebrew/bin/fish")));
    }
}
