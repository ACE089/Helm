use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use helm_lib::acp::{fork_session, plugin_quota, plugin_usage_history, list_sessions, probe, AcpConfigChoice, AcpManager, AcpStartArgs};
use helm_lib::harness::AcpLaunch;
use helm_lib::protocol::SessionEvent;
use helm_lib::session::{EventSink, SessionError};
use serde_json::Value;

struct Harness {
    manager: AcpManager,
    log: Arc<Mutex<Vec<SessionEvent>>>,
    launch: AcpLaunch,
}

impl Harness {
    fn new(extra: &[(&str, &str)]) -> Self {
        let log = Arc::new(Mutex::new(Vec::new()));
        let sink_log = log.clone();
        let sink: EventSink = Arc::new(move |_, event| sink_log.lock().unwrap().push(event));
        let mut env = HashMap::from([
            ("PATH".to_string(), std::env::var("PATH").unwrap_or_default()),
            ("HOME".to_string(), std::env::var("HOME").unwrap_or_default()),
        ]);
        env.extend(extra.iter().map(|(k, v)| ((*k).to_string(), (*v).to_string())));
        Self {
            manager: AcpManager::new(sink),
            log,
            launch: AcpLaunch {
                bin: Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/mock-acp-agent.mjs"),
                args: vec![],
                env,
            },
        }
    }

    async fn start(&self, resume: Option<&str>, initial_config: Vec<AcpConfigChoice>) {
        self.manager.start(AcpStartArgs {
            tab_id: "tab".into(),
            cwd: std::env::temp_dir(),
            resume_session_id: resume.map(str::to_string),
            resume_without_replay: false,
            dangerously_skip_permissions: false,
            initial_config,
        }, &self.launch).await.unwrap();
    }

    async fn wait<F>(&self, from: usize, label: &str, predicate: F) -> (usize, SessionEvent)
    where F: Fn(&SessionEvent) -> bool {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
        loop {
            if let Some(found) = self.log.lock().unwrap().iter().enumerate().skip(from)
                .find(|(_, event)| predicate(event)).map(|(i, event)| (i, event.clone())) {
                return found;
            }
            if tokio::time::Instant::now() >= deadline {
                panic!("timed out waiting for {label}; events: {:?}", self.log.lock().unwrap());
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    async fn ready(&self) -> (usize, SessionEvent) {
        self.wait(0, "ready", |e| matches!(e, SessionEvent::AcpReady { .. })).await
    }

    fn events(&self) -> Vec<SessionEvent> { self.log.lock().unwrap().clone() }

    async fn probe(&self) -> Result<Value, String> {
        probe(AcpLaunch {
            bin: self.launch.bin.clone(), args: self.launch.args.clone(), env: self.launch.env.clone(),
        }).await
    }
}

#[tokio::test]
async fn form_roundtrip_and_lifecycle() {
    let h = Harness::new(&[]);
    h.start(None, vec![]).await;
    h.ready().await;
    h.manager.prompt("tab", "form-ok", &[]).await.unwrap();
    let (i, event) = h.wait(0, "form", |e| matches!(e, SessionEvent::AcpQuestion { .. })).await;
    let SessionEvent::AcpQuestion { request_id, questions, .. } = event else { unreachable!() };
    assert!(questions.as_array().unwrap().iter().any(|f| f["id"] == "choice" && f["options"][0]["value"] == "wire"));
    assert!(h.manager.answer_form("tab", &request_id, serde_json::json!({"action":"accept","content":{"choice":"Visible label"}})).await.is_err());
    let response = serde_json::json!({"action":"accept","content":{"choice":"wire","values":["a,b","c"],"flag":false,"count":0}});
    h.manager.answer_form("tab", &request_id, response.clone()).await.unwrap();
    assert!(h.manager.answer_form("tab", &request_id, response).await.is_err());
    let (mut end, _) = h.wait(i, "form turn end", |e| matches!(e, SessionEvent::AcpTurnEnd { .. })).await;
    for text in ["form-wrong-session", "form-url"] {
        h.manager.prompt("tab", text, &[]).await.unwrap();
        (end, _) = h.wait(end + 1, "invalid form turn end", |e| matches!(e, SessionEvent::AcpTurnEnd { .. })).await;
    }
    h.manager.prompt("tab", "form-duplicate", &[]).await.unwrap();
    let (duplicate, event) = h.wait(end + 1, "duplicate form", |e| matches!(e, SessionEvent::AcpQuestion { .. })).await;
    let SessionEvent::AcpQuestion { request_id, .. } = event else { unreachable!() };
    h.wait(duplicate + 1, "duplicate rejected", |e| matches!(e, SessionEvent::AcpUpdate { update } if update["content"]["text"] == "duplicate rejected")).await;
    assert_eq!(h.events().iter().skip(duplicate + 1).filter(|e| matches!(e, SessionEvent::AcpQuestion { .. })).count(), 0);
    h.manager.answer_form("tab", &request_id, serde_json::json!({"action":"accept","content":{"choice":"wire","values":["a,b","c"],"flag":false,"count":0}})).await.unwrap();
    (end, _) = h.wait(duplicate + 1, "duplicate turn end", |e| matches!(e, SessionEvent::AcpTurnEnd { .. })).await;
    h.manager.prompt("tab", "form-wire-cancel", &[]).await.unwrap();
    let (wire, event) = h.wait(end + 1, "wire cancelled form", |e| matches!(e, SessionEvent::AcpQuestion { .. })).await;
    let SessionEvent::AcpQuestion { request_id, .. } = event else { unreachable!() };
    h.wait(wire + 1, "wire cancellation", |e| matches!(e, SessionEvent::PermissionCancelled { request_id: id } if id == &request_id)).await;
    (end, _) = h.wait(wire + 1, "wire cancellation end", |e| matches!(e, SessionEvent::AcpTurnEnd { .. })).await;
    assert!(h.manager.answer_form("tab", &request_id, serde_json::json!({"action":"cancel"})).await.is_err());
    h.manager.prompt("tab", "form-cancel", &[]).await.unwrap();
    let (i, event) = h.wait(end + 1, "cancel form", |e| matches!(e, SessionEvent::AcpQuestion { .. })).await;
    let SessionEvent::AcpQuestion { request_id, .. } = event else { unreachable!() };
    h.manager.cancel("tab").await.unwrap();
    h.wait(i, "cancel form event", |e| matches!(e, SessionEvent::PermissionCancelled { request_id: id } if id == &request_id)).await;
    assert!(h.manager.answer_form("tab", &request_id, serde_json::json!({"action":"cancel"})).await.is_err());
}

#[tokio::test]
async fn form_plugin_capability_and_utility() {
    let disabled = Harness::new(&[("HELM_HARNESS_PLUGIN_ID", "plugin.test")]);
    disabled.start(None, vec![]).await;
    disabled.ready().await;
    disabled.manager.prompt("tab", "form-disabled", &[]).await.unwrap();
    disabled.wait(0, "disabled end", |e| matches!(e, SessionEvent::AcpTurnEnd { .. })).await;
    assert!(!disabled.events().iter().any(|e| matches!(e, SessionEvent::AcpQuestion { .. })));
    let enabled = Harness::new(&[("HELM_HARNESS_PLUGIN_ID", "plugin.test"), ("HELM_PLUGIN_CAPABILITIES", "[\"chat.questions\"]")]);
    enabled.start(None, vec![]).await;
    enabled.ready().await;
    enabled.manager.prompt("tab", "form-ok", &[]).await.unwrap();
    let (_, event) = enabled.wait(0, "enabled form", |e| matches!(e, SessionEvent::AcpQuestion { .. })).await;
    let SessionEvent::AcpQuestion { request_id, .. } = event else { unreachable!() };
    enabled.manager.answer_form("tab", &request_id, serde_json::json!({"action":"accept","content":{"choice":"wire","values":["a,b","c"],"flag":false,"count":0}})).await.unwrap();
    enabled.wait(0, "enabled end", |e| matches!(e, SessionEvent::AcpTurnEnd { .. })).await;
    let utility = Harness::new(&[("MOCK_ACP_EXPECT_NO_FORMS", "1")]);
    list_sessions(&utility.launch, &std::env::temp_dir()).await.unwrap();
}

#[tokio::test]
async fn form_ids_do_not_survive_process_restart() {
    let h = Harness::new(&[]);
    h.start(None, vec![]).await;
    h.ready().await;
    h.manager.prompt("tab", "form-ok", &[]).await.unwrap();
    let (i, old) = h.wait(0, "old form", |e| matches!(e, SessionEvent::AcpQuestion { .. })).await;
    let SessionEvent::AcpQuestion { request_id: old, .. } = old else { unreachable!() };
    assert!(h.manager.stop_and_wait("tab", Duration::from_secs(5)).await);
    h.start(None, vec![]).await;
    let (ready, _) = h.wait(i + 1, "restart", |e| matches!(e, SessionEvent::AcpReady { .. })).await;
    h.manager.prompt("tab", "form-ok", &[]).await.unwrap();
    let (_, new) = h.wait(ready + 1, "new form", |e| matches!(e, SessionEvent::AcpQuestion { .. })).await;
    let SessionEvent::AcpQuestion { request_id: new, .. } = new else { unreachable!() };
    assert_ne!(old, new);
    assert!(h.manager.answer_form("tab", &old, serde_json::json!({"action":"cancel"})).await.is_err());
    h.manager.answer_form("tab", &new, serde_json::json!({"action":"accept","content":{"choice":"wire","values":["a,b","c"],"flag":false,"count":0}})).await.unwrap();
    h.wait(ready + 1, "new turn end", |e| matches!(e, SessionEvent::AcpTurnEnd { .. })).await;
}

#[tokio::test]
async fn fork_and_resume_without_replay() {
    let h = Harness::new(&[]);
    let fork = fork_session(&h.launch, &std::env::temp_dir(), "source-session", None).await.unwrap();
    assert!(fork.starts_with("fork-"));
    assert_ne!(fork, "source-session");
    h.manager.start(AcpStartArgs {
        tab_id: "tab".into(), cwd: std::env::temp_dir(), resume_session_id: Some(fork),
        resume_without_replay: true, dangerously_skip_permissions: false, initial_config: vec![],
    }, &h.launch).await.unwrap();
    let (ready_index, ready) = h.ready().await;
    assert!(matches!(ready, SessionEvent::AcpReady { loaded: false, .. }));
    assert!(!h.events()[..ready_index].iter().any(|e| matches!(e, SessionEvent::AcpUpdate { .. })));
    h.manager.prompt("tab", "hello", &[]).await.unwrap();
    h.wait(ready_index, "fork answer", |e| matches!(e, SessionEvent::AcpUpdate { update }
        if update["content"]["text"] == "fork-of:source-session")).await;
}

#[tokio::test]
async fn kimi_applies_native_options_and_closes_before_exit() {
    let marker = std::env::temp_dir().join(format!("helm-kimi-close-{}", std::process::id()));
    let h = Harness::new(&[
        ("MOCK_ACP_AGENT_NAME", "Kimi Code CLI"),
        ("MOCK_ACP_CLOSE_FILE", marker.to_str().unwrap()),
    ]);
    let choices = [("model", "mock-deep"), ("thinking", "low"), ("mode", "plan")];
    h.start(None, choices.iter().map(|(key, value)| AcpConfigChoice {
        config_id: key.to_string(), value: value.to_string(),
    }).collect()).await;
    let (_, SessionEvent::AcpReady { config_options, session_id, .. }) = h.ready().await else { unreachable!() };
    for (key, value) in choices { assert_eq!(option_value(&config_options, key), value); }
    assert!(h.manager.stop_and_wait("tab", Duration::from_secs(3)).await);
    let closed = std::fs::read_to_string(&marker).unwrap();
    std::fs::remove_file(marker).unwrap();
    assert_eq!(closed, session_id);
}

#[tokio::test]
async fn kimi_does_not_use_antigravity_prompt_handoffs() {
    let h = Harness::new(&[("MOCK_ACP_AGENT_NAME", "Kimi Code CLI"), ("MOCK_ACP_AGENT_VERSION", "2.3.1")]);
    h.start(None, vec![]).await;
    h.ready().await;
    h.manager.prompt("tab", "slow", &[]).await.unwrap();
    assert!(matches!(h.manager.steer("tab", "more", &[]).await, Err(SessionError::Refused(_))));
    h.manager.cancel("tab").await.unwrap();
    h.wait(0, "cancel", |e| matches!(e, SessionEvent::AcpTurnEnd { .. })).await;
}

#[tokio::test]
async fn native_catalogs_do_not_send_to_a_fallback_model() {
    for agent in ["Kimi Code CLI", "pi-acp", "OpenCode", "Antigravity ACP Server"] {
        let h = Harness::new(&[("MOCK_ACP_AGENT_NAME", agent)]);
        h.start(None, vec![AcpConfigChoice { config_id: "model".into(), value: "unavailable".into() }]).await;
        assert!(h.manager.prompt("tab", "hello", &[]).await.is_err());
        h.wait(0, "configuration error", |e| matches!(e, SessionEvent::AcpError { during, .. } if during == "start")).await;
        assert!(!h.events().iter().any(|e| matches!(e, SessionEvent::AcpReady { .. })));
    }
}

#[tokio::test]
async fn kimi_follows_cli_permissions_unless_explicitly_overridden() {
    for selected in [None, Some("default"), Some("auto"), Some("plan")] {
        let h = Harness::new(&[("MOCK_ACP_AGENT_NAME", "Kimi Code CLI"), ("MOCK_ACP_DEFAULT_MODE", "yolo")]);
        h.start(None, selected.into_iter().map(|value| AcpConfigChoice {
            config_id: "mode".into(), value: value.into(),
        }).collect()).await;
        let (_, SessionEvent::AcpReady { config_options, .. }) = h.ready().await else { unreachable!() };
        assert_eq!(option_value(&config_options, "mode"), selected.unwrap_or("yolo"));
    }
}

#[tokio::test]
async fn changing_agent_cannot_silently_replace_a_preselected_model() {
    let h = Harness::new(&[("MOCK_ACP_AGENT_NAME", "OpenCode"), ("MOCK_ACP_MODE_RESETS_MODEL", "1")]);
    h.start(None, vec![
        AcpConfigChoice { config_id: "model".into(), value: "mock-deep".into() },
        AcpConfigChoice { config_id: "mode".into(), value: "plan".into() },
    ]).await;
    assert!(h.manager.prompt("tab", "hello", &[]).await.is_err());
    h.wait(0, "configuration error", |e| matches!(e, SessionEvent::AcpError { during, .. } if during == "start")).await;
    assert!(!h.events().iter().any(|e| matches!(e, SessionEvent::AcpReady { .. })));
}

#[tokio::test]
async fn pi_steer_does_not_start_a_second_turn() {
    check_extension_steering(&[("MOCK_ACP_AGENT_NAME", "pi-acp")]).await;
}

#[tokio::test]
async fn kimi_steers_only_when_advertised() {
    check_extension_steering(&[("MOCK_ACP_AGENT_NAME", "Kimi Code CLI"), ("MOCK_ACP_STEERING", "1")]).await;
}

async fn check_extension_steering(env: &[(&str, &str)]) {
    let h = Harness::new(env);
    h.start(None, vec![]).await;
    h.ready().await;
    assert!(h.manager.steer("tab", "idle", &[]).await.is_err());
    h.manager.prompt("tab", "slow", &[]).await.unwrap();
    h.manager.steer("tab", "more", &[]).await.unwrap();
    assert!(!h.events().iter().any(|e| matches!(e, SessionEvent::AcpTurnEnd { .. })));
    h.manager.cancel("tab").await.unwrap();
    h.wait(0, "cancel", |e| matches!(e, SessionEvent::AcpTurnEnd { stop_reason, .. } if stop_reason == "cancelled")).await;
}

#[tokio::test]
async fn pi_side_load_keeps_history_in_agent_and_out_of_chat() {
    let h = Harness::new(&[("MOCK_ACP_AGENT_NAME", "pi-acp")]);
    h.manager.start(AcpStartArgs {
        tab_id: "btw:main:one".into(), cwd: std::env::temp_dir(), resume_session_id: Some("forked".into()),
        resume_without_replay: true, dangerously_skip_permissions: false, initial_config: vec![],
    }, &h.launch).await.unwrap();
    let (_, ready) = h.ready().await;
    assert!(matches!(ready, SessionEvent::AcpReady { loaded: false, .. }));
    h.wait(0, "loaded usage", |e| matches!(e, SessionEvent::AcpUpdate { update }
        if update["sessionUpdate"] == "usage_update")).await;
    assert!(!h.events().iter().any(|e| matches!(e, SessionEvent::AcpUpdate { update }
        if update["content"].is_object() || update["toolCallId"].is_string())));
    h.manager.stop_all();
}

#[tokio::test]
async fn fork_at_message_id_sends_jetbrains_air_fork_meta_and_checks_version() {
    let h = Harness::new(&[("MOCK_ACP_AGENT_NAME", "Antigravity ACP Server"), ("MOCK_ACP_AGENT_VERSION", "1.5.30")]);
    let fork = fork_session(&h.launch, &std::env::temp_dir(), "source-session", Some("step-5")).await.unwrap();
    assert!(fork.starts_with("fork-"));
    h.manager.start(AcpStartArgs {
        tab_id: "tab".into(), cwd: std::env::temp_dir(), resume_session_id: Some(fork),
        resume_without_replay: true, dangerously_skip_permissions: false, initial_config: vec![],
    }, &h.launch).await.unwrap();
    let (ready_index, _) = h.ready().await;
    h.manager.prompt("tab", "hello", &[]).await.unwrap();
    h.wait(ready_index, "per-turn fork answer", |e| matches!(e, SessionEvent::AcpUpdate { update }
        if update["content"]["text"] == "fork-of:source-session@step-5")).await;

    let bad = fork_session(&h.launch, &std::env::temp_dir(), "source-session", Some("bad-message-id")).await;
    assert!(matches!(bad, Err(SessionError::Io(message)) if message.contains("not a message of this agent")));

    let old_agy = Harness::new(&[("MOCK_ACP_AGENT_NAME", "Antigravity ACP Server"), ("MOCK_ACP_AGENT_VERSION", "1.5.27")]);
    let rejected = fork_session(&old_agy.launch, &std::env::temp_dir(), "source-session", Some("step-5")).await;
    assert!(matches!(rejected, Err(SessionError::Io(message)) if message.contains("1.5.28")));
    let tail_ok = fork_session(&old_agy.launch, &std::env::temp_dir(), "source-session", None).await.unwrap();
    assert!(tail_ok.starts_with("fork-"));
}

#[tokio::test]
async fn fork_returns_id_if_close_does_not_respond() {
    let h = Harness::new(&[("MOCK_ACP_CLOSE_NO_RESPONSE", "1")]);
    let fork = fork_session(&h.launch, &std::env::temp_dir(), "source-session", None).await.unwrap();
    assert!(fork.starts_with("fork-"));
}

#[tokio::test]
async fn fork_process_has_exited_before_id_is_returned() {
    let path = std::env::temp_dir().join(format!("helm-acp-fork-{}-{}.pid", std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
    let h = Harness::new(&[("MOCK_ACP_PID_FILE", path.to_str().unwrap())]);
    let fork = fork_session(&h.launch, &std::env::temp_dir(), "source-session", None).await.unwrap();
    let pid = std::fs::read_to_string(&path).unwrap();
    std::fs::remove_file(path).unwrap();
    assert!(fork.starts_with("fork-"));
    assert!(!std::process::Command::new("/bin/kill").args(["-0", &pid])
        .stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).status().unwrap().success());
}

#[tokio::test]
async fn stop_and_wait_returns_after_process_exit() {
    let h = Harness::new(&[("MOCK_ACP_REPORT_PID", "1"), ("MOCK_ACP_DELAY_TERM", "1")]);
    h.start(None, vec![]).await;
    let (_, SessionEvent::AcpUpdate { update }) = h.wait(0, "pid", |e| has_update(e, "mock_pid")).await else { unreachable!() };
    let pid = update["pid"].as_u64().unwrap().to_string();
    assert!(!h.manager.stop_and_wait("tab", Duration::ZERO).await);
    assert!(h.manager.stop_and_wait("tab", Duration::from_secs(3)).await);
    assert!(!std::process::Command::new("/bin/kill").args(["-0", &pid])
        .stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).status().unwrap().success());
    assert!(h.manager.stop_and_wait("missing", Duration::from_secs(3)).await);
}

impl Drop for Harness {
    fn drop(&mut self) { self.manager.stop("tab"); }
}

fn has_update(event: &SessionEvent, kind: &str) -> bool {
    matches!(event, SessionEvent::AcpUpdate { update } if update["sessionUpdate"] == kind)
}

fn option_value(options: &Value, id: &str) -> String {
    options.as_array().unwrap().iter().find(|v| v["id"] == id).unwrap()["currentValue"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn antigravity_steering_keeps_the_turn_open_through_prompt_handoffs() {
    let h = Harness::new(&[("MOCK_ACP_AGENT_VERSION", "1.5.30")]);
    h.start(None, vec![]).await;
    h.ready().await;
    assert!(h.manager.steer("tab", "too early", &[]).await.is_err());
    h.manager.prompt("tab", "slow", &[]).await.unwrap();
    h.wait(0, "slow prompt", |e| matches!(e, SessionEvent::AcpUpdate { update }
        if update["content"]["text"] == "waiting")).await;
    assert!(h.manager.steer("tab", "fail", &[]).await.is_err());
    let held = h.manager.steer("tab", "steer-hold", &[]);
    let continued = async {
        h.wait(0, "steer handoff", |e| matches!(e, SessionEvent::AcpUpdate { update }
            if update["content"]["text"] == "steer-hold")).await;
        assert!(h.manager.prompt("tab", "queued", &[]).await.is_err());
        assert!(!h.events().iter().any(|e| matches!(e, SessionEvent::AcpTurnEnd { .. } | SessionEvent::AcpError { .. })));
        let image = helm_lib::protocol::ImageInput { media_type: "image/png".into(), data: "YQ==".into(), label: None };
        h.manager.steer("tab", "steer-finish", &[image]).await.unwrap();
    };
    let (held, ()) = tokio::join!(held, continued);
    held.unwrap();
    h.wait(0, "final turn end", |e| matches!(e, SessionEvent::AcpTurnEnd { .. })).await;
    assert_eq!(h.events().iter().filter(|e| matches!(e, SessionEvent::AcpTurnEnd { .. })).count(), 1);
    assert!(h.manager.steer("tab", "too late", &[]).await.is_err());
}

#[tokio::test]
async fn antigravity_side_chat_supports_mid_turn_steering() {
    let h = Harness::new(&[("MOCK_ACP_AGENT_VERSION", "1.5.30")]);
    h.manager.start(AcpStartArgs {
        tab_id: "btw:main:side".into(),
        cwd: std::env::temp_dir(),
        resume_session_id: None,
        resume_without_replay: false,
        dangerously_skip_permissions: false,
        initial_config: vec![],
    }, &h.launch).await.unwrap();
    h.ready().await;
    h.manager.prompt("btw:main:side", "slow", &[]).await.unwrap();
    h.wait(0, "slow side prompt", |e| matches!(e, SessionEvent::AcpUpdate { update }
        if update["content"]["text"] == "waiting")).await;
    let image = helm_lib::protocol::ImageInput { media_type: "image/png".into(), data: "YQ==".into(), label: None };
    h.manager.steer("btw:main:side", "steer-finish", &[image]).await.unwrap();
    h.wait(0, "side turn end", |e| matches!(e, SessionEvent::AcpTurnEnd { .. })).await;
    assert_eq!(h.events().iter().filter(|e| matches!(e, SessionEvent::AcpTurnEnd { .. })).count(), 1);
    h.manager.stop("btw:main:side");
}

#[tokio::test]
async fn new_session_and_default_prompt() {
    let h = Harness::new(&[]);
    h.start(None, vec![]).await;
    let (_, SessionEvent::AcpReady { loaded, config_options, supports_images, .. }) = h.ready().await else { unreachable!() };
    assert!(!loaded);
    assert_eq!(config_options.as_array().unwrap().len(), 3);
    assert!(supports_images);
    h.manager.prompt("tab", "hello", &[]).await.unwrap();
    let (_, event) = h.wait(0, "turn end", |e| matches!(e, SessionEvent::AcpTurnEnd { .. })).await;
    assert!(matches!(event, SessionEvent::AcpTurnEnd { stop_reason, usage: Some(_) } if stop_reason == "end_turn"));
    let kinds: Vec<_> = h.events().into_iter().filter_map(|e| match e {
        SessionEvent::AcpUpdate { update } => update["sessionUpdate"].as_str().map(str::to_string),
        _ => None,
    }).collect();
    assert_eq!(kinds, ["agent_thought_chunk", "agent_message_chunk", "agent_message_chunk", "usage_update"]);
}

#[tokio::test]
async fn edit_permission_allow_deny_and_unknown() {
    let h = Harness::new(&[]);
    h.start(None, vec![]).await;
    h.ready().await;
    assert!(matches!(h.manager.respond_permission("tab", "bad", Some("allow")).await, Err(SessionError::UnknownRequest(_))));
    for (option, expected) in [("allow", "completed"), ("deny", "failed")] {
        let start = h.events().len();
        h.manager.prompt("tab", "edit", &[]).await.unwrap();
        let (perm_index, SessionEvent::AcpPermission { request_id, .. }) = h.wait(start, "permission", |e| matches!(e, SessionEvent::AcpPermission { .. })).await else { unreachable!() };
        let events = h.events();
        assert!(events[start..perm_index].iter().any(|e| matches!(e, SessionEvent::AcpUpdate { update } if update["sessionUpdate"] == "tool_call_update" && update["status"] == "pending")));
        h.manager.respond_permission("tab", &request_id, Some(option)).await.unwrap();
        h.wait(perm_index, expected, |e| matches!(e, SessionEvent::AcpUpdate { update } if update["status"] == expected)).await;
        h.wait(perm_index, "turn end", |e| matches!(e, SessionEvent::AcpTurnEnd { .. })).await;
    }
}

#[tokio::test]
async fn cancel_slow_and_pending_permission() {
    let h = Harness::new(&[]);
    h.start(None, vec![]).await;
    h.ready().await;
    h.manager.prompt("tab", "slow", &[]).await.unwrap();
    h.wait(0, "slow update", |e| has_update(e, "agent_message_chunk")).await;
    h.manager.cancel("tab").await.unwrap();
    h.wait(0, "cancelled", |e| matches!(e, SessionEvent::AcpTurnEnd { stop_reason, .. } if stop_reason == "cancelled")).await;
    let start = h.events().len();
    h.manager.prompt("tab", "edit", &[]).await.unwrap();
    let (_, SessionEvent::AcpPermission { request_id, .. }) = h.wait(start, "permission", |e| matches!(e, SessionEvent::AcpPermission { .. })).await else { unreachable!() };
    h.manager.cancel("tab").await.unwrap();
    h.wait(start, "permission cancelled", |e| matches!(e, SessionEvent::PermissionCancelled { request_id: id } if id == &request_id)).await;
    h.wait(start, "cancelled turn", |e| matches!(e, SessionEvent::AcpTurnEnd { stop_reason, .. } if stop_reason == "cancelled")).await;
}

#[tokio::test]
async fn resume_replay_precedes_ready() {
    let h = Harness::new(&[]);
    h.start(Some("saved-id"), vec![]).await;
    let (ready, event) = h.ready().await;
    assert!(matches!(event, SessionEvent::AcpReady { loaded: true, session_id, .. } if session_id == "saved-id"));
    let updates: Vec<_> = h.events()[..ready].iter().filter_map(|e| match e {
        SessionEvent::AcpUpdate { update } => update["sessionUpdate"].as_str().map(str::to_string),
        _ => None,
    }).collect();
    assert_eq!(&updates[..4], ["user_message_chunk", "agent_thought_chunk", "agent_message_chunk", "tool_call"]);
}

#[tokio::test]
async fn initial_config_ignores_unknown_extension_fields() {
    let h = Harness::new(&[]);
    let choices = [("model", "mock-deep"), ("mode", "plan"), ("bogus", "x")]
        .into_iter().map(|(id, value)| AcpConfigChoice { config_id: id.into(), value: value.into() }).collect();
    h.start(None, choices).await;
    let (_, SessionEvent::AcpReady { config_options, .. }) = h.ready().await else { unreachable!() };
    assert_eq!(option_value(&config_options, "model"), "mock-deep");
    assert_eq!(option_value(&config_options, "mode"), "plan");
    assert!(!h.events().iter().any(|e| matches!(e, SessionEvent::AcpError { .. })));
}

#[tokio::test]
async fn legacy_config_is_synthesized_and_uses_set_mode() {
    let h = Harness::new(&[("MOCK_ACP_LEGACY", "1")]);
    h.start(None, vec![]).await;
    let (_, SessionEvent::AcpReady { config_options, .. }) = h.ready().await else { unreachable!() };
    assert_eq!(config_options.as_array().unwrap().len(), 2);
    assert_eq!(option_value(&config_options, "model"), "mock-fast");
    h.manager.set_config("tab", "mode", "plan").await.unwrap();
    let (_, SessionEvent::AcpConfig { config_options }) = h.wait(0, "config", |e| matches!(e, SessionEvent::AcpConfig { .. })).await else { unreachable!() };
    assert_eq!(option_value(&config_options, "mode"), "plan");
}

#[tokio::test]
async fn real_config_is_returned_from_set_option() {
    let h = Harness::new(&[]);
    h.start(None, vec![]).await;
    h.ready().await;
    h.manager.set_config("tab", "thought_level", "low").await.unwrap();
    let (_, SessionEvent::AcpConfig { config_options }) = h.wait(0, "config", |e| matches!(e, SessionEvent::AcpConfig { .. })).await else { unreachable!() };
    assert_eq!(option_value(&config_options, "thought_level"), "low");
}

#[tokio::test]
async fn auth_failure_emits_error_then_exit() {
    let h = Harness::new(&[("MOCK_ACP_AUTH", "required")]);
    h.start(None, vec![]).await;
    let (error, event) = h.wait(0, "auth error", |e| matches!(e, SessionEvent::AcpError { .. })).await;
    assert!(matches!(event, SessionEvent::AcpError { during, code: Some(-32000), auth_required: true, .. } if during == "start"));
    h.wait(error + 1, "exit", |e| matches!(e, SessionEvent::Exit { .. })).await;
}

#[tokio::test]
async fn failed_prompt_does_not_block_next_prompt() {
    let h = Harness::new(&[]);
    h.start(None, vec![]).await;
    h.ready().await;
    h.manager.prompt("tab", "fail", &[]).await.unwrap();
    let (_, event) = h.wait(0, "prompt failure", |e| matches!(e, SessionEvent::AcpError { during, .. } if during == "prompt")).await;
    assert!(matches!(event, SessionEvent::AcpError { message, code: Some(-32603), .. } if message == "mock failure"));
    h.manager.prompt("tab", "hello", &[]).await.unwrap();
    h.wait(0, "turn end", |e| matches!(e, SessionEvent::AcpTurnEnd { stop_reason, .. } if stop_reason == "end_turn")).await;
}

#[tokio::test]
async fn concurrent_prompts_are_refused() {
    let h = Harness::new(&[]);
    h.start(None, vec![]).await;
    h.ready().await;
    h.manager.prompt("tab", "slow", &[]).await.unwrap();
    assert!(matches!(h.manager.prompt("tab", "second", &[]).await, Err(SessionError::Refused(_))));
    h.wait(0, "slow update", |e| has_update(e, "agent_message_chunk")).await;
    h.manager.cancel("tab").await.unwrap();
}

#[tokio::test]
async fn immediate_cancel_follows_prompt_on_the_wire() {
    let h = Harness::new(&[]);
    h.start(None, vec![]).await;
    h.ready().await;
    h.manager.prompt("tab", "slow", &[]).await.unwrap();
    h.manager.cancel("tab").await.unwrap();
    h.wait(0, "cancelled", |e| matches!(e, SessionEvent::AcpTurnEnd { stop_reason, .. } if stop_reason == "cancelled")).await;
}

#[tokio::test]
async fn agent_filesystem_request_is_rejected() {
    let h = Harness::new(&[]);
    h.start(None, vec![]).await;
    h.ready().await;
    h.manager.prompt("tab", "fsread", &[]).await.unwrap();
    h.wait(0, "fs error", |e| matches!(e, SessionEvent::AcpUpdate { update } if update.pointer("/content/text").and_then(Value::as_str) == Some("fs-error:-32601"))).await;
}

#[tokio::test]
async fn proxy_is_not_required_or_injected() {
    let h = Harness::new(&[]);
    h.start(None, vec![]).await;
    let (_, SessionEvent::Stderr { line }) = h.wait(0, "env", |e| matches!(e, SessionEvent::Stderr { line } if line.starts_with("env:"))).await else { unreachable!() };
    let names: Vec<_> = line["env:".len()..].split(',').collect();
    assert!(!names.contains(&"HTTP_PROXY"));
    assert!(!names.contains(&"HTTPS_PROXY"));
    h.ready().await;
}

#[tokio::test]
async fn list_sessions_follows_cursor() {
    let h = Harness::new(&[]);
    let sessions = list_sessions(&h.launch, &PathBuf::from(std::env::temp_dir())).await.unwrap();
    assert_eq!(sessions.iter().map(|s| s.session_id.as_str()).collect::<Vec<_>>(), ["s1", "s2", "s3"]);
    assert_eq!(sessions[2].cwd, "/three");
}

#[tokio::test]
async fn immediate_prompt_waits_for_ready_and_fails_if_startup_fails() {
    let h = Harness::new(&[("MOCK_ACP_START_DELAY_MS", "300")]);
    h.start(None, vec![]).await;
    h.manager.prompt("tab", "hello", &[]).await.unwrap();
    let (ready, _) = h.ready().await;
    let (update, _) = h.wait(0, "first prompt update", |e| has_update(e, "agent_thought_chunk")).await;
    assert!(ready < update);
    h.wait(update, "turn end", |e| matches!(e, SessionEvent::AcpTurnEnd { .. })).await;

    let failed = Harness::new(&[("MOCK_ACP_AUTH", "required")]);
    failed.start(None, vec![]).await;
    assert!(matches!(failed.manager.prompt("tab", "hello", &[]).await, Err(SessionError::NotRunning)));
}

#[tokio::test]
async fn startup_rejects_config_and_cancel_and_host_stop_suppresses_events() {
    let h = Harness::new(&[("MOCK_ACP_START_DELAY_MS", "300")]);
    h.start(None, vec![]).await;
    assert!(matches!(h.manager.set_config("tab", "mode", "plan").await, Err(SessionError::NotRunning)));
    assert!(matches!(h.manager.cancel("tab").await, Err(SessionError::NotRunning)));
    // A prompt already waiting on startup must fail before writing when the host stops it.
    let prompt = h.manager.prompt("tab", "hello", &[]);
    tokio::pin!(prompt);
    assert!(tokio::time::timeout(Duration::from_millis(10), &mut prompt).await.is_err());
    h.manager.stop("tab");
    assert!(matches!(tokio::time::timeout(Duration::from_secs(1), prompt).await, Ok(Err(SessionError::NotRunning))));
    let count = h.events().len();
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(h.events().len(), count);
    assert!(matches!(h.manager.prompt("tab", "hello", &[]).await, Err(SessionError::NotRunning)));
}


fn plugin_harness(extra: &[(&str, &str)]) -> Harness {
    let mut harness = Harness::new(extra);
    harness.launch.env.extend([
        ("HELM_HARNESS_PLUGIN_ID".into(), "plugin.mock".into()),
        ("HELM_PLUGIN_ROOT".into(), std::env::temp_dir().canonicalize().unwrap().display().to_string()),
        ("HELM_PLUGIN_CAPABILITIES".into(), r#"["session.list","session.fork","session.forkAt","session.resume"]"#.into()),
    ]);
    harness
}

#[tokio::test]
async fn external_plugin_probe_checks_protocol_and_bounds_the_response() {
    let valid = plugin_harness(&[("MOCK_ACP_ONLY_PROBE", "1")]);
    let init = valid.probe().await.unwrap();
    assert_eq!(init["protocolVersion"], 1);

    let incompatible = plugin_harness(&[("MOCK_ACP_PROTOCOL", "2")]);
    let error = incompatible.probe().await.unwrap_err();
    assert!(error.starts_with("ACP 协议"), "{error}");

    let oversized = plugin_harness(&[("MOCK_ACP_INIT_OVERSIZE", "1")]);
    let error = oversized.probe().await.unwrap_err();
    assert!(error.contains("长度限制"), "{error}");
}

#[tokio::test]
async fn external_plugin_plan_requires_manifest_and_handshake() {
    for (declared, advertised) in [(true, "1"), (true, "0"), (false, "1")] {
        let mut h = plugin_harness(&[("MOCK_ACP_PLAN", advertised)]);
        if declared {
            h.launch.env.insert("HELM_PLUGIN_CAPABILITIES".into(), r#"["chat.plan"]"#.into());
        }
        h.start(None, vec![]).await;
        let (ready, _) = h.ready().await;
        h.manager.prompt("tab", "plan", &[]).await.unwrap();
        h.wait(ready, "turn end", |e| matches!(e, SessionEvent::AcpTurnEnd { .. })).await;
        let plans = h.events().into_iter().filter_map(|e| match e {
            SessionEvent::AcpUpdate { update } if update["sessionUpdate"] == "plan" => Some(update),
            _ => None,
        }).collect::<Vec<_>>();
        if declared && advertised == "1" {
            assert_eq!(plans, vec![serde_json::json!({"sessionUpdate":"plan","entries":[
                {"content":"Build","status":"in_progress"}
            ]})]);
        } else {
            assert!(plans.is_empty());
        }
        h.manager.stop_all();
    }
}

#[tokio::test]
async fn external_plugin_usage_requires_manifest_and_handshake() {
    for (declared, advertised) in [(true, "1"), (true, "0"), (false, "1")] {
        let mut h = plugin_harness(&[("MOCK_ACP_USAGE", advertised)]);
        if declared {
            h.launch.env.insert("HELM_PLUGIN_CAPABILITIES".into(), r#"["chat.usage","usage.history","quota"]"#.into());
        }
        let allowed = declared && advertised == "1";
        h.start(None, vec![]).await;
        let (ready, _) = h.ready().await;
        h.manager.prompt("tab", "usage", &[]).await.unwrap();
        h.wait(ready, "turn end", |e| matches!(e, SessionEvent::AcpTurnEnd { .. })).await;
        let usage = h.events().into_iter().find_map(|e| match e {
            SessionEvent::AcpTurnEnd { usage, .. } => usage,
            _ => None,
        }).unwrap();
        if allowed {
            assert_eq!(usage["helmTurnTokens"], 42);
        } else {
            assert!(usage.get("helmTurnTokens").is_none(), "{usage}");
        }
        h.manager.stop_all();

        let history = plugin_usage_history(&h.launch, 1_000, 2_000).await;
        if allowed {
            assert_eq!(history.unwrap()["rows"][0]["tokens"], 42);
        } else {
            assert!(history.is_err());
        }

        let quota = plugin_quota(&h.launch).await;
        if allowed {
            assert_eq!(quota.unwrap()["groups"][0]["buckets"][0]["remainingFraction"], 0.4);
        } else {
            assert!(quota.is_err());
        }
    }
}

#[tokio::test]
async fn external_plugin_probes_and_runs_without_builtin_driver_privileges() {
    let mut h = plugin_harness(&[]);
    // A plugin's argv and agentInfo do not select native driver features.
    h.launch.args.push("app-server".into());
    h.start(None, vec![]).await;
    let (ready_index, ready) = h.ready().await;
    assert!(matches!(ready, SessionEvent::AcpReady { config_options, .. }
        if config_options.as_array().unwrap().len() == 3));
    assert!(h.manager.steer("tab", "unsupported", &[]).await.is_err());

    h.manager.prompt("tab", "malformed", &[]).await.unwrap();
    h.wait(ready_index, "turn end", |event| matches!(event, SessionEvent::AcpTurnEnd { .. })).await;
    let events = h.events();
    assert!(events.iter().any(|event| matches!(event, SessionEvent::AcpUpdate { update }
        if update["content"]["text"] == "safe response")));
    assert!(!events.iter().any(|event| matches!(event, SessionEvent::AcpPermission { .. })));
    assert!(!events.iter().any(|event| matches!(event, SessionEvent::AcpUpdate { update }
        if update["content"]["text"] == "wrong tab" || update["sessionUpdate"] == "codex_turn")));
    assert!(events.iter().any(|event| matches!(event, SessionEvent::AcpUpdate { update }
        if update["sessionUpdate"] == "config_option_update" &&
            update["configOptions"].as_array().unwrap().len() == 3)));
    h.manager.stop_all();
}

#[tokio::test]
async fn external_plugin_lists_forks_and_loads_without_replay() {
    let h = plugin_harness(&[]);
    let cwd = std::env::temp_dir();
    assert_eq!(list_sessions(&h.launch, &cwd).await.unwrap().len(), 3);
    let id = fork_session(&h.launch, &cwd, "source-session", Some("message-5")).await.unwrap();
    assert_ne!(id, "source-session");
    h.manager.start(AcpStartArgs {
        tab_id: "tab".into(), cwd: cwd.clone(), resume_session_id: Some(id.clone()),
        resume_without_replay: true, dangerously_skip_permissions: false, initial_config: vec![],
    }, &h.launch).await.unwrap();
    let (ready_index, ready) = h.ready().await;
    assert!(matches!(ready, SessionEvent::AcpReady { session_id, loaded: false, .. } if session_id == id));
    assert!(!h.events()[..ready_index].iter().any(|event| matches!(event,
        SessionEvent::AcpUpdate { update } if update["content"].is_object() || update["toolCallId"].is_string())));
    h.manager.stop_all();

    let invalid = plugin_harness(&[("MOCK_ACP_SAME_FORK", "1")]);
    assert!(fork_session(&invalid.launch, &cwd, "source-session", None).await.is_err());
}

#[cfg(unix)]
#[tokio::test]
async fn external_plugin_crash_closes_descendant_pipes() {
    let marker = std::env::temp_dir().join(format!("helm-acp-child-{}", std::process::id()));
    let h = plugin_harness(&[("MOCK_ACP_DESCENDANT_MARKER", marker.to_str().unwrap())]);
    h.start(None, vec![]).await;
    let (ready, _) = h.ready().await;
    h.manager.prompt("tab", "crash", &[]).await.unwrap();
    h.wait(ready, "plugin exit", |event| matches!(event, SessionEvent::Exit { .. })).await;
    tokio::time::sleep(Duration::from_millis(900)).await;
    let survived = marker.exists();
    if survived { let _ = std::fs::remove_file(marker); }
    assert!(!survived, "plugin subprocess remained alive after parent exit");
}


#[tokio::test]
async fn external_example_creates_session_and_streams_prompt_response() {
    let mut h = plugin_harness(&[]);
    let entry = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../examples/harness-plugins/adapter-echo/adapter.mjs").canonicalize().unwrap();
    h.launch.bin = helm_lib::harness::find_in_path("node", &h.launch.env["PATH"]).unwrap();
    h.launch.args = vec![entry.to_string_lossy().into_owned()];

    let init = h.probe().await.unwrap();
    assert_eq!(init["agentInfo"]["name"], "helm-echo-example");
    h.start(None, vec![]).await;
    let (ready, _) = h.ready().await;
    h.manager.prompt("tab", "hello plugin", &[]).await.unwrap();
    let (end, _) = h.wait(ready, "turn end", |event| matches!(event, SessionEvent::AcpTurnEnd { .. })).await;
    let response: String = h.events()[ready..end].iter().filter_map(|event| match event {
        SessionEvent::AcpUpdate { update } if update["sessionUpdate"] == "agent_message_chunk" => {
            update["content"]["text"].as_str()
        }
        _ => None,
    }).collect();
    assert_eq!(response, "Echo · hello plugin");
    assert!(h.manager.stop_and_wait("tab", Duration::from_secs(2)).await);
}

#[tokio::test]
async fn external_plugin_start_failure_clears_the_tab_process() {
    let h = plugin_harness(&[("MOCK_ACP_NEW_ERROR", "1")]);
    h.start(None, vec![]).await;
    let (error_index, _) = h.wait(0, "start failure", |event| matches!(event,
        SessionEvent::AcpError { during, message, .. } if during == "start" && message == "mock session failure")).await;
    h.wait(error_index, "failed plugin exit", |event| matches!(event, SessionEvent::Exit { .. })).await;
    assert!(h.manager.prompt("tab", "unreachable", &[]).await.is_err());

    let mut args = AcpStartArgs {
        tab_id: "router:reserved".into(), cwd: std::env::temp_dir(),
        resume_session_id: None, resume_without_replay: false,
        dangerously_skip_permissions: false, initial_config: vec![],
    };
    assert!(h.manager.start(args.clone(), &h.launch).await.is_err());
    args.tab_id = "tab".into();
    args.dangerously_skip_permissions = true;
    assert!(h.manager.start(args, &h.launch).await.is_err());
}

#[tokio::test]
async fn antigravity_usage_fast_path_reuses_idle_session_silently() {
    let h = Harness::new(&[("MOCK_ACP_ADVERTISE_USAGE", "1")]);
    h.start(None, vec![]).await;
    h.ready().await;
    let (cmd_index, _) = h.wait(0, "usage command advertised", |e| has_update(e, "available_commands_update")).await;

    let usage = h.manager.query_antigravity_usage().await
        .expect("should hit ACP fast path")
        .expect("should parse usage report");
    assert_eq!(usage.groups.len(), 2);
    assert_eq!(usage.groups[0].name, "Antigravity Pro");
    assert_eq!(usage.groups[0].buckets.len(), 2);
    assert!((usage.groups[0].buckets[0].remaining_fraction - 0.82).abs() < 1e-6);
    assert_eq!(usage.groups[0].buckets[0].reset_time.as_deref(), Some("2026-12-20T08:00:00"));
    assert_eq!(usage.groups[1].buckets[0].reset_time, None);

    // Silent probe must not leak agent_message_chunk or AcpTurnEnd to the tab.
    let events = h.events();
    let leaked: Vec<_> = events[cmd_index + 1..].iter().filter(|e| match e {
        SessionEvent::AcpTurnEnd { .. } => true,
        SessionEvent::AcpUpdate { update } => matches!(
            update["sessionUpdate"].as_str(),
            Some("agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk")
        ),
        _ => false,
    }).collect();
    assert!(leaked.is_empty(), "silent usage probe leaked events: {leaked:?}");

    // Busy session is skipped so caller falls back to CLI.
    h.manager.prompt("tab", "slow", &[]).await.unwrap();
    h.wait(cmd_index, "slow update", |e| has_update(e, "agent_message_chunk")).await;
    assert!(h.manager.query_antigravity_usage().await.is_none());
    h.manager.cancel("tab").await.unwrap();
    h.wait(cmd_index, "cancelled", |e| matches!(e, SessionEvent::AcpTurnEnd { stop_reason, .. } if stop_reason == "cancelled")).await;
    h.manager.stop_all();
}

#[tokio::test]
async fn antigravity_usage_fast_path_respects_advertised_command_and_errors() {
    // Older CLI without advertised /usage command -> None (CLI fallback).
    let legacy = Harness::new(&[]);
    legacy.start(None, vec![]).await;
    legacy.ready().await;
    assert!(legacy.manager.query_antigravity_usage().await.is_none());
    legacy.manager.stop_all();

    // Explicit reported quota error -> Some(Err(...)).
    let unavailable = Harness::new(&[
        ("MOCK_ACP_ADVERTISE_USAGE", "1"),
        ("MOCK_ACP_USAGE_REPORT", "No account quota summary is available for this account."),
    ]);
    unavailable.start(None, vec![]).await;
    unavailable.ready().await;
    unavailable.wait(0, "usage command advertised", |e| has_update(e, "available_commands_update")).await;
    let err = unavailable.manager.query_antigravity_usage().await
        .expect("should return explicit reported error")
        .expect_err("should be Err");
    assert!(err.contains("No account quota summary"), "unexpected error: {err}");
    unavailable.manager.stop_all();

    // Unrecognized reply -> None (CLI fallback).
    let unrecognized = Harness::new(&[
        ("MOCK_ACP_ADVERTISE_USAGE", "1"),
        ("MOCK_ACP_USAGE_REPORT", "unexpected plain text without quota section"),
    ]);
    unrecognized.start(None, vec![]).await;
    unrecognized.ready().await;
    unrecognized.wait(0, "usage command advertised", |e| has_update(e, "available_commands_update")).await;
    assert!(unrecognized.manager.query_antigravity_usage().await.is_none());
    unrecognized.manager.stop_all();
}

#[tokio::test]
async fn antigravity_commit_message_applies_options_handles_tools_and_deletes_session() {
    let tag = format!("{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos());
    let home = std::env::temp_dir().join(format!("helm-agy-commit-home-{tag}"));
    let agy_dir = home.join(".gemini/antigravity-cli");
    std::fs::create_dir_all(&agy_dir).unwrap();
    let db_path = agy_dir.join("conversation_summaries.db");
    let sid = "deadbeef-1234-5678-9abc-def012345678";
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE conversation_summaries (
                 conversation_id TEXT PRIMARY KEY,
                 status TEXT NOT NULL DEFAULT '',
                 not_fully_idle INTEGER NOT NULL DEFAULT 0,
                 has_waiting_steps INTEGER NOT NULL DEFAULT 0,
                 killed INTEGER NOT NULL DEFAULT 0
             );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, 'CASCADE_RUN_STATUS_RUNNING', 1, 0, 0)",
            [sid],
        )
        .unwrap();
    }

    let close_file = std::env::temp_dir().join(format!("helm-agy-commit-close-{tag}"));
    let term_file = std::env::temp_dir().join(format!("helm-agy-commit-term-{tag}"));
    let delete_file = std::env::temp_dir().join(format!("helm-agy-commit-del-{tag}"));
    let warnings = Arc::new(Mutex::new(Vec::<String>::new()));
    let warn_sink = warnings.clone();
    let h = Harness::new(&[
        ("HOME", home.to_str().unwrap()),
        ("MOCK_ACP_SESSION_ID", sid),
        ("MOCK_ACP_DEFAULT_MODE", "plan"),
        ("MOCK_ACP_CLOSE_FILE", close_file.to_str().unwrap()),
        ("MOCK_ACP_TERM_FILE", term_file.to_str().unwrap()),
        ("MOCK_ACP_DELETE_FILE", delete_file.to_str().unwrap()),
    ]);

    let out = h.manager.commit_job("agy-req-1".into()).unwrap()
        .generate_antigravity(
            &h.launch,
            &std::env::temp_dir(),
            "commit-tools",
            Some("mock-deep"),
            Some("low"),
            Some(Arc::new(move |msg| warn_sink.lock().unwrap().push(msg))),
        )
        .await
        .unwrap();

    assert!(out.contains("feat(acp): model=mock-deep effort=low mode=default"), "unexpected output: {out}");
    // Cleanup runs asynchronously after returning the draft, keeping the session hidden and
    // waiting for `conversation_summaries.db` to leave RUNNING before closing/stopping ACP.
    assert!(h.manager.is_commit_session(sid));
    tokio::time::sleep(Duration::from_millis(160)).await;
    assert!(!close_file.exists(), "session/close ran before summary settled to IDLE");

    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute(
            "UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE', not_fully_idle = 0 WHERE conversation_id = ?1",
            [sid],
        )
        .unwrap();
    }

    h.manager.wait_commit_cleanups().await;
    assert!(!h.manager.is_commit_session(sid));
    assert_eq!(std::fs::read_to_string(&close_file).unwrap().trim(), sid);
    assert_eq!(std::fs::read_to_string(&term_file).unwrap().trim(), "graceful");
    assert_eq!(std::fs::read_to_string(&delete_file).unwrap().trim(), sid);
    assert!(warnings.lock().unwrap().is_empty(), "unexpected warnings: {:?}", warnings.lock().unwrap());

    let _ = std::fs::remove_dir_all(&home);
    let _ = std::fs::remove_file(&close_file);
    let _ = std::fs::remove_file(&term_file);
    let _ = std::fs::remove_file(&delete_file);
}

#[tokio::test]
async fn antigravity_commit_message_deletes_session_on_cancel_and_error() {
    let tag = format!("{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos());
    let home = std::env::temp_dir().join(format!("helm-agy-commit-err-home-{tag}"));
    std::fs::create_dir_all(&home).unwrap();
    let ready_file = std::env::temp_dir().join(format!("helm-agy-commit-ready-{tag}"));
    let delete_file = std::env::temp_dir().join(format!("helm-agy-commit-cancel-del-{tag}"));
    let sid = "cafebabe-1234-5678-9abc-def012345678";
    let h = Harness::new(&[
        ("HOME", home.to_str().unwrap()),
        ("MOCK_ACP_SESSION_ID", sid),
        ("MOCK_ACP_READY_FILE", ready_file.to_str().unwrap()),
        ("MOCK_ACP_DELETE_FILE", delete_file.to_str().unwrap()),
    ]);
    let manager = Arc::new(AcpManager::new(Arc::new(|_, _| {})));
    let launch = h.launch.clone();
    let task_mgr = manager.clone();
    let task = tokio::spawn(async move {
        task_mgr.commit_job("agy-cancel-1".into()).unwrap()
            .generate_antigravity(&launch, &std::env::temp_dir(), "commit-hang", None, None, None)
            .await
    });

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while !ready_file.exists() {
        assert!(tokio::time::Instant::now() < deadline, "timed out waiting for commit-hang ready");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    manager.cancel_commit_message("agy-cancel-1").await;
    let err = task.await.unwrap().unwrap_err();
    assert!(err.is_cancelled(), "expected cancelled error, got {err:?}");
    manager.wait_commit_cleanups().await;
    assert_eq!(std::fs::read_to_string(&delete_file).unwrap().trim(), sid);
    let _ = std::fs::remove_file(&ready_file);
    let _ = std::fs::remove_file(&delete_file);

    // Unsupported model still cleans up the created session and surfaces the config error (not masked by delete=0).
    let err_del_file = std::env::temp_dir().join(format!("helm-agy-commit-err-del-{tag}"));
    let h2 = Harness::new(&[
        ("HOME", home.to_str().unwrap()),
        ("MOCK_ACP_SESSION_ID", sid),
        ("MOCK_ACP_DELETE_FILE", err_del_file.to_str().unwrap()),
        ("MOCK_ACP_DELETE_ZERO", "1"),
    ]);
    let err = h2.manager.commit_job("agy-err-1".into()).unwrap()
        .generate_antigravity(&h2.launch, &std::env::temp_dir(), "commit-tools", Some("missing-model"), None, None)
        .await
        .unwrap_err();
    assert!(err.message.contains("未能应用所选设置"), "unexpected error: {err:?}");
    h2.manager.wait_commit_cleanups().await;
    assert!(std::fs::read_to_string(&err_del_file).unwrap().lines().any(|line| line.trim() == sid));
    let _ = std::fs::remove_file(&err_del_file);

    // Background cleanup failure keeps the generated draft and emits a non-blocking warning.
    let h3_warnings = Arc::new(Mutex::new(Vec::<String>::new()));
    let h3_warn_sink = h3_warnings.clone();
    let h3 = Harness::new(&[
        ("HOME", home.to_str().unwrap()),
        ("MOCK_ACP_SESSION_ID", sid),
        ("MOCK_ACP_DELETE_FAIL", "1"),
    ]);
    let out = h3.manager.commit_job("agy-del-fail".into()).unwrap()
        .generate_antigravity(
            &h3.launch,
            &std::env::temp_dir(),
            "commit-tools",
            None,
            None,
            Some(Arc::new(move |msg| h3_warn_sink.lock().unwrap().push(msg))),
        )
        .await
        .unwrap();
    assert!(out.contains("<commit_message>"), "expected draft to be returned: {out}");
    h3.manager.wait_commit_cleanups().await;
    assert!(
        h3_warnings.lock().unwrap().iter().any(|msg| msg.contains("清理失败")),
        "expected cleanup failure warning, got {:?}",
        h3_warnings.lock().unwrap()
    );

    // Exit-0 skip without any deleted count must never be silently treated as success.
    let h4_warnings = Arc::new(Mutex::new(Vec::<String>::new()));
    let h4_warn_sink = h4_warnings.clone();
    let h4 = Harness::new(&[
        ("HOME", home.to_str().unwrap()),
        ("MOCK_ACP_SESSION_ID", sid),
        ("MOCK_ACP_DELETE_SKIP_ACTIVE", "1"),
    ]);
    let out = h4.manager.commit_job("agy-del-skip-fail".into()).unwrap()
        .generate_antigravity(
            &h4.launch,
            &std::env::temp_dir(),
            "commit-tools",
            None,
            None,
            Some(Arc::new(move |msg| h4_warn_sink.lock().unwrap().push(msg))),
        )
        .await
        .unwrap();
    assert!(out.contains("<commit_message>"), "expected draft to be returned: {out}");
    h4.manager.wait_commit_cleanups().await;
    assert!(
        h4_warnings.lock().unwrap().iter().any(|msg| msg.contains("清理失败")),
        "expected warning on persistent exit-0 skip, got {:?}",
        h4_warnings.lock().unwrap()
    );

    // Already-missing conversations count as cleaned with no spurious warning.
    let h5_warnings = Arc::new(Mutex::new(Vec::<String>::new()));
    let h5_warn_sink = h5_warnings.clone();
    let h5 = Harness::new(&[
        ("HOME", home.to_str().unwrap()),
        ("MOCK_ACP_SESSION_ID", sid),
        ("MOCK_ACP_DELETE_NOT_FOUND", "1"),
    ]);
    let _ = h5.manager.commit_job("agy-del-not-found".into()).unwrap()
        .generate_antigravity(
            &h5.launch,
            &std::env::temp_dir(),
            "commit-tools",
            None,
            None,
            Some(Arc::new(move |msg| h5_warn_sink.lock().unwrap().push(msg))),
        )
        .await
        .unwrap();
    h5.manager.wait_commit_cleanups().await;
    assert!(h5_warnings.lock().unwrap().is_empty(), "unexpected warning: {:?}", h5_warnings.lock().unwrap());

    let _ = std::fs::remove_dir_all(&home);
}

#[tokio::test]
async fn antigravity_commit_message_recovers_skipped_sessions_via_retry_and_session_load() {
    let tag = format!("{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos());
    let home = std::env::temp_dir().join(format!("helm-agy-commit-recover-home-{tag}"));
    std::fs::create_dir_all(&home).unwrap();
    let sid = "feedface-1234-5678-9abc-def012345678";

    // Case 1: Transient "modified before deletion" skip resolves on retry without session/load.
    let skip_once_file = std::env::temp_dir().join(format!("helm-agy-skip-once-{tag}"));
    let load_file_1 = std::env::temp_dir().join(format!("helm-agy-load-1-{tag}"));
    let del_file_1 = std::env::temp_dir().join(format!("helm-agy-del-1-{tag}"));
    let warn_1 = Arc::new(Mutex::new(Vec::<String>::new()));
    let warn_1_sink = warn_1.clone();
    let h1 = Harness::new(&[
        ("HOME", home.to_str().unwrap()),
        ("MOCK_ACP_SESSION_ID", sid),
        ("MOCK_ACP_DELETE_SKIP_ONCE_FILE", skip_once_file.to_str().unwrap()),
        ("MOCK_ACP_LOAD_FILE", load_file_1.to_str().unwrap()),
        ("MOCK_ACP_DELETE_FILE", del_file_1.to_str().unwrap()),
    ]);
    let out = h1.manager.commit_job("agy-retry-once".into()).unwrap()
        .generate_antigravity(
            &h1.launch,
            &std::env::temp_dir(),
            "commit-tools",
            None,
            None,
            Some(Arc::new(move |msg| warn_1_sink.lock().unwrap().push(msg))),
        )
        .await
        .unwrap();
    assert!(out.contains("<commit_message>"));
    h1.manager.wait_commit_cleanups().await;
    assert!(!load_file_1.exists(), "transient skip should retry without session/load");
    assert_eq!(std::fs::read_to_string(&del_file_1).unwrap().lines().count(), 2);
    assert!(warn_1.lock().unwrap().is_empty(), "unexpected warning: {:?}", warn_1.lock().unwrap());

    // Case 2: Stuck "locked or marked active in summaries" skip recovers via session/load and then deletes.
    let load_file_2 = std::env::temp_dir().join(format!("helm-agy-load-2-{tag}"));
    let del_file_2 = std::env::temp_dir().join(format!("helm-agy-del-2-{tag}"));
    let warn_2 = Arc::new(Mutex::new(Vec::<String>::new()));
    let warn_2_sink = warn_2.clone();
    let h2 = Harness::new(&[
        ("HOME", home.to_str().unwrap()),
        ("MOCK_ACP_SESSION_ID", sid),
        ("MOCK_ACP_DELETE_SKIP_ACTIVE", "1"),
        ("MOCK_ACP_LOAD_FILE", load_file_2.to_str().unwrap()),
        ("MOCK_ACP_DELETE_FILE", del_file_2.to_str().unwrap()),
    ]);
    let out = h2.manager.commit_job("agy-recover-load".into()).unwrap()
        .generate_antigravity(
            &h2.launch,
            &std::env::temp_dir(),
            "commit-tools",
            None,
            None,
            Some(Arc::new(move |msg| warn_2_sink.lock().unwrap().push(msg))),
        )
        .await
        .unwrap();
    assert!(out.contains("<commit_message>"));
    h2.manager.wait_commit_cleanups().await;
    assert_eq!(std::fs::read_to_string(&load_file_2).unwrap().trim(), sid);
    assert!(std::fs::read_to_string(&del_file_2).unwrap().lines().count() >= 3);
    assert!(!h2.manager.is_commit_session(sid));
    assert!(warn_2.lock().unwrap().is_empty(), "unexpected warning: {:?}", warn_2.lock().unwrap());

    let _ = std::fs::remove_dir_all(&home);
    let _ = std::fs::remove_file(&skip_once_file);
    let _ = std::fs::remove_file(&load_file_1);
    let _ = std::fs::remove_file(&del_file_1);
    let _ = std::fs::remove_file(&load_file_2);
    let _ = std::fs::remove_file(&del_file_2);
}
