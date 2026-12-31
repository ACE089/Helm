use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use helm_lib::protocol::{ImageInput, SessionEvent, UiMode};
use helm_lib::session::{Decision, EventSink, SessionManager, StartArgs};
use serde_json::Value;

type Log = Arc<Mutex<Vec<(String, SessionEvent)>>>;

struct Harness {
    manager: SessionManager,
    log: Log,
    cwd: PathBuf,
}

impl Harness {
    fn new(name: &str) -> Self {
        let log: Log = Arc::new(Mutex::new(Vec::new()));
        let sink_log = log.clone();
        let sink: EventSink = Arc::new(move |tab: &str, event: SessionEvent| {
            sink_log.lock().unwrap().push((tab.to_string(), event));
        });
        let cwd = std::env::temp_dir().join(format!("claude-helm-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&cwd).unwrap();
        Self {
            manager: SessionManager::new(sink),
            log,
            cwd,
        }
    }

    async fn start(&self, tab: &str, mode: UiMode) {
        self.start_with(tab, mode, None, false, false, false, false).await;
    }

    async fn start_with(
        &self,
        tab: &str,
        mode: UiMode,
        resume_session_id: Option<String>,
        fork_session: bool,
        no_session_persistence: bool,
        disable_tools: bool,
        allow_questions: bool,
    ) {
        let env: HashMap<String, String> = [
            ("PATH", std::env::var("PATH").unwrap_or_default()),
            ("HOME", std::env::var("HOME").unwrap_or_default()),
            ("HTTP_PROXY", "http://127.0.0.1:17899".to_string()),
            ("HTTPS_PROXY", "http://127.0.0.1:17899".to_string()),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v))
        .collect();
        let args = StartArgs {
            tab_id: tab.to_string(),
            cwd: self.cwd.clone(),
            model: None,
            effort: None,
            mode,
            resume_session_id,
            fork_session,
            no_session_persistence,
            disable_tools,
            allow_questions,
            forward_subagent_text: false,
            prompt_suggestions: false,
            disable_slash_commands: false,
            strict_mcp_config: false,
            session_name: None,
            pin_effort: false,
            fast_mode: None,
        };
        self.manager
            .start(args, &env, &mock_path())
            .await
            .expect("mock session starts");
    }

    async fn wait_for<F>(&self, label: &str, predicate: F) -> SessionEvent
    where
        F: Fn(&SessionEvent) -> bool,
    {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            if let Some((_, event)) = self.log.lock().unwrap().iter().find(|(_, e)| predicate(e)) {
                return event.clone();
            }
            if tokio::time::Instant::now() >= deadline {
                panic!("timed out waiting for {label}; events so far: {:?}", self.kinds());
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    fn kinds(&self) -> Vec<String> {
        self.log
            .lock()
            .unwrap()
            .iter()
            .map(|(_, event)| serde_json::to_value(event).unwrap()["kind"].as_str().unwrap_or("?").to_string())
            .collect()
    }

    fn cli_values(&self) -> Vec<Value> {
        self.log
            .lock()
            .unwrap()
            .iter()
            .filter_map(|(_, event)| match event {
                SessionEvent::Cli { value } => Some(value.clone()),
                _ => None,
            })
            .collect()
    }
}

fn mock_path() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/mock-claude.mjs")
}

fn is_init(event: &SessionEvent) -> bool {
    matches!(event, SessionEvent::Init { .. })
}

fn is_result(event: &SessionEvent) -> bool {
    matches!(event, SessionEvent::Cli { value } if value["type"] == "result")
}

#[tokio::test(flavor = "multi_thread")]
async fn handshake_message_permission_allow_and_result() {
    let harness = Harness::new("roundtrip");
    harness.start("tab-1", UiMode::Default).await;

    let init = harness.wait_for("init", is_init).await;
    let SessionEvent::Init { response } = init else { unreachable!() };
    assert!(!response["models"].as_array().unwrap().is_empty());
    assert!(!response["commands"].as_array().unwrap().is_empty());

    harness
        .manager
        .send_user("tab-1", "run the probe", &[])
        .await
        .unwrap();

    let SessionEvent::PermissionRequest(request) = harness
        .wait_for("permission request", |e| matches!(e, SessionEvent::PermissionRequest(_)))
        .await
    else {
        unreachable!()
    };
    assert_eq!(request.tool_name, "Bash");
    assert_eq!(request.input["command"], "echo probe-ok");

    harness
        .manager
        .respond_permission(
            "tab-1",
            &request.request_id,
            Decision {
                behavior: "allow".into(),
                updated_input: None,
                updated_permissions: None,
                message: None,
                interrupt: false,
            },
            false,
        )
        .await
        .unwrap();

    let result = harness.wait_for("result", is_result).await;
    let SessionEvent::Cli { value } = result else { unreachable!() };
    assert_eq!(value["is_error"], false);

    let values = harness.cli_values();
    assert!(values.iter().any(|v| v["type"] == "stream_event" && v["event"]["type"] == "content_block_delta"));
    assert!(values.iter().any(|v| v["type"] == "user"
        && v["message"]["content"][0]["type"] == "tool_result"
        && v["message"]["content"][0]["content"] == "probe-ok\n"));

    harness.manager.stop("tab-1");
}

#[tokio::test(flavor = "multi_thread")]
async fn bypass_mode_answers_tools_without_asking() {
    let harness = Harness::new("bypass");
    harness.start("tab-b", UiMode::Bypass).await;
    harness.wait_for("init", is_init).await;
    harness.manager.send_user("tab-b", "run the probe", &[]).await.unwrap();

    harness.wait_for("result", is_result).await;
    assert!(!harness
        .kinds()
        .iter()
        .any(|kind| kind == "permission_request"));
    let values = harness.cli_values();
    assert!(values.iter().any(|v| v["type"] == "user" && v["message"]["content"][0]["content"] == "probe-ok\n"));

    harness.manager.stop("tab-b");
}

#[tokio::test(flavor = "multi_thread")]
async fn interrupt_ends_a_long_turn_with_a_result() {
    let harness = Harness::new("interrupt");
    harness.start("tab-i", UiMode::Default).await;
    harness.wait_for("init", is_init).await;
    harness.manager.send_user("tab-i", "a long answer please", &[]).await.unwrap();
    harness
        .wait_for("first streamed delta", |e| {
            matches!(e, SessionEvent::Cli { value } if value["event"]["delta"]["type"] == "text_delta")
        })
        .await;

    let req_id = harness.manager.interrupt("tab-i").await.unwrap();
    assert!(req_id.starts_with("ctl-"), "expected ctl-* request_id, got {req_id}");

    let ack = harness
        .wait_for("interrupt control_response", |e| {
            matches!(
                e,
                SessionEvent::Cli { value }
                    if value["type"] == "control_response"
                        && value["response"]["request_id"].as_str() == Some(req_id.as_str())
            )
        })
        .await;
    let SessionEvent::Cli { value: ack_val } = ack else { unreachable!() };
    assert_eq!(ack_val["response"]["subtype"], "success");

    let result = harness.wait_for("interrupted result", is_result).await;
    let SessionEvent::Cli { value } = result else { unreachable!() };
    assert_eq!(value["terminal_reason"], "interrupted");

    harness.manager.stop("tab-i");
}

#[tokio::test(flavor = "multi_thread")]
async fn permission_deny_with_interrupt_aborts_turn_atomically() {
    let harness = Harness::new("deny-interrupt");
    harness.start("tab-di", UiMode::Default).await;
    harness.wait_for("init", is_init).await;
    harness.manager.send_user("tab-di", "run the probe", &[]).await.unwrap();

    let SessionEvent::PermissionRequest(request) = harness
        .wait_for("permission request", |e| matches!(e, SessionEvent::PermissionRequest(_)))
        .await
    else {
        unreachable!()
    };

    harness
        .manager
        .respond_permission(
            "tab-di",
            &request.request_id,
            Decision {
                behavior: "deny".into(),
                updated_input: None,
                updated_permissions: None,
                message: Some("steered to new prompt".into()),
                interrupt: true,
            },
            false,
        )
        .await
        .unwrap();

    let result = harness.wait_for("aborted result", is_result).await;
    let SessionEvent::Cli { value } = result else { unreachable!() };
    assert_eq!(value["terminal_reason"], "aborted_tools");

    harness.manager.stop("tab-di");
}

#[tokio::test(flavor = "multi_thread")]
async fn sending_when_not_running_is_refused() {
    let harness = Harness::new("not-running");
    let error = harness.manager.send_user("nobody", "hi", &[]).await.unwrap_err();
    assert_eq!(error.to_string(), "session is not running");
}

#[tokio::test(flavor = "multi_thread")]
async fn image_blocks_reach_the_cli_as_a_user_turn() {
    let harness = Harness::new("image");
    harness.start("tab-img", UiMode::Bypass).await;
    harness.wait_for("init", is_init).await;
    let image = ImageInput { media_type: "image/png".into(), data: "iVBORw0KGgo=".into(), label: None };
    harness.manager.send_user("tab-img", "describe", &[image]).await.unwrap();

    harness.wait_for("result", is_result).await;
    let replay = harness
        .cli_values()
        .into_iter()
        .find(|v| v["type"] == "user" && v["isReplay"] == true)
        .expect("replayed user turn");
    let blocks = replay["message"]["content"].as_array().unwrap();
    assert_eq!(blocks[0]["type"], "text");
    assert_eq!(blocks[1]["type"], "image");

    harness.manager.stop("tab-img");
}

#[tokio::test(flavor = "multi_thread")]
async fn unexpected_exit_is_reported_with_its_code() {
    let harness = Harness::new("exit");
    harness.start("tab-x", UiMode::Bypass).await;
    harness.wait_for("init", is_init).await;
    harness.manager.send_user("tab-x", "crash now", &[]).await.unwrap();

    let exit = harness.wait_for("exit", |e| matches!(e, SessionEvent::Exit { .. })).await;
    assert!(matches!(exit, SessionEvent::Exit { code: Some(3) }));
}

#[tokio::test(flavor = "multi_thread")]
async fn restart_on_the_same_tab_does_not_deliver_the_old_exit() {
    let harness = Harness::new("restart");
    harness.start("tab-r", UiMode::Bypass).await;
    harness.wait_for("first init", is_init).await;
    harness.manager.stop("tab-r");

    harness.start("tab-r", UiMode::Bypass).await;
    while harness.kinds().iter().filter(|kind| *kind == "init").count() < 2 {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    harness.manager.send_user("tab-r", "hello again", &[]).await.unwrap();
    harness.wait_for("second result", is_result).await;

    assert!(!harness.kinds().iter().any(|kind| kind == "exit"));
    harness.manager.stop("tab-r");
}

#[test]
fn stop_is_safe_outside_a_tokio_runtime() {
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let harness = Harness::new("sync-stop");
    runtime.block_on(harness.start("tab-s", UiMode::Default));
    harness.manager.stop("tab-s");
    harness.manager.stop_all();
}

#[tokio::test(flavor = "multi_thread")]
async fn fork_ephemeral_and_disable_tools_skips_permissions_and_returns_text() {
    let harness = Harness::new("btw");
    harness
        .start_with(
            "tab-btw",
            UiMode::Default,
            Some("orig-session-id".to_string()),
            true,
            true,
            true,
            false,
        )
        .await;
    harness.wait_for("init", is_init).await;
    harness
        .manager
        .send_user("tab-btw", "explain this", &[])
        .await
        .unwrap();

    let result = harness.wait_for("result", is_result).await;
    let SessionEvent::Cli { value } = result else { unreachable!() };
    assert_eq!(value["is_error"], false);
    assert_eq!(value["result"], "Side-chat answer: explain this");
    assert_ne!(value["session_id"], "orig-session-id");
    assert!(!harness
        .kinds()
        .iter()
        .any(|kind| kind == "permission_request"));

    harness.manager.stop("tab-btw");
}

#[tokio::test(flavor = "multi_thread")]
async fn side_session_can_ask_without_enabling_other_tools() {
    let harness = Harness::new("side-question");
    harness.start_with("side", UiMode::Default, None, false, true, true, true).await;
    harness.wait_for("init", is_init).await;
    harness.manager.send_user("side", "ask", &[]).await.unwrap();
    let SessionEvent::PermissionRequest(request) = harness.wait_for("question", |e| matches!(e, SessionEvent::PermissionRequest(_))).await else { unreachable!() };
    assert_eq!(request.tool_name, "AskUserQuestion");
    let mut input = request.input.clone();
    input["answers"] = serde_json::json!({"Which database?":"SQLite","Which features?":"Auth, Billing"});
    harness.manager.respond_permission("side", &request.request_id, Decision {
        behavior: "allow".into(), updated_input: Some(input), updated_permissions: None, message: None, interrupt: false,
    }, false).await.unwrap();
    let SessionEvent::Cli { value } = harness.wait_for("result", is_result).await else { unreachable!() };
    assert_eq!(value["result"], "Thanks for the answers.");
    harness.manager.stop("side");
    let restricted = Harness::new("side-no-tools");
    restricted.start_with("side", UiMode::Default, None, false, true, true, true).await;
    restricted.wait_for("init", is_init).await;
    restricted.manager.send_user("side", "edit", &[]).await.unwrap();
    restricted.wait_for("result", is_result).await;
    assert!(!restricted.kinds().iter().any(|kind| kind == "permission_request"));
    restricted.manager.stop("side");
}

#[tokio::test(flavor = "multi_thread")]
async fn auto_mode_and_cli_2_1_337_flags_reach_cli() {
    let harness = Harness::new("cli-337");
    let env: HashMap<String, String> = [
        ("PATH", std::env::var("PATH").unwrap_or_default()),
        ("HOME", std::env::var("HOME").unwrap_or_default()),
        ("HTTP_PROXY", "http://127.0.0.1:17899".to_string()),
        ("HTTPS_PROXY", "http://127.0.0.1:17899".to_string()),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_string(), v))
    .collect();

    let args = StartArgs {
        tab_id: "tab-337".into(),
        cwd: harness.cwd.clone(),
        model: None,
        effort: Some("low".into()),
        mode: UiMode::Auto,
        resume_session_id: None,
        fork_session: false,
        no_session_persistence: false,
        disable_tools: false,
        allow_questions: false,
        forward_subagent_text: true,
        prompt_suggestions: true,
        disable_slash_commands: true,
        strict_mcp_config: true,
        session_name: Some("My Named Session".into()),
        pin_effort: true,
        fast_mode: None,
    };
    harness.manager.start(args, &env, &mock_path()).await.expect("starts");
    let SessionEvent::Init { response } = harness.wait_for("init", is_init).await else {
        unreachable!()
    };
    assert_eq!(response["current_permission_mode"], "auto");

    harness.manager.send_user("tab-337", "echo-flags", &[]).await.unwrap();
    let SessionEvent::Cli { value } = harness.wait_for("result", is_result).await else {
        unreachable!()
    };
    let echoed: Value = serde_json::from_str(value["result"].as_str().unwrap()).unwrap();
    let argv: Vec<&str> = echoed["argv"].as_array().unwrap().iter().filter_map(Value::as_str).collect();
    assert!(argv.contains(&"--forward-subagent-text"));
    assert!(argv.contains(&"--prompt-suggestions"));
    assert!(argv.contains(&"--disable-slash-commands"));
    assert!(argv.contains(&"--strict-mcp-config"));
    assert!(argv.windows(2).any(|w| w == ["--name", "My Named Session"]));
    assert!(!argv.iter().any(|a| a.contains("--worktree")));
    assert!(argv.windows(2).any(|w| w == ["--permission-mode", "auto"]));
    assert!(!argv.iter().any(|a| a.contains("dangerously-skip-permissions")));
    // A pinned effort reaches the CLI as one `--settings` argument.
    assert!(argv.windows(2).any(|w| w == ["--effort", "low"]));
    assert!(argv
        .windows(2)
        .any(|w| w == ["--settings", r#"{"env":{"CLAUDE_CODE_EFFORT_LEVEL":"low"}}"#]));

    harness.manager.stop("tab-337");
}

#[tokio::test(flavor = "multi_thread")]
async fn permission_response_forwards_updated_permissions() {
    let harness = Harness::new("perm-suggest");
    harness.start("tab-ps", UiMode::Default).await;
    harness.wait_for("init", is_init).await;

    harness.manager.send_user("tab-ps", "perm-suggest", &[]).await.unwrap();
    let SessionEvent::PermissionRequest(request) = harness
        .wait_for("permission request", |e| matches!(e, SessionEvent::PermissionRequest(_)))
        .await
    else {
        unreachable!()
    };
    assert_eq!(request.agent_id.as_deref(), Some("agent-sub-1"));
    assert!(request.decision_reason.is_some());
    let suggestions = request.permission_suggestions.expect("permission suggestions present");

    harness
        .manager
        .respond_permission(
            "tab-ps",
            &request.request_id,
            Decision {
                behavior: "allow".into(),
                updated_input: None,
                updated_permissions: Some(suggestions.clone()),
                message: None,
                interrupt: false,
            },
            false,
        )
        .await
        .unwrap();

    let SessionEvent::Cli { value } = harness.wait_for("result", is_result).await else {
        unreachable!()
    };
    let out: Value = serde_json::from_str(value["result"].as_str().unwrap()).unwrap();
    assert_eq!(out["behavior"], "allow");
    assert_eq!(out["updatedPermissions"], suggestions);

    harness.manager.stop("tab-ps");
}

#[tokio::test(flavor = "multi_thread")]
async fn mid_turn_stdin_injection_replays_at_tool_boundary_without_interrupt() {
    let harness = Harness::new("native-inject");
    harness.start("tab-inj", UiMode::Default).await;
    harness.wait_for("init", is_init).await;

    harness.manager.send_user("tab-inj", "run the probe", &[]).await.unwrap();
    let SessionEvent::PermissionRequest(request) = harness
        .wait_for("permission request", |e| matches!(e, SessionEvent::PermissionRequest(_)))
        .await
    else {
        unreachable!()
    };

    // Write follow-up user message directly to stdin mid-turn (ZERO interrupt calls)
    harness
        .manager
        .send_user("tab-inj", "adjust output format", &[])
        .await
        .unwrap();

    harness
        .manager
        .respond_permission(
            "tab-inj",
            &request.request_id,
            Decision {
                behavior: "allow".into(),
                updated_input: None,
                updated_permissions: None,
                message: None,
                interrupt: false,
            },
            false,
        )
        .await
        .unwrap();

    let SessionEvent::Cli { value } = harness.wait_for("result", is_result).await else {
        unreachable!()
    };
    assert_eq!(value["is_error"], false);
    assert_eq!(value["terminal_reason"], "completed");
    assert_eq!(value["result"], "Mid-turn acknowledged: adjust output format");

    let values = harness.cli_values();
    let tool_res_idx = values
        .iter()
        .position(|v| {
            v["type"] == "user"
                && v["message"]["content"][0]["type"] == "tool_result"
                && v["message"]["content"][0]["content"] == "probe-ok\n"
        })
        .expect("tool_result emitted");
    let injected_replay_idx = values
        .iter()
        .position(|v| {
            v["type"] == "user"
                && v["isReplay"] == true
                && v["message"]["content"] == "adjust output format"
        })
        .expect("injected user replayed at tool boundary");
    let result_idx = values
        .iter()
        .position(|v| v["type"] == "result")
        .expect("result emitted");
    assert!(tool_res_idx < injected_replay_idx && injected_replay_idx < result_idx);

    harness.manager.stop("tab-inj");
}

#[tokio::test]
async fn background_commands_are_scoped_to_live_sessions() {
    let harness = Harness::new("background-commands");
    harness.start("a", UiMode::Default).await;
    harness.start("b", UiMode::Default).await;
    let manager = &harness.manager;
    let (log, stopped) = tokio::join!(
        manager.shell_task("a", "build", false),
        manager.shell_task("b", "server", true)
    );
    assert_eq!(log.unwrap()["output"], "build");
    assert_eq!(stopped.unwrap()["stopped"], "server");
    assert!(manager.shell_task("missing", "server", true).await.is_err());
    assert_eq!(manager.shell_task("b", "other", false).await.unwrap()["output"], "other");
    manager.stop_all();
}

#[tokio::test]
async fn fast_mode_passes_settings_flag_and_toggles_live_via_apply_flag_settings() {
    let harness = Harness::new("fast-mode");
    let env: HashMap<String, String> = [
        ("PATH", std::env::var("PATH").unwrap_or_default()),
        ("HOME", std::env::var("HOME").unwrap_or_default()),
        ("HTTP_PROXY", "http://127.0.0.1:17899".to_string()),
        ("HTTPS_PROXY", "http://127.0.0.1:17899".to_string()),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_string(), v))
    .collect();

    let args = StartArgs {
        tab_id: "tab-fast".into(),
        cwd: harness.cwd.clone(),
        model: Some("default".into()),
        effort: Some("high".into()),
        mode: UiMode::Default,
        resume_session_id: None,
        fork_session: false,
        no_session_persistence: true,
        disable_tools: false,
        allow_questions: false,
        forward_subagent_text: false,
        prompt_suggestions: false,
        disable_slash_commands: false,
        strict_mcp_config: false,
        session_name: None,
        pin_effort: true,
        fast_mode: Some(true),
    };
    harness.manager.start(args, &env, &mock_path()).await.expect("starts");
    harness.wait_for("init", is_init).await;

    harness.manager.send_user("tab-fast", "echo-flags", &[]).await.unwrap();
    let SessionEvent::Cli { value } = harness.wait_for("result", is_result).await else {
        unreachable!()
    };
    let echoed: Value = serde_json::from_str(value["result"].as_str().unwrap()).unwrap();
    let argv: Vec<&str> = echoed["argv"].as_array().unwrap().iter().filter_map(Value::as_str).collect();
    let settings_pos = argv.iter().position(|a| *a == "--settings").expect("--settings present");
    let settings_json: Value = serde_json::from_str(argv[settings_pos + 1]).unwrap();
    assert_eq!(settings_json["fastMode"], true);
    assert_eq!(settings_json["env"]["CLAUDE_CODE_EFFORT_LEVEL"], "high");

    assert_eq!(harness.manager.set_fast_mode("tab-fast", false).await.unwrap(), true);
    harness.manager.stop("tab-fast");
}
