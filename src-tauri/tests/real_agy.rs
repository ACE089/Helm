//! Real Antigravity check, ignored by default: `cargo test --test real_agy -- --ignored --nocapture`.
//! Needs `agy` on PATH and a signed-in account; sends one short prompt.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use helm_lib::acp::{AcpManager, AcpStartArgs};
use helm_lib::harness::{find_in_path, AcpLaunch};
use helm_lib::protocol::SessionEvent;
use helm_lib::session::EventSink;

#[tokio::test]
#[ignore]
async fn real_agy_answers_one_prompt() {
    let env: HashMap<String, String> = std::env::vars().collect();
    let bin = find_in_path("agy", env.get("PATH").map(String::as_str).unwrap_or(""))
        .expect("agy not found on PATH");
    let launch = AcpLaunch { bin, args: vec!["acp".into()], env };
    let log = Arc::new(Mutex::new(Vec::new()));
    let sink_log = log.clone();
    let sink: EventSink = Arc::new(move |_, event| sink_log.lock().unwrap().push(event));
    let manager = AcpManager::new(sink);
    let cwd = std::env::temp_dir().join("helm-real-agy");
    std::fs::create_dir_all(&cwd).unwrap();
    manager
        .start(
            AcpStartArgs { tab_id: "tab".into(), cwd, resume_session_id: None, resume_without_replay: false, dangerously_skip_permissions: false, initial_config: vec![] },
            &launch,
        )
        .await
        .unwrap();
    manager.prompt("tab", "Reply with the single word: pong", &[]).await.unwrap();

    let deadline = tokio::time::Instant::now() + Duration::from_secs(120);
    let stop_reason = loop {
        let found = log.lock().unwrap().iter().find_map(|event| match event {
            SessionEvent::AcpTurnEnd { stop_reason, .. } => Some(Ok(stop_reason.clone())),
            SessionEvent::AcpError { message, .. } => Some(Err(message.clone())),
            _ => None,
        });
        if let Some(found) = found {
            break found;
        }
        assert!(tokio::time::Instant::now() < deadline, "timed out; events: {:?}", log.lock().unwrap());
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    manager.stop("tab");

    let events = log.lock().unwrap().clone();
    let ready = events.iter().position(|e| matches!(e, SessionEvent::AcpReady { .. })).expect("no AcpReady");
    let reply: String = events
        .iter()
        .filter_map(|event| match event {
            SessionEvent::AcpUpdate { update } if update["sessionUpdate"] == "agent_message_chunk" => {
                update["content"]["text"].as_str().map(str::to_string)
            }
            _ => None,
        })
        .collect();
    let first_chunk = events
        .iter()
        .position(|e| matches!(e, SessionEvent::AcpUpdate { update } if update["sessionUpdate"] == "agent_message_chunk"))
        .expect("no reply chunk");
    println!("ready event: {:?}", events[ready]);
    println!("reply: {reply:?}, stop: {stop_reason:?}");
    assert_eq!(stop_reason.as_deref(), Ok("end_turn"));
    assert!(ready < first_chunk);
    assert!(reply.to_lowercase().contains("pong"), "unexpected reply: {reply}");
}
