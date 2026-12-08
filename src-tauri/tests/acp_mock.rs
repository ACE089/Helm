use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use helm_lib::acp::{list_sessions, AcpConfigChoice, AcpManager, AcpStartArgs};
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
async fn initial_config_applies_only_valid_choices() {
    let h = Harness::new(&[]);
    let choices = [("model", "mock-deep"), ("mode", "plan"), ("model", "nonexistent"), ("bogus", "x")]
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
    h.manager.stop("tab");
    let count = h.events().len();
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(h.events().len(), count);
    assert!(matches!(h.manager.prompt("tab", "hello", &[]).await, Err(SessionError::NotRunning)));
}
