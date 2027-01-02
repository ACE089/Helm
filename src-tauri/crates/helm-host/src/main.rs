//! `helm-host` CLI entrypoint:
//! - `helm-host daemon [--state-dir <dir>] [--socket <path>]`
//! - `helm-host bridge [--state-dir <dir>] [--socket <path>]`
//! - `helm-host doctor [--state-dir <dir>]`
//! - `helm-host systemd-unit [--state-dir <dir>]`
//! - `helm-host version` / `--version`

use std::path::PathBuf;
use std::process::ExitCode;

use helm_host::doctor::{render_systemd_unit, run_doctor};
use helm_host::ipc::{run_bridge, HOST_VERSION};
use helm_host::store::HostStore;
use helm_host::{default_state_dir, resolve_socket_path, RunningDaemon};

struct CliArgs {
    command: String,
    state_dir: Option<PathBuf>,
    socket: Option<PathBuf>,
}

fn parse_args() -> Result<CliArgs, String> {
    let mut iter = std::env::args().skip(1);
    let Some(command) = iter.next() else {
        return Err(usage());
    };
    let mut state_dir = None;
    let mut socket = None;
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--state-dir" => {
                let val = iter
                    .next()
                    .ok_or_else(|| "缺少 --state-dir 参数值".to_owned())?;
                state_dir = Some(PathBuf::from(val));
            }
            "--socket" => {
                let val = iter
                    .next()
                    .ok_or_else(|| "缺少 --socket 参数值".to_owned())?;
                socket = Some(PathBuf::from(val));
            }
            "-h" | "--help" => return Err(usage()),
            other => return Err(format!("未知参数：{other}\n\n{}", usage())),
        }
    }
    Ok(CliArgs {
        command,
        state_dir,
        socket,
    })
}

fn usage() -> String {
    "Usage:\n  \
     helm-host daemon [--state-dir <dir>] [--socket <path>]\n  \
     helm-host bridge [--state-dir <dir>] [--socket <path>]\n  \
     helm-host doctor [--state-dir <dir>]\n  \
     helm-host systemd-unit [--state-dir <dir>]\n  \
     helm-host version"
        .to_owned()
}

#[tokio::main]
async fn main() -> ExitCode {
    let args = match parse_args() {
        Ok(a) => a,
        Err(msg) => {
            eprintln!("{msg}");
            return ExitCode::from(2);
        }
    };

    let state_dir = args.state_dir.unwrap_or_else(default_state_dir);

    match args.command.as_str() {
        "version" | "--version" | "-V" => {
            println!("helm-host {HOST_VERSION}");
            ExitCode::SUCCESS
        }
        "systemd-unit" => {
            let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("helm-host"));
            println!("{}", render_systemd_unit(&state_dir, Some(&exe)));
            ExitCode::SUCCESS
        }
        "doctor" => {
            let store = match HostStore::open(&state_dir) {
                Ok(s) => s,
                Err(err) => {
                    eprintln!("helm-host doctor failed: {}", err.message);
                    return ExitCode::FAILURE;
                }
            };
            match run_doctor(&store).await {
                Ok(report) => {
                    match serde_json::to_string_pretty(&report) {
                        Ok(json) => {
                            println!("{json}");
                            ExitCode::SUCCESS
                        }
                        Err(err) => {
                            eprintln!("helm-host doctor serialization error: {err}");
                            ExitCode::FAILURE
                        }
                    }
                }
                Err(err) => {
                    eprintln!("helm-host doctor failed: {}", err.message);
                    ExitCode::FAILURE
                }
            }
        }
        "bridge" => {
            let socket_path = resolve_socket_path(&state_dir, args.socket.as_deref());
            match run_bridge(&socket_path).await {
                Ok(()) => ExitCode::SUCCESS,
                Err(err) => {
                    eprintln!("helm-host bridge error ({}): {}", err.code, err.message);
                    ExitCode::FAILURE
                }
            }
        }
        "daemon" => {
            let daemon = match RunningDaemon::start(state_dir, args.socket).await {
                Ok(d) => d,
                Err(err) => {
                    eprintln!("helm-host daemon failed ({}): {}", err.code, err.message);
                    return ExitCode::FAILURE;
                }
            };
            eprintln!(
                "helm-host daemon {HOST_VERSION} listening on {}",
                daemon.socket_path.display()
            );
            wait_for_shutdown_signal().await;
            if let Err(err) = daemon.shutdown().await {
                eprintln!("helm-host shutdown error: {}", err.message);
                return ExitCode::FAILURE;
            }
            ExitCode::SUCCESS
        }
        other => {
            eprintln!("未知子命令：{other}\n\n{}", usage());
            ExitCode::from(2)
        }
    }
}

#[cfg(unix)]
static SHUTDOWN_REQUESTED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[cfg(unix)]
extern "C" fn handle_shutdown_signal(_sig: libc::c_int) {
    SHUTDOWN_REQUESTED.store(true, std::sync::atomic::Ordering::SeqCst);
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        unsafe {
            libc::signal(libc::SIGINT, handle_shutdown_signal as *const () as libc::sighandler_t);
            libc::signal(libc::SIGTERM, handle_shutdown_signal as *const () as libc::sighandler_t);
        }
        while !SHUTDOWN_REQUESTED.load(std::sync::atomic::Ordering::SeqCst) {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    }
    #[cfg(not(unix))]
    {
        std::future::pending::<()>().await;
    }
}
