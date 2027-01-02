//! End-to-end integration tests for the Mac-side `CloudManager`, OpenSSH stdio
//! transport, host registry, bidirectional sync orchestrator (Git & No-Git),
//! incremental `sinceSeq` catch-up, and dropped-receipt idempotent reconciliation
//! against a REAL `helm-host` daemon + bridge process.

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command as StdCommand, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use helm_core::protocol::{
    AgentConfigApplyRequest, AgentConfigScope, CloudHostInput, CloudHostPatch,
    CloudHostStatusEvent, HostConnectionState, HostSshConfig, ManagedProviderMutation,
    RemoteAgentId, RemotePermissionMode, RequestId, RequestReceiptStatus, SequencedCloudEvent,
    SyncApplyRequest, SyncConflictResolution, SyncDiffKind, SyncDirection, SyncItemSelection,
    SyncOpenWorktreeRequest, SyncPreviewRequest, SyncResolutionAction, SyncResolveConflictRequest,
    WorkflowTemplateId, WorkspaceCreateRequest, WorkspaceEntryMode,
};
use helm_lib::remote::ssh_transport::build_ssh_args;
use helm_lib::remote::{CloudManager, TransportConfig};

static TEST_SEQ: AtomicU64 = AtomicU64::new(1);

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let n = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        // Keep paths short so macOS Unix domain socket paths stay well under the 104-byte sun_path limit.
        let base = if Path::new("/tmp").is_dir() {
            PathBuf::from("/tmp")
        } else {
            std::env::temp_dir()
        };
        let path = base.join(format!("hrc-{prefix}-{}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("create temp test dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

/// Locates the workspace `helm-host` binary (or builds it once offline into an
/// isolated target directory if invoked via bare `cargo test` on a cold checkout).
fn find_helm_host_bin() -> PathBuf {
    static BIN: OnceLock<PathBuf> = OnceLock::new();
    BIN.get_or_init(|| {
        if let Ok(exe) = std::env::current_exe() {
            for ancestor in exe.ancestors().skip(1).take(8) {
                let candidate = ancestor.join("helm-host");
                if candidate.is_file() {
                    return candidate;
                }
            }
        }
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        for profile in ["debug", "release"] {
            let candidate = manifest_dir.join("target").join(profile).join("helm-host");
            if candidate.is_file() {
                return candidate;
            }
        }
        let fallback_target = manifest_dir.join("target").join("test-host-bin");
        let built = fallback_target.join("debug").join("helm-host");
        if built.is_file() {
            return built;
        }
        let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".to_owned());
        let status = StdCommand::new(cargo)
            .args([
                "build",
                "-p",
                "helm-host",
                "--offline",
                "--target-dir",
                &fallback_target.to_string_lossy(),
                "--manifest-path",
                &manifest_dir.join("Cargo.toml").to_string_lossy(),
            ])
            .status()
            .expect("spawn cargo build -p helm-host");
        assert!(status.success(), "cargo build -p helm-host failed");
        assert!(built.is_file(), "helm-host binary missing after build");
        built
    })
    .clone()
}

fn write_executable(path: &Path, content: &str) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).expect("create script parent");
    }
    fs::write(path, content).expect("write script");
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).expect("chmod +x");
}

struct RealHostHarness {
    _root: TempDirGuard,
    daemon: Child,
    daemon_pid: u32,
    host_bin: PathBuf,
    state_dir: PathBuf,
    app_data_dir: PathBuf,
    fake_home: PathBuf,
    mock_ssh: PathBuf,
    fault_ssh: PathBuf,
}

impl RealHostHarness {
    async fn start(label: &str) -> Self {
        let root = TempDirGuard::new(label);
        let state_dir = root.path().join("host_state");
        let app_data_dir = root.path().join("mac_app_data");
        let fake_home = root.path().join("fake_home");
        let fake_bin = root.path().join("fake_bin");
        fs::create_dir_all(&state_dir).unwrap();
        fs::create_dir_all(&app_data_dir).unwrap();
        fs::create_dir_all(fake_home.join(".claude")).unwrap();
        fs::create_dir_all(&fake_bin).unwrap();

        // Fake `claude` & `codex` CLIs so agent detection NEVER touches real CLIs or credentials.
        let fake_claude = fake_bin.join("claude");
        write_executable(
            &fake_claude,
            "#!/bin/sh\n\
             if [ \"$1\" = \"--version\" ]; then echo \"2.1.0 (Claude Code mock)\"; exit 0; fi\n\
             if [ \"$1\" = \"auth\" ] && [ \"$2\" = \"status\" ]; then echo '{\"loggedIn\":false}'; exit 0; fi\n\
             exit 0\n",
        );
        let fake_codex = fake_bin.join("codex");
        write_executable(
            &fake_codex,
            "#!/bin/sh\n\
             if [ \"$1\" = \"--version\" ]; then echo \"codex-cli 0.99.0-mock\"; exit 0; fi\n\
             exit 0\n",
        );

        // Mock SSH wrapper: honors the last argv (the exact `helm-host bridge ...` command).
        let mock_ssh = root.path().join("mock_ssh.sh");
        write_executable(
            &mock_ssh,
            "#!/bin/sh\n\
             for last; do :; done\n\
             exec sh -c \"$last\"\n",
        );

        // Fault-injecting mock SSH wrapper: lets the daemon execute `DROP_RESPONSE_FOR_METHOD`,
        // waits for the daemon's Response frame, then drops the channel BEFORE delivering it.
        let fault_ssh = root.path().join("fault_ssh.py");
        write_executable(
            &fault_ssh,
            r#"#!/usr/bin/env python3
import json, os, subprocess, sys, threading

remote_cmd = sys.argv[-1]
drop_method = os.environ.get("DROP_RESPONSE_FOR_METHOD", "")
proc = subprocess.Popen(
    ["sh", "-c", remote_cmd],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    stderr=sys.stderr,
    bufsize=0,
)
drop_ids = set()
lock = threading.Lock()

def pump_in():
    for raw in sys.stdin.buffer:
        try:
            frame = json.loads(raw.decode("utf-8"))
            if drop_method and frame.get("frame") == "request" and frame.get("method") == drop_method:
                with lock:
                    drop_ids.add(frame.get("id"))
        except Exception:
            pass
        try:
            proc.stdin.write(raw)
            proc.stdin.flush()
        except Exception:
            break
    try:
        proc.stdin.close()
    except Exception:
        pass

t = threading.Thread(target=pump_in, daemon=True)
t.start()

for raw in proc.stdout:
    try:
        frame = json.loads(raw.decode("utf-8"))
        if frame.get("frame") == "response":
            with lock:
                if frame.get("id") in drop_ids:
                    proc.terminate()
                    os._exit(1)
    except Exception:
        pass
    sys.stdout.buffer.write(raw)
    sys.stdout.buffer.flush()

sys.exit(proc.wait())
"#,
        );

        let host_bin = find_helm_host_bin();
        let daemon = StdCommand::new(&host_bin)
            .args(["daemon", "--state-dir", &state_dir.to_string_lossy()])
            .env("HOME", &fake_home)
            .env("CLAUDE_CONFIG_DIR", fake_home.join(".claude"))
            .env("XDG_STATE_HOME", root.path().join("xdg_state"))
            .env("HELM_HOST_CLAUDE_BIN", &fake_claude)
            .env("HELM_HOST_CODEX_BIN", &fake_codex)
            // Point Guard port to an unused port so daemon never talks to any running local Guard.
            .env("CLAUDE_GUARD_UI_PORT", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn helm-host daemon");
        let daemon_pid = daemon.id();

        let socket_path = state_dir.join("helm_host.ipc");
        for _ in 0..100 {
            if socket_path.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(
            socket_path.exists(),
            "helm-host daemon failed to bind {}",
            socket_path.display()
        );

        Self {
            _root: root,
            daemon,
            daemon_pid,
            host_bin,
            state_dir,
            app_data_dir,
            fake_home,
            mock_ssh,
            fault_ssh,
        }
    }

    fn root(&self) -> &Path {
        self._root.path()
    }

    fn is_daemon_alive(&self) -> bool {
        unsafe { libc::kill(self.daemon_pid as libc::pid_t, 0) == 0 }
    }

    fn ssh_config(&self) -> HostSshConfig {
        HostSshConfig {
            ssh_target: "devbox.example.com".to_owned(),
            port: Some(2222),
            user: Some("builder".to_owned()),
            identity_file: None,
            jump_host: None,
            remote_bin_path: Some(self.host_bin.to_string_lossy().into_owned()),
            state_dir: Some(self.state_dir.to_string_lossy().into_owned()),
        }
    }

    fn normal_transport(&self) -> TransportConfig {
        TransportConfig {
            ssh_binary_override: Some(self.mock_ssh.clone()),
            extra_env: std::collections::HashMap::new(),
            rpc_timeout: Some(Duration::from_secs(15)),
            handshake_timeout: Some(Duration::from_secs(10)),
        }
    }

    fn fault_transport(&self, drop_method: &str) -> TransportConfig {
        let mut extra_env = std::collections::HashMap::new();
        extra_env.insert(
            "DROP_RESPONSE_FOR_METHOD".to_owned(),
            drop_method.to_owned(),
        );
        TransportConfig {
            ssh_binary_override: Some(self.fault_ssh.clone()),
            extra_env,
            rpc_timeout: Some(Duration::from_secs(15)),
            handshake_timeout: Some(Duration::from_secs(10)),
        }
    }

    fn new_manager(
        &self,
        transport: TransportConfig,
    ) -> (
        Arc<CloudManager>,
        Arc<Mutex<Vec<CloudHostStatusEvent>>>,
        Arc<Mutex<Vec<SequencedCloudEvent>>>,
    ) {
        let statuses = Arc::new(Mutex::new(Vec::new()));
        let events = Arc::new(Mutex::new(Vec::new()));
        let st = Arc::clone(&statuses);
        let ev = Arc::clone(&events);
        let mgr = CloudManager::with_transport(
            &self.app_data_dir,
            transport,
            Arc::new(move |s| st.lock().unwrap().push(s)),
            Arc::new(move |e| ev.lock().unwrap().push(e)),
        );
        (mgr, statuses, events)
    }
}

impl Drop for RealHostHarness {
    fn drop(&mut self) {
        unsafe {
            libc::kill(self.daemon_pid as libc::pid_t, libc::SIGTERM);
        }
        let _ = self.daemon.wait();
    }
}

fn run_git(dir: &Path, args: &[&str]) -> String {
    let out = StdCommand::new("git")
        .args(args)
        .current_dir(dir)
        .env("GIT_AUTHOR_NAME", "Test User")
        .env("GIT_AUTHOR_EMAIL", "test@example.com")
        .env("GIT_COMMITTER_NAME", "Test User")
        .env("GIT_COMMITTER_EMAIL", "test@example.com")
        .output()
        .expect("spawn git");
    assert!(
        out.status.success(),
        "git {:?} in {} failed: {}",
        args,
        dir.display(),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

// ---------------------------------------------------------------------------
// 1. OpenSSH Args & Host Registry Invariants
// ---------------------------------------------------------------------------

#[test]
fn ssh_args_and_registry_persistence_invariants() {
    let ssh = HostSshConfig {
        ssh_target: "gpu.example.com".to_owned(),
        port: Some(2222),
        user: Some("devuser".to_owned()),
        identity_file: Some("/path/to/id_ed25519".to_owned()),
        jump_host: Some("bastion.example.com".to_owned()),
        remote_bin_path: Some("/usr/local/bin/helm-host".to_owned()),
        state_dir: Some("/var/lib/helm-host".to_owned()),
    };
    let args = build_ssh_args(&ssh).expect("valid ssh args");
    assert!(args.contains(&"-T".to_owned()));
    assert!(args.contains(&"BatchMode=yes".to_owned()));
    assert!(args.contains(&"ServerAliveInterval=15".to_owned()));
    assert!(args.contains(&"ServerAliveCountMax=3".to_owned()));
    assert!(args.contains(&"2222".to_owned()));
    assert!(args.contains(&"devuser".to_owned()));
    assert!(args.contains(&"bastion.example.com".to_owned()));
    assert_eq!(args[args.len() - 3], "--");
    assert_eq!(args[args.len() - 2], "gpu.example.com");
    assert_eq!(
        args[args.len() - 1],
        "'/usr/local/bin/helm-host' bridge --state-dir '/var/lib/helm-host'"
    );

    // Reject option-injection attempts.
    for bad in [
        HostSshConfig {
            ssh_target: "-oProxyCommand=evil".to_owned(),
            ..Default::default()
        },
        HostSshConfig {
            ssh_target: "ok.example.com".to_owned(),
            user: Some("-evil".to_owned()),
            ..Default::default()
        },
        HostSshConfig {
            ssh_target: "ok.example.com".to_owned(),
            jump_host: Some("-oStrictHostKeyChecking=no".to_owned()),
            ..Default::default()
        },
        HostSshConfig {
            ssh_target: "ok.example.com".to_owned(),
            port: Some(0),
            ..Default::default()
        },
    ] {
        assert!(build_ssh_args(&bad).is_err(), "should reject {bad:?}");
    }

    // Registry persistence: stable hostId + Decision #10 default false.
    let tmp = TempDirGuard::new("registry");
    let mgr1 = CloudManager::new(
        tmp.path(),
        Arc::new(|_| {}),
        Arc::new(|_| {}),
    );
    let added = mgr1
        .add_host(CloudHostInput {
            label: "GPU Box".to_owned(),
            ssh: ssh.clone(),
            allow_single_user_auto_push: None,
            max_permission_ceiling: None,
        })
        .expect("add host");
    assert!(
        !added.allow_single_user_auto_push,
        "Decision #10: single-user auto-push must default to false"
    );
    assert_eq!(added.connection_state, HostConnectionState::Disconnected);

    // Reload from disk and verify stable hostId survives SSH alias/label edits.
    let mgr2 = CloudManager::new(
        tmp.path(),
        Arc::new(|_| {}),
        Arc::new(|_| {}),
    );
    let listed = mgr2.list_hosts();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].host_id, added.host_id);
    assert_eq!(listed[0].ssh.ssh_target, "gpu.example.com");

    let registry_file = tmp.path().join("cloud_hosts_registry.json");
    assert!(registry_file.is_file());
    let raw = fs::read_to_string(&registry_file).unwrap();
    assert!(raw.contains(added.host_id.as_str()));
}

// ---------------------------------------------------------------------------
// 2. Connect -> Doctor -> Remote Agent Config Status/Preview/Apply (Redacted)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn end_to_end_connect_doctor_agent_config_and_redaction() {
    let harness = RealHostHarness::start("agent-cfg").await;
    let (mgr, statuses, events) = harness.new_manager(harness.normal_transport());

    let host = mgr
        .add_host(CloudHostInput {
            label: "Linux Builder".to_owned(),
            ssh: harness.ssh_config(),
            allow_single_user_auto_push: None,
            max_permission_ceiling: Some(RemotePermissionMode::AcceptEdits),
        })
        .expect("add host");
    assert!(!host.allow_single_user_auto_push);

    let connected = mgr.connect_host(&host.host_id).await.expect("connect_host");
    assert_eq!(connected.connection_state, HostConnectionState::Connected);
    assert!(connected.capabilities.is_some());

    let doctor = mgr.doctor_host(&host.host_id).await.expect("doctor_host");
    assert_eq!(doctor.host_id, host.host_id);
    assert!(!doctor.checks.is_empty());

    // Status -> Preview -> Apply with a write-only fake API key.
    let initial = mgr
        .agent_config_status(&host.host_id, AgentConfigScope::Host, None)
        .await
        .expect("agent_config_status");
    let claude = initial
        .iter()
        .find(|s| s.agent == RemoteAgentId::Claude)
        .expect("claude agent entry");
    assert_eq!(claude.host_id, host.host_id);
    assert!(claude.bin_path.is_some(), "fake claude bin should be detected");

    let fake_secret = "sk-test-never-echo-9876";
    let apply_req = AgentConfigApplyRequest {
        host_id: host.host_id.clone(),
        scope: AgentConfigScope::Host,
        project_id: None,
        agent: RemoteAgentId::Claude,
        expected_revision: claude.config_revision.clone(),
        bin_path: None,
        model: Some("sonnet".to_owned()),
        effort: Some("high".to_owned()),
        permission_mode: Some(RemotePermissionMode::AcceptEdits),
        commit_gen_model: None,
        commit_gen_effort: None,
        api_key: None,
        remove_api_key: None,
        managed_provider: Some(ManagedProviderMutation {
            base_url: Some("https://api.example.com/v1".to_owned()),
            model: Some("sonnet".to_owned()),
            route: Some("direct".to_owned()),
            api_key: Some(fake_secret.to_owned()),
            remove_api_key: None,
        }),
    };

    let preview = mgr
        .agent_config_preview(apply_req.clone())
        .await
        .expect("agent_config_preview");
    let preview_json = serde_json::to_string(&preview).unwrap();
    assert!(
        !preview_json.contains(fake_secret),
        "raw secret must NEVER appear in AgentConfigPreview"
    );

    let applied = mgr
        .agent_config_apply(apply_req)
        .await
        .expect("agent_config_apply");
    let applied_json = serde_json::to_string(&applied).unwrap();
    assert!(
        !applied_json.contains(fake_secret),
        "raw secret must NEVER appear in AgentConfigStatus"
    );
    let provider = applied
        .managed_provider
        .as_ref()
        .expect("redacted managed provider summary");
    assert!(provider.configured);
    assert_eq!(provider.key_tail.as_deref(), Some("****9876"));

    // Verify local registry and emitted events never received the raw secret.
    let reg_raw = fs::read_to_string(harness.app_data_dir.join("cloud_hosts_registry.json")).unwrap();
    assert!(!reg_raw.contains(fake_secret));
    let events_json = serde_json::to_string(&*events.lock().unwrap()).unwrap();
    assert!(!events_json.contains(fake_secret));

    // Verify isolated `~/.claude/settings.json` was updated inside fake_home, NOT user home.
    let isolated_settings = harness.fake_home.join(".claude").join("settings.json");
    assert!(
        isolated_settings.is_file(),
        "isolated CLAUDE_CONFIG_DIR/settings.json should exist"
    );

    // Redetect & login_start smoke checks.
    let redetected = mgr
        .agent_redetect(&host.host_id)
        .await
        .expect("agent_redetect");
    assert!(redetected.iter().any(|s| s.agent == RemoteAgentId::Codex));
    let login = mgr
        .agent_login_start(&host.host_id, RemoteAgentId::Claude)
        .await
        .expect("agent_login_start");
    assert_eq!(login.host_id, host.host_id);
    assert!(
        login
            .command_hint
            .as_deref()
            .is_some_and(|s| !s.is_empty())
    );

    // Policy update propagates over live connection without changing hostId.
    let updated = mgr
        .update_host(CloudHostPatch {
            host_id: host.host_id.clone(),
            label: Some("Linux Builder Renamed".to_owned()),
            ssh: None,
            allow_single_user_auto_push: Some(true),
            max_permission_ceiling: None,
        })
        .await
        .expect("update_host");
    assert_eq!(updated.host_id, host.host_id);
    assert!(updated.allow_single_user_auto_push);

    assert!(
        statuses
            .lock()
            .unwrap()
            .iter()
            .any(|s| s.connection_state == HostConnectionState::Connected)
    );
    mgr.disconnect_all_local_bridges();
}

// ---------------------------------------------------------------------------
// 3. Disconnect & App Exit Leave Daemon Alive + Reconnect `sinceSeq` Catch-Up
// ---------------------------------------------------------------------------

#[tokio::test]
async fn disconnect_and_app_exit_keep_daemon_alive_and_reconnect_catches_up_events() {
    let harness = RealHostHarness::start("catchup").await;
    let (mgr1, _, events1) = harness.new_manager(harness.normal_transport());

    let host = mgr1
        .add_host(CloudHostInput {
            label: "Daemon Survival Box".to_owned(),
            ssh: harness.ssh_config(),
            allow_single_user_auto_push: None,
            max_permission_ceiling: None,
        })
        .unwrap();
    mgr1.connect_host(&host.host_id).await.unwrap();

    // Create workspace #1 while connected so seq advances.
    let dir1 = harness.root().join("remote_dir_1");
    fs::create_dir_all(&dir1).unwrap();
    let (ws1, receipt1) = mgr1
        .create_workspace(WorkspaceCreateRequest {
            request_id: RequestId::from("req-ws-1"),
            host_id: host.host_id.clone(),
            project_name: "Alpha".to_owned(),
            task_title: "Initial".to_owned(),
            entry_mode: WorkspaceEntryMode::CreateFromFolder,
            local_root_path: None,
            remote_project_root: Some(dir1.to_string_lossy().into_owned()),
            remote_task_path: Some(dir1.to_string_lossy().into_owned()),
            git_base_ref: None,
            selected_repo_rel_paths: None,
            selected_draft_paths: None,
            include_unpushed_commits: Some(false),
            file_only_fallback: Some(false),
        })
        .await
        .expect("create ws1");
    assert_eq!(receipt1.status, RequestReceiptStatus::Confirmed);

    // Wait briefly for live event delivery and capture seq before disconnect.
    tokio::time::sleep(Duration::from_millis(100)).await;
    let seq_before_disconnect = mgr1
        .list_hosts()
        .into_iter()
        .find(|h| h.host_id == host.host_id)
        .unwrap()
        .last_event_seq;
    assert!(seq_before_disconnect >= 1);
    assert!(events1.lock().unwrap().iter().any(|event| {
        matches!(&event.payload, helm_core::protocol::CloudEventPayload::WorkspaceUpdated { workspace }
            if workspace.host_id == host.host_id && workspace.host_label == host.label)
    }));

    // Simulate Mac desktop app exit (`RunEvent::Exit`): close ONLY local SSH bridges!
    mgr1.disconnect_all_local_bridges();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(
        harness.is_daemon_alive(),
        "closing Mac local SSH bridges MUST NEVER kill remote helm-host daemon"
    );

    // While Mac client #1 is disconnected, another client performs mutations on the live daemon.
    let other_app_dir = harness.root().join("other_client_data");
    fs::create_dir_all(&other_app_dir).unwrap();
    let other_mgr = CloudManager::with_transport(
        &other_app_dir,
        harness.normal_transport(),
        Arc::new(|_| {}),
        Arc::new(|_| {}),
    );
    let other_host = other_mgr
        .add_host(CloudHostInput {
            label: "Other Client".to_owned(),
            ssh: harness.ssh_config(),
            allow_single_user_auto_push: None,
            max_permission_ceiling: None,
        })
        .unwrap();
    other_mgr.connect_host(&other_host.host_id).await.unwrap();

    let dir2 = harness.root().join("remote_dir_2");
    fs::create_dir_all(&dir2).unwrap();
    let (ws2, _) = other_mgr
        .create_workspace(WorkspaceCreateRequest {
            request_id: RequestId::from("req-ws-2"),
            host_id: other_host.host_id.clone(),
            project_name: "Beta".to_owned(),
            task_title: "Created While Offline".to_owned(),
            entry_mode: WorkspaceEntryMode::CreateFromFolder,
            local_root_path: None,
            remote_project_root: Some(dir2.to_string_lossy().into_owned()),
            remote_task_path: Some(dir2.to_string_lossy().into_owned()),
            git_base_ref: None,
            selected_repo_rel_paths: None,
            selected_draft_paths: None,
            include_unpushed_commits: Some(false),
            file_only_fallback: Some(false),
        })
        .await
        .expect("create ws2 while offline");
    other_mgr.disconnect_all_local_bridges();

    // Reopen Mac client from persisted `app_data_dir` and reconnect -> must catch up missed events!
    let (mgr2, _, events2) = harness.new_manager(harness.normal_transport());
    mgr2.connect_host(&host.host_id).await.expect("reconnect");
    tokio::time::sleep(Duration::from_millis(150)).await;

    let caught_up: Vec<SequencedCloudEvent> = events2.lock().unwrap().clone();
    assert!(
        caught_up.iter().any(|e| e.seq > seq_before_disconnect),
        "reconnect must deliver missed events strictly > {seq_before_disconnect}, got {caught_up:?}"
    );
    // All replayed events must carry Mac's local stable hostId and have strictly unique seqs.
    let mut seen = std::collections::HashSet::new();
    for ev in &caught_up {
        assert_eq!(ev.host_id, host.host_id);
        assert!(ev.seq > seq_before_disconnect);
        assert!(seen.insert(ev.seq), "duplicate event seq {}", ev.seq);
    }

    let workspaces = mgr2.list_workspaces(Some(&host.host_id)).await.unwrap();
    assert!(workspaces.iter().any(|w| w.workspace_copy_id == ws1.workspace_copy_id));
    assert!(workspaces.iter().any(|w| w.workspace_copy_id == ws2.workspace_copy_id));

    let polled = mgr2.poll_events(&host.host_id, 0, 50).await.unwrap();
    assert!(polled.last_seq > seq_before_disconnect);
    mgr2.disconnect_all_local_bridges();
}

// ---------------------------------------------------------------------------
// 4. Dropped-Receipt Fault Injection -> PendingVerification -> Reconcile
// ---------------------------------------------------------------------------

#[tokio::test]
async fn dropped_receipt_reconciles_idempotently_after_reconnect() {
    let harness = RealHostHarness::start("reconcile").await;
    let (mgr, _, _) = harness.new_manager(harness.fault_transport("workspace.create"));

    let host = mgr
        .add_host(CloudHostInput {
            label: "Flaky Link Box".to_owned(),
            ssh: harness.ssh_config(),
            allow_single_user_auto_push: None,
            max_permission_ceiling: None,
        })
        .unwrap();
    mgr.connect_host(&host.host_id).await.unwrap();

    let req_id = RequestId::from("req-drop-create-1");
    let remote_dir = harness.root().join("dropped_ws");
    fs::create_dir_all(&remote_dir).unwrap();

    let create_req = WorkspaceCreateRequest {
        request_id: req_id.clone(),
        host_id: host.host_id.clone(),
        project_name: "DropTest".to_owned(),
        task_title: "Receipt Lost".to_owned(),
        entry_mode: WorkspaceEntryMode::CreateFromFolder,
        local_root_path: None,
        remote_project_root: Some(remote_dir.to_string_lossy().into_owned()),
        remote_task_path: Some(remote_dir.to_string_lossy().into_owned()),
        git_base_ref: None,
        selected_repo_rel_paths: None,
        selected_draft_paths: None,
        include_unpushed_commits: Some(false),
        file_only_fallback: Some(false),
    };

    let err = mgr
        .create_workspace(create_req.clone())
        .await
        .expect_err("fault-injected transport must drop receipt");
    assert_eq!(err.code, "transport_disconnected");

    // Mac client must record a PendingVerification receipt instead of silently claiming success/failure.
    let pending = mgr
        .pending_receipt(&req_id)
        .expect("pending receipt must be tracked locally");
    assert_eq!(pending.status, RequestReceiptStatus::PendingVerification);

    // Switch back to healthy transport, reconnect, and reconcile the exact requestId.
    mgr.set_transport_config(harness.normal_transport());
    mgr.connect_host(&host.host_id).await.unwrap();

    let reconciled = mgr
        .reconcile_request(&host.host_id, &req_id)
        .await
        .expect("reconcile_request");
    assert_eq!(reconciled.status, RequestReceiptStatus::Confirmed);
    assert!(
        mgr.pending_receipt(&req_id).is_none(),
        "confirmed receipt should clear pending map"
    );

    // Re-submitting the SAME requestId must return the exact same workspace idempotently.
    let (ws_replay, replay_receipt) = mgr.create_workspace(create_req).await.unwrap();
    assert_eq!(replay_receipt.status, RequestReceiptStatus::Confirmed);
    let all = mgr.list_workspaces(Some(&host.host_id)).await.unwrap();
    assert_eq!(all.len(), 1, "idempotent replay must not duplicate workspace");
    assert_eq!(all[0].workspace_copy_id, ws_replay.workspace_copy_id);

    mgr.disconnect_all_local_bridges();
}

// ---------------------------------------------------------------------------
// 5. Non-Git Plain Folder Bidirectional Sync Round-Trip (M4)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn non_git_plain_folder_bidirectional_sync_round_trip() {
    let harness = RealHostHarness::start("nogit-sync").await;
    let (mgr, _, _) = harness.new_manager(harness.normal_transport());

    let host = mgr
        .add_host(CloudHostInput {
            label: "Docs Box".to_owned(),
            ssh: harness.ssh_config(),
            allow_single_user_auto_push: None,
            max_permission_ceiling: None,
        })
        .unwrap();
    mgr.connect_host(&host.host_id).await.unwrap();

    let local_dir = harness.root().join("local_docs");
    let remote_dir = harness.root().join("remote_docs");
    fs::create_dir_all(local_dir.join("scripts")).unwrap();
    fs::create_dir_all(&remote_dir).unwrap();
    fs::write(local_dir.join("notes.txt"), "line1\nline2\nline3\n").unwrap();
    write_executable(&local_dir.join("scripts/run.sh"), "#!/bin/sh\necho ok\n");

    let (ws, _) = mgr
        .create_workspace(WorkspaceCreateRequest {
            request_id: RequestId::from("req-nogit-ws"),
            host_id: host.host_id.clone(),
            project_name: "DocsFolder".to_owned(),
            task_title: "Batch Edit".to_owned(),
            entry_mode: WorkspaceEntryMode::CreateFromFolder,
            local_root_path: Some(local_dir.to_string_lossy().into_owned()),
            remote_project_root: Some(remote_dir.to_string_lossy().into_owned()),
            remote_task_path: Some(remote_dir.to_string_lossy().into_owned()),
            git_base_ref: None,
            selected_repo_rel_paths: None,
            selected_draft_paths: None,
            include_unpushed_commits: Some(false),
            file_only_fallback: Some(true),
        })
        .await
        .expect("create plain folder ws");
    assert!(!ws.is_git);

    // Step A: Initial comparison has NO common baseline -> must never auto-overwrite/delete.
    let cmp1 = mgr
        .sync_compare(&ws.workspace_copy_id, SyncDirection::ToRemote)
        .await
        .expect("compare ToRemote");
    assert!(!cmp1.has_common_baseline);
    assert!(cmp1.task_diff.changed_files >= 2);
    let send_selections: Vec<SyncItemSelection> = cmp1
        .items
        .iter()
        .filter(|i| i.kind == SyncDiffKind::LocalOnly)
        .map(|i| SyncItemSelection {
            item_id: i.item_id.clone(),
            action: SyncResolutionAction::KeepLocal,
            merged_text: None,
        })
        .collect();
    assert_eq!(send_selections.len(), 2);

    let preview1 = mgr
        .sync_preview(SyncPreviewRequest {
            workspace_copy_id: ws.workspace_copy_id.clone(),
            direction: SyncDirection::ToRemote,
            selections: send_selections.clone(),
            import_mode: Some("applyFiles".to_owned()),
        })
        .await
        .expect("preview ToRemote");
    assert!(preview1.unresolved_conflicts.is_empty());

    let apply1 = mgr
        .sync_apply(SyncApplyRequest {
            request_id: RequestId::from("req-sync-send-1"),
            workspace_copy_id: ws.workspace_copy_id.clone(),
            direction: SyncDirection::ToRemote,
            expected_local_revision: cmp1.local_revision.clone(),
            expected_remote_revision: cmp1.remote_revision.clone(),
            import_mode: Some("applyFiles".to_owned()),
            selections: send_selections,
            allow_unpushed_bundle: Some(false),
            include_bundle_repo_ids: None,
        })
        .await
        .expect("apply ToRemote");
    assert_eq!(apply1.stale_detected, Some(false));
    assert!(apply1.new_baseline_snapshot_id.is_some());
    assert_eq!(
        fs::read_to_string(remote_dir.join("notes.txt")).unwrap(),
        "line1\nline2\nline3\n"
    );

    let uploaded = mgr.get_workspace(&ws.workspace_copy_id).await.unwrap().unwrap();
    let snapshot = uploaded.origin_snapshot_id.expect("confirmed input snapshot");
    let workflow = mgr.create_workflow_from_template(
        WorkflowTemplateId::FolderProcess, host.host_id.clone(), None,
        Some(ws.workspace_copy_id.clone()), true, None,
    ).await.unwrap();
    assert!(workflow.draft.nodes.iter().any(|node| matches!(&node.config,
        helm_core::protocol::WorkflowNodeConfig::Workspace { snapshot_id: Some(id), .. } if id == &snapshot)));
    let validation = mgr.validate_workflow(workflow.draft.clone()).await.unwrap();
    assert!(validation.valid, "{:?}", validation.diagnostics);
    let enabled = mgr.publish_workflow(&workflow.workflow_id, workflow.draft.draft_revision).await.unwrap();
    assert_eq!(enabled.published.unwrap().input_snapshot_id, Some(snapshot));

    // Step B: Remote edits `notes.txt` and adds `report.md`; local adds `local_only.txt`.
    fs::write(remote_dir.join("notes.txt"), "line1\nline2-remote\nline3\n").unwrap();
    fs::write(remote_dir.join("report.md"), "# Summary\nAll good.\n").unwrap();
    fs::write(local_dir.join("local_only.txt"), "stay untouched\n").unwrap();

    let cmp2 = mgr
        .sync_compare(&ws.workspace_copy_id, SyncDirection::ToLocal)
        .await
        .expect("compare ToLocal");
    assert!(cmp2.has_common_baseline, "baseline B must exist after first apply");
    let notes_item = cmp2
        .items
        .iter()
        .find(|i| i.rel_path == "notes.txt")
        .expect("notes.txt diff");
    assert_eq!(notes_item.kind, SyncDiffKind::ServerOnly);
    let report_item = cmp2
        .items
        .iter()
        .find(|i| i.rel_path == "report.md")
        .expect("report.md diff");
    assert_eq!(report_item.kind, SyncDiffKind::ServerOnly);
    let local_only_item = cmp2
        .items
        .iter()
        .find(|i| i.rel_path == "local_only.txt")
        .expect("local_only.txt diff");
    assert_eq!(local_only_item.kind, SyncDiffKind::LocalOnly);
    assert_eq!(local_only_item.recommended_action, SyncResolutionAction::Skip);

    // Stale-preview check: mutate local file after compare -> apply MUST reject without writing!
    fs::write(local_dir.join("local_only.txt"), "drifted after preview\n").unwrap();
    let stale_res = mgr
        .sync_apply(SyncApplyRequest {
            request_id: RequestId::from("req-sync-stale"),
            workspace_copy_id: ws.workspace_copy_id.clone(),
            direction: SyncDirection::ToLocal,
            expected_local_revision: cmp2.local_revision.clone(),
            expected_remote_revision: cmp2.remote_revision.clone(),
            import_mode: Some("applyFiles".to_owned()),
            selections: vec![SyncItemSelection {
                item_id: notes_item.item_id.clone(),
                action: SyncResolutionAction::Apply,
                merged_text: None,
            }],
            allow_unpushed_bundle: None,
            include_bundle_repo_ids: None,
        })
        .await
        .expect("stale apply returns result");
    assert_eq!(stale_res.stale_detected, Some(true));
    assert_eq!(
        fs::read_to_string(local_dir.join("notes.txt")).unwrap(),
        "line1\nline2\nline3\n",
        "stale apply must NOT touch target disk"
    );

    // Refresh compare & bring back `notes.txt` + `report.md` (keeping `local_only.txt` untouched).
    let cmp3 = mgr
        .sync_compare(&ws.workspace_copy_id, SyncDirection::ToLocal)
        .await
        .unwrap();
    let pull_selections = vec![
        SyncItemSelection {
            item_id: notes_item.item_id.clone(),
            action: SyncResolutionAction::Apply,
            merged_text: None,
        },
        SyncItemSelection {
            item_id: report_item.item_id.clone(),
            action: SyncResolutionAction::Apply,
            merged_text: None,
        },
        SyncItemSelection {
            item_id: local_only_item.item_id.clone(),
            action: SyncResolutionAction::Skip,
            merged_text: None,
        },
    ];
    let apply3 = mgr
        .sync_apply(SyncApplyRequest {
            request_id: RequestId::from("req-sync-pull-1"),
            workspace_copy_id: ws.workspace_copy_id.clone(),
            direction: SyncDirection::ToLocal,
            expected_local_revision: cmp3.local_revision.clone(),
            expected_remote_revision: cmp3.remote_revision.clone(),
            import_mode: Some("applyFiles".to_owned()),
            selections: pull_selections,
            allow_unpushed_bundle: None,
            include_bundle_repo_ids: None,
        })
        .await
        .expect("apply ToLocal");
    assert_eq!(apply3.stale_detected, Some(false));
    let rp = apply3
        .restore_point
        .clone()
        .expect("local restore point must be created before apply");
    assert_eq!(
        fs::read_to_string(local_dir.join("notes.txt")).unwrap(),
        "line1\nline2-remote\nline3\n"
    );
    assert_eq!(
        fs::read_to_string(local_dir.join("report.md")).unwrap(),
        "# Summary\nAll good.\n"
    );
    assert_eq!(
        fs::read_to_string(local_dir.join("local_only.txt")).unwrap(),
        "drifted after preview\n"
    );

    // Step C: 3-way text conflict detection & resolution.
    fs::write(local_dir.join("notes.txt"), "line1\nlocal-conflict\nline3\n").unwrap();
    fs::write(remote_dir.join("notes.txt"), "line1\nremote-conflict\nline3\n").unwrap();
    let cmp4 = mgr
        .sync_compare(&ws.workspace_copy_id, SyncDirection::ToLocal)
        .await
        .unwrap();
    let conflict_item = cmp4
        .items
        .iter()
        .find(|i| i.rel_path == "notes.txt")
        .unwrap();
    assert_eq!(conflict_item.kind, SyncDiffKind::TextConflict);
    let resolved = mgr
        .sync_resolve_conflict(SyncResolveConflictRequest {
            workspace_copy_id: ws.workspace_copy_id.clone(),
            item_id: conflict_item.item_id.clone(),
            direction: Some(SyncDirection::ToLocal),
            expected_local_revision: cmp4.local_revision.clone(),
            expected_remote_revision: cmp4.remote_revision.clone(),
            resolution: SyncConflictResolution::MergedText {
                text: "line1\nboth-resolved\nline3\n".to_owned(),
            },
        })
        .await
        .expect("resolve conflict");
    assert_eq!(
        resolved.merged_preview.as_deref(),
        Some("line1\nboth-resolved\nline3\n")
    );

    // Step D: List & restore the local restore point from Step B!
    let points = mgr
        .sync_list_restore_points(&ws.workspace_copy_id)
        .await
        .expect("list restore points");
    assert!(points.iter().any(|p| p.restore_point_id == rp.restore_point_id));

    let restored = mgr
        .sync_restore_point(
            RequestId::from("req-restore-1"),
            &ws.workspace_copy_id,
            &rp.restore_point_id,
        )
        .await
        .expect("restore_point");
    assert_eq!(restored.receipt.status, RequestReceiptStatus::Confirmed);
    assert_eq!(
        fs::read_to_string(local_dir.join("notes.txt")).unwrap(),
        "line1\nline2\nline3\n"
    );
    assert!(
        !local_dir.join("report.md").exists(),
        "restore point should remove file added by apply"
    );

    // Zero `.git` directories created on either end!
    assert!(!local_dir.join(".git").exists());
    assert!(!remote_dir.join(".git").exists());

    mgr.disconnect_all_local_bridges();
}

// ---------------------------------------------------------------------------
// 6. Git Bidirectional Sync + Open in Local Worktree + Duplicate Guard (M3)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn git_bidirectional_sync_and_open_in_local_worktree_with_duplicate_guard() {
    let harness = RealHostHarness::start("git-sync").await;
    let (mgr, _, _) = harness.new_manager(harness.normal_transport());

    let host = mgr
        .add_host(CloudHostInput {
            label: "Git Build Box".to_owned(),
            ssh: harness.ssh_config(),
            allow_single_user_auto_push: None,
            max_permission_ceiling: None,
        })
        .unwrap();
    mgr.connect_host(&host.host_id).await.unwrap();

    // Seed a local Git repo and clone it as the remote Git directory.
    let local_repo = harness.root().join("local_repo");
    let remote_repo = harness.root().join("remote_repo");
    fs::create_dir_all(&local_repo).unwrap();
    run_git(&local_repo, &["init", "-b", "main"]);
    fs::write(local_repo.join("README.md"), "# Demo\n").unwrap();
    run_git(&local_repo, &["add", "."]);
    run_git(&local_repo, &["commit", "-m", "initial commit"]);
    run_git(
        harness.root(),
        &[
            "clone",
            &local_repo.to_string_lossy(),
            &remote_repo.to_string_lossy(),
        ],
    );

    // Discover remote Git repo through CloudManager.
    let discovered = mgr
        .discover_remote_repos(&host.host_id, &remote_repo.to_string_lossy(), 2)
        .await
        .expect("discover_remote_repos");
    assert_eq!(discovered.len(), 1);
    assert!(discovered[0].is_git);

    let (ws, _) = mgr
        .create_workspace(WorkspaceCreateRequest {
            request_id: RequestId::from("req-git-ws"),
            host_id: host.host_id.clone(),
            project_name: "DemoRepo".to_owned(),
            task_title: "Feature Work".to_owned(),
            entry_mode: WorkspaceEntryMode::OpenRemoteDir,
            local_root_path: Some(local_repo.to_string_lossy().into_owned()),
            remote_project_root: Some(remote_repo.to_string_lossy().into_owned()),
            remote_task_path: Some(remote_repo.to_string_lossy().into_owned()),
            git_base_ref: Some("main".to_owned()),
            selected_repo_rel_paths: None,
            selected_draft_paths: None,
            include_unpushed_commits: Some(false),
            file_only_fallback: Some(false),
        })
        .await
        .expect("create git ws");
    assert!(ws.is_git);
    let repo_id = ws.repos[0].repo_id.clone();

    // Commit a new feature on a remote task branch, plus a draft file.
    run_git(&remote_repo, &["checkout", "-b", "helm/remote-feature"]);
    fs::write(remote_repo.join("feature.rs"), "pub fn answer() -> u32 { 42 }\n").unwrap();
    run_git(&remote_repo, &["add", "feature.rs"]);
    run_git(&remote_repo, &["commit", "-m", "feat: add answer"]);
    let remote_head = run_git(&remote_repo, &["rev-parse", "HEAD"]);

    // Open remote committed branch in a new local Git Worktree via SSH bundle transfer!
    let wt_res = mgr
        .sync_open_in_local_worktree(SyncOpenWorktreeRequest {
            request_id: RequestId::from("req-open-wt-1"),
            workspace_copy_id: ws.workspace_copy_id.clone(),
            worktree_name: "review-remote-feature".to_owned(),
            repo_ids: vec![repo_id.clone()],
        })
        .await
        .expect("open_in_local_worktree");
    assert_eq!(wt_res.receipt.status, RequestReceiptStatus::Confirmed);
    assert!(wt_res.already_imported_repos.is_empty());
    assert_eq!(
        wt_res.imported_commit_by_repo.get(&repo_id).map(String::as_str),
        Some(remote_head.as_str())
    );
    let wt_path = PathBuf::from(&wt_res.local_worktree_path);
    assert_eq!(
        fs::read_to_string(wt_path.join("feature.rs")).unwrap(),
        "pub fn answer() -> u32 { 42 }\n"
    );

    // Second open of the EXACT same commit triggers DuplicateImportGuard!
    let wt_dup = mgr
        .sync_open_in_local_worktree(SyncOpenWorktreeRequest {
            request_id: RequestId::from("req-open-wt-2"),
            workspace_copy_id: ws.workspace_copy_id.clone(),
            worktree_name: "review-remote-feature-dup".to_owned(),
            repo_ids: vec![repo_id.clone()],
        })
        .await
        .expect("duplicate open_in_local_worktree");
    assert!(
        wt_dup.already_imported_repos.contains(&repo_id),
        "duplicate import guard must detect already-imported commit"
    );

    // Workflow lifecycle smoke check (including no-Git mode + offline validate fallback).
    let wf = mgr
        .create_workflow_from_template(
            WorkflowTemplateId::FolderProcess,
            host.host_id.clone(),
            Some(ws.project_id.clone()),
            Some(ws.workspace_copy_id.clone()),
            true,
            Some("Nightly Folder Summary".to_owned()),
        )
        .await
        .expect("create_workflow_from_template");
    assert!(wf.draft.no_git_mode);
    let val = mgr.validate_workflow(wf.draft.clone()).await.unwrap();
    assert!(!val.summary_segments.is_empty());

    let listed_wfs = mgr.list_workflows(Some(&host.host_id)).await.unwrap();
    assert!(listed_wfs.iter().any(|w| w.workflow_id == wf.workflow_id));
    mgr.delete_workflow(&wf.workflow_id).await.unwrap();
    assert!(mgr.get_workflow(&wf.workflow_id).await.unwrap().is_none());

    mgr.disconnect_all_local_bridges();
}

// ---------------------------------------------------------------------------
// 7. Multi-Repo `ToRemote` Sync Uses Per-Repo `requestId` (Regression Test)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn multi_repo_to_remote_sync_writes_all_repos_and_replays_idempotently() {
    let harness = RealHostHarness::start("multi-repo").await;
    let (mgr, _, _) = harness.new_manager(harness.normal_transport());

    let host = mgr
        .add_host(CloudHostInput {
            label: "Multi-Repo Box".to_owned(),
            ssh: harness.ssh_config(),
            allow_single_user_auto_push: None,
            max_permission_ceiling: None,
        })
        .unwrap();
    mgr.connect_host(&host.host_id).await.unwrap();

    // Create a depth-2 non-Git parent with two Git repos: `orders` and `payments`.
    let local_parent = harness.root().join("local_multi");
    let remote_parent = harness.root().join("remote_multi");
    fs::create_dir_all(&local_parent).unwrap();
    fs::create_dir_all(&remote_parent).unwrap();

    for name in ["orders", "payments"] {
        let ldir = local_parent.join(name);
        fs::create_dir_all(&ldir).unwrap();
        run_git(&ldir, &["init", "-b", "main"]);
        fs::write(ldir.join("base.txt"), format!("{name}:v1\n")).unwrap();
        run_git(&ldir, &["add", "."]);
        run_git(&ldir, &["commit", "-m", "init"]);

        let rdir = remote_parent.join(name);
        run_git(
            harness.root(),
            &[
                "clone",
                &ldir.to_string_lossy(),
                &rdir.to_string_lossy(),
            ],
        );
    }

    let (ws, _) = mgr
        .create_workspace(WorkspaceCreateRequest {
            request_id: RequestId::from("req-multi-ws"),
            host_id: host.host_id.clone(),
            project_name: "MultiSuite".to_owned(),
            task_title: "Multi-Repo Sync".to_owned(),
            entry_mode: WorkspaceEntryMode::OpenRemoteDir,
            local_root_path: Some(local_parent.to_string_lossy().into_owned()),
            remote_project_root: Some(remote_parent.to_string_lossy().into_owned()),
            remote_task_path: Some(remote_parent.to_string_lossy().into_owned()),
            git_base_ref: Some("main".to_owned()),
            selected_repo_rel_paths: None,
            selected_draft_paths: None,
            include_unpushed_commits: Some(false),
            file_only_fallback: Some(false),
        })
        .await
        .expect("create multi-repo workspace");
    assert_eq!(ws.repos.len(), 2, "expected 2 discovered repos");

    // Edit BOTH repos locally.
    fs::write(local_parent.join("orders/orders_new.txt"), "orders-payload\n").unwrap();
    fs::write(
        local_parent.join("payments/payments_new.txt"),
        "payments-payload\n",
    )
    .unwrap();

    let cmp = mgr
        .sync_compare(&ws.workspace_copy_id, SyncDirection::ToRemote)
        .await
        .expect("compare multi-repo ToRemote");

    let selections: Vec<SyncItemSelection> = cmp
        .items
        .iter()
        .filter(|i| i.rel_path == "orders_new.txt" || i.rel_path == "payments_new.txt")
        .map(|i| SyncItemSelection {
            item_id: i.item_id.clone(),
            action: SyncResolutionAction::KeepLocal,
            merged_text: None,
        })
        .collect();
    assert_eq!(selections.len(), 2);

    let batch_req_id = RequestId::from("req-multi-sync-batch-1");
    let apply_res = mgr
        .sync_apply(SyncApplyRequest {
            request_id: batch_req_id.clone(),
            workspace_copy_id: ws.workspace_copy_id.clone(),
            direction: SyncDirection::ToRemote,
            expected_local_revision: cmp.local_revision.clone(),
            expected_remote_revision: cmp.remote_revision.clone(),
            import_mode: Some("applyFiles".to_owned()),
            selections,
            allow_unpushed_bundle: Some(false),
            include_bundle_repo_ids: None,
        })
        .await
        .expect("apply multi-repo ToRemote");
    assert_eq!(apply_res.stale_detected, Some(false));
    assert_eq!(apply_res.applied_paths.len(), 2);

    // CRITICAL assertion: BOTH remote repo directories must have received their files!
    assert_eq!(
        fs::read_to_string(remote_parent.join("orders/orders_new.txt")).unwrap(),
        "orders-payload\n"
    );
    assert_eq!(
        fs::read_to_string(remote_parent.join("payments/payments_new.txt")).unwrap(),
        "payments-payload\n"
    );

    // Both per-repo request IDs must reconcile as Confirmed on the daemon.
    for repo in &ws.repos {
        let per_repo_id = RequestId::from(format!(
            "{}-{}",
            batch_req_id.as_str(),
            repo.repo_id.as_str()
        ));
        let receipt = mgr
            .reconcile_request(&host.host_id, &per_repo_id)
            .await
            .expect("reconcile per-repo stage_apply receipt");
        assert_eq!(receipt.status, RequestReceiptStatus::Confirmed);
    }

    // Subsequent compare should report both files as Identical (baseline advanced for both repos).
    let cmp_after = mgr
        .sync_compare(&ws.workspace_copy_id, SyncDirection::ToRemote)
        .await
        .unwrap();
    for path in ["orders_new.txt", "payments_new.txt"] {
        let item = cmp_after
            .items
            .iter()
            .find(|i| i.rel_path == path)
            .expect("synced file in post-compare");
        assert_eq!(item.kind, SyncDiffKind::Identical);
    }

    mgr.disconnect_all_local_bridges();
}

#[tokio::test]
async fn git_entry_creates_isolated_worktrees_and_keeps_sources_untouched() {
    use helm_core::protocol::{RepoMappingPatchItem, WorkspaceMappingPatch};

    let harness = RealHostHarness::start("git-entry").await;
    let (mgr, _, _) = harness.new_manager(harness.normal_transport());
    let host = mgr.add_host(CloudHostInput {
        label: "Build host".into(),
        ssh: harness.ssh_config(),
        allow_single_user_auto_push: None,
        max_permission_ceiling: None,
    }).unwrap();
    mgr.connect_host(&host.host_id).await.unwrap();

    let project = harness.root().join("projects");
    let local = harness.root().join("local");
    for rel in ["orders", "services/payments"] {
        let source = project.join(rel);
        fs::create_dir_all(&source).unwrap();
        fs::create_dir_all(local.join(rel)).unwrap();
        run_git(&source, &["init", "-b", "main"]);
        fs::write(source.join("notes"), rel).unwrap();
        run_git(&source, &["add", "notes"]);
        run_git(&source, &["commit", "-m", "baseline"]);
        fs::write(source.join("notes"), "staged").unwrap();
        run_git(&source, &["add", "notes"]);
        fs::write(source.join("notes"), "unsaved draft on server").unwrap();
    }
    for (tag, root, expected) in [
        ("single", project.join("orders"), 1),
        ("multi", project.clone(), 2),
    ] {
        let task = harness.root().join(tag);
        let mut req = WorkspaceCreateRequest {
            request_id: RequestId::from(format!("create-{tag}")),
            host_id: host.host_id.clone(),
            project_name: tag.into(),
            task_title: "Review".into(),
            entry_mode: WorkspaceEntryMode::StartFromGit,
            local_root_path: None,
            remote_project_root: Some(root.to_string_lossy().into_owned()),
            remote_task_path: Some(task.to_string_lossy().into_owned()),
            git_base_ref: Some("main".into()),
            selected_repo_rel_paths: None,
            selected_draft_paths: None,
            include_unpushed_commits: None,
            file_only_fallback: None,
        };
        let (ws, _) = mgr.create_workspace(req.clone()).await.unwrap();
        assert_eq!(ws.repos.len(), expected);
        let mapped = mgr.update_workspace_mappings(WorkspaceMappingPatch {
            workspace_copy_id: ws.workspace_copy_id.clone(),
            mappings: ws.repos.iter().map(|repo| RepoMappingPatchItem {
                repo_id: repo.repo_id.clone(),
                local_abs_path: Some(local.join(&repo.rel_path).to_string_lossy().into_owned()),
                remote_abs_path: repo.remote_abs_path.clone(),
                push_target_remote: None,
            }).collect(),
        }).await.unwrap();
        for repo in &mapped.repos {
            let source = Path::new(&repo.remote_abs_path);
            let checkout = Path::new(repo.task_abs_path.as_deref().unwrap());
            assert!(checkout.starts_with(&task));
            assert!(checkout.join(".git").is_file());
            assert_eq!(run_git(checkout, &["rev-parse", "HEAD"]), repo.baseline_commit.as_deref().unwrap());
            assert_eq!(run_git(checkout, &["branch", "--show-current"]), repo.remote_task_branch.as_deref().unwrap());
            assert_eq!(run_git(source, &["branch", "--show-current"]), "main");
            assert_eq!(run_git(source, &["show", ":notes"]), "staged");
            assert_eq!(fs::read_to_string(source.join("notes")).unwrap(), "unsaved draft on server");
            assert_eq!(fs::read_to_string(checkout.join("notes")).unwrap(), run_git(source, &["show", "HEAD:notes"]));
        }
        req.request_id = RequestId::from(format!("bad-{tag}"));
        req.git_base_ref = Some("missing-ref".into());
        req.remote_task_path = Some(task.with_extension("invalid").to_string_lossy().into_owned());
        assert!(mgr.create_workspace(req).await.is_err());
        assert!(!task.with_extension("invalid").exists());
    }
}

#[tokio::test]
async fn sync_resolve_conflict_honors_to_remote_direction_and_daemon_persists_baseline_snapshot() {
    let harness = RealHostHarness::start("sync-dir-snap").await;
    let (mgr, _, _) = harness.new_manager(harness.normal_transport());
    let host = mgr
        .add_host(CloudHostInput {
            label: "Sync Dir Host".into(),
            ssh: harness.ssh_config(),
            allow_single_user_auto_push: None,
            max_permission_ceiling: None,
        })
        .unwrap();
    mgr.connect_host(&host.host_id).await.unwrap();

    let local_dir = harness.root().join("local_plain");
    fs::create_dir_all(&local_dir).unwrap();
    fs::write(local_dir.join("doc.txt"), "line1\nbase\nline3\n").unwrap();
    fs::write(local_dir.join("del_mod.txt"), "v1\n").unwrap();
    fs::write(local_dir.join("local_only.txt"), "keep me\n").unwrap();

    let (ws, _) = mgr
        .create_workspace(WorkspaceCreateRequest {
            request_id: RequestId::from("ws-dir-1"),
            host_id: host.host_id.clone(),
            entry_mode: WorkspaceEntryMode::CreateFromFolder,
            project_name: "Docs".into(),
            task_title: "Sync Check".into(),
            local_root_path: Some(local_dir.to_string_lossy().into_owned()),
            remote_project_root: None,
            remote_task_path: None,
            git_base_ref: None,
            selected_repo_rel_paths: None,
            selected_draft_paths: None,
            include_unpushed_commits: None,
            file_only_fallback: None,
        })
        .await
        .unwrap();

    // Before any baseline exists, `local_only.txt` supports `SaveCopy` ONLY in ToRemote
    // (previously rejected because sync_resolve_conflict hardcoded SyncDirection::ToLocal).
    let cmp1 = mgr
        .sync_compare(&ws.workspace_copy_id, SyncDirection::ToRemote)
        .await
        .unwrap();
    let local_only_item = cmp1
        .items
        .iter()
        .find(|i| i.rel_path == "local_only.txt")
        .unwrap();
    let resolved_no_base = mgr
        .sync_resolve_conflict(SyncResolveConflictRequest {
            workspace_copy_id: ws.workspace_copy_id.clone(),
            item_id: local_only_item.item_id.clone(),
            direction: Some(SyncDirection::ToRemote),
            expected_local_revision: cmp1.local_revision.clone(),
            expected_remote_revision: cmp1.remote_revision.clone(),
            resolution: SyncConflictResolution::SaveCopy,
        })
        .await
        .expect("SaveCopy in ToRemote direction must be allowed for local-only file");
    assert_eq!(
        resolved_no_base.recommended_action,
        SyncResolutionAction::SaveCopy
    );
    assert!(
        mgr.sync_resolve_conflict(SyncResolveConflictRequest {
            workspace_copy_id: ws.workspace_copy_id.clone(),
            item_id: local_only_item.item_id.clone(),
            direction: Some(SyncDirection::ToLocal),
            expected_local_revision: cmp1.local_revision.clone(),
            expected_remote_revision: cmp1.remote_revision.clone(),
            resolution: SyncConflictResolution::SaveCopy,
        })
        .await
        .is_err(),
        "SaveCopy in ToLocal direction must remain rejected when remote file is absent"
    );

    // First upload establishes baseline B on both Mac and daemon.
    let doc_item = cmp1.items.iter().find(|i| i.rel_path == "doc.txt").unwrap();
    let del_mod_item = cmp1
        .items
        .iter()
        .find(|i| i.rel_path == "del_mod.txt")
        .unwrap();
    let apply1 = mgr
        .sync_apply(SyncApplyRequest {
            request_id: RequestId::from("apply-dir-1"),
            workspace_copy_id: ws.workspace_copy_id.clone(),
            direction: SyncDirection::ToRemote,
            expected_local_revision: cmp1.local_revision.clone(),
            expected_remote_revision: cmp1.remote_revision.clone(),
            import_mode: None,
            selections: vec![
                SyncItemSelection {
                    item_id: doc_item.item_id.clone(),
                    action: SyncResolutionAction::KeepLocal,
                    merged_text: None,
                },
                SyncItemSelection {
                    item_id: del_mod_item.item_id.clone(),
                    action: SyncResolutionAction::KeepLocal,
                    merged_text: None,
                },
            ],
            include_bundle_repo_ids: None,
            allow_unpushed_bundle: None,
        })
        .await
        .unwrap();
    assert_eq!(apply1.receipt.status, RequestReceiptStatus::Confirmed);

    // Create a DeleteModifyConflict (local modified, remote deleted): SaveCopy is valid in ToRemote.
    fs::write(local_dir.join("del_mod.txt"), "v2-local\n").unwrap();
    fs::remove_file(Path::new(&ws.remote_task_path).join("del_mod.txt")).unwrap();
    let cmp_remote = mgr
        .sync_compare(&ws.workspace_copy_id, SyncDirection::ToRemote)
        .await
        .unwrap();
    let del_mod_conflict = cmp_remote
        .items
        .iter()
        .find(|i| i.rel_path == "del_mod.txt")
        .unwrap();
    assert_eq!(del_mod_conflict.kind, SyncDiffKind::DeleteModifyConflict);
    let resolved = mgr
        .sync_resolve_conflict(SyncResolveConflictRequest {
            workspace_copy_id: ws.workspace_copy_id.clone(),
            item_id: del_mod_conflict.item_id.clone(),
            direction: Some(SyncDirection::ToRemote),
            expected_local_revision: cmp_remote.local_revision.clone(),
            expected_remote_revision: cmp_remote.remote_revision.clone(),
            resolution: SyncConflictResolution::SaveCopy,
        })
        .await
        .expect("SaveCopy in ToRemote must succeed for DeleteModifyConflict with local source");
    assert_eq!(resolved.recommended_action, SyncResolutionAction::SaveCopy);

    // Edit both sides of `doc.txt` non-overlappingly, then clear Mac local sync cache so it must fetch
    // baseline B and its blob from the daemon!
    fs::write(local_dir.join("doc.txt"), "line1-local\nbase\nline3\n").unwrap();
    fs::write(
        Path::new(&ws.remote_task_path).join("doc.txt"),
        "line1\nbase\nline3-remote\n",
    )
    .unwrap();
    let (mgr2, _, _) = harness.new_manager(harness.normal_transport());
    let host2 = mgr2
        .add_host(CloudHostInput {
            label: "Fresh Mac".into(),
            ssh: harness.ssh_config(),
            allow_single_user_auto_push: None,
            max_permission_ceiling: None,
        })
        .unwrap();
    mgr2.connect_host(&host2.host_id).await.unwrap();
    let cmp_fresh = mgr2
        .sync_compare(&ws.workspace_copy_id, SyncDirection::ToLocal)
        .await
        .unwrap();
    let merged_doc = cmp_fresh
        .items
        .iter()
        .find(|i| i.rel_path == "doc.txt")
        .unwrap();
    assert_eq!(
        merged_doc.kind,
        SyncDiffKind::AutoMergeable,
        "fresh client must fetch baseline snapshot blob from daemon for 3-way merge"
    );
    assert_eq!(
        merged_doc.merged_preview.as_deref(),
        Some("line1-local\nbase\nline3-remote\n")
    );
    mgr.disconnect_all_local_bridges();
    mgr2.disconnect_all_local_bridges();
}
