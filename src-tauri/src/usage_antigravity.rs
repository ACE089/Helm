//! Read-only usage scanner for Google Antigravity local conversation databases and transcripts.
//!
//! Reads `~/.gemini/{antigravity-cli,antigravity,antigravity-ide,antigravity-idea}/`:
//! - `conversations/<uuid>.db` (SQLite + WAL, protobuf-encoded `steps.metadata` & `gen_metadata.data`)
//! - `conversation_summaries.db` (workspace URI lookup + subagent parent inheritance)
//! - `brain/<uuid>/.system_generated/logs/transcript.jsonl` (fallback when `.db` is absent/empty)

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

const AGY_APP_DATA_DIRS: [&str; 4] = [
    "antigravity-cli",
    "antigravity",
    "antigravity-ide",
    "antigravity-idea",
];
const MAX_WORKSPACE_INHERIT_DEPTH: usize = 16;
const MAX_TRANSCRIPT_BYTES: u64 = 24 * 1024 * 1024;
const TRANSCRIPT_LINE_CAP: usize = 4 * 1024 * 1024;
const MODEL_CAP: usize = 128;
const JS_SAFE: u64 = 9_007_199_254_740_991;

#[derive(Clone, Debug)]
pub(crate) struct AgyUsageEntry {
    pub at: i64,
    pub tokens: u64,
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub requests: u64,
    pub model: Option<String>,
    pub project: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct FileSig {
    size: u64,
    mtime_ms: i64,
    wal_size: u64,
    wal_mtime_ms: i64,
}

#[derive(Clone)]
struct CachedDbSteps {
    sig: FileSig,
    steps: Vec<RawStep>,
    placeholders: HashMap<String, (String, bool)>,
}

#[derive(Clone)]
struct CachedWorkspaceMap {
    sig: FileSig,
    entries: HashMap<String, String>,
}

#[derive(Clone)]
struct RawStep {
    step_index: u32,
    at: i64,
    model: Option<String>,
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
}

fn db_cache() -> &'static Mutex<HashMap<PathBuf, CachedDbSteps>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, CachedDbSteps>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn workspace_cache() -> &'static Mutex<HashMap<PathBuf, CachedWorkspaceMap>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, CachedWorkspaceMap>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn default_gemini_dir(home: Option<&Path>) -> Option<PathBuf> {
    if let Ok(custom) = std::env::var("ANTIGRAVITY_GEMINI_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    home.map(|h| h.join(".gemini"))
}

pub(crate) fn scan_antigravity(
    gemini_dir: &Path,
    oldest: i64,
    now_ms: i64,
    partial: &mut bool,
) -> Vec<AgyUsageEntry> {
    if !gemini_dir.is_absolute() || !is_plain_dir(gemini_dir) {
        return Vec::new();
    }

    let roots: Vec<PathBuf> = AGY_APP_DATA_DIRS
        .iter()
        .map(|sub| gemini_dir.join(sub))
        .filter(|root| is_plain_dir(root))
        .collect();
    if roots.is_empty() {
        return Vec::new();
    }

    let workspace_map = read_workspace_map(&roots);
    let stale = UNIX_EPOCH + Duration::from_millis((oldest - 86_400_000).max(0) as u64);

    // Deduplicate across product roots by (norm_cid, step_index).
    let mut best: HashMap<(String, u32), AgyUsageEntry> = HashMap::new();
    let mut db_cids: HashSet<String> = HashSet::new();
    let mut global_placeholders: HashMap<String, (String, bool)> = HashMap::new();

    for root in &roots {
        let conv_dir = root.join("conversations");
        if !is_plain_dir(&conv_dir) {
            continue;
        }
        let Ok(entries) = fs::read_dir(&conv_dir) else {
            *partial = true;
            continue;
        };
        for entry in entries.filter_map(|e| e.ok()) {
            let Ok(ft) = entry.file_type() else { continue };
            if !ft.is_file() {
                continue;
            }
            let file_name = entry.file_name();
            let name = file_name.to_string_lossy();
            let Some(cid) = uuid_from_db_filename(&name) else {
                continue;
            };
            let path = entry.path();
            let Some(sig) = stat_sqlite_with_wal(&path) else {
                continue;
            };
            if !is_recent(&sig, stale) {
                db_cids.insert(cid);
                continue;
            }
            let fallback_at = sig.wal_mtime_ms.max(sig.mtime_ms);
            match read_conversation_db_cached(&path, &cid, &sig, fallback_at) {
                Some((steps, placeholders)) => {
                    if !steps.is_empty() {
                        db_cids.insert(cid.clone());
                    }
                    merge_global_placeholders(&placeholders, &mut global_placeholders);
                    let project = workspace_map.get(&cid).cloned();
                    merge_steps(&cid, &steps, project.as_deref(), oldest, now_ms, &mut best);
                }
                None => {
                    *partial = true;
                }
            }
        }
    }

    // Fallback to brain/<uuid>/.system_generated/logs/transcript.jsonl for sessions without DB rows.
    for root in &roots {
        let brain_dir = root.join("brain");
        if !is_plain_dir(&brain_dir) {
            continue;
        }
        let Ok(entries) = fs::read_dir(&brain_dir) else {
            continue;
        };
        for entry in entries.filter_map(|e| e.ok()) {
            let Ok(ft) = entry.file_type() else { continue };
            if !ft.is_dir() {
                continue;
            }
            let dir_name = entry.file_name();
            let raw_cid = dir_name.to_string_lossy();
            if !is_uuid(&raw_cid) {
                continue;
            }
            let cid = raw_cid.to_ascii_lowercase();
            if db_cids.contains(&cid) {
                continue;
            }
            let transcript = entry
                .path()
                .join(".system_generated/logs/transcript.jsonl");
            let Ok(meta) = fs::symlink_metadata(&transcript) else {
                continue;
            };
            if !meta.is_file() || meta.len() == 0 {
                continue;
            }
            if meta.modified().map(|m| m < stale).unwrap_or(false) {
                continue;
            }
            let fallback_at = mtime_ms(&meta);
            let steps = read_transcript_steps(&transcript, &cid, fallback_at, partial);
            let project = workspace_map.get(&cid).cloned();
            merge_steps(&cid, &steps, project.as_deref(), oldest, now_ms, &mut best);
        }
    }

    if !global_placeholders.is_empty() {
        for entry in best.values_mut() {
            if let Some(model) = entry.model.as_deref().filter(|m| is_placeholder_model(m)) {
                let key = model.trim().to_ascii_uppercase();
                if let Some((resolved, _)) = global_placeholders.get(&key) {
                    if let Some(normalized) = normalize_agy_model(resolved) {
                        entry.model = Some(normalized);
                    }
                }
            }
        }
    }

    best.into_values().collect()
}

fn merge_global_placeholders(
    local: &HashMap<String, (String, bool)>,
    global: &mut HashMap<String, (String, bool)>,
) {
    for (key, (resolved, is_auth)) in local {
        match global.get(key) {
            None => {
                global.insert(key.clone(), (resolved.clone(), *is_auth));
            }
            Some((_, prev_auth)) if *is_auth && !*prev_auth => {
                global.insert(key.clone(), (resolved.clone(), true));
            }
            _ => {}
        }
    }
}

fn merge_steps(
    cid: &str,
    steps: &[RawStep],
    project: Option<&str>,
    oldest: i64,
    now_ms: i64,
    best: &mut HashMap<(String, u32), AgyUsageEntry>,
) {
    for step in steps {
        if step.at < oldest || step.at > now_ms {
            continue;
        }
        let Some(tokens) = [step.input, step.output, step.cache_read, step.cache_write]
            .into_iter()
            .try_fold(0u64, |acc, v| acc.checked_add(v))
        else {
            continue;
        };
        if tokens == 0 || tokens > JS_SAFE {
            continue;
        }
        let next = AgyUsageEntry {
            at: step.at,
            tokens,
            input: step.input,
            output: step.output,
            cache_read: step.cache_read,
            cache_write: step.cache_write,
            requests: 1,
            model: step.model.clone(),
            project: project.map(str::to_string),
        };
        let key = (cid.to_string(), step.step_index);
        match best.get(&key) {
            None => {
                best.insert(key, next);
            }
            Some(prev) => {
                let replace = (next.tokens, next.model.is_some(), next.project.is_some())
                    > (prev.tokens, prev.model.is_some(), prev.project.is_some());
                if replace {
                    best.insert(key, next);
                }
            }
        }
    }
}

fn is_plain_dir(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|m| m.file_type().is_dir())
        .unwrap_or(false)
}

fn is_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                *b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

fn uuid_from_db_filename(name: &str) -> Option<String> {
    let stem = name.strip_suffix(".db").or_else(|| name.strip_suffix(".DB"))?;
    is_uuid(stem).then(|| stem.to_ascii_lowercase())
}

fn mtime_ms(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn stat_sqlite_with_wal(path: &Path) -> Option<FileSig> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let mut wal_path = path.as_os_str().to_os_string();
    wal_path.push("-wal");
    let wal_meta = fs::symlink_metadata(Path::new(&wal_path)).ok().filter(|m| m.is_file());
    Some(FileSig {
        size: meta.len(),
        mtime_ms: mtime_ms(&meta),
        wal_size: wal_meta.as_ref().map(|m| m.len()).unwrap_or(0),
        wal_mtime_ms: wal_meta.as_ref().map(mtime_ms).unwrap_or(0),
    })
}

fn is_recent(sig: &FileSig, stale: SystemTime) -> bool {
    let stale_ms = stale
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    sig.mtime_ms.max(sig.wal_mtime_ms) >= stale_ms
}

fn open_sqlite_readonly(path: &Path) -> Result<Connection, rusqlite::Error> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(path, flags)?;
    let _ = conn.busy_timeout(Duration::from_millis(1000));
    let _ = conn.execute_batch("PRAGMA query_only = ON;");
    Ok(conn)
}

fn read_workspace_map(roots: &[PathBuf]) -> HashMap<String, String> {
    let mut combined = HashMap::new();
    for root in roots {
        let db_file = root.join("conversation_summaries.db");
        let Some(sig) = stat_sqlite_with_wal(&db_file) else {
            continue;
        };
        if let Ok(cache) = workspace_cache().lock() {
            if let Some(hit) = cache.get(&db_file).filter(|c| c.sig == sig) {
                for (k, v) in &hit.entries {
                    combined.entry(k.clone()).or_insert_with(|| v.clone());
                }
                continue;
            }
        }
        let Ok(conn) = open_sqlite_readonly(&db_file) else {
            continue;
        };
        let mut entries = HashMap::new();
        let mut parents = HashMap::new();

        let query_with_parent = conn.prepare(
            "SELECT conversation_id, workspace_uris, parent_conversation_id FROM conversation_summaries",
        );
        if let Ok(mut stmt) = query_with_parent {
            if let Ok(rows) = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            }) {
                for (cid_opt, uris_opt, parent_opt) in rows.flatten() {
                    let Some(cid) = cid_opt
                        .map(|s| s.trim().to_ascii_lowercase())
                        .filter(|s| !s.is_empty())
                    else {
                        continue;
                    };
                    if let Some(proj) = uris_opt.as_deref().and_then(parse_workspace_uris) {
                        entries.entry(cid.clone()).or_insert(proj);
                    }
                    if let Some(parent) = parent_opt
                        .map(|s| s.trim().to_ascii_lowercase())
                        .filter(|p| !p.is_empty() && *p != cid)
                    {
                        parents.entry(cid).or_insert(parent);
                    }
                }
            }
        } else if let Ok(mut stmt) = conn.prepare(
            "SELECT conversation_id, workspace_uris FROM conversation_summaries WHERE workspace_uris IS NOT NULL AND workspace_uris != ''",
        ) {
            if let Ok(rows) = stmt.query_map([], |row| {
                Ok((row.get::<_, Option<String>>(0)?, row.get::<_, Option<String>>(1)?))
            }) {
                for (cid_opt, uris_opt) in rows.flatten() {
                    let Some(cid) = cid_opt
                        .map(|s| s.trim().to_ascii_lowercase())
                        .filter(|s| !s.is_empty())
                    else {
                        continue;
                    };
                    if let Some(proj) = uris_opt.as_deref().and_then(parse_workspace_uris) {
                        entries.entry(cid).or_insert(proj);
                    }
                }
            }
        }

        if let Ok(mut stmt) =
            conn.prepare("SELECT conversation_id, parent_id FROM conversation_parents")
        {
            if let Ok(rows) = stmt.query_map([], |row| {
                Ok((row.get::<_, Option<String>>(0)?, row.get::<_, Option<String>>(1)?))
            }) {
                for (cid_opt, parent_opt) in rows.flatten() {
                    let (Some(cid), Some(parent)) = (
                        cid_opt
                            .map(|s| s.trim().to_ascii_lowercase())
                            .filter(|s| !s.is_empty()),
                        parent_opt
                            .map(|s| s.trim().to_ascii_lowercase())
                            .filter(|s| !s.is_empty()),
                    ) else {
                        continue;
                    };
                    if cid != parent {
                        parents.entry(cid).or_insert(parent);
                    }
                }
            }
        }

        // Inherit workspace from parent chain for subagents without direct workspace_uris.
        let child_ids: Vec<String> = parents.keys().cloned().collect();
        for id in child_ids {
            if entries.contains_key(&id) {
                continue;
            }
            let mut visited = HashSet::new();
            visited.insert(id.clone());
            let mut cur = parents.get(&id).cloned();
            for _ in 0..MAX_WORKSPACE_INHERIT_DEPTH {
                let Some(parent_id) = cur else { break };
                if let Some(inherited) = entries.get(&parent_id).cloned() {
                    entries.insert(id.clone(), inherited);
                    break;
                }
                if !visited.insert(parent_id.clone()) {
                    break;
                }
                cur = parents.get(&parent_id).cloned();
            }
        }

        for (k, v) in &entries {
            combined.entry(k.clone()).or_insert_with(|| v.clone());
        }
        if let Ok(mut cache) = workspace_cache().lock() {
            if cache.len() >= 16 {
                cache.clear();
            }
            cache.insert(db_file, CachedWorkspaceMap { sig, entries });
        }
    }
    combined
}

fn parse_workspace_uris(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
        if let Some(arr) = val.as_array() {
            for item in arr {
                if let Some(s) = item.as_str().and_then(project_from_uri_or_path) {
                    return Some(s);
                }
            }
            return None;
        }
        if let Some(s) = val.as_str() {
            return project_from_uri_or_path(s);
        }
    }
    project_from_uri_or_path(trimmed)
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn project_from_uri_or_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let stripped = if let Some(rest) = trimmed
        .strip_prefix("file://localhost")
        .or_else(|| trimmed.strip_prefix("FILE://localhost"))
    {
        percent_decode(rest)
    } else if let Some(rest) = trimmed
        .strip_prefix("file://")
        .or_else(|| trimmed.strip_prefix("FILE://"))
    {
        percent_decode(rest)
    } else {
        trimmed.to_string()
    };
    crate::usage::project_from_cwd(&stripped)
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

fn read_conversation_db_cached(
    path: &Path,
    norm_cid: &str,
    sig: &FileSig,
    fallback_at: i64,
) -> Option<(Vec<RawStep>, HashMap<String, (String, bool)>)> {
    if let Ok(cache) = db_cache().lock() {
        if let Some(hit) = cache.get(path).filter(|c| c.sig == *sig) {
            return Some((hit.steps.clone(), hit.placeholders.clone()));
        }
    }
    let (steps, placeholders) = read_conversation_db(path, norm_cid, fallback_at)?;
    if let Ok(mut cache) = db_cache().lock() {
        cache.insert(
            path.to_path_buf(),
            CachedDbSteps {
                sig: sig.clone(),
                steps: steps.clone(),
                placeholders: placeholders.clone(),
            },
        );
    }
    Some((steps, placeholders))
}

fn read_conversation_db(
    path: &Path,
    norm_cid: &str,
    fallback_at: i64,
) -> Option<(Vec<RawStep>, HashMap<String, (String, bool)>)> {
    let conn = open_sqlite_readonly(path).ok()?;

    let mut gen_map: HashMap<u32, ProtoGenMetadata> = HashMap::new();
    let mut placeholder_map: HashMap<String, String> = HashMap::new();
    let mut authoritative: HashSet<String> = HashSet::new();

    if let Ok(mut stmt) = conn.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx ASC") {
        if let Ok(rows) = stmt.query_map([], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, Option<Vec<u8>>>(1)?))
        }) {
            for (idx_raw, data_opt) in rows.flatten() {
                let (Ok(idx), Some(data)) = (u32::try_from(idx_raw), data_opt) else {
                    continue;
                };
                if let Some(decoded) = decode_gen_metadata(&data) {
                    merge_gen_placeholder(&decoded, &mut placeholder_map, &mut authoritative);
                    gen_map.insert(idx, decoded);
                }
            }
        }
    }

    let exported_placeholders: HashMap<String, (String, bool)> = placeholder_map
        .iter()
        .map(|(k, v)| (k.clone(), (v.clone(), authoritative.contains(k))))
        .collect();

    let Ok(mut step_stmt) =
        conn.prepare("SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx ASC")
    else {
        return Some((Vec::new(), exported_placeholders));
    };
    let Ok(step_rows) = step_stmt.query_map([], |row| {
        Ok((row.get::<_, i64>(0)?, row.get::<_, Option<Vec<u8>>>(1)?))
    }) else {
        return Some((Vec::new(), exported_placeholders));
    };

    let mut extracted = Vec::new();
    for (idx_raw, blob_opt) in step_rows.flatten() {
        let (Ok(idx), Some(blob)) = (u32::try_from(idx_raw), blob_opt) else {
            continue;
        };
        let meta = decode_step_metadata(&blob, idx);
        if let Some(origin) = meta.origin_cascade_id.as_deref() {
            if origin != norm_cid {
                continue;
            }
        }
        let Some(usage) = meta.model_usage.as_ref() else {
            continue;
        };
        if usage.input_tokens == 0 && usage.output_tokens == 0 && usage.cache_read_tokens == 0 {
            continue;
        }
        let gen = match_step_gen_metadata(&meta, &gen_map);
        let raw_model = resolve_model_name(
            gen.and_then(|g| g.response_model.as_deref()),
            usage
                .model
                .as_deref()
                .or(meta.generator_model.as_deref())
                .or_else(|| gen.and_then(|g| g.model.as_deref())),
            gen.and_then(|g| g.extra_model_enum.as_deref()),
            gen.and_then(|g| g.model_display_name.as_deref()),
            &placeholder_map,
        );
        let at = meta
            .finished_generating_at_ms
            .or(meta.completed_at_ms)
            .or(meta.created_at_ms)
            .unwrap_or(fallback_at);
        extracted.push(RawStep {
            step_index: meta.step_index,
            at,
            model: raw_model.and_then(|m| normalize_agy_model(&m)),
            input: usage.input_tokens,
            output: usage.output_tokens,
            cache_read: usage.cache_read_tokens,
            cache_write: 0,
        });
    }

    infer_neighbor_models(&mut extracted);
    Some((extracted, exported_placeholders))
}

fn infer_neighbor_models(steps: &mut [RawStep]) {
    let resolved: Vec<Option<String>> = steps
        .iter()
        .map(|s| {
            s.model
                .as_ref()
                .filter(|m| !is_placeholder_model(m))
                .cloned()
        })
        .collect();
    for i in 0..steps.len() {
        if resolved[i].is_some() {
            continue;
        }
        let left = (0..i).rev().find_map(|p| resolved[p].clone());
        let inferred = left.or_else(|| ((i + 1)..steps.len()).find_map(|n| resolved[n].clone()));
        if let Some(m) = inferred {
            steps[i].model = Some(m);
        }
    }
}

fn read_transcript_steps(
    path: &Path,
    norm_cid: &str,
    fallback_at: i64,
    partial: &mut bool,
) -> Vec<RawStep> {
    let Ok(file) = File::open(path) else {
        *partial = true;
        return Vec::new();
    };
    let mut reader = BufReader::with_capacity(64 * 1024, file.take(MAX_TRANSCRIPT_BYTES));
    let mut buf = Vec::new();
    let mut steps = Vec::new();
    let mut line_index = 0u32;
    let empty_map = HashMap::new();

    loop {
        buf.clear();
        match read_line_capped(&mut reader, &mut buf, TRANSCRIPT_LINE_CAP) {
            Ok(None) => break,
            Ok(Some(true)) => {
                *partial = true;
                continue;
            }
            Ok(Some(false)) => {}
            Err(_) => {
                *partial = true;
                break;
            }
        }
        if !contains_bytes(&buf, b"_tokens\"") {
            continue;
        }
        let Ok(val) = serde_json::from_slice::<Value>(&buf) else {
            continue;
        };
        let Some(obj) = val.as_object() else { continue };
        if let Some(origin) = obj
            .get("origin_cascade_id")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
        {
            if origin != norm_cid {
                continue;
            }
        }
        let input = obj.get("input_tokens").and_then(Value::as_u64).unwrap_or(0);
        let output = obj.get("output_tokens").and_then(Value::as_u64).unwrap_or(0);
        let cache_read = obj
            .get("cache_read_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let cache_write = obj
            .get("cache_write_tokens")
            .and_then(Value::as_u64)
            .or_else(|| obj.get("cache_creation_tokens").and_then(Value::as_u64))
            .unwrap_or(0);
        if input == 0 && output == 0 && cache_read == 0 && cache_write == 0 {
            continue;
        }
        let step_index = obj
            .get("step_index")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())
            .unwrap_or_else(|| {
                let idx = line_index;
                line_index = line_index.saturating_add(1);
                idx
            });
        let raw_model = resolve_model_name(
            obj.get("response_model").and_then(Value::as_str),
            obj.get("model").and_then(Value::as_str),
            None,
            obj.get("model_display_name").and_then(Value::as_str),
            &empty_map,
        );
        let at = obj
            .get("created_at")
            .and_then(Value::as_str)
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|dt| dt.timestamp_millis())
            .unwrap_or(fallback_at);
        steps.push(RawStep {
            step_index,
            at,
            model: raw_model.and_then(|m| normalize_agy_model(&m)),
            input,
            output,
            cache_read,
            cache_write,
        });
    }

    infer_neighbor_models(&mut steps);
    steps
}

fn read_line_capped<R: BufRead>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    cap: usize,
) -> std::io::Result<Option<bool>> {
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
            if buf.len() + take > cap {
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

fn contains_bytes(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

// ---------- Minimal Protobuf Wire Decoder for Antigravity ----------

#[derive(Default)]
struct ProtoModelUsage {
    model: Option<String>,
    input_tokens: u64,
    output_tokens: u64,
    cache_read_tokens: u64,
    request_id: Option<String>,
}

struct ProtoStepMetadata {
    created_at_ms: Option<i64>,
    finished_generating_at_ms: Option<i64>,
    completed_at_ms: Option<i64>,
    model_usage: Option<ProtoModelUsage>,
    generator_model: Option<String>,
    step_index: u32,
    gen_metadata_idx: Option<u32>,
    origin_cascade_id: Option<String>,
}

#[derive(Default)]
struct ProtoGenMetadata {
    model: Option<String>,
    response_model: Option<String>,
    model_display_name: Option<String>,
    usage: Option<ProtoModelUsage>,
    extra_model_enum: Option<String>,
}

fn read_varint(buf: &[u8], off: &mut usize, limit: usize) -> u64 {
    if *off >= limit {
        return 0;
    }
    let first = buf[*off];
    if first < 0x80 {
        *off += 1;
        return first as u64;
    }
    let mut value = 0u64;
    let mut shift = 0u32;
    for _ in 0..10 {
        if *off >= limit {
            break;
        }
        let byte = buf[*off];
        *off += 1;
        value |= ((byte & 0x7f) as u64).wrapping_shl(shift);
        if byte & 0x80 == 0 {
            return value;
        }
        shift += 7;
    }
    while *off < limit {
        let byte = buf[*off];
        *off += 1;
        if byte & 0x80 == 0 {
            break;
        }
    }
    value
}

fn read_sub_limit(buf: &[u8], off: &mut usize, limit: usize) -> usize {
    let len = (read_varint(buf, off, limit) as u32) as usize;
    (*off).saturating_add(len).min(limit)
}

fn read_pb_string(buf: &[u8], off: &mut usize, limit: usize) -> String {
    let end = read_sub_limit(buf, off, limit);
    let text = if end > *off {
        String::from_utf8_lossy(&buf[*off..end]).into_owned()
    } else {
        String::new()
    };
    *off = end;
    text
}

fn skip_field(buf: &[u8], off: &mut usize, wire_type: u32, limit: usize) {
    match wire_type {
        0 => {
            let _ = read_varint(buf, off, limit);
        }
        1 => *off = (*off).saturating_add(8).min(limit),
        2 => *off = read_sub_limit(buf, off, limit),
        3 => {
            while *off < limit {
                let tag = read_varint(buf, off, limit) as u32;
                let wt = tag & 7;
                if wt == 4 {
                    break;
                }
                skip_field(buf, off, wt, limit);
            }
        }
        4 => {}
        5 => *off = (*off).saturating_add(4).min(limit),
        _ => *off = limit,
    }
}

fn read_timestamp_ms(buf: &[u8], off: &mut usize, limit: usize) -> Option<i64> {
    let end = read_sub_limit(buf, off, limit);
    let mut seconds = 0i64;
    let mut nanos = 0i32;
    while *off < end {
        let tag = read_varint(buf, off, end) as u32;
        let fn_num = tag >> 3;
        let wt = tag & 7;
        if fn_num == 1 && wt == 0 {
            seconds = read_varint(buf, off, end) as i64;
        } else if fn_num == 2 && wt == 0 {
            nanos = read_varint(buf, off, end) as i32;
        } else {
            skip_field(buf, off, wt, end);
        }
    }
    *off = end;
    if seconds <= 0 {
        return None;
    }
    Some(seconds.saturating_mul(1000).saturating_add((nanos / 1_000_000) as i64))
}

fn decode_model_usage(buf: &[u8], off: &mut usize, limit: usize) -> ProtoModelUsage {
    let end = read_sub_limit(buf, off, limit);
    let mut out = ProtoModelUsage::default();
    while *off < end {
        let tag = read_varint(buf, off, end) as u32;
        let fn_num = tag >> 3;
        let wt = tag & 7;
        match (fn_num, wt) {
            (1, 0) => out.model = decode_model_enum(read_varint(buf, off, end)),
            (1, 2) => {
                let text = read_pb_string(buf, off, end);
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    out.model = Some(trimmed.to_string());
                }
            }
            (2, 0) => out.input_tokens = read_varint(buf, off, end),
            (3, 0) => out.output_tokens = read_varint(buf, off, end),
            (5, 0) => out.cache_read_tokens = read_varint(buf, off, end),
            (7 | 11, 2) => {
                let text = read_pb_string(buf, off, end);
                let trimmed = text.trim();
                if !trimmed.is_empty() && out.request_id.is_none() {
                    out.request_id = Some(trimmed.to_string());
                }
            }
            _ => skip_field(buf, off, wt, end),
        }
    }
    *off = end;
    out
}

fn decode_step_metadata(buf: &[u8], fallback_idx: u32) -> ProtoStepMetadata {
    let mut off = 0usize;
    let limit = buf.len();
    let mut out = ProtoStepMetadata {
        created_at_ms: None,
        finished_generating_at_ms: None,
        completed_at_ms: None,
        model_usage: None,
        generator_model: None,
        step_index: fallback_idx,
        gen_metadata_idx: None,
        origin_cascade_id: None,
    };
    while off < limit {
        let tag = read_varint(buf, &mut off, limit) as u32;
        let fn_num = tag >> 3;
        let wt = tag & 7;
        if fn_num == 0 {
            break;
        }
        match (fn_num, wt) {
            (1, 2) => out.created_at_ms = read_timestamp_ms(buf, &mut off, limit),
            (7, 2) => out.finished_generating_at_ms = read_timestamp_ms(buf, &mut off, limit),
            (8, 2) => out.completed_at_ms = read_timestamp_ms(buf, &mut off, limit),
            (9, 2) => out.model_usage = Some(decode_model_usage(buf, &mut off, limit)),
            (11, 0) => out.generator_model = decode_model_enum(read_varint(buf, &mut off, limit)),
            (20, 2) => {
                let sub_end = read_sub_limit(buf, &mut off, limit);
                while off < sub_end {
                    let s_tag = read_varint(buf, &mut off, sub_end) as u32;
                    let s_fn = s_tag >> 3;
                    let s_wt = s_tag & 7;
                    match (s_fn, s_wt) {
                        (2, 0) => out.step_index = read_varint(buf, &mut off, sub_end) as u32,
                        (3, 0) => {
                            out.gen_metadata_idx = Some(read_varint(buf, &mut off, sub_end) as u32)
                        }
                        (4, 2) => {
                            let cid = read_pb_string(buf, &mut off, sub_end);
                            let trimmed = cid.trim().to_ascii_lowercase();
                            if !trimmed.is_empty() {
                                out.origin_cascade_id = Some(trimmed);
                            }
                        }
                        _ => skip_field(buf, &mut off, s_wt, sub_end),
                    }
                }
                off = sub_end;
            }
            _ => skip_field(buf, &mut off, wt, limit),
        }
    }
    out
}

fn decode_string_map_entry(buf: &[u8], off: &mut usize, limit: usize) -> (String, String) {
    let end = read_sub_limit(buf, off, limit);
    let mut k = String::new();
    let mut v = String::new();
    while *off < end {
        let tag = read_varint(buf, off, end) as u32;
        let fn_num = tag >> 3;
        let wt = tag & 7;
        match (fn_num, wt) {
            (1, 2) => k = read_pb_string(buf, off, end),
            (2, 2) => v = read_pb_string(buf, off, end),
            _ => skip_field(buf, off, wt, end),
        }
    }
    *off = end;
    (k, v)
}

fn decode_gen_metadata(buf: &[u8]) -> Option<ProtoGenMetadata> {
    let mut off = 0usize;
    let limit = buf.len();
    while off < limit {
        let tag = read_varint(buf, &mut off, limit) as u32;
        let fn_num = tag >> 3;
        let wt = tag & 7;
        if fn_num == 0 {
            break;
        }
        if fn_num == 1 && wt == 2 {
            let end = read_sub_limit(buf, &mut off, limit);
            let mut out = ProtoGenMetadata::default();
            while off < end {
                let c_tag = read_varint(buf, &mut off, end) as u32;
                let c_fn = c_tag >> 3;
                let c_wt = c_tag & 7;
                if c_fn == 0 {
                    break;
                }
                match (c_fn, c_wt) {
                    (3, 0) => out.model = decode_model_enum(read_varint(buf, &mut off, end)),
                    (4, 2) => out.usage = Some(decode_model_usage(buf, &mut off, end)),
                    (19, 2) => {
                        let text = read_pb_string(buf, &mut off, end);
                        let trimmed = text.trim();
                        if !trimmed.is_empty() {
                            out.response_model = Some(trimmed.to_string());
                        }
                    }
                    (20, 2) => {
                        let (k, v) = decode_string_map_entry(buf, &mut off, end);
                        if k == "model_enum" && !v.trim().is_empty() {
                            out.extra_model_enum = Some(v.trim().to_string());
                        }
                    }
                    (21, 2) => {
                        let text = read_pb_string(buf, &mut off, end);
                        let trimmed = text.trim();
                        if !trimmed.is_empty() {
                            out.model_display_name = Some(trimmed.to_string());
                        }
                    }
                    _ => skip_field(buf, &mut off, c_wt, end),
                }
            }
            return Some(out);
        }
        skip_field(buf, &mut off, wt, limit);
    }
    None
}

fn match_step_gen_metadata<'a>(
    meta: &ProtoStepMetadata,
    gen_map: &'a HashMap<u32, ProtoGenMetadata>,
) -> Option<&'a ProtoGenMetadata> {
    let candidate_idx = meta.gen_metadata_idx.unwrap_or(0);
    let gen = gen_map.get(&candidate_idx)?;
    let step_usage = meta.model_usage.as_ref()?;
    let gen_usage = gen.usage.as_ref()?;
    if let (Some(a), Some(b)) = (step_usage.request_id.as_deref(), gen_usage.request_id.as_deref())
    {
        return (a == b).then_some(gen);
    }
    let has_tokens = step_usage.input_tokens > 0
        || step_usage.output_tokens > 0
        || step_usage.cache_read_tokens > 0;
    (has_tokens
        && step_usage.input_tokens == gen_usage.input_tokens
        && step_usage.output_tokens == gen_usage.output_tokens
        && step_usage.cache_read_tokens == gen_usage.cache_read_tokens)
        .then_some(gen)
}

fn is_placeholder_model(model: &str) -> bool {
    let trimmed = model.trim();
    let Some(rest) = trimmed
        .strip_prefix("MODEL_PLACEHOLDER_")
        .or_else(|| trimmed.strip_prefix("model_placeholder_"))
    else {
        return trimmed
            .to_ascii_uppercase()
            .starts_with("MODEL_PLACEHOLDER_");
    };
    !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn decode_model_enum(raw: u64) -> Option<String> {
    let num = raw as u32;
    if num == 0 {
        return None;
    }
    if let Some(known) = known_model_enum(num) {
        return Some(known.to_string());
    }
    let key = if num >= 1000 {
        format!("MODEL_PLACEHOLDER_M{}", num - 1000)
    } else {
        format!("MODEL_PLACEHOLDER_M{num}")
    };
    Some(
        static_placeholder_model(&key)
            .map(str::to_string)
            .unwrap_or(key),
    )
}

fn known_model_enum(num: u32) -> Option<&'static str> {
    match num {
        246 => Some("gemini-2.5-pro"),
        281 => Some("claude-4-sonnet"),
        282 => Some("claude-4-sonnet-thinking"),
        290 => Some("claude-4-opus"),
        291 => Some("claude-4-opus-thinking"),
        312 => Some("gemini-2.5-flash"),
        313 => Some("gemini-2.5-flash-thinking"),
        330 => Some("gemini-2.5-flash-lite"),
        333 => Some("claude-sonnet-4-5"),
        334 => Some("claude-sonnet-4-5-thinking"),
        340 => Some("claude-haiku-4-5"),
        341 => Some("claude-haiku-4-5-thinking"),
        342 => Some("gpt-oss-120b-medium"),
        _ => None,
    }
}

fn static_placeholder_model(upper: &str) -> Option<&'static str> {
    match upper {
        "MODEL_PLACEHOLDER_M532"
        | "MODEL_PLACEHOLDER_M534"
        | "MODEL_PLACEHOLDER_M535"
        | "MODEL_PLACEHOLDER_M537" => Some("gemini-4-neon"),
        "MODEL_PLACEHOLDER_M525" | "MODEL_PLACEHOLDER_M528" | "MODEL_PLACEHOLDER_M530" => {
            Some("gemini-4-hydrogen")
        }
        "MODEL_PLACEHOLDER_M427" => Some("gemini-4-carbon"),
        "MODEL_PLACEHOLDER_M417"
        | "MODEL_PLACEHOLDER_M418"
        | "MODEL_PLACEHOLDER_M419"
        | "MODEL_PLACEHOLDER_M681" => Some("gemini-4-argon"),
        "MODEL_PLACEHOLDER_M318" | "MODEL_PLACEHOLDER_M320" | "MODEL_PLACEHOLDER_M322" => {
            Some("gemini-3.8-flash")
        }
        "MODEL_PLACEHOLDER_M406" => Some("claude-opus-5-5-max"),
        "MODEL_PLACEHOLDER_M402" => Some("claude-opus-5-5-high"),
        "MODEL_PLACEHOLDER_M401" => Some("claude-opus-5-5-medium"),
        "MODEL_PLACEHOLDER_M400" => Some("claude-opus-5-5-low"),
        "MODEL_PLACEHOLDER_M368" => Some("claude-opus-5-5"),
        "MODEL_PLACEHOLDER_M407" => Some("claude-sonnet-5-5-max"),
        "MODEL_PLACEHOLDER_M405" => Some("claude-sonnet-5-5-high"),
        "MODEL_PLACEHOLDER_M404" => Some("claude-sonnet-5-5-medium"),
        "MODEL_PLACEHOLDER_M403" => Some("claude-sonnet-5-5-low"),
        "MODEL_PLACEHOLDER_M26" => Some("claude-opus-4-6-thinking"),
        "MODEL_PLACEHOLDER_M35" => Some("claude-sonnet-4-6"),
        "MODEL_PLACEHOLDER_M12" => Some("claude-opus-4-5-thinking"),
        "MODEL_PLACEHOLDER_M11" => Some("claude-opus-4-5"),
        "MODEL_PLACEHOLDER_M37" | "MODEL_PLACEHOLDER_M36" => Some("gemini-3.1-pro"),
        "MODEL_PLACEHOLDER_M50" => Some("gemini-3.1-flash-lite"),
        "MODEL_PLACEHOLDER_M47" | "MODEL_PLACEHOLDER_M18" => Some("gemini-3-flash"),
        "MODEL_GOOGLE_GEMINI_HELIUM" | "MODEL_GEMINI_HELIUM" => Some("gemini-helium"),
        "MODEL_GOOGLE_GEMINI_2_5_PRO" => Some("gemini-2.5-pro"),
        "MODEL_GOOGLE_GEMINI_2_5_FLASH" | "MODEL_GOOGLE_GEMINI_2_5_FLASH_THINKING" => {
            Some("gemini-2.5-flash")
        }
        "MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE" => Some("gemini-2.5-flash-lite"),
        "MODEL_OPENAI_GPT_OSS_120B_MEDIUM" => Some("gpt-oss-120b-medium"),
        _ => None,
    }
}

fn merge_gen_placeholder(
    gen: &ProtoGenMetadata,
    placeholder_map: &mut HashMap<String, String>,
    authoritative: &mut HashSet<String>,
) {
    let empty = HashMap::new();
    let Some(resolved) = resolve_model_name(
        gen.response_model.as_deref(),
        gen.usage
            .as_ref()
            .and_then(|u| u.model.as_deref())
            .or(gen.model.as_deref()),
        gen.extra_model_enum.as_deref(),
        gen.model_display_name.as_deref(),
        &empty,
    ) else {
        return;
    };
    if is_placeholder_model(&resolved) {
        return;
    }
    let has_response_model = gen
        .response_model
        .as_deref()
        .map(str::trim)
        .is_some_and(|r| !r.is_empty() && !is_placeholder_model(r));
    for raw in [
        gen.extra_model_enum.as_deref(),
        gen.model.as_deref(),
        gen.usage.as_ref().and_then(|u| u.model.as_deref()),
    ]
    .into_iter()
    .flatten()
    {
        if !is_placeholder_model(raw) {
            continue;
        }
        let key = raw.trim().to_ascii_uppercase();
        if !placeholder_map.contains_key(&key)
            || (has_response_model && !authoritative.contains(&key))
        {
            placeholder_map.insert(key.clone(), resolved.clone());
            if has_response_model {
                authoritative.insert(key);
            }
        }
    }
}

fn clean_opt(s: Option<&str>) -> Option<&str> {
    s.map(str::trim).filter(|v| !v.is_empty())
}

fn resolve_model_name(
    response_model: Option<&str>,
    model: Option<&str>,
    extra_model_enum: Option<&str>,
    display_name: Option<&str>,
    placeholder_map: &HashMap<String, String>,
) -> Option<String> {
    if let Some(resp) = clean_opt(response_model) {
        if !is_placeholder_model(resp) {
            return Some(resp.to_string());
        }
    }
    let candidates = [clean_opt(model), clean_opt(extra_model_enum), clean_opt(response_model)];
    for cand in candidates.into_iter().flatten() {
        let upper = cand.to_ascii_uppercase();
        if let Some(dynamic) = placeholder_map.get(&upper) {
            if !is_placeholder_model(dynamic) {
                return Some(dynamic.clone());
            }
        }
        if let Some(mapped) = static_placeholder_model(&upper) {
            return Some(mapped.to_string());
        }
        if !is_placeholder_model(cand) && !upper.starts_with("MODEL_") {
            return Some(cand.to_string());
        }
    }
    if let Some(display) = clean_opt(display_name) {
        let base = match display.rfind('(') {
            Some(pos) if display.ends_with(')') => display[..pos].trim(),
            _ => display,
        };
        if !base.is_empty() {
            let mut slug = String::new();
            let mut prev_dash = true;
            for ch in base.chars() {
                let lc = ch.to_ascii_lowercase();
                if lc.is_ascii_alphanumeric() || lc == '.' {
                    slug.push(lc);
                    prev_dash = false;
                } else if !prev_dash {
                    slug.push('-');
                    prev_dash = true;
                }
            }
            let slug = slug.trim_matches('-');
            if !slug.is_empty() {
                return Some(slug.to_string());
            }
        }
    }
    candidates.into_iter().flatten().next().map(str::to_string)
}

fn normalize_agy_model(raw: &str) -> Option<String> {
    let mut s = raw.trim().to_ascii_lowercase();
    if s.is_empty() || s == "<synthetic>" {
        return None;
    }
    if let Some(pos) = s.rfind('[') {
        if s.ends_with(']') {
            s.truncate(pos);
        }
    }
    let parts: Vec<&str> = s.split('/').filter(|p| !p.is_empty()).collect();
    if parts.is_empty() {
        return None;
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
    let mut name = parts[last_idx].trim().to_string();
    // Strip -YYYYMMDD or -YYYY-MM-DD suffix.
    if name.len() > 9 {
        let tail = &name[name.len() - 9..];
        if tail.starts_with('-') && tail[1..].bytes().all(|b| b.is_ascii_digit()) {
            name.truncate(name.len() - 9);
        }
    }
    if name.len() > 11 {
        let tail = &name[name.len() - 11..];
        let b = tail.as_bytes();
        if b[0] == b'-'
            && b[5] == b'-'
            && b[8] == b'-'
            && b[1..5].iter().all(u8::is_ascii_digit)
            && b[6..8].iter().all(u8::is_ascii_digit)
            && b[9..11].iter().all(u8::is_ascii_digit)
        {
            name.truncate(name.len() - 11);
        }
    }
    sanitize_label(&name, MODEL_CAP)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    static NEXT: AtomicU32 = AtomicU32::new(0);

    struct TempDir(PathBuf);
    impl TempDir {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!(
                "helm-agy-usage-test-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::SeqCst)
            ));
            fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn pb_varint(mut v: u64, out: &mut Vec<u8>) {
        loop {
            let mut b = (v & 0x7f) as u8;
            v >>= 7;
            if v != 0 {
                b |= 0x80;
            }
            out.push(b);
            if v == 0 {
                break;
            }
        }
    }

    fn pb_tag(field: u32, wire: u32, out: &mut Vec<u8>) {
        pb_varint(((field << 3) | wire) as u64, out);
    }

    fn pb_len(field: u32, bytes: &[u8], out: &mut Vec<u8>) {
        pb_tag(field, 2, out);
        pb_varint(bytes.len() as u64, out);
        out.extend_from_slice(bytes);
    }

    fn make_timestamp(secs: u64) -> Vec<u8> {
        let mut b = Vec::new();
        pb_tag(1, 0, &mut b);
        pb_varint(secs, &mut b);
        b
    }

    fn make_model_usage(model_enum: u64, inp: u64, out_t: u64, cr: u64, req_id: &str) -> Vec<u8> {
        let mut b = Vec::new();
        pb_tag(1, 0, &mut b);
        pb_varint(model_enum, &mut b);
        pb_tag(2, 0, &mut b);
        pb_varint(inp, &mut b);
        pb_tag(3, 0, &mut b);
        pb_varint(out_t, &mut b);
        pb_tag(5, 0, &mut b);
        pb_varint(cr, &mut b);
        pb_len(7, req_id.as_bytes(), &mut b);
        b
    }

    #[test]
    fn reads_antigravity_db_workspace_inheritance_and_transcript_fallback() {
        let t = TempDir::new();
        let root = t.0.join("antigravity");
        fs::create_dir_all(root.join("conversations")).unwrap();

        let parent_cid = "11111111-1111-1111-1111-111111111111";
        let child_cid = "22222222-2222-2222-2222-222222222222";
        let fallback_cid = "33333333-3333-3333-3333-333333333333";

        // 1. conversation_summaries.db with parent -> child workspace inheritance
        let sum_conn = Connection::open(root.join("conversation_summaries.db")).unwrap();
        sum_conn
            .execute_batch(
                "CREATE TABLE conversation_summaries (conversation_id TEXT, workspace_uris TEXT, parent_conversation_id TEXT);
                 INSERT INTO conversation_summaries VALUES ('11111111-1111-1111-1111-111111111111', '[\"file:///work/My%20App/.worktree/removed%20space/modules/library\"]', NULL);
                 INSERT INTO conversation_summaries VALUES ('22222222-2222-2222-2222-222222222222', '', '11111111-1111-1111-1111-111111111111');
                 INSERT INTO conversation_summaries VALUES ('33333333-3333-3333-3333-333333333333', '[\"file:///Users/dev/FallbackProj\"]', NULL);",
            )
            .unwrap();
        drop(sum_conn);

        // 2. child conversation DB with dynamic placeholder resolved from gen_metadata + cloned step skipped
        let db_conn = Connection::open(root.join(format!("conversations/{child_cid}.db"))).unwrap();
        db_conn
            .execute_batch(
                "CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
                 CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);",
            )
            .unwrap();

        let usage_blob = make_model_usage(1999, 120, 40, 800, "req-1");
        let mut chat_model = Vec::new();
        pb_tag(3, 0, &mut chat_model);
        pb_varint(1999, &mut chat_model);
        pb_len(4, &usage_blob, &mut chat_model);
        pb_len(19, b"gemini-4-neon", &mut chat_model);
        let mut gen_blob = Vec::new();
        pb_len(1, &chat_model, &mut gen_blob);
        db_conn
            .execute("INSERT INTO gen_metadata (idx, data) VALUES (0, ?1)", [&gen_blob])
            .unwrap();

        let ts = 1_780_000_000u64;
        let ts_blob = make_timestamp(ts);
        let mut step_meta = Vec::new();
        pb_len(7, &ts_blob, &mut step_meta);
        pb_len(9, &usage_blob, &mut step_meta);
        let mut step_info = Vec::new();
        pb_tag(2, 0, &mut step_info);
        pb_varint(1, &mut step_info);
        pb_len(4, child_cid.as_bytes(), &mut step_info);
        pb_len(20, &step_info, &mut step_meta);

        // Cloned step from parent_cid (should be skipped)
        let mut cloned_meta = Vec::new();
        pb_len(7, &ts_blob, &mut cloned_meta);
        pb_len(9, &usage_blob, &mut cloned_meta);
        let mut cloned_info = Vec::new();
        pb_tag(2, 0, &mut cloned_info);
        pb_varint(2, &mut cloned_info);
        pb_len(4, parent_cid.as_bytes(), &mut cloned_info);
        pb_len(20, &cloned_info, &mut cloned_meta);

        db_conn
            .execute("INSERT INTO steps (idx, metadata) VALUES (1, ?1)", [&step_meta])
            .unwrap();
        db_conn
            .execute("INSERT INTO steps (idx, metadata) VALUES (2, ?1)", [&cloned_meta])
            .unwrap();
        drop(db_conn);

        // 3. Fallback transcript.jsonl
        let brain_logs = root.join(format!("brain/{fallback_cid}/.system_generated/logs"));
        fs::create_dir_all(&brain_logs).unwrap();
        fs::write(
            brain_logs.join("transcript.jsonl"),
            r#"{"step_index":0,"created_at":"2026-05-28T17:46:40Z","response_model":"gemini-4-hydrogen","input_tokens":50,"output_tokens":10,"cache_read_tokens":200}
"#,
        )
        .unwrap();

        let now_ms = (ts as i64) * 1000 + 60_000;
        let oldest = now_ms - 372 * 86_400_000;
        let mut partial = false;
        let entries = scan_antigravity(&t.0, oldest, now_ms, &mut partial);
        assert!(!partial);
        assert_eq!(entries.len(), 2);

        let neon = entries
            .iter()
            .find(|e| e.model.as_deref() == Some("gemini-4-neon"))
            .unwrap();
        assert_eq!(neon.tokens, 960);
        assert_eq!(neon.input, 120);
        assert_eq!(neon.output, 40);
        assert_eq!(neon.cache_read, 800);
        assert_eq!(neon.project.as_deref(), Some("My App"));

        let hydro = entries
            .iter()
            .find(|e| e.model.as_deref() == Some("gemini-4-hydrogen"))
            .unwrap();
        assert_eq!(hydro.tokens, 260);
        assert_eq!(hydro.project.as_deref(), Some("FallbackProj"));
    }

    #[test]
    fn resolves_gemini_helium_placeholders_across_conversations_and_canonical_names() {
        assert_eq!(
            static_placeholder_model("MODEL_GOOGLE_GEMINI_HELIUM"),
            Some("gemini-helium")
        );

        let t = TempDir::new();
        let root = t.0.join("antigravity-cli");
        fs::create_dir_all(root.join("conversations")).unwrap();

        let ts = 1_780_000_000u64;
        let ts_blob = make_timestamp(ts);
        let usage_blob = make_model_usage(1998, 200, 50, 1000, "req-helium");

        // Conversation 1 has gen_metadata with display name "Gemini Helium (High)" for enum 1998.
        let cid1 = "44444444-4444-4444-4444-444444444444";
        let db1 = Connection::open(root.join(format!("conversations/{cid1}.db"))).unwrap();
        db1.execute_batch(
            "CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
             CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);",
        )
        .unwrap();
        let mut chat_model = Vec::new();
        pb_tag(3, 0, &mut chat_model);
        pb_varint(1998, &mut chat_model);
        pb_len(4, &usage_blob, &mut chat_model);
        pb_len(21, b"Gemini Helium (High)", &mut chat_model);
        let mut gen_blob = Vec::new();
        pb_len(1, &chat_model, &mut gen_blob);
        db1.execute("INSERT INTO gen_metadata (idx, data) VALUES (0, ?1)", [&gen_blob])
            .unwrap();
        let mut step1 = Vec::new();
        pb_len(7, &ts_blob, &mut step1);
        pb_len(9, &usage_blob, &mut step1);
        db1.execute("INSERT INTO steps (idx, metadata) VALUES (1, ?1)", [&step1])
            .unwrap();
        drop(db1);

        // Conversation 2 has no gen_metadata at all and only stores placeholder enum 1998.
        let cid2 = "55555555-5555-5555-5555-555555555555";
        let db2 = Connection::open(root.join(format!("conversations/{cid2}.db"))).unwrap();
        db2.execute_batch(
            "CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
             CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);",
        )
        .unwrap();
        let mut step2 = Vec::new();
        pb_len(7, &ts_blob, &mut step2);
        pb_len(9, &usage_blob, &mut step2);
        db2.execute("INSERT INTO steps (idx, metadata) VALUES (1, ?1)", [&step2])
            .unwrap();
        drop(db2);

        let now_ms = (ts as i64) * 1000 + 60_000;
        let oldest = now_ms - 30 * 86_400_000;
        let mut partial = false;
        let entries = scan_antigravity(&t.0, oldest, now_ms, &mut partial);
        assert!(!partial);
        assert_eq!(entries.len(), 2);
        assert!(entries
            .iter()
            .all(|e| e.model.as_deref() == Some("gemini-helium")));
    }
}
