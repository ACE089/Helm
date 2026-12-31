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

async fn run_with_bridge(bridge: &Bridge, home: &Path, args: &[&str]) -> Value {
    let mut cmd = Command::new("node");
    cmd.current_dir(home)
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .env("HOME", home)
        .arg(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../skills/antigravity-subagent/scripts/agy-runner.mjs"),
        )
        .args(args)
        .kill_on_drop(true);
    bridge.apply(&mut cmd);
    let out = timeout(Duration::from_secs(10), cmd.output())
        .await
        .unwrap()
        .unwrap();
    let result: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(
        out.status.success(),
        result["status"] == "completed",
        "{result}"
    );
    result
}

#[tokio::test]
async fn runner_hands_off_only_selected_originals_and_checks_reads() {
    use crate::protocol::ImageInput;
    let home = TestHome(std::env::temp_dir().join(crate::history::new_uuid_v4()));
    let bin = home.0.join(".local/bin");
    fs::create_dir_all(&bin).unwrap();
    let mock = bin.join("agy");
    fs::write(&mock, r#"#!/usr/bin/env node
const fs = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');
const args = process.argv.slice(2);
const directory = args[args.indexOf('--add-dir') + 1];
const content = JSON.parse(fs.readFileSync(0, 'utf8')).message.content;
const files = content.split('\n').filter(line => line.startsWith(directory + '/'));
const resume = args.includes('--conversation');
assert.equal(files.length, resume ? 1 : 2);
assert.equal(fs.readdirSync(directory).length, files.length);
assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
fs.writeFileSync('last-directory', directory);
const id = '12345678-aaaa-bbbb-cccc-123456789abc';
const emit = event => console.log(JSON.stringify(event));
emit({event:'init', conversation_id:id});
const actual = files.map((file, index) => {
  assert.equal(path.dirname(file), directory);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const bytes = fs.readFileSync(file);
  if (content.startsWith('skip') && index === 1) return bytes.toString('base64');
  const error = content.startsWith('deny') ? {message:'denied'} : undefined;
  emit({event:'step_update', step_update:{conversation_id:id, step_index:index,
    step_type:'tool', tool_name:'read_file', state:'DONE', tool_info:{parameters:{Path:file}, error}}});
  return bytes.toString('base64');
});
assert.deepEqual(actual, resume ? ['AP9hCg=='] : ['AQIDBA==','AP9hCg==']);
emit({event:'result',result:{conversation_id:id,status:'SUCCESS',response:'Read ' + files[0]}});
"#).unwrap();
    fs::set_permissions(&mock, fs::Permissions::from_mode(0o700)).unwrap();
    let history = History::new(home.0.join("history"));
    let bridge = Bridge::bind_with_home(
        "main".into(),
        Arc::new(|_, _| {}),
        false,
        std::env::var("PATH").ok().as_deref(),
        Some((history.clone(), Harness::Codex)),
        home.0.clone(),
    )
    .unwrap();
    let parent = crate::history::new_uuid_v4();
    bridge.bind_parent(&parent);
    let image = |data: &str| ImageInput {
        media_type: "image/png".into(),
        data: data.into(),
        label: None,
    };
    bridge.remember_images(&[image("AQ=="), image("AP9hCg==")]);
    bridge.remember_images(&[]);
    bridge.remember_images(&[image("AQIDBA==")]);
    let list = run_with_bridge(&bridge, &home.0, &["images"]).await;
    assert_eq!(list["supported"], true);
    assert_eq!(list["batches"].as_array().unwrap().len(), 2);
    let second = list["batches"][0]["imageIds"][1].as_str().unwrap();
    let latest = list["batches"][1]["imageIds"][0].as_str().unwrap();
    assert!(!list.to_string().contains("AP9hCg=="));

    for prompt in ["compare", "skip one", "deny read"] {
        let result = run_with_bridge(
            &bridge,
            &home.0,
            &[
                "run", "--prompt", prompt, "--image", latest, "--image", second,
            ],
        )
        .await;
        if prompt == "compare" {
            assert_eq!(result["status"], "completed", "{result}");
        } else {
            assert!(
                result["error"]
                    .as_str()
                    .unwrap()
                    .contains("confirm reading"),
                "{result}"
            );
        }
        let dir = fs::read_to_string(home.0.join("last-directory")).unwrap();
        assert!(!result.to_string().contains(&dir));
        // The child exits immediately after sending Finished; allow the bridge task to drop Files.
        for _ in 0..200 {
            if !Path::new(&dir).exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(!Path::new(&dir).exists());
    }
    let resumed = run_with_bridge(
        &bridge,
        &home.0,
        &[
            "resume",
            "--conversation-id",
            "12345678-aaaa-bbbb-cccc-123456789abc",
            "--prompt",
            "check again",
            "--image",
            second,
        ],
    )
    .await;
    assert_eq!(resumed["status"], "completed", "{resumed}");
    let loaded = history.load(Harness::Codex, &parent).unwrap();
    let started: Vec<_> = loaded
        .iter()
        .filter(|event| event["status"] == "started")
        .collect();
    // SHA-256 of b"\x01\x02\x03\x04" ("AQIDBA==") and b"\x00\xff\x61\x0a" ("AP9hCg==").
    let latest_digest = "9f64a747e1b97f131fabb6b447296c9b6f0201e79fb3c5356e6c77e89b6a806a";
    let second_digest = "ab537004c8945f156a7ad256f1458647062a1b9d66c60ee78101daef9b58b01d";
    assert_eq!(started.len(), 4);
    assert_eq!(started[0]["imageCount"], 2);
    assert_eq!(
        started[0]["imageDigests"],
        serde_json::json!([latest_digest, second_digest])
    );
    assert_eq!(started[3]["imageCount"], 1);
    assert_eq!(
        started[3]["imageDigests"],
        serde_json::json!([second_digest])
    );
    assert!(loaded
        .iter()
        .filter(|event| event["status"] != "started")
        .all(|event| event.get("imageCount").is_none() && event.get("imageDigests").is_none()));
    let events = serde_json::to_string(&loaded).unwrap();
    assert!(events.contains("compare"));
    for private in [
        "AP9hCg==",
        "helm-agy-images-",
        "Original images from",
        second,
    ] {
        assert!(!events.contains(private));
    }
    bridge.clear_images();
    let stale = run_with_bridge(
        &bridge,
        &home.0,
        &[
            "run", "--prompt", "compare", "--image", latest, "--image", second,
        ],
    )
    .await;
    assert_eq!(stale["status"], "failed");
}
