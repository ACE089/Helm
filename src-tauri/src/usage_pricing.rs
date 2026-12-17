//! Low-traffic, multi-source API model pricing catalog for the Usage Dashboard.
//!
//! Sources (merged in priority order):
//! 1. `BerriAI/litellm` (`model_prices_and_context_window.json`) — broadest base catalog (~1,600+ models)
//! 2. `models.dev` (`https://models.dev/api.json`) — fastest coding-agent & newly released model updates
//!
//! Traffic & performance controls:
//! - Lazy: never fetched on app startup; only requested when the user visits the Usage page.
//! - Long TTL: 72 hours (3 days) disk cache in `<app_data_dir>/usage-model-prices-v1.json`.
//! - Conditional HTTP + gzip: sends `If-None-Match` (ETag) with `--compressed`; `304 Not Modified`
//!   transfers 0 response body bytes and extends the cache TTL.
//! - Pruned storage: strips all non-pricing metadata before persisting locally.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager, State};
use tokio::process::Command;
use tokio::sync::Mutex as AsyncMutex;

use crate::commands::AppState;
use crate::harness;

const CACHE_FILE_NAME: &str = "usage-model-prices-v1.json";
const SCHEMA_VERSION: u32 = 1;
const CACHE_TTL_MS: i64 = 72 * 60 * 60 * 1000; // 72 hours
const FETCH_TIMEOUT_SECS: u64 = 12;
const MAX_FETCH_BYTES: &str = "20971520"; // 20 MiB safety cap
const MILLION: f64 = 1_000_000.0;

const LITELLM_URL: &str =
    "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const MODELS_DEV_URL: &str = "https://models.dev/api.json";

/// Official first-party providers prioritized over third-party relays/resellers in `models.dev`.
const FIRST_PARTY_PROVIDERS: [&str; 16] = [
    "anthropic",
    "openai",
    "google",
    "deepseek",
    "minimax",
    "qwen",
    "alibaba",
    "alibaba-cn",
    "xai",
    "mistral",
    "moonshotai",
    "zhipuai",
    "zai",
    "cohere",
    "meta",
    "google-vertex",
];

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PricingEntry {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsagePricingCatalog {
    pub as_of: String,
    pub checked_at_ms: i64,
    pub from_cache: bool,
    pub refreshed: bool,
    pub models: BTreeMap<String, PricingEntry>,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SourceCache {
    #[serde(default)]
    etag: Option<String>,
    #[serde(default)]
    updated_at_ms: i64,
    #[serde(default)]
    models: BTreeMap<String, PricingEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiskPricingCache {
    schema_version: u32,
    as_of: String,
    checked_at_ms: i64,
    #[serde(default)]
    litellm: SourceCache,
    #[serde(default)]
    models_dev: SourceCache,
}

impl Default for DiskPricingCache {
    fn default() -> Self {
        Self {
            schema_version: SCHEMA_VERSION,
            as_of: String::new(),
            checked_at_ms: 0,
            litellm: SourceCache::default(),
            models_dev: SourceCache::default(),
        }
    }
}

fn fetch_lock() -> &'static AsyncMutex<()> {
    static LOCK: OnceLock<AsyncMutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| AsyncMutex::new(()))
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn today_iso() -> String {
    chrono::DateTime::from_timestamp_millis(now_ms())
        .map(|dt| dt.format("%Y-%m-%d").to_string())
        .unwrap_or_default()
}

fn cache_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取应用数据目录：{e}"))?;
    Ok(dir.join(CACHE_FILE_NAME))
}

fn load_disk_cache(path: &Path) -> Option<DiskPricingCache> {
    let bytes = fs::read(path).ok()?;
    let parsed: DiskPricingCache = serde_json::from_slice(&bytes).ok()?;
    (parsed.schema_version == SCHEMA_VERSION).then_some(parsed)
}

fn save_disk_cache(path: &Path, cache: &DiskPricingCache) {
    if let Ok(bytes) = serde_json::to_vec(cache) {
        let _ = crate::atomic_file::write_file_atomic(path, &bytes, None);
    }
}

fn is_cache_fresh(cache: &DiskPricingCache, now: i64) -> bool {
    cache.checked_at_ms > 0
        && now.saturating_sub(cache.checked_at_ms) < CACHE_TTL_MS
        && (!cache.litellm.models.is_empty() || !cache.models_dev.models.is_empty())
}

#[tauri::command]
pub async fn usage_pricing_catalog(
    app: AppHandle,
    state: State<'_, AppState>,
    force: Option<bool>,
) -> Result<UsagePricingCatalog, String> {
    let path = cache_path(&app)?;
    let force_refresh = force.unwrap_or(false);
    let now = now_ms();

    // Fast path: fresh disk cache avoids locking and network entirely.
    if !force_refresh {
        if let Some(cached) = load_disk_cache(&path) {
            if is_cache_fresh(&cached, now) {
                return Ok(UsagePricingCatalog {
                    as_of: cached.as_of.clone(),
                    checked_at_ms: cached.checked_at_ms,
                    from_cache: true,
                    refreshed: false,
                    models: merge_sources(&cached.litellm.models, &cached.models_dev.models),
                });
            }
        }
    }

    let _guard = fetch_lock().lock().await;
    let now = now_ms();
    let mut cache = load_disk_cache(&path).unwrap_or_default();

    // Double-check after acquiring lock in case a concurrent call just refreshed it.
    if !force_refresh && is_cache_fresh(&cache, now) {
        return Ok(UsagePricingCatalog {
            as_of: cache.as_of.clone(),
            checked_at_ms: cache.checked_at_ms,
            from_cache: true,
            refreshed: false,
            models: merge_sources(&cache.litellm.models, &cache.models_dev.models),
        });
    }

    let env = user_env(&state).await;
    let (litellm_res, models_dev_res) = tokio::join!(
        fetch_conditional(LITELLM_URL, cache.litellm.etag.as_deref(), &env),
        fetch_conditional(MODELS_DEV_URL, cache.models_dev.etag.as_deref(), &env),
    );

    let mut any_ok = false;
    let mut any_updated = false;

    if let Ok(resp) = litellm_res {
        any_ok = true;
        match resp {
            FetchOutcome::NotModified { etag } => {
                if let Some(tag) = etag {
                    cache.litellm.etag = Some(tag);
                }
            }
            FetchOutcome::Updated { body, etag } => {
                let parsed = parse_litellm_prices(&body);
                if !parsed.is_empty() {
                    cache.litellm.models = parsed;
                    cache.litellm.etag = etag;
                    cache.litellm.updated_at_ms = now;
                    any_updated = true;
                }
            }
        }
    }

    if let Ok(resp) = models_dev_res {
        any_ok = true;
        match resp {
            FetchOutcome::NotModified { etag } => {
                if let Some(tag) = etag {
                    cache.models_dev.etag = Some(tag);
                }
            }
            FetchOutcome::Updated { body, etag } => {
                let parsed = parse_models_dev_prices(&body);
                if !parsed.is_empty() {
                    cache.models_dev.models = parsed;
                    cache.models_dev.etag = etag;
                    cache.models_dev.updated_at_ms = now;
                    any_updated = true;
                }
            }
        }
    }

    if any_ok {
        cache.schema_version = SCHEMA_VERSION;
        cache.checked_at_ms = now;
        if any_updated || cache.as_of.is_empty() {
            cache.as_of = today_iso();
        }
        save_disk_cache(&path, &cache);
    }

    let models = merge_sources(&cache.litellm.models, &cache.models_dev.models);
    Ok(UsagePricingCatalog {
        as_of: cache.as_of,
        checked_at_ms: cache.checked_at_ms,
        from_cache: !any_updated,
        refreshed: any_ok,
        models,
    })
}

async fn user_env(state: &AppState) -> HashMap<String, String> {
    let shell = state
        .base_env
        .get("SHELL")
        .map(String::as_str)
        .unwrap_or("/bin/zsh");
    let login = state
        .login_env
        .get_or_init(|| harness::read_login_env(shell))
        .await;
    harness::user_env(&state.base_env, login.as_ref())
}

enum FetchOutcome {
    NotModified { etag: Option<String> },
    Updated { body: String, etag: Option<String> },
}

async fn fetch_conditional(
    url: &str,
    etag: Option<&str>,
    env: &HashMap<String, String>,
) -> Result<FetchOutcome, String> {
    let header_file = std::env::temp_dir().join(format!(
        "helm-pricing-hdr-{}-{}.txt",
        std::process::id(),
        now_ms() ^ (url.len() as i64)
    ));
    let mut cmd = Command::new("/usr/bin/curl");
    cmd.args([
        "-sSL",
        "--compressed",
        "--max-time",
        &FETCH_TIMEOUT_SECS.to_string(),
        "--max-filesize",
        MAX_FETCH_BYTES,
        "-H",
        "User-Agent: Helm",
        "-D",
        &header_file.to_string_lossy(),
        "-w",
        "\n%{http_code}",
    ]);
    if let Some(tag) = etag.map(str::trim).filter(|t| !t.is_empty()) {
        cmd.args(["-H", &format!("If-None-Match: {tag}")]);
    }
    cmd.args(["--", url])
        .env_clear()
        .envs(env.iter().filter(|(k, _)| k.as_str() != "CLAUDE_HELM_CLI"))
        .stdin(Stdio::null())
        .kill_on_drop(true);

    let output = tokio::time::timeout(Duration::from_secs(FETCH_TIMEOUT_SECS + 3), cmd.output())
        .await
        .map_err(|_| "价格表请求超时".to_string())?
        .map_err(|e| format!("价格表请求失败：{e}"))?;

    let resp_etag = fs::read_to_string(&header_file)
        .ok()
        .and_then(|hdrs| extract_etag(&hdrs));
    let _ = fs::remove_file(&header_file);

    if !output.status.success() {
        return Err(format!(
            "价格表请求失败（退出码 {}）",
            output.status.code().unwrap_or(-1)
        ));
    }
    let raw = String::from_utf8_lossy(&output.stdout);
    let Some((body, status_str)) = raw.rsplit_once('\n') else {
        return Err("响应格式无效".to_string());
    };
    let status: u16 = status_str
        .trim()
        .parse()
        .map_err(|_| "无法解析 HTTP 状态码".to_string())?;
    match status {
        304 => Ok(FetchOutcome::NotModified { etag: resp_etag }),
        200 => Ok(FetchOutcome::Updated {
            body: body.to_string(),
            etag: resp_etag,
        }),
        code => Err(format!("HTTP {code}")),
    }
}

fn extract_etag(headers: &str) -> Option<String> {
    let mut latest = None;
    for line in headers.lines() {
        if let Some((name, value)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("etag") {
                let v = value.trim();
                if !v.is_empty() {
                    latest = Some(v.to_string());
                }
            }
        }
    }
    latest
}

pub(crate) fn normalize_model_key(raw: &str) -> String {
    let mut s = raw.trim().to_ascii_lowercase();
    if let Some(pos) = s.rfind('[') {
        if s.ends_with(']') {
            s.truncate(pos);
        }
    }
    let parts: Vec<&str> = s.split('/').filter(|p| !p.is_empty()).collect();
    if parts.is_empty() {
        return String::new();
    }
    let last_idx = if parts.len() > 1
        && matches!(
            *parts.last().unwrap(),
            "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "none"
        ) {
        parts.len() - 2
    } else {
        parts.len() - 1
    };
    let mut model = parts[last_idx].trim().to_string();
    if model.len() > 9 {
        let tail = &model[model.len() - 9..];
        if tail.starts_with('-') && tail[1..].bytes().all(|b| b.is_ascii_digit()) {
            model.truncate(model.len() - 9);
        }
    }
    if model.len() > 11 {
        let tail = &model[model.len() - 11..];
        let b = tail.as_bytes();
        if b[0] == b'-'
            && b[5] == b'-'
            && b[8] == b'-'
            && b[1..5].iter().all(u8::is_ascii_digit)
            && b[6..8].iter().all(u8::is_ascii_digit)
            && b[9..11].iter().all(u8::is_ascii_digit)
        {
            model.truncate(model.len() - 11);
        }
    }
    model
}

fn round6(v: f64) -> f64 {
    if !v.is_finite() || v <= 0.0 {
        return 0.0;
    }
    (v * 1_000_000.0).round() / 1_000_000.0
}

fn valid_rate(v: Option<f64>) -> Option<f64> {
    v.filter(|x| x.is_finite() && *x >= 0.0)
}

pub(crate) fn parse_litellm_prices(body: &str) -> BTreeMap<String, PricingEntry> {
    let Ok(Value::Object(root)) = serde_json::from_str::<Value>(body) else {
        return BTreeMap::new();
    };
    let mut best: HashMap<String, (String, bool, PricingEntry)> = HashMap::new();
    for (name, val) in root {
        let Some(obj) = val.as_object() else { continue };
        if obj.get("mode").and_then(Value::as_str) != Some("chat") {
            continue;
        }
        let (Some(input_tok), Some(output_tok)) = (
            valid_rate(obj.get("input_cost_per_token").and_then(Value::as_f64)),
            valid_rate(obj.get("output_cost_per_token").and_then(Value::as_f64)),
        ) else {
            continue;
        };
        if input_tok == 0.0 && output_tok == 0.0 {
            continue;
        }
        let key = normalize_model_key(&name);
        if key.is_empty() {
            continue;
        }
        let prefixed = name.contains('/');
        if let Some((prev_name, prev_prefixed, _)) = best.get(&key) {
            let prev_wins = if *prev_prefixed == prefixed {
                *prev_name <= name
            } else {
                !*prev_prefixed
            };
            if prev_wins {
                continue;
            }
        }
        let cache_read = valid_rate(
            obj.get("cache_read_input_token_cost")
                .and_then(Value::as_f64),
        )
        .unwrap_or(0.0);
        let cache_write = valid_rate(
            obj.get("cache_creation_input_token_cost")
                .and_then(Value::as_f64),
        )
        .unwrap_or(0.0);
        best.insert(
            key,
            (
                name,
                prefixed,
                PricingEntry {
                    input: round6(input_tok * MILLION),
                    output: round6(output_tok * MILLION),
                    cache_read: round6(cache_read * MILLION),
                    cache_write: round6(cache_write * MILLION),
                },
            ),
        );
    }
    best.into_iter().map(|(k, (_, _, v))| (k, v)).collect()
}

pub(crate) fn parse_models_dev_prices(body: &str) -> BTreeMap<String, PricingEntry> {
    let Ok(Value::Object(providers)) = serde_json::from_str::<Value>(body) else {
        return BTreeMap::new();
    };
    let mut best: HashMap<String, (u8, String, PricingEntry)> = HashMap::new();

    for (provider_id, provider_val) in providers {
        let Some(models_obj) = provider_val
            .as_object()
            .and_then(|p| p.get("models"))
            .and_then(Value::as_object)
        else {
            continue;
        };
        let is_first_party = FIRST_PARTY_PROVIDERS
            .iter()
            .any(|p| p.eq_ignore_ascii_case(&provider_id));
        let rank: u8 = if is_first_party { 2 } else { 1 };

        for (model_id, model_val) in models_obj {
            let Some(cost) = model_val
                .as_object()
                .and_then(|m| m.get("cost"))
                .and_then(Value::as_object)
            else {
                continue;
            };
            let (Some(input), Some(output)) = (
                valid_rate(cost.get("input").and_then(Value::as_f64)),
                valid_rate(cost.get("output").and_then(Value::as_f64)),
            ) else {
                continue;
            };
            // Skip free-tier wrappers and embedding/audio-only models without output pricing.
            if input <= 0.0 || output <= 0.0 {
                continue;
            }
            let key = normalize_model_key(model_id);
            if key.is_empty() {
                continue;
            }
            let entry = PricingEntry {
                input: round6(input),
                output: round6(output),
                cache_read: round6(
                    valid_rate(cost.get("cache_read").and_then(Value::as_f64)).unwrap_or(0.0),
                ),
                cache_write: round6(
                    valid_rate(cost.get("cache_write").and_then(Value::as_f64)).unwrap_or(0.0),
                ),
            };
            match best.get(&key) {
                None => {
                    best.insert(key, (rank, provider_id.clone(), entry));
                }
                Some((prev_rank, prev_prov, prev_entry)) => {
                    let prev_detail = (prev_entry.cache_read > 0.0) as u8
                        + (prev_entry.cache_write > 0.0) as u8;
                    let next_detail =
                        (entry.cache_read > 0.0) as u8 + (entry.cache_write > 0.0) as u8;
                    let replace = rank > *prev_rank
                        || (rank == *prev_rank
                            && (next_detail > prev_detail
                                || (next_detail == prev_detail && provider_id < *prev_prov)));
                    if replace {
                        best.insert(key, (rank, provider_id.clone(), entry));
                    }
                }
            }
        }
    }

    best.into_iter().map(|(k, (_, _, v))| (k, v)).collect()
}

pub(crate) fn merge_sources(
    litellm: &BTreeMap<String, PricingEntry>,
    models_dev: &BTreeMap<String, PricingEntry>,
) -> BTreeMap<String, PricingEntry> {
    let mut merged = litellm.clone();
    for (k, v) in models_dev {
        let next = match merged.get(k) {
            Some(base) => PricingEntry {
                input: v.input,
                output: v.output,
                cache_read: if v.cache_read > 0.0 {
                    v.cache_read
                } else {
                    base.cache_read
                },
                cache_write: if v.cache_write > 0.0 {
                    v.cache_write
                } else {
                    base.cache_write
                },
            },
            None => *v,
        };
        merged.insert(k.clone(), next);
    }
    merged
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_litellm_and_models_dev_and_merges_with_first_party_priority() {
        let litellm_json = r#"{
            "gpt-5.6-sol": {
                "mode": "chat",
                "input_cost_per_token": 0.000004,
                "output_cost_per_token": 0.00002,
                "cache_read_input_token_cost": 0.0000004,
                "cache_creation_input_token_cost": 0.000005
            },
            "openai/gpt-5.6-sol": {
                "mode": "chat",
                "input_cost_per_token": 0.000099,
                "output_cost_per_token": 0.000099
            },
            "text-embedding-3-small": {
                "mode": "embedding",
                "input_cost_per_token": 0.00000002,
                "output_cost_per_token": 0
            }
        }"#;
        let models_dev_json = r#"{
            "freemodel": {
                "models": {
                    "gpt-6.2-sol": { "cost": { "input": 0, "output": 0 } }
                }
            },
            "relay-x": {
                "models": {
                    "gpt-6.2-sol": { "cost": { "input": 9.9, "output": 99 } }
                }
            },
            "openai": {
                "models": {
                    "gpt-6.2-sol": { "cost": { "input": 2, "output": 10, "cache_read": 0.1, "cache_write": 2.5 } },
                    "gpt-5.6-sol": { "cost": { "input": 4, "output": 20, "cache_read": 0.4 } }
                }
            }
        }"#;

        let lite = parse_litellm_prices(litellm_json);
        assert_eq!(lite.len(), 1);
        assert_eq!(lite["gpt-5.6-sol"].input, 4.0);
        assert_eq!(lite["gpt-5.6-sol"].cache_write, 5.0);

        let mdev = parse_models_dev_prices(models_dev_json);
        assert_eq!(mdev["gpt-6.2-sol"].input, 2.0);
        assert_eq!(mdev["gpt-6.2-sol"].output, 10.0);

        let merged = merge_sources(&lite, &mdev);
        assert_eq!(merged["gpt-6.2-sol"].input, 2.0);
        // Preserves litellm's cache_write when models.dev omitted it.
        assert_eq!(merged["gpt-5.6-sol"].cache_write, 5.0);
        assert_eq!(merged["gpt-5.6-sol"].cache_read, 0.4);
    }

    #[test]
    fn extract_etag_reads_last_redirect_header() {
        let hdrs = "HTTP/2 302\r\nlocation: https://x\r\n\r\nHTTP/2 200\r\nETag: W/\"abc123\"\r\n";
        assert_eq!(extract_etag(hdrs).as_deref(), Some("W/\"abc123\""));
    }

    #[test]
    fn cache_freshness_respects_72h_ttl() {
        let mut cache = DiskPricingCache::default();
        cache.checked_at_ms = 1_000_000;
        cache.models_dev.models.insert(
            "gpt-6.2-sol".into(),
            PricingEntry {
                input: 2.0,
                output: 10.0,
                cache_read: 0.1,
                cache_write: 2.5,
            },
        );
        assert!(is_cache_fresh(&cache, 1_000_000 + CACHE_TTL_MS - 1));
        assert!(!is_cache_fresh(&cache, 1_000_000 + CACHE_TTL_MS));
    }
}
