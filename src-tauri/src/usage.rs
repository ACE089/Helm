//! Read-only token history from the local session files of Claude Code, Codex, Antigravity and Pi.
//!
//! Only documented formats are read:
//! - https://code.claude.com/docs/en/claude-directory
//! - https://github.com/openai/codex (local ~/.codex/{sessions,archived_sessions} JSONL / JSONL.ZST)
//! - Google Antigravity (~/.gemini/antigravity*/conversations/*.db & transcript fallback)
//! - https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/session-format.md
//!
//! Only aggregated quarter-hour counts leave this module: no message text, ids or full paths.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;

const QUARTER_MS: i64 = 900_000;
const DAY_MS: i64 = 86_400_000;
const WINDOW_DAYS: i64 = 90;
const LOCAL_DAYS: i64 = 3650;
const ID_CAP: usize = 256;
const MODEL_CAP: usize = 128;
const PROJECT_CAP: usize = 64;
const CODEX_MAX_DEPTH: usize = 4;
const LINE_CAP: usize = 4 * 1024 * 1024;
const MAX_ZSTD_INFLATED: u64 = 1024 * 1024 * 1024;
const BYTE_BUDGET: u64 = 8 * 1024 * 1024 * 1024;
const JS_SAFE: u64 = 9_007_199_254_740_991;

#[derive(Serialize)]
pub struct UsageHistory {
    rows: Vec<Bucket>,
    partial: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Bucket {
    at: i64,
    agent: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    project: Option<String>,
    tokens: u64,
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
    requests: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    cost_usd: Option<f64>,
}

#[derive(Deserialize)]
struct Line {
    #[serde(rename = "type")]
    kind: Option<String>,
    id: Option<String>,
    timestamp: Option<String>,
    cwd: Option<String>,
    model: Option<String>,
    message: Option<Message>,
    usage: Option<Usage>,
}

#[derive(Deserialize)]
struct Message {
    id: Option<String>,
    role: Option<String>,
    model: Option<String>,
    stop_reason: Option<String>,
    usage: Option<Usage>,
}

#[derive(Deserialize)]
struct PiCost {
    total: Option<f64>,
}

#[derive(Deserialize)]
struct Usage {
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    cache_creation_input_tokens: Option<u64>,
    cache_read_input_tokens: Option<u64>,
    input: Option<u64>,
    output: Option<u64>,
    #[serde(rename = "cacheRead")]
    cache_read: Option<u64>,
    #[serde(rename = "cacheWrite")]
    cache_write: Option<u64>,
    #[serde(rename = "totalTokens")]
    total_tokens: Option<u64>,
    cost: Option<PiCost>,
}

#[derive(Deserialize)]
struct CodexLine {
    #[serde(rename = "type")]
    kind: Option<String>,
    timestamp: Option<String>,
    payload: Option<CodexPayload>,
}

#[derive(Deserialize)]
struct CodexPayload {
    #[serde(rename = "type")]
    kind: Option<String>,
    cwd: Option<String>,
    model: Option<String>,
    response_id: Option<String>,
    usage: Option<CodexUsage>,
    info: Option<CodexTokenInfo>,
}

#[derive(Deserialize)]
struct CodexTokenInfo {
    total_token_usage: Option<CodexUsage>,
    last_token_usage: Option<CodexUsage>,
}

#[derive(Deserialize, Default, Clone, Copy)]
struct CodexUsage {
    input_tokens: Option<u64>,
    cached_input_tokens: Option<u64>,
    cache_write_input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    total_tokens: Option<u64>,
}

#[derive(Clone)]
struct Entry {
    at: i64,
    tokens: u64,
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
    requests: u64,
    model: Option<String>,
    project: Option<String>,
    cost_usd: Option<f64>,
    done: bool,
}

#[derive(Default)]
struct Scan {
    claude: HashMap<String, Entry>,
    pi: HashMap<(String, i64), Entry>,
    codex_by_id: HashMap<String, Entry>,
    codex_anon: Vec<Entry>,
    bytes: u64,
    partial: bool,
}

#[derive(Default)]
struct FileCtx {
    project: Option<String>,
    fallback_project: Option<String>,
    model: Option<String>,
    codex_tur: Vec<(Option<String>, Entry)>,
    codex_tc: Vec<Entry>,
    prev_codex_total: Option<(u64, u64, u64, u64, u64)>,
}

#[derive(Clone, Copy, PartialEq)]
enum Source {
    Claude,
    Pi,
    Codex,
}

fn codex_home(home: Option<&Path>) -> Option<PathBuf> {
    if let Ok(custom) = std::env::var("CODEX_HOME") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.is_absolute() {
                return Some(p);
            }
            if let Some(h) = home {
                return Some(h.join(p));
            }
        }
    }
    home.map(|h| h.join(".codex"))
}

#[derive(Clone)]
struct CachedCodexFile {
    size: u64,
    mtime_ms: i64,
    tur: Vec<(Option<String>, Entry)>,
    tc: Vec<Entry>,
}

fn codex_cache() -> &'static Mutex<HashMap<PathBuf, CachedCodexFile>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, CachedCodexFile>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

#[tauri::command]
pub async fn usage_history() -> Result<UsageHistory, String> {
    let claude = crate::projects_root();
    let home = dirs::home_dir();
    let pi = home.as_ref().map(|h| h.join(".pi/agent/sessions"));
    let codex_root = codex_home(home.as_deref());
    let codex_sessions = codex_root.as_ref().map(|r| r.join("sessions"));
    let codex_archived = codex_root.as_ref().map(|r| r.join("archived_sessions"));
    let gemini = crate::usage_antigravity::default_gemini_dir(home.as_deref());
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    tokio::task::spawn_blocking(move || {
        scan_sources(
            &claude,
            pi.as_deref(),
            codex_sessions.as_deref(),
            codex_archived.as_deref(),
            gemini.as_deref(),
            now,
        )
    })
    .await
    .map_err(|_| "用量读取被中断".to_string())
}

#[derive(Deserialize, Serialize, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct HistoryPoint {
    at: i64,
    tokens: u64,
}

const MAX_POINTS: usize = 8640;

#[tauri::command]
pub async fn plugin_usage_history(
    state: tauri::State<'_, crate::commands::AppState>,
    id: String,
) -> Result<Vec<HistoryPoint>, String> {
    if !crate::plugins::is_plugin(&id) {
        return Err("未知的插件".into());
    }
    let launch = crate::commands::acp_launch(&state, &id)
        .await
        .map_err(|_| "插件不可用".to_string())?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let to = now.div_euclid(QUARTER_MS) * QUARTER_MS;
    let from = to - WINDOW_DAYS * DAY_MS;
    let value = crate::acp::plugin_usage_history(&launch, from, to).await?;
    validate_history(&value, from, to)
}

fn validate_history(value: &Value, from: i64, to: i64) -> Result<Vec<HistoryPoint>, String> {
    let invalid = || "插件返回的用量数据无效".to_string();
    let object = value.as_object().filter(|o| o.len() == 1).ok_or_else(invalid)?;
    let rows = object.get("rows").and_then(Value::as_array).ok_or_else(invalid)?;
    if rows.len() > MAX_POINTS {
        return Err(invalid());
    }
    let mut seen = HashSet::new();
    let mut total = 0u64;
    let mut points = Vec::with_capacity(rows.len());
    for row in rows {
        let point: HistoryPoint = serde_json::from_value(row.clone()).map_err(|_| invalid())?;
        if point.at < from
            || point.at >= to
            || point.at.rem_euclid(QUARTER_MS) != 0
            || point.tokens == 0
            || point.tokens > JS_SAFE
            || !seen.insert(point.at)
        {
            return Err(invalid());
        }
        total = total.checked_add(point.tokens).filter(|t| *t <= JS_SAFE).ok_or_else(invalid)?;
        points.push(point);
    }
    points.sort_by_key(|p| p.at);
    Ok(points)
}

#[derive(Default)]
struct Agg {
    tokens: u64,
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
    requests: u64,
    cost_usd: f64,
    has_cost: bool,
}

fn checked_add_safe(target: &mut u64, delta: u64, partial: &mut bool) {
    match target.checked_add(delta) {
        Some(next) if next <= JS_SAFE => *target = next,
        _ => *partial = true,
    }
}

#[cfg(test)]
fn scan(claude: &Path, pi: Option<&Path>, now_ms: i64) -> UsageHistory {
    scan_sources(claude, pi, None, None, None, now_ms)
}

#[cfg(test)]
fn scan_all(claude: &Path, pi: Option<&Path>, codex: Option<&Path>, now_ms: i64) -> UsageHistory {
    scan_sources(claude, pi, codex, None, None, now_ms)
}

fn scan_sources(
    claude: &Path,
    pi: Option<&Path>,
    codex_sessions: Option<&Path>,
    codex_archived: Option<&Path>,
    gemini: Option<&Path>,
    now_ms: i64,
) -> UsageHistory {
    let mut state = Scan::default();
    let oldest = now_ms - LOCAL_DAYS * DAY_MS;
    let stale = SystemTime::UNIX_EPOCH + Duration::from_millis((oldest - DAY_MS).max(0) as u64);
    if claude.is_absolute() && plain_dir(claude) {
        for (file, fallback_project) in claude_files(claude, &mut state) {
            read_file(claude, &file, Source::Claude, fallback_project, stale, oldest, now_ms, &mut state);
        }
    }
    if let Some(pi) = pi.filter(|p| p.is_absolute() && plain_dir(p)) {
        for (file, fallback_project) in pi_files(pi, &mut state) {
            read_file(pi, &file, Source::Pi, fallback_project, stale, oldest, now_ms, &mut state);
        }
    }
    for (root, file) in collect_codex_files(codex_sessions, codex_archived, &mut state) {
        read_file(&root, &file, Source::Codex, None, stale, oldest, now_ms, &mut state);
    }
    let antigravity_entries = if let Some(gemini_dir) = gemini {
        crate::usage_antigravity::scan_antigravity(gemini_dir, oldest, now_ms, &mut state.partial)
    } else {
        Vec::new()
    };

    let mut sums: HashMap<(&'static str, i64, Option<String>, Option<String>), Agg> = HashMap::new();
    let mut partial = state.partial;
    let mut add = |agent: &'static str, entry: &Entry, partial: &mut bool| {
        if entry.tokens == 0 {
            return;
        }
        let key = (
            agent,
            entry.at.div_euclid(QUARTER_MS) * QUARTER_MS,
            entry.model.clone(),
            entry.project.clone(),
        );
        let agg = sums.entry(key).or_default();
        checked_add_safe(&mut agg.tokens, entry.tokens, partial);
        checked_add_safe(&mut agg.input, entry.input, partial);
        checked_add_safe(&mut agg.output, entry.output, partial);
        checked_add_safe(&mut agg.cache_read, entry.cache_read, partial);
        checked_add_safe(&mut agg.cache_write, entry.cache_write, partial);
        checked_add_safe(&mut agg.requests, entry.requests, partial);
        if let Some(cost) = entry.cost_usd.filter(|c| c.is_finite() && *c > 0.0) {
            agg.cost_usd += cost;
            agg.has_cost = true;
        }
    };
    for entry in state.claude.values() {
        add("claude", entry, &mut partial);
    }
    for entry in state.pi.values() {
        add("pi", entry, &mut partial);
    }
    for entry in state.codex_by_id.values() {
        add("codex", entry, &mut partial);
    }
    for entry in &state.codex_anon {
        add("codex", entry, &mut partial);
    }
    for agy in &antigravity_entries {
        let entry = Entry {
            at: agy.at,
            tokens: agy.tokens,
            input: agy.input,
            output: agy.output,
            cache_read: agy.cache_read,
            cache_write: agy.cache_write,
            requests: agy.requests,
            model: agy.model.clone(),
            project: agy.project.clone(),
            cost_usd: None,
            done: true,
        };
        add("antigravity", &entry, &mut partial);
    }
    let mut rows: Vec<Bucket> = sums
        .into_iter()
        .filter(|(_, agg)| agg.tokens > 0)
        .map(|((agent, at, model, project), agg)| Bucket {
            at,
            agent,
            model,
            project,
            tokens: agg.tokens,
            input: agg.input,
            output: agg.output,
            cache_read: agg.cache_read,
            cache_write: agg.cache_write,
            requests: agg.requests,
            cost_usd: agg.has_cost.then_some(agg.cost_usd),
        })
        .collect();
    rows.sort_by(|a, b| (a.at, a.agent, &a.model, &a.project).cmp(&(b.at, b.agent, &b.model, &b.project)));
    UsageHistory { rows, partial }
}

fn plain_dir(dir: &Path) -> bool {
    fs::symlink_metadata(dir).map(|m| m.file_type().is_dir()).unwrap_or(false)
}

fn subdirs(dir: &Path, partial: &mut bool) -> Vec<PathBuf> {
    if !plain_dir(dir) {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(dir) else {
        if dir.exists() {
            *partial = true;
        }
        return Vec::new();
    };
    entries
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .map(|e| e.path())
        .collect()
}

fn jsonl_files(dir: &Path, prefix: &str, partial: &mut bool) -> Vec<PathBuf> {
    if !plain_dir(dir) {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(dir) else {
        if dir.exists() {
            *partial = true;
        }
        return Vec::new();
    };
    entries
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().map(|t| t.is_file()).unwrap_or(false))
        .filter(|e| {
            let name = e.file_name();
            let name = name.to_string_lossy();
            name.starts_with(prefix)
                && name.ends_with(".jsonl")
                && !name.contains(".orphaned-")
                && !name.contains(".superseded-")
        })
        .map(|e| e.path())
        .collect()
}

fn sanitize_label(raw: &str, cap: usize) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > cap
        || trimmed == "."
        || trimmed == ".."
        || trimmed.chars().any(char::is_control)
    {
        return None;
    }
    Some(trimmed.to_string())
}

fn sanitize_model(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "<synthetic>" {
        return None;
    }
    sanitize_label(trimmed, MODEL_CAP)
}

pub(crate) fn project_from_cwd(cwd: &str) -> Option<String> {
    let resolved = crate::worktree::parent_workspace_cwd(cwd.trim());
    let tail = resolved
        .rsplit(['/', '\\'])
        .find(|part| !part.is_empty())?;
    sanitize_label(tail, PROJECT_CAP)
}

fn project_from_dir(path: &Path) -> Option<String> {
    let name = path.file_name()?.to_string_lossy();
    let tail = name
        .trim_matches('-')
        .rsplit('-')
        .find(|part| !part.is_empty())
        .unwrap_or(&name);
    sanitize_label(tail, PROJECT_CAP)
}

fn claude_files(root: &Path, state: &mut Scan) -> Vec<(PathBuf, Option<String>)> {
    let mut files = Vec::new();
    for project in subdirs(root, &mut state.partial) {
        let fallback = project_from_dir(&project);
        for file in jsonl_files(&project, "", &mut state.partial) {
            files.push((file, fallback.clone()));
        }
        for session in subdirs(&project, &mut state.partial) {
            for file in jsonl_files(&session.join("subagents"), "agent-", &mut state.partial) {
                files.push((file, fallback.clone()));
            }
        }
    }
    files
}

fn pi_files(root: &Path, state: &mut Scan) -> Vec<(PathBuf, Option<String>)> {
    let mut files = Vec::new();
    for project in subdirs(root, &mut state.partial) {
        let fallback = project_from_dir(&project);
        for file in jsonl_files(&project, "", &mut state.partial) {
            files.push((file, fallback.clone()));
        }
    }
    files
}

fn codex_log_files(dir: &Path, partial: &mut bool) -> Vec<PathBuf> {
    if !plain_dir(dir) {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(dir) else {
        if dir.exists() {
            *partial = true;
        }
        return Vec::new();
    };
    entries
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().map(|t| t.is_file()).unwrap_or(false))
        .filter(|e| {
            let name = e.file_name();
            let name = name.to_string_lossy();
            (name.ends_with(".jsonl") || name.ends_with(".jsonl.zst"))
                && !name.contains(".orphaned-")
                && !name.contains(".superseded-")
        })
        .map(|e| e.path())
        .collect()
}

fn walk_codex(dir: &Path, depth: usize, max_depth: usize, files: &mut Vec<PathBuf>, partial: &mut bool) {
    files.extend(codex_log_files(dir, partial));
    if depth >= max_depth {
        return;
    }
    for child in subdirs(dir, partial) {
        walk_codex(&child, depth + 1, max_depth, files, partial);
    }
}

fn logical_codex_name(path: &Path) -> Option<(String, bool)> {
    let raw = path.file_name()?.to_string_lossy();
    if let Some(base) = raw.strip_suffix(".zst") {
        Some((base.to_string(), true))
    } else {
        Some((raw.into_owned(), false))
    }
}

fn file_mtime_ms(path: &Path) -> i64 {
    fs::symlink_metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn collect_codex_files(
    sessions: Option<&Path>,
    archived: Option<&Path>,
    state: &mut Scan,
) -> Vec<(PathBuf, PathBuf)> {
    let mut candidates: Vec<(PathBuf, PathBuf)> = Vec::new();
    if let Some(root) = sessions.filter(|p| p.is_absolute() && plain_dir(p)) {
        let mut files = Vec::new();
        walk_codex(root, 0, CODEX_MAX_DEPTH, &mut files, &mut state.partial);
        for file in files {
            candidates.push((root.to_path_buf(), file));
        }
    }
    if let Some(root) = archived.filter(|p| p.is_absolute() && plain_dir(p)) {
        let mut files = Vec::new();
        walk_codex(root, 0, 1, &mut files, &mut state.partial);
        for file in files {
            candidates.push((root.to_path_buf(), file));
        }
    }

    // Deduplicate copies across `sessions` and `archived_sessions` and `.jsonl` vs `.jsonl.zst`:
    // plain `.jsonl` wins over compressed `.jsonl.zst`; ties prefer the newer mtime.
    let mut picked: HashMap<String, (PathBuf, PathBuf, bool, i64)> = HashMap::new();
    for (root, file) in candidates {
        let Some((logical, compressed)) = logical_codex_name(&file) else {
            continue;
        };
        let mtime = file_mtime_ms(&file);
        match picked.get(&logical) {
            None => {
                picked.insert(logical, (root, file, compressed, mtime));
            }
            Some((_, _, prev_compressed, prev_mtime)) => {
                let replace = (*prev_compressed && !compressed)
                    || (*prev_compressed == compressed && mtime > *prev_mtime);
                if replace {
                    picked.insert(logical, (root, file, compressed, mtime));
                }
            }
        }
    }
    let mut result: Vec<(PathBuf, PathBuf)> = picked
        .into_values()
        .map(|(root, file, _, _)| (root, file))
        .collect();
    result.sort_by(|a, b| a.1.cmp(&b.1));
    result
}

fn read_lines<R: Read>(
    reader_src: R,
    source: Source,
    oldest: i64,
    now_ms: i64,
    ctx: &mut FileCtx,
    state: &mut Scan,
) {
    let mut reader = BufReader::with_capacity(64 * 1024, reader_src);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        match read_capped(&mut reader, &mut buf) {
            Ok(None) => break,
            Ok(Some(true)) => state.partial = true,
            Ok(Some(false)) => accept(&buf, source, oldest, now_ms, ctx, state),
            Err(_) => {
                state.partial = true;
                break;
            }
        }
    }
}

fn read_file(
    root: &Path,
    path: &Path,
    source: Source,
    fallback_project: Option<String>,
    stale: SystemTime,
    oldest: i64,
    now_ms: i64,
    state: &mut Scan,
) {
    let Ok(meta) = fs::symlink_metadata(path) else {
        state.partial = true;
        return;
    };
    if !meta.is_file() || meta.modified().map(|m| m < stale).unwrap_or(false) {
        return;
    }
    if state.bytes.saturating_add(meta.len()) > BYTE_BUDGET {
        state.partial = true;
        return;
    }
    state.bytes += meta.len();
    let contained = match (fs::canonicalize(path), fs::canonicalize(root)) {
        (Ok(file), Ok(root)) => file.starts_with(root),
        _ => false,
    };
    if !contained {
        return;
    }

    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);

    if source == Source::Codex {
        if let Ok(cache) = codex_cache().lock() {
            if let Some(hit) = cache
                .get(path)
                .filter(|c| c.size == meta.len() && c.mtime_ms == mtime_ms)
            {
                commit_codex_entries(&hit.tur, &hit.tc, oldest, now_ms, state);
                return;
            }
        }
    }

    let Ok(file) = File::open(path) else {
        state.partial = true;
        return;
    };
    let mut ctx = FileCtx {
        fallback_project,
        ..FileCtx::default()
    };
    let is_zst = source == Source::Codex
        && path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.ends_with(".zst"));
    let scan_oldest = if source == Source::Codex { i64::MIN } else { oldest };
    let scan_now = if source == Source::Codex { i64::MAX } else { now_ms };

    if is_zst {
        match zstd::stream::read::Decoder::new(file.take(meta.len())) {
            Ok(decoder) => {
                read_lines(
                    decoder.take(MAX_ZSTD_INFLATED),
                    source,
                    scan_oldest,
                    scan_now,
                    &mut ctx,
                    state,
                );
            }
            Err(_) => {
                state.partial = true;
                return;
            }
        }
    } else {
        read_lines(file.take(meta.len()), source, scan_oldest, scan_now, &mut ctx, state);
    }

    if source == Source::Codex {
        let (tur, tc) = finalize_codex_file(ctx);
        commit_codex_entries(&tur, &tc, oldest, now_ms, state);
        if let Ok(mut cache) = codex_cache().lock() {
            cache.insert(
                path.to_path_buf(),
                CachedCodexFile {
                    size: meta.len(),
                    mtime_ms,
                    tur,
                    tc,
                },
            );
        }
    }
}

fn finalize_codex_file(mut ctx: FileCtx) -> (Vec<(Option<String>, Entry)>, Vec<Entry>) {
    if !ctx.codex_tur.is_empty() {
        for (_, entry) in &mut ctx.codex_tur {
            if entry.project.is_none() {
                entry.project = ctx.project.clone();
            }
        }
        (ctx.codex_tur, Vec::new())
    } else {
        for entry in &mut ctx.codex_tc {
            if entry.project.is_none() {
                entry.project = ctx.project.clone();
            }
        }
        (Vec::new(), ctx.codex_tc)
    }
}

fn commit_codex_entries(
    tur: &[(Option<String>, Entry)],
    tc: &[Entry],
    oldest: i64,
    now_ms: i64,
    state: &mut Scan,
) {
    if !tur.is_empty() {
        for (id, entry) in tur {
            if entry.at < oldest || entry.at > now_ms {
                continue;
            }
            if let Some(id) = id {
                state.codex_by_id.entry(id.clone()).or_insert_with(|| entry.clone());
            } else {
                state.codex_anon.push(entry.clone());
            }
        }
    } else {
        for entry in tc {
            if entry.at < oldest || entry.at > now_ms {
                continue;
            }
            state.codex_anon.push(entry.clone());
        }
    }
}

/// Returns None at end of file, Some(true) when the line was too long and skipped.
fn read_capped<R: BufRead>(reader: &mut R, buf: &mut Vec<u8>) -> io::Result<Option<bool>> {
    let mut seen = false;
    let mut oversize = false;
    loop {
        let chunk = reader.fill_buf()?;
        if chunk.is_empty() {
            return Ok(if seen { Some(oversize) } else { None });
        }
        seen = true;
        let (take, found) = match chunk.iter().position(|b| *b == b'\n') {
            Some(i) => (i + 1, true),
            None => (chunk.len(), false),
        };
        if !oversize {
            if buf.len() + take > LINE_CAP {
                oversize = true;
                buf.clear();
            } else {
                buf.extend_from_slice(&chunk[..take]);
            }
        }
        reader.consume(take);
        if found {
            return Ok(Some(oversize));
        }
    }
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

fn millis(timestamp: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(timestamp)
        .ok()
        .map(|t| t.timestamp_millis())
}

fn normalize_codex_usage(u: CodexUsage) -> Option<(u64, u64, u64, u64, u64)> {
    let cache_read = u.cached_input_tokens.unwrap_or(0);
    let cache_write = u.cache_write_input_tokens.unwrap_or(0);
    let raw_input = u.input_tokens.unwrap_or(0);
    let input = raw_input.saturating_sub(cache_read.saturating_add(cache_write));
    let output = u.output_tokens.unwrap_or(0);
    let sum = [input, output, cache_read, cache_write]
        .into_iter()
        .try_fold(0u64, |acc, v| acc.checked_add(v))?;
    let total = if sum > 0 {
        sum
    } else {
        u.total_tokens.unwrap_or(0)
    };
    if total == 0 || total > JS_SAFE {
        return None;
    }
    Some((total, input, output, cache_read, cache_write))
}

fn accept(line: &[u8], source: Source, oldest: i64, now_ms: i64, ctx: &mut FileCtx, state: &mut Scan) {
    match source {
        Source::Claude => {
            let has_usage = contains(line, b"\"usage\"");
            if !has_usage && (ctx.project.is_some() || !contains(line, b"\"cwd\"")) {
                return;
            }
            let Ok(parsed) = serde_json::from_slice::<Line>(line) else {
                return;
            };
            if let Some(p) = parsed.cwd.as_deref().and_then(project_from_cwd) {
                ctx.project = Some(p);
            }
            if !has_usage {
                return;
            }
            let Some(at) = parsed.timestamp.as_deref().and_then(millis) else {
                return;
            };
            if at < oldest || at > now_ms || parsed.kind.as_deref() != Some("assistant") {
                return;
            }
            let Some(message) = parsed.message else { return };
            let Some(id) = message.id.filter(|id| !id.is_empty() && id.len() <= ID_CAP) else { return };
            let Some(usage) = message.usage else { return };
            let (Some(input), Some(output)) = (usage.input_tokens, usage.output_tokens) else {
                return;
            };
            let cache_write = usage.cache_creation_input_tokens.unwrap_or(0);
            let cache_read = usage.cache_read_input_tokens.unwrap_or(0);
            let Some(tokens) = [input, output, cache_write, cache_read]
                .into_iter()
                .try_fold(0u64, |sum, v| sum.checked_add(v))
            else {
                return;
            };
            if tokens == 0 {
                return;
            }
            let model = message.model.as_deref().and_then(sanitize_model);
            let next = Entry {
                at,
                tokens,
                input,
                output,
                cache_read,
                cache_write,
                requests: 1,
                model,
                project: ctx.project.as_ref().or(ctx.fallback_project.as_ref()).cloned(),
                cost_usd: None,
                done: message.stop_reason.is_some(),
            };
            let better = match state.claude.get(&id) {
                None => true,
                Some(old) => (next.done, next.output) > (old.done, old.output),
            };
            if better {
                state.claude.insert(id, next);
            }
        }
        Source::Pi => {
            let has_usage = contains(line, b"\"usage\"") || contains(line, b"\"totalTokens\"");
            if !has_usage && (ctx.project.is_some() || !contains(line, b"\"cwd\"")) {
                return;
            }
            let Ok(parsed) = serde_json::from_slice::<Line>(line) else {
                return;
            };
            if let Some(p) = parsed.cwd.as_deref().and_then(project_from_cwd) {
                ctx.project = Some(p);
            }
            if !has_usage {
                return;
            }
            let Some(at) = parsed.timestamp.as_deref().and_then(millis) else {
                return;
            };
            if at < oldest || at > now_ms {
                return;
            }
            let Some(id) = parsed.id.filter(|id| !id.is_empty() && id.len() <= ID_CAP) else { return };
            let (usage_opt, model_raw) = match parsed.kind.as_deref() {
                Some("message") => match parsed.message {
                    Some(m) if m.role.as_deref() == Some("assistant") => (m.usage, m.model.or(parsed.model)),
                    _ => (None, None),
                },
                Some("usage") => (parsed.usage, parsed.model),
                _ => (None, None),
            };
            let Some(usage) = usage_opt else { return };
            let input = usage.input.or(usage.input_tokens).unwrap_or(0);
            let output = usage.output.or(usage.output_tokens).unwrap_or(0);
            let cache_read = usage.cache_read.or(usage.cache_read_input_tokens).unwrap_or(0);
            let cache_write = usage.cache_write.or(usage.cache_creation_input_tokens).unwrap_or(0);
            let parts_sum = [input, output, cache_read, cache_write]
                .into_iter()
                .try_fold(0u64, |sum, v| sum.checked_add(v))
                .unwrap_or(0);
            let total = usage.total_tokens.unwrap_or(parts_sum);
            if total == 0 || total > JS_SAFE {
                return;
            }
            let cost_usd = usage.cost.and_then(|c| c.total).filter(|v| v.is_finite() && *v > 0.0);
            let model = model_raw.as_deref().and_then(sanitize_model);
            state.pi.entry((id, at)).or_insert(Entry {
                at,
                tokens: total,
                input,
                output,
                cache_read,
                cache_write,
                requests: 1,
                model,
                project: ctx.project.as_ref().or(ctx.fallback_project.as_ref()).cloned(),
                cost_usd,
                done: true,
            });
        }
        Source::Codex => {
            if !contains(line, b"\"token_usage_record\"")
                && !contains(line, b"\"token_count\"")
                && !contains(line, b"\"session_meta\"")
                && !contains(line, b"\"turn_context\"")
            {
                return;
            }
            let Ok(parsed) = serde_json::from_slice::<CodexLine>(line) else {
                return;
            };
            let Some(payload) = parsed.payload else { return };
            match parsed.kind.as_deref() {
                Some("session_meta") => {
                    if let Some(p) = payload.cwd.as_deref().and_then(project_from_cwd) {
                        ctx.project = Some(p);
                    }
                    if let Some(m) = payload.model.as_deref().and_then(sanitize_model) {
                        ctx.model = Some(m);
                    }
                }
                Some("turn_context") => {
                    if let Some(p) = payload.cwd.as_deref().and_then(project_from_cwd) {
                        ctx.project = Some(p);
                    }
                    if let Some(m) = payload.model.as_deref().and_then(sanitize_model) {
                        ctx.model = Some(m);
                    }
                }
                Some("token_usage_record") => {
                    let Some(at) = parsed.timestamp.as_deref().and_then(millis) else { return };
                    if at < oldest || at > now_ms {
                        return;
                    }
                    let Some(usage) = payload.usage else { return };
                    let Some((tokens, input, output, cache_read, cache_write)) = normalize_codex_usage(usage) else {
                        return;
                    };
                    let model = payload
                        .model
                        .as_deref()
                        .and_then(sanitize_model)
                        .or_else(|| ctx.model.clone());
                    let id = payload
                        .response_id
                        .filter(|id| !id.is_empty() && id.len() <= ID_CAP);
                    ctx.codex_tur.push((
                        id,
                        Entry {
                            at,
                            tokens,
                            input,
                            output,
                            cache_read,
                            cache_write,
                            requests: 1,
                            model,
                            project: ctx.project.clone(),
                            cost_usd: None,
                            done: true,
                        },
                    ));
                }
                Some("event_msg") if payload.kind.as_deref() == Some("token_count") => {
                    let Some(info) = payload.info else { return };
                    let Some(at) = parsed.timestamp.as_deref().and_then(millis) else { return };
                    if at < oldest || at > now_ms {
                        return;
                    }
                    if let Some(total) = info.total_token_usage {
                        let cur_in = total.input_tokens.unwrap_or(0);
                        let cur_cr = total.cached_input_tokens.unwrap_or(0);
                        let cur_cw = total.cache_write_input_tokens.unwrap_or(0);
                        let cur_out = total.output_tokens.unwrap_or(0);
                        let cur_all = total.total_tokens.unwrap_or(cur_in.saturating_add(cur_out));
                        let delta = match ctx.prev_codex_total {
                            Some((pi, pcr, pcw, po, pa)) => {
                                if cur_all <= pa && cur_in <= pi && cur_out <= po {
                                    return;
                                }
                                CodexUsage {
                                    input_tokens: Some(cur_in.saturating_sub(pi)),
                                    cached_input_tokens: Some(cur_cr.saturating_sub(pcr)),
                                    cache_write_input_tokens: Some(cur_cw.saturating_sub(pcw)),
                                    output_tokens: Some(cur_out.saturating_sub(po)),
                                    total_tokens: Some(cur_all.saturating_sub(pa)),
                                }
                            }
                            None => info.last_token_usage.unwrap_or(total),
                        };
                        ctx.prev_codex_total = Some((cur_in, cur_cr, cur_cw, cur_out, cur_all));
                        let Some((tokens, input, output, cache_read, cache_write)) = normalize_codex_usage(delta) else {
                            return;
                        };
                        ctx.codex_tc.push(Entry {
                            at,
                            tokens,
                            input,
                            output,
                            cache_read,
                            cache_write,
                            requests: 1,
                            model: ctx.model.clone(),
                            project: ctx.project.clone(),
                            cost_usd: None,
                            done: true,
                        });
                    }
                }
                _ => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    static NEXT: AtomicU32 = AtomicU32::new(0);

    struct Temp(PathBuf);

    impl Temp {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!(
                "helm-usage-test-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::SeqCst)
            ));
            fs::create_dir_all(&dir).unwrap();
            Temp(dir)
        }
        fn write(&self, rel: &str, text: &str) {
            let path = self.0.join(rel);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }
    }

    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    const NOW: &str = "2026-05-10T12:00:00Z";
    fn now_ms() -> i64 {
        millis(NOW).unwrap()
    }

    fn rows(h: &UsageHistory, agent: &str) -> Vec<(i64, u64)> {
        h.rows.iter().filter(|r| r.agent == agent).map(|r| (r.at, r.tokens)).collect()
    }

    #[test]
    fn claude_counts_one_final_message_across_files_with_cache_and_meta() {
        let t = Temp::new();
        let partial = r#"{"type":"assistant","cwd":"/work/sample-app","timestamp":"2026-05-10T10:05:00Z","message":{"id":"m1","model":"claude-sonnet-4-6","stop_reason":null,"usage":{"input_tokens":10,"output_tokens":1,"cache_read_input_tokens":5}}}"#;
        let metadata = r#"{"type":"user","cwd":"/work/sample-app/.worktree/removed"}"#;
        let done = r#"{"type":"assistant","timestamp":"2026-05-10T10:05:01Z","message":{"id":"m1","model":"claude-sonnet-4-6","stop_reason":"end_turn","usage":{"input_tokens":10,"output_tokens":20,"cache_creation_input_tokens":3,"cache_read_input_tokens":5}}}"#;
        t.write("projects/a/s1.jsonl", &format!("{partial}\nnot json\n"));
        t.write("projects/a/s1/subagents/agent-x.jsonl", &format!("{metadata}\n{done}\n"));
        t.write("projects/a/s1.jsonl.orphaned", &format!("{done}\n"));
        let h = scan(&t.0.join("projects"), None, now_ms());
        let at = millis("2026-05-10T10:00:00Z").unwrap();
        assert_eq!(rows(&h, "claude"), vec![(at, 38)]);
        let b = &h.rows[0];
        assert_eq!(b.input, 10);
        assert_eq!(b.output, 20);
        assert_eq!(b.cache_write, 3);
        assert_eq!(b.cache_read, 5);
        assert_eq!(b.requests, 1);
        assert_eq!(b.model.as_deref(), Some("claude-sonnet-4-6"));
        assert_eq!(b.project.as_deref(), Some("sample-app"));
        assert!(!h.partial);
    }

    #[test]
    fn claude_skips_malformed_zero_unknown_and_time_boundaries() {
        let t = Temp::new();
        let lines = [
            r#"{"type":"assistant","timestamp":"2026-05-10T10:00:00Z","message":{"id":"neg","usage":{"input_tokens":-1,"output_tokens":2}}}"#,
            r#"{"type":"assistant","timestamp":"2026-05-10T10:00:00Z","message":{"id":"zero","usage":{"input_tokens":0,"output_tokens":0}}}"#,
            r#"{"type":"assistant","timestamp":"2026-05-10T10:00:00Z","message":{"usage":{"input_tokens":1,"output_tokens":2}}}"#,
            r#"{"type":"user","timestamp":"2026-05-10T10:00:00Z","message":{"id":"u","usage":{"input_tokens":1,"output_tokens":2}}}"#,
            r#"{"type":"assistant","timestamp":"2026-05-11T10:00:00Z","message":{"id":"future","usage":{"input_tokens":1,"output_tokens":2}}}"#,
            r#"{"type":"assistant","timestamp":"2015-01-01T10:00:00Z","message":{"id":"old","usage":{"input_tokens":1,"output_tokens":2}}}"#,
            r#"{"type":"assistant","timestamp":"2026-05-10T10:00:00Z","message":{"id":"ok","usage":{"input_tokens":1,"output_tokens":2}}}"#,
        ];
        t.write("projects/a/s.jsonl", &lines.join("\n"));
        t.write("projects/a/deep/x/y/z.jsonl", &lines[6].to_string());
        let h = scan(&t.0.join("projects"), None, now_ms());
        assert_eq!(rows(&h, "claude").iter().map(|r| r.1).sum::<u64>(), 3);
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_projects_and_files_are_not_followed() {
        let t = Temp::new();
        let outside = Temp::new();
        let line = r#"{"type":"assistant","timestamp":"2026-05-10T10:00:00Z","message":{"id":"x","usage":{"input_tokens":1,"output_tokens":2}}}"#;
        outside.write("secret/s.jsonl", line);
        outside.write("file.jsonl", line);
        fs::create_dir_all(t.0.join("projects")).unwrap();
        std::os::unix::fs::symlink(outside.0.join("secret"), t.0.join("projects/linked")).unwrap();
        t.write("projects/real/ok.jsonl", "");
        std::os::unix::fs::symlink(outside.0.join("file.jsonl"), t.0.join("projects/real/link.jsonl")).unwrap();
        let h = scan(&t.0.join("projects"), None, now_ms());
        assert!(h.rows.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_subagents_directory_is_not_followed() {
        let t = Temp::new();
        let outside = Temp::new();
        let line = r#"{"type":"assistant","timestamp":"2026-05-10T10:00:00Z","message":{"id":"x","usage":{"input_tokens":1,"output_tokens":2}}}"#;
        outside.write("agent-a.jsonl", line);
        t.write("projects/a/s1.jsonl", "");
        fs::create_dir_all(t.0.join("projects/a/s1")).unwrap();
        std::os::unix::fs::symlink(&outside.0, t.0.join("projects/a/s1/subagents")).unwrap();
        let h = scan(&t.0.join("projects"), None, now_ms());
        assert!(h.rows.is_empty());
    }

    #[test]
    fn orphaned_and_superseded_names_are_excluded() {
        let t = Temp::new();
        let line = r#"{"type":"assistant","timestamp":"2026-05-10T10:00:00Z","message":{"id":"x","usage":{"input_tokens":1,"output_tokens":2}}}"#;
        let other = r#"{"type":"assistant","timestamp":"2026-05-10T10:00:00Z","message":{"id":"y","usage":{"input_tokens":10,"output_tokens":20}}}"#;
        t.write("projects/a/s1.jsonl", line);
        t.write("projects/a/s1.orphaned-123-foo.jsonl", other);
        t.write("projects/a/s2.superseded-9.jsonl", other);
        let h = scan(&t.0.join("projects"), None, now_ms());
        assert_eq!(rows(&h, "claude").iter().map(|r| r.1).sum::<u64>(), 3);
    }

    #[test]
    fn pi_uses_total_once_and_extracts_breakdown_and_cost() {
        let t = Temp::new();
        let header = r#"{"type":"session","cwd":"/work/sample-app/.worktree/removed/modules/library"}"#;
        let msg = r#"{"type":"message","id":"a1","timestamp":"2026-05-10T09:01:00Z","message":{"role":"assistant","model":"claude-sonnet-4-5","content":[{"type":"text","text":"hi"}],"usage":{"input":5,"output":5,"cacheRead":50,"totalTokens":60,"cost":{"total":0.012}}}}"#;
        let user = r#"{"type":"message","id":"u1","timestamp":"2026-05-10T09:01:00Z","message":{"role":"user","usage":{"totalTokens":999}}}"#;
        let usage = r#"{"type":"usage","id":"b1","timestamp":"2026-05-10T09:20:00Z","usage":{"totalTokens":7}}"#;
        let noid = r#"{"type":"usage","timestamp":"2026-05-10T09:20:00Z","usage":{"totalTokens":100}}"#;
        let other = r#"{"type":"custom","id":"c","timestamp":"2026-05-10T09:20:00Z","usage":{"totalTokens":100}}"#;
        t.write("sessions/p/a.jsonl", &[header, msg, user, usage, noid, other, msg].join("\n"));
        t.write("sessions/p/nested/b.jsonl", msg);
        let h = scan(&t.0.join("none"), Some(&t.0.join("sessions")), now_ms());
        let a = millis("2026-05-10T09:00:00Z").unwrap();
        let b = millis("2026-05-10T09:15:00Z").unwrap();
        assert_eq!(rows(&h, "pi"), vec![(a, 60), (b, 7)]);
        assert!(h.rows.iter().all(|r| r.project.as_deref() == Some("sample-app")));
        assert_eq!(h.rows[0].input, 5);
        assert_eq!(h.rows[0].output, 5);
        assert_eq!(h.rows[0].cache_read, 50);
        assert_eq!(h.rows[0].cost_usd, Some(0.012));
        assert_eq!(h.rows[0].model.as_deref(), Some("claude-sonnet-4-5"));
    }

    #[test]
    fn codex_prefers_token_usage_record_without_double_counting_and_falls_back_to_token_count() {
        let t = Temp::new();
        let modern = [
            r#"{"type":"session_meta","timestamp":"2026-05-10T09:00:00Z","payload":{"cwd":"/work/sample-app/.worktree/removed"}}"#,
            r#"{"type":"token_usage_record","timestamp":"2026-05-10T09:02:00Z","payload":{"response_id":"r1","model":"gpt-5.4","usage":{"input_tokens":1000,"cached_input_tokens":800,"cache_write_input_tokens":0,"output_tokens":50,"total_tokens":1050}}}"#,
            r#"{"type":"event_msg","timestamp":"2026-05-10T09:02:01Z","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":1000,"cached_input_tokens":800,"output_tokens":50,"total_tokens":1050},"last_token_usage":{"input_tokens":1000,"cached_input_tokens":800,"output_tokens":50,"total_tokens":1050}}}}"#,
            r#"{"type":"token_usage_record","timestamp":"2026-05-10T09:03:00Z","payload":{"response_id":"r1","model":"gpt-5.4","usage":{"input_tokens":1000,"cached_input_tokens":800,"cache_write_input_tokens":0,"output_tokens":50,"total_tokens":1050}}}"#,
        ];
        let legacy = [
            r#"{"type":"turn_context","timestamp":"2026-05-10T10:00:00Z","payload":{"cwd":"/Users/dev/LegacyApp","model":"gpt-5.2"}}"#,
            r#"{"type":"event_msg","timestamp":"2026-05-10T10:01:00Z","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":500,"cached_input_tokens":400,"output_tokens":20,"total_tokens":520},"last_token_usage":{"input_tokens":500,"cached_input_tokens":400,"output_tokens":20,"total_tokens":520}}}}"#,
            r#"{"type":"event_msg","timestamp":"2026-05-10T10:02:00Z","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":500,"cached_input_tokens":400,"output_tokens":20,"total_tokens":520},"last_token_usage":{"input_tokens":500,"cached_input_tokens":400,"output_tokens":20,"total_tokens":520}}}}"#,
            r#"{"type":"event_msg","timestamp":"2026-05-10T10:03:00Z","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":900,"cached_input_tokens":700,"output_tokens":50,"total_tokens":950},"last_token_usage":{"input_tokens":400,"cached_input_tokens":300,"output_tokens":30,"total_tokens":430}}}}"#,
        ];
        t.write("codex/2026/05/10/modern.jsonl", &modern.join("\n"));
        t.write("codex/2026/05/10/legacy.jsonl", &legacy.join("\n"));
        let h = scan_all(&t.0.join("none"), None, Some(&t.0.join("codex")), now_ms());
        assert_eq!(h.rows.len(), 2);
        let r0 = &h.rows[0];
        assert_eq!(r0.agent, "codex");
        assert_eq!(r0.tokens, 1050);
        assert_eq!(r0.input, 200);
        assert_eq!(r0.cache_read, 800);
        assert_eq!(r0.output, 50);
        assert_eq!(r0.requests, 1);
        assert_eq!(r0.model.as_deref(), Some("gpt-5.4"));
        assert_eq!(r0.project.as_deref(), Some("sample-app"));

        let r1 = &h.rows[1];
        assert_eq!(r1.tokens, 950);
        assert_eq!(r1.input, 200);
        assert_eq!(r1.cache_read, 700);
        assert_eq!(r1.output, 50);
        assert_eq!(r1.requests, 2);
        assert_eq!(r1.model.as_deref(), Some("gpt-5.2"));
        assert_eq!(r1.project.as_deref(), Some("LegacyApp"));
    }

    #[test]
    fn codex_reads_zst_and_archived_sessions_without_double_counting() {
        let t = Temp::new();
        let archived_lines = [
            r#"{"type":"session_meta","timestamp":"2026-03-10T09:00:00Z","payload":{"cwd":"/Users/dev/OldProj"}}"#,
            r#"{"type":"token_usage_record","timestamp":"2026-03-10T09:05:00Z","payload":{"response_id":"arch-1","model":"gpt-5.6-sol","usage":{"input_tokens":2000,"cached_input_tokens":1500,"output_tokens":100,"total_tokens":2100}}}"#,
        ]
        .join("\n");
        let dup_lines = [
            r#"{"type":"session_meta","timestamp":"2026-05-10T09:00:00Z","payload":{"cwd":"/Users/dev/LiveProj"}}"#,
            r#"{"type":"token_usage_record","timestamp":"2026-05-10T09:05:00Z","payload":{"response_id":"dup-1","model":"gpt-6.1-sol","usage":{"input_tokens":400,"cached_input_tokens":300,"output_tokens":20,"total_tokens":420}}}"#,
        ]
        .join("\n");

        let archived_path = t.0.join("archived/rollout-2026-03-10-old.jsonl.zst");
        fs::create_dir_all(archived_path.parent().unwrap()).unwrap();
        let compressed_arch = zstd::stream::encode_all(archived_lines.as_bytes(), 0).unwrap();
        fs::write(&archived_path, compressed_arch).unwrap();

        // Same rollout present as plain .jsonl in sessions and .jsonl.zst in archived -> counted once
        t.write("sessions/2026/05/10/rollout-dup.jsonl", &dup_lines);
        let compressed_dup = zstd::stream::encode_all(dup_lines.as_bytes(), 0).unwrap();
        fs::write(t.0.join("archived/rollout-dup.jsonl.zst"), compressed_dup).unwrap();

        let h = scan_sources(
            &t.0.join("none"),
            None,
            Some(&t.0.join("sessions")),
            Some(&t.0.join("archived")),
            None,
            now_ms(),
        );
        assert_eq!(h.rows.len(), 2);
        let old = h.rows.iter().find(|r| r.model.as_deref() == Some("gpt-5.6-sol")).unwrap();
        assert_eq!(old.tokens, 2100);
        assert_eq!(old.input, 500);
        assert_eq!(old.cache_read, 1500);
        assert_eq!(old.project.as_deref(), Some("OldProj"));

        let live = h.rows.iter().find(|r| r.model.as_deref() == Some("gpt-6.1-sol")).unwrap();
        assert_eq!(live.tokens, 420);
        assert_eq!(live.requests, 1);
    }

    #[test]
    fn plugin_history_accepts_only_aligned_unique_positive_rows() {
        let from = 90 * DAY_MS;
        let to = from + 10 * QUARTER_MS;
        let ok = serde_json::json!({"rows":[{"at":from + QUARTER_MS,"tokens":5},{"at":from,"tokens":7}]});
        assert_eq!(validate_history(&ok, from, to).unwrap()[0], HistoryPoint { at: from, tokens: 7 });
        let bad = [
            serde_json::json!({"rows":[{"at":to,"tokens":1}]}),
            serde_json::json!({"rows":[{"at":from - QUARTER_MS,"tokens":1}]}),
            serde_json::json!({"rows":[{"at":from + 1,"tokens":1}]}),
            serde_json::json!({"rows":[{"at":from,"tokens":0}]}),
            serde_json::json!({"rows":[{"at":from,"tokens":1},{"at":from,"tokens":2}]}),
            serde_json::json!({"rows":[{"at":from,"tokens":1,"agent":"claude"}]}),
            serde_json::json!({"rows":[{"at":from,"tokens":9_007_199_254_740_992u64}]}),
            serde_json::json!({"rows":[],"agent":"claude"}),
            serde_json::json!({"rows":[{"at":from,"tokens":-1}]}),
        ];
        for value in bad {
            assert!(validate_history(&value, from, to).is_err(), "{value}");
        }
    }

    #[test]
    fn oversize_lines_are_skipped_and_reported_partial() {
        let t = Temp::new();
        let ok = r#"{"type":"assistant","timestamp":"2026-05-10T10:00:00Z","message":{"id":"ok","usage":{"input_tokens":1,"output_tokens":2}}}"#;
        let big = format!("{}\"usage\"", "x".repeat(LINE_CAP + 10));
        t.write("projects/a/s.jsonl", &format!("{big}\n{ok}\n"));
        let h = scan(&t.0.join("projects"), None, now_ms());
        assert_eq!(rows(&h, "claude").len(), 1);
        assert!(h.partial);
    }
}
