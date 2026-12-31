use super::*;
use std::os::unix::fs::PermissionsExt;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

type Requests = Arc<Mutex<Vec<(String, Value)>>>;

struct Sandbox(PathBuf);

impl Sandbox {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("helm-mode-test-{}", history::new_uuid_v4()));
        std::fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn state(&self, guard: GuardClient) -> AppState {
        let state_dir = self.0.join("state");
        let claude_mode_path = state_dir.join("claude-mode.json");
        let login_env = OnceCell::new();
        login_env
            .set(Some(HashMap::from([
                ("PATH".into(), self.0.to_string_lossy().into_owned()),
                ("ANTHROPIC_BASE_URL".into(), "https://local.example".into()),
            ])))
            .unwrap();
        let login_path = OnceCell::new();
        login_path.set(None).unwrap();
        AppState {
            guard,
            claude_mode: RwLock::new(read_claude_mode(&claude_mode_path)),
            claude_mode_path,
            claude_mode_changed: Notify::new(),
            sessions: SessionManager::new(Arc::new(|_, _| {})),
            acp: AcpManager::new(Arc::new(|_, _| {})),
            router: router::Hub::new(
                state_dir.join("router-workspaces.json"),
                Arc::new(|_| Ok(())),
            ),
            status: Mutex::new(None),
            login_path,
            login_env,
            base_env: HashMap::from([("HOME".into(), self.0.to_string_lossy().into_owned())]),
            projects_root: self.0.join("projects"),
            external_subagent_history: crate::external_subagent::History::new(state_dir.join("external-subagents")),
            provider: ProviderStore::new(self.0.join("settings.json"), state_dir.join("provider")),
            provider_lock: tokio::sync::Mutex::new(()),
            updating_harnesses: Mutex::new(HashSet::new()),
            auth_tracker: Arc::new(crate::auth_watch::AuthTracker::default()),
            media: Mutex::new(crate::media::MediaRegistry::default()),
            preview: Mutex::new(crate::preview::PreviewRegistry::default()),
        }
    }

    fn cli(&self) -> PathBuf {
        let path = self.0.join("claude");
        std::fs::write(
            &path,
            r#"#!/bin/sh
printf '%s|%s|%s\n' "${ANTHROPIC_BASE_URL:-}" "${HTTPS_PROXY:-}" "$*" >> "$HOME/launches"
case "$1" in
  --version) echo '2.1.337 (Claude Code)';;
  auth) echo '{"loggedIn":true,"authMethod":"claude.ai"}';;
  *) while IFS= read -r line; do :; done;;
esac
"#,
        )
        .unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        path
    }

    fn launches(&self) -> String {
        std::fs::read_to_string(self.0.join("launches")).unwrap()
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn mock_guard(
    root: &Path,
    cli: PathBuf,
) -> (
    GuardClient,
    Requests,
    Arc<AtomicU8>,
    tokio::task::JoinHandle<()>,
) {
    let token = root.join("guard.token");
    std::fs::write(&token, "fake-token").unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let guard =
        GuardClient::with_endpoint(token, format!("http://{}", listener.local_addr().unwrap()));
    let requests = Requests::default();
    let responses = Arc::new(AtomicU8::new(0));
    let observed = requests.clone();
    let response_mode = responses.clone();
    let task = tokio::spawn(async move {
        let mut chain: Vec<String> = vec![];
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let mut reader = BufReader::new(stream);
            let mut first = String::new();
            reader.read_line(&mut first).await.unwrap();
            let endpoint = first.split_whitespace().nth(1).unwrap().to_string();
            let mut length = 0;
            let mut authorized = false;
            loop {
                let mut header = String::new();
                if reader.read_line(&mut header).await.unwrap() == 0 || header == "\r\n" {
                    break;
                }
                let header = header.trim().to_ascii_lowercase();
                if let Some(value) = header.strip_prefix("content-length: ") {
                    length = value.parse::<usize>().unwrap();
                }
                authorized |= header == "x-claudeguard-token: fake-token";
            }
            assert!(authorized);
            let mut body = vec![0; length];
            reader.read_exact(&mut body).await.unwrap();
            let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
            observed
                .lock()
                .unwrap()
                .push((endpoint.clone(), body.clone()));
            let mode = response_mode.load(Ordering::SeqCst);
            let mut status = "200 OK";
            let response = match endpoint.as_str() {
                "/api/state" => serde_json::json!({"config": {"chainDomains": chain, "directDomains": []}}),
                "/api/config" => {
                    chain = serde_json::from_value(body["chainDomains"].clone()).unwrap();
                    serde_json::json!({"ok": true})
                }
                "/api/cli-env" | "/api/cli-session" => {
                    if mode == 3 { status = "503 Service Unavailable"; }
                    let env = if mode == 2 { serde_json::json!({}) } else {
                        serde_json::json!({"HTTP_PROXY": "http://127.0.0.1:9001", "HTTPS_PROXY": "http://127.0.0.1:9001"})
                    };
                    serde_json::json!({
                        "version":"2.1.0", "gate":{"open":mode != 0,"code":"test","reason":"fixture"},
                        "strictMode":true, "manualPaused":false, "hardenCliEnv":true, "timezone":"UTC",
                        "exit":{"country":"US","leaseRemainingSec":120}, "leaseDurationSec":120,
                        "claudeBin":cli, "env":env,
                    })
                }
                _ => panic!("unexpected endpoint: {endpoint}"),
            }.to_string();
            let wire = format!(
                "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}",
                response.len()
            );
            reader
                .into_inner()
                .write_all(wire.as_bytes())
                .await
                .unwrap();
        }
    });
    (guard, requests, responses, task)
}

#[tokio::test]
async fn preference_distinguishes_clean_install_upgrade_and_restart() {
    let clean = Sandbox::new();
    let state = clean.state(GuardClient::new());
    assert!(claude_mode(&state).await.is_err());
    assert!(!initialize_claude_mode(&state, false).await.unwrap());
    assert_eq!(read_claude_mode(&state.claude_mode_path), Some(false));
    let restarted = clean.state(GuardClient::new());
    assert!(!initialize_claude_mode(&restarted, true).await.unwrap());
    change_claude_mode(&restarted, true).await.unwrap();
    assert_eq!(read_claude_mode(&restarted.claude_mode_path), Some(true));

    let upgrade = Sandbox::new();
    let state = upgrade.state(GuardClient::new());
    assert!(initialize_claude_mode(&state, true).await.unwrap());
    change_claude_mode(&state, false).await.unwrap();
    assert_eq!(read_claude_mode(&state.claude_mode_path), Some(false));
}

#[tokio::test]
async fn local_launches_and_provider_edits_make_zero_guard_requests_and_reenable_fails_closed() {
    let sandbox = Sandbox::new();
    let (guard, requests, guard_mode, server) = mock_guard(&sandbox.0, sandbox.cli()).await;
    let state = sandbox.state(guard);
    let cwd = sandbox.0.to_str().unwrap();
    assert!(!initialize_claude_mode(&state, false).await.unwrap());
    let bin = prepare_claude(&state, false, Some((cwd, Some("previous-session"))))
        .await
        .unwrap();
    let output = bin
        .command(&["--version".into()], &sandbox.0)
        .unwrap()
        .output()
        .await
        .unwrap();
    assert!(String::from_utf8_lossy(&output.stdout).contains("Claude Code"));
    let output = bin
        .command(&["auth".into(), "status".into()], &sandbox.0)
        .unwrap()
        .output()
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&output.stdout).unwrap()["loggedIn"],
        true
    );

    let input = serde_json::from_value(serde_json::json!({
        "name":"Example model","baseUrl":"https://models.example","apiKey":"fixture-key","model":"example",
        "route":"residential"
    })).unwrap();
    let profile = validate_input(&input, None).unwrap();
    state.provider.save_profiles(&[profile.clone()]).unwrap();
    let args = StartArgs {
        tab_id: "local-session".into(),
        cwd: sandbox.0.clone(),
        model: None,
        effort: None,
        mode: UiMode::Default,
        resume_session_id: Some("previous-session".into()),
        fork_session: false,
        no_session_persistence: false,
        disable_tools: false,
        allow_questions: false,
        forward_subagent_text: false,
        prompt_suggestions: false,
        disable_slash_commands: false,
        strict_mcp_config: false,
        session_name: None,
        pin_effort: false,
        fast_mode: None,
    };
    state
        .sessions
        .start_with_router(args, bin.environment(), &bin.bin, None)
        .await
        .unwrap();
    assert_eq!(
        change_claude_mode(&state, true).await.unwrap_err().code,
        "claude_busy"
    );
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if sandbox.launches().contains("--resume previous-session") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    state.sessions.stop("local-session");
    tokio::time::timeout(Duration::from_secs(3), async {
        while state.sessions.has_running_children() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();

    let preview = provider_preview_inner(&state, Some(profile.id.clone()))
        .await
        .unwrap();
    assert!(!preview
        .changes
        .iter()
        .any(|change| change.path.contains("ClaudeGuard")));
    provider_apply_inner(&state, profile.id.clone())
        .await
        .unwrap();
    provider_restore_inner(&state).await.unwrap();
    provider_apply_inner(&state, profile.id).await.unwrap();
    assert!(requests.lock().unwrap().is_empty());
    assert!(sandbox
        .launches()
        .lines()
        .all(|line| line.starts_with("https://local.example||")));

    change_claude_mode(&state, true).await.unwrap();
    let before = sandbox.launches();
    for (mode, expected) in [(0, "gate_closed"), (3, "guard_rejected")] {
        guard_mode.store(mode, Ordering::SeqCst);
        let result = prepare_claude(&state, true, Some((cwd, None))).await;
        assert_eq!(result.err().unwrap().code, expected);
    }
    assert_eq!(sandbox.launches(), before);
    guard_mode.store(2, Ordering::SeqCst);
    let no_proxy = prepare_claude(&state, true, Some((cwd, None))).await;
    assert_eq!(no_proxy.err().unwrap().code, "guard_rejected");
    assert_eq!(sandbox.launches(), before);

    guard_mode.store(1, Ordering::SeqCst);
    let protected = prepare_claude(&state, true, Some((cwd, Some("previous-session"))))
        .await
        .unwrap();
    let output = protected
        .command(&["--version".into()], &sandbox.0)
        .unwrap()
        .output()
        .await
        .unwrap();
    assert!(output.status.success());
    assert!(sandbox
        .launches()
        .ends_with("|http://127.0.0.1:9001|--version\n"));
    let calls = requests.lock().unwrap().clone();
    assert!(calls
        .iter()
        .any(|(endpoint, body)| endpoint == "/api/config"
            && body["chainDomains"][0] == "models.example"));
    assert!(calls
        .iter()
        .any(|(endpoint, body)| endpoint == "/api/cli-session"
            && body["resume"] == "previous-session"));

    server.abort();
    assert!(server.await.unwrap_err().is_cancelled());
    let offline = prepare_claude(&state, true, Some((cwd, None))).await;
    assert_eq!(offline.err().unwrap().code, "guard_unreachable");
    change_claude_mode(&state, false).await.unwrap();
    assert!(prepare_claude(&state, false, Some((cwd, None)))
        .await
        .is_ok());
    assert_eq!(*requests.lock().unwrap(), calls);
}

#[tokio::test]
async fn claude_quota_goes_through_guard_or_not_at_all() {
    let sandbox = Sandbox::new();
    let cli = sandbox.cli();
    std::fs::write(&cli, r#"#!/bin/sh
printf '%s|%s|%s|%s\n' "${HTTPS_PROXY:-}" "${CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:-}" "${DISABLE_TELEMETRY:-}" "$*" >> "$HOME/launches"
while IFS= read -r line; do
  case "$line" in
    *'"type":"user"'*) exit 1;;
    *get_usage*) echo '{"type":"control_response","response":{"subtype":"success","request_id":"quota","response":{"rate_limits_available":true,"rate_limits":{"five_hour":{"utilization":24,"resets_at":"2030-01-01T00:00:00Z"}}}}}';;
  esac
done
"#).unwrap();
    let (guard, _, guard_mode, server) = mock_guard(&sandbox.0, cli).await;
    let state = sandbox.state(guard);
    let launches = sandbox.0.join("launches");

    initialize_claude_mode(&state, false).await.unwrap();
    assert!(claude_quota(&state).await.is_err(), "local mode must not ask");
    change_claude_mode(&state, true).await.unwrap();
    for mode in [0, 2, 3] {
        guard_mode.store(mode, Ordering::SeqCst);
        assert!(claude_quota(&state).await.is_err());
    }
    assert!(!launches.exists(), "a failed Guard check must not start the CLI");

    guard_mode.store(1, Ordering::SeqCst);
    let usage = claude_quota(&state).await.unwrap();
    assert!((usage.groups[0].buckets[0].remaining_fraction - 0.76).abs() < 1e-9);
    let launch = sandbox.launches();
    assert!(launch.starts_with("http://127.0.0.1:9001||1|"), "{launch}");
    assert!(launch.contains("--no-session-persistence"));
    server.abort();
}

#[tokio::test]
async fn prewarm_login_env_warms_once_shares_path_and_keeps_guard_env_isolated() {
    let sandbox = Sandbox::new();
    let bin_dir = sandbox.0.join("mock-bin");
    std::fs::create_dir_all(&bin_dir).unwrap();
    let cli = bin_dir.join("claude");
    std::fs::write(&cli, "#!/bin/sh\nexit 0\n").unwrap();
    std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o700)).unwrap();

    let count_file = sandbox.0.join("shell-calls");
    let shell = sandbox.0.join("mock-shell.sh");
    std::fs::write(
        &shell,
        format!(
            "#!/bin/sh\n\
printf 'call\\n' >> '{}'\n\
sleep 0.05\n\
printf '__HELM_LOGIN_ENV_START__PATH={}\\0ANTHROPIC_API_KEY=local-only-secret\\0ANTHROPIC_BASE_URL=https://local.example\\0__HELM_LOGIN_ENV_END__'\n",
            count_file.display(),
            bin_dir.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o700)).unwrap();

    let (guard, requests, guard_mode, server) = mock_guard(&sandbox.0, cli.clone()).await;
    let mut state = sandbox.state(guard);
    state.login_env = OnceCell::new();
    state.login_path = OnceCell::new();
    state.base_env.insert("SHELL".into(), shell.to_string_lossy().into_owned());

    // Concurrent prewarm + on-demand env/path callers must coalesce onto a single shell run.
    let ((), env_res, path_res) = tokio::join!(
        prewarm_login_env(&state),
        cached_login_env(&state),
        cached_login_path(&state),
    );
    assert_eq!(
        env_res.and_then(|env| env.get("PATH")).map(String::as_str),
        Some(bin_dir.to_str().unwrap())
    );
    assert_eq!(path_res.as_deref(), Some(bin_dir.to_str().unwrap()));
    assert_eq!(
        std::fs::read_to_string(&count_file).unwrap().lines().count(),
        1
    );

    // Local launch reuses warmed cache and does not re-run the login shell.
    let local = local_claude_launch(&state).await.unwrap();
    assert_eq!(local.bin, cli);
    assert_eq!(
        std::fs::read_to_string(&count_file).unwrap().lines().count(),
        1
    );

    // Guarded child_env receives only PATH from login_env (never local secrets) and
    // every protected launch still checks Guard fresh (zero Guard/auth caching).
    let cwd = sandbox.0.to_str().unwrap();
    guard_mode.store(1, Ordering::SeqCst);
    let guarded = prepare_claude(&state, true, Some((cwd, None))).await.unwrap();
    assert!(guarded.env["PATH"].contains(bin_dir.to_str().unwrap()));
    assert!(!guarded.env.contains_key("ANTHROPIC_API_KEY"));
    assert!(!guarded.env.contains_key("ANTHROPIC_BASE_URL"));
    assert_eq!(
        std::fs::read_to_string(&count_file).unwrap().lines().count(),
        1
    );
    assert_eq!(requests.lock().unwrap().len(), 1);

    // Flipping Guard to gate-closed must block the next launch immediately.
    guard_mode.store(0, Ordering::SeqCst);
    let blocked = prepare_claude(&state, true, Some((cwd, None))).await;
    assert_eq!(blocked.err().unwrap().code, "gate_closed");
    assert_eq!(requests.lock().unwrap().len(), 2);
    server.abort();
}

#[tokio::test]
async fn prewarm_login_env_failure_does_not_poison_cache() {
    let sandbox = Sandbox::new();
    let marker_file = sandbox.0.join("failed-once");
    let count_file = sandbox.0.join("retry-calls");
    let shell = sandbox.0.join("flaky-shell.sh");
    std::fs::write(
        &shell,
        format!(
            "#!/bin/sh\n\
printf 'call\\n' >> '{}'\n\
if [ ! -f '{}' ]; then\n\
  touch '{}'\n\
  echo 'transient startup noise'\n\
  exit 1\n\
fi\n\
printf '__HELM_LOGIN_ENV_START__PATH=/recovered/bin\\0__HELM_LOGIN_ENV_END__'\n",
            count_file.display(),
            marker_file.display(),
            marker_file.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o700)).unwrap();

    let mut state = sandbox.state(GuardClient::new());
    state.login_env = OnceCell::new();
    state.login_path = OnceCell::new();
    state.base_env.insert("SHELL".into(), shell.to_string_lossy().into_owned());

    prewarm_login_env(&state).await;
    assert!(state.login_env.get().is_none());
    assert!(state.login_path.get().is_none());

    let env = cached_login_env(&state).await.unwrap();
    assert_eq!(env.get("PATH").map(String::as_str), Some("/recovered/bin"));
    assert_eq!(cached_login_path(&state).await.as_deref(), Some("/recovered/bin"));
    assert_eq!(
        std::fs::read_to_string(&count_file).unwrap().lines().count(),
        2
    );
}
