use std::collections::HashMap;
use std::path::PathBuf;
use std::time::Duration;

use claude_helm_lib::cli_env::{build_child_env, spawn_cli};
use claude_helm_lib::guard::GuardClient;
use claude_helm_lib::protocol::initialize_request;
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

// Initialize handshake only: no user message is ever written, so no model turn runs.
#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn real_cli_handshake() {
    let guard = GuardClient::new();
    let payload = guard
        .cli_env()
        .await
        .expect("ClaudeGuard must be running on 127.0.0.1:17900");
    assert!(payload.gate.open, "Guard gate is closed: {}", payload.gate.reason);
    let claude_bin = payload.claude_bin.clone().expect("claude binary detected by Guard");

    let base: HashMap<String, String> = std::env::vars().collect();
    let env = build_child_env(&base, None, &payload.cli);
    let args: Vec<String> = [
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--replay-user-messages",
        "--no-session-persistence",
        "--permission-prompt-tool",
        "stdio",
        "--permission-mode",
        "default",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    let cwd = std::env::temp_dir().join(format!("claude-helm-real-cli-{}", std::process::id()));
    std::fs::create_dir_all(&cwd).unwrap();

    let mut child = spawn_cli(&PathBuf::from(&claude_bin), &args, &cwd, &env).expect("spawn claude");
    let mut stdin = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut stderr_lines = BufReader::new(child.stderr.take().unwrap()).lines();

    let mut line = initialize_request().to_string();
    line.push('\n');
    stdin.write_all(line.as_bytes()).await.unwrap();
    stdin.flush().await.unwrap();

    let response = tokio::time::timeout(Duration::from_secs(60), async {
        while let Ok(Some(text)) = lines.next_line().await {
            let Ok(message) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            if message["type"] == "control_response" && message["response"]["request_id"] == "init-1" {
                return message["response"].clone();
            }
        }
        panic!("claude exited before answering initialize");
    })
    .await
    .expect("initialize answered within 60 s");

    let models = response["response"]["models"].as_array().expect("models array");
    println!("models: {}", models.len());
    println!("commands: {}", response["response"]["commands"].as_array().map_or(0, |c| c.len()));
    println!("current_permission_mode: {}", response["response"]["current_permission_mode"]);
    assert!(!models.is_empty(), "initialize returned no models");

    drop(stdin);
    let status = tokio::time::timeout(Duration::from_secs(15), child.wait())
        .await
        .expect("claude exits after stdin closes")
        .unwrap();
    while let Ok(Some(err)) = stderr_lines.next_line().await {
        println!("stderr: {err}");
    }
    println!("exit: {status}");
}
