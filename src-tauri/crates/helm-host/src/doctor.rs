//! Host diagnostics (`helm-host doctor`) and user systemd unit generator
//! (`helm-host systemd-unit`), never escalating privileges or mutating system config.

use std::collections::HashMap;
use std::ffi::CString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tokio::process::Command;

use helm_core::headless_ops::{
    build_clean_path, is_executable_file, resolve_git_bin, resolve_login_shell, LoopbackGuardClient,
};
use helm_core::protocol::{
    CoreError, HostCapabilities, HostDoctorCheck, HostDoctorReport, IsolationMode, RemoteAgentId,
    CLOUD_PROTOCOL_VERSION,
};

use crate::store::{now_ms, HostStore};

const PROBE_TIMEOUT: Duration = Duration::from_secs(4);
const LOW_DISK_THRESHOLD_BYTES: u64 = 1_073_741_824; // 1 GiB

pub fn current_system_user() -> String {
    if let Ok(u) = std::env::var("USER") {
        if !u.trim().is_empty() {
            return u;
        }
    }
    if let Ok(u) = std::env::var("LOGNAME") {
        if !u.trim().is_empty() {
            return u;
        }
    }
    unsafe {
        let uid = libc::geteuid();
        let pw = libc::getpwuid(uid);
        if !pw.is_null() && !(*pw).pw_name.is_null() {
            if let Ok(name) = std::ffi::CStr::from_ptr((*pw).pw_name).to_str() {
                if !name.is_empty() {
                    return name.to_owned();
                }
            }
        }
    }
    "unknown".to_owned()
}

/// Detects whether an OS-level isolation boundary (`osSandbox`) is verified on this host.
/// Fails closed to `SingleUserScrubbed` unless explicitly configured/verified.
pub fn detect_isolation_mode() -> (IsolationMode, String) {
    if std::env::var("HELM_HOST_OS_SANDBOX")
        .ok()
        .is_some_and(|v| matches!(v.trim(), "1" | "true" | "yes"))
    {
        return (
            IsolationMode::OsSandbox,
            "已检测到独立 OS 沙箱边界（HELM_HOST_OS_SANDBOX）".to_owned(),
        );
    }
    (
        IsolationMode::SingleUserScrubbed,
        "当前以单用户常驻服务运行：已为智能体与测试子进程清洗推送凭据与 Git 钩子，但在同一系统用户下默认关闭自动推送，需在主机设置中显式开启"
            .to_owned(),
    )
}

pub fn disk_free_bytes(path: &Path) -> Option<u64> {
    let target = if path.exists() {
        path
    } else {
        path.parent().unwrap_or(Path::new("/"))
    };
    let c_path = CString::new(target.to_string_lossy().as_bytes()).ok()?;
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) };
    if rc != 0 {
        return None;
    }
    #[allow(clippy::unnecessary_cast)]
    Some((stat.f_bavail as u64).saturating_mul(stat.f_frsize as u64))
}

async fn run_probe_cmd(bin: &str, args: &[&str]) -> Option<(bool, String, String)> {
    let fut = Command::new(bin)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .output();
    let out = tokio::time::timeout(PROBE_TIMEOUT, fut).await.ok()?.ok()?;
    Some((
        out.status.success(),
        String::from_utf8_lossy(&out.stdout).trim().to_owned(),
        String::from_utf8_lossy(&out.stderr).trim().to_owned(),
    ))
}

pub fn find_in_path(bin_name: &str, path_var: &str) -> Option<PathBuf> {
    if Path::new(bin_name).is_absolute() {
        let p = PathBuf::from(bin_name);
        return is_executable_file(&p).then_some(p);
    }
    std::env::split_paths(path_var)
        .map(|d| d.join(bin_name))
        .find(|p| is_executable_file(p))
}

pub fn effective_service_path() -> String {
    let home = dirs::home_dir().map(|p| p.to_string_lossy().into_owned());
    let current = std::env::var("PATH").ok();
    build_clean_path(home.as_deref(), current.as_deref())
}

pub async fn probe_capabilities(state_dir: &Path) -> HostCapabilities {
    let os = if cfg!(target_os = "linux") {
        "linux"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "unknown"
    }
    .to_owned();
    let arch = std::env::consts::ARCH.to_owned();
    let user = current_system_user();
    let service_path = effective_service_path();
    let (isolation_mode, isolation_detail) = detect_isolation_mode();

    // Git check
    let git_bin = resolve_git_bin(Some(&service_path));
    let (git_available, git_version) =
        if let Some((true, out, _)) = run_probe_cmd(&git_bin.to_string_lossy(), &["--version"]).await
        {
            (true, Some(out))
        } else {
            (false, None)
        };

    // systemd --user & loginctl linger (Linux only; cleanly reported on macOS)
    let (systemd_user_available, linger_enabled, linger_detail, service_active) =
        if cfg!(target_os = "linux") {
            let sd_ok = run_probe_cmd("systemctl", &["--user", "is-system-running"])
                .await
                .is_some();
            let active = run_probe_cmd("systemctl", &["--user", "is-active", "helm-host.service"])
                .await
                .is_some_and(|(ok, out, _)| ok && out == "active");
            let (linger, detail) = match run_probe_cmd(
                "loginctl",
                &["show-user", &user, "-p", "Linger", "--value"],
            )
            .await
            {
                Some((true, out, _)) if out.eq_ignore_ascii_case("yes") => {
                    (Some(true), Some("已启用 systemd linger，登出后常驻任务可继续运行".to_owned()))
                }
                Some((true, out, _)) => (
                    Some(false),
                    Some(format!(
                        "loginctl Linger={out}：用户登出后常驻服务可能被系统终止，请执行 `loginctl enable-linger {user}`"
                    )),
                ),
                _ => (
                    None,
                    Some("无法查询 loginctl linger 状态，请确认主机具备常驻运行能力".to_owned()),
                ),
            };
            (sd_ok, linger, detail, active)
        } else {
            (
                false,
                None,
                Some("当前主机为非 Linux 平台（无 systemd 用户服务），请单独验证退出登录与系统休眠策略".to_owned()),
                true,
            )
        };

    // Host-local ClaudeGuard check (never forwards Mac tokens)
    let guard_available = LoopbackGuardClient::from_env().cli_env().await.is_ok();

    // Detect installed agents without invoking any real model requests
    let mut supported_agents = Vec::new();
    for (agent, bin_name, env_override) in [
        (RemoteAgentId::Codex, "codex", "HELM_HOST_CODEX_BIN"),
        (RemoteAgentId::Claude, "claude", "HELM_HOST_CLAUDE_BIN"),
        (RemoteAgentId::Opencode, "opencode", "HELM_HOST_OPENCODE_BIN"),
        (RemoteAgentId::Pi, "pi", "HELM_HOST_PI_BIN"),
        (RemoteAgentId::Kimi, "kimi", "HELM_HOST_KIMI_BIN"),
    ] {
        let override_ok = std::env::var(env_override)
            .ok()
            .filter(|s| !s.trim().is_empty())
            .is_some_and(|p| is_executable_file(Path::new(&p)));
        if override_ok || find_in_path(bin_name, &service_path).is_some() {
            supported_agents.push(agent);
        }
    }

    HostCapabilities {
        os,
        arch,
        host_version: env!("CARGO_PKG_VERSION").to_owned(),
        protocol_version: CLOUD_PROTOCOL_VERSION,
        systemd_user_available,
        linger_enabled,
        linger_detail,
        service_active,
        git_available,
        git_version,
        disk_free_bytes: disk_free_bytes(state_dir),
        isolation_mode,
        isolation_detail: Some(isolation_detail),
        supported_agents,
        guard_available,
        system_user: Some(user),
        service_path: Some(service_path),
    }
}

pub fn render_systemd_unit(state_dir: &Path, bin_path: Option<&Path>) -> String {
    let exe = bin_path
        .map(|p| p.to_string_lossy().into_owned())
        .or_else(|| {
            std::env::current_exe()
                .ok()
                .map(|p| p.to_string_lossy().into_owned())
        })
        .unwrap_or_else(|| "%h/.local/bin/helm-host".to_owned());
    let state = state_dir.to_string_lossy();
    format!(
        "[Unit]\n\
Description=Helm Remote Host Daemon\n\
After=network-online.target\n\
\n\
[Service]\n\
Type=simple\n\
ExecStart={exe} daemon --state-dir {state}\n\
Restart=on-failure\n\
RestartSec=3\n\
NoNewPrivileges=true\n\
UMask=0077\n\
\n\
[Install]\n\
WantedBy=default.target\n"
    )
}

pub async fn run_doctor(store: &HostStore) -> Result<HostDoctorReport, CoreError> {
    let meta = store.host_meta()?;
    let caps = probe_capabilities(store.state_dir()).await;
    let mut checks = Vec::new();

    // 1. Daemon / linger check
    let (linger_status, linger_msg, linger_fix) = if caps.os == "linux" {
        match caps.linger_enabled {
            Some(true) => (
                "ok",
                "systemd 用户服务已启用 linger，登出后后台任务可继续运行".to_owned(),
                None,
            ),
            Some(false) => (
                "warn",
                caps.linger_detail
                    .clone()
                    .unwrap_or_else(|| "未启用 systemd linger，退出 SSH 后可能中断任务".to_owned()),
                Some(format!(
                    "由系统管理员或本机终端执行：loginctl enable-linger {}",
                    caps.system_user.as_deref().unwrap_or("$USER")
                )),
            ),
            None => (
                "warn",
                caps.linger_detail
                    .clone()
                    .unwrap_or_else(|| "缺少常驻服务能力检测信息".to_owned()),
                Some("请检查 systemd --user 或由管理员预装常驻服务".to_owned()),
            ),
        }
    } else {
        (
            "ok",
            format!("当前运行平台：{} / {}", caps.os, caps.arch),
            None,
        )
    };
    checks.push(HostDoctorCheck {
        id: "daemon_linger".to_owned(),
        label: "常驻运行能力".to_owned(),
        status: linger_status.to_owned(),
        detail: linger_msg,
        remediation: linger_fix,
    });

    // 2. Isolation & auto-push boundary check
    let auto_push_allowed = store.allows_unattended_auto_push(caps.isolation_mode)?;
    checks.push(HostDoctorCheck {
        id: "isolation_boundary".to_owned(),
        label: "无人值守发布隔离".to_owned(),
        status: if caps.isolation_mode == IsolationMode::OsSandbox {
            "ok".to_owned()
        } else {
            "warn".to_owned()
        },
        detail: if caps.isolation_mode == IsolationMode::OsSandbox {
            "已启用 OS 级隔离（osSandbox）".to_owned()
        } else if auto_push_allowed {
            "单用户清洗模式（singleUserScrubbed），已在主机策略中显式开启自动推送到新任务分支"
                .to_owned()
        } else {
            "单用户清洗模式（singleUserScrubbed），默认仅允许提交后待确认（自动推送已关闭）"
                .to_owned()
        },
        remediation: None,
    });

    // 3. Git check
    checks.push(HostDoctorCheck {
        id: "git".to_owned(),
        label: "Git 工具".to_owned(),
        status: if caps.git_available { "ok" } else { "warn" }.to_owned(),
        detail: if let Some(ver) = &caps.git_version {
            ver.clone()
        } else {
            "未检测到 git（仅支持普通文件夹快照与无 Git 工作流）".to_owned()
        },
        remediation: (!caps.git_available).then(|| "如需 Git 工作副本与分支发布，请安装 git".to_owned()),
    });

    // 4. Disk space check
    let (disk_status, disk_detail) = match caps.disk_free_bytes {
        Some(free) if free < LOW_DISK_THRESHOLD_BYTES => (
            "warn",
            format!("可用磁盘空间不足（剩余 {} MiB）", free / (1024 * 1024)),
        ),
        Some(free) => (
            "ok",
            format!("状态目录所在磁盘剩余 {:.1} GiB", free as f64 / 1_073_741_824.0),
        ),
        None => ("warn", "无法检测可用磁盘空间".to_owned()),
    };
    checks.push(HostDoctorCheck {
        id: "disk".to_owned(),
        label: "磁盘空间".to_owned(),
        status: disk_status.to_owned(),
        detail: disk_detail,
        remediation: None,
    });

    // 5. Shell check
    let env_map: HashMap<String, String> = std::env::vars().collect();
    let shell = resolve_login_shell(&env_map);
    checks.push(HostDoctorCheck {
        id: "shell".to_owned(),
        label: "执行 Shell".to_owned(),
        status: "ok".to_owned(),
        detail: format!("使用 {shell}"),
        remediation: None,
    });

    Ok(HostDoctorReport {
        host_id: meta.host_id,
        checked_at_ms: now_ms(),
        capabilities: caps,
        checks,
        systemd_unit_snippet: Some(render_systemd_unit(store.state_dir(), None)),
    })
}
