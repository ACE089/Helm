use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::commands::AppState;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfTestPlan {
    pub cwd: String,
    pub prompt: String,
    pub harness: String,
    pub timeout_ms: u64,
    pub reopen: bool,
    pub extras: Vec<String>,
    pub side_prompt: String,
}

#[tauri::command]
pub fn selftest_plan() -> Option<SelfTestPlan> {
    if std::env::var("CLAUDE_HELM_SELFTEST").ok().as_deref() != Some("1") {
        return None;
    }
    let cwd = std::env::var("CLAUDE_HELM_SELFTEST_CWD")
        .ok()
        .or_else(|| dirs::home_dir().map(|home| home.to_string_lossy().into_owned()))?;
    let prompt = std::env::var("CLAUDE_HELM_SELFTEST_PROMPT").unwrap_or_else(|_| "run the probe please".into());
    let harness = std::env::var("CLAUDE_HELM_SELFTEST_HARNESS").unwrap_or_else(|_| "claude".into());
    let timeout_ms = std::env::var("CLAUDE_HELM_SELFTEST_TIMEOUT_MS")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(30_000);
    let reopen = std::env::var("CLAUDE_HELM_SELFTEST_REOPEN").ok().as_deref() == Some("1");
    let extras = std::env::var("CLAUDE_HELM_SELFTEST_EXTRAS").unwrap_or_default()
        .split(',').map(str::trim).filter(|item| !item.is_empty()).map(str::to_string).collect();
    let side_prompt = std::env::var("CLAUDE_HELM_SELFTEST_SIDE_PROMPT")
        .unwrap_or_else(|_| "Side question: reply with exactly one word: pong".into());
    Some(SelfTestPlan { cwd, prompt, harness, timeout_ms, reopen, extras, side_prompt })
}

#[tauri::command]
pub fn selftest_report(app: AppHandle, json: String) {
    println!("{json}");
    let out = std::env::var("CLAUDE_HELM_SELFTEST_OUT").unwrap_or_else(|_| "/tmp/claude-helm-selftest.json".into());
    let _ = std::fs::write(out, &json);
    app.state::<AppState>().sessions.stop_all();
    app.state::<AppState>().acp.stop_all();
    app.exit(0);
}
