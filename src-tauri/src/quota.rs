//! Account quota lookups. Every runtime answers with the same `HarnessUsage` shape, so a
//! plugin that implements `_helm/usage/quota` gets the same panel as the built-in ones.

use std::process::Stdio;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

use crate::harness::{HarnessUsage, UsageBucket, UsageGroup};

const CLAUDE_TIMEOUT: Duration = Duration::from_secs(25);
const CLAUDE_WINDOWS: [(&str, &str, Option<&str>); 4] = [
    ("five_hour", "5 小时额度", Some("5h")),
    ("seven_day", "每周额度", Some("weekly")),
    ("seven_day_opus", "Opus 每周额度", None),
    ("seven_day_sonnet", "Sonnet 每周额度", None),
];
const MAX_GROUPS: usize = 16;
const MAX_BUCKETS: usize = 16;
const MAX_TEXT: usize = 256;

pub(crate) fn claude_args() -> Vec<String> {
    // No settings sources: a quota check must not run the user's hooks or plugins.
    [
        "--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
        "--no-session-persistence", "--tools", "", "--strict-mcp-config", "--disable-slash-commands",
        "--setting-sources", "",
    ]
    .map(String::from)
    .to_vec()
}

/// Asks a short-lived CLI for the account quota. No message is sent and no session is saved.
pub(crate) async fn claude(mut command: Command) -> Result<HarnessUsage, String> {
    // The blanket switch makes the CLI skip the quota request itself. Keep telemetry and error
    // reports off in this one process instead; the proxy environment is left as Guard set it.
    command
        .env_remove("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC")
        .env("DISABLE_TELEMETRY", "1")
        .env("DISABLE_ERROR_REPORTING", "1")
        .env("DISABLE_AUTOUPDATER", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let mut child = command.spawn().map_err(|_| "无法启动 Claude Code CLI".to_string())?;
    let (Some(mut stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
        return Err("无法启动 Claude Code CLI".into());
    };
    let response = tokio::time::timeout(CLAUDE_TIMEOUT, async {
        for request in [
            crate::protocol::initialize_request(),
            crate::protocol::control_request("quota", json!({ "subtype": "get_usage", "skip_behaviors": true })),
        ] {
            stdin.write_all(format!("{request}\n").as_bytes()).await.ok()?;
        }
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(message) = serde_json::from_str::<Value>(&line) else { continue };
            if message["type"] == "control_response" && message["response"]["request_id"] == "quota" {
                return Some(message["response"].clone());
            }
        }
        None
    })
    .await
    .map_err(|_| "查询 Claude 额度超时".to_string())?
    .ok_or("Claude Code CLI 未返回额度")?;
    drop(stdin);
    if tokio::time::timeout(Duration::from_secs(1), child.wait()).await.is_err() {
        let _ = child.kill().await;
    }
    if response["subtype"] != "success" {
        return Err("当前 Claude Code CLI 不支持查询额度，请更新".into());
    }
    parse_claude(&response["response"])
}

fn parse_claude(response: &Value) -> Result<HarnessUsage, String> {
    if response["rate_limits_available"] == false {
        return Err("当前登录方式没有订阅额度".into());
    }
    let limits = &response["rate_limits"];
    let buckets: Vec<_> = CLAUDE_WINDOWS
        .iter()
        .filter_map(|(id, name, window)| {
            let used = limits[id]["utilization"].as_f64()?;
            Some(UsageBucket {
                id: id.to_string(),
                name: name.to_string(),
                window: window.map(String::from),
                remaining_fraction: (1. - used / 100.).clamp(0., 1.),
                reset_time: limits[id]["resets_at"].as_str().map(String::from),
            })
        })
        .collect();
    if buckets.is_empty() {
        return Err("Claude 暂未返回额度，请稍后重试".into());
    }
    Ok(HarnessUsage {
        groups: vec![UsageGroup { name: "Claude 订阅额度".into(), description: None, buckets }],
    })
}

/// Plugin output is untrusted: reject malformed values instead of showing a wrong number.
pub(crate) fn parse_plugin(value: Value) -> Result<HarnessUsage, String> {
    let invalid = || "插件返回的额度数据无效".to_string();
    let usage: HarnessUsage = serde_json::from_value(value).map_err(|_| invalid())?;
    let text = |value: &str| !value.trim().is_empty() && value.len() <= MAX_TEXT;
    let mut ids = std::collections::HashSet::new();
    let valid = usage.groups.len() <= MAX_GROUPS
        && usage.groups.iter().all(|group| {
            text(&group.name)
                && group.buckets.len() <= MAX_BUCKETS
                && group.buckets.iter().all(|bucket| {
                    text(&bucket.id)
                        && text(&bucket.name)
                        && ids.insert(bucket.id.clone())
                        && (0. ..=1.).contains(&bucket.remaining_fraction)
                        && bucket.reset_time.as_deref().is_none_or(text)
                })
        });
    if !valid {
        return Err(invalid());
    }
    if usage.groups.iter().all(|group| group.buckets.is_empty()) {
        return Err("插件未返回额度".into());
    }
    Ok(usage)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_windows_use_a_percent_scale_and_skip_missing_ones() {
        let usage = parse_claude(&json!({"rate_limits_available": true, "rate_limits": {
            "five_hour": {"utilization": 1, "resets_at": "2030-01-01T00:00:00+00:00"},
            "seven_day": {"utilization": 40.5, "resets_at": null},
            "seven_day_opus": null,
        }})).unwrap();
        let buckets = &usage.groups[0].buckets;
        assert_eq!(buckets.len(), 2);
        assert!((buckets[0].remaining_fraction - 0.99).abs() < 1e-9);
        assert_eq!(buckets[0].reset_time.as_deref(), Some("2030-01-01T00:00:00+00:00"));
        assert!((buckets[1].remaining_fraction - 0.595).abs() < 1e-9);
    }

    #[test]
    fn claude_without_limits_is_an_error() {
        assert!(parse_claude(&json!({"rate_limits_available": true, "rate_limits": null})).is_err());
        assert!(parse_claude(&json!({"rate_limits_available": false})).is_err());
    }

    #[test]
    fn plugin_quota_is_validated() {
        let bucket = |id: &str, left: f64| json!({"id": id, "name": "Daily", "remainingFraction": left});
        let quota = |buckets: Vec<Value>| json!({"groups": [{"name": "Plan", "buckets": buckets}]});
        assert!(parse_plugin(quota(vec![bucket("a", 0.5), bucket("b", 1.)])).is_ok());
        for bad in [
            quota(vec![bucket("a", 1.5)]),
            quota(vec![bucket("a", 0.5), bucket("a", 0.5)]),
            quota(vec![bucket("", 0.5)]),
            quota(vec![]),
            json!({"rows": []}),
        ] {
            assert!(parse_plugin(bad).is_err());
        }
    }
}
