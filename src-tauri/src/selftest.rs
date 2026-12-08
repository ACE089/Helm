use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::commands::AppState;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfTestPlan {
    pub cwd: String,
    pub prompt: String,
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
    Some(SelfTestPlan { cwd, prompt })
}

#[tauri::command]
pub fn selftest_report(app: AppHandle, json: String) {
    println!("{json}");
    let out = std::env::var("CLAUDE_HELM_SELFTEST_OUT").unwrap_or_else(|_| "/tmp/claude-helm-selftest.json".into());
    let _ = std::fs::write(out, &json);
    app.state::<AppState>().sessions.stop_all();
    app.exit(0);
}
