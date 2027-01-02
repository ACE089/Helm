//! End-to-end integration tests for `helm-host` covering:
//! - M1: Daemon lifecycle, `flock` single-instance, `0600` socket, `bridge` NDJSON stdio proxy,
//!   disconnect survival, `doctor` / `systemd-unit`, Remote Agent Config redaction & Guard fail-closed,
//!   overnight scheduled execution, Decision #10 default commit-only vs opt-in auto-push,
//!   and no-push safety gates (test fail, auth expiry, no changes, Antigravity ban).
//! - M2: Parallel/Join blocking commit/push on required failure, bounded rework invalidating prior
//!   test pass and carrying feedback, immutable published workflow versions isolated from draft edits.
//! - M4: No-Git folder workflow ending in `saveSnapshot` without ever creating `.git`.
//! - M5: Reconnect `sinceSeq` replay, approval dedup/TTL/staleness/duplicate-reply guards,
//!   `request.reconcile` via `ls-remote`, pre-existing branch race halt, 2-repo partial push failure
//!   + single-repo `run.retry_partial_push`, and daemon restart checkpoint recovery.

use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command as StdCommand, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

use helm_core::headless_ops::sha256_hex;
use helm_core::protocol::{
    AgentConfigApplyRequest, AgentConfigScope, ApprovalCategory, ApprovalResponseRequest,
    ApprovalResponseResult, ApprovalStalenessToken, ApprovalStatus, BridgeFrame, CloudEventPayload,
    DiscoveredRemoteRepo, EdgeId, HostDoctorReport, IsolationMode, ManagedProviderMutation, NodeId,
    PollEventsResult, PublishMode, RemoteAgentId, RemotePermissionMode, RepoId, RepoPushStatus,
    RequestId, RequestReceipt, RequestReceiptStatus, RetryPartialPushRequest, RunId, RunReport,
    RunStatus, RunSummary, RunWorkflowRequest, StepAttemptStatus, WorkflowDraft, WorkflowEdge,
    WorkflowEdgeCondition, WorkflowNode, WorkflowNodeConfig, WorkflowNodeKind, WorkflowPosition,
    WorkflowRecord, WorkflowTemplateId, WorkspaceCopy, WorkspaceCreateRequest, WorkspaceEntryMode,
    CLOUD_PROTOCOL_VERSION,
};
use helm_host::approvals::{create_or_dedup_approval, CreateApprovalInput};
use helm_host::scheduler::HostScheduler;
use helm_host::store::{now_ms, HostStore, InstanceLock, StoredPublishReceipt};
use helm_host::RunningDaemon;

static TMP_COUNTER: AtomicU64 = AtomicU64::new(1);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(tag: &str) -> Self {
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
            % 1_000_000;
        let id = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        // Keep path short so Unix domain socket paths stay well below macOS 104-byte SUN_LEN.
        let path = PathBuf::from("/tmp").join(format!(
            "hh-{}-{}-{ts}-{id}",
            &tag[..tag.len().min(6)],
            std::process::id()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn helm_host_bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_helm-host"))
}

fn run_git(cwd: &Path, args: &[&str]) -> String {
    let out = StdCommand::new("git")
        .args(args)
        .current_dir(cwd)
        .env("GIT_AUTHOR_NAME", "Test User")
        .env("GIT_AUTHOR_EMAIL", "test@example.com")
        .env("GIT_COMMITTER_NAME", "Test User")
        .env("GIT_COMMITTER_EMAIL", "test@example.com")
        .output()
        .expect("spawn git");
    assert!(
        out.status.success(),
        "git {:?} in {} failed:\nstdout: {}\nstderr: {}",
        args,
        cwd.display(),
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

fn init_bare_and_clone(root: &Path, name: &str) -> (PathBuf, PathBuf) {
    let bare = root.join(format!("{name}.git"));
    let clone = root.join(name);
    fs::create_dir_all(&bare).unwrap();
    run_git(&bare, &["init", "--bare", "-b", "main"]);

    fs::create_dir_all(&clone).unwrap();
    run_git(&clone, &["init", "-b", "main"]);
    run_git(&clone, &["config", "user.name", "Test User"]);
    run_git(&clone, &["config", "user.email", "test@example.com"]);
    fs::create_dir_all(clone.join("src")).unwrap();
    fs::write(clone.join("src/app.txt"), "initial\n").unwrap();
    run_git(&clone, &["add", "."]);
    run_git(&clone, &["commit", "-m", "chore: initial commit"]);
    run_git(
        &clone,
        &["remote", "add", "origin", &bare.to_string_lossy()],
    );
    run_git(&clone, &["push", "-u", "origin", "main"]);
    (bare, clone)
}

fn list_bare_branches(bare: &Path) -> Vec<String> {
    let out = run_git(
        bare,
        &["for-each-ref", "--format=%(refname:short)", "refs/heads"],
    );
    out.lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect()
}

fn write_executable_script(path: &Path, body: &str) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, body).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

/// Real `helm-host bridge` subprocess client speaking NDJSON `BridgeFrame` over stdio.
struct BridgeClient {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
    pub welcome_latest_seq: u64,
    pub buffered_events: Vec<helm_core::protocol::SequencedCloudEvent>,
}

impl BridgeClient {
    async fn connect(state_dir: &Path, since_seq: Option<u64>) -> Self {
        let mut child = Command::new(helm_host_bin())
            .args(["bridge", "--state-dir", &state_dir.to_string_lossy()])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn helm-host bridge");
        let mut stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());

        let hello = BridgeFrame::Hello {
            protocol_version: CLOUD_PROTOCOL_VERSION,
            client_version: "test-client".to_owned(),
            since_seq,
        };
        let mut line = serde_json::to_string(&hello).unwrap();
        line.push('\n');
        stdin.write_all(line.as_bytes()).await.unwrap();
        stdin.flush().await.unwrap();

        let mut client = Self {
            child,
            stdin,
            stdout,
            next_id: 1,
            welcome_latest_seq: 0,
            buffered_events: Vec::new(),
        };

        let frame = client.read_frame().await;
        match frame {
            BridgeFrame::Welcome { latest_seq, .. } => {
                client.welcome_latest_seq = latest_seq;
            }
            other => panic!("expected Welcome frame, got {other:?}"),
        }
        client
    }

    async fn read_frame(&mut self) -> BridgeFrame {
        let mut line = String::new();
        let n = tokio::time::timeout(Duration::from_secs(10), self.stdout.read_line(&mut line))
            .await
            .expect("bridge read timeout")
            .expect("bridge read io");
        assert!(n > 0, "bridge closed stdout unexpectedly");
        serde_json::from_str(line.trim()).expect("decode BridgeFrame")
    }

    async fn ping(&mut self) {
        let ping = BridgeFrame::Ping { ts_ms: 12345 };
        let mut line = serde_json::to_string(&ping).unwrap();
        line.push('\n');
        self.stdin.write_all(line.as_bytes()).await.unwrap();
        self.stdin.flush().await.unwrap();
        loop {
            match self.read_frame().await {
                BridgeFrame::Pong { ts_ms } => {
                    assert_eq!(ts_ms, 12345);
                    return;
                }
                BridgeFrame::Event { event } => self.buffered_events.push(event),
                other => panic!("unexpected frame waiting for Pong: {other:?}"),
            }
        }
    }

    async fn call(
        &mut self,
        method: &str,
        params: Value,
    ) -> Result<Value, helm_core::protocol::CoreError> {
        let id = RequestId::from(format!("rpc-{}", self.next_id));
        self.next_id += 1;
        let req = BridgeFrame::Request {
            id: id.clone(),
            method: method.to_owned(),
            params,
        };
        let mut line = serde_json::to_string(&req).unwrap();
        line.push('\n');
        self.stdin.write_all(line.as_bytes()).await.unwrap();
        self.stdin.flush().await.unwrap();

        loop {
            match self.read_frame().await {
                BridgeFrame::Response {
                    id: resp_id,
                    result,
                    error,
                } if resp_id == id => {
                    if let Some(err) = error {
                        return Err(err);
                    }
                    return Ok(result.unwrap_or(Value::Null));
                }
                BridgeFrame::Event { event } => {
                    self.buffered_events.push(event);
                }
                other => panic!("unexpected frame while waiting for {method}: {other:?}"),
            }
        }
    }

    async fn disconnect_cleanly(mut self) {
        drop(self.stdin);
        let status = tokio::time::timeout(Duration::from_secs(5), self.child.wait())
            .await
            .expect("bridge exit timeout")
            .expect("wait bridge");
        assert!(
            status.success(),
            "bridge should exit 0 on stdin EOF, got {status:?}"
        );
    }
}

async fn wait_for_run_terminal(store: &HostStore, run_id: &RunId) -> RunReport {
    for _ in 0..200 {
        if let Some(rep) = store.get_run_report(run_id).unwrap() {
            if matches!(
                rep.summary.status,
                RunStatus::Succeeded
                    | RunStatus::Failed
                    | RunStatus::PartialSuccess
                    | RunStatus::Cancelled
            ) {
                return rep;
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("timed out waiting for run {} to finish", run_id);
}

async fn configure_fake_codex(daemon: &RunningDaemon, script_path: &Path) {
    let apply_req = AgentConfigApplyRequest {
        host_id: daemon.server.store.host_meta().unwrap().host_id,
        agent: RemoteAgentId::Codex,
        scope: AgentConfigScope::Host,
        project_id: None,
        expected_revision: String::new(),
        model: Some("fake-codex-model".to_owned()),
        effort: Some("medium".to_owned()),
        permission_mode: Some(RemotePermissionMode::AcceptEdits),
        commit_gen_model: None,
        commit_gen_effort: None,
        bin_path: Some(script_path.to_string_lossy().into_owned()),
        api_key: None,
        remove_api_key: None,
        managed_provider: None,
    };
    let res = daemon
        .server
        .dispatch_request(
            "agent.config_apply",
            serde_json::to_value(apply_req).unwrap(),
        )
        .await
        .expect("configure fake codex");
    assert_eq!(res["agent"], "codex");
}

// ===========================================================================
// Test 1: Daemon lifecycle, flock, 0600 socket, doctor, agent config & bridge EOF
// ===========================================================================

#[tokio::test]
async fn test_daemon_lifecycle_flock_doctor_agent_config_and_bridge_eof() {
    let tmp = TempDir::new("lifecycle");
    let state_dir = tmp.path().join("state");
    let isolated_claude_dir = tmp.path().join("claude-cfg");
    fs::create_dir_all(&isolated_claude_dir).unwrap();

    // Spawn real `helm-host daemon` CLI binary with isolated Guard port (unreachable) and
    // isolated CLAUDE_CONFIG_DIR so tests never touch any real host Guard or ~/.claude/settings.json.
    let mut daemon_child = Command::new(helm_host_bin())
        .args(["daemon", "--state-dir", &state_dir.to_string_lossy()])
        .env("CLAUDE_GUARD_UI_PORT", "19999")
        .env("CLAUDE_CONFIG_DIR", &isolated_claude_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn helm-host daemon");

    let socket_path = state_dir.join("helm_host.ipc");
    for _ in 0..100 {
        if socket_path.exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(socket_path.exists(), "daemon must create helm_host.ipc");

    // 1. State dir 0700 & socket 0600
    let dir_mode = fs::metadata(&state_dir).unwrap().permissions().mode() & 0o777;
    assert_eq!(dir_mode, 0o700, "state dir must be 0700");
    let sock_mode = fs::metadata(&socket_path).unwrap().permissions().mode() & 0o777;
    assert_eq!(sock_mode, 0o600, "unix socket must be 0600");

    // 2. Second instance lock rejected (different process holds flock!)
    let second_lock = InstanceLock::acquire(&state_dir);
    match second_lock {
        Ok(_) => panic!("second daemon instance must fail flock"),
        Err(err) => assert_eq!(err.code, "daemon_already_running"),
    }

    // 3. CLI `systemd-unit` subcommand
    let unit_out = StdCommand::new(helm_host_bin())
        .args(["systemd-unit", "--state-dir", &state_dir.to_string_lossy()])
        .output()
        .expect("run systemd-unit");
    assert!(unit_out.status.success());
    let unit_text = String::from_utf8_lossy(&unit_out.stdout);
    assert!(unit_text.contains("ExecStart="));
    assert!(unit_text.contains("NoNewPrivileges=true"));
    assert!(unit_text.contains("UMask=0077"));

    // 4. Connect real `helm-host bridge` subprocess, run Ping + host.doctor
    let mut bridge = BridgeClient::connect(&state_dir, None).await;
    bridge.ping().await;

    let doctor_val = bridge.call("host.doctor", json!({})).await.unwrap();
    let doctor: HostDoctorReport = serde_json::from_value(doctor_val).unwrap();
    assert_eq!(
        doctor.capabilities.isolation_mode,
        IsolationMode::SingleUserScrubbed
    );
    assert!(doctor.capabilities.git_available);
    assert!(
        !doctor.capabilities.guard_available,
        "isolated guard port must report guard_available=false"
    );

    // 5. Remote Agent Config: write-only secret redaction + revision conflict + Guard fail-closed
    let fake_bin = tmp.path().join("bin/codex");
    write_executable_script(&fake_bin, "#!/bin/sh\necho 'codex 0.1.0-test'\n");
    let host_id = doctor.host_id.clone();

    let secret_value = "test-secret-value-9876543210-wxyz";
    let preview_req = AgentConfigApplyRequest {
        host_id: host_id.clone(),
        agent: RemoteAgentId::Codex,
        scope: AgentConfigScope::Host,
        project_id: None,
        expected_revision: String::new(),
        model: Some("o4-mini".to_owned()),
        effort: Some("high".to_owned()),
        permission_mode: Some(RemotePermissionMode::AcceptEdits),
        commit_gen_model: None,
        commit_gen_effort: None,
        bin_path: Some(fake_bin.to_string_lossy().into_owned()),
        api_key: Some(secret_value.to_owned()),
        remove_api_key: None,
        managed_provider: None,
    };
    let preview_val = bridge
        .call(
            "agent.config_preview",
            serde_json::to_value(&preview_req).unwrap(),
        )
        .await
        .unwrap();
    let preview_str = serde_json::to_string(&preview_val).unwrap();
    assert!(
        !preview_str.contains(secret_value),
        "preview must NEVER echo plaintext secret"
    );

    let applied_val = bridge
        .call(
            "agent.config_apply",
            serde_json::to_value(&preview_req).unwrap(),
        )
        .await
        .unwrap();
    let applied_str = serde_json::to_string(&applied_val).unwrap();
    assert!(
        !applied_str.contains(secret_value),
        "apply response must NEVER echo plaintext secret"
    );
    assert_eq!(applied_val["managedProvider"]["configured"], true);
    assert_eq!(applied_val["managedProvider"]["keyTail"], "****wxyz");
    assert_eq!(applied_val["externallyModified"], false);
    let saved_rev = applied_val["configRevision"]
        .as_str()
        .expect("configRevision")
        .to_owned();

    // Reading status immediately after save must report the exact same revision and not externallyModified.
    let status_list = bridge
        .call("agent.config_status", json!({ "scope": "host" }))
        .await
        .unwrap();
    let codex_status = status_list
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["agent"] == "codex")
        .unwrap();
    assert_eq!(codex_status["configRevision"].as_str(), Some(saved_rev.as_str()));
    assert_eq!(codex_status["externallyModified"], false);

    // Second save using the returned configRevision must succeed and support clearing model back to default.
    let reset_req = AgentConfigApplyRequest {
        expected_revision: saved_rev,
        model: Some(String::new()),
        api_key: None,
        ..preview_req.clone()
    };
    let reset_val = bridge
        .call(
            "agent.config_apply",
            serde_json::to_value(&reset_req).unwrap(),
        )
        .await
        .expect("second save with matching revision must succeed");
    assert!(reset_val["selectedModel"].is_null());
    assert_eq!(reset_val["externallyModified"], false);

    // Stale expected_revision must be rejected cleanly with conflict error
    let stale_req = AgentConfigApplyRequest {
        expected_revision: "rev-stale-mismatch".to_owned(),
        api_key: None,
        ..preview_req.clone()
    };
    let stale_err = bridge
        .call(
            "agent.config_apply",
            serde_json::to_value(&stale_req).unwrap(),
        )
        .await
        .expect_err("stale revision must fail");
    assert_eq!(stale_err.code, "config_conflict");

    // Claude protected mode fails closed when host Guard is absent
    let claude_guard_req = AgentConfigApplyRequest {
        host_id: host_id.clone(),
        agent: RemoteAgentId::Claude,
        scope: AgentConfigScope::Host,
        project_id: None,
        expected_revision: String::new(),
        model: None,
        effort: None,
        permission_mode: None,
        commit_gen_model: None,
        commit_gen_effort: None,
        bin_path: None,
        api_key: None,
        remove_api_key: None,
        managed_provider: Some(ManagedProviderMutation {
            route: Some("guard".to_owned()),
            ..Default::default()
        }),
    };
    let guard_err = bridge
        .call(
            "agent.config_apply",
            serde_json::to_value(&claude_guard_req).unwrap(),
        )
        .await
        .expect_err("protected Claude without host Guard must fail closed");
    assert_eq!(guard_err.code, "guard_unavailable");

    // 6. Disconnect bridge cleanly (SSH EOF) -> daemon stays alive for next client
    bridge.disconnect_cleanly().await;

    let mut bridge2 = BridgeClient::connect(&state_dir, None).await;
    bridge2.ping().await;
    bridge2.disconnect_cleanly().await;

    // 7. Send SIGTERM to daemon subprocess -> graceful shutdown removes socket & exits 0
    if let Some(pid) = daemon_child.id() {
        unsafe {
            libc::kill(pid as libc::pid_t, libc::SIGTERM);
        }
    }
    let exit_status = tokio::time::timeout(Duration::from_secs(5), daemon_child.wait())
        .await
        .expect("daemon SIGTERM shutdown timeout")
        .expect("wait daemon");
    assert!(
        exit_status.success(),
        "daemon must exit 0 on SIGTERM, got {exit_status:?}"
    );
    assert!(
        !socket_path.exists(),
        "graceful shutdown removes unix socket"
    );
}

// ===========================================================================
// Test 2: M1 Overnight Scheduled E2E + Decision #10 + No-Push Safety Gates
// ===========================================================================

#[tokio::test]
async fn test_m1_overnight_scheduled_e2e_and_no_push_gates() {
    let tmp = TempDir::new("m1-overnight");
    let state_dir = tmp.path().join("state");
    let (bare, clone) = init_bare_and_clone(tmp.path(), "demo-repo");

    let daemon = RunningDaemon::start(state_dir.clone(), None)
        .await
        .expect("start daemon");

    // Fake Codex script:
    // - Verifies SSH_AUTH_SOCK is scrubbed & GIT_SSH_COMMAND=/bin/false
    // - Verifies `--dangerously-skip-permissions` is never passed
    // - Behavior controlled by prompt keywords:
    //   * Commit-message prompt ("commit message" / "提交说明"): prints conventional commit
    //   * "MODE_NO_CHANGE": makes no edits
    //   * "MODE_AUTH_EXPIRED": prints "auth expired" & exits 1
    //   * "MODE_BROKEN": writes broken content so test fails
    //   * default: appends "overnight-ok" to src/app.txt
    let fake_codex = tmp.path().join("bin/fake-codex.sh");
    write_executable_script(
        &fake_codex,
        r#"#!/bin/sh
set -eu
if [ "${1:-}" = "--version" ]; then
  echo "fake-codex 1.0.0"
  exit 0
fi
if [ "${1:-}" = "login" ]; then
  echo "Logged in (test)"
  exit 0
fi
for arg in "$@"; do
  if [ "$arg" = "--dangerously-skip-permissions" ]; then
    echo "SECURITY VIOLATION: bypass flag passed" >&2
    exit 99
  fi
done
if [ -n "${SSH_AUTH_SOCK:-}" ]; then
  echo "SECURITY VIOLATION: SSH_AUTH_SOCK leaked" >&2
  exit 98
fi
if [ "${GIT_SSH_COMMAND:-}" != "/bin/false" ]; then
  echo "SECURITY VIOLATION: GIT_SSH_COMMAND not scrubbed (${GIT_SSH_COMMAND:-})" >&2
  exit 97
fi
PROMPT="${HELM_WORKFLOW_PROMPT:-$*}"
case "$PROMPT" in
  *"Conventional"*|*"commit message"*|*"提交信息"*|*"Return ONLY"*)
    echo "feat(app): apply overnight update"
    exit 0
    ;;
  *"MODE_AUTH_EXPIRED"*)
    echo "Error: auth expired, please login again" >&2
    exit 1
    ;;
  *"MODE_NO_CHANGE"*)
    echo "No changes required."
    exit 0
    ;;
  *"MODE_BROKEN"*)
    echo "broken-state" > src/app.txt
    echo "Wrote broken state."
    exit 0
    ;;
  *)
    printf "initial\novernight-ok\n" > src/app.txt
    echo "Updated src/app.txt cleanly."
    exit 0
    ;;
esac
"#,
    );
    configure_fake_codex(&daemon, &fake_codex).await;

    // Connect via real bridge to register workspace & workflow, then DISCONNECT bridge before running!
    let mut bridge = BridgeClient::connect(&state_dir, None).await;
    let host_id = daemon.server.store.host_meta().unwrap().host_id;

    let discovered_val = bridge
        .call(
            "workspace.discover_repos",
            json!({ "remotePath": clone.to_string_lossy(), "maxDepth": 2 }),
        )
        .await
        .unwrap();
    let discovered: Vec<DiscoveredRemoteRepo> = serde_json::from_value(discovered_val).unwrap();
    assert_eq!(discovered.len(), 1);
    assert!(discovered[0].is_git);

    let ws_create_val = bridge
        .call(
            "workspace.create",
            serde_json::to_value(WorkspaceCreateRequest {
                request_id: RequestId::from("ws-m1-1"),
                host_id: host_id.clone(),
                entry_mode: WorkspaceEntryMode::OpenRemoteDir,
                project_name: "demo-repo".to_owned(),
                task_title: "夜间开发任务".to_owned(),
                local_root_path: None,
                remote_project_root: Some(clone.to_string_lossy().into_owned()),
                remote_task_path: Some(clone.to_string_lossy().into_owned()),
                git_base_ref: Some("origin/main".to_owned()),
                selected_repo_rel_paths: None,
                selected_draft_paths: None,
                include_unpushed_commits: None,
                file_only_fallback: None,
            })
            .unwrap(),
        )
        .await
        .unwrap();
    let ws: WorkspaceCopy = serde_json::from_value(ws_create_val["workspace"].clone()).unwrap();
    let repo_id = ws.repos[0].repo_id.clone();

    // Create OvernightDev template workflow
    let wf_val = bridge
        .call(
            "workflow.create_from_template",
            json!({
                "templateId": WorkflowTemplateId::OvernightDev,
                "hostId": host_id,
                "workspaceCopyId": ws.workspace_copy_id,
                "noGitMode": false,
                "name": "overnight-e2e"
            }),
        )
        .await
        .unwrap();
    let wf_rec: WorkflowRecord = serde_json::from_value(wf_val).unwrap();
    let mut draft = wf_rec.draft;
    let test_cmd = "grep -q overnight-ok src/app.txt".to_owned();
    let test_digest = format!("sha256:{}", sha256_hex(test_cmd.as_bytes()));

    // Configure workflow nodes (trusted test script + pinned remote URL + every-minute cron)
    draft.trigger.mode = "cron".to_owned();
    draft.trigger.cron_expr = Some("* * * * *".to_owned());
    draft.trigger.timezone = "UTC".to_owned();
    draft
        .publish_scope
        .trusted_remote_urls
        .insert(repo_id.clone(), bare.to_string_lossy().into_owned());
    for node in &mut draft.nodes {
        match &mut node.config {
            WorkflowNodeConfig::Workspace { base_branch, .. } => {
                *base_branch = Some("origin/main".to_owned());
            }
            WorkflowNodeConfig::Agent { agent, prompt, .. } => {
                *agent = "codex".to_owned();
                *prompt = "Implement overnight-ok feature".to_owned();
            }
            WorkflowNodeConfig::Test {
                command,
                script_digest,
                trusted,
                ..
            } => {
                *command = test_cmd.clone();
                *script_digest = Some(test_digest.clone());
                *trusted = true;
            }
            WorkflowNodeConfig::Commit {
                generate_message,
                commit_agent,
                ..
            } => {
                *generate_message = true;
                *commit_agent = "codex".to_owned();
            }
            WorkflowNodeConfig::Push {
                trusted_remote_urls,
                ..
            } => {
                trusted_remote_urls.insert(repo_id.clone(), bare.to_string_lossy().into_owned());
            }
            _ => {}
        }
    }

    // Decision #10 check: publishing AutoPushNewBranch while allowSingleUserAutoPush == false MUST be blocked!
    let mut blocked_draft = draft.clone();
    blocked_draft.publish_mode = PublishMode::AutoPushNewBranch;
    blocked_draft.publish_scope.publish_mode = PublishMode::AutoPushNewBranch;
    for node in &mut blocked_draft.nodes {
        if let WorkflowNodeConfig::Push { publish_mode, .. } = &mut node.config {
            *publish_mode = PublishMode::AutoPushNewBranch;
        }
    }
    let val_blocked = bridge
        .call(
            "workflow.validate",
            serde_json::to_value(&blocked_draft).unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        val_blocked["valid"], false,
        "AutoPushNewBranch must be blocked on single-user host before opt-in"
    );

    // Sub-scenario A: Default CommitAwaitReview -> save, publish, DISCONNECT bridge, run via HostScheduler!
    let saved_val = bridge
        .call("workflow.save_draft", serde_json::to_value(&draft).unwrap())
        .await
        .unwrap();
    let saved: WorkflowRecord = serde_json::from_value(saved_val).unwrap();
    let pub_val = bridge
        .call(
            "workflow.publish",
            json!({
                "workflowId": saved.workflow_id,
                "draftRevision": saved.draft.draft_revision
            }),
        )
        .await
        .unwrap();
    let published: WorkflowRecord = serde_json::from_value(pub_val).unwrap();
    assert!(published.published.is_some());

    // Simulate Mac disconnecting / exiting before scheduled trigger fires!
    bridge.disconnect_cleanly().await;

    let scheduler = HostScheduler::new(daemon.server.store.clone(), daemon.server.executor.clone());
    let fire_time = now_ms() + 120_000;
    let started_runs = scheduler.tick_at(fire_time).await.unwrap();
    assert_eq!(
        started_runs.len(),
        1,
        "scheduler must fire scheduled workflow while Mac is offline"
    );

    // Repeated tick at the exact same slot MUST NOT double-fire (SQLite slot dedup)!
    let dup_runs = scheduler.tick_at(fire_time).await.unwrap();
    assert!(
        dup_runs.is_empty(),
        "same schedule slot must dispatch at most once"
    );

    let rep_a = wait_for_run_terminal(&daemon.server.store, &started_runs[0]).await;
    assert_eq!(
        rep_a.summary.status,
        RunStatus::Succeeded,
        "report: {rep_a:?}"
    );
    assert_eq!(rep_a.summary.trigger_kind, "scheduled");
    assert_eq!(rep_a.repos.len(), 1);
    assert!(rep_a.repos[0].commit_hash.is_some());
    assert_eq!(
        rep_a.repos[0].commit_message.as_deref(),
        Some("feat(app): apply overnight update")
    );
    assert_eq!(rep_a.repos[0].push_status, RepoPushStatus::AwaitingReview);
    let result_id = rep_a
        .summary
        .workspace_copy_id
        .as_ref()
        .expect("result worktree");
    assert_ne!(result_id, &ws.workspace_copy_id);
    let result = daemon
        .server
        .store
        .get_workspace(result_id)
        .unwrap()
        .unwrap();
    let task_dir = Path::new(result.repos[0].task_abs_path.as_ref().unwrap());
    assert_ne!(task_dir, clone);
    assert_eq!(
        run_git(task_dir, &["rev-parse", "HEAD"]),
        rep_a.repos[0].commit_hash.as_deref().unwrap()
    );
    assert_eq!(
        list_bare_branches(&bare),
        vec!["main".to_owned()],
        "default commitAwaitReview must NEVER push to remote"
    );

    // Sub-scenario B: Opt in `allowSingleUserAutoPush = true` -> push creates new unique helm/... branch!
    daemon
        .server
        .dispatch_request(
            "host.policy_update",
            json!({ "allowSingleUserAutoPush": true }),
        )
        .await
        .unwrap();
    let mut push_draft = published.draft.clone();
    push_draft.publish_mode = PublishMode::AutoPushNewBranch;
    push_draft.publish_scope.publish_mode = PublishMode::AutoPushNewBranch;
    for node in &mut push_draft.nodes {
        if let WorkflowNodeConfig::Push { publish_mode, .. } = &mut node.config {
            *publish_mode = PublishMode::AutoPushNewBranch;
        }
    }
    let saved_push: WorkflowRecord = serde_json::from_value(
        daemon
            .server
            .dispatch_request(
                "workflow.save_draft",
                serde_json::to_value(&push_draft).unwrap(),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    daemon
        .server
        .dispatch_request(
            "workflow.publish",
            json!({
                "workflowId": saved_push.workflow_id,
                "draftRevision": saved_push.draft.draft_revision
            }),
        )
        .await
        .unwrap();

    let run_push_runs = scheduler.tick_at(fire_time + 120_000).await.unwrap();
    assert_eq!(run_push_runs.len(), 1);
    let rep_b = wait_for_run_terminal(&daemon.server.store, &run_push_runs[0]).await;
    assert_eq!(
        rep_b.summary.status,
        RunStatus::Succeeded,
        "report: {rep_b:?}"
    );
    assert_eq!(rep_b.repos[0].push_status, RepoPushStatus::Pushed);
    let pushed_branch = rep_b.repos[0].target_branch.clone().unwrap();
    assert!(pushed_branch.starts_with("helm/"));
    let branches_after_b = list_bare_branches(&bare);
    assert!(
        branches_after_b.contains(&pushed_branch),
        "bare remote must contain pushed branch {pushed_branch}, got {branches_after_b:?}"
    );
    let branch_count_before_gates = branches_after_b.len();

    // Sub-scenario C(i): Test failure after max rework (2) NEVER pushes!
    let mut broken_draft = saved_push.draft.clone();
    for node in &mut broken_draft.nodes {
        if let WorkflowNodeConfig::Agent { prompt, .. } = &mut node.config {
            *prompt = "MODE_BROKEN".to_owned();
        }
    }
    let saved_broken: WorkflowRecord = serde_json::from_value(
        daemon
            .server
            .dispatch_request(
                "workflow.save_draft",
                serde_json::to_value(&broken_draft).unwrap(),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    daemon
        .server
        .dispatch_request(
            "workflow.publish",
            json!({
                "workflowId": saved_broken.workflow_id,
                "draftRevision": saved_broken.draft.draft_revision
            }),
        )
        .await
        .unwrap();
    let (run_broken, _) = daemon
        .server
        .executor
        .start_run(
            &RunWorkflowRequest {
                request_id: RequestId::from("run-broken-1"),
                workflow_id: saved_broken.workflow_id.clone(),
                dry_run: Some(false),
            },
            "manual",
            None,
        )
        .await
        .unwrap();
    let rep_broken = wait_for_run_terminal(&daemon.server.store, &run_broken.run_id).await;
    assert_eq!(rep_broken.summary.status, RunStatus::Failed);
    let rework_steps = rep_broken
        .step_attempts
        .iter()
        .filter(|s| s.status == StepAttemptStatus::ReworkTriggered)
        .count();
    assert_eq!(rework_steps, 2, "must rework at most maxRework=2 times");
    assert_eq!(
        list_bare_branches(&bare).len(),
        branch_count_before_gates,
        "test failure must NEVER push"
    );

    // Sub-scenario C(ii): No changes -> skips commit & push cleanly!
    let mut nochg_draft = saved_broken.draft.clone();
    for node in &mut nochg_draft.nodes {
        if let WorkflowNodeConfig::Agent { prompt, .. } = &mut node.config {
            *prompt = "MODE_NO_CHANGE".to_owned();
        }
        if let WorkflowNodeConfig::Test {
            command,
            script_digest,
            ..
        } = &mut node.config
        {
            let cmd = "true".to_owned();
            *script_digest = Some(format!("sha256:{}", sha256_hex(cmd.as_bytes())));
            *command = cmd;
        }
    }
    let saved_nochg: WorkflowRecord = serde_json::from_value(
        daemon
            .server
            .dispatch_request(
                "workflow.save_draft",
                serde_json::to_value(&nochg_draft).unwrap(),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    daemon
        .server
        .dispatch_request(
            "workflow.publish",
            json!({
                "workflowId": saved_nochg.workflow_id,
                "draftRevision": saved_nochg.draft.draft_revision
            }),
        )
        .await
        .unwrap();
    let (run_nochg, _) = daemon
        .server
        .executor
        .start_run(
            &RunWorkflowRequest {
                request_id: RequestId::from("run-nochg-1"),
                workflow_id: saved_nochg.workflow_id.clone(),
                dry_run: Some(false),
            },
            "manual",
            None,
        )
        .await
        .unwrap();
    let rep_nochg = wait_for_run_terminal(&daemon.server.store, &run_nochg.run_id).await;
    assert_eq!(rep_nochg.summary.status, RunStatus::Succeeded);
    assert_eq!(
        rep_nochg.repos[0].push_status,
        RepoPushStatus::SkippedNoChanges
    );
    assert_eq!(
        list_bare_branches(&bare).len(),
        branch_count_before_gates,
        "no-change run must NEVER push"
    );

    // Sub-scenario C(iii): Expired auth suspends into CredentialExpired approval & NEVER pushes!
    let mut auth_draft = saved_nochg.draft.clone();
    for node in &mut auth_draft.nodes {
        if let WorkflowNodeConfig::Agent { prompt, .. } = &mut node.config {
            *prompt = "MODE_AUTH_EXPIRED".to_owned();
        }
    }
    let saved_auth: WorkflowRecord = serde_json::from_value(
        daemon
            .server
            .dispatch_request(
                "workflow.save_draft",
                serde_json::to_value(&auth_draft).unwrap(),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    daemon
        .server
        .dispatch_request(
            "workflow.publish",
            json!({
                "workflowId": saved_auth.workflow_id,
                "draftRevision": saved_auth.draft.draft_revision
            }),
        )
        .await
        .unwrap();
    let (run_auth, _) = daemon
        .server
        .executor
        .start_run(
            &RunWorkflowRequest {
                request_id: RequestId::from("run-auth-1"),
                workflow_id: saved_auth.workflow_id.clone(),
                dry_run: Some(false),
            },
            "manual",
            None,
        )
        .await
        .unwrap();

    // Wait for WaitingApproval with CredentialExpired
    let mut pending_apr = None;
    for _ in 0..100 {
        let aprs = daemon
            .server
            .store
            .list_approvals(Some(ApprovalStatus::Pending))
            .unwrap();
        if let Some(a) = aprs.into_iter().find(|a| a.run_id == run_auth.run_id) {
            pending_apr = Some(a);
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let apr = pending_apr.expect("expired auth must pause for CredentialExpired approval");
    assert_eq!(apr.category, ApprovalCategory::CredentialExpired);

    // Deny approval -> run terminates Failed without pushing
    let deny_val = daemon
        .server
        .dispatch_request(
            "approval.respond",
            serde_json::to_value(ApprovalResponseRequest {
                request_id: RequestId::from("apr-deny-auth"),
                approval_id: apr.approval_id,
                decision: "deny".to_owned(),
                params: None,
                note: None,
                expected_staleness: apr.staleness,
            })
            .unwrap(),
        )
        .await
        .unwrap();
    let deny_res: ApprovalResponseResult = serde_json::from_value(deny_val).unwrap();
    assert!(deny_res.rejected_reason.is_none());

    let rep_auth = wait_for_run_terminal(&daemon.server.store, &run_auth.run_id).await;
    assert_eq!(rep_auth.summary.status, RunStatus::Failed);
    assert_eq!(
        list_bare_branches(&bare).len(),
        branch_count_before_gates,
        "auth-expired run must NEVER push"
    );

    // A reply with a matching token is still stale if files changed while waiting.
    let (drift_run, _) = daemon.server.executor.start_run(
        &RunWorkflowRequest {
            request_id: RequestId::from("run-auth-drift"),
            workflow_id: saved_auth.workflow_id.clone(),
            dry_run: Some(false),
        }, "manual", None,
    ).await.unwrap();
    let pending = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let Some(approval) = daemon.server.store.list_approvals(Some(ApprovalStatus::Pending))
                .unwrap().into_iter().find(|a| a.run_id == drift_run.run_id) {
                break approval;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }).await.unwrap();
    fs::write(state_dir.join("tasks").join(drift_run.run_id.as_str()).join("later.txt"), "changed").unwrap();
    let reply = daemon.server.dispatch_request("approval.respond", json!({
        "requestId": "apr-drift-auth",
        "approvalId": pending.approval_id,
        "decision": "reauth",
        "expectedStaleness": pending.staleness,
    })).await.unwrap();
    assert_eq!(reply["rejectedReason"], "stale");
    assert_eq!(wait_for_run_terminal(&daemon.server.store, &drift_run.run_id).await.summary.status, RunStatus::Failed);

    // Sub-scenario C(iv): Antigravity strictly forbidden in workflow preflight validation
    let mut agy_draft = saved_nochg.draft.clone();
    for node in &mut agy_draft.nodes {
        if let WorkflowNodeConfig::Agent { agent, .. } = &mut node.config {
            *agent = "antigravity".to_owned();
        }
    }
    let agy_val = daemon
        .server
        .dispatch_request(
            "workflow.validate",
            serde_json::to_value(&agy_draft).unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        agy_val["valid"], false,
        "Antigravity must be blocked by validator"
    );

    daemon.shutdown().await.unwrap();
}

// ===========================================================================
// Test 3: M2 Engine — Bounded Rework Feedback, Parallel/Join Gate, Immutable Published Version
// ===========================================================================

#[tokio::test]
async fn test_m2_rework_feedback_parallel_gate_and_immutable_version() {
    let tmp = TempDir::new("m2-engine");
    let state_dir = tmp.path().join("state");
    let (bare, clone) = init_bare_and_clone(tmp.path(), "m2-repo");

    let daemon = RunningDaemon::start(state_dir.clone(), None)
        .await
        .expect("start daemon");
    let host_id = daemon.server.store.host_meta().unwrap().host_id;

    // Fake Codex script:
    // - On commit prompt: returns Conventional Commit message
    // - On rework feedback (`[Previous test/review feedback]`): writes "fixed-after-rework"
    // - On "PROMPT_V1": writes "v1-frozen"
    // - On "PROMPT_V2": writes "v2-leaked"
    // - On "FAIL_BRANCH": exits 1
    // - Otherwise: writes "first-attempt-fail" (so test fails attempt 1 and triggers rework!)
    let fake_codex = tmp.path().join("bin/fake-codex-m2.sh");
    write_executable_script(
        &fake_codex,
        r#"#!/bin/sh
set -eu
if [ "${1:-}" = "--version" ]; then
  echo "fake-codex-m2 1.0.0"
  exit 0
fi
if [ "${1:-}" = "login" ]; then
  echo "Logged in (test)"
  exit 0
fi
PROMPT="${HELM_WORKFLOW_PROMPT:-$*}"
case "$PROMPT" in
  *"Conventional"*|*"commit message"*|*"提交信息"*|*"Return ONLY"*)
    echo "fix(m2): pass after rework"
    exit 0
    ;;
  *"FAIL_BRANCH"*)
    echo "required parallel branch failed" >&2
    exit 1
    ;;
  *"PROMPT_V2"*)
    echo "v2-leaked" > src/app.txt
    exit 0
    ;;
  *"PROMPT_V1"*)
    echo "v1-frozen" > src/app.txt
    exit 0
    ;;
  *"Previous test/review feedback"*)
    echo "fixed-after-rework" > src/app.txt
    echo "Fixed on attempt 2 using feedback."
    exit 0
    ;;
  *)
    echo "first-attempt-fail" > src/app.txt
    echo "Initial attempt."
    exit 0
    ;;
esac
"#,
    );
    configure_fake_codex(&daemon, &fake_codex).await;

    let ws_val = daemon
        .server
        .dispatch_request(
            "workspace.create",
            serde_json::to_value(WorkspaceCreateRequest {
                request_id: RequestId::from("ws-m2-1"),
                host_id: host_id.clone(),
                entry_mode: WorkspaceEntryMode::OpenRemoteDir,
                project_name: "m2-repo".to_owned(),
                task_title: "M2 测试".to_owned(),
                local_root_path: None,
                remote_project_root: Some(clone.to_string_lossy().into_owned()),
                remote_task_path: Some(clone.to_string_lossy().into_owned()),
                git_base_ref: Some("origin/main".to_owned()),
                selected_repo_rel_paths: None,
                selected_draft_paths: None,
                include_unpushed_commits: None,
                file_only_fallback: None,
            })
            .unwrap(),
        )
        .await
        .unwrap();
    let ws: WorkspaceCopy = serde_json::from_value(ws_val["workspace"].clone()).unwrap();
    let repo_id = ws.repos[0].repo_id.clone();

    // --- 3A: Bounded rework recovers on attempt 2 ---
    let wf_rec: WorkflowRecord = serde_json::from_value(
        daemon
            .server
            .dispatch_request(
                "workflow.create_from_template",
                json!({
                    "templateId": WorkflowTemplateId::OvernightDev,
                    "hostId": host_id,
                    "workspaceCopyId": ws.workspace_copy_id,
                    "noGitMode": false,
                    "name": "rework-test"
                }),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    let mut draft = wf_rec.draft;
    let test_cmd = "grep -q fixed-after-rework src/app.txt".to_owned();
    let test_digest = format!("sha256:{}", sha256_hex(test_cmd.as_bytes()));
    for node in &mut draft.nodes {
        match &mut node.config {
            WorkflowNodeConfig::Workspace { base_branch, .. } => {
                *base_branch = Some("origin/main".to_owned());
            }
            WorkflowNodeConfig::Agent { agent, prompt, .. } => {
                *agent = "codex".to_owned();
                *prompt = "Do rework task".to_owned();
            }
            WorkflowNodeConfig::Test {
                command,
                script_digest,
                trusted,
                ..
            } => {
                *command = test_cmd.clone();
                *script_digest = Some(test_digest.clone());
                *trusted = true;
            }
            WorkflowNodeConfig::Commit { commit_agent, .. } => {
                *commit_agent = "codex".to_owned();
            }
            _ => {}
        }
    }
    let saved: WorkflowRecord = serde_json::from_value(
        daemon
            .server
            .dispatch_request("workflow.save_draft", serde_json::to_value(&draft).unwrap())
            .await
            .unwrap(),
    )
    .unwrap();
    daemon
        .server
        .dispatch_request(
            "workflow.publish",
            json!({
                "workflowId": saved.workflow_id,
                "draftRevision": saved.draft.draft_revision
            }),
        )
        .await
        .unwrap();

    let (run_rw, _) = daemon
        .server
        .executor
        .start_run(
            &RunWorkflowRequest {
                request_id: RequestId::from("run-rework-1"),
                workflow_id: saved.workflow_id.clone(),
                dry_run: Some(false),
            },
            "manual",
            None,
        )
        .await
        .unwrap();
    let rep_rw = wait_for_run_terminal(&daemon.server.store, &run_rw.run_id).await;
    assert_eq!(
        rep_rw.summary.status,
        RunStatus::Succeeded,
        "report: {rep_rw:?}"
    );
    let rw_count = rep_rw
        .step_attempts
        .iter()
        .filter(|s| s.status == StepAttemptStatus::ReworkTriggered)
        .count();
    assert_eq!(
        rw_count, 1,
        "expected exactly 1 rework trigger before attempt 2 passed"
    );
    assert!(rep_rw.repos[0].commit_hash.is_some());

    // --- 3B: Immutable published version isolated from subsequent draft edits ---
    let mut v1_draft = saved.draft.clone();
    let v1_test = "grep -q v1-frozen src/app.txt".to_owned();
    let v1_digest = format!("sha256:{}", sha256_hex(v1_test.as_bytes()));
    for node in &mut v1_draft.nodes {
        match &mut node.config {
            WorkflowNodeConfig::Agent { prompt, .. } => *prompt = "PROMPT_V1".to_owned(),
            WorkflowNodeConfig::Test {
                command,
                script_digest,
                ..
            } => {
                *command = v1_test.clone();
                *script_digest = Some(v1_digest.clone());
            }
            _ => {}
        }
    }
    let saved_v1: WorkflowRecord = serde_json::from_value(
        daemon
            .server
            .dispatch_request(
                "workflow.save_draft",
                serde_json::to_value(&v1_draft).unwrap(),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    daemon
        .server
        .dispatch_request(
            "workflow.publish",
            json!({
                "workflowId": saved_v1.workflow_id,
                "draftRevision": saved_v1.draft.draft_revision
            }),
        )
        .await
        .unwrap();

    // Edit draft to PROMPT_V2 WITHOUT publishing!
    let mut unpub_draft = saved_v1.draft.clone();
    for node in &mut unpub_draft.nodes {
        if let WorkflowNodeConfig::Agent { prompt, .. } = &mut node.config {
            *prompt = "PROMPT_V2".to_owned();
        }
    }
    daemon
        .server
        .dispatch_request(
            "workflow.save_draft",
            serde_json::to_value(&unpub_draft).unwrap(),
        )
        .await
        .unwrap();

    let (run_imm, _) = daemon
        .server
        .executor
        .start_run(
            &RunWorkflowRequest {
                request_id: RequestId::from("run-immutable-1"),
                workflow_id: saved_v1.workflow_id.clone(),
                dry_run: Some(false),
            },
            "manual",
            None,
        )
        .await
        .unwrap();
    let rep_imm = wait_for_run_terminal(&daemon.server.store, &run_imm.run_id).await;
    assert_eq!(
        rep_imm.summary.status,
        RunStatus::Succeeded,
        "frozen v1 must still run PROMPT_V1 and pass v1-frozen check, ignoring unpublished draft"
    );

    // --- 3C: Parallel / Join blocks Commit & Push when any required branch fails ---
    let mut par_draft = WorkflowDraft {
        workflow_id: helm_core::protocol::WorkflowId::from("wf-parallel-gate"),
        name: "parallel-gate".to_owned(),
        description: String::new(),
        template_id: Some(WorkflowTemplateId::Blank),
        host_id: host_id.clone(),
        project_id: None,
        workspace_copy_id: Some(ws.workspace_copy_id.clone()),
        no_git_mode: false,
        trigger: Default::default(),
        publish_mode: PublishMode::CommitAwaitReview,
        publish_scope: Default::default(),
        nodes: vec![
            WorkflowNode {
                id: NodeId::from("n-trig"),
                kind: WorkflowNodeKind::Trigger,
                title: "触发".to_owned(),
                position: WorkflowPosition { x: 0.0, y: 0.0 },
                manual_position: None,
                config: WorkflowNodeConfig::Trigger {
                    trigger: Default::default(),
                },
            },
            WorkflowNode {
                id: NodeId::from("n-ws"),
                kind: WorkflowNodeKind::Workspace,
                title: "准备空间".to_owned(),
                position: WorkflowPosition { x: 100.0, y: 0.0 },
                manual_position: None,
                config: WorkflowNodeConfig::Workspace {
                    source_mode: "gitBranch".to_owned(),
                    base_branch: Some("origin/main".to_owned()),
                    pinned_commit: None,
                    snapshot_id: None,
                    branch_prefix: "helm/".to_owned(),
                    repo_ids: vec![repo_id.clone()],
                    create_isolated_worktree: true,
                },
            },
            WorkflowNode {
                id: NodeId::from("n-par"),
                kind: WorkflowNodeKind::Parallel,
                title: "并行检查".to_owned(),
                position: WorkflowPosition { x: 200.0, y: 0.0 },
                manual_position: None,
                config: WorkflowNodeConfig::Parallel {
                    branch_labels: vec!["branch-ok".to_owned(), "branch-fail".to_owned()],
                    on_sibling_failure: "letFinish".to_owned(),
                },
            },
            WorkflowNode {
                id: NodeId::from("n-b1"),
                kind: WorkflowNodeKind::Agent,
                title: "分支一".to_owned(),
                position: WorkflowPosition { x: 300.0, y: -50.0 },
                manual_position: None,
                config: WorkflowNodeConfig::Agent {
                    agent: "codex".to_owned(),
                    model: None,
                    effort: None,
                    permission_mode: RemotePermissionMode::ReadOnly,
                    prompt: "MODE_NO_CHANGE".to_owned(),
                    timeout_minutes: 5,
                    wait_for_subagents: true,
                    write_repo_ids: None,
                    isolated_copy_key: None,
                },
            },
            WorkflowNode {
                id: NodeId::from("n-b2"),
                kind: WorkflowNodeKind::Agent,
                title: "分支二".to_owned(),
                position: WorkflowPosition { x: 300.0, y: 50.0 },
                manual_position: None,
                config: WorkflowNodeConfig::Agent {
                    agent: "codex".to_owned(),
                    model: None,
                    effort: None,
                    permission_mode: RemotePermissionMode::ReadOnly,
                    prompt: "FAIL_BRANCH".to_owned(),
                    timeout_minutes: 5,
                    wait_for_subagents: true,
                    write_repo_ids: None,
                    isolated_copy_key: None,
                },
            },
            WorkflowNode {
                id: NodeId::from("n-join"),
                kind: WorkflowNodeKind::Join,
                title: "汇合".to_owned(),
                position: WorkflowPosition { x: 400.0, y: 0.0 },
                manual_position: None,
                config: WorkflowNodeConfig::Join {
                    wait_mode: "allRequired".to_owned(),
                    merge_strategy: "readOnly".to_owned(),
                },
            },
            WorkflowNode {
                id: NodeId::from("n-commit"),
                kind: WorkflowNodeKind::Commit,
                title: "提交".to_owned(),
                position: WorkflowPosition { x: 500.0, y: 0.0 },
                manual_position: None,
                config: WorkflowNodeConfig::Commit {
                    generate_message: false,
                    commit_agent: "codex".to_owned(),
                    commit_language: "en".to_owned(),
                    commit_custom_language: None,
                    commit_instructions: None,
                    per_repo: true,
                    freeze_tested_tree: false,
                },
            },
            WorkflowNode {
                id: NodeId::from("n-report"),
                kind: WorkflowNodeKind::Report,
                title: "报告".to_owned(),
                position: WorkflowPosition { x: 600.0, y: 0.0 },
                manual_position: None,
                config: WorkflowNodeConfig::Report {
                    include_session_link: true,
                    include_diff_summary: true,
                    preserve_copy_when_unbrought: true,
                },
            },
        ],
        edges: vec![
            WorkflowEdge {
                id: EdgeId::from("e1"),
                from: NodeId::from("n-trig"),
                to: NodeId::from("n-ws"),
                condition: WorkflowEdgeCondition::OnSuccess,
                max_rework: None,
                label: None,
            },
            WorkflowEdge {
                id: EdgeId::from("e2"),
                from: NodeId::from("n-ws"),
                to: NodeId::from("n-par"),
                condition: WorkflowEdgeCondition::OnSuccess,
                max_rework: None,
                label: None,
            },
            WorkflowEdge {
                id: EdgeId::from("e3"),
                from: NodeId::from("n-par"),
                to: NodeId::from("n-b1"),
                condition: WorkflowEdgeCondition::Always,
                max_rework: None,
                label: None,
            },
            WorkflowEdge {
                id: EdgeId::from("e4"),
                from: NodeId::from("n-par"),
                to: NodeId::from("n-b2"),
                condition: WorkflowEdgeCondition::Always,
                max_rework: None,
                label: None,
            },
            WorkflowEdge {
                id: EdgeId::from("e5"),
                from: NodeId::from("n-b1"),
                to: NodeId::from("n-join"),
                condition: WorkflowEdgeCondition::Always,
                max_rework: None,
                label: None,
            },
            WorkflowEdge {
                id: EdgeId::from("e6"),
                from: NodeId::from("n-b2"),
                to: NodeId::from("n-join"),
                condition: WorkflowEdgeCondition::Always,
                max_rework: None,
                label: None,
            },
            WorkflowEdge {
                id: EdgeId::from("e7"),
                from: NodeId::from("n-join"),
                to: NodeId::from("n-commit"),
                condition: WorkflowEdgeCondition::OnSuccess,
                max_rework: None,
                label: None,
            },
            WorkflowEdge {
                id: EdgeId::from("e8"),
                from: NodeId::from("n-join"),
                to: NodeId::from("n-report"),
                condition: WorkflowEdgeCondition::OnFailure,
                max_rework: None,
                label: None,
            },
            WorkflowEdge {
                id: EdgeId::from("e9"),
                from: NodeId::from("n-commit"),
                to: NodeId::from("n-report"),
                condition: WorkflowEdgeCondition::OnSuccess,
                max_rework: None,
                label: None,
            },
        ],
        draft_revision: 1,
        published_version_id: None,
        updated_at_ms: now_ms(),
    };
    par_draft
        .publish_scope
        .trusted_remote_urls
        .insert(repo_id, bare.to_string_lossy().into_owned());
    let saved_par: WorkflowRecord = serde_json::from_value(
        daemon
            .server
            .dispatch_request(
                "workflow.save_draft",
                serde_json::to_value(&par_draft).unwrap(),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    daemon
        .server
        .dispatch_request(
            "workflow.publish",
            json!({
                "workflowId": saved_par.workflow_id,
                "draftRevision": saved_par.draft.draft_revision
            }),
        )
        .await
        .unwrap();

    let (run_par, _) = daemon
        .server
        .executor
        .start_run(
            &RunWorkflowRequest {
                request_id: RequestId::from("run-par-1"),
                workflow_id: saved_par.workflow_id.clone(),
                dry_run: Some(false),
            },
            "manual",
            None,
        )
        .await
        .unwrap();
    let rep_par = wait_for_run_terminal(&daemon.server.store, &run_par.run_id).await;
    assert_eq!(rep_par.summary.status, RunStatus::Failed);
    assert!(
        !rep_par
            .step_attempts
            .iter()
            .any(|s| s.node_kind == WorkflowNodeKind::Commit),
        "failed required parallel branch MUST block Commit step"
    );

    daemon.shutdown().await.unwrap();
}

// ===========================================================================
// Test 4: M5 Resilience — sinceSeq Replay, Approvals, Reconcile, Branch Race,
//         2-Repo Partial Push + Single-Repo Retry, and Daemon Restart Recovery
// ===========================================================================

#[tokio::test]
async fn test_m5_resilience_replay_approvals_partial_push_and_restart_recovery() {
    let tmp = TempDir::new("m5-resilience");
    let state_dir = tmp.path().join("state");

    // Multi-repo parent dir containing repo-a and repo-b
    let multi_root = tmp.path().join("multi-ws");
    fs::create_dir_all(&multi_root).unwrap();
    let (bare_a, clone_a) = init_bare_and_clone(&multi_root, "repo-a");
    let (bare_b, clone_b) = init_bare_and_clone(&multi_root, "repo-b");
    // Move bare repos outside multi_root so repo discovery sees ONLY clone_a and clone_b!
    let bare_root = tmp.path().join("bares");
    fs::create_dir_all(&bare_root).unwrap();
    let bare_a_moved = bare_root.join("repo-a.git");
    let bare_b_moved = bare_root.join("repo-b.git");
    fs::rename(&bare_a, &bare_a_moved).unwrap();
    fs::rename(&bare_b, &bare_b_moved).unwrap();
    run_git(
        &clone_a,
        &[
            "remote",
            "set-url",
            "origin",
            &bare_a_moved.to_string_lossy(),
        ],
    );
    run_git(
        &clone_b,
        &[
            "remote",
            "set-url",
            "origin",
            &bare_b_moved.to_string_lossy(),
        ],
    );

    // Install pre-receive hook on bare repo-b to simulate partial push failure!
    let hook_b = bare_b_moved.join("hooks/pre-receive");
    write_executable_script(
        &hook_b,
        "#!/bin/sh\necho 'hook rejecting repo-b' >&2\nexit 1\n",
    );

    let daemon = RunningDaemon::start(state_dir.clone(), None)
        .await
        .expect("start daemon");
    let host_id = daemon.server.store.host_meta().unwrap().host_id;

    // --- 4A: Reconnect `sinceSeq` incremental event replay ---
    let bridge1 = BridgeClient::connect(&state_dir, None).await;
    let seq_before = bridge1.welcome_latest_seq;
    bridge1.disconnect_cleanly().await;

    // Emit 2 events while disconnected
    let ev1 = daemon
        .server
        .store
        .append_event(CloudEventPayload::ReceiptUpdated {
            receipt: RequestReceipt {
                request_id: RequestId::from("offline-ev-1"),
                status: RequestReceiptStatus::Confirmed,
                action: "test.offline".to_owned(),
                updated_at_ms: now_ms(),
                detail: Some("first missed event".to_owned()),
            },
        })
        .unwrap();
    let ev2 = daemon
        .server
        .store
        .append_event(CloudEventPayload::ReceiptUpdated {
            receipt: RequestReceipt {
                request_id: RequestId::from("offline-ev-2"),
                status: RequestReceiptStatus::Confirmed,
                action: "test.offline".to_owned(),
                updated_at_ms: now_ms(),
                detail: Some("second missed event".to_owned()),
            },
        })
        .unwrap();
    assert!(ev2.seq > ev1.seq && ev1.seq > seq_before);

    // Reconnect with sinceSeq = seq_before -> must immediately replay ev1 & ev2
    let mut bridge2 = BridgeClient::connect(&state_dir, Some(seq_before)).await;
    bridge2.ping().await; // flushes any replayed frames preceding Pong
    let replayed_seqs: Vec<u64> = bridge2.buffered_events.iter().map(|e| e.seq).collect();
    assert!(
        replayed_seqs.contains(&ev1.seq) && replayed_seqs.contains(&ev2.seq),
        "expected replayed events > {seq_before}, got {replayed_seqs:?}"
    );
    let polled_val = bridge2
        .call(
            "events.poll",
            json!({ "sinceSeq": seq_before, "limit": 50 }),
        )
        .await
        .unwrap();
    let polled: PollEventsResult = serde_json::from_value(polled_val).unwrap();
    assert_eq!(polled.events.len(), 2);
    assert_eq!(polled.last_seq, ev2.seq);
    bridge2.disconnect_cleanly().await;

    // --- 4B: Approvals — dedup, staleness guard, duplicate reply guard, TTL expiry ---
    let apr_input = CreateApprovalInput {
        workflow_id: None,
        workflow_name: Some("test-wf".to_owned()),
        run_id: RunId::from("run-apr-1"),
        step_id: helm_core::protocol::StepId::from("step-apr-1"),
        step_title: "权限确认".to_owned(),
        repo_names: vec!["repo-a".to_owned()],
        category: ApprovalCategory::Permission,
        summary: "需要执行外部命令".to_owned(),
        raw_request: "npm run deploy-check".to_owned(),
        impact: "仅影响当前步骤".to_owned(),
        target: "node-agent".to_owned(),
        content_version: "ver-aaa".to_owned(),
        ttl_ms: Some(60_000),
        allowed_actions: vec!["approveOnce".to_owned(), "deny".to_owned()],
        param_schema: None,
    };
    let (apr1, is_dup1) =
        create_or_dedup_approval(&daemon.server.store, apr_input.clone()).unwrap();
    assert!(!is_dup1);
    assert_eq!(apr1.dedup_count, 1);

    let (apr2, is_dup2) = create_or_dedup_approval(&daemon.server.store, apr_input).unwrap();
    assert!(is_dup2);
    assert_eq!(apr2.approval_id, apr1.approval_id);
    assert_eq!(apr2.dedup_count, 2);

    // Stale token mismatch -> rejectedReason == "stale"
    let mut bad_token = apr2.staleness.clone();
    bad_token.content_version = "ver-drifted".to_owned();
    let stale_val = daemon
        .server
        .dispatch_request(
            "approval.respond",
            serde_json::to_value(ApprovalResponseRequest {
                request_id: RequestId::from("apr-resp-stale"),
                approval_id: apr2.approval_id.clone(),
                decision: "approveOnce".to_owned(),
                params: None,
                note: None,
                expected_staleness: bad_token,
            })
            .unwrap(),
        )
        .await
        .unwrap();
    let stale_res: ApprovalResponseResult = serde_json::from_value(stale_val).unwrap();
    assert_eq!(stale_res.rejected_reason.as_deref(), Some("stale"));

    // Create fresh approval for valid accept + duplicate reply rejection
    let (apr_ok, _) = create_or_dedup_approval(
        &daemon.server.store,
        CreateApprovalInput {
            workflow_id: None,
            workflow_name: None,
            run_id: RunId::from("run-apr-2"),
            step_id: helm_core::protocol::StepId::from("step-apr-2"),
            step_title: "业务确认".to_owned(),
            repo_names: vec![],
            category: ApprovalCategory::BusinessQuestion,
            summary: "确认参数".to_owned(),
            raw_request: "choose target env".to_owned(),
            impact: "只影响本步".to_owned(),
            target: "node-q".to_owned(),
            content_version: "ver-bbb".to_owned(),
            ttl_ms: Some(60_000),
            allowed_actions: vec!["approveOnce".to_owned(), "deny".to_owned()],
            param_schema: None,
        },
    )
    .unwrap();
    let ok_res: ApprovalResponseResult = serde_json::from_value(
        daemon
            .server
            .dispatch_request(
                "approval.respond",
                serde_json::to_value(ApprovalResponseRequest {
                    request_id: RequestId::from("apr-resp-first"),
                    approval_id: apr_ok.approval_id.clone(),
                    decision: "approveOnce".to_owned(),
                    params: None,
                    note: None,
                    expected_staleness: apr_ok.staleness.clone(),
                })
                .unwrap(),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(ok_res.rejected_reason.is_none());
    assert_eq!(ok_res.approval.status, ApprovalStatus::Approved);

    // Duplicate reply with new requestId -> rejectedReason == "duplicate"
    let dup_res: ApprovalResponseResult = serde_json::from_value(
        daemon
            .server
            .dispatch_request(
                "approval.respond",
                serde_json::to_value(ApprovalResponseRequest {
                    request_id: RequestId::from("apr-resp-second"),
                    approval_id: apr_ok.approval_id.clone(),
                    decision: "deny".to_owned(),
                    params: None,
                    note: None,
                    expected_staleness: apr_ok.staleness.clone(),
                })
                .unwrap(),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(dup_res.rejected_reason.as_deref(), Some("duplicate"));
    assert_eq!(dup_res.approval.status, ApprovalStatus::Approved);

    // Expired TTL approval -> rejectedReason == "expired"
    let (mut apr_exp, _) = create_or_dedup_approval(
        &daemon.server.store,
        CreateApprovalInput {
            workflow_id: None,
            workflow_name: None,
            run_id: RunId::from("run-apr-3"),
            step_id: helm_core::protocol::StepId::from("step-apr-3"),
            step_title: "超时确认".to_owned(),
            repo_names: vec![],
            category: ApprovalCategory::Permission,
            summary: "即将超时".to_owned(),
            raw_request: "echo hi".to_owned(),
            impact: "只影响本步".to_owned(),
            target: "node-exp".to_owned(),
            content_version: "ver-ccc".to_owned(),
            ttl_ms: Some(1),
            allowed_actions: vec!["approveOnce".to_owned(), "deny".to_owned()],
            param_schema: None,
        },
    )
    .unwrap();
    apr_exp.expires_at_ms = Some(now_ms().saturating_sub(1000));
    daemon
        .server
        .store
        .save_approval(&apr_exp, "exp-key")
        .unwrap();
    let exp_res: ApprovalResponseResult = serde_json::from_value(
        daemon
            .server
            .dispatch_request(
                "approval.respond",
                serde_json::to_value(ApprovalResponseRequest {
                    request_id: RequestId::from("apr-resp-exp"),
                    approval_id: apr_exp.approval_id.clone(),
                    decision: "approveOnce".to_owned(),
                    params: None,
                    note: None,
                    expected_staleness: ApprovalStalenessToken {
                        ..apr_exp.staleness.clone()
                    },
                })
                .unwrap(),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(exp_res.rejected_reason.as_deref(), Some("expired"));
    assert_eq!(exp_res.approval.status, ApprovalStatus::Expired);

    // --- 4C: Idempotent `request.reconcile` via real `git ls-remote` ---
    let main_oid = run_git(&clone_a, &["rev-parse", "HEAD"]);
    let pending_exists_id = RequestId::from("req-push-lost-exists");
    daemon
        .server
        .store
        .save_idempotent_request(
            &RequestReceipt {
                request_id: pending_exists_id.clone(),
                status: RequestReceiptStatus::PendingVerification,
                action: "run.push".to_owned(),
                updated_at_ms: now_ms(),
                detail: Some("推送超时，待核实".to_owned()),
            },
            None,
            Some(&json!({
                "kind": "push",
                "repoDir": clone_a.to_string_lossy(),
                "remoteName": "origin",
                "targetBranch": "main",
                "expectedCommitOid": main_oid,
            })),
        )
        .unwrap();
    let rec_ok: RequestReceipt = serde_json::from_value(
        daemon
            .server
            .dispatch_request(
                "request.reconcile",
                json!({ "requestId": pending_exists_id }),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(rec_ok.status, RequestReceiptStatus::Confirmed);

    let pending_missing_id = RequestId::from("req-push-lost-missing");
    daemon
        .server
        .store
        .save_idempotent_request(
            &RequestReceipt {
                request_id: pending_missing_id.clone(),
                status: RequestReceiptStatus::PendingVerification,
                action: "run.push".to_owned(),
                updated_at_ms: now_ms(),
                detail: Some("推送超时，待核实".to_owned()),
            },
            None,
            Some(&json!({
                "kind": "push",
                "repoDir": clone_a.to_string_lossy(),
                "remoteName": "origin",
                "targetBranch": "helm/never-landed",
                "expectedCommitOid": main_oid,
            })),
        )
        .unwrap();
    let rec_miss: RequestReceipt = serde_json::from_value(
        daemon
            .server
            .dispatch_request(
                "request.reconcile",
                json!({ "requestId": pending_missing_id }),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(rec_miss.status, RequestReceiptStatus::Failed);

    // --- 4D: Pre-existing branch race halt ---
    run_git(&clone_a, &["branch", "helm/race-taken"]);
    run_git(&clone_a, &["push", "origin", "helm/race-taken"]);
    // Make a real new commit on a local branch so HEAD != base_commit_oid, then try pushing to pre-existing helm/race-taken
    run_git(&clone_a, &["checkout", "-b", "helm/race-local"]);
    fs::write(clone_a.join("src/race.txt"), "race-commit\n").unwrap();
    run_git(&clone_a, &["add", "src/race.txt"]);
    run_git(&clone_a, &["commit", "-m", "feat: race test"]);
    let head_tree_race = run_git(&clone_a, &["rev-parse", "HEAD^{tree}"]);
    let race_outcome =
        helm_core::publish::publish_new_task_branch(&helm_core::publish::NewBranchPublishRequest {
            git_bin: Path::new("git"),
            repo_dir: &clone_a,
            remote_name: "origin",
            expected_remote_url: &bare_a_moved.to_string_lossy(),
            local_branch: "helm/race-local",
            target_branch: "helm/race-taken",
            required_branch_prefix: "helm/",
            base_commit_oid: &main_oid,
            expected_tested_tree_oid: &head_tree_race,
            allowed_path_globs: &[],
            blocked_path_globs: &[],
            policy: helm_core::publish::PublishPolicyCheck {
                isolation_mode: IsolationMode::SingleUserScrubbed,
                allow_single_user_auto_push: true,
                max_permission_ceiling: RemotePermissionMode::AcceptEdits,
            },
            publish_env: &std::collections::HashMap::new(),
        })
        .await
        .unwrap();
    assert_eq!(race_outcome.status, RepoPushStatus::BranchAlreadyExists);
    // Restore clone_a back to main cleanly for step 4E
    run_git(&clone_a, &["checkout", "main"]);
    let head_tree_a = run_git(&clone_a, &["rev-parse", "HEAD^{tree}"]);

    // --- 4E: 2-repo partial push failure -> PartialSuccess -> fix hook -> single-repo retry! ---
    let fake_multi_codex = tmp.path().join("bin/fake-multi-codex.sh");
    write_executable_script(
        &fake_multi_codex,
        r#"#!/bin/sh
set -eu
if [ "${1:-}" = "--version" ]; then
  echo "fake-multi-codex 1.0.0"
  exit 0
fi
if [ "${1:-}" = "login" ]; then
  echo "Logged in (test)"
  exit 0
fi
PROMPT="${HELM_WORKFLOW_PROMPT:-$*}"
case "$PROMPT" in
  *"Conventional"*|*"commit message"*|*"提交信息"*|*"Return ONLY"*)
    echo "feat(multi): sync both repos"
    exit 0
    ;;
  *)
    printf "initial\nmulti-ok\n" > repo-a/src/app.txt
    printf "initial\nmulti-ok\n" > repo-b/src/app.txt
    echo "Updated repo-a and repo-b."
    exit 0
    ;;
esac
"#,
    );
    configure_fake_codex(&daemon, &fake_multi_codex).await;
    daemon
        .server
        .dispatch_request(
            "host.policy_update",
            json!({ "allowSingleUserAutoPush": true }),
        )
        .await
        .unwrap();

    let ws_multi_val = daemon
        .server
        .dispatch_request(
            "workspace.create",
            serde_json::to_value(WorkspaceCreateRequest {
                request_id: RequestId::from("ws-multi-1"),
                host_id: host_id.clone(),
                entry_mode: WorkspaceEntryMode::OpenRemoteDir,
                project_name: "multi-ws".to_owned(),
                task_title: "双仓部分推送测试".to_owned(),
                local_root_path: None,
                remote_project_root: Some(multi_root.to_string_lossy().into_owned()),
                remote_task_path: Some(multi_root.to_string_lossy().into_owned()),
                git_base_ref: Some("origin/main".to_owned()),
                selected_repo_rel_paths: None,
                selected_draft_paths: None,
                include_unpushed_commits: None,
                file_only_fallback: None,
            })
            .unwrap(),
        )
        .await
        .unwrap();
    let ws_multi: WorkspaceCopy =
        serde_json::from_value(ws_multi_val["workspace"].clone()).unwrap();
    assert_eq!(
        ws_multi.repos.len(),
        2,
        "must discover both repo-a and repo-b"
    );

    let wf_multi: WorkflowRecord = serde_json::from_value(
        daemon
            .server
            .dispatch_request(
                "workflow.create_from_template",
                json!({
                    "templateId": WorkflowTemplateId::OvernightDev,
                    "hostId": host_id,
                    "workspaceCopyId": ws_multi.workspace_copy_id,
                    "noGitMode": false,
                    "name": "multi-partial-push"
                }),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    let mut multi_draft = wf_multi.draft;
    multi_draft.publish_mode = PublishMode::AutoPushNewBranch;
    multi_draft.publish_scope.publish_mode = PublishMode::AutoPushNewBranch;
    let multi_test =
        "grep -q multi-ok repo-a/src/app.txt && grep -q multi-ok repo-b/src/app.txt".to_owned();
    let multi_digest = format!("sha256:{}", sha256_hex(multi_test.as_bytes()));
    let mut url_map = BTreeMap::new();
    for r in &ws_multi.repos {
        let url = if r.rel_path.contains("repo-a") {
            bare_a_moved.to_string_lossy().into_owned()
        } else {
            bare_b_moved.to_string_lossy().into_owned()
        };
        url_map.insert(r.repo_id.clone(), url);
    }
    multi_draft.publish_scope.trusted_remote_urls = url_map.clone();
    for node in &mut multi_draft.nodes {
        match &mut node.config {
            WorkflowNodeConfig::Workspace { base_branch, .. } => {
                *base_branch = Some("origin/main".to_owned());
            }
            WorkflowNodeConfig::Agent { agent, prompt, .. } => {
                *agent = "codex".to_owned();
                *prompt = "Update both repos".to_owned();
            }
            WorkflowNodeConfig::Test {
                command,
                script_digest,
                trusted,
                ..
            } => {
                *command = multi_test.clone();
                *script_digest = Some(multi_digest.clone());
                *trusted = true;
            }
            WorkflowNodeConfig::Commit { commit_agent, .. } => {
                *commit_agent = "codex".to_owned();
            }
            WorkflowNodeConfig::Push {
                publish_mode,
                trusted_remote_urls,
                ..
            } => {
                *publish_mode = PublishMode::AutoPushNewBranch;
                *trusted_remote_urls = url_map.clone();
            }
            _ => {}
        }
    }
    let saved_multi: WorkflowRecord = serde_json::from_value(
        daemon
            .server
            .dispatch_request(
                "workflow.save_draft",
                serde_json::to_value(&multi_draft).unwrap(),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    daemon
        .server
        .dispatch_request(
            "workflow.publish",
            json!({
                "workflowId": saved_multi.workflow_id,
                "draftRevision": saved_multi.draft.draft_revision
            }),
        )
        .await
        .unwrap();

    let (run_multi, _) = daemon
        .server
        .executor
        .start_run(
            &RunWorkflowRequest {
                request_id: RequestId::from("run-multi-1"),
                workflow_id: saved_multi.workflow_id.clone(),
                dry_run: Some(false),
            },
            "manual",
            None,
        )
        .await
        .unwrap();
    let rep_partial = wait_for_run_terminal(&daemon.server.store, &run_multi.run_id).await;
    assert_eq!(
        rep_partial.summary.status,
        RunStatus::PartialSuccess,
        "expected PartialSuccess when repo-a succeeds and repo-b rejects: {rep_partial:?}"
    );
    let outcome_a = rep_partial
        .repos
        .iter()
        .find(|r| r.rel_path.contains("repo-a"))
        .unwrap();
    let outcome_b = rep_partial
        .repos
        .iter()
        .find(|r| r.rel_path.contains("repo-b"))
        .unwrap();
    assert_eq!(outcome_a.push_status, RepoPushStatus::Pushed);
    assert_eq!(outcome_b.push_status, RepoPushStatus::Failed);
    assert!(outcome_b.retryable);
    assert!(outcome_b.commit_hash.is_some());
    let branch_b = outcome_b.target_branch.clone().unwrap();
    assert!(!list_bare_branches(&bare_b_moved).contains(&branch_b));

    // Remove pre-receive hook on bare repo-b and retry ONLY repo-b!
    fs::remove_file(&hook_b).unwrap();
    let retry_val = daemon
        .server
        .dispatch_request(
            "run.retry_partial_push",
            serde_json::to_value(RetryPartialPushRequest {
                request_id: RequestId::from("retry-repo-b-1"),
                run_id: run_multi.run_id.clone(),
                repo_ids: vec![outcome_b.repo_id.clone()],
            })
            .unwrap(),
        )
        .await
        .unwrap();
    let rep_retried: RunReport = serde_json::from_value(retry_val["report"].clone()).unwrap();
    assert_eq!(rep_retried.summary.status, RunStatus::Succeeded);
    let retried_b = rep_retried
        .repos
        .iter()
        .find(|r| r.repo_id == outcome_b.repo_id)
        .unwrap();
    assert_eq!(retried_b.push_status, RepoPushStatus::Pushed);
    assert!(list_bare_branches(&bare_b_moved).contains(&branch_b));

    // --- 4F: Daemon Restart Checkpoint Recovery ---
    let crashed_run_id = RunId::from("run-crashed-before-restart");
    let crashed_report = RunReport {
        summary: RunSummary {
            run_id: crashed_run_id.clone(),
            workflow_id: saved_multi.workflow_id.clone(),
            workflow_version_id: helm_core::protocol::WorkflowVersionId::from("wfv-1"),
            workflow_name: "crashed-job".to_owned(),
            host_id: host_id.clone(),
            host_label: "test".to_owned(),
            workspace_copy_id: Some(ws_multi.workspace_copy_id.clone()),
            status: RunStatus::Running,
            trigger_kind: "scheduled".to_owned(),
            started_at_ms: now_ms().saturating_sub(5000),
            ended_at_ms: None,
            pending_approval_count: 1,
            summary: "执行中".to_owned(),
        },
        duration_ms: None,
        start_snapshot_id: None,
        end_snapshot_id: None,
        session_id: None,
        repos: Vec::new(),
        step_attempts: Vec::new(),
        pending_approval_ids: Vec::new(),
        unfinished_step_ids: Vec::new(),
        cleanup_blocked_reason: None,
        receipt: None,
    };
    daemon
        .server
        .store
        .save_run_report(&crashed_report, &BTreeMap::new(), Some(999_999))
        .unwrap();
    daemon
        .server
        .store
        .set_workspace_active_run(&ws_multi.workspace_copy_id, Some(crashed_run_id.clone()))
        .unwrap();
    let _ = daemon
        .server
        .store
        .save_publish_receipt(&StoredPublishReceipt {
            run_id: crashed_run_id.clone(),
            repo_id: RepoId::from("repo-a"),
            repo_dir: clone_a.to_string_lossy().into_owned(),
            remote_name: "origin".to_owned(),
            expected_remote_url: bare_a_moved.to_string_lossy().into_owned(),
            local_branch: "main".to_owned(),
            target_branch: "main".to_owned(),
            required_branch_prefix: "helm/".to_owned(),
            base_commit_oid: main_oid.clone(),
            expected_tested_tree_oid: head_tree_a.clone(),
            commit_oid: main_oid.clone(),
            allowed_path_globs: Vec::new(),
            blocked_path_globs: Vec::new(),
            status: "PendingVerification".to_owned(),
            updated_at_ms: now_ms(),
        });
    let (mut orphan_apr, _) = create_or_dedup_approval(
        &daemon.server.store,
        CreateApprovalInput {
            workflow_id: Some(saved_multi.workflow_id.clone()),
            workflow_name: Some("crashed-job".to_owned()),
            run_id: crashed_run_id.clone(),
            step_id: helm_core::protocol::StepId::from("step-orphan"),
            step_title: "重启前审批".to_owned(),
            repo_names: vec![],
            category: ApprovalCategory::Permission,
            summary: "pending before crash".to_owned(),
            raw_request: "echo orphan".to_owned(),
            impact: "none".to_owned(),
            target: "n-1".to_owned(),
            content_version: "v1".to_owned(),
            ttl_ms: Some(1),
            allowed_actions: vec!["approveOnce".to_owned()],
            param_schema: None,
        },
    )
    .unwrap();
    orphan_apr.expires_at_ms = Some(now_ms().saturating_sub(2000));
    daemon
        .server
        .store
        .save_approval(&orphan_apr, "orphan-key")
        .unwrap();

    // Shutdown and restart fresh daemon on same state_dir!
    daemon.shutdown().await.unwrap();
    let restarted = RunningDaemon::start(state_dir.clone(), None)
        .await
        .expect("restart daemon");
    assert!(
        restarted.recovery.recovered_runs >= 1,
        "startup recovery must reconcile crashed running job"
    );
    assert!(
        restarted.recovery.expired_approvals >= 1,
        "startup recovery must expire overdue/orphaned approvals"
    );

    let recovered_rep = restarted
        .server
        .store
        .get_run_report(&crashed_run_id)
        .unwrap()
        .unwrap();
    assert_eq!(recovered_rep.summary.status, RunStatus::Failed);
    assert!(recovered_rep.cleanup_blocked_reason.is_some());
    let ws_after = restarted
        .server
        .store
        .get_workspace(&ws_multi.workspace_copy_id)
        .unwrap()
        .unwrap();
    assert!(
        ws_after.active_write_run_id.is_none(),
        "crashed run must unpin workspace copy on restart"
    );

    restarted.shutdown().await.unwrap();
}

// ===========================================================================
// Test 5: M4 No-Git Folder Workflow -> SaveSnapshot Without Ever Creating `.git`
// ===========================================================================

#[tokio::test]
async fn test_m4_no_git_folder_workflow_saves_snapshot_without_git() {
    let tmp = TempDir::new("m4-nogit");
    let state_dir = tmp.path().join("state");
    let docs_dir = tmp.path().join("docs-folder");
    fs::create_dir_all(&docs_dir).unwrap();
    fs::write(docs_dir.join("notes.md"), "# Draft\nOriginal line\n").unwrap();

    let daemon = RunningDaemon::start(state_dir.clone(), None)
        .await
        .expect("start daemon");
    let host_id = daemon.server.store.host_meta().unwrap().host_id;

    let fake_codex = tmp.path().join("bin/fake-nogit-codex.sh");
    write_executable_script(
        &fake_codex,
        r##"#!/bin/sh
set -eu
if [ "${1:-}" = "--version" ]; then
  echo "fake-nogit-codex 1.0.0"
  exit 0
fi
if [ "${1:-}" = "login" ]; then
  echo "Logged in (test)"
  exit 0
fi
printf "# Draft\nOriginal line\nProcessed by workflow\n" > notes.md
echo "Updated notes.md"
"##,
    );
    configure_fake_codex(&daemon, &fake_codex).await;

    let ws_val = daemon
        .server
        .dispatch_request(
            "workspace.create",
            serde_json::to_value(WorkspaceCreateRequest {
                request_id: RequestId::from("ws-nogit-1"),
                host_id: host_id.clone(),
                entry_mode: WorkspaceEntryMode::CreateFromFolder,
                project_name: "docs-folder".to_owned(),
                task_title: "整理文档".to_owned(),
                local_root_path: None,
                remote_project_root: Some(docs_dir.to_string_lossy().into_owned()),
                remote_task_path: Some(docs_dir.to_string_lossy().into_owned()),
                git_base_ref: None,
                selected_repo_rel_paths: None,
                selected_draft_paths: None,
                include_unpushed_commits: None,
                file_only_fallback: None,
            })
            .unwrap(),
        )
        .await
        .unwrap();
    let ws: WorkspaceCopy = serde_json::from_value(ws_val["workspace"].clone()).unwrap();
    assert!(!ws.is_git);

    // Capture start snapshot
    let snap_val = daemon
        .server
        .dispatch_request(
            "sync.capture_snapshot",
            json!({
                "workspaceCopyId": ws.workspace_copy_id,
                "label": "initial-folder-snap"
            }),
        )
        .await
        .unwrap();
    let captured_snap_id =
        helm_core::protocol::SnapshotId::from(snap_val["snapshotId"].as_str().unwrap().to_owned());

    // Only files acknowledged during the upload belong to the common baseline.
    let ledger =
        helm_sync::snapshot::FileSnapshotLedger::open(state_dir.join("snapshots")).unwrap();
    let start = ledger.load_snapshot(&captured_snap_id).unwrap().unwrap();
    ledger
        .save_baseline(&helm_core::protocol::SyncBaseline {
            snapshot_id: captured_snap_id.clone(),
            workspace_copy_id: ws.workspace_copy_id.clone(),
            repo_id: ws.repos[0].repo_id.clone(),
            captured_at_ms: start.created_at_ms,
            git_commit_oid: None,
            entries: vec![start.entries["notes.md"].clone()],
        })
        .unwrap();

    // Build FolderProcess (noGitMode) workflow
    let wf_rec: WorkflowRecord = serde_json::from_value(
        daemon
            .server
            .dispatch_request(
                "workflow.create_from_template",
                json!({
                    "templateId": WorkflowTemplateId::FolderProcess,
                    "hostId": host_id,
                    "workspaceCopyId": ws.workspace_copy_id,
                    "noGitMode": true,
                    "name": "folder-process-e2e"
                }),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    let mut draft = wf_rec.draft;
    assert!(draft.no_git_mode);
    draft.publish_scope.authorized_snapshot_id = Some(captured_snap_id.clone());
    for node in &mut draft.nodes {
        match &mut node.config {
            WorkflowNodeConfig::Workspace { snapshot_id, .. } => {
                *snapshot_id = Some(captured_snap_id.clone());
            }
            WorkflowNodeConfig::Agent { agent, prompt, .. } => {
                *agent = "codex".to_owned();
                *prompt = "Process notes.md".to_owned();
            }
            _ => {}
        }
    }
    let saved: WorkflowRecord = serde_json::from_value(
        daemon
            .server
            .dispatch_request("workflow.save_draft", serde_json::to_value(&draft).unwrap())
            .await
            .unwrap(),
    )
    .unwrap();
    daemon
        .server
        .dispatch_request(
            "workflow.publish",
            json!({
                "workflowId": saved.workflow_id,
                "draftRevision": saved.draft.draft_revision
            }),
        )
        .await
        .unwrap();

    let (run_ng, _) = daemon
        .server
        .executor
        .start_run(
            &RunWorkflowRequest {
                request_id: RequestId::from("run-nogit-1"),
                workflow_id: saved.workflow_id.clone(),
                dry_run: Some(false),
            },
            "manual",
            None,
        )
        .await
        .unwrap();
    let rep = wait_for_run_terminal(&daemon.server.store, &run_ng.run_id).await;
    assert_eq!(rep.summary.status, RunStatus::Succeeded, "report: {rep:?}");
    let end_snap = rep
        .end_snapshot_id
        .clone()
        .expect("no-Git workflow must produce endSnapshotId");

    let result_id = rep
        .summary
        .workspace_copy_id
        .as_ref()
        .expect("result workspace");
    assert_ne!(result_id, &ws.workspace_copy_id);
    let result = daemon
        .server
        .store
        .get_workspace(result_id)
        .unwrap()
        .unwrap();
    assert_eq!(result.origin_snapshot_id.as_ref(), Some(&end_snap));
    let baseline = helm_host::sync_rpc::sync_get_baseline(
        &daemon.server.store,
        result_id,
        &result.repos[0].repo_id,
    )
    .unwrap()
    .unwrap();
    assert_eq!(baseline.snapshot_id, captured_snap_id);
    let result_dir = Path::new(&result.remote_task_path);
    assert!(fs::read_to_string(result_dir.join("notes.md"))
        .unwrap()
        .contains("Processed by workflow"));
    assert!(!result_dir.join(".git").exists());

    // Read updated notes.md straight from the saved end snapshot via `sync.read_blobs` (snapshotId param!)
    let blobs_val = daemon
        .server
        .dispatch_request(
            "sync.read_blobs",
            json!({
                "workspaceCopyId": ws.workspace_copy_id,
                "repoId": ws.repos[0].repo_id,
                "paths": ["notes.md"],
                "snapshotId": end_snap,
            }),
        )
        .await
        .unwrap();
    let b64 = blobs_val["blobs"][0]["contentBase64"].as_str().unwrap();
    let decoded = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, b64).unwrap();
    let text = String::from_utf8(decoded).unwrap();
    assert!(text.contains("Processed by workflow"));

    // Verify original folder untouched AND zero `.git` directory created anywhere!
    assert_eq!(
        fs::read_to_string(docs_dir.join("notes.md")).unwrap(),
        "# Draft\nOriginal line\n"
    );
    assert!(!docs_dir.join(".git").exists());
    assert!(!state_dir
        .join("tasks")
        .join(run_ng.run_id.as_str())
        .join(".git")
        .exists());

    daemon.shutdown().await.unwrap();
}
