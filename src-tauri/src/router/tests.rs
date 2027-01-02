use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde_json::json;
use tokio::sync::mpsc;

use crate::acp::{AcpManager, AcpStartArgs};
use crate::harness::AcpLaunch;
use crate::history::new_uuid_v4;
use crate::protocol::{SessionEvent, UiMode};
use crate::session::{EventSink, SessionManager, StartArgs};

use super::{mcp, Call, Hub, Reply, TurnMode};

struct Fixture {
    root: PathBuf,
    hub: Hub,
    calls: mpsc::UnboundedReceiver<Call>,
}

impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("helm-router-test-{}", new_uuid_v4()));
        fs::create_dir(&root).unwrap();
        let (tx, calls) = mpsc::unbounded_channel();
        let hub = Hub::new(
            root.join("app/router.json"),
            Arc::new(move |call| tx.send(call).map_err(|_| "disconnected".to_string())),
        );
        Self { root, hub, calls }
    }

    fn workspace(&self) -> PathBuf {
        self.hub
            .workspaces
            .setup(&self.root, Some("Router"), false, vec![])
            .unwrap()
    }

    async fn assert_call(&mut self, tab: &str) {
        let call = tokio::time::timeout(Duration::from_secs(8), self.calls.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(call.tab_id, tab);
        assert_eq!(call.tool, "list_workspaces");
        assert_eq!(call.arguments, json!({}));
        let reply = Reply {
            result: json!({"workspaces":[]}),
            is_error: false,
        };
        assert!(self
            .hub
            .reply("router:other", &call.request_id, reply.clone())
            .is_err());
        self.hub
            .reply(tab, &call.request_id, reply.clone())
            .unwrap();
        assert!(self.hub.reply(tab, &call.request_id, reply).is_err());
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn tab() -> String {
    format!("router:{}", new_uuid_v4())
}

fn script(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../scripts")
        .join(name)
}

fn launch(script_name: &str, arg: &str) -> AcpLaunch {
    AcpLaunch {
        bin: script(script_name),
        args: vec![arg.into()],
        env: [
            ("PATH".into(), std::env::var("PATH").unwrap()),
            ("TMPDIR".into(), std::env::temp_dir().to_string_lossy().into_owned()),
            ("HELM_ROUTER_STDIO_TEST".into(), "1".into()),
        ]
        .into_iter()
        .collect(),
    }
}

fn args(tab_id: &str, cwd: &PathBuf, resume_session_id: Option<String>) -> AcpStartArgs {
    AcpStartArgs {
        tab_id: tab_id.into(),
        cwd: cwd.clone(),
        resume_session_id,
        resume_without_replay: true,
        dangerously_skip_permissions: true,
        initial_config: vec![],
    }
}

async fn event(
    rx: &mut mpsc::UnboundedReceiver<SessionEvent>,
    predicate: impl Fn(&SessionEvent) -> bool,
) -> SessionEvent {
    tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            let event = rx.recv().await.unwrap();
            assert!(
                !matches!(
                    event,
                    SessionEvent::AcpError { .. }
                        | SessionEvent::ControlError { .. }
                        | SessionEvent::Exit { .. }
                ),
                "{event:?}"
            );
            if predicate(&event) {
                return event;
            }
        }
    })
    .await
    .unwrap()
}

#[test]
fn stdio_process() {
    if std::env::var("HELM_ROUTER_STDIO_TEST").as_deref() == Ok("1") {
        mcp::run_stdio(false).unwrap();
    }
}

#[test]
fn acp_stdio_process() {
    if std::env::var("HELM_ROUTER_STDIO_TEST").as_deref() == Ok("1") {
        mcp::run_stdio(true).unwrap();
    }
}

#[test]
fn agy_policy_process() {
    if std::env::var("HELM_ROUTER_STDIO_TEST").as_deref() == Ok("1") {
        mcp::run_agy_policy().unwrap();
    }
}

#[test]
fn worker_accepts_model_and_effort_as_separate_arguments() {
    let specs = super::tool_specs();
    let worker = specs.iter().find(|s| s["name"] == "create_worker").unwrap();
    let schema = &worker["inputSchema"];
    assert_eq!(schema["properties"]["effort"]["type"], "string");
    assert_eq!(schema["required"], json!(["workspaceId", "message"]));
    let mut args = json!({"workspaceId":"app","message":"Review","harness":"claude","model":"glm-5.4"});
    assert!(super::validate("create_worker", &args).is_ok());
    args["effort"] = json!("low");
    assert!(super::validate("create_worker", &args).is_ok());
    for invalid in [json!(" "), json!(1), json!(null)] {
        args["effort"] = invalid;
        assert!(super::validate("create_worker", &args).is_err());
    }
    assert!(super::validate(
        "send_message",
        &json!({"sessionId":"existing","message":"Review","effort":"low"})
    )
    .is_err());
}

#[test]
fn scheduled_messages_require_a_target_and_time_and_cannot_set_permissions() {
    let args = json!({"workspaceId":"app","harness":"antigravity","message":"Review",
        "frequency":"weekly","time":"09:00","weekdays":"1,2,3,4,5"});
    assert!(super::validate("schedule_message", &args).is_ok());
    assert!(super::claude_tool("mcp__helm-router__schedule_message"));
    assert!(super::agy_tool(&json!({"name":"mcp_helm-router_035d626f_schedule_message"})));
    for key in ["workspaceId", "harness", "message", "time", "frequency"] {
        let mut missing = args.clone();
        missing.as_object_mut().unwrap().remove(key);
        assert!(super::validate("schedule_message", &missing).is_err());
    }
    for (key, value) in [("frequency", "hourly"), ("mode", "bypass"), ("cwd", "/example"), ("sessionId", "existing")] {
        let mut invalid = args.clone();
        invalid[key] = json!(value);
        assert!(super::validate("schedule_message", &invalid).is_err());
    }
}

#[test]
fn antigravity_policy_recognizes_only_scoped_router_mcp_tools() {
    for tool in [
        json!({"name":"mcp_helm-router_list_workspaces"}),
        json!({"name":"mcp_helm-router_035d626f_list_workspaces"}),
        json!({"name":"mcp_helm-router_036dbffc_search_sessions"}),
        json!({"name":"mcp_helm_router_search_sessions"}),
        json!({"name":"mcp__helm-router__send_message"}),
        json!({"name":"call_mcp_tool","args":{"ServerName":"helm-router","ToolName":"create_worker"}}),
        json!({"title":"Call MCP tool","rawInput":{"serverName":"helm-router","toolName":"open_session"}}),
    ] {
        assert!(super::agy_tool(&tool), "{tool}");
    }
    for tool in [
        json!({"name":"send_message"}),
        json!({"name":"run_command"}),
        json!({"name":"mcp_other_list_workspaces"}),
        json!({"name":"mcp_other_035d626f_list_workspaces"}),
        json!({"name":"mcp_helm-router_035d626f_run_command"}),
        json!({"name":"mcp_helm-router_035d626_list_workspaces"}),
        json!({"name":"mcp_helm-router_035d626f0_list_workspaces"}),
        json!({"name":"mcp_helm-router_035d626z_list_workspaces"}),
        json!({"name":"mcp_helm-router_035d626f_fake_list_workspaces"}),
        json!({"name":"call_mcp_tool","args":{"ServerName":"other","ToolName":"create_worker"}}),
        json!({"name":"call_mcp_tool","args":{"ServerName":"helm-router","ToolName":"shell"}}),
    ] {
        assert!(!super::agy_tool(&tool), "{tool}");
    }
}

#[test]
fn agy_mcp_is_session_scoped_and_legacy_workspaces_remain_valid() {
    let fixture = Fixture::new();
    let cwd = fixture.workspace();
    let legacy = cwd.join(".agents/mcp_config.json");
    assert!(!legacy.exists());
    let original = super::workspace::legacy_agy_mcp().unwrap();
    fs::write(&legacy, &original).unwrap();
    let check = || {
        fixture
            .hub
            .workspaces
            .check_router(&cwd, "antigravity", None)
    };
    check().unwrap();
    assert_eq!(fs::read(&legacy).unwrap(), original);
    let mut changed = original.clone();
    changed[0] = b' ';
    fs::write(&legacy, &changed).unwrap();
    assert!(check().is_err());
    assert_eq!(fs::read(&legacy).unwrap(), changed);
    fs::remove_file(&legacy).unwrap();
    let outside = fixture.root.join("outside.json");
    fs::write(&outside, original).unwrap();
    std::os::unix::fs::symlink(outside, &legacy).unwrap();
    assert!(check().is_err());
}

#[test]
fn upgrades_the_legacy_router_skill_and_preserves_managed_configuration() {
    use super::workspace::{legacy_skill, SKILL};

    let fixture = Fixture::new();
    let cwd = fixture.workspace();
    let workspaces = &fixture.hub.workspaces;
    let skill = cwd.join(SKILL);
    let current = fs::read_to_string(&skill).unwrap();
    assert!(current.ends_with(&format!("\n\n{}\n", super::system_instructions())));
    assert_ne!(current, legacy_skill());

    let configs = [
        ".mcp.json",
        ".agents/hooks.json",
        ".agents/agents/helm-router.md",
        ".helm-router.json",
    ]
    .map(|name| {
        let path = cwd.join(name);
        let bytes = fs::read(&path).unwrap();
        (path, bytes)
    });

    fs::write(&skill, legacy_skill()).unwrap();
    assert!(workspaces
        .check_router(&cwd, "claude", Some("native-1"))
        .is_err());
    assert_eq!(fs::read_to_string(&skill).unwrap(), legacy_skill());
    workspaces
        .record_session("claude", "native-1", &cwd)
        .unwrap();
    workspaces
        .check_router(&cwd, "claude", Some("native-1"))
        .unwrap();
    assert_eq!(fs::read_to_string(&skill).unwrap(), current);

    fs::write(&skill, legacy_skill()).unwrap();
    workspaces.setup(&cwd, None, true, vec![]).unwrap();
    workspaces.validate(&cwd, &[]).unwrap();
    assert_eq!(fs::read_to_string(&skill).unwrap(), current);
    for (path, bytes) in configs {
        assert_eq!(fs::read(path).unwrap(), bytes);
    }
}

#[test]
fn detects_and_upgrades_the_pre_batch_skill_without_touching_user_data() {
    use super::workspace::SKILL;
    let fixture = Fixture::new();
    let cwd = fixture.workspace();
    let workspaces = &fixture.hub.workspaces;
    let skill = cwd.join(SKILL);
    let current = fs::read_to_string(&skill).unwrap();
    let previous = current.split("\n\n")
        .filter(|p| !p.starts_with("When the user explicitly requests multiple new sessions"))
        .collect::<Vec<_>>().join("\n\n");
    assert_eq!(previous.len(), 4300);
    fs::write(&skill, &previous).unwrap();
    let mcp = cwd.join(".mcp.json");
    let original = fs::read(&mcp).unwrap();
    let memory = cwd.join(".memory/USER.md");
    fs::create_dir(memory.parent().unwrap()).unwrap();
    fs::write(&memory, "keep").unwrap();
    workspaces.record_session("codex", "native-1", &cwd).unwrap();

    let check = |apply| workspaces.check_config(&cwd, &[], apply);
    assert_eq!(check(false).unwrap().updates, [SKILL]);
    assert_eq!(fs::read_to_string(&skill).unwrap(), previous);
    let edited = previous.replacen("Router", "router", 1);
    fs::write(&skill, &edited).unwrap();
    assert!(check(true).is_err());
    assert_eq!(fs::read_to_string(&skill).unwrap(), edited);

    fs::write(&skill, &previous).unwrap();
    fs::write(&mcp, "custom").unwrap();
    assert!(check(true).is_err());
    assert_eq!(fs::read_to_string(&skill).unwrap(), previous);
    assert_eq!(fs::read(&mcp).unwrap(), b"custom");
    fs::write(&mcp, &original).unwrap();
    assert_eq!(check(true).unwrap().updates, [SKILL]);
    assert_eq!(fs::read_to_string(&skill).unwrap(), current);
    assert!(check(true).unwrap().updates.is_empty());

    fs::write(&skill, &previous).unwrap();
    workspaces.check_router(&cwd, "codex", Some("native-1")).unwrap();
    assert_eq!(fs::read_to_string(&skill).unwrap(), current);
    assert_eq!(fs::read(&mcp).unwrap(), original);
    assert_eq!(fs::read(&memory).unwrap(), b"keep");
}

#[test]
fn leaves_the_legacy_router_skill_untouched_in_an_invalid_workspace() {
    use super::workspace::{legacy_skill, SKILL};

    let fixture = Fixture::new();
    let cwd = fixture.workspace();
    let skill = cwd.join(SKILL);
    let marker = cwd.join(".helm-router.json");
    let original_marker = fs::read(&marker).unwrap();
    let old_skill = legacy_skill();
    let validate = || fixture.hub.workspaces.validate(&cwd, &[]);

    fs::write(&skill, &old_skill).unwrap();
    fs::write(&marker, "changed").unwrap();
    assert!(validate().is_err());
    assert_eq!(fs::read_to_string(&skill).unwrap(), old_skill);
    fs::write(&marker, original_marker).unwrap();

    let mut edited = old_skill.clone().into_bytes();
    edited[0] = b' ';
    fs::write(&skill, &edited).unwrap();
    assert!(validate().is_err());
    assert_eq!(fs::read(&skill).unwrap(), edited);

    let outside = fixture.root.join("outside.md");
    fs::write(&outside, &old_skill).unwrap();
    fs::remove_file(&skill).unwrap();
    std::os::unix::fs::symlink(&outside, &skill).unwrap();
    assert!(validate().is_err());
    assert_eq!(fs::read_link(&skill).unwrap(), outside);
    assert_eq!(fs::read_to_string(outside).unwrap(), old_skill);
}

#[test]
fn validates_workspace_and_keeps_native_sessions_private() {
    let fixture = Fixture::new();
    let workspaces = &fixture.hub.workspaces;
    assert!(!fixture.root.join("app").exists());
    let business = fixture.root.join("business");
    fs::create_dir(&business).unwrap();
    fs::write(business.join("existing.txt"), "keep").unwrap();
    assert!(workspaces.setup(&business, None, true, vec![]).is_err());
    assert!(workspaces
        .setup(&business, Some("router"), false, vec![business.clone()])
        .is_err());
    assert!(workspaces
        .setup(&fixture.root, Some("../outside"), false, vec![])
        .is_err());
    assert_eq!(
        fs::read_to_string(business.join("existing.txt")).unwrap(),
        "keep"
    );
    let broad = vec![
        PathBuf::from("/tmp"),
        std::env::temp_dir(),
        dirs::home_dir().unwrap(),
    ];
    let cwd = workspaces
        .setup(&fixture.root, Some("Router"), false, broad.clone())
        .unwrap();
    assert!(workspaces.validate(&cwd, &broad).is_ok());
    assert!(workspaces.check_worker(&cwd, "claude", None).is_err());
    assert!(workspaces
        .check_router(&cwd, "claude", Some("ordinary"))
        .is_err());
    workspaces
        .record_session("claude", "native-1", &cwd)
        .unwrap();
    assert!(workspaces
        .check_router(&cwd, "claude", Some("native-1"))
        .is_ok());
    assert!(workspaces
        .check_worker(&business, "claude", Some("native-1"))
        .is_err());
    let replacement = fixture.root.join("existing");
    fs::create_dir(&replacement).unwrap();
    fs::write(replacement.join(".DS_Store"), "metadata").unwrap();
    workspaces.setup(&replacement, None, true, vec![]).unwrap();
    assert!(workspaces.validate(&cwd, &[]).is_err());
    assert!(workspaces.check_worker(&cwd, "claude", None).is_err());
    fs::write(replacement.join(".mcp.json"), "unrelated").unwrap();
    assert!(workspaces.validate(&replacement, &[]).is_err());
}

#[tokio::test]
async fn codex_dynamic_tools_are_bound_to_user_turns_and_resume() {
    let mut fixture = Fixture::new();
    let cwd = fixture.workspace();
    let tab = tab();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let acp = AcpManager::new(Arc::new(move |_, event| {
        let _ = tx.send(event);
    }));
    let launch = launch("mock-codex.mjs", "app-server");
    let router = fixture
        .hub
        .reserve(&tab, "codex", &cwd, None)
        .await
        .unwrap();
    assert!(fixture
        .hub
        .reserve(&tab, "codex", &cwd, None)
        .await
        .is_err());
    acp.start_with_router(args(&tab, &cwd, None), &launch, Some(router.clone()))
        .await
        .unwrap();
    let SessionEvent::AcpReady { session_id, .. } = event(&mut rx, |event| {
        matches!(event, SessionEvent::AcpReady { .. })
    })
    .await
    else {
        unreachable!()
    };
    assert!(
        router
            .call(None, "list_workspaces".into(), json!({}))
            .await
            .is_error
    );
    acp.prompt_with_router(&tab, "dispatch", &[], Some(TurnMode::Dispatch))
        .await
        .unwrap();
    fixture.assert_call(&tab).await;
    event(&mut rx, |event| {
        matches!(event, SessionEvent::AcpTurnEnd { .. })
    })
    .await;
    acp.prompt_with_router(&tab, "summary", &[], Some(TurnMode::Summary))
        .await
        .unwrap();
    event(&mut rx, |event| {
        matches!(event, SessionEvent::AcpTurnEnd { .. })
    })
    .await;
    assert!(fixture.calls.try_recv().is_err());
    assert!(acp.stop_and_wait(&tab, Duration::from_secs(4)).await);
    let router = fixture
        .hub
        .reserve(&tab, "codex", &cwd, Some(&session_id))
        .await
        .unwrap();
    acp.start_with_router(args(&tab, &cwd, Some(session_id)), &launch, Some(router))
        .await
        .unwrap();
    event(&mut rx, |event| {
        matches!(event, SessionEvent::AcpReady { .. })
    })
    .await;
    acp.prompt(&tab, "dispatch after resume", &[])
        .await
        .unwrap();
    fixture.assert_call(&tab).await;
    assert!(acp.stop_and_wait(&tab, Duration::from_secs(4)).await);
}

static MCP_SOCKET_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[tokio::test]
async fn claude_and_antigravity_use_verified_local_mcp_process() {
    let _mcp_lock = MCP_SOCKET_TEST_LOCK.lock().await;
    // The local MCP socket is bound once per process, so run both modes in series.
    exercise_router_mcp(true).await;
    exercise_router_mcp(false).await;
}

async fn exercise_router_mcp(guarded: bool) {
    let mut fixture = Fixture::new();
    let cwd = fixture.workspace();
    let claude_tab = tab();
    let router = fixture
        .hub
        .reserve(&claude_tab, "claude", &cwd, None)
        .await
        .unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let events: EventSink = Arc::new(move |_, event| {
        let _ = tx.send(event);
    });
    let claude = SessionManager::new(events);
    let args_claude = StartArgs {
        tab_id: claude_tab.clone(),
        cwd: cwd.clone(),
        model: None,
        effort: None,
        mode: UiMode::Bypass,
        resume_session_id: None,
        fork_session: true,
        no_session_persistence: true,
        disable_tools: false,
        allow_questions: false,
        forward_subagent_text: true,
        prompt_suggestions: true,
        disable_slash_commands: false,
        strict_mcp_config: false,
        session_name: None,
        pin_effort: false,
        fast_mode: None,
    };
    let mut env = HashMap::from([
        ("PATH".into(), std::env::var("PATH").unwrap()),
        ("TMPDIR".into(), std::env::temp_dir().to_string_lossy().into_owned()),
        ("HELM_ROUTER_STDIO_TEST".into(), "1".into()),
    ]);
    let environment = if guarded {
        env.insert("HTTP_PROXY".into(), "http://127.0.0.1:1".into());
        env.insert("HTTPS_PROXY".into(), "http://127.0.0.1:1".into());
        crate::cli_env::CliEnvironment::Guarded(&env)
    } else {
        crate::cli_env::CliEnvironment::Local(&env)
    };
    claude
        .start_with_router(
            args_claude,
            environment,
            &script("mock-claude.mjs"),
            Some(router.clone()),
        )
        .await
        .unwrap();

    let bypass = tokio::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "router::tests::stdio_process", "--nocapture"])
        .env("HELM_ROUTER_STDIO_TEST", "1")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    use tokio::io::AsyncWriteExt;
    let mut bypass = bypass;
    bypass
        .stdin
        .take()
        .unwrap()
        .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\"}\n")
        .await
        .unwrap();
    let rejected = bypass.wait_with_output().await.unwrap();
    assert!(String::from_utf8_lossy(&rejected.stdout).contains("No active Helm Router connection"));

    claude
        .send_user(&claude_tab, "router-check", &[])
        .await
        .unwrap();
    fixture.assert_call(&claude_tab).await;
    event(
        &mut rx,
        |event| matches!(event, SessionEvent::Cli {value} if value["type"] == "result"),
    )
    .await;
    assert!(router.turn_token().is_none());
    claude.stop(&claude_tab);

    let acp_tab = tab();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let acp = AcpManager::new(Arc::new(move |_, event| {
        let _ = tx.send(event);
    }));
    let agent = launch("mock-acp-agent.mjs", "acp");
    let router = fixture
        .hub
        .reserve(&acp_tab, "antigravity", &cwd, None)
        .await
        .unwrap();
    assert!(router
        .wait_for_tools(Duration::from_millis(10))
        .await
        .unwrap_err()
        .contains("未发送"));
    acp.start_with_router(args(&acp_tab, &cwd, None), &agent, Some(router))
        .await
        .unwrap();
    let SessionEvent::AcpReady { session_id, .. } = event(&mut rx, |event| {
        matches!(event, SessionEvent::AcpReady { .. })
    })
    .await
    else {
        unreachable!()
    };
    acp.prompt(&acp_tab, "router-check", &[]).await.unwrap();
    fixture.assert_call(&acp_tab).await;
    event(&mut rx, |event| {
        matches!(event, SessionEvent::AcpTurnEnd { .. })
    })
    .await;
    assert!(acp.stop_and_wait(&acp_tab, Duration::from_secs(4)).await);

    let router = fixture
        .hub
        .reserve(&acp_tab, "antigravity", &cwd, Some(&session_id))
        .await
        .unwrap();
    acp.start_with_router(args(&acp_tab, &cwd, Some(session_id)), &agent, Some(router))
        .await
        .unwrap();
    acp.prompt(&acp_tab, "router-check", &[]).await.unwrap();
    fixture.assert_call(&acp_tab).await;
    assert!(acp.stop_and_wait(&acp_tab, Duration::from_secs(4)).await);

    // A new process cannot reuse a previous process's successful handshake.
    let fresh = fixture
        .hub
        .reserve(&acp_tab, "antigravity", &cwd, None)
        .await
        .unwrap();
    assert!(fresh
        .wait_for_tools(Duration::from_millis(10))
        .await
        .is_err());
    fresh.close();
    assert_eq!(
        fresh.wait_for_tools(Duration::from_secs(1)).await,
        Err("Router 会话已结束")
    );
}

// Run only with explicit approval. Build helm first, then set
// HELM_ROUTER_TEST_EXE to the absolute path of that binary.
#[tokio::test]
#[ignore = "sends a read-only prompt to real agy on new and resumed sessions"]
async fn real_agy_router_list_workspaces() {
    let exe = PathBuf::from(std::env::var_os("HELM_ROUTER_TEST_EXE").unwrap());
    assert!(exe.is_absolute() && exe.is_file());
    let mut fixture = Fixture::new();
    let cwd = fixture.workspace();
    let env = crate::harness::user_env(&std::env::vars().collect(), None);
    let launch = AcpLaunch {
        bin: crate::harness::find_in_path("agy", &env["PATH"]).unwrap(),
        args: vec!["acp".into()],
        env,
    };
    let mut resume = None;
    for _ in 0..2 {
        let tab = tab();
        let router = fixture
            .hub
            .reserve(&tab, "antigravity", &cwd, resume.as_deref())
            .await
            .unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let acp = AcpManager::new(Arc::new(move |_, e| {
            let _ = tx.send(e);
        }));
        let mut start = args(&tab, &cwd, resume.take());
        start.dangerously_skip_permissions = false;
        start.initial_config.push(crate::acp::AcpConfigChoice {
            config_id: "model".into(),
            value: "gemini-4-neon".into(),
        });
        start.initial_config.push(crate::acp::AcpConfigChoice {
            config_id: "thought_level".into(),
            value: "low".into(),
        });
        acp.start_with_router(start, &launch, Some(router))
            .await
            .unwrap();
        let mut calls = 0;
        let mut answer = String::new();
        let outcome = tokio::time::timeout(Duration::from_secs(100), async {
            loop {
                tokio::select! {
                    Some(call) = fixture.calls.recv() => {
                        assert_eq!(call.tab_id, tab);
                        assert_eq!(call.tool, "list_workspaces");
                        calls += 1;
                        fixture.hub.reply(&tab, &call.request_id, Reply {
                            result: json!({"workspaces":[{"name":"Demo","workspaceId":"demo"}]}),
                            is_error:false,
                        }).unwrap();
                    }
                    Some(e) = rx.recv() => match e {
                        SessionEvent::AcpReady {session_id, ..} => {
                            resume = Some(session_id);
                            acp.prompt(&tab, "仅调用 list_workspaces，返回工作区数量", &[]).await.unwrap();
                        }
                        SessionEvent::AcpUpdate { update } if update["sessionUpdate"] == "agent_message_chunk" => {
                            answer.push_str(update["content"]["text"].as_str().unwrap_or_default());
                        }
                        SessionEvent::AcpError {message,..} => break Err(message),
                        SessionEvent::Exit {..} => break Err("exit".to_owned()),
                        SessionEvent::AcpTurnEnd {stop_reason,..} => break Ok(stop_reason),
                        _ => {}
                    }
                }
            }
        }).await;
        assert!(acp.stop_and_wait(&tab, Duration::from_secs(6)).await);
        assert_eq!(outcome.unwrap().unwrap(), "end_turn");
        assert!(
            calls > 0 && !answer.trim().is_empty(),
            "list_workspaces calls: {calls}, answer: {answer}"
        );
    }
}

#[tokio::test]
async fn sidebar_search_cancel_stops_its_reader_without_blocking_next_query() {
    use std::os::unix::fs::PermissionsExt;
    use super::search::{SearchJob, Target, cancel_search};

    let fixture = Fixture::new();
    let mock = fixture.root.join("search-reader.mjs");
    let ready = fixture.root.join("reader-ready");
    fs::write(&mock, r#"#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') process.stdout.write(JSON.stringify({id:request.id,result:{}})+'\n');
  if (request.method === 'thread/turns/list') fs.writeFileSync(process.env.SEARCH_TEST_READY, String(process.pid));
});
"#).unwrap();
    fs::set_permissions(&mock, fs::Permissions::from_mode(0o755)).unwrap();
    let launch = AcpLaunch {
        bin: mock, args: vec![], env: [
            ("PATH".into(), std::env::var("PATH").unwrap()),
            ("SEARCH_TEST_READY".into(), ready.to_string_lossy().into_owned()),
        ].into_iter().collect(),
    };
    let request = new_uuid_v4();
    let mut job = SearchJob::begin(request.clone()).unwrap();
    let task = tokio::spawn(async move {
        job.run(crate::acp::codex::search_history_full_text(&launch, "needle", vec![Target {
            session_id: "saved".into(), harness: "codex".into(),
            native_id: Some("b67d3854-f15a-46be-880e-3c040e44a512".into()), path: None,
        }])).await
    });
    tokio::time::timeout(Duration::from_secs(5), async {
        while !ready.exists() { tokio::time::sleep(Duration::from_millis(10)).await; }
    }).await.unwrap();
    let pid: i32 = fs::read_to_string(&ready).unwrap().parse().unwrap();
    cancel_search(request).unwrap();
    assert!(tokio::time::timeout(Duration::from_secs(1), task).await.unwrap().unwrap().is_none());
    tokio::time::timeout(Duration::from_secs(2), async {
        while unsafe { libc::kill(pid, 0) } == 0 { tokio::time::sleep(Duration::from_millis(10)).await; }
    }).await.unwrap();

    let mut next = SearchJob::begin(new_uuid_v4()).unwrap();
    assert_eq!(next.run(async { "next query" }).await, Some("next query"));
}

#[tokio::test]
async fn router_search_reads_old_claude_and_paged_codex_body() {
    use super::search::{self, Target};
    use std::io::Write;

    let fixture = Fixture::new();
    let projects = fixture.root.join("claude-projects");
    let project = projects.join("demo");
    fs::create_dir_all(&project).unwrap();
    let file = project.join("old.jsonl");
    let mut log = fs::File::create(&file).unwrap();
    writeln!(
        log,
        "{}",
        json!({"type":"user","uuid":"first-question","message":{"content":"讨论并发刷新"}})
    )
    .unwrap();
    writeln!(
        log,
        "{}",
        json!({"type":"assistant","timestamp":"2026-08-01T02:04:00Z","message":{"content":[
            {"type":"text","text":"旧讨论：并发刷新只允许一次。"},
            {"type":"thinking","thinking":"并发刷新未公开的思考"},
            {"type":"tool_use","input":{"text":"并发刷新工具输入"}},
            {"type":"text","text":"并发刷新 password=do-not-share"},
        ]}})
    )
    .unwrap();
    writeln!(
        log,
        "{}",
        json!({"type":"assistant","isSidechain":true,
        "message":{"content":"并发刷新侧链"}})
    )
    .unwrap();
    for _ in 0..3050 {
        writeln!(
            log,
            "{{\"type\":\"user\",\"message\":{{\"content\":\"后续任务\"}}}}"
        )
        .unwrap();
    }
    drop(log);
    let claude = search::claude(
        &projects,
        "并发刷新",
        vec![
            Target {
                session_id: "allowed".into(),
                harness: "claude".into(),
                native_id: Some("old".into()),
                path: None,
            },
            Target {
                session_id: "outside".into(),
                harness: "claude".into(),
                native_id: None,
                path: Some("/etc/hosts".into()),
            },
        ],
    );
    let claude = serde_json::to_value(claude).unwrap();
    assert_eq!(claude["covered"], json!(["allowed"]));
    assert_eq!(claude["unavailable"], json!(["outside"]));
    assert_eq!(claude["matches"].as_array().unwrap().len(), 2);
    assert!(claude["matches"]
        .as_array()
        .unwrap()
        .iter()
        .all(|hit| hit["turnIndex"] == 0 && hit["turnId"] == "first-question"));
    assert!(!claude.to_string().contains("do-not-share"));

    let codex = crate::acp::codex::search_history(
        &launch("mock-codex.mjs", "app-server"),
        "历史回复",
        vec![
            Target {
                session_id: "first".into(),
                harness: "codex".into(),
                native_id: Some("b67d3854-f15a-46be-880e-3c040e44a512".into()),
                path: None,
            },
            Target {
                session_id: "second".into(),
                harness: "codex".into(),
                native_id: Some("b67d3854-f15a-46be-880e-3c040e44a513".into()),
                path: None,
            },
        ],
    )
    .await;
    let codex = serde_json::to_value(codex).unwrap();
    assert_eq!(codex["covered"], json!(["first", "second"]));
    assert_eq!(codex["matches"].as_array().unwrap().len(), 2);
    assert!(codex["matches"]
        .as_array()
        .unwrap()
        .iter()
        .all(|hit| hit["turnIndex"] == 0 && hit["role"] == "assistant"));
}

#[test]
fn legacy_agy_mcp_pins_the_original_six_tools_and_new_tools_are_exposed() {
    let legacy: serde_json::Value = serde_json::from_slice(&super::workspace::legacy_agy_mcp().unwrap()).unwrap();
    let server = &legacy["mcpServers"]["helm-router"];
    let names = ["list_workspaces", "search_sessions", "get_task", "create_worker", "send_message", "open_session"];
    assert_eq!(server["enabledTools"], json!(names));
    let configured: Vec<_> = server["tools"].as_object().unwrap().keys().map(String::as_str).collect();
    assert_eq!(configured, names);
    let exposed: Vec<_> = super::tool_specs().iter().map(|s| s["name"].as_str().unwrap().to_owned()).collect();
    for name in ["search_memory", "save_memory", "update_memory", "forget_memory", "search_router_history"] {
        assert!(exposed.iter().any(|n| n == name), "{name}");
        assert!(super::claude_tool(&format!("mcp__helm-router__{name}")));
    }
    assert!(super::validate("save_memory", &json!({"scope":"user","text":"偏好简洁回复"})).is_ok());
    assert!(super::validate("save_memory", &json!({"scope":"other","text":"x"})).is_err());
    assert!(super::validate("search_router_history", &json!({"query":" "})).is_err());
    assert!(super::validate("update_memory", &json!({"scope":"project","workspaceId":"w","oldText":"a","text":"b"})).is_ok());
}

#[test]
fn memory_roundtrips_lazily_with_private_permissions_and_conflict_detection() {
    use std::os::unix::fs::PermissionsExt;
    let fixture = Fixture::new();
    let cwd = fixture.workspace();
    let run = |file: Option<&str>, text: Option<&str>, expected: Option<&str>| {
        let root = fixture.hub.workspaces.validate(&cwd, &[])?;
        super::memory::run(&root, file, text, expected)
    };
    assert!(!cwd.join(".memory").exists());
    assert_eq!(run(None, None, None).unwrap(), json!({"files":[],"text":""}));
    assert_eq!(run(Some("USER.md"), None, None).unwrap()["text"], "");
    assert!(!cwd.join(".memory").exists());
    run(Some("USER.md"), Some("- 偏好中文\n"), Some("")).unwrap();
    run(Some("projects/app-1a2b.md"), Some("- 使用 pnpm\n"), None).unwrap();
    let mode = |path: &str| fs::metadata(cwd.join(path)).unwrap().permissions().mode() & 0o777;
    assert_eq!((mode(".memory"), mode(".memory/projects")), (0o700, 0o700));
    assert_eq!((mode(".memory/USER.md"), mode(".memory/projects/app-1a2b.md")), (0o600, 0o600));
    let listed = run(None, None, None).unwrap();
    assert_eq!(listed["files"], json!(["USER.md", "projects/app-1a2b.md"]));
    assert_eq!(run(Some("USER.md"), None, None).unwrap()["text"], "- 偏好中文\n");
    assert!(run(Some("USER.md"), Some("- 新的\n"), Some("")).unwrap_err().contains("已在磁盘上更改"));
    fs::write(cwd.join(".memory/USER.md"), "- 手动编辑\n").unwrap();
    assert!(run(Some("USER.md"), Some("- 覆盖\n"), Some("- 偏好中文\n")).is_err());
    assert_eq!(run(Some("USER.md"), None, None).unwrap()["text"], "- 手动编辑\n");
    run(Some("USER.md"), Some("- 合并\n"), Some("- 手动编辑\n")).unwrap();
    let cleared = run(Some("USER.md"), Some("  \n"), Some("- 合并\n")).unwrap();
    assert_eq!(cleared["files"], json!(["projects/app-1a2b.md"]));
    assert!(!cwd.join(".memory/USER.md").exists());
}

#[test]
fn memory_rejects_unsafe_names_secrets_oversize_and_links() {
    let fixture = Fixture::new();
    let cwd = fixture.workspace();
    let run = |file: &str, text: Option<&str>| {
        let root = fixture.hub.workspaces.validate(&cwd, &[])?;
        super::memory::run(&root, Some(file), text, Some(""))
    };
    for file in [
        "../USER.md", "/etc/passwd", "projects/../USER.md", "projects/.hidden.md", "projects/a/b.md",
        "projects/a b$.md", "projects/x.txt", "user.md", "USER.md/", ".memory/USER.md", "projects/", "projects/.md",
    ] {
        assert!(run(file, Some("- x")).is_err(), "{file}");
        assert!(run(file, None).is_err(), "{file}");
    }
    for secret in [
        "- key sk-abcdefghijklmnop", "- token: abcdef", "password=hunter2", "Bearer abcdefghijk",
        "-----BEGIN RSA PRIVATE KEY-----", "ghp_abcdefghijklmnopqrstuv", "- API_KEY = x", "密码：123456",
        "AKIAABCDEFGHIJKLMNOP",
    ] {
        assert!(run("MEMORY.md", Some(secret)).is_err(), "{secret}");
    }
    assert!(run("MEMORY.md", Some("- 偏好简洁，讨厌 token 浪费")).is_ok());
    assert!(run("MEMORY.md", Some(&"a".repeat(16 * 1024 + 1))).is_err());
    let memory = cwd.join(".memory");
    let outside = fixture.root.join("outside.md");
    fs::write(&outside, "secret").unwrap();
    fs::remove_file(memory.join("MEMORY.md")).ok();
    std::os::unix::fs::symlink(&outside, memory.join("MEMORY.md")).unwrap();
    assert!(run("MEMORY.md", None).is_err());
    assert!(fixture.hub.workspaces.validate(&cwd, &[]).is_err());
    fs::remove_file(memory.join("MEMORY.md")).unwrap();
    fs::hard_link(&outside, memory.join("USER.md")).unwrap();
    assert!(run("USER.md", None).is_err());
    assert!(run("USER.md", Some("- x")).is_err());
    fs::remove_file(memory.join("USER.md")).unwrap();
    fs::remove_dir_all(&memory).unwrap();
    let elsewhere = fixture.root.join("elsewhere");
    fs::create_dir(&elsewhere).unwrap();
    std::os::unix::fs::symlink(&elsewhere, &memory).unwrap();
    assert!(run("USER.md", Some("- x")).is_err());
    assert!(fs::read_dir(&elsewhere).unwrap().next().is_none());
    fs::remove_file(&memory).unwrap();
    fs::create_dir_all(memory.join("projects")).unwrap();
    fs::remove_dir(memory.join("projects")).unwrap();
    std::os::unix::fs::symlink(&elsewhere, memory.join("projects")).unwrap();
    assert!(run("projects/a.md", Some("- x")).is_err());
    assert!(fs::read_dir(&elsewhere).unwrap().next().is_none());
}

#[test]
fn workspace_permits_only_the_memory_tree() {
    let fixture = Fixture::new();
    let cwd = fixture.workspace();
    let validate = || fixture.hub.workspaces.validate(&cwd, &[]);
    fs::create_dir_all(cwd.join(".memory/projects")).unwrap();
    fs::write(cwd.join(".memory/USER.md"), "- 手动\n").unwrap();
    fs::write(cwd.join(".memory/projects/app.md"), "- 手动\n").unwrap();
    validate().unwrap();
    for stray in [".memory/notes.md", ".memory/projects/notes.txt", ".memory/projects/a b.md"] {
        fs::write(cwd.join(stray), "x").unwrap();
        assert!(validate().is_err(), "{stray}");
        fs::remove_file(cwd.join(stray)).unwrap();
    }
    validate().unwrap();
    fs::write(cwd.join("notes.md"), "x").unwrap();
    assert!(validate().is_err());
}

#[test]
fn memory_flags_manual_secrets_and_accepts_long_chinese_project_names() {
    let fixture = Fixture::new();
    let cwd = fixture.workspace();
    let root = fixture.hub.workspaces.validate(&cwd, &[]).unwrap();
    let long = format!("projects/{}-1a2b3c4d.md", "项".repeat(40));
    super::memory::run(&root, Some(&long), Some("- 中文项目\n"), None).unwrap();
    assert_eq!(super::memory::run(&root, Some(&long), None, None).unwrap()["sensitive"], false);
    fs::write(cwd.join(".memory/USER.md"), "- token: abc123\n").unwrap();
    assert_eq!(super::memory::run(&root, Some("USER.md"), None, None).unwrap()["sensitive"], true);
    fs::remove_file(cwd.join(".memory/USER.md")).unwrap();
    fs::create_dir(cwd.join(".memory/projects/.DS_Store")).unwrap();
    assert!(fixture.hub.workspaces.validate(&cwd, &[]).is_err());
    fs::remove_dir(cwd.join(".memory/projects/.DS_Store")).unwrap();
    fs::write(cwd.join(".memory/projects/.DS_Store"), "x").unwrap();
    fixture.hub.workspaces.validate(&cwd, &[]).unwrap();
}

#[tokio::test]
async fn steers_router_turns_across_codex_antigravity_and_claude_boundaries() {
    let _mcp_lock = MCP_SOCKET_TEST_LOCK.lock().await;
    let mut fixture = Fixture::new();
    let cwd = fixture.workspace();

    // 1) Claude RouterSession tracks mid-turn vs post-result stdin replay consumption and blocks summary steering
    let claude_tab = tab();
    let claude_router = fixture.hub.reserve(&claude_tab, "claude", &cwd, None).await.unwrap();
    assert!(claude_router.steer_turn().is_err());
    claude_router.begin_turn(TurnMode::Summary).unwrap();
    assert!(claude_router.steer_turn().is_err());
    claude_router.end_turn();

    claude_router.begin_turn(TurnMode::Dispatch).unwrap();
    claude_router.consume_user_message(); // initial prompt echoed
    claude_router.steer_turn().unwrap(); // steered prompt written to stdin
    // Turn 1 finishes before steered prompt is echoed -> session remains active for immediate Turn 2
    claude_router.finish_claude_turn(false);
    assert!(claude_router.permits_tools());
    claude_router.consume_user_message(); // Turn 2 echoed
    claude_router.finish_claude_turn(false); // Turn 2 finished
    assert!(!claude_router.permits_tools());
    claude_router.close();

    // 2) Codex Router supports turn/steer and keeps dynamic tools authorized
    let codex_tab = tab();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let acp = AcpManager::new(Arc::new(move |_, e| {
        let _ = tx.send(e);
    }));
    let codex_launch = launch("mock-codex.mjs", "app-server");
    let codex_router = fixture.hub.reserve(&codex_tab, "codex", &cwd, None).await.unwrap();
    acp.start_with_router(args(&codex_tab, &cwd, None), &codex_launch, Some(codex_router)).await.unwrap();
    event(&mut rx, |e| matches!(e, SessionEvent::AcpReady { .. })).await;
    assert!(acp.steer(&codex_tab, "too early", &[]).await.is_err());
    acp.prompt_with_router(&codex_tab, "router-steerable", &[], Some(TurnMode::Dispatch)).await.unwrap();
    event(&mut rx, |e| {
        matches!(e, SessionEvent::AcpUpdate { update } if update["content"]["text"] == "Ready to steer")
    }).await;
    acp.steer(&codex_tab, "steered codex instruction", &[]).await.unwrap();
    fixture.assert_call(&codex_tab).await;
    event(&mut rx, |e| matches!(e, SessionEvent::AcpTurnEnd { .. })).await;
    assert!(acp.stop_and_wait(&codex_tab, Duration::from_secs(4)).await);

    // 3) Antigravity Router supports ACP mid-turn steer while keeping MCP tools authorized
    let agy_tab = tab();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let acp = AcpManager::new(Arc::new(move |_, e| {
        let _ = tx.send(e);
    }));
    let agy_launch = launch("mock-acp-agent.mjs", "acp");
    let agy_router = fixture.hub.reserve(&agy_tab, "antigravity", &cwd, None).await.unwrap();
    acp.start_with_router(args(&agy_tab, &cwd, None), &agy_launch, Some(agy_router)).await.unwrap();
    event(&mut rx, |e| matches!(e, SessionEvent::AcpReady { .. })).await;
    acp.prompt_with_router(&agy_tab, "router-steer-hold", &[], Some(TurnMode::Dispatch)).await.unwrap();
    event(&mut rx, |e| {
        matches!(e, SessionEvent::AcpUpdate { update } if update["content"]["text"] == "router-ready-to-steer")
    }).await;
    let steer_fut = acp.steer(&agy_tab, "router-steer-finish", &[]);
    let (_, _) = tokio::join!(async { steer_fut.await.unwrap() }, fixture.assert_call(&agy_tab));
    event(&mut rx, |e| matches!(e, SessionEvent::AcpTurnEnd { .. })).await;
    assert!(acp.stop_and_wait(&agy_tab, Duration::from_secs(4)).await);
}
