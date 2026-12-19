use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use tokio::process::Command;
use tokio::sync::mpsc;
use tokio::time::timeout;

use crate::external_subagent::{Bridge, Harness, History};

struct TestHome(PathBuf);

impl Drop for TestHome {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

// Exercise the real JS/Rust wire protocol. The mock occupies the first entry
// of a private home directory so no installed CLI or account can be used.
#[tokio::test]
async fn bundled_runner_reports_steps_and_only_returns_the_result() {
    let home = TestHome(std::env::temp_dir().join(crate::history::new_uuid_v4()));
    let bin = home.0.join(".local/bin");
    fs::create_dir_all(&bin).unwrap();
    let mock = bin.join("agy");
    fs::write(&mock, r#"#!/bin/sh
set -eu
[ -z "${HTTP_PROXY-}${HTTPS_PROXY-}${ANTHROPIC_API_KEY-}${HELM_ANTIGRAVITY_CAPABILITY-}" ]
read -r input
case "$input" in *review-demo*) ;; *) exit 2 ;; esac
case " $* " in *" --dangerously-skip-permissions "*) ;; *) exit 3 ;; esac
echo '{"event":"init","conversation_id":"12345678-aaaa-bbbb-cccc-123456789abc"}'
echo '{"event":"step_update","step_update":{"conversation_id":"12345678-aaaa-bbbb-cccc-123456789abc","step_index":2,"step_type":"tool","tool_name":"read_file","state":"DONE"}}'
echo '{"event":"result","result":{"status":"SUCCESS","conversation_id":"12345678-aaaa-bbbb-cccc-123456789abc","response":"Checked."}}'
"#).unwrap();
    fs::set_permissions(&mock, fs::Permissions::from_mode(0o700)).unwrap();

    let history = History::new(home.0.join("history"));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let bridge = Bridge::bind_with_home(
        "main".into(),
        Arc::new(move |tab, event| {
            tx.send((tab.to_string(), serde_json::to_value(event).unwrap()))
                .unwrap();
        }),
        false,
        None,
        Some((history.clone(), Harness::Claude)),
        home.0.clone(),
    )
    .unwrap();
    let parent = crate::history::new_uuid_v4();
    bridge.bind_parent(&parent);
    bridge.set_bypass(true);
    let mut cmd = Command::new("node");
    cmd.current_dir(&home.0)
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .env("HOME", &home.0)
        .env("HTTPS_PROXY", "mock-proxy")
        .env("HTTP_PROXY", "mock-proxy")
        .env("ANTHROPIC_API_KEY", "mock-parent")
        .arg(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../skills/antigravity-subagent/scripts/agy-runner.mjs"),
        )
        .args([
            "run",
            "--run-id",
            "review-1",
            "--name",
            "Review",
            "--prompt",
            "review-demo",
        ])
        .kill_on_drop(true);
    bridge.apply(&mut cmd);
    let out = timeout(Duration::from_secs(10), cmd.output())
        .await
        .unwrap()
        .unwrap();
    let result: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(result["status"], "completed", "{result}");
    assert_eq!(result["summary"], "Checked.");
    assert!(!result.to_string().contains("read_file"));
    assert!(out.status.success() && out.stderr.is_empty());
    let mut updates = Vec::new();
    for status in ["started", "running", "completed"] {
        let (tab, event) = timeout(Duration::from_secs(2), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(tab, "main");
        assert_eq!(event["kind"], "external_subagent");
        assert_eq!(event["update"]["parentSessionId"], parent);
        assert_eq!(event["update"]["version"], 1);
        assert_eq!(event["update"]["harness"], "antigravity");
        assert_eq!(event["update"]["status"], status);
        assert_eq!(event["update"]["runId"], "review-1");
        updates.push(event["update"].clone());
    }
    assert_eq!(updates[0]["taskMessage"], "review-demo");
    assert!(updates[1..].iter().all(|e| e.get("taskMessage").is_none()));
    assert!(!result.to_string().contains("review-demo"));
    assert_eq!(updates[1]["toolName"], "read_file");
    assert_eq!(updates[2]["summary"], "Checked.");
    assert_eq!(history.load(Harness::Claude, &parent).unwrap(), updates);
    assert!(history.load(Harness::Codex, &parent).unwrap().is_empty());
    // The bridge registers the child for the session list even when agy
    // reports the conversation ID in a different case.
    assert!(history.is_hidden("12345678-AAAA-BBBB-CCCC-123456789ABC"));
}
